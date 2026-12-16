/**
 * 宿主能力词汇与校验工具（纯数据与纯逻辑，可在浏览器和 Node 中共用，不含任何宿主名硬编码）。
 *
 * 能力含义：
 * - sessions：提供会话列表 / 状态数据源（任务看板依赖）
 * - sessionTrace：数据源能给出单个会话的泳道 Trace
 * - sessionPlan：数据源能给出结构化计划步骤
 * - sessionDiscovery：数据源能列出近期用户新开的会话（「新会话自动加入」依赖）
 * - quota：提供额度数据（后台 RPC 或页面 ctx.host.quota，额度卡片依赖）；具体来源由描述符的 quota.source 决定，
 *   并派生出两项有效能力（只读，不能在描述符里直接声明）：
 *   - backendQuota：后台实现额度（quota.source 为 rpc / backend / hybrid），后台接口 serviceCapabilities: ["quota"] 只认它；
 *   - rendererQuota：页面实现额度（quota.source 为 host / renderer / hybrid），页面 ctx.host.quota 用它。
 *   hybrid 两项都有：页面优先，页面读不到时由页面快照的 fallback: "backend" 交给后台（见 core/quota.mjs）。
 * - proxyLaunch：支持代理检测与以代理重启宿主（代理状态卡片、设置页启动区依赖）
 * - placement：支持切换独立按钮 / 摘要下方两种显示方式（设置页显示方式区依赖）
 * - planHint：支持写入宿主全局「长任务先列计划」指令（任务看板设置依赖）
 * - autoRelaunch：支持经原生助手自动以调试端口重开刚启动的宿主（设置页自动加载区依赖）
 * - sidebarThreads：支持读取 / 标记宿主侧栏会话列表
 * - deepLinkOpen：支持从后台通过系统深链打开会话
 * - mediaIntercept：页面里的媒体请求可经传输层拦截转发到本机代理
 * - mediaRpc：媒体分片可经 RPC 通道读取
 */

export const HOST_ID_PATTERN = /^[a-z][a-z0-9-]*$/;

export const HOST_CAPABILITIES = Object.freeze([
  "sessions",
  "sessionTrace",
  "sessionPlan",
  "sessionDiscovery",
  "quota",
  "proxyLaunch",
  "placement",
  "planHint",
  "autoRelaunch",
  "sidebarThreads",
  "deepLinkOpen",
  "mediaIntercept",
  "mediaRpc"
]);

/**
 * 声明某项能力时 Node 端适配器必须同时提供的实现（声明了却缺实现，注册时直接报错）。
 * 额度按派生能力区分：backendQuota 要求后台实现；rendererQuota 由渲染端适配器负责。
 */
export const NODE_CAPABILITY_IMPLEMENTATIONS = Object.freeze({
  sessions: Object.freeze(["createSessions"]),
  backendQuota: Object.freeze(["createQuotaService"]),
  planHint: Object.freeze(["createPlanHint"]),
  deepLinkOpen: Object.freeze(["openThread"]),
  proxyLaunch: Object.freeze(["inspectProxy", "launchEnvironment"]),
  autoRelaunch: Object.freeze(["buildLaunchArgs", "buildLaunchEnv", "parseDebugArgs", "isDebugInstance", "createFallbackSnapshot"])
});

/** 渲染端适配器的对应要求：侧栏联动要有 threadsFactory，页面额度要有 hostApiFactory。 */
export const RENDERER_CAPABILITY_IMPLEMENTATIONS = Object.freeze({
  sidebarThreads: Object.freeze(["threadsFactory"]),
  rendererQuota: Object.freeze(["hostApiFactory"])
});

/** 由声明与描述符元数据派生的有效能力（normalizeCapabilities 计算，描述符里写了也会被忽略）。 */
export const DERIVED_HOST_CAPABILITIES = Object.freeze(["backendQuota", "rendererQuota"]);

/** 额度来源：后台（rpc / backend）或页面（host / renderer）。缺省为后台。 */
export function normalizeQuotaSource(source) {
  if (source === "hybrid") return "hybrid";
  return source === "host" || source === "renderer" ? "host" : "rpc";
}

