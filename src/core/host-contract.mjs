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

// 媒体传输策略：页面怎样拿到播放数据——direct（可直连 loopback 媒体代理）、intercept（页面不能连 loopback，
// 直放片源经 CDP 网络拦截，HLS 经 RPC）、rpc（全部经 RPC）。由适配器声明，播放器不再按页面协议猜测。
export const MEDIA_TRANSPORTS = Object.freeze(["rpc", "intercept", "direct"]);

function normalizeMediaMeta(raw) {
  const transport = MEDIA_TRANSPORTS.includes(raw?.transport) ? raw.transport : "rpc";
  return Object.freeze({ transport });
}

function normalizeQuotaMeta(raw) {
  if (!raw || typeof raw !== "object") return null;
  // rpc / backend：后台实现；host / renderer：页面实现；hybrid：两者都有（页面优先、读不到时交给后台）。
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
    media: normalizeMediaMeta(input.media),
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
 * CAPABILITY_NOT_IMPLEMENTED。source 是数据源实例，或由 sessionSourceFactory 生成工厂的那个类的原型。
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

const GENERATED_FACTORIES = new WeakMap();

/**
 * 由数据源类生成工厂：工厂与类是同一个实现来源，注册时按类的原型校验就等于校验了每个产出实例。
 */
export function sessionSourceFactory(Source) {
  if (typeof Source !== "function") throw new TypeError("sessionSourceFactory 需要数据源类");
  const create = (options) => new Source(options);
  GENERATED_FACTORIES.set(create, Source);
  return create;
}

function sourceMismatch(descriptor) {
  return Object.assign(new TypeError(`宿主 ${descriptor.id} 的 createSessions 与 sessionSource 不是同一个实现`), {
    code: "CAPABILITY_NOT_IMPLEMENTED", hostId: descriptor.id, missing: ["sessions.sessionSource"]
  });
}

/**
 * 解析并校验适配器的会话数据源工厂，返回与被校验对象同源、且**每次产出都经实例校验**的工厂（没有数据源时为 null）：
 * - 工厂由 sessionSourceFactory(类) 生成（或只给了 sessionSource 类）：注册时先按类的原型校验（免实例化），
 *   同时声明的 sessionSource 必须就是生成工厂的那个类；
 * - 手写工厂：注册时调用一次、校验实际产出的实例；声明了 sessionSource 类时实例必须属于该类；
 * - 两种工厂返回的都是同一个实例校验包装器：构造函数把原型方法遮成 null / 非函数、或按参数换成另一套实现时，
 *   产出的实例当场被拒绝（不会出现「校验的是原型、运行的是另一套实现」）。
 */
export function resolveSessionSourceFactory(descriptor, adapter) {
  const Source = typeof adapter?.sessionSource === "function" ? adapter.sessionSource : null;
  const declared = typeof adapter?.createSessions === "function" ? adapter.createSessions : null;
  const create = declared ?? (Source ? sessionSourceFactory(Source) : null);
  if (!create) {
    assertSessionSourceImplementation(descriptor, null);
    return null;
  }
  const generated = GENERATED_FACTORIES.get(create);
  const expected = Source ?? generated ?? null;
  if (generated) {
    if (Source && Source !== generated) throw sourceMismatch(descriptor);
    assertSessionSourceImplementation(descriptor, generated.prototype);
  }
  const check = (instance) => {
    if (expected && !(instance instanceof expected)) throw sourceMismatch(descriptor);
    assertSessionSourceImplementation(descriptor, instance);
    return instance;
  };
  // 手写工厂注册时就要看一眼实际实例；生成工厂的原型已校验过，实例在每次创建时校验（免注册期构造）。
  if (!generated && descriptor.capabilities.sessions) check(create());
  const wrapped = (options) => check(create(options));
  if (generated) GENERATED_FACTORIES.set(wrapped, generated);
  return wrapped;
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
