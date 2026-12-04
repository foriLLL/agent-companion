import { type AgentRef, type PluginHostNavigationActions, useAgents, useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { CompanionSection, CountBadge, SectionIconButton, type Theme } from "./companion-section.tsx";
import { messages } from "./i18n.ts";
import { compareTasks, isPendingAgent, isTaskAgent, nextInRotation, type TaskGroupKey, taskGroup } from "./tasks-model.ts";
import { GROUP_ICONS, groupColor, TaskRowView } from "./tasks-view.tsx";

/** 已完成 / 其他分组默认只显示这么多行，避免把下面的红果、Emby 挤到很远。 */
export const TASKS_COLLAPSED_LIMIT = 3;
const COLLAPSIBLE: ReadonlySet<TaskGroupKey> = new Set(["done", "other"]);

// 伴侣侧栏「下一个待处理」上次跳到的 Agent（ref.key），在多个待处理之间轮转。只活在本次客户端会话里。
let lastJumpedKey: string | null = null;

export interface TasksSectionProps {
  theme: Theme;
  hostId: string;
  navigation?: PluginHostNavigationActions;
  open: boolean;
  onToggle(): void;
}

/**
 * 点任务行：只切左边的对话，不带 focusHost——它会清掉用户在侧栏里设的项目 / 标签筛选。
 * 「下一个待处理」是命令式跳转，与「跳到下一个待处理」命令一致带 focusHost，确保目标在侧栏里可见。
 */
function openAgent(navigation: PluginHostNavigationActions, ref: AgentRef, focusHost = false): void {
  navigation.openAgent(focusHost ? { agentId: ref.id, serverId: ref.hostId, focusHost: true } : { agentId: ref.id, serverId: ref.hostId });
}

/** 伴侣侧栏的「任务」卡片：本 host 的 Agent 按待处理 → 进行中 → 失败 → 已完成 → 其他分组，紧凑排列。 */
export function TasksSection({ theme, hostId, navigation, open, onToggle }: TasksSectionProps) {
  const { t } = useTranslation(messages);
  const hosts = useMemo(() => [hostId], [hostId]);
  const pending = useAgents({ hosts, where: isPendingAgent, orderBy: compareTasks });
  const title = t("plugin.tasks");

  const jumpNext = () => {
    if (!navigation) return;
    const target = nextInRotation(pending, lastJumpedKey, (ref) => ref.key);
    if (!target) return;
    lastJumpedKey = target.key;
    openAgent(navigation, target, true);
  };

  return (
    <CompanionSection
      id="tasks"
      title={title}
      icon="ListTodo"
      theme={theme}
      open={open}
      toggleLabel={t(open ? "companion.collapse" : "companion.expand", { card: title })}
      onToggle={onToggle}
      badge={<CountBadge count={pending.length} theme={theme} />}
      accessory={
        navigation && pending.length > 0 ? (
          <SectionIconButton icon="CircleArrowRight" label={t("tasks.nextShort")} theme={theme} onPress={jumpNext} />
        ) : null
      }
    >
      {open ? <TaskGroups theme={theme} hosts={hosts} navigation={navigation} /> : null}
    </CompanionSection>
  );
}

function TaskGroups({ theme, hosts, navigation }: { theme: Theme; hosts: readonly string[]; navigation?: PluginHostNavigationActions }) {
  const { t } = useTranslation(messages);
  const groups = useAgents({ hosts, where: isTaskAgent, orderBy: compareTasks, groupBy: taskGroup });
  const [expanded, setExpanded] = useState(() => new Set([] as string[]));
  const muted = theme.colors.foregroundMuted;

  if (groups.length === 0) {
    return <Text style={{ color: muted, fontSize: 12, padding: 12, textAlign: "center" }}>{t("tasks.empty")}</Text>;
  }
  return (
    <View style={{ paddingVertical: 4, gap: 6 }}>
      {groups.map((group) => {
        const key = group.key as TaskGroupKey;
        const collapsible = COLLAPSIBLE.has(key) && group.items.length > TASKS_COLLAPSED_LIMIT;
        const showAll = !collapsible || expanded.has(key);
        const items = showAll ? group.items : group.items.slice(0, TASKS_COLLAPSED_LIMIT);
        const toggle = () =>
          setExpanded((current) => {
            const next = new Set(current);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
          });
        return (
          <View key={group.key} testID={`tasks-group-${key}`}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingTop: 2 }}>
              <Icon name={GROUP_ICONS[key] ?? "Ellipsis"} size={12} color={groupColor(theme, key)} />
              <Text style={{ flex: 1, color: muted, fontSize: 11, fontWeight: "600" }}>{t(`tasks.${key}`)}</Text>
              <Text style={{ color: muted, fontSize: 11 }}>{group.items.length}</Text>
            </View>
            {items.map((ref) => (
              <TaskRowView
                key={ref.key}
                agentRef={ref}
                group={key}
                theme={theme}
                selected={false}
                onOpen={navigation ? () => openAgent(navigation, ref) : undefined}
              />
            ))}
            {collapsible ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={showAll ? t("tasks.less") : t("tasks.more", { count: group.items.length - TASKS_COLLAPSED_LIMIT })}
                style={{ paddingHorizontal: 14, paddingVertical: 4 }}
                onPress={toggle}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 11 }}>
                  {showAll ? t("tasks.less") : t("tasks.more", { count: group.items.length - TASKS_COLLAPSED_LIMIT })}
                </Text>
              </Pressable>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}
