import { HOST_CAPABILITIES, HOST_ID_PATTERN, isKnownHostCapability, satisfiesRequires } from "../../core/capabilities.mjs";
import { CARD_ID_PATTERN } from "../../core/card-id.mjs";

/**
 * 卡片 manifest 校验。纯数据，不读文件系统，可在浏览器与 Node 中共用。
 *
 * 允许字段且仅允许这些字段：
 * id, title, version, defaultEnabled, defaultOrder, layout, lifecycle, state, capabilities，以及可选的 hosts、requires。
 * hosts：卡片只在这些宿主 id 里出现（合法宿主 id 正则，不再写死双宿主），缺省为全部宿主。
 * requires：卡片依赖的宿主能力列表（HOST_CAPABILITIES），宿主不具备其中任一能力时自动过滤。
 * capabilities 只能是不重复的 storage / rpc / threads / overlay / attention / host。
 * 可选的插件字段：apiVersion（需要的平台接口版本，缺省 1）、description（一句话介绍）、homepage（https 地址）。
 *
 * Card API v2（apiVersion: 2）另有四个字段，后台 createService(api) 只拿到声明过且宿主支持的接口：
 * - optionalCapabilities：页面 ctx 能力，宿主支持时才授予（如 threads 需要宿主有 sidebarThreads）；
 * - serviceCapabilities：后台必需接口（SERVICE_CAPABILITIES），宿主不支持时卡片不出现；
 * - optionalServiceCapabilities：后台可选接口，宿主不支持时不出现在 api 上。
 * v1 卡片（缺省 apiVersion）经独立的兼容工厂拿到旧版完整接口，不能写 v2 字段。
 */

// 平台对卡片提供的最高接口版本：页面里的 ctx 与后台的 createService(api)。卡片 manifest 的 apiVersion
// 高于它时不加载（需要更新 Agent Companion）；只增加字段时不升版本，删除或改变已有字段的语义时才升。
export const CARD_API_VERSION = 2;

// 后台接口 → 宿主需要具备的（有效）能力。board 是任务看板控制面（TaskBoardController），建立在会话数据源之上；
// 后台 quota 只认 backendQuota：额度在页面侧实现的宿主（rendererQuota）不能把后台额度授予卡片。
export const SERVICE_CAPABILITY_REQUIREMENTS = Object.freeze({
  sessions: "sessions",
  board: "sessions",
  planHint: "planHint",
  quota: "backendQuota",
  hostControl: "proxyLaunch",
  mediaIntercept: "mediaIntercept"
});
export const SERVICE_CAPABILITIES = Object.freeze(Object.keys(SERVICE_CAPABILITY_REQUIREMENTS));

// 页面 ctx 能力 → 宿主需要具备的能力（没有列出的能力不依赖宿主）。
export const RENDERER_CAPABILITY_REQUIREMENTS = Object.freeze({ threads: "sidebarThreads" });

export const MANIFEST_FIELDS = Object.freeze([
  "id",
  "title",
  "version",
  "defaultEnabled",
  "defaultOrder",
  "layout",
  "lifecycle",
  "state",
  "capabilities"
]);

export const LAYOUT_FIELDS = Object.freeze(["height", "minHeight", "scroll"]);
export const OPTIONAL_LAYOUT_FIELDS = Object.freeze(["collapsible"]);
export const LAYOUT_HEIGHTS = Object.freeze(["content", "viewport"]);
export const LAYOUT_SCROLLS = Object.freeze(["inner", "outer"]);

export const LIFECYCLE_FIELDS = Object.freeze(["hidden", "start"]);
export const LIFECYCLE_HIDDEN = Object.freeze(["retain", "suspend"]);
export const LIFECYCLE_STARTS = Object.freeze(["immediate", "first-visible"]);

export const STATE_FIELDS = Object.freeze(["scope", "version"]);
export const STATE_SCOPES = Object.freeze(["global", "target", "session"]);

