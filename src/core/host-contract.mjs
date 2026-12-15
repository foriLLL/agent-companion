import { HOST_ID_PATTERN, normalizeCapabilities } from "./capabilities.mjs";

/**
 * 统一宿主契约校验与通用注册表工厂（纯逻辑，浏览器与 Node 共用，不含任何宿主名硬编码）。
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
  const source = raw.source === "host" ? "host" : "rpc";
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
  if (typeof input.isAppTarget !== "function") {
    throw new TypeError(`宿主 ${input.id} 缺少 isAppTarget(target)`);
  }
  if (typeof input.filterMainTargets !== "function") {
    throw new TypeError(`宿主 ${input.id} 缺少 filterMainTargets(targets)`);
  }
  const capabilities = normalizeCapabilities(input.capabilities);
  const isMainProcess = typeof input.isMainProcess === "function"
    ? input.isMainProcess
    : (command, executable) => Boolean(executable) && (command === executable || command.startsWith(`${executable} `));
  const isValidSessionId = typeof input.isValidSessionId === "function" ? input.isValidSessionId : isSafeSessionId;
  const storageSuffix = typeof input.storageSuffix === "string" ? input.storageSuffix : `-${input.id}`;
  const planHint = normalizePlanHintMeta(input.planHint);
  const quota = normalizeQuotaMeta(input.quota);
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
    isAppTarget: input.isAppTarget,
    filterMainTargets: input.filterMainTargets,
    isMainProcess,
    isValidSessionId,
    storageSuffix,
    ...(planHint ? { planHint } : {}),
    ...(quota ? { quota } : {}),
    notifications,
    linuxNotifications
  });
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
