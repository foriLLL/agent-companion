// 额度卡片的纯显示逻辑：剩余百分比、颜色档位、倒计时文案。不依赖 React，可以直接在 Node 里测试。
import type { UsageWindow } from "../shared/contracts.ts";

export type UsageLevel = "ok" | "warning" | "danger" | "unknown";

/** 剩余百分比（0–100，取整）；不知道已用多少时为 null。 */
export function remainingPct(quota: Pick<UsageWindow, "usedPct">): number | null {
  if (quota.usedPct === null || !Number.isFinite(quota.usedPct)) return null;
  return Math.round(Math.min(100, Math.max(0, 100 - quota.usedPct)));
}

/** 颜色档位：先认 provider 给的 tone，没有时按剩余量：≤10% 危险、≤30% 警告。 */
export function usageLevel(quota: Pick<UsageWindow, "usedPct" | "tone">): UsageLevel {
  if (quota.tone === "danger") return "danger";
  if (quota.tone === "warning") return "warning";
  if (quota.tone === "ok") return "ok";
  const remaining = remainingPct(quota);
  if (remaining === null) return "unknown";
  if (remaining <= 10) return "danger";
  if (remaining <= 30) return "warning";
  return "ok";
}

/** 时长：「2 天 3 小时」「4 小时 12 分」「8 分」；英文同形。不足一分钟算一分钟。 */
export function formatDuration(ms: number, locale: string): string {
  const zh = !locale.toLowerCase().startsWith("en");
  const totalMinutes = Math.max(1, Math.ceil(ms / 60_000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(zh ? `${days} 天` : `${days}d`);
  if (hours > 0) parts.push(zh ? `${hours} 小时` : `${hours}h`);
  if (days === 0 && minutes > 0) parts.push(zh ? `${minutes} 分` : `${minutes}m`);
  return parts.slice(0, 2).join(" ");
}

/** 离重置还有多久；没有重置时间或已经过了时为 null。 */
export function resetInMs(quota: Pick<UsageWindow, "resetsAt">, now: number): number | null {
  if (!quota.resetsAt) return null;
  const at = Date.parse(quota.resetsAt);
  if (!Number.isFinite(at) || at <= now) return null;
  return at - now;
}

/** 「x 分钟前」：用在卡片标题右侧的更新时间。 */
export function minutesSince(iso: string | null, now: number): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.floor((now - at) / 60_000));
}
