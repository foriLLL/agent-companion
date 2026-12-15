#!/usr/bin/env node

import { access } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_CODEX_EXECUTABLE,
  findRunningCodex,
  launchCodex,
  reserveLoopbackPort
} from "./launcher.mjs";
import { defaultHostId, listHosts } from "./adapters/index.mjs";
import { CdpInjector } from "./transports/cdp/injector.mjs";
import { listCdpTargets } from "./transports/cdp/targets.mjs";
import { RuntimeState, pidIsAlive } from "./runtime-state.mjs";
import { CardCatalog } from "./platform/cards/catalog.mjs";
import { CARDS_HELP, runCardsCommand } from "./cards-command.mjs";
import { watchCompanionConfig } from "./platform/config/watcher.mjs";
import { CompanionConfig } from "./companion-config.mjs";
import { startCodexWatchdog } from "./daemon.mjs";
import { createHostSession, createInjectionRuntime } from "./agent/session.mjs";
import { runAgentCommand } from "./agent/launch-agent.mjs";
import { migrateLegacyDataDir, normalizeLegacyEnv } from "./platform/legacy-names.mjs";
export { createInjectionRuntime, createRuntimeShutdown } from "./agent/session.mjs";

function printHelp() {
  console.log(`
Agent Companion — CDP DOM 注入器

用法：
  node src/cli.mjs launch [--port <CDP端口>] [--proxy-port <代理端口>] [--app <可执行文件>] [--once]
  node src/cli.mjs attach [--port <端口>]
  node src/cli.mjs inject --port <端口>
  node src/cli.mjs unmount --port <端口>
  node src/cli.mjs status
  node src/cli.mjs stop-codex
  node src/cli.mjs cards <list|install|update|remove|link|build|create> …（见 cards --help）
  node src/cli.mjs config get [--config-path <路径>]
  node src/cli.mjs config patch [--config-path <路径>]  # stdin: {expectedRevision,patch}
  node src/cli.mjs agent [--log-dir <目录>]
  node src/cli.mjs agent <install|uninstall|status|restart-codex> [--plist-dir <目录>] [--label <label>]
  node src/cli.mjs open-codex [参数...]
  node src/cli.mjs antigravity [--restart]
  node src/cli.mjs t3code [--restart]

命令：
  launch      启动带本机随机 CDP 端口的 Codex，并常驻维护注入（默认）；可选本机 HTTP/HTTPS 代理
  attach      连接已以 CDP 模式启动的 Codex 并常驻维护；未传 --port 时从运行时状态文件读取
  inject      单次注入后退出
  unmount     移除注入卡片后退出
  status      输出单行 JSON 状态（Codex 是否运行、CDP 端口、卡片配置），供配置界面调用
  stop-codex  温和退出 Codex（SIGTERM，绝不强杀），输出单行 JSON 结果
  agent       常驻监听 Codex；install/uninstall 管理后台服务，status 查询，restart-codex 正常重启一次
  open-codex  以本机随机 CDP 端口打开 Codex 后立即返回，参数原样透传（Linux 应用菜单入口）
  antigravity 以本机随机调试端口打开 Antigravity，后台服务自动加载卡片；已在运行时加 --restart 先正常退出再打开
  t3code      以本机随机调试端口打开 T3 Code，后台服务自动加载卡片；已在运行时加 --restart 先正常退出再打开
  cards       管理卡片插件：列出、安装、更新、卸载、开发链接、打包、新建
${CARDS_HELP}`);
}

