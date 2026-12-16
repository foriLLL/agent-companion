import { QUOTA_CACHE_MS, QUOTA_FALLBACK_BACKEND, QUOTA_MIN_REFRESH_MS, quotaProvider, unavailableQuota } from "../../core/quota.mjs";
import { t3CodeDescriptor } from "./descriptor.mjs";

/**
 * T3 Code 页面里可读的宿主数据，给声明了 host 能力的卡片用（ctx.host）。
 *
 * 额度来源：T3 Code 自己的服务端配置（serverConfig）——它为每个 Provider 实例维护 usageLimits
 * （T3 Code 的「用量」页与模型选择器读的就是它），由 T3 Code 按自己的节奏刷新。这里只读页面里已有的状态：
 * 不发请求、不读也不传任何 token、不碰 ~/.t3/userdata/secrets/。
 * - 只认对象形状（带 providers 数组与 settings 对象，provider 带 instanceId / driver），不认压缩后的变量名或版本号；
 * - 只读已启用（provider 快照与 settings.providerInstances[实例].enabled 都没有停用）、且 usageAccess 明确为 allowed 的 Provider；
 *   denied → denied（尊重用户在 T3 Code 里的关闭）；缺省或不认识的值 → unavailable（不当作已授权）；
 * - 「读到了空配置」（providers 为空数组、settings 里有 providerInstances：全部停用或删除）与「没找到配置」严格区分：
 *   前者立即按新配置显示（没有已启用的 Provider），不沿用旧窗口；
 * - 找不到 serverConfig（T3 Code 改版、页面还没连上服务端）时返回带 fallback: "backend" 的 unavailable 快照，
 *   额度卡片改问后台（quota.mjs 的 Codex CLI 读取）；之前读到过时短暂沿用上一份并标记 stale，但最多保留
 *   STALE_MAX_MS（无法确认 Provider 是否已停用或撤销授权，不能让旧窗口一直显示），过期后丢弃并改问后台。
 * 读取节奏与后台一致（core/quota.mjs）：缓存 5 分钟，手动刷新至少间隔 60 秒，同一时刻只有一次读取。
 */

// Fiber 扫描：每次最多走这么多个节点、每个节点最多看这么多个 Hook；找不到时这段时间内不再重扫。
const MAX_FIBERS = 8_000;
const MAX_HOOKS = 48;
const MISS_RETRY_MS = 60_000;
// 找不到 serverConfig 时，上一份配置最多沿用这么久（自上次找到起算）。
export const STALE_MAX_MS = QUOTA_CACHE_MS;

const isObject = (value) => value !== null && typeof value === "object";
const isProviderEntry = (value) => isObject(value) && typeof value.instanceId === "string" && typeof value.driver === "string";

/**
 * T3 Code 的 serverConfig：providers 数组里是 Provider 实例快照，settings 是服务端设置。
 * providers 为空数组时只在 settings 带着 providerInstances 对象时才认（全部停用 / 删除后的真实空配置），
 * 免得把页面里别的「空数组 + 设置对象」误认成它。
 */
export function isT3ServerConfig(value) {
  if (!isObject(value) || !Array.isArray(value.providers) || !isObject(value.settings)) return false;
  try {
    if (value.providers.length === 0) return isObject(value.settings.providerInstances) && !Array.isArray(value.settings.providerInstances);
    return value.providers.some(isProviderEntry);
  } catch { return false; }
}

// Hook 链表里的值：useState / useReducer 的状态本身，useMemo 的 [值, 依赖]。
function hookCandidates(fiber) {
  const out = [];
  let hook = fiber.memoizedState;
  for (let index = 0; index < MAX_HOOKS && isObject(hook) && "next" in hook && "memoizedState" in hook; index += 1) {
    const state = hook.memoizedState;
    out.push(state);
    if (Array.isArray(state) && state.length === 2) out.push(state[0]);
    hook = hook.next;
  }
  return out;
}

/**
 * 从 React 根节点找 serverConfig：从已提交的那棵树（FiberRoot.current）往下走，看 props 与 Hook 状态，找到第一份就停。
 * 返回 `{ config, steps }`；找不到时 config 为 null。
 */
export function findT3ServerConfig(document, { maxFibers = MAX_FIBERS } = {}) {
  const roots = [document?.getElementById?.("root"), document?.body?.firstElementChild].filter(Boolean);
  let steps = 0;
  for (const element of roots) {
    let hostRoot;
    try {
      const key = Object.keys(element).find((name) => name.startsWith("__reactContainer$"));
      hostRoot = key ? element[key] : null;
    } catch { hostRoot = null; }
    if (!hostRoot) continue;
    const start = isObject(hostRoot.stateNode) && isObject(hostRoot.stateNode.current) ? hostRoot.stateNode.current : hostRoot;
    const seen = new Set();
    const stack = [start];
    while (stack.length && steps < maxFibers) {
      const fiber = stack.pop();
      steps += 1;
      if (!fiber || seen.has(fiber)) continue;
      seen.add(fiber);
      try {
        const props = fiber.memoizedProps;
        const candidates = isObject(props) ? Object.values(props) : [];
        if (typeof fiber.tag === "number" && [0, 11, 14, 15].includes(fiber.tag)) candidates.push(...hookCandidates(fiber));
        for (const value of candidates) if (isT3ServerConfig(value)) return { config: value, steps };
      } catch { /* 读 props / Hook 出错的节点跳过 */ }
      if (fiber.sibling) stack.push(fiber.sibling);
      if (fiber.child) stack.push(fiber.child);
    }
  }
  return { config: null, steps };
}

