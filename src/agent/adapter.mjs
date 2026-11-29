import { setTimeout as sleep } from "node:timers/promises";
import { buildCodexLaunchArgs, buildProxyLaunchEnv, configuredProxyPort, DEFAULT_CODEX_EXECUTABLE, reserveLoopbackPort } from "../launcher.mjs";
import { notifyDesktop } from "../daemon.mjs";
import { RuntimeState } from "../runtime-state.mjs";
import { waitForCodexTargets } from "../targets.mjs";
import { createCodexSession } from "./session.mjs";

const PROCESS_KEY = /^\d+:\d+$/;
const MAX_HANDLED_KEYS = 32;
function mergeHandledKeys(existing = [], additions = []) {
  const list = Array.isArray(existing) ? existing.filter(key => typeof key === "string" && PROCESS_KEY.test(key)) : [];
  let changed = false;
  for (const key of additions) {
    if (typeof key !== "string" || !PROCESS_KEY.test(key) || list.includes(key)) continue;
    list.push(key);
    changed = true;
  }
  return changed ? list.slice(-MAX_HANDLED_KEYS) : null;
}
export const AGENT_NOTIFICATIONS = Object.freeze({
  "needs-restart": "Companion 未加载：退出并重新打开 Codex 即可显示卡片。",
  skipped: "本次未自动加载 Companion，下次打开 Codex 时生效。",
  cooldown: "Companion 刚刚尝试过自动重开，本次已跳过；请稍等两分钟后再重启 Codex 以加载卡片。",
  "relaunch-failed": "Codex 自动重开失败，请手动打开 Codex。",
  reopening: "正在为 Codex 开启调试端口并重开，请稍候…",
  "reopening-background": "正在后台为 Codex 开启调试端口并重开，不打断当前窗口…"
});
const NOTIFICATION_COOLDOWN_MS = Object.freeze({ reopening: 15_000, "reopening-background": 15_000 });
// Linux 不自动重开：卡片只在经应用菜单（Companion 覆盖的启动入口）打开时加载。
const LINUX_NOTIFICATIONS = Object.freeze({
  "needs-restart": "Companion 未加载：退出 ChatGPT 后从应用菜单重新打开即可显示卡片（终端直接运行 chatgpt 不会加载）。"
});

