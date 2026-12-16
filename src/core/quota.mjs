/**
 * 统一额度契约 QuotaSnapshot（纯逻辑，浏览器与 Node 共用，不认识具体宿主）：
 *
 * {
 *   fetchedAt,                       // 毫秒
 *   providers: [{
 *     id, title, iconKey?, plan?,
 *     state: "ok" | "unavailable" | "denied" | "error",
 *     message?,                      // 非 ok 时给用户看的原因
 *     windows: [{ label, remainingPercent, resetsAtMs, windowSeconds? }]
 *              // 剩余百分比 0..100 或 null；重置时间毫秒或 null；windowSeconds 给出时界面按语言生成窗口名
 *     limitReached?, credits?        // 额度已用完、剩余积分（宿主报告时才有）
 *   }],
 *   stale?, nextRefreshAt?,
 *   fallback?: "backend"             // 只出现在页面额度（ctx.host.quota）里：页面这次读不到，额度卡片改问后台（RPC status）；
 *                                    // 只有 quota.source 为 hybrid 的宿主才会给出，后台快照不带这个字段
 * }
 *
 * 各宿主（Codex 后台、T3 Code 后台、Antigravity 页面）都输出这一种形状，额度卡片不写任何宿主分支。
 * 读取节奏统一：默认缓存 5 分钟，手动刷新至少间隔 60 秒，同一时刻只有一次读取在进行。
 */

export const QUOTA_STATES = Object.freeze(["ok", "unavailable", "denied", "error"]);
export const QUOTA_CACHE_MS = 5 * 60_000;
export const QUOTA_MIN_REFRESH_MS = 60_000;
/** 页面额度读不到、请额度卡片改问后台时，快照上的 fallback 取值。 */
export const QUOTA_FALLBACK_BACKEND = "backend";

const MAX_PROVIDERS = 16;
const MAX_WINDOWS = 16;
const text = (value, limit = 120) => (typeof value === "string" && value.trim() ? value.replace(/\s+/g, " ").trim().slice(0, limit) : null);
const time = (value) => (Number.isFinite(value) && value > 0 ? Math.round(value) : null);

export function quotaWindow({ label, remainingPercent = null, resetsAtMs = null, windowSeconds = null }) {
  const percent = Number.isFinite(remainingPercent) ? Math.round(Math.min(100, Math.max(0, remainingPercent))) : null;
  return {
    label: text(label, 60) ?? "", remainingPercent: percent, resetsAtMs: time(resetsAtMs),
    ...(time(windowSeconds) ? { windowSeconds: time(windowSeconds) } : {})
  };
}

export function quotaProvider({ id, title, iconKey = null, plan = null, state = "ok", message = null, windows = [], limitReached = false, credits = null }) {
  const normalizedState = QUOTA_STATES.includes(state) ? state : "error";
  const ok = normalizedState === "ok";
  return {
    id: text(id, 64) ?? "provider",
    title: text(title, 80) ?? text(id, 64) ?? "",
    ...(text(iconKey, 32) ? { iconKey: text(iconKey, 32) } : {}),
    ...(text(plan, 40) ? { plan: text(plan, 40) } : {}),
    state: normalizedState,
    ...(text(message, 200) ? { message: text(message, 200) } : {}),
    windows: ok ? (Array.isArray(windows) ? windows : []).slice(0, MAX_WINDOWS).map(quotaWindow) : [],
    ...(ok && limitReached === true ? { limitReached: true } : {}),
    ...(ok && Number.isFinite(credits) ? { credits } : {})
  };
}

/** 任意来源的结果 → 合法的 QuotaSnapshot（字段白名单、范围裁剪）。 */
export function normalizeQuotaSnapshot(raw, { now = Date.now } = {}) {
  const providers = (Array.isArray(raw?.providers) ? raw.providers : []).slice(0, MAX_PROVIDERS).map(quotaProvider);
  return {
    fetchedAt: time(raw?.fetchedAt) ?? now(),
    providers,
    ...(raw?.stale === true ? { stale: true } : {}),
    ...(time(raw?.nextRefreshAt) ? { nextRefreshAt: time(raw.nextRefreshAt) } : {})
  };
}

