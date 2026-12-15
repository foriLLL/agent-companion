import { QUOTA_CACHE_MS, QUOTA_MIN_REFRESH_MS, quotaProvider } from "../../core/quota.mjs";
import { antigravityDescriptor } from "./descriptor.mjs";

/**
 * Antigravity 页面里可读的宿主数据，给声明了 host 能力的卡片用（ctx.host）。
 *
 * 额度：调用 Hub 自己的 agentService.retrieveUserQuotaSummary——Hub 的「模型额度」面板用的就是它，
 * 鉴权由 Hub 自己的客户端处理，这里不读、不传任何 token。客户端对象从 React 根节点往下找
 * （带 retrieveUserQuotaSummary 方法的 props），找到后缓存；页面重载或调用失败时重找一次。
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

// 找 Hub 客户端的 Fiber 扫描：每次最多走这么多个节点，找不到时这段时间内不再重扫（页面改版时不反复全树遍历）。
const MAX_FIBERS = 8_000;
const MISS_RETRY_MS = 60_000;

export function createAntigravityHostApi({ document, now = Date.now } = {}) {
  let service = null;
  let missedAt = -Infinity;
  // 额度读取节奏与后台一致：缓存 5 分钟，手动刷新至少间隔 60 秒，同一时刻只有一次读取。
  let raw = null;
  let fetchedAt = 0;
  let attemptedAt = -Infinity;
  let failure = null;
  let inflight = null;

  function findService() {
    if (now() - missedAt < MISS_RETRY_MS) return null;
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
        const props = fiber.memoizedProps;
        if (props && typeof props === "object") {
          for (const value of [props.agentService, props.value, ...Object.values(props)]) {
            if (value && typeof value === "object" && typeof value.retrieveUserQuotaSummary === "function") return value;
          }
        }
        if (fiber.child) stack.push(fiber.child);
        if (fiber.sibling) stack.push(fiber.sibling);
      }
    }
    missedAt = now();
    return null;
  }

  async function call(force) {
    service ??= findService();
    if (!service) throw Object.assign(new Error("找不到 Antigravity 的额度接口（可能是 Antigravity 改版了）"), { code: "HOST_API_MISSING" });
    try { return await service.retrieveUserQuotaSummary(force === true); }
    catch (error) {
      // 页面重载后旧客户端可能失效：重找一次再试。
      service = null;
      missedAt = -Infinity;
      service = findService();
      if (!service) throw error;
      return service.retrieveUserQuotaSummary(force === true);
    }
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
            try { raw = await call(force && raw !== null); fetchedAt = now(); failure = null; }
            catch (error) { failure = error; }
          })().finally(() => { inflight = null; });
          await inflight;
        }
      }
      if (!raw) throw failure;
      return {
        ...normalizeAntigravityQuota(raw, { locale, fetchedAt }),
        nextRefreshAt: attemptedAt + QUOTA_MIN_REFRESH_MS,
        ...(failure ? { stale: true } : {})
      };
    }
  });
}
