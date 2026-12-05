import { type PluginWorkspacePanelProps, useSettings, useTabState, useTranslation } from "@getpaseo/plugin/client";
import { Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";
import { type CompanionSettings, companionSettings, DEFAULT_SETTINGS } from "../shared/contracts.ts";
import { SectionIconButton, type Theme } from "./companion-section.tsx";
import { messages } from "./i18n.ts";
import { TasksSection } from "./tasks-card.tsx";
import { UsageSection } from "./usage-card.tsx";

export type CompanionCardId = "usage" | "tasks";
/** 手机原生端的伴侣面板只有额度与任务；红果 / Emby 与桌面端的全部卡片在全局伴侣抽屉里（client/web.ts）。 */
export const COMPANION_CARDS: readonly CompanionCardId[] = ["usage", "tasks"];

const DEFAULT_OPEN = { usage: true, tasks: true };

/**
 * 每张卡片的展开状态，存在面板标签页的 state 里（Paseo 持久化），切回来时保持。
 * 每个字段单独兜底：旧版本（带红果 / Emby 与播放器高度）或损坏的 state 里缺一项时其它项照常保留。
 */
export const companionTabStateSchema = z.object({
  open: z
    .object({
      usage: z.boolean().catch(DEFAULT_OPEN.usage),
      tasks: z.boolean().catch(DEFAULT_OPEN.tasks),
    })
    .catch(DEFAULT_OPEN),
});
type CompanionTabSchema = typeof companionTabStateSchema;
export type CompanionTabState = z.output<CompanionTabSchema>;
export const DEFAULT_TAB_STATE: CompanionTabState = { open: DEFAULT_OPEN };

export interface CompanionPanelProps extends PluginWorkspacePanelProps {
  /** 打开插件设置页（client.openSettings）；宿主不支持时为 undefined，齿轮不显示。 */
  openSettings?: () => void;
}

/** 按设置开着的卡片（从上到下）。 */
export function visibleCards(values: Pick<CompanionSettings, "usage" | "tasks">): CompanionCardId[] {
  return COMPANION_CARDS.filter((card) => values[card]);
}

const TITLE_KEYS = { usage: "plugin.usage", tasks: "plugin.tasks" } as const;

/**
 * 手机原生端的伴侣面板：放在对话流右侧的 Explorer 栏，从上到下堆叠额度、任务两张可折叠卡片。
 * 不挂任何媒体组件、不执行任何 DOM 代码。
 */
export function CompanionPanel(props: CompanionPanelProps) {
  const { theme, layout, host, navigation, tab, openSettings } = props;
  const { t } = useTranslation(messages);
  const settings = useSettings(companionSettings);
  const [state, setState] = useTabState(tab, companionTabStateSchema, DEFAULT_TAB_STATE);

  if (settings.status === "loading") return <Loading />;
  const values = settings.status === "ready" ? settings.values : DEFAULT_SETTINGS;
  const cards = visibleCards(values);
  const toggle = (card: CompanionCardId) => setState({ ...state, open: { ...state.open, [card]: !state.open[card] } });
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
          backgroundColor: colors.surface0,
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
          {cards.map((card) =>
            card === "usage" ? (
              <UsageSection key={card} theme={theme} open={state.open.usage} onToggle={() => toggle("usage")} />
            ) : (
              <TasksSection key={card} theme={theme} hostId={host.id} navigation={navigation} open={state.open.tasks} onToggle={() => toggle("tasks")} />
            ),
          )}
        </ScrollView>
      )}
    </View>
  );
}

/** 顶部胶囊：开着的卡片用柔和底色 + 正文色，关着的只留浅色文字，不再描边。 */
function TogglePill({ label, a11y, open, theme, onPress }: { label: string; a11y: string; open: boolean; theme: Theme; onPress(): void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11y}
      accessibilityState={{ selected: open }}
      style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, backgroundColor: open ? theme.colors.surface2 : "transparent" }}
      onPress={onPress}
    >
      <Text style={{ color: open ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: 11, fontWeight: open ? "600" : "400", opacity: open ? 1 : 0.8 }}>
        {label}
      </Text>
    </Pressable>
  );
}