export const CAPABILITIES = Object.freeze(["storage", "rpc", "threads", "overlay", "attention", "host"]);
export const V2_MANIFEST_FIELDS = Object.freeze(["optionalCapabilities", "serviceCapabilities", "optionalServiceCapabilities"]);
// titles / hasSettings：与界面代码分开的轻量元数据——还没送到页面的 first-visible 卡片也能显示本地化标题与设置入口。
export const OPTIONAL_MANIFEST_FIELDS = Object.freeze(["hosts", "requires", "apiVersion", "description", "homepage", "titles", "hasSettings", ...V2_MANIFEST_FIELDS]);
const TITLE_LOCALE = /^[a-z]{2}(?:-[A-Z]{2})?$/;

export { HOST_CAPABILITIES, HOST_ID_PATTERN };

// 与页面 RPC 通道、按需加载共用同一个定义（含 64 字符上限）：能装上的卡片一定能被按需加载。
const ID_PATTERN = CARD_ID_PATTERN;

export class ManifestValidationError extends Error {
  constructor(message, { code, field } = {}) {
    super(message);
    this.name = "ManifestValidationError";
    this.code = code;
    this.field = field;
  }
}

function fail(code, field, message) {
  throw new ManifestValidationError(message, { code, field });
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertExactFields(value, allowed, fieldPrefix, optional = []) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key) && !optional.includes(key)) {
      const field = fieldPrefix ? `${fieldPrefix}.${key}` : key;
      fail("UNKNOWN_FIELD", field, `未知字段 "${field}"`);
    }
  }
  for (const key of allowed) {
    if (!Object.hasOwn(value, key)) {
      const field = fieldPrefix ? `${fieldPrefix}.${key}` : key;
      fail("MISSING_FIELD", field, `缺少字段 "${field}"`);
    }
  }
}

function assertEnum(value, allowed, field) {
  if (!allowed.includes(value)) {
    fail("INVALID_VALUE", field, `${field} 必须是 ${allowed.join(" / ")}，实际为 ${JSON.stringify(value)}`);
  }
}

/**
 * 校验单份 manifest，返回冻结的纯数据副本。
 * @param {unknown} input
 */
