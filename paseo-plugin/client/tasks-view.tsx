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
import { Icon, ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { companionSettings } from "../shared/contracts.ts";
import { messages } from "./i18n.ts";
import { compareTasks, HANDLED_KEY, isPinned, isTaskAgent, PIN_KEY, type TaskGroupKey, taskGroup } from "./tasks-model.ts";

const GROUP_ICONS: Record<TaskGroupKey, string> = {
  pending: "BellRing",
  running: "LoaderCircle",
  failed: "CircleX",
  done: "CircleCheck",
  other: "Ellipsis",
};

type Theme = PluginSidebarViewProps["theme"];

function groupColor(theme: Theme, key: TaskGroupKey): string {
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
              <TaskRow key={ref.key} agentRef={ref} group={key} {...props} />
            ))}
          </View>
        );
      })}
    </ScrollView>
  );
}

interface TaskRowProps extends PluginSidebarViewProps {
  agentRef: AgentRef;
  group: TaskGroupKey;
}

function TaskRow({ agentRef, group, theme, active, navigation }: TaskRowProps) {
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
  const label = workspaceName ? `${title} · ${workspaceName}` : title;
  const canMarkHandled = group === "failed" || group === "done";
  const buttonStyle = { paddingHorizontal: 4, paddingVertical: 2 };

  return (
    <SidebarRow
      id={agent.id}
      icon={pinned ? "Pin" : GROUP_ICONS[group]}
      label={label}
      active={active.agent?.key === agentRef.key}
      onPress={() => navigation.openAgent(agentRef)}
      trailing={
        <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
          {canMarkHandled ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("tasks.handled")}
              style={buttonStyle}
              onPress={() => setMetadata({ [HANDLED_KEY]: new Date().toISOString() })}
            >
              <Icon name="Check" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={pinned ? t("tasks.unpin") : t("tasks.pin")}
            style={buttonStyle}
            onPress={() => setMetadata({ [PIN_KEY]: pinned ? null : new Date().toISOString() })}
          >
            <Icon name={pinned ? "PinOff" : "Pin"} size={14} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      }
    />
  );
}
