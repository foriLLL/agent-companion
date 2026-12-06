import { type PluginWorkspaceRowBadgeItemProps, useAgents, useSettings, useTranslation, useWorkspace } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { companionSettings } from "../shared/contracts.ts";
import { type Board, TASK_COLORS } from "./drawer-tasks.ts";
import { hostWorkspaceRef } from "./ids.ts";
import { messages } from "./i18n.ts";
import type { TaskBoardStore } from "./task-board-store.ts";
import { type BadgeKind, badgesFromCounts, isFailedAgent, isPermissionAgent } from "./tasks-model.ts";
import { type SidebarRowBars, sidebarRowKey } from "./web.ts";

const BADGE_LOOK: Record<BadgeKind, { icon: string; tone: "warning" | "info" | "danger" }> = {
  permission: { icon: "ShieldAlert", tone: "warning" },
  needsInput: { icon: "MessageCircleQuestion", tone: "info" },
  failed: { icon: "CircleAlert", tone: "danger" },
};

/** 看板里属于这个工作区的任务颜色（看板顺序；与抽屉看板同一份 board()：同样的 tasksAutoAdd / 移出 / 加入 / 改色规则）。 */
export function workspaceTaskColors(board: Board | null, workspaceId: string): string[] {
  if (!board) return [];
  const colors: string[] = [];
  for (const task of board.tasks) {
    if (task.workspaceId === workspaceId) colors.push(TASK_COLORS[task.color] ?? TASK_COLORS[0]);
  }
  return colors;
}

const noop = () => undefined;

/**
 * 订阅本 host 共用的看板数据源，取这个工作区的任务颜色（逗号连接的值签名：useSyncExternalStore 按值比较，
 * 看板别处变化不引起本行重绘）；不需要时不订阅。
 */
export function useWorkspaceTaskColors(store: TaskBoardStore | undefined, workspaceId: string, enabled: boolean): string {
  const subscribe = useCallback((listener: () => void) => (store && enabled ? store.subscribe(listener) : noop), [store, enabled]);
  const read = useCallback(() => (store && enabled ? workspaceTaskColors(store.board(), workspaceId).join(",") : ""), [store, enabled, workspaceId]);
  return useSyncExternalStore(subscribe, read, read);
}

export interface WorkspaceBadgeProps extends PluginWorkspaceRowBadgeItemProps {
  /** 本 host 共用的任务看板数据源（与抽屉看板同一份）。 */
  taskStore?: TaskBoardStore;
  /** 桌面 / 网页端：侧栏行左侧任务色竖条的绘制器（client/web.ts）；手机原生端没有，也就不订阅看板。 */
  rowBars?: SidebarRowBars;
}

/**
 * 工作区行徽标：只画待审批 / 等待输入 / 出错（标题栏按钮由 syncHeaderButtons 管），不撑高行、不加第二行。
 * 桌面 / 网页端顺带把这个工作区的看板任务颜色交给 rowBars，在行最左侧画与 Codex / Antigravity 同款的 3px 竖条。
 * 只统计这一行所在 host 的 Agent：useAgents 默认汇集所有已连接 host，不同 host 上可能有同 id 的工作区。
 */
export function WorkspaceBadge({ workspaceId, host, taskStore, rowBars }: WorkspaceBadgeProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(companionSettings);
  const values = settings.status === "ready" ? settings.values : null;
  const enabled = !values || values.tasks;
  const hosts = useMemo(() => [host.id], [host.id]);
  const permission = useAgents({ hosts, where: (agent) => agent.workspaceId === workspaceId && isPermissionAgent(agent) }).length;
  const failed = useAgents({ hosts, where: (agent) => agent.workspaceId === workspaceId && isFailedAgent(agent) }).length;
  const workspaceRef = useMemo(() => hostWorkspaceRef(host.id, workspaceId), [host.id, workspaceId]);
  const indicator = useWorkspace(workspaceRef, (workspace) => workspace.indicator);
  const barsOn = enabled && Boolean(taskStore && rowBars);
  const autoAdd = values ? (values as { tasksAutoAdd?: unknown }).tasksAutoAdd !== false : null;
  // 抽屉还没打开时没人替看板同步设置：竖条按插件设置的「自动显示活跃会话」筛选。
  useEffect(() => {
    if (barsOn && taskStore && autoAdd !== null) taskStore.setAutoAdd(autoAdd);
  }, [barsOn, taskStore, autoAdd]);
  const colors = useWorkspaceTaskColors(taskStore, workspaceId, barsOn);
  const rowKey = sidebarRowKey(host.id, workspaceId);
  // 颜色变了换掉、行卸载 / 关掉任务 / 移出看板时撤掉竖条。
  useEffect(() => {
    if (!rowBars || !colors) return undefined;
    rowBars.set(rowKey, colors.split(","));
    return () => rowBars.set(rowKey, null);
  }, [rowBars, rowKey, colors]);

  if (!enabled) return null;
  const badges = badgesFromCounts({ permission, failed, indicator });
  if (badges.length === 0) return null;
  return (
    <>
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
