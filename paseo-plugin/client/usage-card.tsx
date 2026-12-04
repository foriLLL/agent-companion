import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { type UsageProvider, type UsageResult, type UsageWindow, usageRpc } from "../shared/contracts.ts";
import { CompanionSection, SectionIconButton, type Theme } from "./companion-section.tsx";
import { messages } from "./i18n.ts";
import { formatDuration, minutesSince, remainingPct, resetInMs, type UsageLevel, usageLevel } from "./usage-format.ts";

/** 展开时每 5 分钟自动刷新一次（后台本机 Codex 也是 5 分钟缓存）。 */
export const USAGE_REFRESH_MS = 5 * 60_000;
/** 本机 Codex 还在读取（pending）时隔这么久再取一次，最多取 USAGE_PENDING_TRIES 次。 */
export const USAGE_PENDING_RETRY_MS = 4_000;
export const USAGE_PENDING_TRIES = 12;
/** 倒计时与「x 分钟前」每分钟刷新。 */
const TICK_MS = 60_000;

export interface UsageSectionProps {
  theme: Theme;
  open: boolean;
  onToggle(): void;
}

function levelColor(theme: Theme, level: UsageLevel): string {
  if (level === "danger") return theme.colors.statusDanger;
  if (level === "warning") return theme.colors.statusWarning;
  if (level === "ok") return theme.colors.statusSuccess;
  return theme.colors.foregroundMuted;
}

