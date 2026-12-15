import { spawn, execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { mkdir, open, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import packageInfo from "../../package.json" with { type: "json" };
import { defaultHostId, listHosts } from "../adapters/index.mjs";
import { createDesktopHostDriver } from "../adapters/shared/desktop/host-driver.mjs";
import { desktopHostStatus } from "../adapters/shared/desktop/host-supervisor.mjs";
import { createNativeBridge, resolveNativeHelperPath } from "../adapters/shared/desktop/native-bridge.mjs";
import { toDesktopSnapshot } from "../adapters/shared/desktop/snapshot.mjs";
import { createHostRuntimes } from "../core/host-runtime.mjs";
import { clearHostAttachments, createRuntimeStateWriter, mergeHandledKeys, readHostState } from "../core/runtime-state.mjs";
import { CompanionConfig, defaultCompanionConfigPath } from "../companion-config.mjs";
import { RuntimeState, defaultRuntimeStatePath, pidIsAlive } from "../runtime-state.mjs";
import { watchCompanionConfig } from "../platform/config/watcher.mjs";
import { decodeLegacyRuntimeState, legacyAgentStatusFields, legacyRuntimeStateCodec } from "../platform/legacy-runtime-state.mjs";
import { syncInstalledSkills } from "../installer/lifecycle.mjs";
import { createHostSession } from "./session.mjs";
import { createAgentFileLogger } from "./logger.mjs";
import { startMainThreadWatchdog } from "./watchdog.mjs";
import { companionDataDir } from "../platform/paths.mjs";
import { replaceFile } from "../core/fs/replace-file.mjs";
import { createUpdater, defaultUpdateStatePath, detectInstall, RESTART_EXIT_CODE } from "../updater.mjs";
import { CardCatalog, defaultCardRoots } from "../platform/cards/catalog.mjs";

const execFileAsync = promisify(execFile);
export const AGENT_VERSION = packageInfo.version;
export const defaultAgentLockPath = (home = homedir()) => join(companionDataDir(home), "agent.lock");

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

// 0.7 之前只有一个宿主，调用方把桌面依赖直接写在顶层参数里：只归注册表里的默认宿主所有。
const LEGACY_DESKTOP_OPTIONS = Object.freeze({ nativeBridge: "nativeBridge", fallbackSnapshot: "snapshot", appPath: "appPath", executable: "executable" });

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 宿主是否在本次运行中启用：显式给出 `hosts[hostId]` 时以它为准，否则看适配器的 enabledByDefault。 */
export function hostEnabled(options, hostAdapter) {
  const option = options.hosts?.[hostAdapter.id];
  return option !== undefined ? Boolean(option) : hostAdapter.enabledByDefault === true;
}

export function createAgentDependencies(options = {}) {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  // options.platform 是给页面的 RPC 平台对象，宿主操作系统单独用 hostPlatform。
  const platform = options.hostPlatform ?? process.platform;
  // 原生助手存在于 macOS 与 Windows，Linux 不自动查找。
  const helperPath = options.helperPath !== undefined ? options.helperPath
    : (platform !== "darwin" && platform !== "win32") ? null
    : resolveNativeHelperPath({ env, execPath: options.execPath, cwd: options.cwd, arch: options.arch, platform });
  // 卡片目录：内置卡片 + 数据目录下用户安装的卡片。cards: false 表示不加载任何卡片（测试）。
  const cards = options.cards === false ? null : options.cards ?? new CardCatalog({
    roots: defaultCardRoots({ env, dataDir: companionDataDir(home, { platform, env }) }), logger: options.logger ?? console
  });
  const fallbackHostId = defaultHostId();

  /** 某个宿主的显式参数（`hosts[hostId]` 对象），默认宿主另外继承旧的顶层桌面参数。 */
  function hostOptions(hostId) {
    const explicit = isPlainObject(options.hosts?.[hostId]) ? options.hosts[hostId] : {};
    if (hostId !== fallbackHostId) return { ...explicit };
    const legacy = {};
    for (const [from, to] of Object.entries(LEGACY_DESKTOP_OPTIONS)) if (options[from] !== undefined) legacy[to] = options[from];
    return { ...legacy, ...explicit };
  }

  /** 解析宿主的桌面依赖：应用路径、可执行文件、原生助手与无助手时的进程快照。 */
  function desktopFor(hostAdapter) {
    const overrides = hostOptions(hostAdapter.id);
    const appPath = overrides.appPath ?? hostAdapter.resolveAppPath?.({ env, platform });
    const executable = overrides.executable ?? hostAdapter.resolveExecutable?.({ appPath, env, platform });
    const nativeBridge = overrides.nativeBridge !== undefined ? overrides.nativeBridge
      : (!overrides.snapshot && helperPath && appPath && hostAdapter.capabilities?.autoRelaunch && (platform === "darwin" || platform === "win32"))
        ? createNativeBridge({ helperPath, appPath, execFileImpl: options.execFileImpl, spawnImpl: options.spawnImpl, platform })
        : null;
    const fallbackSnapshot = overrides.snapshot ?? hostAdapter.createFallbackSnapshot?.({
      executable, execFileImpl: options.execFileImpl ?? execFileAsync, platform, ...(options.now ? { now: options.now } : {})
    }) ?? null;
    return { appPath, executable, nativeBridge, fallbackSnapshot };
  }

  return {
    home, env, hostPlatform: platform, helperPath, cards, hostOptions, desktopFor,
    lockPath: options.lockPath ?? defaultAgentLockPath(home),
    configStore: options.configStore ?? new CompanionConfig({
      path: options.configPath ?? env.AGENT_COMPANION_CONFIG_PATH ?? defaultCompanionConfigPath(home), execFileImpl: options.execFileImpl
    }),
    runtimeState: options.runtimeState ?? new RuntimeState({ path: options.runtimePath ?? defaultRuntimeStatePath(home) })
  };
}

// 整体状态：hosts 是每个运行中宿主的状态；forHostId 给出时另带 hostStatus（页面所在宿主）。
// Linux 不自动重开，卡片只在经应用菜单打开时加载：状态带 reopen: "menu" 供设置页改提示。
export function getAgentStatus({ available = true, pid = process.pid, config, hosts = {}, nativeHelper = "missing",
  hostPlatform = process.platform, forHostId = null } = {}) {
  const linux = hostPlatform === "linux";
  return {
    available, version: AGENT_VERSION, pid: available ? pid : null, autoRelaunch: !linux && config?.agent?.autoRelaunch === true,
    nativeHelper, ...(linux ? { reopen: "menu" } : {}),
    hosts,
    ...(forHostId ? { hostStatus: hosts[forHostId] ?? null } : {}),
    ...legacyAgentStatusFields(hosts)
  };
}

// 离线状态（`agent status`）：按锁文件与运行时状态判断 agent 是否在运行，按各宿主当前进程判断是否仍接着同一实例。
export async function readAgentStatus(options = {}) {
  const deps = createAgentDependencies(options);
  const adapters = listHosts().filter((hostAdapter) => hostEnabled(options, hostAdapter));
  const desktops = adapters.map((hostAdapter) => ({ hostAdapter, desktop: deps.desktopFor(hostAdapter) }));
  const [config, rawState, rawLock, snapshots] = await Promise.all([
    deps.configStore.loadV2(), deps.runtimeState.load(),
    readFile(deps.lockPath, "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error; }),
    Promise.all(desktops.map(async ({ hostAdapter, desktop }) => {
      const read = desktop.nativeBridge ? () => desktop.nativeBridge.snapshot() : desktop.fallbackSnapshot;
      return read ? toDesktopSnapshot(await read(), { parseArgs: hostAdapter.parseDebugArgs }) : null;
    }))
  ]);
  const state = decodeLegacyRuntimeState(rawState ?? {});
  let owner;
  try { owner = JSON.parse(rawLock); } catch {}
  const available = Boolean(owner?.pid && owner.pid === state.agentPid && owner.startedAt === state.startedAt
    && (options.isAlive ?? pidIsAlive)(owner.pid));
  const hosts = {};
  desktops.forEach(({ hostAdapter }, index) => {
    const hostState = readHostState(state, hostAdapter.id);
    hosts[hostAdapter.id] = desktopHostStatus({
      hostAdapter, snapshot: snapshots[index], available, lastEvent: hostState.lastEvent,
      attachment: hostState.key ? { key: hostState.key, port: hostState.port } : null
    });
  });
  return getAgentStatus({ available, pid: owner?.pid, config, hosts,
    nativeHelper: desktops.some(({ desktop }) => desktop.nativeBridge) ? "ok" : "missing", hostPlatform: deps.hostPlatform });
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
  let config;
  let watcher;
  let cardsTimer;
  let cardsWatcher = null;
  let watchdog;
  let updater = null;
  let stateWriter = null;
  // 每个已启用宿主一份运行时，按注册表遍历创建；没有主宿主，也没有按宿主名的分支。
  const runtimes = createHostRuntimes({ logger: { warn: (message) => logger.warn?.(message) } });
  const platforms = new Map();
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

  function buildAgentStatus(forHostId = null) {
    const hostIds = runtimes.ids();
    return getAgentStatus({
      available: !stopped, pid: processRef.pid, config, hosts: runtimes.statuses({ available: !stopped }),
      nativeHelper: hostIds.some((id) => runtimes.get(id)?.hasNativeHelper) ? "ok" : "missing",
      hostPlatform: deps.hostPlatform, forHostId
    });
  }

  const updateApi = {
    getUpdateStatus: () => updater?.status() ?? null,
    checkForUpdates: () => updater ? updater.check({ manual: true }) : null,
    applyUpdate: () => updater ? updater.apply() : null,
    acknowledgeUpdate: () => updater ? updater.acknowledge() : null
  };

  // 每个宿主会话拿到自己的平台对象：重启、代理检测与状态摘要都作用于这个宿主。
  function platformFor(hostId) {
    if (platforms.has(hostId)) return platforms.get(hostId);
    const api = {
      getAgentStatus: () => buildAgentStatus(hostId),
      canRestartHost: () => Boolean(runtimes.get(hostId)?.canRestart),
      requestHostRestart: params => runtimes.get(hostId)?.requestRestart?.(params) ?? Promise.resolve({ accepted: false, reason: "stopped" }),
      inspectHostProxy: () => runtimes.get(hostId)?.inspectProxy?.() ?? Promise.resolve({ supported: true, running: false, proxyPort: null }),
      restartHostWithProxy: restartOptions => restartWithProxy(api, restartOptions),
      ...updateApi
    };
    platforms.set(hostId, api);
    return api;
  }

  // 卡片目录：监听根目录（安装、卸载、更新卡片或开发中重新打包后不到一秒生效），另有 20 秒一次的低频兜底
  // （监听不可用、事件丢失时），都只在目录指纹变化时才重新读取，不用重启后台服务。
  let cardsRefreshing = null;
  function refreshCards() {
    cardsRefreshing ??= (async () => {
      try {
        if (await deps.cards.refresh()) logger.info?.(`[agent-companion] 卡片目录已更新：${deps.cards.list().map(({ id }) => id).join(", ")}`);
      } catch (error) { report(error); }
    })().finally(() => { cardsRefreshing = null; });
    return cardsRefreshing;
  }
  function scheduleCardsRefresh(delay = options.cardsRefreshMs ?? 20_000) {
    if (stopped || !deps.cards) return;
    clearTimer(cardsTimer);
    cardsTimer = setTimer(async () => {
      cardsTimer = null;
      await refreshCards();
      scheduleCardsRefresh();
    }, delay);
  }
  function watchCards() {
    if (!deps.cards || typeof deps.cards.watchRoots !== "function") return null;
    return deps.cards.watchRoots(() => scheduleCardsRefresh(300));
  }

  function hostDriverOptions(hostAdapter) {
    const hostId = hostAdapter.id;
    const hostState = stateWriter.host(hostId);
    const { nativeBridge, fallbackSnapshot, appPath, executable } = deps.desktopFor(hostAdapter);
    return {
      hostAdapter, configStore: deps.configStore, initialConfig: config, logger, platform: platformFor(hostId), cards: deps.cards,
      hostPlatform: deps.hostPlatform, helperPath: deps.helperPath, env: deps.env,
      nativeBridge, snapshot: fallbackSnapshot, appPath, executable,
      execFileImpl: options.execFileImpl, spawnImpl: options.spawnImpl,
      ...(options.notifyImpl ? { notifyImpl: options.notifyImpl } : {}),
      ...(options.waitForTargets ? { waitForTargets: options.waitForTargets } : {}),
      ...(options.reservePort ? { reservePort: options.reservePort } : {}),
      sessionFactory: options.sessionFactory ?? createHostSession,
      now, setTimer, clearTimer,
      seenKeys: hostState.handledKeys,
      lastAttemptAt: hostState.lastAttemptAt,
      onHandledKey: (key) => stateWriter.rememberHostKeys(hostId, [key]).catch(() => {}),
      onAttached: (entry) => stateWriter.updateHost(hostId, { port: entry.port, pid: entry.pid, key: entry.key }).catch(report),
      onDetached: () => stateWriter.updateHost(hostId, { port: null, pid: null, key: null }).catch(report),
      // 记录失败要传回状态机（冷却时间必须真的落盘才算一次尝试）。
      onRecord: (event, details, lastEvent) => stateWriter.updateHost(hostId, (host) => {
        const handledKeys = mergeHandledKeys(host.handledKeys,
          [details?.processKey, details?.key, ...(Array.isArray(details?.processKeys) ? details.processKeys : [])]);
        return {
          lastEvent,
          ...(event === "attempt" && Number.isFinite(details?.lastAttemptAt) ? { lastAttemptAt: details.lastAttemptAt } : {}),
          ...(handledKeys ? { handledKeys } : {})
        };
      }),
      ...deps.hostOptions(hostId)
    };
  }

  function stop() {
    if (stopping) return stopping;
    stopped = true;
    // 先停看门狗：正常退出期间的清理不应触发卡死判定。
    watchdog?.stop();
    watchdog = null;
    for (const signal of ["SIGTERM", "SIGINT"]) processRef.removeListener(signal, onSignal);
    if (watchParentStdin) processRef.stdin?.removeListener?.("end", onSignal);
    clearTimer(cardsTimer);
    cardsWatcher?.close();
    cardsWatcher = null;
    const updaterStopped = updater?.stop();
    stopping = (async () => {
      try {
        await updaterStopped?.catch(report);
        await runtimes.stop();
        try { await watcher?.close(); }
        finally {
          await stateWriter?.update((state) => ({ ...clearHostAttachments(state), agentPid: null }));
        }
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
    && deps.env.AGENT_COMPANION_PARENT_STDIN_SHUTDOWN === "1"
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
    stateWriter = createRuntimeStateWriter({
      store: deps.runtimeState, codec: legacyRuntimeStateCodec,
      initialState: decodeLegacyRuntimeState(await deps.runtimeState.load() ?? {})
    });
    await stateWriter.update((state) => ({ ...clearHostAttachments(state), agentPid: processRef.pid, daemonPid: null, startedAt: lock.startedAt }));
    for (const signal of ["SIGTERM", "SIGINT"]) processRef.once(signal, onSignal);
    if (watchParentStdin) {
      processRef.stdin.once("end", onSignal);
      processRef.stdin.resume?.();
    }
    watcher = await (options.watchConfig ?? watchCompanionConfig)({ config: deps.configStore,
      onChange: async next => {
        if (stopped) return;
        try { await runtimes.applyConfig(next); }
        finally { if (!stopped) { config = next; updater?.applyConfig(); } }
      }, onError: report });
    if (stopped) { await watcher.close(); await stopping; return { running: false, stop }; }
    if (options.updater !== false) {
      try {
        const install = await (options.detectInstallImpl ?? detectInstall)({ env: deps.env, hostPlatform: deps.hostPlatform });
        updater = (options.updaterFactory ?? createUpdater)({ currentVersion: AGENT_VERSION, install, env: deps.env,
          statePath: options.updateStatePath ?? defaultUpdateStatePath(deps.home), getConfig: () => config,
          logger, now, hostPlatform: deps.hostPlatform, setTimer, clearTimer,
          isMediaPlaying: () => runtimes.isMediaPlaying(),
          restart: restartForUpdate });
        await updater.start();
      } catch (error) {
        // 更新出问题不能影响卡片注入。
        report(error);
        updater = null;
      }
    }
    // 按注册表遍历已启用的宿主（测试默认只开缺省宿主，避免接触本机正在运行的其它应用）。
    for (const hostAdapter of listHosts()) {
      if (stopped) break;
      if (!hostEnabled(options, hostAdapter)) continue;
      const factory = options.hostFactories?.[hostAdapter.id] ?? createDesktopHostDriver;
      let driver;
      try { driver = factory(hostDriverOptions(hostAdapter)); }
      catch (error) { report(error); continue; }
      await runtimes.add(hostAdapter.id, driver);
    }
    scheduleCardsRefresh();
    cardsWatcher = watchCards();
    // 新版本启动（含自动更新后）把用户装过的 Agent Skill 跟到当前版本；不新增安装，失败只记日志。
    if (options.skillsSync !== false) void syncInstalledSkills({ home: deps.home, env: options.env, logger });
    return { running: true, stop, hosts: runtimes, platformFor, getAgentStatus: () => buildAgentStatus(), ...updateApi };
  } catch (error) {
    fileLogger?.error(`[agent-companion] agent 启动失败：${error.message}`);
    await stop();
    throw error;
  }
}