const timeOf = (value) => {
  const ms = typeof value === "number" ? value : Date.parse(String(value ?? ""));
  return Number.isFinite(ms) && ms > 0 ? ms : null;
};
const textOf = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);

// 宿主给的窗口名只是在复述窗口种类（Session / Weekly…）时不再重复显示：界面已按时长生成窗口名。
const GENERIC_LABELS = new Set(["session", "weekly", "monthly", "daily", "other"]);

const GENERIC_WORDS = /\b(?:session|weekly|monthly|daily|other)\b/gi;

/**
 * 窗口所属的「额度族」：宿主窗口名去掉种类词后剩下的部分（"Claude and GPT session" → "Claude and GPT"，
 * "Session" → ""）。同一个 Provider 报了多族窗口（例如 Antigravity 的 Gemini 与 Claude / GPT 各有一对 5h / 每周）时
 * 按族分组显示，否则两条「5 小时」无从区分。只看 T3 Code 通用的窗口字段，不认识具体 Provider。
 */
export function windowFamily(label) {
  return String(label ?? "").replace(GENERIC_WORDS, " ").replace(/\s+/g, " ").trim();
}

// 数值字段：只认有限的数字或数字字符串；null / 缺省 / 空串一律未知（Number(null) === 0 会把未知当成「用了 0%、剩余 100%」）。
const numberOf = (value) => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : null; }
  return null;
};

function windowsOf(limits) {
  const windows = (Array.isArray(limits?.windows) ? limits.windows : []).filter(isObject);
  return windows.map((window) => {
    const used = numberOf(window.usedPercent) ?? Number.NaN;
    const minutes = numberOf(window.windowDurationMins) ?? Number.NaN;
    const label = textOf(window.label) ?? "";
    const named = Number.isFinite(minutes) && minutes > 0;
    return {
      family: windowFamily(label),
      label: named && GENERIC_LABELS.has(label.toLowerCase()) ? "" : label,
      remainingPercent: Number.isFinite(used) ? 100 - Math.min(100, Math.max(0, used)) : null,
      resetsAtMs: timeOf(window.resetsAt),
      windowSeconds: named ? minutes * 60 : null,
      exhausted: Number.isFinite(used) && used >= 100
    };
  });
}

// 一个 Provider 的窗口按额度族分组：只有一族时原样一组；多族时每族一组，族名接在标题后，窗口名不再重复族名。
function groupsOf(base, plan, windows) {
  const families = [...new Set(windows.map((window) => window.family))];
  const strip = ({ family: _family, exhausted: _exhausted, ...window }) => window;
  const group = (id, title, items) => quotaProvider({
    ...base, id, title, plan, state: "ok",
    limitReached: items.some((window) => window.exhausted),
    windows: items.map(strip)
  });
  if (families.length <= 1) return [group(base.id, base.title, windows)];
  return families.map((family, index) => {
    const items = windows.filter((window) => window.family === family)
      .map((window) => (window.windowSeconds && window.family ? { ...window, label: "" } : window));
    return group(index === 0 ? base.id : `${base.id}:${index}`, family ? `${base.title} · ${family}` : base.title, items);
  });
}

function messages(locale) {
  const en = locale === "en";
  return {
    denied: en ? "Usage access for this provider is turned off in T3 Code" : "已在 T3 Code 里关闭这个 Provider 的额度读取",
    unknown: en ? "T3 Code hasn't confirmed usage access for this provider" : "T3 Code 没有确认允许读取这个 Provider 的额度",
    needsAccess: en ? "Allow usage access for this provider in T3 Code first" : "需要先在 T3 Code 里允许读取这个 Provider 的额度",
    notLoaded: en ? "T3 Code hasn't loaded usage for this provider yet" : "T3 Code 还没读到这个 Provider 的额度",
    unsupported: en ? "This provider doesn't report usage limits" : "这个 Provider 不提供额度信息",
    probeFailed: en ? "T3 Code couldn't read usage for this provider" : "T3 Code 读取这个 Provider 的额度失败",
    empty: en ? "No usage windows reported yet" : "暂时没有额度窗口",
    noProviders: en ? "No providers are enabled in T3 Code" : "T3 Code 没有已启用的 Provider",
    missing: en ? "Couldn't find usage data in this T3 Code version (it may have changed)" : "这个版本的 T3 Code 里没找到可读的额度数据（可能是 T3 Code 改版了）"
  };
}

/**
 * T3 Code serverConfig → 统一 QuotaSnapshot：每个已启用的 Provider 实例一组（多族窗口时每族一组），按 T3 Code 自己的顺序。
 * fetchedAt 取读到额度的 Provider 里最早的 checkedAt（如实反映这份数据有多旧）。
 */
