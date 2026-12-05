import type { CompanionThemeColors } from "@agent-companion/companion-core/web";
import type { PluginButtonIconProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef } from "react";
import { COMPANION_ICON } from "../shared/brand-icon.ts";
import { drawerBridge } from "./drawer-bridge.ts";

/**
 * 桌面 / 网页端标题栏按钮的图标：外观就是原版 Agent Companion 图标；挂载与更新时顺带把 Paseo 的实时
 * theme.colors（亮 / 暗切换）、当前工作区和「这一页有顶栏按钮」告诉全局抽屉。图标卸载（进入设置页等）后，
 * 抽屉在关闭状态下改显示右边缘呼出条，主题改走采样兜底。
 */
export function CompanionHeaderIcon({ theme, workspaceId, size, color }: PluginButtonIconProps) {
  const token = useRef(null as number | null);
  const colors = theme.colors as CompanionThemeColors;
  const latest = useRef({ workspaceId, colors });
  latest.current = { workspaceId, colors };

  useEffect(() => {
    token.current = drawerBridge.headerMounted(latest.current.workspaceId, latest.current.colors);
    return () => {
      drawerBridge.headerUnmounted(token.current);
      token.current = null;
    };
  }, []);

  useEffect(() => {
    drawerBridge.headerUpdated(token.current, workspaceId, colors);
  }, [workspaceId, colors]);

  return <Icon icon={COMPANION_ICON} size={size} color={color} />;
}