export function parseArgs(argv) {
  const options = {
    command: "launch",
    port: null,
    proxyPort: null,
    executable: process.env.AGENT_COMPANION_CODEX_EXECUTABLE
      || process.env.CODEX_HG_CODEX_EXECUTABLE
      || DEFAULT_CODEX_EXECUTABLE,
    once: false,
    help: false,
    configPath: process.env.AGENT_COMPANION_CONFIG_PATH,
    subcommand: null
  };

  const args = [...argv];
  if (args[0] && !args[0].startsWith("-")) options.command = args.shift();

  if (["config", "agent"].includes(options.command) && args[0] && !args[0].startsWith("-")) options.subcommand = args.shift();
  // 菜单入口的参数属于 Codex（如 codex:// 链接或 Chromium 标志），不在这里解析。
  if (options.command === "open-codex") return { ...options, passthrough: args };
  // cards 的子命令与参数由 cards-command.mjs 解析。
  if (options.command === "cards") return { ...options, passthrough: args };

  while (args.length > 0) {
    const arg = args.shift();
    if (arg === "--once") options.once = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--port") options.port = Number(args.shift());
    else if (arg === "--proxy-port") {
      const value = args.shift();
      if (!value || !/^[0-9]{1,5}$/.test(value)) throw new Error("代理端口必须是 1–65535 的整数");
      options.proxyPort = Number(value);
    }
    else if (arg === "--config-path") {
      options.configPath = args.shift();
      if (!options.configPath || options.configPath.startsWith("--")) throw new Error("--config-path 必须提供路径");
    }
    else if (arg === "--app") options.executable = args.shift();
    else if (arg === "--restart" && ["antigravity", "t3code", "t3-code"].includes(options.command)) options.restart = true;
    else if (arg === "--log-dir") {
      const value = args.shift();
      if (!value || value.startsWith("--")) throw new Error("--log-dir 必须提供路径");
      if (options.command !== "agent" || options.subcommand !== null) throw new Error("--log-dir 只能用于 agent 常驻命令");
      options.logDir = value;
    }
    else if (["--plist-dir", "--label"].includes(arg)) {
      const value = args.shift();
      if (!value || value.startsWith("--")) throw new Error(`${arg} 必须提供值`);
      if (options.command !== "agent" || !["install", "uninstall"].includes(options.subcommand)) throw new Error(`${arg} 只能用于 agent install / uninstall`);
      options[arg === "--plist-dir" ? "plistDir" : "label"] = value;
    }
    else throw new Error(`未知参数：${arg}`);
  }

  if (!["launch", "attach", "inject", "unmount", "status", "stop-codex", "cards", "config", "agent", "antigravity", "t3code", "t3-code"].includes(options.command)) {
    throw new Error(`未知命令：${options.command}`);
  }
  if (options.port !== null && (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535)) {
    throw new Error(`无效端口：${options.port}`);
  }
  if (options.proxyPort !== null && (options.proxyPort < 1 || options.proxyPort > 65_535)) {
    throw new Error("代理端口必须是 1–65535 的整数");
  }
  if (options.proxyPort !== null && options.command !== "launch") {
    throw new Error("--proxy-port 只能用于 launch");
  }
  if (["inject", "unmount"].includes(options.command) && options.port === null) {
    throw new Error(`${options.command} 命令必须提供 --port`);
  }
  if (options.command === "config" && !["get", "patch"].includes(options.subcommand)) throw new Error("config 仅支持 get / patch");
  if (options.command === "agent" && ![null, "install", "uninstall", "status", "restart-codex"].includes(options.subcommand)) throw new Error("agent 子命令无效");
  if (options.command === "agent" && (options.once || options.port !== null || argv.includes("--app"))) {
    throw new Error("agent 不接受 --once / --port / --app；目标应用请使用 AGENT_COMPANION_CODEX_APP");
  }
  return options;
}

async function endpointIsAvailable(port) {
  try {
    await listCdpTargets(port);
    return true;
  } catch {
    return false;
  }
}

