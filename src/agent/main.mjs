import { spawn, execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { mkdir, open, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import packageInfo from "../../package.json" with { type: "json" };
import { listHosts, requireHost } from "../adapters/index.mjs";
import { createCodexPollingSnapshot, resolveCodexAppPath as resolveCodexAppPathImpl } from "../adapters/codex/index.mjs";
import { createHostSupervisor } from "../core/host-supervisor.mjs";
import { CompanionConfig, defaultCompanionConfigPath } from "../companion-config.mjs";
import { DEFAULT_CODEX_EXECUTABLE, defaultCodexExecutable } from "../launcher.mjs";
import { RuntimeState, defaultRuntimeStatePath, pidIsAlive, readHostState } from "../runtime-state.mjs";
import { watchCompanionConfig } from "../platform/config/watcher.mjs";
import { AgentController } from "./controller.mjs";
import { isCompanionDebugInstance, parseCodexDebugArgs } from "./codex-args.mjs";
import { createNativeBridge, resolveNativeHelperPath } from "./native-bridge.mjs";
import { createAgentAdapter } from "./adapter.mjs";
import { createAntigravityHost } from "./antigravity-host.mjs";
import { createCodexSession } from "./session.mjs";
import { createAgentFileLogger } from "./logger.mjs";
import { startMainThreadWatchdog } from "./watchdog.mjs";
import { companionDataDir } from "../platform/paths.mjs";
import { replaceFile } from "../platform/replace-file.mjs";
import { createUpdater, defaultUpdateStatePath, detectInstall, RESTART_EXIT_CODE } from "../updater.mjs";
import { CardCatalog, defaultCardRoots } from "../platform/cards/catalog.mjs";

const execFileAsync = promisify(execFile);
export const AGENT_VERSION = packageInfo.version;
export const defaultAgentLockPath = (home = homedir()) => join(companionDataDir(home), "agent.lock");

export function resolveCodexAppPath(options = {}) {
  return resolveCodexAppPathImpl(options);
}

// Windows 没有 lockf：用共享模式为 0 的独占句柄（UV_FS_O_EXLOCK）占住 <锁>.held。持有进程无论正常退出、
// 被结束还是随注销 / 重启消失，句柄都由系统收回。不能只凭锁记录里的 PID 判断：Windows 的 PID 复用很快，
// 重启后旧 PID 常被别的进程占着，agent 会误判「已在运行」以退出码 0 结束，守护壳也就不再拉起它。
const UV_FS_O_EXLOCK = 0x10000000;
export async function holdWindowsLockFile(filePath) {
  try {
    return await open(filePath, fsConstants.O_RDWR | fsConstants.O_CREAT | (fsConstants.UV_FS_O_EXLOCK ?? UV_FS_O_EXLOCK), 0o600);
  } catch (error) {
    // 共享冲突（ERROR_SHARING_VIOLATION）在 libuv 里是 EBUSY。
    if (["EBUSY", "EPERM", "EACCES"].includes(error?.code)) return null;
    throw error;
  }
}

async function acquireWindowsAgentLock({ path, pid, now, isAlive, holdImpl }) {
  await mkdir(dirname(path), { recursive: true });
  // 只有真在 Windows 上才能用独占句柄；在其它系统上测 Windows 分支时退回「claim 文件 + PID 存活」。
  const hold = holdImpl === undefined ? (process.platform === "win32" ? holdWindowsLockFile : null) : holdImpl;
  let held = null;
  if (hold) {
    held = await hold(`${path}.held`);
    if (!held) return null;
  }
  try {
    const lock = await claimWindowsAgentLock({ path, pid, now, isAlive: held ? () => false : isAlive, held });
    if (!lock) await held?.close().catch(() => {});
    return lock;
  } catch (error) {
    await held?.close().catch(() => {});
    throw error;
  }
}

async function claimWindowsAgentLock({ path, pid, now, isAlive, held }) {
  const claimPath = `${path}.claim`;
  let claimHandle = null;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try {
      claimHandle = await open(claimPath, "wx");
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      // 超过 30 秒的陈旧 claim（上次抢锁期间断电/强杀）视为过期，清理后重试。
      const info = await stat(claimPath).catch(() => null);
      if (info && Date.now() - info.mtimeMs > 30_000) {
        await unlink(claimPath).catch(() => {});
        continue;
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
  }
  if (!claimHandle) return null;
  try {
    const raw = await readFile(path, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    if (raw.trim()) {
      let owner;
      try { owner = JSON.parse(raw); } catch { throw new Error("agent 锁文件损坏；未覆盖未知持有者"); }
      if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || owner.pid > 0x7fffffff) throw new Error("agent 锁持有者无效");
      if (isAlive(owner.pid)) return null;
    }
    const owner = { pid, startedAt: now() };
    const tempPath = `${path}.${pid}.${Date.now()}.tmp`;
    await writeFile(tempPath, `${JSON.stringify(owner)}\n`, "utf8");
    try {
      await replaceFile(tempPath, path, { platform: "win32" });
    } catch (error) {
      await unlink(tempPath).catch(() => {});
      throw error;
    }
    let released = false;
    return {
      ...owner,
      path,
      async release() {
        if (released) return;
        released = true;
        try {
          const current = await readFile(path, "utf8").catch(() => "");
          const parsed = current.trim() ? JSON.parse(current) : null;
          if (parsed && parsed.pid === owner.pid && parsed.startedAt === owner.startedAt) {
            await writeFile(path, "", "utf8");
          }
        } catch {
          // 退出清理阶段锁文件已被移除或无法读写时不阻断退出。
        } finally {
          await held?.close().catch(() => {});
        }
      }
    };
  } finally {
    await claimHandle.close().catch(() => {});
    await unlink(claimPath).catch((error) => { if (error.code !== "ENOENT") throw error; });
  }
}

// lockf/flock 锁随父进程 FD 的关闭自动释放。文件不删除，避免并发打开不同 inode。
// Windows 用独占句柄（见 holdWindowsLockFile）实现等价的单实例保护，锁记录仍写在同一路径供 status 读取。
// PID 检查兼容已有锁记录；只有明确死亡的持有者可被覆盖。
export async function acquireAgentLock({
  path = defaultAgentLockPath(), pid = process.pid, now = Date.now,
  isAlive = pidIsAlive, spawnImpl = spawn, platform = process.platform, holdImpl
} = {}) {
  if (platform === "win32") {
    return acquireWindowsAgentLock({ path, pid, now, isAlive, holdImpl });
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const file = await open(path, "a+", 0o600);
  let acquired = false;
  try {
    await file.chmod(0o600);
    acquired = await new Promise((resolveLock, reject) => {
      const child = spawnImpl(platform === "darwin" ? "/usr/bin/lockf" : "/usr/bin/flock",
        platform === "darwin" ? ["-s", "-t", "0", "3"] : ["-n", "3"],
        { stdio: ["ignore", "ignore", "ignore", file.fd] });
      child.once("error", reject);
      child.once("close", code => {
        if (code === 0 || code === (platform === "darwin" ? 75 : 1)) resolveLock(code === 0);
        else reject(Object.assign(new Error(`无法获取 agent 文件锁（${code}）`), { code: "AGENT_LOCK_FAILED" }));
      });
    });
    if (!acquired) { await file.close(); return null; }
    const raw = await file.readFile("utf8");
    if (raw.trim()) {
      let owner;
      try { owner = JSON.parse(raw); } catch { throw new Error("agent 锁文件损坏；未覆盖未知持有者"); }
      if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || owner.pid > 0x7fffffff) throw new Error("agent 锁持有者无效");
      if (isAlive(owner.pid)) { await file.close(); return null; }
    }
    const owner = { pid, startedAt: now() };
    await file.truncate(0);
    await file.writeFile(`${JSON.stringify(owner)}\n`);
    await file.sync();
    let released = false;
    return { ...owner, path, async release() {
      if (released) return;
      released = true;
      try { await file.truncate(0); await file.sync(); }
      finally { await file.close(); }
    } };
  } catch (error) { await file.close().catch(() => {}); throw error; }
}

export function createPollingSnapshot(options = {}) {
  return createCodexPollingSnapshot({ execFileImpl: execFileAsync, ...options });
}

export function createAgentDependencies(options = {}) {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  // options.platform 是给页面的 RPC 平台对象，宿主操作系统单独用 hostPlatform。
  const platform = options.hostPlatform ?? process.platform;
  const appPath = options.appPath ?? resolveCodexAppPath({ env, platform });
  const executable = options.executable ?? (platform === "linux"
    ? resolve(env.AGENT_COMPANION_CODEX_EXECUTABLE || defaultCodexExecutable("linux"))
    : platform === "win32"
      ? appPath
      : `${appPath}/Contents/MacOS/${DEFAULT_CODEX_EXECUTABLE.split("/").at(-1)}`);
  // 原生助手存在于 macOS 与 Windows，Linux 不自动查找。
  const helperPath = options.helperPath !== undefined ? options.helperPath
    : (platform !== "darwin" && platform !== "win32") ? null
    : resolveNativeHelperPath({ env, execPath: options.execPath, cwd: options.cwd, arch: options.arch, platform });
  const nativeBridge = options.nativeBridge ?? (helperPath ? createNativeBridge({
    helperPath, appPath, execFileImpl: options.execFileImpl, spawnImpl: options.spawnImpl, platform
  }) : null);
  // 卡片目录：内置卡片 + 数据目录下用户安装的卡片。cards: false 表示不加载任何卡片（测试）。
  const cards = options.cards === false ? null : options.cards ?? new CardCatalog({
    roots: defaultCardRoots({ env, dataDir: companionDataDir(home, { platform, env }) }), logger: options.logger ?? console
  });
  return {
    home, hostPlatform: platform, executable, helperPath, nativeBridge, cards,
    lockPath: options.lockPath ?? defaultAgentLockPath(home),
    configStore: options.configStore ?? new CompanionConfig({
      path: options.configPath ?? env.AGENT_COMPANION_CONFIG_PATH ?? defaultCompanionConfigPath(home), execFileImpl: options.execFileImpl
    }),
    runtimeState: options.runtimeState ?? new RuntimeState({ path: options.runtimePath ?? defaultRuntimeStatePath(home) }),
    fallbackSnapshot: options.fallbackSnapshot ?? createPollingSnapshot({ executable, execFileImpl: options.execFileImpl, now: options.now, platform })
  };
}

// Linux 不自动重开，卡片只在经应用菜单打开时加载：状态带 reopen: "menu" 供设置页改提示。
export function getAgentStatus({ available = true, pid = process.pid, config, snapshot, attachment, lastEvent = null, nativeHelper = "missing",
  hostPlatform = process.platform } = {}) {
  const linux = hostPlatform === "linux";
  const apps = snapshot?.apps ?? [];
  const app = apps.find(app => app.key === attachment?.key) ?? apps[0];
  const parsed = parseCodexDebugArgs(app?.arguments);
  const attached = Boolean(available && attachment && app?.key === attachment.key
    && isCompanionDebugInstance(parsed) && parsed.debugPort === attachment.port);
  return { available, version: AGENT_VERSION, pid: available ? pid : null, autoRelaunch: !linux && config?.agent?.autoRelaunch === true,
    codex: { running: apps.length > 0, pid: app?.pid ?? null, attached, port: parsed.debugPort, proxyPort: parsed.proxyPort },
    lastEvent, nativeHelper, ...(linux ? { reopen: "menu" } : {}) };
}

export async function readAgentStatus(options = {}) {
  const deps = createAgentDependencies(options);
  const [config, state, snapshot, rawLock] = await Promise.all([
    deps.configStore.loadV2(), deps.runtimeState.load(),
    deps.nativeBridge ? deps.nativeBridge.snapshot() : deps.fallbackSnapshot(),
    readFile(deps.lockPath, "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error; })
  ]);
  let owner;
  try { owner = JSON.parse(rawLock); } catch {}
  const available = Boolean(owner?.pid && owner.pid === state?.agentPid && owner.startedAt === state?.startedAt
    && (options.isAlive ?? pidIsAlive)(owner.pid));
  return getAgentStatus({ available, pid: owner?.pid, config, snapshot,
    attachment: state?.codexKey ? { key: state.codexKey, port: state.port } : null,
    lastEvent: state?.lastEvent ?? null, nativeHelper: deps.nativeBridge ? "ok" : "missing", hostPlatform: deps.hostPlatform });
}

export async function runAgent(options = {}) {
  const deps = createAgentDependencies(options);
  const processRef = options.processRef ?? process;
  const now = options.now ?? Date.now;
  let logger = options.logger ?? console;
  let fileLogger;
  const setTimer = options.setTimeoutImpl ?? setTimeout;
  const clearTimer = options.clearTimeoutImpl ?? clearTimeout;
  const lock = await acquireAgentLock({ path: deps.lockPath, pid: processRef.pid, now,
    isAlive: options.isAlive, spawnImpl: options.lockSpawnImpl ?? options.spawnImpl, platform: deps.hostPlatform });
  if (!lock) return { running: false, reason: "already-running", stop: async () => {} };

  let stopped = false;
  let stopping;
  let controller;
  let adapter;
  let config;
  let watcher;
  let nativeWatch;
  let watchHealthy = false;
  let watchGeneration = 0;
  let pollTimer;
  let cardsTimer;
  let pendingTimer;
  let retryTimer;
  let retryMs = 1000;
  let polling;
  let watchdog;
  let updater = null;
  // 按已注册宿主 id 编排的非主宿主监管器（例如 antigravity，以及未来接入的其它桌面宿主）。
  const secondaryHosts = new Map();
  const waits = new Map();
  const report = error => logger.warn?.(`[agent-companion] agent：${error.message ?? error}`);
  // 「以代理重启」：先请求宿主重启，接受后再把「通过代理启动」与实际使用的端口持久化；拒绝时不改动配置。
  // 端口优先沿用调用方刚刚探测通过的端口（消除探测与读取之间的竞态），并显式交给 launch。
  async function persistProxyLaunch(current, proxyPort) {
    if (current.launch?.proxy?.enabled === true && current.launch?.proxy?.port === proxyPort) return;
    const patch = { launch: { proxy: { enabled: true, port: proxyPort } } };
    try {
      await deps.configStore.patch(patch, { expectedRevision: current.revision });
    } catch (error) {
      if (error?.code !== "CONFIG_CONFLICT") { report(error); return; }
      try {
        const latest = await deps.configStore.loadV2();
        if (latest.launch?.proxy?.enabled === true && latest.launch?.proxy?.port === proxyPort) return;
        await deps.configStore.patch(patch, { expectedRevision: latest.revision });
      } catch (retryError) { report(retryError); }
    }
  }
  async function restartWithProxy(target, { proxyPort: requestedPort } = {}) {
    if (!target.canRestartHost()) return { accepted: false, reason: "native-helper-missing" };
    const current = await deps.configStore.loadV2();
    const proxyPort = Number.isInteger(requestedPort) && requestedPort >= 1 && requestedPort <= 65_535
      ? requestedPort : current.launch.proxy.port;
    const result = await target.requestHostRestart({ reason: "proxy", proxyPort });
    if (!result?.accepted) return result;
    await persistProxyLaunch(current, proxyPort);
    return result;
  }

  function secondaryHostStatus(hostId, supervisor) {
    if (!supervisor) return null;
    if (typeof supervisor.getStatus === "function") return supervisor.getStatus({ available: !stopped });
    return {
      id: hostId,
      attached: Boolean(supervisor.attachment),
      port: supervisor.attachment?.port ?? null,
      proxyPort: supervisor.proxyPort ?? null,
      lastEvent: supervisor.lastEvent ?? null
    };
  }

  function buildAgentStatus(forHostId = "codex") {
    const base = getAgentStatus({
      available: !stopped, pid: processRef.pid, config,
      snapshot: adapter.snapshotValue, attachment: adapter.attachment, lastEvent: adapter.state.lastEvent,
      nativeHelper: deps.nativeBridge ? "ok" : "missing", hostPlatform: deps.hostPlatform
    });
    const hosts = { codex: { id: "codex", ...base.codex, lastEvent: base.lastEvent } };
    const extras = {};
    for (const [hostId, supervisor] of secondaryHosts) {
      const hostStatus = secondaryHostStatus(hostId, supervisor);
      hosts[hostId] = hostStatus;
      extras[hostId] = {
        attached: hostStatus.attached,
        port: hostStatus.port,
        proxyPort: hostStatus.proxyPort,
        lastEvent: hostStatus.lastEvent
      };
    }
    return {
      ...base,
      ...extras,
      hosts,
      hostStatus: hosts[forHostId] ?? hosts.codex
    };
  }

  // 每个宿主会话拿到自己的平台对象：重启、代理检测与状态摘要都作用于这个宿主。
  const platform = {
    getAgentStatus: () => buildAgentStatus("codex"),
    canRestartHost: () => Boolean(deps.nativeBridge),
    requestHostRestart: params => deps.nativeBridge ? controller.requestUserRestart(params)
      : Promise.resolve({ accepted: false, reason: "native-helper-missing" }),
    restartHostWithProxy: options => restartWithProxy(platform, options),
    getUpdateStatus: () => updater?.status() ?? null,
    checkForUpdates: () => updater ? updater.check({ manual: true }) : null,
    applyUpdate: () => updater ? updater.apply() : null,
    acknowledgeUpdate: () => updater ? updater.acknowledge() : null
  };

  function createSecondaryPlatform(hostId) {
    const hostPlatformApi = {
      ...platform,
      getAgentStatus: () => buildAgentStatus(hostId),
      canRestartHost: () => Boolean(secondaryHosts.get(hostId)?.canRestart),
      requestHostRestart: params => {
        const supervisor = secondaryHosts.get(hostId);
        return supervisor ? supervisor.requestRestart(params) : Promise.resolve({ accepted: false, reason: "stopped" });
      },
      inspectHostProxy: () => {
        const supervisor = secondaryHosts.get(hostId);
        return supervisor ? supervisor.inspectProxy() : Promise.resolve({ supported: true, running: false, proxyPort: null });
      },
      restartHostWithProxy: options => restartWithProxy(hostPlatformApi, options)
    };
    return hostPlatformApi;
  }
  const pause = ms => new Promise(resolvePause => {
    if (stopped) return resolvePause();
    const timer = setTimer(() => { waits.delete(timer); resolvePause(); }, ms);
    waits.set(timer, resolvePause);
  });

  async function accept(snapshot) {
    if (stopped) return;
    if (adapter.snapshotValue && snapshot.now < adapter.snapshotValue.now) return;
    adapter.observe(snapshot);
    await controller.handleSnapshot(snapshot);
    if (!stopped && controller.pendingLaunch && !pendingTimer) {
      pendingTimer = setTimer(() => { pendingTimer = null; void poll(); }, 300);
    }
  }

  function poll() {
    if (stopped) return Promise.resolve();
    if (polling) return polling;
    polling = adapter.snapshot().then(accept).catch(report).finally(() => { polling = null; });
    return polling;
  }

  function schedulePoll() {
    if (stopped || watchHealthy || pollTimer) return;
    pollTimer = setTimer(async () => {
      pollTimer = null;
      await poll();
      schedulePoll();
    }, 2000);
  }

  // 定期检查卡片目录：安装、卸载、更新卡片（或开发中重新打包）后几秒内生效，不用重启后台服务。
  function scheduleCardsRefresh() {
    if (stopped || !deps.cards) return;
    cardsTimer = setTimer(async () => {
      cardsTimer = null;
      try {
        if (await deps.cards.refresh()) logger.info?.(`[agent-companion] 卡片目录已更新：${deps.cards.list().map(({ id }) => id).join(", ")}`);
      } catch (error) { report(error); }
      scheduleCardsRefresh();
    }, options.cardsRefreshMs ?? 3000);
  }

  function startWatch() {
    if (stopped || !deps.nativeBridge) return;
    const generation = ++watchGeneration;
    const startedAt = now();
    let ended = false;
    const onExit = error => {
      if (stopped || generation !== watchGeneration || ended) return;
      ended = true;
      nativeWatch?.close();
      nativeWatch = null;
      watchHealthy = false;
      report(error ?? new Error("native watch 已退出"));
      schedulePoll();
      retryTimer = setTimer(() => { retryTimer = null; startWatch(); }, retryMs);
      retryMs = Math.min(retryMs * 2, 30_000);
    };
    try {
      const handle = deps.nativeBridge.watch({
        onSnapshot: snapshot => {
          if (stopped || ended || generation !== watchGeneration) return;
          // 运行至少一个心跳周期才清零退避，避免「输出基线后立即崩溃」反复拉起。
          if (now() - startedAt >= 30_000) retryMs = 1000;
          watchHealthy = true;
          clearTimer(pollTimer);
          pollTimer = null;
          void accept(snapshot).catch(report);
        }, onExit
      });
      if (ended) handle.close();
      else nativeWatch = handle;
    } catch (error) { onExit(error); }
  }

  function stop() {
    if (stopping) return stopping;
    stopped = true;
    // 先停看门狗：正常退出期间的清理不应触发卡死判定。
    watchdog?.stop();
    watchdog = null;
    controller?.stop();
    for (const signal of ["SIGTERM", "SIGINT"]) processRef.removeListener(signal, onSignal);
    if (watchParentStdin) processRef.stdin?.removeListener?.("end", onSignal);
    nativeWatch?.close();
    nativeWatch = null;
    for (const timer of [pollTimer, pendingTimer, retryTimer, cardsTimer]) clearTimer(timer);
    for (const [timer, resolvePause] of waits) { clearTimer(timer); resolvePause(); }
    waits.clear();
    const updaterStopped = updater?.stop();
    stopping = (async () => {
      try {
        await updaterStopped?.catch(report);
        for (const supervisor of secondaryHosts.values()) {
          await supervisor.stop().catch(report);
        }
        try { await watcher?.close(); }
        finally { await adapter?.close(); }
      } catch (error) {
        fileLogger?.error(`[agent-companion] agent 停止失败：${error.message}`);
        throw error;
      } finally {
        try { await fileLogger?.close(); }
        finally { await lock.release(); }
      }
    })();
    return stopping;
  }
  const watchParentStdin = deps.hostPlatform === "win32"
    && (options.env ?? process.env).AGENT_COMPANION_PARENT_STDIN_SHUTDOWN === "1"
    && Boolean(processRef.stdin?.once);
  function onSignal() { void stop().then(() => { processRef.exitCode = 0; }, error => { report(error); processRef.exitCode = 1; }); }
  // 新版本已装好：正常清理后以非零码退出，launchd 按 KeepAlive.SuccessfulExit=false 拉起新版本。
  // 清理完成后仍有句柄残留时 5 秒后强制退出；stop() 本身卡住（例如某个插件的 dispose 不返回）时
  // 30 秒后同样强制退出，避免旧版本一直占着单实例锁。退出码先设好，自然退出时也能被拉起。
  function restartForUpdate() {
    if (stopped) return;
    processRef.exitCode = RESTART_EXIT_CODE;
    if (!options.exitImpl) setTimeout(() => process.exit(RESTART_EXIT_CODE), 30_000).unref();
    void stop().catch(report).finally(() => {
      processRef.exitCode = RESTART_EXIT_CODE;
      (options.exitImpl ?? (code => { setTimeout(() => process.exit(code), 5000).unref(); }))(RESTART_EXIT_CODE);
    });
  }

  try {
    if (options.logDir) {
      fileLogger = await createAgentFileLogger({ logDir: options.logDir, home: deps.home, now, fallbackLogger: logger });
      logger = fileLogger;
    }
    // 主线程看门狗只由真实进程入口显式开启（cli.mjs），测试与其它子命令不启用。
    if (options.mainThreadWatchdog) {
      try {
        watchdog = (options.startWatchdogImpl ?? startMainThreadWatchdog)({
          ...(options.mainThreadWatchdog === true ? {} : options.mainThreadWatchdog), logPath: fileLogger?.path ?? null,
          onError: error => logger.warn?.(`[agent-companion] agent 主线程看门狗异常：${error.message ?? error}`)
        });
      } catch (error) { logger.warn?.(`[agent-companion] agent 主线程看门狗启动失败：${error.message ?? error}`); }
    }
    config = await deps.configStore.loadV2({ strict: true });
    await deps.cards?.load();
    const initialState = await deps.runtimeState.load();
    const codexAdapter = requireHost("codex");
    const initialCodexState = readHostState(initialState, codexAdapter.id);
    adapter = createAgentAdapter({ ...options, ...deps, hostAdapter: codexAdapter, initialConfig: config, initialState,
      platform, logger, now, pid: processRef.pid });
    await adapter.initialize(lock.startedAt);
    controller = new AgentController({ adapter, now, sleep: pause,
      lastAttemptAt: initialCodexState.lastAttemptAt ?? 0,
      seenKeys: initialCodexState.handledKeys ?? [],
      autoRelaunch: () => Boolean(deps.nativeBridge && config.agent.autoRelaunch),
      notifyWhenManual: deps.hostPlatform === "linux" });
    for (const signal of ["SIGTERM", "SIGINT"]) processRef.once(signal, onSignal);
    if (watchParentStdin) {
      processRef.stdin.once("end", onSignal);
      processRef.stdin.resume?.();
    }
    watcher = await (options.watchConfig ?? watchCompanionConfig)({ config: deps.configStore,
      onChange: async next => {
        if (stopped) return;
        try {
          await Promise.all([
            adapter.applyConfig(next),
            ...[...secondaryHosts.values()].map((supervisor) => supervisor.applyConfig(next))
          ]);
        } finally { if (!stopped) { config = next; updater?.applyConfig(); } }
      }, onError: report });
    if (stopped) { await watcher.close(); await stopping; return { running: false, stop }; }
    if (options.updater !== false) {
      try {
        const env = options.env ?? process.env;
        const install = await (options.detectInstallImpl ?? detectInstall)({ env, hostPlatform: deps.hostPlatform });
        updater = (options.updaterFactory ?? createUpdater)({ currentVersion: AGENT_VERSION, install, env,
          statePath: options.updateStatePath ?? defaultUpdateStatePath(deps.home), getConfig: () => config,
          logger, now, hostPlatform: deps.hostPlatform, setTimer, clearTimer,
          isMediaPlaying: async () => {
            if (await adapter.isMediaPlaying()) return true;
            for (const supervisor of secondaryHosts.values()) {
              if (await supervisor.isMediaPlaying()) return true;
            }
            return false;
          },
          restart: restartForUpdate });
        await updater.start();
      } catch (error) {
        // 更新出问题不能影响卡片注入。
        report(error);
        updater = null;
      }
    }
    // 遍历已注册的非主宿主适配器，按启动选项开启监管器（测试默认不开启，避免接触本机正在运行的其它应用）。
    for (const hostAdapter of listHosts()) {
      if (hostAdapter.isPrimary || stopped) continue;
      const hostOption = options.hosts?.[hostAdapter.id] ?? options[hostAdapter.id];
      const enabled = hostOption !== undefined ? Boolean(hostOption) : hostAdapter.enabledByDefault === true;
      if (!enabled) continue;
      try {
        const hostPlatformApi = createSecondaryPlatform(hostAdapter.id);
        const hostInitialState = readHostState(initialState, hostAdapter.id);
        const hostConfig = typeof hostOption === "object" && hostOption !== null ? hostOption : {};
        const customFactory = options.hostFactories?.[hostAdapter.id]
          ?? (hostAdapter.id === "antigravity" ? options.antigravityHostFactory : null);
        const commonOptions = {
          configStore: deps.configStore, initialConfig: config, logger, platform: hostPlatformApi, cards: deps.cards,
          hostPlatform: deps.hostPlatform, helperPath: deps.helperPath, env: options.env,
          execFileImpl: options.execFileImpl, spawnImpl: options.spawnImpl,
          ...(options.notifyImpl ? { notifyImpl: options.notifyImpl } : {}),
          now, setTimer, clearTimer,
          seenKeys: hostInitialState.handledKeys,
          lastAttemptAt: hostInitialState.lastAttemptAt ?? 0,
          onHandledKey: (key) => adapter.rememberHostKey(hostAdapter.id, key),
          onAttached: (entry) => adapter.updateHostState(hostAdapter.id, { port: entry.port, pid: entry.pid, key: entry.key }),
          onDetached: () => adapter.updateHostState(hostAdapter.id, { port: null, pid: null, key: null }),
          onRecord: (event, details, lastEvent) => adapter.updateHostState(hostAdapter.id, {
            lastEvent,
            ...(event === "attempt" && Number.isFinite(details?.lastAttemptAt) ? { lastAttemptAt: details.lastAttemptAt } : {})
          }),
          ...hostConfig
        };
        const supervisor = customFactory
          ? customFactory(commonOptions)
          : hostAdapter.id === "antigravity"
            ? createAntigravityHost(commonOptions)
            : (() => {
              const targetAppPath = hostConfig.appPath ?? hostAdapter.resolveAppPath?.({ env: options.env, platform: deps.hostPlatform });
              const bridge = hostConfig.nativeBridge !== undefined
                ? hostConfig.nativeBridge
                : (!hostConfig.snapshot && hostAdapter.capabilities?.autoRelaunch && (deps.hostPlatform === "darwin" || deps.hostPlatform === "win32") && deps.helperPath && targetAppPath)
                  ? createNativeBridge({
                    helperPath: deps.helperPath,
                    appPath: targetAppPath,
                    execFileImpl: options.execFileImpl,
                    spawnImpl: options.spawnImpl,
                    platform: deps.hostPlatform
                  })
                  : null;
              return createHostSupervisor({
                hostAdapter,
                nativeBridge: bridge,
                useController: Boolean(bridge),
                fallbackSnapshot: hostConfig.snapshot ?? hostAdapter.createFallbackSnapshot?.({
                  executable: hostAdapter.resolveExecutable?.({ appPath: targetAppPath, env: options.env, platform: deps.hostPlatform }),
                  execFileImpl: options.execFileImpl,
                  platform: deps.hostPlatform
                }),
                sessionFactory: hostConfig.sessionFactory ?? options.sessionFactory ?? createCodexSession,
                buildSessionOptions: (entry, currentConfig) => ({
                  port: entry.port, host: hostAdapter.id, configStore: deps.configStore, logger,
                  platform: hostPlatformApi, initialConfig: currentConfig, processRef: {},
                  ...(deps.cards ? { cards: deps.cards } : {})
                }),
                ...commonOptions
              });
            })();
        secondaryHosts.set(hostAdapter.id, supervisor);
        await supervisor.start();
      } catch (error) {
        report(error);
        secondaryHosts.delete(hostAdapter.id);
      }
    }
    startWatch();
    scheduleCardsRefresh();
    if (!watchHealthy) { await poll(); schedulePoll(); }
    return { running: true, stop, controller, adapter, ...platform };
  } catch (error) {
    fileLogger?.error(`[agent-companion] agent 启动失败：${error.message}`);
    await stop();
    throw error;
  }
}