export function normalizeT3Quota(config, { locale = "zh-CN", now = Date.now } = {}) {
  const text = messages(locale);
  const instances = isObject(config?.settings?.providerInstances) ? config.settings.providerInstances : {};
  const settingOf = (id) => (Object.hasOwn(instances, id) && isObject(instances[id]) ? instances[id] : {});
  // 停用以设置为准也以快照为准：任何一边明确停用都不显示（T3 Code 刚改设置、快照还没刷新时也立即生效）。
  const enabled = (Array.isArray(config?.providers) ? config.providers : [])
    .filter((provider) => isProviderEntry(provider) && provider.enabled !== false && provider.status !== "disabled"
      && settingOf(provider.instanceId).enabled !== false);
  if (!enabled.length) return unavailableQuota({ id: t3CodeDescriptor.id, title: t3CodeDescriptor.displayName, message: text.noProviders, now });
  const checked = [];
  const providers = enabled.flatMap((provider) => {
    const id = provider.instanceId;
    const base = { id, title: textOf(provider.displayName) ?? id, iconKey: provider.driver };
    const setting = settingOf(id);
    const access = typeof setting.usageAccess === "string" ? setting.usageAccess.trim().toLowerCase() : "";
    if (access === "denied") return quotaProvider({ ...base, state: "denied", message: text.denied });
    if (access !== "allowed") return quotaProvider({ ...base, state: "unavailable", message: text.unknown });
    const limits = isObject(provider.usageLimits) ? provider.usageLimits : null;
    if (!limits) return quotaProvider({ ...base, state: "unavailable", message: text.notLoaded });
    if (limits.needsUsageAccess === true) return quotaProvider({ ...base, state: "unavailable", message: text.needsAccess });
    if (isObject(limits.unavailable)) {
      const failed = limits.unavailable.reason === "probeFailed";
      return quotaProvider({ ...base, state: failed ? "error" : "unavailable", message: textOf(limits.unavailable.message) ?? (failed ? text.probeFailed : text.unsupported) });
    }
    const windows = windowsOf(limits);
    if (!windows.length) return quotaProvider({ ...base, state: "unavailable", message: text.empty });
    const at = timeOf(limits.checkedAt);
    if (at) checked.push(at);
    return groupsOf(base, textOf(provider.plan), windows);
  });
  return { fetchedAt: checked.length ? Math.min(...checked) : now(), providers };
}

export function createT3CodeHostApi({ document = globalThis.document, now = Date.now } = {}) {
  let config = null;
  let foundAt = -Infinity;
  let missedAt = -Infinity;
  let attemptedAt = -Infinity;
  let inflight = null;
  let found = false;

  // 页面状态在 T3 Code 每次更新时都会换成新对象：每次到期都重找，不缓存旧引用。
  function read() {
    if (now() - missedAt < MISS_RETRY_MS) return;
    const result = findT3ServerConfig(document);
    if (result.config) { config = result.config; found = true; foundAt = now(); }
    else { missedAt = now(); found = false; }
  }

  return Object.freeze({
    id: t3CodeDescriptor.id,
    displayName: t3CodeDescriptor.displayName,
    capabilities: t3CodeDescriptor.capabilities,
    quotaTitle: t3CodeDescriptor.quota?.title ?? null,
    /**
     * T3 Code 里各 Provider 的额度（QuotaSnapshot）。force 只缩短到最小刷新间隔，不会替 T3 Code 发请求。
     * 页面读不到时快照带 fallback: "backend"，额度卡片改问后台。
     */
    async quota({ force = false, locale = "zh-CN" } = {}) {
      if (inflight) await inflight;
      else {
        const age = now() - attemptedAt;
        // 手里是新鲜配置：按缓存节奏；没有或只剩旧配置：按最小刷新间隔重找，尽快确认或丢弃。
        const due = config && found ? age >= QUOTA_CACHE_MS || (force && age >= QUOTA_MIN_REFRESH_MS) : age >= QUOTA_MIN_REFRESH_MS;
        if (due) {
          inflight = Promise.resolve().then(() => {
            attemptedAt = now();
            if (force) missedAt = -Infinity;
            read();
          }).finally(() => { inflight = null; });
          await inflight;
        }
      }
      const nextRefreshAt = attemptedAt + QUOTA_MIN_REFRESH_MS;
      // 旧配置过期：无法确认 Provider 是否已停用或撤销授权，丢弃旧窗口，改问后台。
      if (config && !found && now() - foundAt > STALE_MAX_MS) config = null;
      if (!config) {
        return {
          ...unavailableQuota({ id: t3CodeDescriptor.id, title: t3CodeDescriptor.displayName, message: messages(locale).missing, now }),
          nextRefreshAt,
          fallback: QUOTA_FALLBACK_BACKEND
        };
      }
      return { ...normalizeT3Quota(config, { locale, now }), nextRefreshAt, ...(found ? {} : { stale: true }) };
    }
  });
}
