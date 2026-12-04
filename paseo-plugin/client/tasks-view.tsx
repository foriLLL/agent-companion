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
import { messages } from "./i18n.ts";
import { compareTasks, HANDLED_KEY, isPinned, isTaskAgent, PIN_KEY, type TaskGroupKey, taskGroup } from "./tasks-model.ts";

export const GROUP_ICONS: Record<TaskGroupKey, string> = {
  pending: "BellRing",
  running: "LoaderCircle",
  failed: "CircleX",
  done: "CircleCheck",
  other: "Ellipsis",
};

type Theme = PluginSidebarViewProps["theme"];

export function groupColor(theme: Theme, key: TaskGroupKey): string {
  if (key === "pending") return theme.colors.statusWarning;
  if (key === "failed") return theme.colors.statusDanger;
  if (key === "done") return theme.colors.statusSuccess;
  if (key === "running") return theme.colors.accent;
  return theme.colors.foregroundMuted;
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
      header: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6, paddingHorizontal: 12, paddingTop: 4 },
      headerText: { flex: 1, color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" as const },
      count: { color: theme.colors.foregroundMuted, fontSize: 11 },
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
            <View style={styles.header}>
              <Icon name={GROUP_ICONS[key] ?? "Ellipsis"} size={12} color={groupColor(theme, key)} />
              <Text style={styles.headerText}>{t(`tasks.${key}`)}</Text>
              <Text style={styles.count}>{group.items.length}</Text>
            </View>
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
  const title = agent.title?.trim() || t("tasks.untitled");
  const canMarkHandled = group === "failed" || group === "done";
  const muted = theme.colors.foregroundMuted;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        marginHorizontal: 6,
        borderRadius: 6,
        backgroundColor: selected ? theme.colors.surface2 : "transparent",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={workspaceName ? `${title} · ${workspaceName}` : title}
        accessibilityState={{ selected, disabled: !onOpen }}
        disabled={!onOpen}
        style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 8, paddingVertical: 6 }}
        onPress={onOpen}
      >
        <Icon name={pinned ? "Pin" : GROUP_ICONS[group]} size={14} color={pinned ? theme.colors.accent : groupColor(theme, group)} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: selected ? "600" : "400" }}>
            {title}
          </Text>
          {workspaceName ? (
            <Text numberOfLines={1} style={{ color: muted, fontSize: 11 }}>
              {workspaceName}
            </Text>
          ) : null}
        </View>
      </Pressable>
      {canMarkHandled ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("tasks.handled")}
          hitSlop={4}
          style={{ paddingHorizontal: 6, paddingVertical: 6 }}
          onPress={() => setMetadata({ [HANDLED_KEY]: new Date().toISOString() })}
        >
          <Icon name="Check" size={14} color={muted} />
        </Pressable>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={pinned ? t("tasks.unpin") : t("tasks.pin")}
        hitSlop={4}
        style={{ paddingHorizontal: 6, paddingVertical: 6 }}
        onPress={() => setMetadata({ [PIN_KEY]: pinned ? null : new Date().toISOString() })}
      >
        <Icon name={pinned ? "PinOff" : "Pin"} size={14} color={muted} />
      </Pressable>
    </View>
  );
}