export function validateManifest(input) {
  if (!isPlainObject(input)) {
    fail("INVALID_TYPE", "", "manifest 必须是对象");
  }
  assertExactFields(input, MANIFEST_FIELDS, "", OPTIONAL_MANIFEST_FIELDS);

  if (typeof input.id !== "string" || !ID_PATTERN.test(input.id)) {
    fail("INVALID_VALUE", "id", `id 必须匹配 ${ID_PATTERN}，实际为 ${JSON.stringify(input.id)}`);
  }
  if (input.id === "companion") {
    fail("RESERVED_ID", "id", "companion 为平台保留 id，不能注册为卡片");
  }
  if (typeof input.title !== "string" || input.title.length === 0) {
    fail("INVALID_VALUE", "title", "title 必须是非空字符串");
  }
  if (!Number.isInteger(input.version) || input.version < 1) {
    fail("INVALID_VALUE", "version", `version 必须是正整数，实际为 ${JSON.stringify(input.version)}`);
  }
  if (typeof input.defaultEnabled !== "boolean") {
    fail("INVALID_TYPE", "defaultEnabled", "defaultEnabled 必须是布尔值");
  }
  if (!Number.isInteger(input.defaultOrder)) {
    fail("INVALID_VALUE", "defaultOrder", `defaultOrder 必须是整数，实际为 ${JSON.stringify(input.defaultOrder)}`);
  }

  if (!isPlainObject(input.layout)) {
    fail("INVALID_TYPE", "layout", "layout 必须是对象");
  }
  assertExactFields(input.layout, LAYOUT_FIELDS, "layout", OPTIONAL_LAYOUT_FIELDS);
  assertEnum(input.layout.height, LAYOUT_HEIGHTS, "layout.height");
  if (typeof input.layout.minHeight !== "number" || !Number.isFinite(input.layout.minHeight) || input.layout.minHeight < 0) {
    fail("INVALID_VALUE", "layout.minHeight", `layout.minHeight 必须是大于等于 0 的有限数字，实际为 ${JSON.stringify(input.layout.minHeight)}`);
  }
  assertEnum(input.layout.scroll, LAYOUT_SCROLLS, "layout.scroll");
  if (Object.hasOwn(input.layout, "collapsible") && typeof input.layout.collapsible !== "boolean") {
    fail("INVALID_TYPE", "layout.collapsible", "layout.collapsible 必须是布尔值");
  }

  if (!isPlainObject(input.lifecycle)) {
    fail("INVALID_TYPE", "lifecycle", "lifecycle 必须是对象");
  }
  assertExactFields(input.lifecycle, LIFECYCLE_FIELDS, "lifecycle");
  assertEnum(input.lifecycle.hidden, LIFECYCLE_HIDDEN, "lifecycle.hidden");
  assertEnum(input.lifecycle.start, LIFECYCLE_STARTS, "lifecycle.start");

  if (!isPlainObject(input.state)) {
    fail("INVALID_TYPE", "state", "state 必须是对象");
  }
  assertExactFields(input.state, STATE_FIELDS, "state");
  assertEnum(input.state.scope, STATE_SCOPES, "state.scope");
  if (!Number.isInteger(input.state.version) || input.state.version < 1) {
    fail("INVALID_VALUE", "state.version", `state.version 必须是正整数，实际为 ${JSON.stringify(input.state.version)}`);
  }

  const capabilities = assertCapabilityList(input, "capabilities", CAPABILITIES, { required: true });

  if (Object.hasOwn(input, "hosts")) {
    if (!Array.isArray(input.hosts) || input.hosts.length === 0) fail("INVALID_TYPE", "hosts", "hosts 必须是非空数组");
    input.hosts.forEach((host, index) => {
      if (typeof host !== "string" || !HOST_ID_PATTERN.test(host)) {
        fail("INVALID_VALUE", `hosts[${index}]`, `hosts[${index}] 必须匹配 ${HOST_ID_PATTERN}，实际为 ${JSON.stringify(host)}`);
      }
      if (input.hosts.indexOf(host) !== index) fail("DUPLICATE_HOST", `hosts[${index}]`, `hosts 含重复值 "${host}"`);
    });
  }

  if (Object.hasOwn(input, "requires")) {
    if (!Array.isArray(input.requires)) fail("INVALID_TYPE", "requires", "requires 必须是数组");
    const seenReq = new Set();
    input.requires.forEach((requirement, index) => {
      const field = `requires[${index}]`;
      if (!isKnownHostCapability(requirement)) {
        fail("INVALID_VALUE", field, `${field} 必须是 ${HOST_CAPABILITIES.join(" / ")}，实际为 ${JSON.stringify(requirement)}`);
      }
      if (seenReq.has(requirement)) {
        fail("DUPLICATE_REQUIREMENT", field, `requires 含重复值 "${requirement}"`);
      }
      seenReq.add(requirement);
    });
  }

  if (Object.hasOwn(input, "apiVersion") && (!Number.isInteger(input.apiVersion) || input.apiVersion < 1)) {
    fail("INVALID_VALUE", "apiVersion", `apiVersion 必须是正整数，实际为 ${JSON.stringify(input.apiVersion)}`);
  }
  const apiVersion = input.apiVersion ?? 1;
  for (const field of V2_MANIFEST_FIELDS) {
    if (Object.hasOwn(input, field) && apiVersion < 2) fail("REQUIRES_API_V2", field, `${field} 需要 apiVersion: 2`);
  }
  const optionalCapabilities = assertCapabilityList(input, "optionalCapabilities", CAPABILITIES);
  const serviceCapabilities = assertCapabilityList(input, "serviceCapabilities", SERVICE_CAPABILITIES);
  const optionalServiceCapabilities = assertCapabilityList(input, "optionalServiceCapabilities", SERVICE_CAPABILITIES);
  for (const [left, right] of [[capabilities, optionalCapabilities], [serviceCapabilities, optionalServiceCapabilities]]) {
    const overlap = (right ?? []).find((name) => (left ?? []).includes(name));
    if (overlap) fail("DUPLICATE_CAPABILITY", overlap, `能力 "${overlap}" 不能同时是必需和可选`);
  }
  if (Object.hasOwn(input, "description") && (typeof input.description !== "string" || input.description.length > 200)) {
    fail("INVALID_VALUE", "description", "description 必须是不超过 200 字符的字符串");
  }
  if (Object.hasOwn(input, "homepage") && (typeof input.homepage !== "string" || !/^https:\/\/[^\s]+$/.test(input.homepage))) {
    fail("INVALID_VALUE", "homepage", "homepage 必须是 https 地址");
  }
  if (Object.hasOwn(input, "titles")) {
    const titles = input.titles;
    const entries = titles && typeof titles === "object" && !Array.isArray(titles) ? Object.entries(titles) : null;
    if (!entries || entries.length > 8 || entries.some(([locale, value]) => !TITLE_LOCALE.test(locale) || typeof value !== "string" || !value.trim() || value.length > 80)) {
      fail("INVALID_VALUE", "titles", "titles 必须是 { 语言: 标题 } 对象（最多 8 种语言，每个标题 1–80 字符）");
    }
  }
  if (Object.hasOwn(input, "hasSettings") && typeof input.hasSettings !== "boolean") {
    fail("INVALID_VALUE", "hasSettings", "hasSettings 必须是布尔值");
  }

  return Object.freeze({
    id: input.id,
    title: input.title,
    version: input.version,
    defaultEnabled: input.defaultEnabled,
    defaultOrder: input.defaultOrder,
    layout: Object.freeze({
      height: input.layout.height,
      minHeight: input.layout.minHeight,
      scroll: input.layout.scroll,
      ...(Object.hasOwn(input.layout, "collapsible") ? { collapsible: input.layout.collapsible } : {})
    }),
    lifecycle: Object.freeze({
      hidden: input.lifecycle.hidden,
      start: input.lifecycle.start
    }),
    state: Object.freeze({
      scope: input.state.scope,
      version: input.state.version
    }),
    capabilities: Object.freeze([...capabilities]),
    ...(Object.hasOwn(input, "hosts") ? { hosts: Object.freeze([...input.hosts]) } : {}),
    ...(Object.hasOwn(input, "requires") ? { requires: Object.freeze([...input.requires]) } : {}),
    ...(Object.hasOwn(input, "apiVersion") ? { apiVersion: input.apiVersion } : {}),
    ...(Object.hasOwn(input, "description") ? { description: input.description } : {}),
    ...(Object.hasOwn(input, "homepage") ? { homepage: input.homepage } : {}),
    ...(Object.hasOwn(input, "titles") ? { titles: Object.freeze({ ...input.titles }) } : {}),
    ...(input.hasSettings === true ? { hasSettings: true } : {}),
    ...(optionalCapabilities ? { optionalCapabilities: Object.freeze([...optionalCapabilities]) } : {}),
    ...(serviceCapabilities ? { serviceCapabilities: Object.freeze([...serviceCapabilities]) } : {}),
    ...(optionalServiceCapabilities ? { optionalServiceCapabilities: Object.freeze([...optionalServiceCapabilities]) } : {})
  });
}

