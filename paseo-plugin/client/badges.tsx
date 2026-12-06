import { type PluginWorkspaceRowBadgeItemProps, useAgents, useSettings, useTranslation, useWorkspace } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { type ComponentType, useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { View } from "react-native";
import { companionSettings } from "../shared/contracts.ts";
import { type Board, TASK_COLORS } from "./drawer-tasks.ts";
import { hostWorkspaceRef } from "./ids.ts";
import { messages } from "./i18n.ts";
import type { TaskBoardStore } from "./task-board-store.ts";
import { type BadgeKind, badgesFromCounts, isFailedAgent, isPermissionAgent } from "./tasks-model.ts";

const BADGE_LOOK: Record<BadgeKind, { icon: string; tone: "warning" | "info" | "danger" }> = {
  permission: { icon: "ShieldAlert", tone: "warning" },
  needsInput: { icon: "MessageCircleQuestion", tone: "info" },
  failed: { icon: "CircleAlert", tone: "danger" },
};

/** 一个工作区最多画这么多段色条，其余用「+N」表示。 */
export const MAX_COLOR_BARS = 5;
/** 色条尺寸：只有一个任务时一段宽条，多个任务时并排的短条（4px 高、两端圆角，与 Codex / Antigravity 的任务色一致）。 */
export const COLOR_BAR = { singleWidth: 14, width: 8, height: 4, gap: 2 } as const;

export interface WorkspaceTaskColors {
  /** 看板顺序（置顶在前、最近活动在前）的任务颜色。 */
  readonly colors: readonly string[];
  readonly names: readonly string[];
}

const EMPTY: WorkspaceTaskColors = { colors: [], names: [] };

/** 看板里属于这个工作区的任务颜色与名字（与抽屉看板同一份 board()：同样的 tasksAutoAdd / 移出 / 加入 / 改色规则）。 */
export function workspaceTaskColors(board: Board | null, workspaceId: string): WorkspaceTaskColors {
  if (!board) return EMPTY;
  const colors: string[] = [];
  const names: string[] = [];
  for (const task of board.tasks) {
    if (task.workspaceId !== workspaceId) continue;
    colors.push(TASK_COLORS[task.color] ?? TASK_COLORS[0]);
    names.push(task.customName ?? task.name);
  }
  return colors.length ? { colors, names } : EMPTY;
}

/** 选择结果的值签名：useSyncExternalStore 按值比较（字符串），看板别处变化不引起本行重绘。 */
function colorsKey(value: WorkspaceTaskColors): string {
  return value.colors.length ? `${value.colors.join(",")}\u0000${value.names.join("\u0001")}` : "";
}

function parseKey(key: string): WorkspaceTaskColors {
  if (!key) return EMPTY;
  const [colors, names] = key.split("\u0000");
  return { colors: colors.split(","), names: names.split("\u0001") };
}

const noop = () => undefined;

/** 订阅本 host 共用的看板数据源，取这个工作区的任务颜色；关掉「任务」时不订阅。 */
export function useWorkspaceTaskColors(store: TaskBoardStore | undefined, workspaceId: string, enabled: boolean): WorkspaceTaskColors {
  const subscribe = useCallback((listener: () => void) => (store && enabled ? store.subscribe(listener) : noop), [store, enabled]);
  const read = useCallback(() => (store && enabled ? colorsKey(workspaceTaskColors(store.board(), workspaceId)) : ""), [store, enabled, workspaceId]);
  const key = useSyncExternalStore(subscribe, read, read);
  return useMemo(() => parseKey(key), [key]);
}

/**
 * 色条图标：WorkspaceRowBadge 的 icon 传组件时宿主原样渲染（只传 size / color，颜色我们自己定）；
 * 传 { svg } 会被压进 12×12 的正方形，宽条会被缩小，所以用 View 画精确的彩色圆角条。
 */
export function colorBarsIcon(colors: readonly string[]): ComponentType<{ size: number; color: string }> {
  const shown = colors.slice(0, MAX_COLOR_BARS);
  const width = shown.length === 1 ? COLOR_BAR.singleWidth : COLOR_BAR.width;
  function TaskColorBarsIcon({ size }: { size: number; color: string }) {
    return (
      <View testID="workspace-task-colors" style={{ flexDirection: "row", alignItems: "center", gap: COLOR_BAR.gap, height: size }}>
        {shown.map((color, index) => (
          <View
            // 同色的任务可能重复，按位置区分。
            key={index}
            testID="workspace-task-color"
            style={{ width, height: COLOR_BAR.height, borderRadius: COLOR_BAR.height / 2, backgroundColor: color }}
          />
        ))}
      </View>
    );
  }
  return TaskColorBarsIcon;
}

/** 工作区行上的任务色条（看板上有这个工作区的任务时）。 */
export function TaskColorBars({ colors, names }: WorkspaceTaskColors) {
  const { t } = useTranslation(messages);
  const key = colors.join(",");
  // 按颜色序列（值）重建图标组件：同样的颜色沿用同一个组件，宿主不重新解析图标。
  const icon = useMemo(() => colorBarsIcon(key ? key.split(",") : []), [key]);
  if (colors.length === 0) return null;
  const extra = colors.length - MAX_COLOR_BARS;
  const accessibilityLabel =
    colors.length === 1 ? t("badge.boardOne", { name: names[0] ?? "" }) : t("badge.boardMany", { count: colors.length, names: names.join("、") });
  return <WorkspaceRowBadge icon={icon} label={extra > 0 ? `+${extra}` : undefined} accessibilityLabel={accessibilityLabel} />;
}

export interface WorkspaceBadgeProps extends PluginWorkspaceRowBadgeItemProps {
  /** 本 host 共用的任务看板数据源（与抽屉看板同一份）；没有时不画色条。 */
  taskStore?: TaskBoardStore;
}

/**
 * 工作区行徽标：看板任务色条 + 待审批 / 等待输入 / 出错。只负责显示（标题栏按钮由 syncHeaderButtons 管）。
 * 只统计这一行所在 host 的 Agent：useAgents 默认汇集所有已连接 host，不同 host 上可能有同 id 的工作区。
 */
export function WorkspaceBadge({ workspaceId, host, taskStore }: WorkspaceBadgeProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(companionSettings);
  const values = settings.status === "ready" ? settings.values : null;
  const enabled = !values || values.tasks;
  const hosts = useMemo(() => [host.id], [host.id]);
  const permission = useAgents({ hosts, where: (agent) => agent.workspaceId === workspaceId && isPermissionAgent(agent) }).length;
  const failed = useAgents({ hosts, where: (agent) => agent.workspaceId === workspaceId && isFailedAgent(agent) }).length;
  const workspaceRef = useMemo(() => hostWorkspaceRef(host.id, workspaceId), [host.id, workspaceId]);
  const indicator = useWorkspace(workspaceRef, (workspace) => workspace.indicator);
  const autoAdd = values ? (values as { tasksAutoAdd?: unknown }).tasksAutoAdd !== false : null;
  // 手机上没有抽屉替它同步设置：色条按插件设置的「自动显示活跃会话」筛选。
  useEffect(() => {
    if (taskStore && autoAdd !== null) taskStore.setAutoAdd(autoAdd);
  }, [taskStore, autoAdd]);
  const board = useWorkspaceTaskColors(taskStore, workspaceId, enabled);

  if (!enabled) return null;
  const badges = badgesFromCounts({ permission, failed, indicator });
  if (badges.length === 0 && board.colors.length === 0) return null;
  return (
    <>
      <TaskColorBars colors={board.colors} names={board.names} />
      {badges.map((kind) => {
        const count = kind === "permission" ? permission : kind === "failed" ? failed : 0;
        const label = t(`badge.${kind}`);
        return (
          <WorkspaceRowBadge key={kind} icon={BADGE_LOOK[kind].icon} tone={BADGE_LOOK[kind].tone} label={count > 1 ? `${label} ${count}` : label} />
        );
      })}
    </>
  );
}
