import { createHostSupervisor } from "./host-supervisor.mjs";
import { createNativeBridge } from "./native-bridge.mjs";

/**
 * 桌面宿主驱动（HostDriver）：按宿主适配器的描述与桌面策略组装原生助手、进程快照、监管器与注入会话。
 * 三个桌面宿主走同一条路径，宿主差异只来自适配器字段：
 * - desktop.pollIntervalMs / targetTimeoutMs / retryMs / maxRetryMs：轮询与连接节奏；
 * - desktop.controlWithoutHelper：没有原生助手时仍用状态机（只观察、只接管 Companion 自己启动的实例）；
 * - desktop.notifyWhenManual(platform)：不能自动重开的平台是否提示用户手动重开；
 * - resolveAppPath / resolveExecutable / createFallbackSnapshot / buildLaunchArgs / parseDebugArgs 等。
 *
 * 注入会话（sessionFactory）由组合入口提供：驱动只负责桌面进程，不认识传输与卡片服务。
 * 返回值即 HostDriver：start / stop / applyConfig / isMediaPlaying / getStatus / inspectProxy / requestRestart。
 */
export function createDesktopHostDriver({
  hostAdapter,
  hostPlatform = process.platform,
  env = process.env,
  helperPath = null,
  appPath,
  executable,
  nativeBridge,
  snapshot,
  sessionFactory,
  configStore,
  initialConfig,
  logger = console,
  platform,
  cards = null,
  execFileImpl,
  spawnImpl,
  intervalMs,
  pollIntervalMs = intervalMs,
  ...supervisorOptions
} = {}) {
  if (!hostAdapter?.id) throw new TypeError("桌面宿主驱动需要有效的 hostAdapter");
  if (typeof sessionFactory !== "function") throw new TypeError("桌面宿主驱动需要 sessionFactory");
  const desktop = hostAdapter.desktop ?? {};
  const hostId = hostAdapter.id;
  const targetAppPath = appPath ?? hostAdapter.resolveAppPath?.({ env, platform: hostPlatform });
  const helperPlatform = hostPlatform === "darwin" || hostPlatform === "win32";
  const bridge = nativeBridge !== undefined
    ? nativeBridge
    : (!snapshot && helperPlatform && helperPath && targetAppPath && hostAdapter.capabilities?.autoRelaunch)
      ? createNativeBridge({ helperPath, appPath: targetAppPath, execFileImpl, spawnImpl, platform: hostPlatform })
      : null;
  const fallbackSnapshot = snapshot ?? hostAdapter.createFallbackSnapshot?.({
    executable: executable ?? hostAdapter.resolveExecutable?.({ appPath: targetAppPath, env, platform: hostPlatform }),
    execFileImpl,
    platform: hostPlatform,
    ...(supervisorOptions.now ? { now: supervisorOptions.now } : {})
  });

  let supervisor;
  supervisor = createHostSupervisor({
    hostAdapter,
    nativeBridge: bridge,
    fallbackSnapshot,
    useController: Boolean(bridge) || desktop.controlWithoutHelper === true,
    notifyWhenManual: !bridge && typeof desktop.notifyWhenManual === "function" && desktop.notifyWhenManual(hostPlatform),
    sessionFactory,
    buildSessionOptions: (entry, config) => ({
      port: entry.port,
      host: hostId,
      configStore,
      logger,
      platform,
      initialConfig: config,
      processRef: {},
      ...(cards ? { cards } : {}),
      // 会话自愈（断开重连）记为最近事件，`agent status` 可见。
      onEvent: (event, details) => supervisor.record(event, details)
    }),
    initialConfig,
    logger,
    hostPlatform,
    execFileImpl,
    ...(pollIntervalMs ?? desktop.pollIntervalMs ? { pollIntervalMs: pollIntervalMs ?? desktop.pollIntervalMs } : {}),
    ...(desktop.targetTimeoutMs ? { targetTimeoutMs: desktop.targetTimeoutMs } : {}),
    ...(desktop.retryMs ? { retryMs: desktop.retryMs } : {}),
    ...(desktop.maxRetryMs ? { maxRetryMs: desktop.maxRetryMs } : {}),
    ...supervisorOptions
  });
  return supervisor;
}
