import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Image, Text, View } from "react-native";
import { type UsageProvider, type UsageResult, type UsageWindow, usageRpc } from "../shared/contracts.ts";
import { ANTIGRAVITY_PNG, BRAND_SVG, providerBrand } from "./brand-icons.ts";
import { CompanionSection, SectionIconButton, type Theme } from "./companion-section.tsx";
import { messages } from "./i18n.ts";
import {
  orderWindows,
  windowDisplayLabel,
  duplicateNames,
  formatBalanceText,
  formatShortDuration,
  isDarkSurface,
  isDisplayableProvider,
  minutesSince,
  remainingBarColor,
  remainingPct,
  resetInMs,
  shortenAccount,
  splitAccountName,
  type UsageLevel,
  usageLevel,
} from "./usage-format.ts";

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
  // 什么都没有的 provider（只有名字）不占行；同名多账号时才显示账号副标题。
  const providers = result ? result.providers.filter(isDisplayableProvider) : [];
  const duplicates = duplicateNames(providers);

  return (
    <CompanionSection
      id="usage"
      title={title}
      icon="Gauge"
      theme={theme}
      open={open}
      toggleLabel={t(open ? "companion.collapse" : "companion.expand", { card: title })}
      onToggle={onToggle}
      badge={open && updated ? <Text numberOfLines={1} style={{ flexShrink: 1, color: muted, fontSize: 10.5 }}>{t("usage.updated", { time: updated })}</Text> : null}
      accessory={open ? <SectionIconButton icon="RefreshCw" label={t("usage.refresh")} theme={theme} disabled={loading} onPress={() => load(true)} /> : null}
    >
      <View style={{ paddingHorizontal: 8, paddingBottom: 8, gap: 8 }}>
        {providers.length > 0 ? (
          providers.map((provider) => (
            <ProviderBlock
              key={provider.key}
              provider={provider}
              showAccount={duplicates.has(splitAccountName(provider.name).name.toLowerCase())}
              theme={theme}
              now={now}
              locale={locale}
            />
          ))
        ) : (
          <Text style={{ color: muted, fontSize: 12, paddingHorizontal: 4, paddingVertical: 6 }}>
            {failed ? t("usage.failed") : !result ? t("usage.loading") : result.codex === "pending" ? t("usage.codexPending") : t("usage.empty")}
          </Text>
        )}
        {providers.length > 0 && result?.codex === "pending" ? <Note text={t("usage.codexPending")} theme={theme} /> : null}
        {providers.length > 0 && failed ? <Note text={t("usage.failed")} theme={theme} /> : null}
      </View>
    </CompanionSection>
  );
}

function Note({ text, theme }: { text: string; theme: Theme }) {
  return <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10.5, paddingHorizontal: 4 }}>{text}</Text>;
}

/** 小胶囊：套餐（free / pro / plus）与「已达限额」。 */
function Chip({ text, theme, danger }: { text: string; theme: Theme; danger?: boolean }) {
  const colors = theme.colors;
  return (
    <View style={{ flexShrink: 0, borderRadius: 4, paddingHorizontal: 5, paddingVertical: 1, backgroundColor: colors.surface2 }}>
      <Text numberOfLines={1} style={{ color: danger ? colors.statusDanger : colors.foregroundMuted, fontSize: 10, fontWeight: danger ? "700" : "500" }}>
        {text}
      </Text>
    </View>
  );
}

/** provider 图标（14px）：OpenAI / Claude 用宿主 Icon 画内联 SVG，Antigravity 用官方 PNG；认不出的不画。 */
function BrandLogo({ id, color }: { id: string; color: string }) {
  const brand = providerBrand(id);
  if (brand === "antigravity") {
    return <Image testID="usage-brand-antigravity" accessibilityIgnoresInvertColors source={{ uri: ANTIGRAVITY_PNG }} style={{ width: 14, height: 14, borderRadius: 3, flexShrink: 0 }} />;
  }
  if (brand === "openai" || brand === "claude") {
    return (
      <View testID={`usage-brand-${brand}`} style={{ width: 14, height: 14, flexShrink: 0 }}>
        <Icon icon={{ svg: BRAND_SVG[brand] }} size={14} color={color} />
      </View>
    );
  }
  return null;
}

