import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginClientContext, PluginScreenProps, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import { COMPANION_ICON } from "./shared/brand-icon.ts";
import { WorkspaceBadge } from "./client/badges.tsx";
import { CompanionPanel } from "./client/companion-panel.tsx";
import { DrawerBridge } from "./client/drawer-bridge.ts";
import { DrawerPlaceholder } from "./client/drawer-placeholder.tsx";
import { createHeaderIcon } from "./client/header-icon.tsx";
import { COMPANION_PANEL_ID, HeaderButtonRegistry, MEDIA_PANEL_IDS, MEDIA_SCREEN_IDS, syncHeaderButtons } from "./client/header-buttons.ts";
import { messages } from "./client/i18n.ts";
import { JUMP_SCREEN_ID, JumpScreen } from "./client/jump-screen.tsx";
import { SettingsScreen } from "./client/settings-screen.tsx";
import { TasksView } from "./client/tasks-view.tsx";
import { createTaskBoardStore } from "./client/task-board-store.ts";
import { drawerLocale, startCompanionDrawer, startSidebarTaskBars, webFocusSignals } from "./client/web.ts";

const MEDIA = [
  { card: "hongguo", icon: "Popcorn", title: "plugin.hongguo" },
  { card: "emby", icon: "Tv", title: "plugin.emby" },
] as const;

/** 侧栏重绘（折叠、切换筛选）时工作区行会整批卸载再挂载：最后一行卸载后稍等再结束任务订阅。 */
const TASK_STORE_RELEASE_DELAY_MS = 5_000;

/** 面板既能放在对话流右侧的 Explorer 栏，也能拖到主区域当标签页。 */
const SIDE_LOCATIONS = ["explorer", "workspace"] as const;

export default function contribute(client: PluginClientContext): PluginCleanup {
  const cleanups: PluginCleanup[] = [];
  // 桌面 / 网页端：额度、任务看板、红果、Emby 都在页面级的全局右侧伴侣抽屉里（原版外壳与卡片，切工作区不收起、不断播），
  // 左下角不再有任何媒体入口。手机原生端不执行任何 DOM 代码：伴侣面板是 React Native 的额度 + 任务。
  const web = Platform.OS === "web";
  const openSettings = typeof client.openSettings === "function" ? () => client.openSettings("companion") : undefined;
  // 每个 host 的 installation 一座桥：页面上只有一个抽屉（多 host 共用），从本 host 的入口打开就展示本 host 的数据。
  const bridge = new DrawerBridge();
  const toggleDrawer = () => {
    bridge.toggle();
  };
  // 本 host 的任务看板数据源：抽屉里的看板卡片与侧栏工作区行的任务色竖条共用一份（同样的筛选、排序与颜色），
  // 两边都不用时才结束订阅；插件停止时最后结束（下面的清理按登记的逆序执行）。
  const taskStore = createTaskBoardStore(client, {
    localeOf: () => drawerLocale((client as { i18n?: { locale?: string } }).i18n?.locale),
    jumpScreenId: JUMP_SCREEN_ID,
    focusSignals: webFocusSignals(),
    releaseDelayMs: TASK_STORE_RELEASE_DELAY_MS,
    onError: (error) => console.warn("[agent-companion] tasks:", error instanceof Error ? error.message : error),
  });
  cleanups.push(() => taskStore.dispose());
  // 桌面 / 网页端：侧栏工作区行左侧的任务色竖条（与 Codex / Antigravity 侧栏同款）；颜色由各行的徽标组件按看板算好交过来。
  const sidebarBars = web ? startSidebarTaskBars() : null;
  if (sidebarBars) cleanups.push(() => sidebarBars.dispose());

  if (web) {
    const stopDrawer = startCompanionDrawer(client, { bridge, jumpScreenId: JUMP_SCREEN_ID, taskStore, sidebarBars });
    if (stopDrawer) cleanups.push(stopDrawer);
  }

  // 伴侣面板：手机上是额度 + 任务；桌面 / 网页端保留注册（旧标签页不报「面板不存在」），内容换成打开全局抽屉的占位。
  const CompanionComponent = web
    ? (props: PluginWorkspacePanelProps) => <DrawerPlaceholder theme={props.theme} bridge={bridge} />
    : (props: PluginWorkspacePanelProps) => <CompanionPanel {...props} openSettings={openSettings} />;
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
      title: messages.message(web ? "drawer.toggle" : "companion.open"),
      icon: COMPANION_ICON,
      keywords: ["companion", "伴侣", "drawer", "抽屉", "usage", "额度", "tasks", "任务", "sidebar", "侧栏"],
      onSelect: ({ openPanel }) => (web ? toggleDrawer() : openPanel(COMPANION_PANEL_ID, { location: "explorer" })),
    }),
  );
  if (web) {
    cleanups.push(
      client.addCommandCenterItem({
        id: "toggle-companion-drawer",
        context: "global",
        title: messages.message("drawer.toggle"),
        icon: COMPANION_ICON,
        keywords: ["companion", "伴侣", "drawer", "抽屉", "hongguo", "红果", "短剧", "emby", "usage", "额度", "tasks", "任务"],
        onSelect: () => toggleDrawer(),
      }),
    );
    // 旧版本的红果 / Emby 面板与独立页面：同样只留迁移占位。
    for (const { card, icon, title } of MEDIA) {
      const PanelComponent = (props: PluginWorkspacePanelProps) => <DrawerPlaceholder theme={props.theme} bridge={bridge} />;
      const ScreenComponent = (props: PluginScreenProps) => <DrawerPlaceholder theme={props.theme} bridge={bridge} />;
      cleanups.push(
        client.addWorkspacePanel({ id: MEDIA_PANEL_IDS[card], title: messages.message(title), icon, locations: SIDE_LOCATIONS, Component: PanelComponent }),
        client.addScreen({ id: MEDIA_SCREEN_IDS[card], title: messages.message(title), Component: ScreenComponent }),
      );
    }
  }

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
      Component: (props) => <WorkspaceBadge {...props} taskStore={taskStore} rowBars={sidebarBars ?? undefined} />,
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

  // 标题栏「伴侣」按钮（所有平台）：桌面 / 网页端一键展开 / 收起全局抽屉（图标组件顺带同步实时主题与工作区），
  // 手机原生端打开 Explorer 栏的伴侣面板。跟着工作区集合（新建补登记、删除 / 归档撤掉）与设置推送走。
  const headerButtons = new HeaderButtonRegistry(client, web ? { web, onToggle: toggleDrawer, icon: createHeaderIcon(bridge) } : { web });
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