export async function runCli(argv = process.argv.slice(2), dependencies = {}) {
  const options = parseArgs(argv);
  if (options.help) {
    printHelp();
    return;
  }

  if (options.command === "open-codex") {
    const { openCodex } = await import("./agent/open-codex.mjs");
    await openCodex({ executable: options.executable, args: options.passthrough,
      configStore: new CompanionConfig({ path: options.configPath }) });
    return;
  }

  if (options.command === "antigravity") {
    const { openAntigravity } = await import("./agent/open-antigravity.mjs");
    const result = await (dependencies.openAntigravityImpl ?? openAntigravity)({ restart: options.restart === true,
      configStore: new CompanionConfig({ path: options.configPath }) });
    const messages = {
      "already-running": `Antigravity 已带调试端口 ${result.port} 运行，后台服务会自动加载卡片。`,
      "needs-restart": "Antigravity 正在运行但没有调试端口。保存好手头的工作后，用 --restart 让它退出并重新打开。"
    };
    const proxy = result.proxyPort ? `，经本机代理 127.0.0.1:${result.proxyPort}` : "";
    console.log(result.launched ? `已打开 Antigravity（调试端口 ${result.port}，只监听本机${proxy}）；后台服务运行中时卡片会自动加载。` : messages[result.reason]);
    return result;
  }

  if (options.command === "t3code" || options.command === "t3-code") {
    const { openT3Code } = await import("./agent/open-t3-code.mjs");
    const result = await (dependencies.openT3CodeImpl ?? openT3Code)({ restart: options.restart === true,
      configStore: new CompanionConfig({ path: options.configPath }) });
    const messages = {
      "already-running": `T3 Code 已带调试端口 ${result.port} 运行，后台服务会自动加载卡片。`,
      "needs-restart": "T3 Code 正在运行但没有调试端口。保存好手头的工作后，用 --restart 让它退出并重新打开。"
    };
    const proxy = result.proxyPort ? `，经本机代理 127.0.0.1:${result.proxyPort}` : "";
    console.log(result.launched ? `已打开 T3 Code（调试端口 ${result.port}，只监听本机${proxy}）；后台服务运行中时卡片会自动加载。` : messages[result.reason]);
    return result;
  }

  if (options.command === "agent") {
    const { executable, ...agentOptions } = options;
    return runAgentCommand(options.subcommand, { ...agentOptions, ...dependencies });
  }

  const companionConfig = new CompanionConfig({ path: options.configPath });
  if (options.command === "cards") {
    await runCardsCommand(options.passthrough, { configStore: companionConfig, ...dependencies.cards });
    return;
  }
  // 一次性注入与旧的常驻命令同样从卡片目录加载卡片（内置 + 用户安装）。
  const loadCards = async () => {
    const cards = dependencies.cardCatalog ?? new CardCatalog();
    await cards.load();
    return cards;
  };
  if (options.command === "config") {
    if (options.subcommand === "get") console.log(JSON.stringify(await companionConfig.loadV2({ strict: true })));
    else {
      let input = "";
      process.stdin.setEncoding("utf8");
      for await (const chunk of process.stdin) {
        input += chunk;
        if (Buffer.byteLength(input) > 1024 * 1024) throw new Error("配置补丁超过 1 MiB");
      }
      const request = JSON.parse(input);
      console.log(JSON.stringify(await companionConfig.patch(request.patch, { expectedRevision: request.expectedRevision })));
    }
    return;
  }

  let port = options.port;
  const runtimeState = new RuntimeState();
  let launchedCodexPid = null;

  if (options.command === "status") {
    const { collectStatus } = await import("./codex-control.mjs");
    const status = await collectStatus({
      executable: options.executable,
      loadRuntimeState: () => runtimeState.load(),
      loadConfig: () => companionConfig.load()
    });
    console.log(JSON.stringify(status));
    return;
  }

  if (options.command === "stop-codex") {
    const { stopCodex } = await import("./codex-control.mjs");
    const result = await stopCodex({ executable: options.executable });
    if (result.stopped) await runtimeState.clear().catch(() => {});
    console.log(JSON.stringify(result));
    if (result.reason === "kill-failed") process.exitCode = 1;
    return;
  }

  if (options.command === "launch") {
    await access(options.executable);

    // 单实例守护：若已有存活的守护进程且其 CDP 端口可用，则本次 launch 直接退出，
    // 避免重复点击 App 时起多个守护同时对同一 renderer 扫描注入。
    if (options.port === null) {
      const saved = await runtimeState.load();
      if (saved?.daemonPid
        && saved.daemonPid !== process.pid
        && pidIsAlive(saved.daemonPid)
        && saved.port
        && (await endpointIsAvailable(saved.port))) {
        if (options.proxyPort !== null) {
          throw new Error("Codex 已在运行；代理只在启动新进程时生效。请先退出 Codex 和旧维护进程，再重新启动。");
        }
        console.log(`[agent-companion] 已有守护实例在运行（PID ${saved.daemonPid}，CDP 端口 ${saved.port}），本次不重复启动。`);
        return;
      }
    }

    // 幂等：.app 被重复点击时，若已有带 flag 的 Codex + 可用 CDP 端口，直接复用而非报错。
    if (options.port === null) {
      const saved = await runtimeState.load();
      if (saved?.port && (await endpointIsAvailable(saved.port))) {
        if (options.proxyPort !== null) {
          throw new Error("Codex 已在运行；代理只在启动新进程时生效。请先退出 Codex，再重新启动。");
        }
        port = saved.port;
        console.log(`[agent-companion] 复用已在运行的 Codex（CDP 端口 ${port}）`);
      }
    }

    if (port === null) {
      port = await reserveLoopbackPort();
    }

    const portAvailable = await endpointIsAvailable(port);
    if (portAvailable && options.proxyPort !== null) {
      throw new Error("Codex 已在运行；代理只在启动新进程时生效。请先退出 Codex，再重新启动。");
    }
    if (!portAvailable) {
      const running = await findRunningCodex(options.executable);
      if (running.length > 0) {
        throw new Error(
          `Codex 已在运行（PID ${running.join(", ")}），但端口 ${port} 不可用。\n` +
          "请先从菜单完全退出 Codex，再重新启动 Agent Companion；当前任务和终端不会被强制关闭。"
        );
      }

      const pid = launchCodex({ executable: options.executable, port, proxyPort: options.proxyPort });
      launchedCodexPid = pid;
      console.log(`[agent-companion] 已启动 Codex（PID ${pid}，CDP 127.0.0.1:${port}）`);
    }
  }

  if (options.command === "attach" && port === null) {
    const saved = await runtimeState.load();
    if (!saved?.port) {
      throw new Error(
        "attach 未提供 --port，且未找到运行时状态文件。\n" +
        "请改用 launch，或显式传入启动日志中的端口。"
      );
    }
    port = saved.port;
    console.log(`[agent-companion] 从运行时状态解析到 CDP 端口 ${port}`);
  }

  if (options.command === "unmount") {
    const injector = new CdpInjector(port, { host: defaultHostId() });
    const results = await injector.injectOnce("unmount");
    console.log(`[agent-companion] 已移除 ${results.length} 个 renderer 中的注入卡片`);
    return;
  }

  if (options.command === "inject" || options.once) {
    const { injector, service } = await createInjectionRuntime(port, { host: defaultHostId(), configStore: companionConfig, cards: await loadCards() });
    try {
      const results = await injector.injectOnce("mount");
      console.log(`[agent-companion] 已向 ${results.length} 个 renderer 注入卡片`);
    } finally {
      await service.dispose();
    }
    return;
  }

  const session = createHostSession({ port, host: defaultHostId(), configStore: companionConfig, cards: await loadCards() });
  const shutdown = signal => session.stop(signal);
  try {
    await session.start();
  } catch (error) {
    await shutdown("启动失败");
    throw error;
  }
  console.log(`[agent-companion] 常驻维护中，CDP 端口 ${port}；按 Ctrl-C 停止维护（不会关闭 Codex）`);

  // 进入常驻后写运行时状态：记录本守护进程 pid，供后续 launch 的单实例检查与 stop/status 使用。
  // codexPid 仅在本次亲自启动 Codex 时可靠；复用既有 Codex 时保留上次记录的值。
  const previousState = await runtimeState.load();
  await runtimeState.save({
    port,
    codexPid: launchedCodexPid ?? previousState?.codexPid ?? null,
    daemonPid: process.pid,
    startedAt: Date.now()
  }).catch((error) => {
    console.error(`[agent-companion] 运行时状态写入失败：${error.message}`);
  });

  // 服务先关停被禁用卡片的后台会话，再让 renderer 应用同一 revision。
  const configWatcher = await watchCompanionConfig({
    config: companionConfig,
    onChange: async (next) => {
      await session.applyConfig(next);
      console.log(`[agent-companion] 配置已更新，revision=${next.revision}`);
    },
    onError: error => console.error(`[agent-companion] 保留上次有效配置：${error.message}`)
  });

  // 守护：Codex 退出则清状态并停止维护；Codex 无 flag 运行则发通知引导重启（不 kill）。
  const watchdog = startCodexWatchdog({
    executable: options.executable,
    onGone: async () => {
      console.log("[agent-companion] Codex 已退出，停止维护。");
      await shutdownAll("codex-gone");
    }
  });

  const shutdownAll = async (signal) => {
    watchdog.stop();
    await configWatcher.close();
    await runtimeState.clear().catch(() => {});
    await shutdown(signal);
  };

  process.once("SIGINT", () => void shutdownAll("SIGINT"));
  process.once("SIGTERM", () => void shutdownAll("SIGTERM"));
  process.once("SIGHUP", () => void shutdownAll("SIGHUP"));
  // 常驻进程不应因为某个未捕获的异步错误就直接崩溃并留下未清理的注入/播放会话。
  process.on("unhandledRejection", (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    console.error(`[agent-companion] 未处理的 Promise 拒绝：${message}`);
  });
  process.on("uncaughtException", (error) => {
    console.error(`[agent-companion] 未捕获异常，正在停止维护：${error?.message ?? error}`);
    // 完整清理（含 watchdog/watcher/状态文件）后退出，避免残留陈旧 runtime.json 误导下次启动。
    void shutdownAll("uncaughtException").finally(() => process.exit(1));
  });
}

