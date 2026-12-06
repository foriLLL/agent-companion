// companion.usage 的结果 → 原版额度卡片（cards/usage/renderer.mjs）的数据形状。纯逻辑，不依赖 React 与 DOM。
// 多个 provider（Paseo 的 Codex / Claude / Antigravity …，以及本机 Codex 兜底）各成一组窗口：
// 只有名字的空 provider 不显示，同名多账号才带截短的账号，余额数字加千分位。
import type { UsageResult } from "../shared/contracts.ts";
import {
  orderWindows,
  windowDisplayLabel,
  duplicateNames,
  formatBalanceText,
  isDisplayableProvider,
  remainingPct,
  shortenAccount,
  splitAccountName,
} from "./usage-format.ts";

export interface UsageCardItem {
  label: string;
  hint: string;
  /** 剩余百分比 0–100；不知道时为 null。 */
  remaining: number | null;
  /** 秒级时间戳（与 Codex 的 limits 同单位）；没有重置时间时为 null。 */
  resetsAt: number | null;
  disabled: boolean;
}

export interface UsageCardProvider {
  title: string;
  /** 套餐 / 级别（如 Max 5x、Pro），卡片里显示成标题旁的灰色小标签；没有时为空串。 */
  plan: string;
  /** 额度来源 id（Paseo usage source id，如 codex-proxied、claude、antigravity）；卡片按它在标题前画品牌图标。 */
  id: string;
  items: UsageCardItem[];
}

export interface UsageCardNote {
  text: string;
  tone: "" | "warn" | "bad";
}

export interface UsageCardData {
  ok: boolean;
  stale: boolean;
  error: string | null;
  fetchedAt: number | null;
  plan: null;
  limits: never[];
  credits: null;
  limitReached: boolean;
  providers: UsageCardProvider[];
  notes: UsageCardNote[];
}

function text(locale: string, zh: string, en: string): string {
  return locale.toLowerCase().startsWith("en") ? en : zh;
}

function seconds(iso: string | null): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? Math.floor(at / 1000) : null;
}

/** 卡片数据。locale 决定窗口名与说明的语言（中文界面把 Weekly / 5-hour 精简成「周」「5h」）。 */
export function usageCardData(result: UsageResult, locale: string): UsageCardData {
  const shown = result.providers.filter(isDisplayableProvider);
  const duplicates = duplicateNames(shown);
  const providers: UsageCardProvider[] = [];
  const notes: UsageCardNote[] = [];
  for (const provider of shown) {
    const { name, account } = splitAccountName(provider.name);
    const label = account && duplicates.has(name.toLowerCase()) ? `${name} · ${shortenAccount(account)}` : name;
    const items = orderWindows(provider.windows.filter((quota) => quota.usedPct !== null))
      .map((quota) => ({
        label: windowDisplayLabel(quota, locale),
        hint: quota.label,
        remaining: remainingPct(quota),
        resetsAt: seconds(quota.resetsAt),
        disabled: false,
      }));
    if (items.length > 0) providers.push({ title: label, plan: provider.plan ?? "", id: provider.id, items });
    for (const balance of provider.balances) {
      const amount = formatBalanceText(balance.text);
      // 「57,004 credits」已经带了单位时不再重复「Credits」标签。
      const named = balance.label && !amount.toLowerCase().includes(balance.label.toLowerCase()) ? `${balance.label} ${amount}` : amount;
      notes.push({ text: `${label} ${named}`.replace(/\s+/g, " ").trim(), tone: "" });
    }
    if (provider.limitReached) notes.push({ text: text(locale, `${label} 已达限额`, `${label}: limit reached`), tone: "bad" });
    if (provider.error) {
      const message = provider.stale
        ? text(locale, `${label}：刷新失败，显示的是上次结果（${provider.error}）`, `${label}: showing earlier data (${provider.error})`)
        : `${label}：${provider.error}`;
      notes.push({ text: message, tone: provider.status === "error" ? "warn" : "" });
    }
  }
  if (result.refresh === "pending") {
    notes.push({ text: text(locale, "正在刷新额度（含 Antigravity 等手动刷新的来源）…", "Refreshing usage (including manual sources like Antigravity)…"), tone: "" });
  } else if (result.refresh === "failed") {
    notes.push({ text: text(locale, "刷新额度失败，显示的是缓存数据", "Couldn't refresh usage; showing cached data"), tone: "warn" });
  }
  if (result.codex === "pending") {
    notes.push({ text: text(locale, "正在读取本机 Codex 额度…", "Reading Codex usage on this machine…"), tone: "" });
  } else if (providers.length === 0 && notes.length === 0) {
    notes.push({
      text: text(locale, "暂无额度数据：在 Paseo 设置里打开额度，或安装 Codex 桌面版。", "No usage data yet. Turn on usage in Paseo settings, or install the Codex desktop app."),
      tone: "",
    });
  }
  const dataAt = Date.parse(result.dataAt ?? result.fetchedAt);
  return {
    ok: true,
    stale: false,
    error: null,
    fetchedAt: Number.isFinite(dataAt) ? dataAt : null,
    plan: null,
    limits: [],
    credits: null,
    limitReached: false,
    providers,
    notes,
  };
}