/**
 * 会话数据源（createSessions() 的返回值）按能力必须实现的方法：声明了能力却缺方法，注册时直接失败，
 * 运行时的控制面也只按「声明 ∧ 实现」提供对应功能。
 */
export const SESSION_SOURCE_CAPABILITY_METHODS = Object.freeze({
  sessionTrace: Object.freeze(["trace"]),
  sessionPlan: Object.freeze(["plan"]),
  sessionDiscovery: Object.freeze(["listRecentUserSessions"])
});

const CAPABILITY_SET = new Set([...HOST_CAPABILITIES, ...DERIVED_HOST_CAPABILITIES]);

function normalizeLocalizedText(value) {
  if (!value || typeof value !== "object") return null;
  if (typeof value.zh !== "string" || typeof value.en !== "string") return null;
  return Object.freeze({ zh: value.zh, en: value.en });
}

export function isKnownHostCapability(name) {
  return typeof name === "string" && CAPABILITY_SET.has(name);
}

/**
 * 归一化宿主能力矩阵（目录过滤、运行时授权与 CLI 能力查询共用的唯一有效矩阵）：所有已知能力键均补齐为布尔值，
 * 派生 backendQuota / rendererQuota（按 quotaSource），并保留可选的双语文案提示（shortcutsHint / autoAddHint）。
 */
export function normalizeCapabilities(raw = {}, { quotaSource = "rpc" } = {}) {
  const source = raw && typeof raw === "object" ? raw : {};
  const result = {};
  for (const key of HOST_CAPABILITIES) {
    result[key] = source[key] === true;
  }
  const quotaFrom = normalizeQuotaSource(quotaSource);
  result.backendQuota = result.quota && (quotaFrom === "rpc" || quotaFrom === "hybrid");
  result.rendererQuota = result.quota && (quotaFrom === "host" || quotaFrom === "hybrid");
  const shortcutsHint = normalizeLocalizedText(source.shortcutsHint);
  if (shortcutsHint) result.shortcutsHint = shortcutsHint;
  const autoAddHint = normalizeLocalizedText(source.autoAddHint);
  if (autoAddHint) result.autoAddHint = autoAddHint;
  return Object.freeze(result);
}

/**
 * 检查给定宿主能力是否满足卡片声明的 requires 列表。缺少能力信息时拒绝匹配（不能把「不知道」当成「具备」）。
 * @param {Record<string, unknown> | null | undefined} capabilities
 * @param {readonly string[] | undefined} requires
 */
export function satisfiesRequires(capabilities, requires) {
  if (!Array.isArray(requires) || requires.length === 0) return true;
  if (!capabilities || typeof capabilities !== "object") return false;
  return requires.every((requirement) => capabilities[requirement] === true);
}

/**
 * 能力声明与实现一致性校验：声明为 true 的能力必须在 implementation 上找到全部必需函数。
 * 返回缺失项列表（空数组表示一致）。
 */
export function missingCapabilityImplementations(capabilities, implementation, requirements) {
  const missing = [];
  for (const [capability, members] of Object.entries(requirements)) {
    if (capabilities?.[capability] !== true) continue;
    for (const member of members) {
      if (typeof implementation?.[member] !== "function") missing.push(`${capability}.${member}`);
    }
  }
  return missing;
}

/**
 * 会话数据源与能力声明一致性：sessionTrace / sessionPlan / sessionDiscovery 必须建立在 sessions 之上，
 * 且数据源（实例或原型）上有对应方法。返回缺失项列表（空数组表示一致）。
 */
export function missingSessionSourceMethods(capabilities, source) {
  const missing = [];
  for (const [capability, members] of Object.entries(SESSION_SOURCE_CAPABILITY_METHODS)) {
    if (capabilities?.[capability] !== true) continue;
    if (capabilities.sessions !== true) missing.push(`${capability}.sessions`);
    for (const member of members) {
      if (typeof source?.[member] !== "function") missing.push(`${capability}.${member}`);
    }
  }
  return missing;
}
