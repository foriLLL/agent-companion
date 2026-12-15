import { join } from "node:path";
import { requireHost } from "../../adapters/index.mjs";
import { isSafeSessionId } from "../../core/host-contract.mjs";
import { registerMediaInterceptPort, toMediaInterceptUrl } from "../media/media-intercept.mjs";
import { companionDataDir } from "../paths.mjs";
import { CARD_API_VERSION } from "../registry/manifest.mjs";
import { rpcError } from "./errors.mjs";

export { CARD_API_VERSION };

async function unsupportedOpen(displayName) {
  throw rpcError("UNSUPPORTED", `请在 ${displayName} 侧栏里打开这个会话`);
}

/**
 * 一个宿主会话共享的平台能力，按宿主注册表与能力矩阵门控提供，未知宿主直接抛 UNKNOWN_HOST（不再静默回退）：
 * - host：宿主 ID 字符串（兼容 CARD_API_VERSION = 1 及第三方卡片 `api.host === "codex"` 判断）
 * - hostInfo：{ id, displayName, capabilities, storageSuffix }
 * - sessions（需 capabilities.sessions 或显式 sessionsFactory）：source、isValidId(id)、open(id)、listRecentUserSessions(options)
 * - planHint（需 capabilities.planHint）：{ create(options) }
 * - quota（需 capabilities.quota）：{ create(options) }
 * - app（需 capabilities.proxyLaunch 或显式 control）：inspectProxy()、restartWithProxy(options)、launchEnvironment(proxyPort, env)
 * - codex（仅在 Codex 宿主下保留的 v1 兼容层）：inspectProxy、launchEnvironment、createPlanHint
 * - media.interceptor：CDP 媒体拦截端口登记表
 */
export function createHostApi({
  host = "codex", inspectCodexProxy, control = {}, platform = process.platform, execFileImpl,
  sessionsFactory
} = {}) {
  const adapter = requireHost(host);
  const capabilities = adapter.capabilities;
  const hostInfo = Object.freeze({
    id: adapter.id,
    displayName: adapter.displayName,
    capabilities,
    storageSuffix: adapter.storageSuffix
  });

  let sessions = undefined;
  if (capabilities.sessions || typeof sessionsFactory === "function") {
    let source = null;
    const factory = typeof sessionsFactory === "function"
      ? sessionsFactory
      : () => adapter.createSessions();
    const isValidId = adapter.isValidSessionId ?? isSafeSessionId;
    const open = typeof adapter.openThread === "function"
      ? (id) => adapter.openThread(id, { platform, execFileImpl })
      : () => unsupportedOpen(adapter.displayName);
    sessions = Object.freeze({
      get source() { return source ??= factory(); },
      isValidId: (id) => isValidId(id),
      open,
      listRecentUserSessions: (options) => sessions.source.listRecentUserSessions(options)
    });
  }

  const planHint = capabilities.planHint && typeof adapter.createPlanHint === "function"
    ? Object.freeze({ create: (options) => adapter.createPlanHint(options) })
    : undefined;

  const quota = capabilities.quota && typeof adapter.createQuotaService === "function"
    ? Object.freeze({ create: (options) => adapter.createQuotaService(options) })
    : undefined;

  const inspectDefaultProxy = inspectCodexProxy ?? (typeof adapter.inspectProxy === "function" ? () => adapter.inspectProxy() : async () => ({ supported: false, running: null, proxyPort: null }));
  const launchEnvironment = typeof adapter.launchEnvironment === "function"
    ? (proxyPort, env) => adapter.launchEnvironment(proxyPort, env)
    : (_proxyPort, env) => ({ ...(env ?? process.env) });

  const codex = adapter.id === "codex"
    ? Object.freeze({
      inspectProxy: inspectDefaultProxy,
      launchEnvironment,
      ...(typeof adapter.createPlanHint === "function" ? { createPlanHint: (options) => adapter.createPlanHint(options) } : {})
    })
    : undefined;

  const media = Object.freeze({
    interceptor: Object.freeze({ register: registerMediaInterceptPort, toUrl: toMediaInterceptUrl })
  });

  let app = undefined;
  if (capabilities.proxyLaunch || control.inspectProxy || control.restartWithProxy) {
    const inspectHostProxy = control.inspectProxy ?? inspectDefaultProxy;
    app = Object.freeze({
      async inspectProxy() {
        const { supported = true, running = null, proxyPort = null } = await inspectHostProxy() ?? {};
        return { supported, running, proxyPort, canRestart: supported && control.canRestart?.() === true };
      },
      async restartWithProxy(options) {
        if (!control.restartWithProxy) return { accepted: false, reason: "unsupported" };
        return control.restartWithProxy(options);
      },
      launchEnvironment
    });
  }

  return Object.freeze({
    host: adapter.id,
    hostInfo,
    ...(sessions ? { sessions } : {}),
    ...(planHint ? { planHint } : {}),
    ...(quota ? { quota } : {}),
    ...(codex ? { codex } : {}),
    ...(app ? { app } : {}),
    media
  });
}

/**
 * 某张卡片的后台服务拿到的运行时接口：createService(api)。
 * - apiVersion、card（id、version、包目录 dir、本卡专用数据目录 dataDir）；
 * - host：宿主 ID 字符串（v1 兼容）；hostInfo：{ id, displayName, capabilities, storageSuffix }；
 * - logger；config.load()：读取完整配置（只读）；
 * - 按宿主能力门控的 sessions / planHint / quota / app / codex（仅 Codex 宿主兼容层）与 media。
 * extras 只用于测试替换内部引擎，不属于公开接口。
 */
export function createCardApi({ manifest, packageDir = null, hostApi = createHostApi(), logger = console, loadConfig, dataRoot, extras = {} }) {
  const id = manifest.id;
  const hostId = typeof hostApi.host === "string"
    ? hostApi.host
    : (hostApi.hostInfo?.id ?? hostApi.host?.id ?? "codex");
  const hostInfo = hostApi.hostInfo
    ?? (typeof hostApi.host === "object" && hostApi.host !== null ? hostApi.host : undefined);
  return Object.freeze({
    ...extras,
    apiVersion: CARD_API_VERSION,
    card: Object.freeze({
      id, version: manifest.version ?? null, dir: packageDir,
      dataDir: join(dataRoot ?? companionDataDir(), "card-data", id)
    }),
    host: hostId,
    ...(hostInfo ? { hostInfo } : {}),
    logger,
    config: Object.freeze({ load: typeof loadConfig === "function" ? () => loadConfig() : async () => null }),
    ...(hostApi.sessions ? { sessions: hostApi.sessions } : {}),
    ...(hostApi.planHint ? { planHint: hostApi.planHint } : {}),
    ...(hostApi.quota ? { quota: hostApi.quota } : {}),
    ...(hostApi.codex ? { codex: hostApi.codex } : {}),
    ...(hostApi.app ? { app: hostApi.app } : {}),
    media: hostApi.media
  });
}
