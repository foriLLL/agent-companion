/**
 * 宿主能力词汇与校验工具（纯数据与纯逻辑，可在浏览器和 Node 中共用，不含任何宿主名硬编码）。
 *
 * 能力含义：
 * - sessions：提供会话列表 / 状态数据源（任务看板依赖）
 * - sessionTrace：数据源能给出单个会话的泳道 Trace
 * - sessionPlan：数据源能给出结构化计划步骤
 * - sessionDiscovery：数据源能列出近期用户新开的会话（「新会话自动加入」依赖）
 * - quota：提供额度数据（后台 RPC 或页面 ctx.host.quota，额度卡片依赖）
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
 * quota 只在来源为后台（source: "rpc"）时要求后台实现；来源为页面时由渲染端适配器负责。
 */
export const NODE_CAPABILITY_IMPLEMENTATIONS = Object.freeze({
  sessions: Object.freeze(["createSessions"]),
  planHint: Object.freeze(["createPlanHint"]),
  deepLinkOpen: Object.freeze(["openThread"]),
  proxyLaunch: Object.freeze(["inspectProxy", "launchEnvironment"]),
  autoRelaunch: Object.freeze(["buildLaunchArgs", "buildLaunchEnv", "parseDebugArgs", "isDebugInstance", "createFallbackSnapshot"])
});

/** 渲染端适配器的对应要求：侧栏联动要有 threadsFactory，页面额度要有 hostApiFactory。 */
export const RENDERER_CAPABILITY_IMPLEMENTATIONS = Object.freeze({
  sidebarThreads: Object.freeze(["threadsFactory"])
});

const CAPABILITY_SET = new Set(HOST_CAPABILITIES);

function normalizeLocalizedText(value) {
  if (!value || typeof value !== "object") return null;
  if (typeof value.zh !== "string" || typeof value.en !== "string") return null;
  return Object.freeze({ zh: value.zh, en: value.en });
}

export function isKnownHostCapability(name) {
  return typeof name === "string" && CAPABILITY_SET.has(name);
}

/**
 * 归一化宿主能力矩阵：所有已知能力键均补齐为布尔值，并保留可选的双语文案提示（shortcutsHint / autoAddHint）。
 */
export function normalizeCapabilities(raw = {}) {
  const source = raw && typeof raw === "object" ? raw : {};
  const result = {};
  for (const key of HOST_CAPABILITIES) {
    result[key] = source[key] === true;
  }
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