/** 不重复的能力列表字段；缺省（且非必需）时返回 null。 */
function assertCapabilityList(input, name, allowed, { required = false } = {}) {
  if (!Object.hasOwn(input, name)) {
    if (required) fail("MISSING_FIELD", name, `缺少字段 "${name}"`);
    return null;
  }
  if (!Array.isArray(input[name])) fail("INVALID_TYPE", name, `${name} 必须是数组`);
  const seen = new Set();
  input[name].forEach((capability, index) => {
    const field = `${name}[${index}]`;
    if (!allowed.includes(capability)) {
      fail("INVALID_VALUE", field, `${field} 必须是 ${allowed.join(" / ")}，实际为 ${JSON.stringify(capability)}`);
    }
    if (seen.has(capability)) fail("DUPLICATE_CAPABILITY", field, `${name} 含重复值 "${capability}"`);
    seen.add(capability);
  });
  return input[name];
}

/** 宿主是否支持某项能力：缺少能力信息时一律视为不支持。 */
function hostSupports(capabilities, requirement) {
  return Boolean(capabilities && typeof capabilities === "object" && capabilities[requirement] === true);
}

/**
 * 卡片在某个宿主上的有效能力：声明 ∩ 宿主支持。v1 卡片沿用旧语义（页面能力全部授予、后台接口由兼容工厂决定）。
 * 返回 `{ renderer, service, missing }`；missing 是宿主不支持的必需能力（非空时卡片不应出现在该宿主）。
 */
