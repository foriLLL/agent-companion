// 额度卡片的纯显示逻辑：剩余百分比、颜色档位、倒计时文案。不依赖 React，可以直接在 Node 里测试。
import type { UsageProvider, UsageWindow } from "../shared/contracts.ts";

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

/** 紧凑时长（卡片窗口格子底行）：「3天20h」「4h12m」「8m」；英文「3d 20h」「4h 12m」。不足一分钟算一分钟。 */
export function formatShortDuration(ms: number, locale: string): string {
  const zh = !locale.toLowerCase().startsWith("en");
  const totalMinutes = Math.max(1, Math.ceil(ms / 60_000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(zh ? `${days}天` : `${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (days === 0 && minutes > 0) parts.push(`${minutes}m`);
  return parts.slice(0, 2).join(zh ? "" : " ");
}

/**
 * 值得占一行的 provider：有可显示的百分比、有余额、有错误说明或已达限额。
 * 什么都没有的（比如只报了名字的 Kimi）不渲染，免得卡片底部挂着空标题。
 */
export function isDisplayableProvider(provider: Pick<UsageProvider, "windows" | "balances" | "error" | "limitReached">): boolean {
  return provider.windows.some((quota) => quota.usedPct !== null) || provider.balances.length > 0 || Boolean(provider.error) || provider.limitReached;
}

export interface AccountName {
  /** 主名称，如「Codex」。 */
  name: string;
  /** 括号里或末尾的账号（邮箱等）；没有时为 null。 */
  account: string | null;
}

/**
 * 把「Codex (someone@example.com)」拆成主名称与账号；只认带 @ 的账号，「Claude (Max)」这类括号说明原样保留在主名称里。
 */
export function splitAccountName(raw: string): AccountName {
  const text = raw.trim();
  const paren = /^(.+?)\s*[(（]\s*([^()（）]*@[^()（）]*?)\s*[)）]$/u.exec(text);
  if (paren) return { name: paren[1].trim(), account: paren[2].trim() };
  const trailing = /^(.+?)\s*[·|:-]\s*(\S+@\S+)$/u.exec(text);
  if (trailing) return { name: trailing[1].trim(), account: trailing[2].trim() };
  return { name: text, account: null };
}

/** 账号副标题截短：邮箱保留开头与域名开头（「b2c7y7w…@privaterelay…」），其它按长度截断。 */
export function shortenAccount(account: string, max = 24): string {
  if (account.length <= max) return account;
  const at = account.indexOf("@");
  if (at > 0) {
    const local = account.slice(0, at);
    const domain = account.slice(at + 1);
    const head = local.length > 8 ? `${local.slice(0, 7)}…` : local;
    const tail = domain.length > 13 ? `${domain.slice(0, 12)}…` : domain;
    return `${head}@${tail}`;
  }
  return `${account.slice(0, max - 1)}…`;
}

/** 小写的主名称（duplicateNames 的元素）。写成别名，避免小写泛型被客户端 DOM 审计当成标签。 */
export type NameKey = string;

/** 同一主名称出现不止一次时才需要账号副标题来区分（按主名称、不分大小写计数）。 */
export function duplicateNames(providers: readonly Pick<UsageProvider, "name">[]): ReadonlySet<NameKey> {
  const counts = new Map<NameKey, number>();
  for (const provider of providers) {
    const key = splitAccountName(provider.name).name.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count > 1).map(([key]) => key));
}

const GROUPED = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const GROUPED_MONEY = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * 余额文案里的数字：≥100 的非金额数字取整并加千分位（「57004.36 credits」→「57,004 credits」），
 * 金额（$ 开头）保留两位小数、加千分位；小数字原样保留。
 */
export function formatBalanceText(text: string): string {
  return text.replace(/(\$?)(\d+(?:\.\d+)?)/g, (match, dollar: string, digits: string) => {
    const value = Number(digits);
    if (!Number.isFinite(value)) return match;
    if (dollar) return value >= 1000 ? `$${GROUPED_MONEY.format(value)}` : match;
    return value >= 100 ? GROUPED.format(Math.round(value)) : match;
  });
}

const ZH_WINDOW_WORDS: readonly [RegExp, string][] = [
  [/\bweekly\b/gi, "周"],
  [/\bdaily\b/gi, "日"],
  [/\bmonthly\b/gi, "月"],
  [/\b(\d+)[\s-]*hours?\b/gi, "$1h"],
  [/\b(\d+)[\s-]*days?\b/gi, "$1天"],
  [/\b7d\b/g, "周"],
  [/\b1d\b/g, "日"],
];

/**
 * 窗口名精简：中文界面把 Weekly / Daily / 5-hour / 7d 之类换成「周」「日」「5h」；
 * 两种语言都把「Claude and GPT」这类并列写成「Claude & GPT」（Antigravity 的 4 个窗口在窄抽屉里不折行）。完整名称留在 hint。
 */
export function compactWindowLabel(label: string, locale: string): string {
  let text = label.replace(/\s+and\s+/gi, " & ");
  if (locale.toLowerCase().startsWith("en")) return text.replace(/\s+/g, " ").trim();
  for (const [pattern, replacement] of ZH_WINDOW_WORDS) text = text.replace(pattern, replacement);
  return text.replace(/\s+/g, " ").trim();
}
