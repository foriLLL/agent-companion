import { setTimeout as sleep } from "node:timers/promises";
import { ANTIGRAVITY_NOTIFICATIONS } from "../adapters/antigravity/descriptor.mjs";
import {
  DEFAULT_ANTIGRAVITY_APP,
  DEFAULT_ANTIGRAVITY_EXECUTABLE,
  antigravityHostAdapter,
  buildAntigravityLaunchArgs,
  createAntigravitySnapshot,
  isAntigravityDebugInstance,
  parseAntigravityDebugArgs,
  resolveAntigravityAppPath
} from "../adapters/antigravity/index.mjs";
import { createHostSupervisor } from "../core/host-supervisor.mjs";
import { reserveLoopbackPort } from "../launcher.mjs";
import { waitForCodexTargets } from "../targets.mjs";
import { createNativeBridge } from "./native-bridge.mjs";
import { createCodexSession } from "./session.mjs";

export {
  ANTIGRAVITY_NOTIFICATIONS,
  DEFAULT_ANTIGRAVITY_APP,
  DEFAULT_ANTIGRAVITY_EXECUTABLE,
  buildAntigravityLaunchArgs,
  createAntigravitySnapshot,
  isAntigravityDebugInstance,
  parseAntigravityDebugArgs,
  resolveAntigravityAppPath
};

export function createAntigravityHost({
  snapshot, sessionFactory = createCodexSession, waitForTargets = waitForCodexTargets,
  configStore, initialConfig, logger = console, platform, cards = null,
  hostPlatform = process.platform, env = process.env,
  appPath = resolveAntigravityAppPath({ env, platform: hostPlatform }),
  helperPath = null, nativeBridge,
  execFileImpl, spawnImpl, reservePort = reserveLoopbackPort,
  notifyImpl,
  now = Date.now,
  intervalMs = 3000, retryMs = 1000, maxRetryMs = 30_000,
  freshWindowMs, cooldownMs, stableAttachMs, quitTimeoutMs, seenKeys = [], lastAttemptAt = 0,
  onHandledKey = null, onAttached = null, onDetached = null, onRecord = null,
  setTimer = setTimeout, clearTimer = clearTimeout, sleepImpl = (ms, signal) => sleep(ms, undefined, { signal })
} = {}) {
  const bridge = nativeBridge !== undefined ? nativeBridge
    : (!snapshot && (hostPlatform === "darwin" || hostPlatform === "win32") && helperPath)
      ? createNativeBridge({ helperPath, appPath, execFileImpl, spawnImpl, platform: hostPlatform })
      : null;
  const fallbackSnapshot = snapshot ?? createAntigravitySnapshot({
    executable: antigravityHostAdapter.resolveExecutable({ appPath, env, platform: hostPlatform }),
    execFileImpl,
    platform: hostPlatform
  });

  const supervisor = createHostSupervisor({
    hostAdapter: antigravityHostAdapter,
    nativeBridge: bridge,
    fallbackSnapshot,
    useController: Boolean(bridge),
    sessionFactory,
    waitForTargets,
    targetTimeoutMs: 5000,
    buildSessionOptions: (entry, config) => ({
      port: entry.port,
      host: "antigravity",
      configStore,
      logger,
      platform,
      initialConfig: config,
      processRef: {},
      ...(cards ? { cards } : {})
    }),
    initialConfig,
    logger,
    hostPlatform,
    execFileImpl,
    notifyImpl,
    reservePort,
    now,
    pollIntervalMs: intervalMs,
    retryMs,
    maxRetryMs,
    setTimer,
    clearTimer,
    sleepImpl,
    seenKeys,
    lastAttemptAt,
    onHandledKey,
    onAttached,
    onDetached,
    onRecord,
    autoRelaunch: () => supervisorConfig?.agent?.autoRelaunch === true,
    ...(freshWindowMs !== undefined ? { freshWindowMs } : {}),
    ...(cooldownMs !== undefined ? { cooldownMs } : {}),
    ...(stableAttachMs !== undefined ? { stableAttachMs } : {}),
    ...(quitTimeoutMs !== undefined ? { quitTimeoutMs } : {})
  });
  let supervisorConfig = initialConfig;

  return {
    get attachment() {
      const att = supervisor.attachment;
      return att ? { pid: att.pid, port: att.port } : null;
    },
    get proxyPort() { return supervisor.proxyPort; },
    get canRestart() { return supervisor.canRestart; },
    requestRestart: (params = {}) => supervisor.requestRestart(params),
    inspectProxy: () => supervisor.inspectProxy(),
    get lastEvent() { return supervisor.lastEvent; },
    get controller() { return supervisor.controller; },
    getStatus: (opts) => supervisor.getStatus(opts),
    start: () => supervisor.start(),
    poll: () => supervisor.poll(),
    applyConfig: (next) => { supervisorConfig = next; return supervisor.applyConfig(next); },
    isMediaPlaying: () => supervisor.isMediaPlaying(),
    stop: () => supervisor.stop()
  };
}
