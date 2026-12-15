import {
  HOST_ID_PATTERN, SESSION_SOURCE_CAPABILITY_METHODS, missingCapabilityImplementations, missingSessionSourceMethods, normalizeCapabilities,
  normalizeQuotaSource
} from "./capabilities.mjs";

/**
 * 统一宿主契约校验与通用注册表工厂（纯逻辑，浏览器与 Node 共用，不含任何宿主名硬编码）。
 * 描述符只保存数据与纯函数：CDP 目标匹配（isAppTarget / filterMainTargets）、进程识别（isMainProcess）
 * 都是可选的传输 / 桌面层附加信息，由使用它们的传输层自行要求，Core 不强制。
 */

export const DEFAULT_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:%-]{7,511}$/;

/**
 * 默认会话 ID 安全校验：允许 UUID、字母数字以及 `:` / `%` / `_` / `.`（兼容长子代理线程 ID），
 * 拒绝空白、控制字符与路径穿越（`..`、`/`、`\`）。
 */
export function isSafeSessionId(id) {
  return typeof id === "string" && DEFAULT_SESSION_ID_PATTERN.test(id) && !id.includes("..");
}

function normalizeLocalized(value) {
  if (!value || typeof value !== "object") return null;
  if (typeof value.zh !== "string" || typeof value.en !== "string") return null;
  return Object.freeze({ zh: value.zh, en: value.en });
}

function normalizePlanHintMeta(raw) {
  if (!raw || typeof raw !== "object") return null;
  const body = typeof raw.body === "string" ? raw.body : "";
  const toolSnippet = typeof raw.toolSnippet === "string" ? raw.toolSnippet : "";
  const confirmLabel = normalizeLocalized(raw.confirmLabel);
  const confirmHeading = normalizeLocalized(raw.confirmHeading);
  const hintText = normalizeLocalized(raw.hintText);
  const description = Array.isArray(raw.description)
    ? Object.freeze(raw.description.map(normalizeLocalized).filter(Boolean))
    : Object.freeze([]);
  return Object.freeze({
    body,
    toolSnippet,
    ...(confirmLabel ? { confirmLabel } : {}),
    ...(confirmHeading ? { confirmHeading } : {}),
    ...(hintText ? { hintText } : {}),
    description
  });
}

function normalizeQuotaMeta(raw) {
  if (!raw || typeof raw !== "object") return null;
  // rpc / backend：后台实现；host / renderer：页面实现。归一为 rpc / host 两个取值。
  const source = normalizeQuotaSource(raw.source);
  const title = normalizeLocalized(raw.title);
  return Object.freeze({ source, ...(title ? { title } : {}) });
}

/**
 * 校验并冻结跨端宿主描述符（descriptor）。
 */
export function validateHostDescriptor(input) {
  if (!input || typeof input !== "object") {
    throw new TypeError("宿主描述符必须是对象");
  }
  if (typeof input.id !== "string" || !HOST_ID_PATTERN.test(input.id)) {
    throw new TypeError(`无效宿主 id：${JSON.stringify(input.id)}`);
  }
  if (typeof input.displayName !== "string" || input.displayName.trim().length === 0) {
    throw new TypeError(`宿主 ${input.id} 缺少有效的 displayName`);
  }
  for (const name of ["isAppTarget", "filterMainTargets", "isMainProcess"]) {
    if (input[name] !== undefined && typeof input[name] !== "function") {
      throw new TypeError(`宿主 ${input.id} 的 ${name} 必须是函数`);
    }
  }
  const quota = normalizeQuotaMeta(input.quota);
  // 额度来源决定派生的 backendQuota / rendererQuota：缺少 quota 元数据时按后台额度处理。
  const capabilities = normalizeCapabilities(input.capabilities, { quotaSource: quota?.source ?? "rpc" });
  const isValidSessionId = typeof input.isValidSessionId === "function" ? input.isValidSessionId : isSafeSessionId;
  const storageSuffix = typeof input.storageSuffix === "string" ? input.storageSuffix : `-${input.id}`;
  const planHint = normalizePlanHintMeta(input.planHint);
  const notifications = input.notifications && typeof input.notifications === "object"
    ? Object.freeze({ ...input.notifications })
    : Object.freeze({});
  const linuxNotifications = input.linuxNotifications && typeof input.linuxNotifications === "object"
    ? Object.freeze({ ...input.linuxNotifications })
    : Object.freeze({});

  return Object.freeze({
    id: input.id,
    displayName: input.displayName.trim(),
    capabilities,
    ...(input.isAppTarget ? { isAppTarget: input.isAppTarget } : {}),
    ...(input.filterMainTargets ? { filterMainTargets: input.filterMainTargets } : {}),
    ...(input.isMainProcess ? { isMainProcess: input.isMainProcess } : {}),
    isValidSessionId,
    storageSuffix,
    ...(planHint ? { planHint } : {}),
    ...(quota ? { quota } : {}),
    notifications,
    linuxNotifications
  });
}