export function effectiveCardCapabilities(manifest, hostCapabilities) {
  const missing = [];
  const rendererAllowed = (name) => !RENDERER_CAPABILITY_REQUIREMENTS[name] || hostSupports(hostCapabilities, RENDERER_CAPABILITY_REQUIREMENTS[name]);
  const serviceAllowed = (name) => hostSupports(hostCapabilities, SERVICE_CAPABILITY_REQUIREMENTS[name]);
  if ((manifest.apiVersion ?? 1) < 2) return { renderer: [...manifest.capabilities], service: null, missing };
  for (const name of manifest.capabilities) if (!rendererAllowed(name)) missing.push(name);
  for (const name of manifest.serviceCapabilities ?? []) if (!serviceAllowed(name)) missing.push(`service:${name}`);
  return {
    renderer: [...manifest.capabilities, ...(manifest.optionalCapabilities ?? []).filter(rendererAllowed)],
    service: [...(manifest.serviceCapabilities ?? []), ...(manifest.optionalServiceCapabilities ?? []).filter(serviceAllowed)],
    missing
  };
}

/**
 * 判断卡片是否匹配目标宿主（同时检查可选的 hosts 列表与 requires 宿主能力要求）。
 * @param {{ hosts?: readonly string[], requires?: readonly string[] }} manifest
 * @param {string | { id?: string, capabilities?: Record<string, unknown> } | null | undefined} host
 */
export function matchesHost(manifest, host) {
  if (!manifest) return false;
  if (!host) return true;
  const hostId = typeof host === "string" ? host : host.id;
  if (Array.isArray(manifest.hosts) && manifest.hosts.length > 0) {
    if (!hostId || !manifest.hosts.includes(hostId)) return false;
  }
  // 只给了宿主 id、没有能力信息时，声明了 requires 或 v2 必需能力的卡片一律不匹配（不能把「不知道」当成「具备」）。
  const capabilities = typeof host === "object" ? host.capabilities : null;
  if (!satisfiesRequires(capabilities, manifest.requires)) return false;
  return effectiveCardCapabilities(manifest, capabilities).missing.length === 0;
}

/** defaultOrder 升序，相同则按 id 的 en 字典序。 */
export function compareManifests(left, right) {
  if (left.defaultOrder !== right.defaultOrder) return left.defaultOrder - right.defaultOrder;
  return left.id.localeCompare(right.id, "en");
}

/**
 * 校验一组 manifest：逐个校验、拒绝重复 id，并按稳定顺序返回冻结数组。
 * @param {unknown} inputs
 */
export function validateCatalog(inputs) {
  if (!Array.isArray(inputs)) {
    fail("INVALID_TYPE", "", "catalog 必须是数组");
  }
  const manifests = inputs.map((input) => validateManifest(input));
  const seen = new Map();
  for (const manifest of manifests) {
    if (seen.has(manifest.id)) {
      fail("DUPLICATE_ID", "id", `重复的卡片 id "${manifest.id}"`);
    }
    seen.set(manifest.id, manifest);
  }
  return Object.freeze([...manifests].sort(compareManifests));
}
