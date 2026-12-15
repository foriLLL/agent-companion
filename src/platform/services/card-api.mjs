import { join } from "node:path";
import { requireHost } from "../../adapters/index.mjs";
import { createTaskBoardController } from "../../core/board/controller.mjs";
import { isSafeSessionId } from "../../core/host-contract.mjs";
import { registerMediaInterceptPort, toMediaInterceptUrl } from "../media/media-intercept.mjs";
import { companionDataDir } from "../paths.mjs";
import { CARD_API_VERSION, effectiveCardCapabilities } from "../registry/manifest.mjs";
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
 * - quota（需 capabilities.backendQuota，即后台实现的额度）：{ create(options) }
 * - app（需 capabilities.proxyLaunch 或显式 control）：inspectProxy()、restartWithProxy(options)、launchEnvironment(proxyPort, env)
 * - codex（仅在 Codex 宿主下保留的 v1 兼容层）：inspectProxy、launchEnvironment、createPlanHint
 * - media.interceptor：CDP 媒体拦截端口登记表
 */
export function createHostApi({
  host, inspectProxy, control = {}, platform = process.platform, execFileImpl,
  sessionsFactory, dataDir = null, logger = console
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
  let board = null;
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
  // 任务看板控制面：每个宿主会话一份（共享一个 BoardWatchHub），第一次有卡片要用时才创建。
  const boardController = () => board ??= createTaskBoardController({
    hostInfo, source: sessions.source, isValidId: adapter.isValidSessionId ?? isSafeSessionId,
    dataDir: dataDir ?? companionDataDir(), logger,
    openThread: capabilities.deepLinkOpen && typeof adapter.openThread === "function"
      ? (id) => adapter.openThread(id, { platform, execFileImpl }) : null
  });

  const planHint = capabilities.planHint && typeof adapter.createPlanHint === "function"
    ? Object.freeze({ create: (options) => adapter.createPlanHint(options) })
    : undefined;

  const quota = capabilities.backendQuota && typeof adapter.createQuotaService === "function"
    ? Object.freeze({ create: (options) => adapter.createQuotaService(options) })
    : undefined;

  const inspectDefaultProxy = inspectProxy ?? (typeof adapter.inspectProxy === "function" ? () => adapter.inspectProxy() : async () => ({ supported: false, running: null, proxyPort: null }));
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

  const api = {
    host: adapter.id,
    hostInfo,
    ...(sessions ? { sessions } : {}),
    ...(planHint ? { planHint } : {}),
    ...(quota ? { quota } : {}),
    ...(codex ? { codex } : {}),
    ...(app ? { app } : {}),
    media,
    /** 释放宿主级资源（看板的监听与新会话发现）。 */
    dispose() {
      board?.dispose();
      board = null;
    }
  };
  // 看板控制面按需创建：只有声明了 board 的卡片取用它时才实例化。
  if (sessions) Object.defineProperty(api, "board", { enumerable: true, get: boardController });
  return Object.freeze(api);
}

function cardApiBase({ manifest, packageDir, hostApi, logger, loadConfig, dataRoot, extras, apiVersion }) {
  const id = manifest.id;
  if (typeof hostApi?.host !== "string" || !hostApi.hostInfo) throw new TypeError("createCardApi 需要 createHostApi 构造的宿主接口");
  return {
    ...extras,
    apiVersion,
    card: Object.freeze({
      id, version: manifest.version ?? null, dir: packageDir,
      dataDir: join(dataRoot ?? companionDataDir(), "card-data", id)
    }),
    host: hostApi.host,
    hostInfo: hostApi.hostInfo,
    logger,
    config: Object.freeze({ load: typeof loadConfig === "function" ? () => loadConfig() : async () => null })
  };
}

// v2 后台接口名 → createHostApi 上的实现与它在卡片 api 上的名字。
const SERVICE_IMPLEMENTATIONS = Object.freeze({
  sessions: ["sessions", "sessions"],
  board: ["board", "board"],
  planHint: ["planHint", "planHint"],
  quota: ["quota", "quota"],
  hostControl: ["app", "app"],
  mediaIntercept: ["media", "media"]
});

/**
 * v1 兼容工厂（apiVersion 缺省或 1 的卡片）：保留 0.7 之前的完整接口形状，包括 Codex 宿主下的 api.codex。
 * 新卡片一律写 apiVersion: 2，不要再依赖这里的接口。
 */
export function createCardApiV1({ manifest, packageDir = null, hostApi, logger = console, loadConfig, dataRoot, extras = {} }) {
  return Object.freeze({
    ...cardApiBase({ manifest, packageDir, hostApi, logger, loadConfig, dataRoot, extras, apiVersion: 1 }),
    ...(hostApi.sessions ? { sessions: hostApi.sessions } : {}),
    ...(hostApi.planHint ? { planHint: hostApi.planHint } : {}),
    ...(hostApi.quota ? { quota: hostApi.quota } : {}),
    ...(hostApi.codex ? { codex: hostApi.codex } : {}),
    ...(hostApi.app ? { app: hostApi.app } : {}),
    media: hostApi.media
  });
}

/**
 * 某张卡片的后台服务拿到的运行时接口：createService(api)。
 * - apiVersion、card（id、version、包目录 dir、本卡专用数据目录 dataDir）；
 * - host：宿主 ID 字符串；hostInfo：{ id, displayName, capabilities, storageSuffix }；
 * - logger；config.load()：读取完整配置（只读）；
 * - v2 卡片只拿到 manifest 里声明过、且宿主支持的后台接口（serviceCapabilities / optionalServiceCapabilities）：
 *   sessions、board（任务看板控制面）、planHint、quota、app（hostControl）、media（mediaIntercept）；
 *   必需接口宿主声明了却没有实现时抛 CAPABILITY_NOT_IMPLEMENTED（服务初始化失败，调用返回 CARD_SERVICE_UNAVAILABLE）。
 * - v1 卡片经 createCardApiV1 拿到旧版完整接口。
 * extras 只用于测试替换内部引擎，不属于公开接口。
 */
export function createCardApi({ manifest, packageDir = null, hostApi, logger = console, loadConfig, dataRoot, extras = {} }) {
  if ((manifest.apiVersion ?? 1) < 2) return createCardApiV1({ manifest, packageDir, hostApi, logger, loadConfig, dataRoot, extras });
  const api = cardApiBase({ manifest, packageDir, hostApi, logger, loadConfig, dataRoot, extras, apiVersion: CARD_API_VERSION });
  const { service } = effectiveCardCapabilities(manifest, hostApi.hostInfo.capabilities);
  const required = new Set(manifest.serviceCapabilities ?? []);
  for (const name of service) {
    const [source, target] = SERVICE_IMPLEMENTATIONS[name];
    if (hostApi[source]) api[target] = hostApi[source];
    else if (required.has(name)) {
      throw Object.assign(new TypeError(`宿主 ${hostApi.host} 没有提供卡片 ${manifest.id} 需要的后台接口 ${name}`), {
        code: "CAPABILITY_NOT_IMPLEMENTED", hostId: hostApi.host, cardId: manifest.id, missing: [name]
      });
    }
  }
  return Object.freeze(api);
}