// 即使注入的等待实现尚未响应取消，也不允许过期结果启动新的会话。
function abortable(operation, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    Promise.resolve().then(operation).then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

export function createAgentAdapter({
  nativeBridge = null, fallbackSnapshot, configStore, initialConfig, initialState = {},
  runtimeState = new RuntimeState(), executable = DEFAULT_CODEX_EXECUTABLE, platform, cards = null,
  logger = console, now = Date.now, pid = process.pid, hostPlatform = process.platform,
  reservePort = reserveLoopbackPort, sessionFactory = createCodexSession,
  waitForTargets = waitForCodexTargets, execFileImpl,
  notifyImpl = (title, message) => notifyDesktop(title, message, { platform: hostPlatform, execFileImpl }),
  sleepImpl = (ms, signal) => sleep(ms, undefined, { signal }),
  retryMs = 300, maxRetryMs = 5000
} = {}) {
  let config = initialConfig;
  let state = initialState ?? {};
  let writes = Promise.resolve();
  let current = null;
  let work = Promise.resolve();
  let latestSnapshot = null;
  let closed = false;
  const notifications = new Map();
  const log = error => logger.warn?.(`[agent-companion] 会话连接失败：${error.message ?? error}`);

  function persist(patchOrUpdater) {
    const operation = writes.then(async () => {
      const patch = typeof patchOrUpdater === "function" ? patchOrUpdater(state) : patchOrUpdater;
      if (!patch) return;
      const next = { ...state, ...patch };
      await runtimeState.save(next);
      state = next;
    });
    writes = operation.catch(() => {});
    return operation;
  }

  async function connect(entry) {
    let delay = retryMs;
    const { signal } = entry.abort;
    while (!signal.aborted && !closed) {
      try {
        await abortable(() => waitForTargets(entry.port, { timeoutMs: 2000, signal }), signal);
        signal.throwIfAborted();
        entry.session = sessionFactory({ port: entry.port, configStore, executable, logger, platform,
          initialConfig: config, processRef: {}, ...(cards ? { cards } : {}),
          // 会话自愈（断开重连）记为最近事件，`agent status` 可见。
          onEvent: (event, details) => adapter.record(event, details) });
        await entry.session.start();
        signal.throwIfAborted();
        await persist({ port: entry.port, codexPid: entry.pid, codexKey: entry.key });
        signal.throwIfAborted();
        entry.ready = true;
        return;
      } catch (error) {
        await entry.session?.stop("attach-retry").catch(log);
        entry.session = null;
        if (signal.aborted || closed) return;
        log(error);
        try { await abortable(() => sleepImpl(delay, signal), signal); }
        catch { return; }
        delay = Math.min(delay * 2, maxRetryMs);
      }
    }
  }

  function cancel(entry, reason) {
    entry.abort.abort();
    entry.ready = false;
    return Promise.resolve(entry.session?.stop(reason)).catch(log);
  }

  const adapter = {
    initialize: (startedAt = now()) => persist({ agentPid: pid, daemonPid: null, startedAt, port: null, codexPid: null, codexKey: null }),
    observe(snapshot) { latestSnapshot = snapshot; },
    get snapshotValue() { return latestSnapshot; },
    get attachment() { return current?.ready ? { pid: current.pid, key: current.key, port: current.port } : null; },
    get state() { return state; },
    async snapshot() {
      const snapshot = await (nativeBridge ? nativeBridge.snapshot() : fallbackSnapshot());
      if (!closed && (!latestSnapshot || snapshot.now >= latestSnapshot.now)) latestSnapshot = snapshot;
      return snapshot;
    },
    quit: options => nativeBridge ? nativeBridge.quit(options) : Promise.resolve({ accepted: false, reason: "native-helper-missing" }),
    show: options => nativeBridge ? nativeBridge.show(options) : Promise.resolve({ shown: false }),
    // proxyPort 由「以代理重启」显式给出时优先于配置：刚写入的配置可能还没经 watcher 送到这里。
    async launch({ proxyPort: requestedProxyPort, ...options } = {}) {
      if (!nativeBridge || closed) return { launched: false, reason: closed ? "stopped" : "native-helper-missing" };
      const port = await reservePort();
      if (closed) return { launched: false, reason: "stopped" };
      const proxyPort = requestedProxyPort !== undefined ? requestedProxyPort : configuredProxyPort(config);
      return nativeBridge.launch({ ...options, args: buildCodexLaunchArgs(port, proxyPort), ...buildProxyLaunchEnv(proxyPort) });
    },
    async attach({ pid: codexPid, key, port }) {
      if (closed || current?.key === key) return;
      const previous = current;
      const stopping = previous ? cancel(previous, "replaced") : Promise.resolve();
      const entry = { pid: codexPid, key, port, abort: new AbortController(), session: null, ready: false };
      current = entry;
      // 不把 CDP 就绪等待交给状态机。旧会话完全停止后，后台才创建下一个。
      work = work.then(async () => {
        await stopping;
        if (!entry.abort.signal.aborted && !closed) await connect(entry);
      }).catch(log);
    },
    async detach({ key, reason } = {}) {
      if (!current || (key && current.key !== key)) return;
      const entry = current;
      current = null;
      await cancel(entry, reason);
      await work;
      await persist({ port: null, codexPid: null, codexKey: null });
    },
    async applyConfig(next) {
      config = next;
      await current?.session?.applyConfig(next);
    },
    // 没有连上 Codex 时不会有卡片在播放。
    isMediaPlaying() {
      const session = current?.ready ? current.session : null;
      return typeof session?.isMediaPlaying === "function" ? session.isMediaPlaying() : Promise.resolve(false);
    },
    async record(event, details = {}) {
      if (closed) return;
      const keys = [details.processKey, details.key, ...(Array.isArray(details.processKeys) ? details.processKeys : [])];
      await persist(currentState => {
        const handledKeys = mergeHandledKeys(currentState.handledKeys, keys);
        return {
          lastEvent: { event, at: now() },
          ...(event === "attempt" ? { lastAttemptAt: details.lastAttemptAt } : {}),
          ...(handledKeys ? { handledKeys } : {})
        };
      });
      logger.info?.(`[agent-companion] ${event} ${JSON.stringify(details)}`);
    },
    async rememberAntigravityKey(key) {
      if (closed) return;
      await persist(currentState => {
        const antigravityHandledKeys = mergeHandledKeys(currentState.antigravityHandledKeys, [key]);
        return antigravityHandledKeys ? { antigravityHandledKeys } : null;
      }).catch(() => {});
    },
    async notify(kind, details = {}) {
      if (!closed && details?.processKey) {
        await persist(currentState => {
          const handledKeys = mergeHandledKeys(currentState.handledKeys, [details.processKey]);
          return handledKeys ? { handledKeys } : null;
        }).catch(() => {});
      }
      const message = (hostPlatform === "linux" ? LINUX_NOTIFICATIONS[kind] : null) ?? AGENT_NOTIFICATIONS[kind];
      const previous = notifications.get(kind);
      const cooldownMs = NOTIFICATION_COOLDOWN_MS[kind] ?? 600_000;
      if (closed || !message || (previous !== undefined && now() - previous < cooldownMs)) return;
      notifications.set(kind, now());
      try { await notifyImpl("Agent Companion", message); }
      catch (error) { logger.warn?.(`[agent-companion] 通知失败：${error.message}`); }
    },
    async close() {
      if (closed) return;
      closed = true;
      await adapter.detach({ reason: "agent-stop" });
      await work;
      await persist({ agentPid: null, port: null, codexPid: null, codexKey: null });
    }
  };
  return adapter;
}
