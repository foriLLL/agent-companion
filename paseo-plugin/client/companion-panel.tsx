import { type PluginWorkspacePanelProps, useSettings, useTabState, useTranslation } from "@getpaseo/plugin/client";
import { Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { Platform, Pressable, Text, View } from "react-native";
import { z } from "zod";
import { type CompanionSettings, companionSettings, DEFAULT_SETTINGS, type MediaCardId } from "../shared/contracts.ts";
import { CompanionSection, SectionIconButton, type Theme } from "./companion-section.tsx";
import { messages } from "./i18n.ts";
import { MediaPanel } from "./media-panel.tsx";
import { TasksSection } from "./tasks-card.tsx";
import { UsageSection } from "./usage-card.tsx";

export type CompanionCardId = "usage" | "tasks" | MediaCardId;
export const COMPANION_CARDS: readonly CompanionCardId[] = ["usage", "tasks", "hongguo", "emby"];
const MEDIA: ReadonlySet<CompanionCardId> = new Set(["hongguo", "emby"]);

/**
 * 媒体卡片的高度档位。ScrollView 里的子元素没有可以撑满的父高度，flex: 1 会塌成 0，
 * 所以播放器容器一律给明确的像素高度；三档都按右侧窄栏里「播放器 + 选集 + 列表」能完整显示来取。
 */
export const MEDIA_HEIGHTS = { compact: 460, standard: 580, tall: 740 } as const;
export type MediaHeight = keyof typeof MEDIA_HEIGHTS;
const HEIGHT_ORDER: readonly MediaHeight[] = ["compact", "standard", "tall"];
const HEIGHT_LABEL = { compact: "companion.heightCompact", standard: "companion.heightStandard", tall: "companion.heightTall" } as const;

/** Emby 默认收起：避免一打开侧栏就同时起两个媒体会话。 */
const DEFAULT_OPEN = { usage: true, tasks: true, hongguo: true, emby: false };
const DEFAULT_HEIGHTS = { hongguo: "standard", emby: "standard" } as const;

const heightSchema = z.enum(["compact", "standard", "tall"]);
/**
 * 每张卡片的展开状态与播放器高度，存在面板标签页的 state 里（Paseo 持久化），切回来时保持。
 * 每个字段单独兜底：旧版本或损坏的 state 里缺一项时其它项照常保留。
 */
export const companionTabStateSchema = z.object({
  open: z
    .object({
      usage: z.boolean().catch(DEFAULT_OPEN.usage),
      tasks: z.boolean().catch(DEFAULT_OPEN.tasks),
      hongguo: z.boolean().catch(DEFAULT_OPEN.hongguo),
      emby: z.boolean().catch(DEFAULT_OPEN.emby),
    })
    .catch(DEFAULT_OPEN),
  heights: z
    .object({ hongguo: heightSchema.catch(DEFAULT_HEIGHTS.hongguo), emby: heightSchema.catch(DEFAULT_HEIGHTS.emby) })
    .catch(DEFAULT_HEIGHTS),
});
type CompanionTabSchema = typeof companionTabStateSchema;
export type CompanionTabState = z.output<CompanionTabSchema>;
export const DEFAULT_TAB_STATE: CompanionTabState = { open: DEFAULT_OPEN, heights: DEFAULT_HEIGHTS };

export interface CompanionPanelProps extends PluginWorkspacePanelProps {
  /** 打开插件设置页（client.openSettings）；宿主不支持时为 undefined，齿轮不显示。 */
  openSettings?: () => void;
  /** 把红果 / Emby 单独放大到工作区标签页。 */
  popOutMedia?: (card: MediaCardId) => void;
}

/** 这个平台上、按设置开着的卡片（从上到下）。手机原生端只有额度与任务。 */
export function visibleCards(values: Pick<CompanionSettings, "usage" | "tasks" | "hongguo" | "emby">, web: boolean): CompanionCardId[] {
  return COMPANION_CARDS.filter((card) => values[card] && (web || !MEDIA.has(card)));
}

const TITLE_KEYS = { usage: "plugin.usage", tasks: "plugin.tasks", hongguo: "plugin.hongguo", emby: "plugin.emby" } as const;

/**
 * 伴侣侧栏：放在对话流右侧的 Explorer 栏（也可以拖到主区域），从上到下堆叠额度、任务、红果、Emby 四张可折叠卡片。
 * 手机原生端只渲染额度与任务：不挂任何媒体组件，也就不会发媒体 RPC。
 */
export function CompanionPanel(props: CompanionPanelProps) {
  const { theme, layout, host, navigation, tab, openSettings, popOutMedia } = props;
  const { t } = useTranslation(messages);
  const settings = useSettings(companionSettings);
  const [state, setState] = useTabState(tab, companionTabStateSchema, DEFAULT_TAB_STATE);
  const web = Platform.OS === "web";

  if (settings.status === "loading") return <Loading />;
  const values = settings.status === "ready" ? settings.values : DEFAULT_SETTINGS;
  const cards = visibleCards(values, web);
  const toggle = (card: CompanionCardId) => setState({ ...state, open: { ...state.open, [card]: !state.open[card] } });
  const cycleHeight = (card: MediaCardId) => {
    const next = HEIGHT_ORDER[(HEIGHT_ORDER.indexOf(state.heights[card]) + 1) % HEIGHT_ORDER.length];
    setState({ ...state, heights: { ...state.heights, [card]: next } });
  };
  const colors = theme.colors;
  const gap = layout.compact ? 6 : 8;

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 8,
          paddingVertical: 6,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
          backgroundColor: colors.surface1,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
          {cards.map((card) => (
            <TogglePill key={card} label={t(TITLE_KEYS[card])} a11y={t("companion.toggle", { card: t(TITLE_KEYS[card]) })} open={state.open[card]} theme={theme} onPress={() => toggle(card)} />
          ))}
        </View>
        {openSettings ? <SectionIconButton icon="Settings" label={t("companion.settings")} theme={theme} onPress={openSettings} /> : null}
      </View>
      {cards.length === 0 ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12, padding: 16, textAlign: "center" }}>{t("companion.empty")}</Text>
      ) : (
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: gap, gap }}>
          {cards.map((card) => {
            if (card === "usage") return <UsageSection key={card} theme={theme} open={state.open.usage} onToggle={() => toggle("usage")} />;
            if (card === "tasks") {
              return <TasksSection key={card} theme={theme} hostId={host.id} navigation={navigation} open={state.open.tasks} onToggle={() => toggle("tasks")} />;
            }
            return (
              <MediaSection
                key={card}
                {...props}
                card={card}
                open={state.open[card]}
                height={state.heights[card]}
                onToggle={() => toggle(card)}
                onCycleHeight={() => cycleHeight(card)}
                popOut={popOutMedia ? () => popOutMedia(card) : undefined}
              />
            );
          })}
        </ScrollView>
      )}
    </View>
  );
}