function ProviderBlock({ provider, showAccount, theme, now, locale }: { provider: UsageProvider; showAccount: boolean; theme: Theme; now: number; locale: string }) {
  const { t } = useTranslation(messages);
  const colors = theme.colors;
  const muted = colors.foregroundMuted;
  const { name, account } = splitAccountName(provider.name);
  const windows = orderWindows(provider.windows);
  const grid = windows.length >= 2;
  return (
    <View testID={`usage-provider-${provider.key}`} style={{ borderRadius: 10, padding: 10, gap: 8, backgroundColor: colors.surface0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
        <BrandLogo id={provider.id} color={colors.foreground} />
        <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
          {name}
        </Text>
        {provider.plan ? <Chip text={provider.plan} theme={theme} /> : null}
        {showAccount && account ? (
          <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: muted, fontSize: 10, opacity: 0.8 }}>
            {shortenAccount(account)}
          </Text>
        ) : null}
        <View style={{ flex: 1 }} />
        {provider.limitReached ? <Chip text={t("usage.limitReached")} theme={theme} danger /> : null}
      </View>
      {provider.source === "codex" ? (
        <Text numberOfLines={1} style={{ marginTop: -4, color: muted, fontSize: 10, opacity: 0.8 }}>
          {t("usage.fallback")}
        </Text>
      ) : null}
      {provider.error ? (
        <Text style={{ color: provider.status === "error" ? colors.statusDanger : muted, fontSize: 11 }}>
          {provider.stale ? t("usage.stale", { message: provider.error }) : provider.error}
        </Text>
      ) : null}
      {windows.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {windows.map((quota) => (
            <WindowCell key={quota.id} quota={quota} grid={grid} theme={theme} now={now} locale={locale} />
          ))}
        </View>
      ) : null}
      {provider.balances.map((balance) => (
        <View key={balance.id} style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
          <Text numberOfLines={1} style={{ flexShrink: 1, color: muted, fontSize: 11 }}>
            {balance.label}
          </Text>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 11.5, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
            {formatBalanceText(balance.text)}
          </Text>
        </View>
      ))}
    </View>
  );
}

/**
 * 一个额度窗口：名称 + 剩余百分比 / 3px 细进度条 / 重置倒计时。
 * 两个以上窗口时按两列排（每格 48%，最窄 112px，窄栏里自动退成一列）；只有一个时占满整行。
 */
function WindowCell({ quota, grid, theme, now, locale }: { quota: UsageWindow; grid: boolean; theme: Theme; now: number; locale: string }) {
  const { t } = useTranslation(messages);
  const remaining = remainingPct(quota);
  const level = usageLevel(quota);
  const color = levelColor(theme, level);
  // 进度条按剩余量从绿到红渐变（与抽屉 HTML 卡片一致）；数字仍按档位只在偏低时着色。
  const barColor = remainingBarColor(remaining, isDarkSurface(theme.colors.surface0)) ?? color;
  const resetIn = resetInMs(quota, now);
  const muted = theme.colors.foregroundMuted;
  return (
    <View style={{ flexBasis: grid ? "48%" : "100%", flexGrow: 1, minWidth: grid ? 112 : 0, gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: muted, fontSize: 11 }}>
          {windowDisplayLabel(quota, locale)}
        </Text>
        <Text
          accessibilityLabel={remaining === null ? t("usage.unknown") : t("usage.remaining", { pct: remaining })}
          style={{ color: level === "ok" ? theme.colors.foreground : color, fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] }}
        >
          {remaining === null ? "—" : `${remaining}%`}
        </Text>
      </View>
      <View
        accessibilityRole="progressbar"
        accessibilityValue={remaining === null ? undefined : { min: 0, max: 100, now: remaining }}
        style={{ height: 3, borderRadius: 999, backgroundColor: theme.colors.surface2, overflow: "hidden" }}
      >
        <View
          testID="usage-bar-fill"
          style={{ height: 3, width: `${remaining ?? 0}%`, borderRadius: 999, backgroundColor: barColor }}
        />
      </View>
      {resetIn !== null ? (
        <Text numberOfLines={1} style={{ color: muted, fontSize: 10.5, opacity: 0.75 }}>
          {t("usage.resetsIn", { time: formatShortDuration(resetIn, locale) })}
        </Text>
      ) : null}
    </View>
  );
}
