import { QUOTA_CACHE_MS, QUOTA_MIN_REFRESH_MS, quotaProvider, unavailableQuota } from "../../core/quota.mjs";
import { antigravityDescriptor } from "./descriptor.mjs";

/**
 * Antigravity 页面里可读的宿主数据，给声明了 host 能力的卡片用（ctx.host）。
 *
 * 额度来源按能力探测、依次回退（只认对象形状，不认压缩后的变量名，也不认版本号）：
 * 1. Hub 自己的客户端：带 retrieveUserQuotaSummary 方法的对象——Hub 的「模型额度」面板用的就是它，
 *    鉴权由 Hub 自己的客户端处理，这里不读、不传任何 token。旧版直接作为组件 props（如 agentService）；
 *    2.41 起只在服务 Context 的值里（value.core.cloudCodeService）。
 * 2. Hub 的额度缓存：react-redux Provider 的 store 里 RTK Query 的 modelQuotaApi（getModelQuota 的结果）。
 *    只读、不发请求，Hub 自己刷新时跟着变；找不到客户端或客户端调用失败时用。
 * 3. 都没有：返回 unavailable 快照（卡片显示降级提示），不抛错。
 * 来源从 React 根节点往下一次扫描找到后缓存；页面重载或调用失败时重找一次。
 * 输出在此处归一化为统一 QuotaSnapshot，让额度卡片不写任何宿主分支。
 */

// Antigravity 的窗口写法：5h / weekly / daily，或 <数字><s|m|h|d>。
export function antigravityWindowLabel(window, fallback = "额度", locale = "zh-CN") {
  const en = locale === "en";
  const value = String(window ?? "").trim().toLowerCase();
  if (value === "weekly") return en ? "Weekly" : "每周";
  if (value === "daily") return en ? "Daily" : "每天";
  const match = /^(\d+)([smhd])$/.exec(value);
  if (match) return en ? `${match[1]}${match[2]}` : `${match[1]} ${{ s: "秒", m: "分钟", h: "小时", d: "天" }[match[2]]}`;
  return fallback || (en ? "Quota" : "额度");
}