function TogglePill({ label, a11y, open, theme, onPress }: { label: string; a11y: string; open: boolean; theme: Theme; onPress(): void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11y}
      accessibilityState={{ selected: open }}
      style={{
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: open ? theme.colors.accent : theme.colors.border,
        backgroundColor: open ? theme.colors.surface2 : "transparent",
      }}
      onPress={onPress}
    >
      <Text style={{ color: open ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: 11 }}>{label}</Text>
    </Pressable>
  );
}

interface MediaSectionProps extends CompanionPanelProps {
  card: MediaCardId;
  open: boolean;
  height: MediaHeight;
  onToggle(): void;
  onCycleHeight(): void;
  popOut?: () => void;
}

/**
 * 红果 / Emby 卡片（只在桌面端与网页端渲染）。收起时整个 MediaPanel 卸载：卸载会 media.release，
 * 后台立即结束播放会话与 FFmpeg，不会在收起后继续转码。
 */
function MediaSection({ card, open, height, onToggle, onCycleHeight, popOut, theme, layout, host, navigation }: MediaSectionProps) {
  const { t } = useTranslation(messages);
  const title = t(TITLE_KEYS[card]);
  return (
    <CompanionSection
      id={card}
      title={title}
      icon={card === "hongguo" ? "Popcorn" : "Tv"}
      theme={theme}
      open={open}
      toggleLabel={t(open ? "companion.collapse" : "companion.expand", { card: title })}
      onToggle={onToggle}
      accessory={
        open ? (
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <SectionIconButton icon="ChevronsUpDown" label={t("companion.height", { card: title, value: t(HEIGHT_LABEL[height]) })} theme={theme} onPress={onCycleHeight} />
            {popOut ? <SectionIconButton icon="Maximize2" label={t("companion.popOut", { card: title })} theme={theme} onPress={popOut} /> : null}
          </View>
        ) : null
      }
    >
      {open ? (
        <View testID={`media-frame-${card}`} style={{ height: MEDIA_HEIGHTS[height] }}>
          <MediaPanel theme={theme} layout={layout} host={host} navigation={navigation} cardId={card} />
        </View>
      ) : null}
    </CompanionSection>
  );
}
