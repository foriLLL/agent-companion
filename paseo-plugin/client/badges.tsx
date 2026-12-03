import { type PluginWorkspaceRowBadgeItemProps, useAgents, useSettings, useTranslation, useWorkspace } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { companionSettings } from "../shared/contracts.ts";
import { hostWorkspaceRef } from "./ids.ts";
import { messages } from "./i18n.ts";
import { type BadgeKind, badgesFromCounts, isFailedAgent, isPermissionAgent } from "./tasks-model.ts";

const BADGE_LOOK: Record<BadgeKind, { icon: string; tone: "warning" | "info" | "danger" }> = {
  permission: { icon: "ShieldAlert", tone: "warning" },
  needsInput: { icon: "MessageCircleQuestion", tone: "info" },
  failed: { icon: "CircleAlert", tone: "danger" },
};

/**
 * 工作区行徽标：待审批 / 等待输入 / 出错。只负责显示（标题栏按钮由 syncHeaderButtons 管）。
 * 只统计这一行所在 host 的 Agent：useAgents 默认汇集所有已连接 host，不同 host 上可能有同 id 的工作区。
 */
export function WorkspaceBadge({ workspaceId, host }: PluginWorkspaceRowBadgeItemProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(companionSettings);
  const values = settings.status === "ready" ? settings.values : null;
  const hosts = useMemo(() => [host.id], [host.id]);
  const permission = useAgents({ hosts, where: (agent) => agent.workspaceId === workspaceId && isPermissionAgent(agent) }).length;
  const failed = useAgents({ hosts, where: (agent) => agent.workspaceId === workspaceId && isFailedAgent(agent) }).length;
  const workspaceRef = useMemo(() => hostWorkspaceRef(host.id, workspaceId), [host.id, workspaceId]);
  const indicator = useWorkspace(workspaceRef, (workspace) => workspace.indicator);

  if (values && !values.tasks) return null;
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