/**
 * 能力声明与实现一致性：声明了能力却缺少对应实现时抛 CAPABILITY_NOT_IMPLEMENTED（注册时直接失败，不留空能力）。
 */
export function assertCapabilityImplementations(descriptor, implementation, requirements) {
  const missing = missingCapabilityImplementations(descriptor.capabilities, implementation, requirements);
  if (missing.length > 0) {
    throw Object.assign(new TypeError(`宿主 ${descriptor.id} 声明了能力但缺少实现：${missing.join(", ")}`), {
      code: "CAPABILITY_NOT_IMPLEMENTED", hostId: descriptor.id, missing
    });
  }
}

/**
 * 会话数据源的能力一致性：声明了 sessionTrace / sessionPlan / sessionDiscovery，数据源却缺对应方法时抛
 * CAPABILITY_NOT_IMPLEMENTED。source 可以是数据源实例，也可以是数据源类的原型（注册时不必实例化）。
 */
export function assertSessionSourceImplementation(descriptor, source) {
  const declared = Object.keys(SESSION_SOURCE_CAPABILITY_METHODS).some((name) => descriptor.capabilities[name] === true);
  if (!declared) return;
  // source 可以是取形状的函数：只有声明了会话能力时才取（避免无谓地构造数据源）。
  const shape = typeof source === "function" ? (descriptor.capabilities.sessions ? source() : null) : source;
  const missing = missingSessionSourceMethods(descriptor.capabilities, shape);
  if (missing.length > 0) {
    throw Object.assign(new TypeError(`宿主 ${descriptor.id} 声明了会话能力但数据源缺少实现：${missing.join(", ")}`), {
      code: "CAPABILITY_NOT_IMPLEMENTED", hostId: descriptor.id, missing
    });
  }
}

/**
 * 适配器的会话数据源形状：优先用声明的数据源类（sessionSource）的原型，免得注册时实例化；
 * 没有声明类时调用一次 createSessions() 取实例（只构造，不读任何数据）。
 */
export function sessionSourceShape(adapter) {
  if (typeof adapter?.sessionSource === "function") return adapter.sessionSource.prototype;
  if (typeof adapter?.createSessions !== "function") return null;
  return adapter.createSessions();
}

/**
 * 构造未知宿主错误（带 code: "UNKNOWN_HOST"）。
 */
export function unknownHostError(hostId) {
  return Object.assign(new TypeError(`未知宿主：${hostId}`), { code: "UNKNOWN_HOST", hostId });
}

/**
 * 创建通用宿主注册表，支持 Node 端完整宿主适配器与渲染端宿主适配器复用。
 */
export function createHostRegistry({ validate = (entry) => entry } = {}) {
  const hosts = new Map();

  function registerHost(adapter, { override = false } = {}) {
    const validated = validate(adapter);
    const id = validated.id ?? validated.descriptor?.id;
    if (typeof id !== "string" || !HOST_ID_PATTERN.test(id)) {
      throw new TypeError(`无效宿主 id：${JSON.stringify(id)}`);
    }
    if (!override && hosts.has(id)) {
      throw new TypeError(`宿主已注册：${id}`);
    }
    hosts.set(id, validated);
    return validated;
  }

  function getHost(id) {
    return typeof id === "string" ? (hosts.get(id) ?? null) : null;
  }

  function requireHost(id) {
    const found = getHost(id);
    if (!found) throw unknownHostError(id);
    return found;
  }

  function hasHost(id) {
    return typeof id === "string" && hosts.has(id);
  }

  function listHosts() {
    return Object.freeze([...hosts.values()]);
  }

  function unregisterHost(id) {
    return hosts.delete(id);
  }

  return Object.freeze({ registerHost, getHost, requireHost, hasHost, listHosts, unregisterHost });
}
