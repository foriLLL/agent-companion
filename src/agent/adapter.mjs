import { setTimeout as sleep } from "node:timers/promises";
import { CODEX_LINUX_NOTIFICATIONS, CODEX_NOTIFICATIONS } from "../adapters/codex/descriptor.mjs";
import { codexHostAdapter } from "../adapters/codex/index.mjs";
import { createHostConnector, createHostNotifier } from "../core/host-supervisor.mjs";
import { configuredProxyPort, DEFAULT_CODEX_EXECUTABLE, reserveLoopbackPort } from "../launcher.mjs";
import { RuntimeState, mergeHandledKeys, mergeHostState, readHostState } from "../runtime-state.mjs";
import { waitForCodexTargets } from "../targets.mjs";
import { createCodexSession } from "./session.mjs";

export const AGENT_NOTIFICATIONS = CODEX_NOTIFICATIONS;

export function createAgentAdapter({
  hostAdapter = codexHostAdapter,
  nativeBridge = null, fallbackSnapshot, configStore, initialConfig, initialState = {},
  runtimeState = new RuntimeState(), executable = DEFAULT_CODEX_EXECUTABLE, platform, cards = null,
  logger = console, now = Date.now, pid = process.pid, hostPlatform = process.platform,
  reservePort = reserveLoopbackPort, sessionFactory = createCodexSession,
  waitForTargets = waitForCodexTargets, execFileImpl, notifyImpl,
  sleepImpl = (ms, signal) => sleep(ms, undefined, { signal }),
  retryMs = 300, maxRetryMs = 5000
} = {}) {
  const hostId = hostAdapter.id;
  let config = initialConfig;
  let state = initialState ?? {};
  let writes = Promise.resolve();
  let latestSnapshot = null;
  let closed = false;

  const notifyDesktopWithCooldown = createHostNotifier({
    notifications: hostAdapter.notifications ?? AGENT_NOTIFICATIONS,
    linuxNotifications: hostAdapter.linuxNotifications ?? CODEX_LINUX_NOTIFICATIONS,
    hostPlatform,
    now,
    notifyImpl,
    execFileImpl,
    logger
  });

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

  function persistHostPatch(targetHostId, patchOrUpdater) {
    return persist((currentState) => {
      const currentHost = readHostState(currentState, targetHostId);
      const patch = typeof patchOrUpdater === "function" ? patchOrUpdater(currentHost, currentState) : patchOrUpdater;
      if (!patch) return null;
      return mergeHostState(currentState, targetHostId, patch);
    });
  }

  const connector = createHostConnector({
    hostId,
    displayName: hostAdapter.displayName,
    waitForTargets,
    targetTimeoutMs: 2000,
    sessionFactory,
    buildSessionOptions: (entry, currentConfig) => ({
      port: entry.port,
      ...(hostId === "codex" ? {} : { host: hostId }),
      configStore,
      executable,
      logger,
      platform,
      initialConfig: currentConfig,
      processRef: {},
      ...(cards ? { cards } : {}),
      // 会话自愈（断开重连）记为最近事件，`agent status` 可见。
      onEvent: (event, details) => adapter.record(event, details)
    }),
    retryMs,
    maxRetryMs,
    sleepImpl,
    onAttached: (entry) => persistHostPatch(hostId, { port: entry.port, pid: entry.pid, key: entry.key }),
    onDetached: () => persistHostPatch(hostId, { port: null, pid: null, key: null }),
    logger
  });
  connector.setConfig(config);

  function clearHostAttachments(currentState) {
    let next = mergeHostState(currentState, hostId, { port: null, pid: null, key: null });
    for (const id of Object.keys(next.hosts ?? {})) {
      if (id !== hostId) next = mergeHostState(next, id, { port: null, pid: null, key: null });
    }
    return next;
  }

  const adapter = {
    initialize: (startedAt = now()) => persist((currentState) => ({
      ...clearHostAttachments(currentState),
      agentPid: pid,
      daemonPid: null,
      startedAt
    })),
    observe(snapshot) { latestSnapshot = snapshot; },
    get snapshotValue() { return latestSnapshot; },
    get attachment() {
      const att = connector.attachment;
      return att ? { pid: att.pid, key: att.key, port: att.port } : null;
    },
    get state() { return state; },
    async snapshot() {
      const snapshot = await (nativeBridge ? nativeBridge.snapshot() : fallbackSnapshot());
      if (!closed && (!latestSnapshot || snapshot.now >= latestSnapshot.now)) latestSnapshot = snapshot;
      return snapshot;
    },
    quit: (options) => (nativeBridge ? nativeBridge.quit(options) : Promise.resolve({ accepted: false, reason: "native-helper-missing" })),
    show: (options) => (nativeBridge ? nativeBridge.show(options) : Promise.resolve({ shown: false })),
    // proxyPort 由「以代理重启」显式给出时优先于配置：刚写入的配置可能还没经 watcher 送到这里。
    async launch({ proxyPort: requestedProxyPort, ...options } = {}) {
      if (!nativeBridge || closed) return { launched: false, reason: closed ? "stopped" : "native-helper-missing" };
      const port = await reservePort();
      if (closed) return { launched: false, reason: "stopped" };
      const proxyPort = requestedProxyPort !== undefined ? requestedProxyPort : configuredProxyPort(config);
      return nativeBridge.launch({
        ...options,
        args: hostAdapter.buildLaunchArgs(port, proxyPort),
        ...hostAdapter.buildLaunchEnv(proxyPort)
      });
    },
    attach: (entry) => connector.attach(entry),
    detach: (options) => connector.detach(options),
    async applyConfig(next) {
      config = next;
      await connector.applyConfig(next);
    },
    isMediaPlaying: () => connector.isMediaPlaying(),
    async record(event, details = {}) {
      if (closed) return;
      const keys = [details.processKey, details.key, ...(Array.isArray(details.processKeys) ? details.processKeys : [])];
      await persistHostPatch(hostId, (currentHost) => {
        const handledKeys = mergeHandledKeys(currentHost.handledKeys, keys);
        return {
          lastEvent: { event, at: now() },
          ...(event === "attempt" ? { lastAttemptAt: details.lastAttemptAt } : {}),
          ...(handledKeys ? { handledKeys } : {})
        };
      });
      logger.info?.(`[agent-companion] ${event} ${JSON.stringify(details)}`);
    },
    async updateHostState(targetHostId, patchOrUpdater) {
      if (closed || !targetHostId) return;
      await persistHostPatch(targetHostId, patchOrUpdater).catch(() => {});
    },
    async rememberHostKey(targetHostId, key) {
      if (closed || !targetHostId || !key) return;
      await persistHostPatch(targetHostId, (currentHost) => {
        const handledKeys = mergeHandledKeys(currentHost.handledKeys, [key]);
        return handledKeys ? { handledKeys } : null;
      }).catch(() => {});
    },
    async rememberAntigravityKey(key) {
      return adapter.rememberHostKey("antigravity", key);
    },
    async notify(kind, details = {}) {
      if (!closed && details?.processKey) {
        await adapter.rememberHostKey(hostId, details.processKey);
      }
      await notifyDesktopWithCooldown(kind, { closed });
    },
    async close() {
      if (closed) return;
      closed = true;
      await connector.close("agent-stop");
      await persist((currentState) => ({
        ...clearHostAttachments(currentState),
        agentPid: null
      }));
    }
  };
  return adapter;
}
