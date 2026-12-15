import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_CODEX_EXECUTABLE,
  buildCodexLaunchArgs,
  buildCodexLaunchEnvironment,
  buildProxyLaunchEnv,
  defaultCodexExecutable,
  detectCodexProxy
} from "../../launcher.mjs";
import { defaultWindowsCodexExecutable, findLinuxCodexProcesses, findWindowsProcesses } from "../../platform/processes.mjs";
import { rpcError } from "../../platform/services/errors.mjs";
import { createCodexUsageService } from "../../platform/usage/codex-usage.mjs";
import { isCompanionDebugInstance, parseDebugArgs } from "../shared/desktop/debug-args.mjs";
import { desktopSnapshot } from "../shared/desktop/snapshot.mjs";
import { codexDescriptor, isCodexMainProcess } from "./descriptor.mjs";
import { createPlanHint } from "./plan-hint.mjs";
import { defaultCodexHome } from "./sessions.mjs";
import { codexBoardHost } from "./board.mjs";

const execFileAsync = promisify(execFile);

export function resolveCodexAppPath({ env = process.env, platform = process.platform } = {}) {
  if (platform === "win32") {
    return resolve(env.AGENT_COMPANION_CODEX_APP || env.AGENT_COMPANION_CODEX_EXECUTABLE || defaultWindowsCodexExecutable({ env }));
  }
  return resolve(env.AGENT_COMPANION_CODEX_APP || defaultCodexExecutable("darwin").replace(/\/Contents\/MacOS\/[^/]+$/, ""));
}

export function resolveCodexExecutable({ appPath, env = process.env, platform = process.platform } = {}) {
  if (platform === "linux") {
    return resolve(env.AGENT_COMPANION_CODEX_EXECUTABLE || defaultCodexExecutable("linux"));
  }
  const resolvedApp = appPath ?? resolveCodexAppPath({ env, platform });
  if (platform === "win32") return resolvedApp;
  return `${resolvedApp}/Contents/MacOS/${DEFAULT_CODEX_EXECUTABLE.split("/").at(-1)}`;
}

// Codex 的会话深链由桌面端注册（macOS / Windows 可用）；侧栏里找不到条目时作为兜底。
export async function openCodexThread(id, { platform = process.platform, execFileImpl = execFileAsync } = {}) {
  if (platform === "darwin") {
    await execFileImpl("/usr/bin/open", [`codex://threads/${id}`], { timeout: 5000 });
    return;
  }
  if (platform === "win32") {
    await execFileImpl("rundll32.exe", ["url.dll,FileProtocolHandler", `codex://threads/${id}`], { timeout: 5000, windowsHide: true });
    return;
  }
  throw rpcError("UNSUPPORTED", "此系统暂不支持从看板打开会话");
}

// 没有原生助手时的进程快照（DesktopSnapshot）：不判断前台与输入，只用于识别与 attach。
export function createCodexPollingSnapshot({
  executable = DEFAULT_CODEX_EXECUTABLE, execFileImpl = execFileAsync, now = Date.now,
  platform = process.platform, findLinuxImpl = findLinuxCodexProcesses, findWindowsImpl = findWindowsProcesses
} = {}) {
  const instance = ({ pid, key, launchedAt, arguments: args }) => ({
    pid, key, launchedAt, finishedLaunching: true, arguments: Array.isArray(args) ? args : null
  });
  if (platform === "linux") {
    return async () => desktopSnapshot((await findLinuxImpl(executable)).map(instance), { observedAt: now() });
  }
  if (platform === "win32") {
    return async () => desktopSnapshot((await findWindowsImpl(executable, { execFileImpl })).map(instance), { observedAt: now() });
  }
  return async () => {
    // lstart 按 locale 输出（中文系统是「四 11月/26 …」），固定 C locale 才能按英文格式解析。
    const { stdout } = await execFileImpl("/bin/ps", ["-axo", "pid=,lstart=,command="], {
      timeout: 2000, encoding: "utf8", env: { ...process.env, LC_ALL: "C" }
    });
    const apps = [];
    for (const line of String(stdout).split("\n")) {
      const match = line.match(/^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/);
      if (!match) continue;
      const [, pidText, date, command] = match;
      if (!isCodexMainProcess(command, executable)) continue;
      const pid = Number(pidText);
      const launchedAt = Date.parse(date);
      if (!Number.isFinite(launchedAt)) throw new Error("无法读取 Codex 进程启动时间");
      const suffix = command.slice(executable.length).trim();
      // ps 无法还原带引号或转义的 argv；无法确认的实例只观察，不接管。
      const args = /["'\\]/.test(suffix) ? null : suffix ? suffix.split(/\s+/) : [];
      apps.push({ pid, key: `${pid}:${launchedAt}`, launchedAt, finishedLaunching: true, arguments: args });
    }
    return desktopSnapshot(apps, { observedAt: now() });
  };
}

// 额度请求走的代理：优先跟随正在运行的 Codex 的启动代理，其次用设置里「通过代理启动」的端口，都没有时不设。
export async function resolveCodexQuotaProxyPort({ inspectProxy, loadConfig }) {
  try {
    const { proxyPort } = (await inspectProxy?.()) ?? {};
    if (proxyPort) return proxyPort;
  } catch {}
  try {
    const proxy = (await loadConfig?.())?.launch?.proxy;
    if (proxy?.enabled && proxy.port) return proxy.port;
  } catch {}
  return null;
}

// Codex 额度：经 Codex CLI 的 app-server 读取，app-server 的请求和 Codex 走同一个出口。
export function createCodexQuotaService({ inspectProxy, loadConfig, launchEnvironment = (_port, env) => ({ ...env }), ...options } = {}) {
  return createCodexUsageService({
    ...options,
    async childEnvironment(baseEnv) {
      const proxyPort = await resolveCodexQuotaProxyPort({ inspectProxy, loadConfig });
      return { env: proxyPort ? launchEnvironment(proxyPort, baseEnv) : { ...baseEnv }, proxyPort };
    }
  });
}

export const codexHostAdapter = Object.freeze({
  ...codexDescriptor,
  descriptor: codexDescriptor,
  enabledByDefault: true,
  desktop: Object.freeze({
    pollIntervalMs: 2000,
    targetTimeoutMs: 2000,
    retryMs: 300,
    maxRetryMs: 5000,
    // 没有原生助手时仍由状态机识别实例：只接管 Companion 自己启动的实例，普通实例只记录。
    controlWithoutHelper: true,
    // Linux 不自动重开，卡片只在经应用菜单打开时加载：提示用户从菜单重开。
    notifyWhenManual: (platform) => platform === "linux",
    autoStart: () => true
  }),
  sessionSource: codexBoardHost.sessionSource,
  createSessions: codexBoardHost.createSessions,
  createQuotaService: (options) => createCodexQuotaService(options),
  openThread: openCodexThread,
  createPlanHint: ({ home, env, codexHome } = {}) => createPlanHint({ codexHome: codexHome ?? defaultCodexHome({ env, home }) }),
  resolveAppPath: resolveCodexAppPath,
  resolveExecutable: resolveCodexExecutable,
  buildLaunchArgs: buildCodexLaunchArgs,
  buildLaunchEnv: (proxyPort) => buildProxyLaunchEnv(proxyPort),
  launchEnvironment: (proxyPort, env) => buildCodexLaunchEnvironment(proxyPort, env),
  parseDebugArgs,
  isDebugInstance: isCompanionDebugInstance,
  createFallbackSnapshot: createCodexPollingSnapshot,
  inspectProxy: (options) => detectCodexProxy(options)
});
