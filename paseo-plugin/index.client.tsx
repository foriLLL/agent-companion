import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginClientContext, PluginScreenProps, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import { COMPANION_ICON } from "./shared/brand-icon.ts";
import type { MediaCardId } from "./shared/contracts.ts";
import { WorkspaceBadge } from "./client/badges.tsx";
import { CompanionPanel } from "./client/companion-panel.tsx";
import {
  COMPANION_PANEL_ID,
  HeaderButtonRegistry,
  MEDIA_PANEL_IDS,
  MEDIA_SCREEN_IDS,
  openMediaPanel,
  syncHeaderButtons,
} from "./client/header-buttons.ts";
import { messages } from "./client/i18n.ts";
import { JUMP_SCREEN_ID, JumpScreen } from "./client/jump-screen.tsx";
import { MediaSidebarItem } from "./client/media-entry.tsx";
import { MediaPanel } from "./client/media-panel.tsx";
import { SettingsScreen } from "./client/settings-screen.tsx";
import { TasksView } from "./client/tasks-view.tsx";

const MEDIA: readonly { card: MediaCardId; icon: string }[] = [
  { card: "hongguo", icon: "Popcorn" },
  { card: "emby", icon: "Tv" },
];

/** 面板既能放在对话流右侧的 Explorer 栏，也能拖到主区域当标签页。 */
const SIDE_LOCATIONS = ["explorer", "workspace"] as const;

export default function contribute(client: PluginClientContext): PluginCleanup {
  const cleanups: PluginCleanup[] = [];
  // 红果 / Emby 的界面依赖浏览器（Shadow DOM、MSE、hls.js）：iOS / Android 不注册任何媒体入口，
  // 伴侣侧栏在手机上也只有额度与任务。
  const web = Platform.OS === "web";
  const headerButtons = new HeaderButtonRegistry(client, { web });
  const openSettings = typeof client.openSettings === "function" ? () => client.openSettings("companion") : undefined;

  // 伴侣侧栏（所有平台）：对话流右侧上下堆叠额度、任务（桌面 / 网页端再加红果、Emby）。
  const CompanionComponent = (props: PluginWorkspacePanelProps) => (
    <CompanionPanel
      {...props}
      openSettings={openSettings}
      popOutMedia={web ? (card) => openMediaPanel(client, props.workspaceId, card, "workspace") : undefined}
    />
  );
  cleanups.push(
    client.addWorkspacePanel({
      id: COMPANION_PANEL_ID,
      title: messages.message("plugin.companion"),
      icon: COMPANION_ICON,
      locations: SIDE_LOCATIONS,
      Component: CompanionComponent,
    }),
    client.addCommandCenterItem({
      id: "open-companion",
      context: "workspace",
      title: messages.message("companion.open"),
      icon: COMPANION_ICON,
      keywords: ["companion", "伴侣", "usage", "额度", "tasks", "任务", "sidebar", "侧栏"],
      onSelect: ({ openPanel }) => openPanel(COMPANION_PANEL_ID, { location: "explorer" }),
    }),
  );

  // 任务：所有平台。
  cleanups.push(
    client.addSidebarView({
      id: "tasks",
      title: messages.message("plugin.tasks"),
      description: messages.message("tasks.description"),
      Component: TasksView,
    }),
    client.addWorkspaceRowBadgeItem({
      id: "status",
      title: messages.message("badge.title"),
      icon: "BellRing",
      Component: WorkspaceBadge,
    }),
    client.addScreen({ id: JUMP_SCREEN_ID, title: messages.message("tasks.nextPending"), Component: JumpScreen }),
    client.addCommandCenterItem({
      id: "next-pending",
      context: "global",
      title: messages.message("tasks.nextPending"),
      icon: "CircleArrowRight",
      keywords: ["pending", "attention", "approval", "待处理", "审批", "agent"],
      // 全局命令没有导航能力，交给页面跳转；nonce 让重复执行也会再跳一次。
      onSelect: ({ openScreen }) => openScreen({ screenId: JUMP_SCREEN_ID, params: { nonce: String(Date.now()) } }),
    }),
    client.addSettingsScreen({
      id: "companion",
      title: messages.message("plugin.settings"),
      icon: "Settings",
      Component: SettingsScreen,
    }),
  );

  if (web) {
    for (const { card, icon } of MEDIA) {
      const title = messages.message(card === "hongguo" ? "plugin.hongguo" : "plugin.emby");
      const PanelComponent = (props: PluginWorkspacePanelProps) => <MediaPanel {...props} cardId={card} />;
      const ScreenComponent = (props: PluginScreenProps) => <MediaPanel {...props} cardId={card} />;
      cleanups.push(
        client.addWorkspacePanel({ id: MEDIA_PANEL_IDS[card], title, icon, locations: SIDE_LOCATIONS, Component: PanelComponent }),
        client.addScreen({ id: MEDIA_SCREEN_IDS[card], title, Component: ScreenComponent }),
        client.addCommandCenterItem({
          id: `open-${card}`,
          context: "workspace",
          title: messages.message(card === "hongguo" ? "media.openHongguo" : "media.openEmby"),
          icon,
          keywords: card === "hongguo" ? ["hongguo", "红果", "短剧", "drama"] : ["emby", "video", "影视"],
          // 默认打开在对话流旁边（Explorer 栏），不盖住对话；之后可以拖到主区域，或用全屏页面。
          onSelect: ({ openPanel }) => openPanel(MEDIA_PANEL_IDS[card], { location: "explorer" }),
        }),
        client.addCommandCenterItem({
          id: `open-${card}-screen`,
          context: "global",
          title: messages.message(card === "hongguo" ? "media.openHongguoScreen" : "media.openEmbyScreen"),
          icon,
          keywords: card === "hongguo" ? ["hongguo", "红果", "短剧"] : ["emby"],
          onSelect: ({ openScreen }) => openScreen({ screenId: MEDIA_SCREEN_IDS[card] }),
        }),
      );
    }
    cleanups.push(
      client.addSidebarFooterItem({ id: "media", title: messages.message("media.header"), Component: MediaSidebarItem }),
    );
  }

  // 标题栏「伴侣」按钮（所有平台）：跟着工作区集合（新建补登记、删除 / 归档撤掉）与设置推送走，不依赖徽标是否显示。
  const stopSync = syncHeaderButtons(client, headerButtons, (error) =>
    console.warn("[agent-companion] 工作区列表读取失败：", error instanceof Error ? error.message : error),
  );
  cleanups.push(() => {
    stopSync();
    headerButtons.dispose();
  });

  return async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  };
}