// Antigravity 窗口写法 → 秒（5h / daily / weekly / <数字><s|m|h|d>）；认不出时为 null。
export function antigravityWindowSeconds(window) {
  const value = String(window ?? "").trim().toLowerCase();
  if (value === "weekly") return 7 * 86400;
  if (value === "daily") return 86400;
  if (value === "monthly") return 30 * 86400;
  const match = /^(\d+)([smhd])$/.exec(value);
  return match ? Number(match[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[match[2]] : null;
}

// 分组名：按桶 id 前缀认出 Gemini 与第三方模型，其余用 Antigravity 给的名字。
export function antigravityGroupLabel(group, locale = "zh-CN") {
  const en = locale === "en";
  const id = group?.buckets?.[0]?.id ?? "";
  if (id.startsWith("gemini")) return en ? "Gemini Models" : "Gemini 模型";
  if (id.startsWith("3p")) return en ? "Claude / GPT Models" : "Claude / GPT 模型";
  return group?.name || (en ? "Models" : "模型");
}

function byWindowLength(items, lengthOf) {
  const length = (item) => {
    const value = lengthOf(item);
    return Number.isFinite(value) && value > 0 ? value : Number.POSITIVE_INFINITY;
  };
  return items.map((item, index) => ({ item, index }))
    .sort((a, b) => length(a.item) - length(b.item) || a.index - b.index)
    .map(({ item }) => item);
}

const seconds = (stamp) => {
  if (!stamp || typeof stamp !== "object") return null;
  const value = Number(stamp.seconds ?? 0) + Number(stamp.nanos ?? 0) / 1e9;
  return Number.isFinite(value) && value > 0 ? value : null;
};

/**
 * 将 Antigravity 原始额度响应归一化为统一 QuotaSnapshot：每个模型分组一个 provider，窗口短的在前。
 */
export function normalizeAntigravityQuota(result, { locale = "zh-CN", fetchedAt = Date.now() } = {}) {
  const response = result?.response ?? result ?? {};
  const groups = (Array.isArray(response.groups) ? response.groups : []).map((group) => ({
    name: typeof group?.displayName === "string" ? group.displayName : "",
    buckets: (Array.isArray(group?.buckets) ? group.buckets : []).map((bucket) => {
      const remaining = bucket?.remaining?.case === "remainingFraction" ? Number(bucket.remaining.value) : NaN;
      return {
        id: String(bucket?.bucketId ?? ""),
        window: String(bucket?.window ?? ""),
        name: typeof bucket?.displayName === "string" ? bucket.displayName : "",
        remaining: Number.isFinite(remaining) ? Math.min(1, Math.max(0, remaining)) : null,
        resetsAt: seconds(bucket?.resetTime),
        disabled: bucket?.disabled === true
      };
    })
  }));
  const providers = groups
    .filter((group) => group.buckets.length > 0)
    .map((group, index) => quotaProvider({
      id: `antigravity:${group.buckets[0].id.split(/[-_:]/)[0] || index}`,
      iconKey: "antigravity",
      title: antigravityGroupLabel(group, locale),
      state: "ok",
      windows: byWindowLength(group.buckets.filter((bucket) => !bucket.disabled), (bucket) => antigravityWindowSeconds(bucket.window)).map((bucket) => ({
        label: antigravityWindowLabel(bucket.window, bucket.name, locale),
        remainingPercent: bucket.remaining === null ? null : bucket.remaining * 100,
        resetsAtMs: bucket.resetsAt === null ? null : bucket.resetsAt * 1000
      }))
    }));
  return { fetchedAt, providers };
}

// Fiber 扫描：每次最多走这么多个节点，找不到时这段时间内不再重扫（页面改版时不反复全树遍历）。
const MAX_FIBERS = 8_000;
const MISS_RETRY_MS = 60_000;
const QUOTA_METHOD = "retrieveUserQuotaSummary";
const QUOTA_REDUCER = "modelQuotaApi";

const isObject = (value) => value !== null && typeof value === "object";

// 来源 1：值本身，或服务容器里常见的几处位置（旧版 agentService props；2.41 起 Context 值的 core.cloudCodeService）。
export function findQuotaClient(value) {
  if (!isObject(value)) return null;
  const core = isObject(value.core) ? value.core : null;
  for (const candidate of [value, value.agentService, value.cloudCodeService, core?.cloudCodeService, core?.agentService]) {
    if (isObject(candidate) && typeof candidate[QUOTA_METHOD] === "function") return candidate;
  }
  return null;
}

// 来源 2：Redux store（直接是 store，或 react-redux Context 值里的 store），且 state 里挂着额度切片。
export function findQuotaStore(value) {
  for (const candidate of [value, isObject(value) ? value.store : null]) {
    if (!isObject(candidate) || typeof candidate.getState !== "function" || typeof candidate.subscribe !== "function") continue;
    try { if (isObject(candidate.getState()?.[QUOTA_REDUCER])) return candidate; }
    catch { /* 不是我们要的 store */ }
  }
  return null;
}

/**
 * 从额度切片里取 Hub 最近一次读到的额度：只认带 groups 数组的查询结果（不认 endpoint 名），
 * 优先不分范围的那一份（键 "all"），其次任意不带 scope 的，再其次任意一份。读不到时为 null。
 */
export function readQuotaStore(store) {
  let slice;
  try { slice = store.getState()?.[QUOTA_REDUCER]; } catch { return null; }
  const queries = isObject(slice?.queries) ? slice.queries : {};
  const entries = Object.entries(queries)
    .filter(([, query]) => isObject(query) && isObject(query.data) && Array.isArray(query.data.groups) && query.data.isInitialized !== false);
  const rank = ([key]) => (key === "all" ? 0 : key.includes("scope:") ? 2 : 1);
  const [, best] = entries.sort((a, b) => rank(a) - rank(b))[0] ?? [];
  if (!best) return null;
  const at = Number(best.fulfilledTimeStamp);
  return { raw: best.data, at: Number.isFinite(at) && at > 0 ? at : null };
}

function quotaMissing(reason) {
  return Object.assign(new Error(reason === "notLoaded" ? "Antigravity 还没加载模型额度" : "找不到 Antigravity 的额度接口（可能是 Antigravity 改版了）"), { code: "HOST_API_MISSING", reason });
}

function missingMessage(reason, locale) {
  const en = locale === "en";
  if (reason === "notLoaded") {
    return en ? "Antigravity hasn't loaded model quota yet. Open its model quota panel once, then refresh."
      : "Antigravity 还没加载模型额度，在 Antigravity 里打开一次模型额度面板后再刷新";
  }
  return en ? "No readable quota source in this Antigravity version (it may have changed)."
    : "这个版本的 Antigravity 里没找到可读的额度来源（可能是 Antigravity 改版了）";
}

export function createAntigravityHostApi({ document, now = Date.now } = {}) {
  let client = null;
  let store = null;
  let missedAt = -Infinity;
  // 额度读取节奏与后台一致：缓存 5 分钟，手动刷新至少间隔 60 秒，同一时刻只有一次读取。
  let raw = null;
  let fetchedAt = 0;
  let attemptedAt = -Infinity;
  let failure = null;
  let inflight = null;

  // 一次扫描同时找两种来源：找到客户端就停（缓存只在没有客户端时才用）。
  function locate() {
    if (now() - missedAt < MISS_RETRY_MS) return;
    client = null;
    store = null;
    const roots = [document.getElementById("root"), document.body?.firstElementChild].filter(Boolean);
    let steps = 0;
    for (const element of roots) {
      const key = Object.keys(element).find((name) => name.startsWith("__reactContainer$"));
      if (!key) continue;
      const seen = new Set();
      const stack = [element[key]];
      while (stack.length && steps < MAX_FIBERS) {
        const fiber = stack.pop();
        steps += 1;
        if (!fiber || seen.has(fiber)) continue;
        seen.add(fiber);
        try {
          const props = fiber.memoizedProps;
          if (isObject(props)) {
            for (const value of Object.values(props)) {
              client ??= findQuotaClient(value);
              store ??= findQuotaStore(value);
              if (client) return;
            }
          }
        } catch { /* 读 props 出错的节点跳过 */ }
        if (fiber.child) stack.push(fiber.child);
        if (fiber.sibling) stack.push(fiber.sibling);
      }
    }
    if (!store) missedAt = now();
  }

  const fromClient = async (force) => ({ raw: await client[QUOTA_METHOD](force === true), at: now() });

  function fromStore() {
    const cached = store ? readQuotaStore(store) : null;
    return cached ? { raw: cached.raw, at: cached.at ?? now() } : null;
  }

  async function read(force) {
    if (!client && !store) locate();
    if (client) {
      try { return await fromClient(force); }
      catch (error) {
        // 页面重载后旧客户端可能失效：重找一次再试；仍不行时退到 Hub 的额度缓存。
        missedAt = -Infinity;
        locate();
        if (client) return fromClient(force);
        const cached = fromStore();
        if (cached) return cached;
        throw error;
      }
    }
    const cached = fromStore();
    if (cached) return cached;
    throw quotaMissing(store ? "notLoaded" : "missing");
  }

  return Object.freeze({
    id: antigravityDescriptor.id,
    displayName: antigravityDescriptor.displayName,
    capabilities: antigravityDescriptor.capabilities,
    quotaTitle: antigravityDescriptor.quota?.title ?? null,
    /** Antigravity 账号的额度（QuotaSnapshot）：按模型分组，每组短窗口在前。force 时让 Antigravity 重新向服务端取（受最小间隔限制）。 */
    async quota({ force = false, locale = "zh-CN" } = {}) {
      // 读取进行中：任何调用（含 force）都等同一次读取。尝试时间独立记录：失败同样进入冷却——
      // 还没成功读到过时最快每 QUOTA_MIN_REFRESH_MS 重试一次，绝不因为 raw 为空就每次调用都去打接口。
      if (inflight) await inflight;
      else {
        const age = now() - attemptedAt;
        const due = raw ? age >= QUOTA_CACHE_MS || (force && age >= QUOTA_MIN_REFRESH_MS) : age >= QUOTA_MIN_REFRESH_MS;
        if (due) {
          inflight = (async () => {
            attemptedAt = now();
            try { ({ raw, at: fetchedAt } = await read(force && raw !== null)); failure = null; }
            catch (error) { failure = error; }
          })().finally(() => { inflight = null; });
          await inflight;
        }
      }
      const nextRefreshAt = attemptedAt + QUOTA_MIN_REFRESH_MS;
      if (!raw) {
        // 没有任何可读来源：降级为带原因的 unavailable 快照，卡片显示提示而不是报错。
        if (failure?.code === "HOST_API_MISSING") {
          return {
            ...unavailableQuota({ id: antigravityDescriptor.id, title: antigravityDescriptor.displayName, message: missingMessage(failure.reason, locale), now }),
            nextRefreshAt
          };
        }
        throw failure;
      }
      return {
        ...normalizeAntigravityQuota(raw, { locale, fetchedAt }),
        nextRefreshAt,
        ...(failure ? { stale: true } : {})
      };
    }
  });
}