/** 整份额度都不可用时的快照（例如宿主没有额度来源）：一个带原因的 provider，不伪造窗口。 */
export function unavailableQuota({ id = "quota", title = "", state = "unavailable", message, now = Date.now } = {}) {
  return { fetchedAt: now(), providers: [quotaProvider({ id, title, state, message })] };
}

/**
 * 统一读取节奏：缓存 cacheMs，手动刷新至少间隔 minRefreshMs，并发调用共享一次读取；
 * - 尝试时间独立记录：成功、失败都进入同一段冷却（失败不会让下一次调用绕过节奏立刻再读）；
 * - 读取进行中时任何 read（含 force）都等待同一次读取，不会先拿到旧快照；
 * - 某个 provider 读取失败时，只有**同一身份**（cacheKey，缺省为 id）上一次成功的窗口才会沿用并标记 stale，
 *   不同实例、不同 Home、不同授权状态的结果绝不互相顶替；整次读取抛错（身份都无法确认）时不沿用任何旧窗口。
 * fetch({ signal }) 返回 QuotaSnapshot（或能被 normalizeQuotaSnapshot 接受的对象）；provider 上可带
 * cacheKey（字符串，不会出现在输出里）声明它的身份。
 */
export function createQuotaCache({ fetch, now = Date.now, cacheMs = QUOTA_CACHE_MS, minRefreshMs = QUOTA_MIN_REFRESH_MS }) {
  let snapshot = null;
  let keys = [];
  let attemptedAt = null;
  let inflight = null;
  const lifecycle = new AbortController();

  const keyOf = (raw, normalized) => (typeof raw?.cacheKey === "string" && raw.cacheKey ? raw.cacheKey : `id:${normalized.id}`);

  function merge(next, nextKeys) {
    if (!snapshot) return { value: next, stale: false };
    const previous = new Map();
    snapshot.providers.forEach((provider, index) => {
      if (provider.state === "ok" && provider.windows.length) previous.set(keys[index], provider);
    });
    let stale = false;
    const providers = next.providers.map((provider, index) => {
      if (provider.state !== "error" || nextKeys[index] === undefined) return provider;
      const last = previous.get(nextKeys[index]);
      if (!last) return provider;
      stale = true;
      // 沿用的是同一身份上一次成功的窗口：状态保持 ok，原因换成这次的失败说明。
      return { ...last, ...(provider.message ? { message: provider.message } : {}) };
    });
    return { value: stale ? { ...next, providers, stale: true } : next, stale };
  }

  function refresh() {
    inflight ??= (async () => {
      attemptedAt = now();
      let next;
      let nextKeys = [];
      try {
        const raw = await fetch({ signal: lifecycle.signal });
        next = normalizeQuotaSnapshot(raw, { now });
        const rawProviders = Array.isArray(raw?.providers) ? raw.providers : [];
        nextKeys = next.providers.map((provider, index) => keyOf(rawProviders[index], provider));
      } catch (error) {
        next = unavailableQuota({ state: "error", message: error?.message ?? String(error), now });
        nextKeys = [];
      }
      snapshot = merge(next, nextKeys).value;
      keys = nextKeys;
      return snapshot;
    })().finally(() => { inflight = null; });
    return inflight;
  }

  return {
    async read({ force = false } = {}) {
      let result;
      if (inflight) result = await inflight;
      else {
        const age = attemptedAt === null ? Infinity : now() - attemptedAt;
        const due = !snapshot || age >= cacheMs || (force && age >= minRefreshMs);
        result = due ? await refresh() : snapshot;
      }
      return { ...result, nextRefreshAt: (attemptedAt ?? now()) + minRefreshMs };
    },
    get snapshot() { return snapshot; },
    dispose() { lifecycle.abort(); }
  };
}
