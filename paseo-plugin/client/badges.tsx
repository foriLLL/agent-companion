import { type PluginWorkspaceRowBadgeItemProps, useAgents, useSettings, useTranslation, useWorkspace } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { type ComponentType, useEffect } from "react";
import { companionSettings } from "../shared/contracts.ts";
import type { HeaderButtonRegistry } from "./header-buttons.ts";
import { messages } from "./i18n.ts";
import { type BadgeKind, badgesFromCounts, isFailedAgent, isPermissionAgent } from "./tasks-model.ts";

const BADGE_LOOK: Record<BadgeKind, { icon: string; tone: "warning" | "info" | "danger" }> = {
  permission: { icon: "ShieldAlert", tone: "warning" },
  needsInput: { icon: "MessageCircleQuestion", tone: "info" },
  failed: { icon: "CircleAlert", tone: "danger" },
};

/**
 * 工作区行徽标：待审批 / 等待输入 / 出错。
 * 每个工作区行都会渲染它，顺带为该工作区登记标题栏的媒体按钮（只在网页端传入 registry）。
 */
export function createWorkspaceBadge(registry: HeaderButtonRegistry | null): ComponentType<PluginWorkspaceRowBadgeItemProps> {
  return function WorkspaceBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
    const { t } = useTranslation(messages);
    const settings = useSettings(companionSettings);
    const values = settings.status === "ready" ? settings.values : null;
    const permission = useAgents({ where: (agent) => agent.workspaceId === workspaceId && isPermissionAgent(agent) }).length;
    const failed = useAgents({ where: (agent) => agent.workspaceId === workspaceId && isFailedAgent(agent) }).length;
    const indicator = useWorkspace(workspaceId, (workspace) => workspace.indicator);

    useEffect(() => {
      registry?.ensure(workspaceId);
    }, [workspaceId]);
    useEffect(() => {
      if (values) registry?.setCards({ hongguo: values.hongguo, emby: values.emby });
    }, [values?.hongguo, values?.emby]);

    if (values && !values.tasks) return null;
    const badges = badgesFromCounts({ permission, failed, indicator });
    if (badges.length === 0) return null;
    return (
      <>
        {badges.map((kind) => {
          const count = kind === "permission" ? permission : kind === "failed" ? failed : 0;
          const label = t(`badge.${kind}`);
          return (
            <WorkspaceRowBadge
              key={kind}
              icon={BADGE_LOOK[kind].icon}
              tone={BADGE_LOOK[kind].tone}
              label={count > 1 ? `${label} ${count}` : label}
            />
          );
        })}
      </>
    );
  };
}
