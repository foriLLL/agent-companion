import {
  type AgentRef,
  type PluginSidebarViewProps,
  useAgent,
  useAgents,
  usePaseo,
  useSettings,
  useTranslation,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { companionSettings } from "../shared/contracts.ts";
import { CountBadge } from "./companion-section.tsx";
import { TASK_COLORS, taskColorIndex, taskDisplayName } from "./drawer-tasks.ts";
import { messages } from "./i18n.ts";
import { compareTasks, HANDLED_KEY, isPinned, isTaskAgent, PIN_KEY, type TaskGroupKey, taskGroup } from "./tasks-model.ts";

type Theme = PluginSidebarViewProps["theme"];

export function groupColor(theme: Theme, key: TaskGroupKey): string {
  if (key === "pending") return theme.colors.statusWarning;
  if (key === "failed") return theme.colors.statusDanger;
  if (key === "done") return theme.colors.statusSuccess;
  if (key === "running") return theme.colors.accent;
  return theme.colors.foregroundMuted;
}

/** 状态点的透明度：已完成、其他用柔和的淡色，不和待处理 / 失败抢注意力。 */
const DOT_OPACITY: Record<TaskGroupKey, number> = { pending: 1, running: 1, failed: 1, done: 0.55, other: 0.45 };

/** 7px 状态色点（替代整列的线框圆圈图标）。 */
export function StatusDot({ theme, group }: { theme: Theme; group: TaskGroupKey }) {
  return (
    <View
      testID={`task-dot-${group}`}
      style={{ width: 7, height: 7, borderRadius: 4, flexShrink: 0, backgroundColor: groupColor(theme, group), opacity: DOT_OPACITY[group] }}
    />
  );
}

/** 任务色竖条的宽度：与 Codex / Antigravity 侧栏的任务色标记一致（3px、圆角）。 */
export const TASK_STRIPE_WIDTH = 3;

/** 任务行最左侧的彩色竖条：与抽屉看板同一种颜色（metadata 里的 TASK_COLOR_KEY，没设过按 id 哈希）。 */
export function TaskStripe({ color }: { color: string }) {
  return (
    <View
      testID="task-color-stripe"
      style={{ width: TASK_STRIPE_WIDTH, alignSelf: "stretch", borderRadius: TASK_STRIPE_WIDTH / 2, backgroundColor: color, flexShrink: 0 }}
    />
  );
}

/** 分组标题：轻量文字 + 右侧柔和计数，不带图标。 */
export function GroupHeader({ theme, title, count }: { theme: Theme; title: string; count: number }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingBottom: 3 }}>
      <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
        {title}
      </Text>
      <CountBadge count={count} theme={theme} tone="muted" />
    </View>
  );
}

/** 侧栏「任务」视图：按待处理 / 进行中 / 失败 / 已完成 / 其他分组列出所有 Agent。 */
export function TasksView(props: PluginSidebarViewProps) {
  const { theme, layout } = props;
  const { t } = useTranslation(messages);
  const settings = useSettings(companionSettings);
  const groups = useAgents({ where: isTaskAgent, orderBy: compareTasks, groupBy: taskGroup });
  const enabled = settings.status !== "ready" || settings.values.tasks;
  const styles = useMemo(
    () => ({
      root: { flex: 1, backgroundColor: theme.colors.surface0 },
      content: { paddingVertical: layout.compact ? 4 : 8, gap: layout.compact ? 8 : 12 },
      empty: { color: theme.colors.foregroundMuted, fontSize: 13, padding: 16, textAlign: "center" as const },
    }),
    [theme, layout.compact],
  );

  if (!enabled) {
    return (
      <View style={styles.root}>
        <Text style={styles.empty}>{t("media.disabled")}</Text>
      </View>
    );
  }
  if (groups.length === 0) {
    return (
      <View style={styles.root}>
        <Text style={styles.empty}>{t("tasks.empty")}</Text>
      </View>
    );
  }
  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      {groups.map((group) => {
        const key = group.key as TaskGroupKey;
        return (
          <View key={group.key}>
            <GroupHeader theme={theme} title={t(`tasks.${key}`)} count={group.items.length} />
            {group.items.map((ref) => (
              <TaskRowView
                key={ref.key}
                agentRef={ref}
                group={key}
                theme={theme}
                selected={props.active.agent?.key === ref.key}
                onOpen={() => props.navigation.openAgent(ref)}
              />
            ))}
          </View>
        );
      })}
    </ScrollView>
  );
}

