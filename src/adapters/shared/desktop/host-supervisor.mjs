import { setTimeout as sleep } from "node:timers/promises";
import { notifyDesktop } from "../../../daemon.mjs";
import { configuredProxyPort, reserveLoopbackPort } from "../../../launcher.mjs";
import { waitForHostTargets } from "../../../transports/cdp/targets.mjs";
import { AgentController } from "./controller.mjs";
import { parseDebugArgs } from "./debug-args.mjs";
import { toDesktopSnapshot } from "./snapshot.mjs";

const NOTIFICATION_COOLDOWN_MS = Object.freeze({ reopening: 15_000, "reopening-background": 15_000 });
const DEFAULT_NOTIFICATION_COOLDOWN_MS = 600_000;

/**
 * 即使注入的等待实现尚未响应取消，也不允许过期结果启动新的会话。
 */
export function abortable(operation, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    Promise.resolve().then(operation).then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

/**
 * 通用通知限频器：按宿主描述符提供的通知文案发送桌面提醒，同类提醒在冷却期内只发一次。
 */
export function createHostNotifier({
  notifications = {},
  linuxNotifications = {},
  hostPlatform = process.platform,
  now = Date.now,
  notifyImpl,
  execFileImpl,
  logger = console,
  logPrefix = "[agent-companion]"
} = {}) {
  const send = notifyImpl ?? ((title, message) => notifyDesktop(title, message, { platform: hostPlatform, execFileImpl }));
  const sentAt = new Map();

  return async function notify(kind, { closed = false } = {}) {
    const message = (hostPlatform === "linux" ? linuxNotifications[kind] : null) ?? notifications[kind];
    const previous = sentAt.get(kind);
    const cooldownMs = NOTIFICATION_COOLDOWN_MS[kind] ?? DEFAULT_NOTIFICATION_COOLDOWN_MS;
    if (closed || !message || (previous !== undefined && now() - previous < cooldownMs)) return;
    sentAt.set(kind, now());
    try { await send("Agent Companion", message); }
    catch (error) { logger.warn?.(`${logPrefix} 通知失败：${error?.message ?? error}`); }
  };
}

/**
 * 通用宿主会话连接管理器：封装单实例 attach / detach、CDP 目标等待、指数退避重试与配置转发。
 * 同一时刻至多维护一个活跃注入会话，切换实例时确保旧会话完全停止后再启动新会话。
 */
export function createHostConnector({
  hostId,
  displayName = hostId,
  waitForTargets = waitForHostTargets,
  targetTimeoutMs = 2000,
  sessionFactory,
  buildSessionOptions = (entry, config) => ({ port: entry.port, host: hostId, initialConfig: config }),
  retryMs = 300,
  maxRetryMs = 5000,
  sleepImpl = (ms, signal) => sleep(ms, undefined, { signal }),
  onAttached = null,
  onDetached = null,
  logger = console,
  logPrefix = "[agent-companion]"
} = {}) {
  let config = null;
  let current = null;
  let work = Promise.resolve();
  let closed = false;

  const logError = (error) => logger.warn?.(`${logPrefix} 会话连接失败：${error?.message ?? error}`);

  async function connect(entry) {
    let delay = retryMs;
    const { signal } = entry.abort;
    while (!signal.aborted && !closed) {
      try {
        await abortable(() => waitForTargets(entry.port, { timeoutMs: targetTimeoutMs, signal, host: hostId }), signal);
        signal.throwIfAborted();
        entry.session = sessionFactory(buildSessionOptions(entry, config));
        await entry.session.start();
        signal.throwIfAborted();
        if (typeof onAttached === "function") {
          await onAttached(entry);
          signal.throwIfAborted();
        }
        entry.ready = true;
        logger.info?.(`[agent-companion] 已接上 ${displayName}（pid ${entry.pid}，调试端口 ${entry.port}）`);
        return;
      } catch (error) {
        await entry.session?.stop("attach-retry").catch(logError);
        entry.session = null;
        if (signal.aborted || closed) return;
        logError(error);
        try { await abortable(() => sleepImpl(delay, signal), signal); }
        catch { return; }
        delay = Math.min(delay * 2, maxRetryMs);
      }
    }
  }

  function cancel(entry, reason) {
    entry.abort.abort();
    entry.ready = false;
    return Promise.resolve(entry.session?.stop(reason)).catch(logError);
  }

  return {
    setConfig(next) {
      config = next;
    },
    get current() { return current; },
    get attachment() {
      return current?.ready ? { pid: current.pid, key: current.key, port: current.port, proxyPort: current.proxyPort ?? null } : null;
    },
    async attach({ pid, key, port, proxyPort = null }) {
      const resolvedKey = key ?? `${pid}:${port}`;
      if (closed || current?.key === resolvedKey) return;
      const previous = current;
      const stopping = previous ? cancel(previous, "replaced") : Promise.resolve();
      const entry = { pid, key: resolvedKey, port, proxyPort, abort: new AbortController(), session: null, ready: false };
      current = entry;
      work = work.then(async () => {
        await stopping;
        if (!entry.abort.signal.aborted && !closed) await connect(entry);
      }).catch(logError);
    },
    async detach({ key, reason } = {}) {
      if (!current || (key && current.key !== key)) return;
      const entry = current;
      current = null;
      await cancel(entry, reason);
      await work;
      if (typeof onDetached === "function") await onDetached(entry);
    },
    async applyConfig(next) {
      config = next;
      await current?.session?.applyConfig(next);
    },
    isMediaPlaying() {
      const session = current?.ready ? current.session : null;
      return typeof session?.isMediaPlaying === "function" ? session.isMediaPlaying() : Promise.resolve(false);
    },
    async close(reason = "agent-stop") {
      if (closed) return;
      closed = true;
      await this.detach({ reason });
      await work;
    }
  };
}

/**
 * 经原生助手以本机随机调试端口启动宿主。proxyPort 由「以代理重启」显式给出时优先于配置：
 * 刚写入的配置可能还没经 watcher 送到这里。
 */
export async function launchDesktopHost({
  hostAdapter, nativeBridge, config, proxyPort, reservePort = reserveLoopbackPort, isStopped = () => false, ...options
}) {
  if (!nativeBridge) return { launched: false, reason: "native-helper-missing" };
  const port = await reservePort();
  if (isStopped()) return { launched: false, reason: "stopped" };
  const effectiveProxyPort = proxyPort !== undefined ? proxyPort : configuredProxyPort(config);
  const envSpec = typeof hostAdapter.buildLaunchEnv === "function" ? hostAdapter.buildLaunchEnv(effectiveProxyPort) : {};
  return nativeBridge.launch({ ...options, args: hostAdapter.buildLaunchArgs(port, effectiveProxyPort), ...envSpec });
}

/**
 * 桌面宿主状态摘要（纯函数）：按 DesktopSnapshot 与当前连接判断宿主是否在运行、是否已接上 Companion 自己的调试端口。
 * 常驻 agent 的实时状态与 `agent status` 的离线状态共用这一份判断。
 */
export function desktopHostStatus({ hostAdapter, snapshot = null, attachment = null, available = true, lastEvent = null }) {
  const instances = snapshot?.instances ?? [];
  const app = instances.find((entry) => entry.key === attachment?.key) ?? instances[0];
  const parsed = { known: Boolean(app?.arguments), debugPort: app?.debugPort ?? null, debugAddress: app?.debugAddress ?? null, proxyPort: app?.proxyPort ?? null };
  const isOurs = typeof hostAdapter.isDebugInstance === "function" ? hostAdapter.isDebugInstance(parsed) : true;
  return {
    id: hostAdapter.id,
    displayName: hostAdapter.displayName ?? hostAdapter.id,
    running: instances.length > 0,
    pid: app?.pid ?? null,
    attached: Boolean(available && attachment && app?.key === attachment.key && isOurs && parsed.debugPort === attachment.port),
    port: parsed.debugPort,
    proxyPort: parsed.proxyPort,
    lastEvent: lastEvent ? { ...lastEvent } : null
  };
}

/**
 * 通用桌面宿主监管器（HostSupervisor）：
 * 统一任意注册宿主的 native watch / 轮询降级 / 退避重连 / 状态机驱动 / 会话 attach-detach /
 * 代理状态检测 / 温和重启 / 通知限频与状态汇报逻辑，不含任何宿主名硬编码。
 * 原生助手与轮询快照一律先归一为 DesktopSnapshot。
 */
export function createHostSupervisor({
  hostAdapter,
  nativeBridge = null,
  fallbackSnapshot = null,
  useController = Boolean(nativeBridge),
  sessionFactory,
  waitForTargets = waitForHostTargets,
  targetTimeoutMs = 5000,
  buildSessionOptions,
  initialConfig,
  logger = console,
  hostPlatform = process.platform,
  execFileImpl,
  notifyImpl,
  reservePort = reserveLoopbackPort,
  now = Date.now,
  pollIntervalMs = 3000,
  retryMs = 1000,
  maxRetryMs = 30_000,
  watchRetryBaseMs = 1000,
  watchRetryMaxMs = 30_000,
  unrefTimers = true,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  sleepImpl = (ms, signal) => sleep(ms, undefined, { signal }),
  seenKeys = [],
  lastAttemptAt = 0,
  onHandledKey = null,
  onRecord = null,
  onAttached = null,
  onDetached = null,
  autoRelaunch,
  notifyWhenManual = false,
  freshWindowMs,
  cooldownMs,
  stableAttachMs,
  quitTimeoutMs
} = {}) {
  if (!hostAdapter?.id) throw new TypeError("HostSupervisor 需要有效的 hostAdapter");
  const hostId = hostAdapter.id;
  const displayName = hostAdapter.displayName ?? hostId;
  const logPrefix = `[agent-companion] ${displayName}`;
  const log = (message) => logger.warn?.(`${logPrefix}：${message}`);
  const parseArgs = typeof hostAdapter.parseDebugArgs === "function" ? hostAdapter.parseDebugArgs : parseDebugArgs;
  const readSnapshot = async () => toDesktopSnapshot(
    await (nativeBridge ? nativeBridge.snapshot() : fallbackSnapshot()),
    { parseArgs, now }
  );

  let config = initialConfig;
  let running = false;
  let timer = null;
  let pendingTimer = null;
  let retryTimer = null;
  let watchRetryMs = watchRetryBaseMs;
  let nativeWatch = null;
  let watchHealthy = false;
  let watchGeneration = 0;
  let latestSnapshot = null;
  let lastEvent = null;
  let polling = null;
  const warnedNonLoopback = new Set();
  const waits = new Map();

  const notify = createHostNotifier({
    notifications: hostAdapter.notifications,
    linuxNotifications: hostAdapter.linuxNotifications,
    hostPlatform,
    now,
    notifyImpl,
    execFileImpl,
    logger,
    logPrefix
  });

  const connector = createHostConnector({
    hostId,
    displayName,
    waitForTargets,
    targetTimeoutMs,
    sessionFactory,
    buildSessionOptions: buildSessionOptions ?? ((entry, cfg) => ({
      port: entry.port,
      host: hostId,
      initialConfig: cfg,
      processRef: {}
    })),
    retryMs,
    maxRetryMs,
    sleepImpl,
    onAttached,
    onDetached,
    logger,
    logPrefix
  });
  connector.setConfig(config);

  const pause = (ms) => new Promise((resolvePause) => {
    if (!running) return resolvePause();
    const handle = setTimer(() => { waits.delete(handle); resolvePause(); }, ms);
    waits.set(handle, resolvePause);
  });

  const controllerAdapter = {
    async snapshot() {
      const value = await readSnapshot();
      if (running && (!latestSnapshot || value.observedAt >= latestSnapshot.observedAt)) latestSnapshot = value;
      return value;
    },
    quit: (options) => (nativeBridge ? nativeBridge.quit(options) : Promise.resolve({ accepted: false, reason: "native-helper-missing" })),
    show: (options) => (nativeBridge ? nativeBridge.show(options) : Promise.resolve({ shown: false })),
    async launch(options = {}) {
      if (!nativeBridge || !running) return { launched: false, reason: !running ? "stopped" : "native-helper-missing" };
      return launchDesktopHost({ ...options, hostAdapter, nativeBridge, config, reservePort, isStopped: () => !running });
    },
    attach: ({ pid, key, port }) => { void connector.attach({ pid, key, port }); },
    detach: ({ key, reason } = {}) => connector.detach({ key, reason }),
    async record(event, details = {}) {
      if (!running) return;
      lastEvent = { event, at: now() };
      const keys = [details.processKey, details.key, ...(Array.isArray(details.processKeys) ? details.processKeys : [])];
      for (const key of keys) {
        if (typeof key === "string" && key) await Promise.resolve(onHandledKey?.(key)).catch(() => {});
      }
      if (typeof onRecord === "function") await onRecord(event, details, lastEvent);
      logger.info?.(`${logPrefix} ${event} ${JSON.stringify(details)}`);
    },
    async notify(kind, details = {}) {
      if (running && typeof details?.processKey === "string" && details.processKey) {
        await Promise.resolve(onHandledKey?.(details.processKey)).catch(() => {});
      }
      await notify(kind, { closed: !running });
    }
  };

  const controller = useController ? new AgentController({
    adapter: controllerAdapter,
    now,
    sleep: pause,
    seenKeys,
    lastAttemptAt,
    autoRelaunch: autoRelaunch ?? (() => Boolean(nativeBridge && config?.agent?.autoRelaunch === true)),
    notifyWhenManual,
    parseArgs,
    ...(typeof hostAdapter.isDebugInstance === "function" ? { isOurs: hostAdapter.isDebugInstance } : {}),
    ...(freshWindowMs !== undefined ? { freshWindowMs } : {}),
    ...(cooldownMs !== undefined ? { cooldownMs } : {}),
    ...(stableAttachMs !== undefined ? { stableAttachMs } : {}),
    ...(quitTimeoutMs !== undefined ? { quitTimeoutMs } : {})
  }) : null;

  async function acceptSnapshot(raw) {
    if (!running || !controller) return;
    const value = toDesktopSnapshot(raw, { parseArgs, now });
    if (latestSnapshot && value.observedAt < latestSnapshot.observedAt) return;
    latestSnapshot = value;
    await controller.handleSnapshot(value);
    if (running && controller.pendingLaunch && !pendingTimer) {
      pendingTimer = setTimer(() => { pendingTimer = null; void poll(); }, 300);
    }
  }

  async function pollOnce() {
    if (controller) {
      await acceptSnapshot(await readSnapshot());
      return;
    }
    if (typeof fallbackSnapshot !== "function") return;
    const value = await readSnapshot();
    latestSnapshot = value;
    const app = value.instances.find((entry) => entry.debugPort !== null && entry.loopback);
    for (const entry of value.instances) {
      if (entry.debugPort === null || entry.loopback || warnedNonLoopback.has(entry.pid)) continue;
      warnedNonLoopback.add(entry.pid);
      log(`调试端口监听在 ${entry.debugAddress}，不是本机地址，已跳过`);
    }
    if (app) await connector.attach({ pid: app.pid, key: app.key, port: app.debugPort, proxyPort: app.proxyPort });
    else await connector.detach({ reason: "app-exit" });
  }

  function poll() {
    if (!running) return Promise.resolve();
    polling ??= pollOnce().catch((error) => log(`查看进程失败：${error?.message ?? error}`)).finally(() => { polling = null; });
    return polling;
  }

  function schedulePoll() {
    if (!running || timer || (nativeBridge && watchHealthy)) return;
    timer = setTimer(() => {
      timer = null;
      void poll().finally(schedulePoll);
    }, pollIntervalMs);
    if (unrefTimers) timer?.unref?.();
  }

  function startWatch() {
    if (!running || !nativeBridge) return;
    const generation = ++watchGeneration;
    const startedAt = now();
    let ended = false;
    const onExit = (error) => {
      if (!running || generation !== watchGeneration || ended) return;
      ended = true;
      nativeWatch?.close();
      nativeWatch = null;
      watchHealthy = false;
      log(error?.message ?? "原生助手 watch 已退出");
      schedulePoll();
      retryTimer = setTimer(() => { retryTimer = null; startWatch(); }, watchRetryMs);
      if (unrefTimers) retryTimer?.unref?.();
      watchRetryMs = Math.min(watchRetryMs * 2, watchRetryMaxMs);
    };
    try {
      const handle = nativeBridge.watch({
        onSnapshot: (value) => {
          if (!running || ended || generation !== watchGeneration) return;
          if (now() - startedAt >= 30_000) watchRetryMs = watchRetryBaseMs;
          watchHealthy = true;
          clearTimer(timer);
          timer = null;
          void acceptSnapshot(value).catch((error) => log(`处理快照失败：${error?.message ?? error}`));
        },
        onExit
      });
      if (ended) handle.close();
      else nativeWatch = handle;
    } catch (error) { onExit(error); }
  }

  function attachedProxyPort() {
    const attachment = connector.attachment;
    if (!attachment) return null;
    if (!controller) return attachment.proxyPort;
    return latestSnapshot?.instances.find((entry) => entry.key === attachment.key)?.proxyPort ?? null;
  }

  async function inspectProxy() {
    if (!hostAdapter.capabilities?.proxyLaunch) return { supported: false, running: null, proxyPort: null };
    if (hostPlatform !== "darwin" && hostPlatform !== "win32") return { supported: false, running: null, proxyPort: null };
    if (!nativeBridge && typeof fallbackSnapshot !== "function") return { supported: false, running: null, proxyPort: null };
    const { instances } = await readSnapshot();
    const current = connector.current;
    const app = instances.find((entry) => (current?.key && entry.key === current.key) || (current?.pid && entry.pid === current.pid))
      ?? instances.find((entry) => entry.debugPort !== null && entry.loopback)
      ?? instances[0];
    return { supported: true, running: instances.length > 0, proxyPort: app?.proxyPort ?? null };
  }

  function getStatus({ available = true } = {}) {
    const attachment = connector.attachment;
    if (controller && latestSnapshot) {
      return desktopHostStatus({ hostAdapter: { ...hostAdapter, displayName }, snapshot: latestSnapshot, attachment, available, lastEvent });
    }
    return {
      id: hostId,
      displayName,
      attached: Boolean(available && attachment),
      pid: attachment?.pid ?? null,
      port: attachment?.port ?? null,
      proxyPort: attachedProxyPort(),
      lastEvent: lastEvent ? { ...lastEvent } : null
    };
  }

  return {
    id: hostId,
    displayName,
    hostAdapter,
    get attachment() {
      const att = connector.attachment;
      return att ? { pid: att.pid, port: att.port, key: att.key } : null;
    },
    get proxyPort() { return attachedProxyPort(); },
    get canRestart() { return Boolean(nativeBridge && controller); },
    get hasNativeHelper() { return Boolean(nativeBridge); },
    get lastEvent() { return lastEvent ? { ...lastEvent } : null; },
    get controller() { return controller; },
    get snapshotValue() { return latestSnapshot; },
    // 会话自愈等运行期事件经同一条记录链路落到最近事件。
    record: (event, details) => controllerAdapter.record(event, details),
    requestRestart(params = {}) {
      if (!nativeBridge || !controller) return Promise.resolve({ accepted: false, reason: "native-helper-missing" });
      if (!running) return Promise.resolve({ accepted: false, reason: "stopped" });
      return controller.requestUserRestart(params);
    },
    inspectProxy,
    getStatus,
    async start() {
      if (running) return;
      running = true;
      if (nativeBridge) {
        startWatch();
        if (!watchHealthy) { await poll(); schedulePoll(); }
      } else {
        await poll();
        schedulePoll();
      }
    },
    poll,
    async applyConfig(next) {
      config = next;
      await connector.applyConfig(next);
    },
    isMediaPlaying() {
      return connector.isMediaPlaying();
    },
    async stop() {
      running = false;
      controller?.stop();
      nativeWatch?.close();
      nativeWatch = null;
      watchHealthy = false;
      for (const handle of [timer, pendingTimer, retryTimer]) clearTimer(handle);
      timer = null;
      pendingTimer = null;
      retryTimer = null;
      for (const [handle, resolvePause] of waits) { clearTimer(handle); resolvePause(); }
      waits.clear();
      await polling;
      await connector.close("agent-stop");
    }
  };
}