/** 伴侣侧栏的「额度」卡片：Paseo 的额度为主，本机 Codex 兜底（合并在后台的 companion.usage 里完成）。 */
export function UsageSection({ theme, open, onToggle }: UsageSectionProps) {
  const { t, locale } = useTranslation(messages);
  const fetchUsage = useRpc(usageRpc);
  const [result, setResult] = useState(null as UsageResult | null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [now, setNow] = useState(Date.now);
  // 每完成一次读取加一：续查按「这次读取的结果」安排，不依赖结果对象是否换了引用。
  const [completed, setCompleted] = useState(0);
  const generation = useRef(0);
  const pendingTries = useRef(0);

  // retry：pending 后的续查，沿用本轮的计数；其余（展开、自动刷新、手动刷新）都开始新的一轮，计数清零。
  const load = useCallback(
    (force: boolean, retry = false) => {
      if (!retry) pendingTries.current = 0;
      const mine = ++generation.current;
      setLoading(true);
      fetchUsage(force ? { force: true } : {})
        .then((next) => {
          if (mine !== generation.current) return;
          setResult(next);
          setFailed(false);
          setCompleted((count) => count + 1);
        })
        .catch(() => {
          // 不把原始错误摆到卡片上：只给一句友好的提示，保留上一次的数据。
          if (mine === generation.current) setFailed(true);
        })
        .finally(() => {
          if (mine === generation.current) {
            setLoading(false);
            setNow(Date.now());
          }
        });
    },
    [fetchUsage],
  );

  // 展开时读取，并每 5 分钟刷新；收起后不再请求。
  useEffect(() => {
    if (!open) return undefined;
    load(false);
    const refresh = setInterval(() => load(false), USAGE_REFRESH_MS);
    const tick = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => {
      generation.current += 1;
      clearInterval(refresh);
      clearInterval(tick);
    };
  }, [open, load]);

  // 本机 Codex 首次读取要启动 codex app-server：后台回 pending 时稍后再取，读取本身在后台继续。
  useEffect(() => {
    if (!open || result?.codex !== "pending" || pendingTries.current >= USAGE_PENDING_TRIES) return undefined;
    const timer = setTimeout(() => {
      pendingTries.current += 1;
      load(false, true);
    }, USAGE_PENDING_RETRY_MS);
    return () => clearTimeout(timer);
  }, [open, result, completed, load]);

  // 按数据的实际采样时间算：刷新失败、沿用旧缓存时不会显示成「刚刚」。
  const minutes = minutesSince(result ? (result.dataAt ?? result.fetchedAt) : null, now);
  const updated = minutes === null ? null : minutes === 0 ? t("usage.justNow") : t("usage.minutesAgo", { count: minutes });
  const title = t("plugin.usage");
  const muted = theme.colors.foregroundMuted;

  return (
    <CompanionSection
      id="usage"
      title={title}
      icon="Gauge"
      theme={theme}
      open={open}
      toggleLabel={t(open ? "companion.collapse" : "companion.expand", { card: title })}
      onToggle={onToggle}
      badge={open && updated ? <Text style={{ color: muted, fontSize: 11 }}>{t("usage.updated", { time: updated })}</Text> : null}
      accessory={open ? <SectionIconButton icon="RefreshCw" label={t("usage.refresh")} theme={theme} disabled={loading} onPress={() => load(true)} /> : null}
    >
      <View style={{ paddingHorizontal: 10, paddingVertical: 8, gap: 10 }}>
        {result && result.providers.length > 0 ? (
          result.providers.map((provider) => <ProviderBlock key={provider.key} provider={provider} theme={theme} now={now} locale={locale} />)
        ) : (
          <Text style={{ color: muted, fontSize: 12 }}>
            {failed ? t("usage.failed") : !result ? t("usage.loading") : result.codex === "pending" ? t("usage.codexPending") : t("usage.empty")}
          </Text>
        )}
        {result && result.providers.length > 0 && result.codex === "pending" ? (
          <Text style={{ color: muted, fontSize: 11 }}>{t("usage.codexPending")}</Text>
        ) : null}
        {result && result.providers.length > 0 && failed ? <Text style={{ color: muted, fontSize: 11 }}>{t("usage.failed")}</Text> : null}
      </View>
    </CompanionSection>
  );
}

function ProviderBlock({ provider, theme, now, locale }: { provider: UsageProvider; theme: Theme; now: number; locale: string }) {
  const { t } = useTranslation(messages);
  const muted = theme.colors.foregroundMuted;
  return (
    <View testID={`usage-provider-${provider.key}`} style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text numberOfLines={1} style={{ flexShrink: 1, color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
          {provider.name}
        </Text>
        {provider.plan ? <Text style={{ color: muted, fontSize: 11 }}>{provider.plan}</Text> : null}
        {provider.limitReached ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: 11, fontWeight: "700" }}>{t("usage.limitReached")}</Text>
        ) : null}
        {provider.source === "codex" ? (
          <Text numberOfLines={1} style={{ flexShrink: 1, color: muted, fontSize: 10 }}>
            {t("usage.fallback")}
          </Text>
        ) : null}
      </View>
      {provider.error ? (
        <Text style={{ color: provider.status === "error" ? theme.colors.statusDanger : muted, fontSize: 11 }}>
          {provider.stale ? t("usage.stale", { message: provider.error }) : provider.error}
        </Text>
      ) : null}
      {provider.windows.map((quota) => (
        <WindowRow key={quota.id} quota={quota} theme={theme} now={now} locale={locale} />
      ))}
      {provider.balances.map((balance) => (
        <View key={balance.id} style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
          <Text numberOfLines={1} style={{ flexShrink: 1, color: muted, fontSize: 11 }}>
            {balance.label}
          </Text>
          <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>{balance.text}</Text>
        </View>
      ))}
    </View>
  );
}

function WindowRow({ quota, theme, now, locale }: { quota: UsageWindow; theme: Theme; now: number; locale: string }) {
  const { t } = useTranslation(messages);
  const remaining = remainingPct(quota);
  const level = usageLevel(quota);
  const color = levelColor(theme, level);
  const resetIn = resetInMs(quota, now);
  const muted = theme.colors.foregroundMuted;
  return (
    <View style={{ gap: 3 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: 11 }}>
          {quota.label}
        </Text>
        <Text style={{ color, fontSize: 11, fontWeight: "600" }}>{remaining === null ? t("usage.unknown") : t("usage.remaining", { pct: remaining })}</Text>
      </View>
      <View
        accessibilityRole="progressbar"
        accessibilityValue={remaining === null ? undefined : { min: 0, max: 100, now: remaining }}
        style={{ height: 5, borderRadius: 3, backgroundColor: theme.colors.surface2, overflow: "hidden" }}
      >
        <View testID="usage-bar-fill" style={{ height: 5, width: `${remaining ?? 0}%`, borderRadius: 3, backgroundColor: color }} />
      </View>
      {resetIn !== null ? <Text style={{ color: muted, fontSize: 10 }}>{t("usage.resetsIn", { time: formatDuration(resetIn, locale) })}</Text> : null}
    </View>
  );
}