// Bun 编译时多个模块共用入口 URL；import.meta.main 才能区分被导入与直接执行。
// 只有真实进程入口为常驻 agent 开启主线程看门狗；测试直接调用 runCli 时不启用。
// 调试时在断点停住超过 30 秒会被看门狗终止，可用 AGENT_COMPANION_WATCHDOG=0 关闭。
if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  // 改名兼容：先把旧环境变量映射过来、把旧数据目录搬到新位置，再读任何配置。
  normalizeLegacyEnv(process.env);
  migrateLegacyDataDir()
    .then((result) => {
      if (result.migrated) console.error(`[agent-companion] 数据目录已从 ${result.from} 迁移到 ${result.to}`);
      if (result.conflicts?.length) console.error(`[agent-companion] 旧数据目录 ${result.from} 里这些项与新目录不同，已保留未合并：${result.conflicts.join("、")}`);
    },
      (error) => console.error(`[agent-companion] 旧数据目录迁移失败，继续使用新目录：${error.message}`))
    .then(() => runCli(process.argv.slice(2), {
      mainThreadWatchdog: process.env.AGENT_COMPANION_WATCHDOG !== "0",
      // 真实进程入口按各宿主适配器自己的启用策略决定后台服务接管哪些宿主（测试与其它入口只开缺省宿主）。
      hosts: Object.fromEntries(listHosts().map((adapter) => [adapter.id,
        adapter.desktop?.autoStart?.({ platform: process.platform, env: process.env }) ?? adapter.enabledByDefault === true]))
    })).catch((error) => {
    console.error(JSON.stringify({ error: { code: error.code ?? "CLI_ERROR", message: error.message, ...(error.revision === undefined ? {} : { revision: error.revision }) } }));
    process.exitCode = 1;
  });
}