export interface TaskRowViewProps {
  agentRef: AgentRef;
  group: TaskGroupKey;
  theme: Theme;
  /** 当前打开的就是这个 Agent。 */
  selected: boolean;
  /** 整行点击；没有导航能力时为 undefined，行只显示不可点。 */
  onOpen?: () => void;
}

/**
 * 一行任务（侧栏「任务」视图与伴侣侧栏的任务卡片共用）。不用宿主的 SidebarRow：它要求渲染在侧栏条目的上下文里
 * （useSidebarItemFrame），自定义侧栏视图和工作区面板里没有这个上下文，会直接抛错。
 * 行本身与置顶 / 已处理按钮是相互独立的点击区域。
 */
export function TaskRowView({ agentRef, group, theme, selected, onOpen }: TaskRowViewProps) {
  const { t } = useTranslation(messages);
  const paseo = usePaseo();
  const toast = useToast();
  const agent = useAgent(agentRef);
  const workspaceName = useWorkspace(agent?.workspace ?? agentRef.id, (workspace) => workspace.title ?? workspace.name);

  const setMetadata = useCallback(
    (patch: Record<string, string | null>) => {
      paseo.agents
        .ref(agentRef)
        .setMetadata(patch)
        .catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)));
    },
    [paseo, agentRef, toast],
  );

  if (!agent) return null;
  const pinned = isPinned(agent);
  const title = taskDisplayName(agent) || t("tasks.untitled");
  const canMarkHandled = group === "failed" || group === "done";
  const pending = group === "pending";
  const colors = theme.colors;
  const muted = colors.foregroundMuted;

  return (
    <View style={{ flexDirection: "row", alignItems: "center", marginHorizontal: 6, borderRadius: 7, overflow: "hidden" }}>
      {/* 底色层：选中用 surface2；待处理叠一层很淡的暖色。用透明度叠色，不依赖主题颜色的具体写法。 */}
      {selected ? <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.surface2 }} /> : null}
      {pending ? (
        <View
          testID="task-pending-tint"
          style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.statusWarning, opacity: 0.1 }}
        />
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={workspaceName ? `${title} · ${workspaceName}` : title}
        accessibilityState={{ selected, disabled: !onOpen }}
        disabled={!onOpen}
        style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 6, paddingRight: 4, paddingVertical: 5 }}
        onPress={onOpen}
      >
        <TaskStripe color={TASK_COLORS[taskColorIndex(agent)] ?? TASK_COLORS[0]} />
        <StatusDot theme={theme} group={group} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: 12.5, fontWeight: selected ? "600" : "500" }}>
              {title}
            </Text>
            {pending ? (
              <Text numberOfLines={1} style={{ flexShrink: 0, color: colors.statusWarning, fontSize: 10, fontWeight: "600" }}>
                {t("badge.permission")}
              </Text>
            ) : null}
          </View>
          {workspaceName ? (
            <Text numberOfLines={1} style={{ color: muted, fontSize: 10.5, opacity: 0.8 }}>
              {workspaceName}
            </Text>
          ) : null}
        </View>
      </Pressable>
      {canMarkHandled ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("tasks.handled")}
          hitSlop={6}
          style={{ paddingHorizontal: 4, paddingVertical: 6, opacity: 0.5 }}
          onPress={() => setMetadata({ [HANDLED_KEY]: new Date().toISOString() })}
        >
          <Icon name="Check" size={12} color={muted} />
        </Pressable>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={pinned ? t("tasks.unpin") : t("tasks.pin")}
        accessibilityState={{ selected: pinned }}
        hitSlop={6}
        style={{ paddingLeft: 4, paddingRight: 8, paddingVertical: 6, opacity: pinned ? 1 : 0.35 }}
        onPress={() => setMetadata({ [PIN_KEY]: pinned ? null : new Date().toISOString() })}
      >
        <Icon name="Pin" size={12} color={pinned ? colors.accent : muted} />
      </Pressable>
    </View>
  );
}
