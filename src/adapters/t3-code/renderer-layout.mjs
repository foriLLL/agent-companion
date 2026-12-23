import { createFloatingDrawerAdapter } from "../../renderer/shell/floating-drawer.mjs";
import { createLayoutStats } from "../../renderer/shell/layout-stats.mjs";
import { mirrorNativeToggle } from "../../renderer/shell/native-panel-slot.mjs";

/**
 * T3 Code 渲染侧布局适配器：Companion 是当前聊天面板右侧「会话详情」槽位里的另一个面板。
 *
 * - 原生面板：T3 的会话详情（`aside[data-thread-details-panel="inline"]`，绝对定位在主聊天列的
 *   `[data-chat-canvas]` 里，`right/top: 12px`、宽 `--thread-details-panel-width`；放不下时改为挂在开关下方的
 *   `[data-thread-details-panel="popover"]`），开关是顶栏 `[data-thread-panel-toggle]` 里的原生 Toggle（`aria-pressed`）。
 *   本适配器只把这些宿主事实交给通用槽位契约（native-panel-slot.mjs）：互斥、同位跟随、让位与退化都由 Shell 完成。
 * - 槽位：主聊天列（不在右侧工作区面板 `[data-workspace-area="panel"]` 里、没有被最大化挤走）的 `[data-chat-canvas]`。
 *   右侧工作区面板（另一个会话的分栏、预览等）打开时主聊天列变窄，Companion 跟着它，不会跑到分栏上面去。
 * - 让位：同原生，经 T3 自己的 `--chat-lane-inset-end` 收窄正文与输入框（宽度判定照抄 T3 的会话详情布局：
 *   放得下内联卡片时按同一公式让位，放不下时与原生 popover 一样叠放）。
 * - 入口：插在原生会话详情开关左侧，class 与激活态属性（aria-pressed / data-pressed）照抄原生开关，
 *   颜色、尺寸、悬停、激活底色都由 T3 自己的样式决定；没有原生开关时退到顶栏动作区 / 标题栏右侧图标按钮旁，
 *   都找不到时用浮动抽屉自带的悬浮入口。
 * - 同步 T3 的 Tailwind / shadcn CSS 变量与 `html.dark` 主题；严格过滤正文流式输出 mutation 并节流，避免每帧强制重排。
 */
export function createT3CodeAdapter({
  host,
  placement = "standalone-button",
  onVisibilityChange,
  onError,
  hasCards = true,
  hasSettings = false
} = {}) {
  if (!host?.shadowRoot) throw new TypeError("T3 Code adapter requires a host with an open ShadowRoot");
  const document = host.ownerDocument;
  const window = document.defaultView;
  const ENTRY_MARK = "data-agent-companion-entry";
  const THREAD_PANEL_TOGGLE_SELECTOR = "[data-thread-panel-toggle]";
  const SIDE_PANEL_SELECTOR = '[data-workspace-area="panel"]';
  const CHAT_COLUMN_SELECTOR = "[data-chat-column]";
  const CHAT_CANVAS_SELECTOR = "[data-chat-canvas]";
  const DETAILS_PANEL_SELECTOR = "[data-thread-details-panel]";
  const FIND_BAR_SELECTOR = "[data-thread-find-bar]";
  const EXPLICIT_TOPBAR_SELECTOR = '[data-testid="topbar-actions"], [data-slot="header-actions"], header [data-slot="actions"]';
  const HEADER_SCOPE_SELECTOR = 'header[data-chat-header], header, [data-slot="header"], [role="banner"]';
  // 聊天图片 / 视频预览使用 Base UI 的独立遮罩与视口，不能把普通非模态 role=dialog 一并算进去。
  const MODAL_SELECTOR = '[aria-modal="true"], [role="alertdialog"], dialog:modal, [data-radix-dialog-overlay], [data-base-ui-backdrop], [data-slot="dialog-overlay"], [data-slot="dialog-backdrop"], [data-slot="dialog-viewport"]';
  const STREAMING_IGNORE_SELECTOR = '[data-workspace-area="conversation"], .messages-timeline-scroll, [data-timeline-row-kind], [data-slot="sidebar"]';
  // 槽位结构节点：出现 / 消失都可能让 Companion 换位置（换会话时 T3 重建聊天列、查找栏顶开会话详情的位置）。
  const SLOT_NODES_SELECTOR = `${CHAT_COLUMN_SELECTOR}, ${CHAT_CANVAS_SELECTOR}, ${FIND_BAR_SELECTOR}, ${THREAD_PANEL_TOGGLE_SELECTOR}`;
  // 照抄 T3 会话详情的布局常量（ReadOnlyThreadTimeline 的 Uf / Vf）：卡片距容器边 12px，与正文间隔 32px，
  // 正文左右留白 3rem，正文最窄 640px；默认卡片宽 17.5rem、正文最宽 46rem（以页面上的 CSS 变量为准）。
  const DETAILS_CARD_INSET = 12;
  const DETAILS_CARD_GAP = 32;
  const LANE_PADDING = 48;
  const MIN_CHAT_WIDTH = 640;
  const DEFAULT_DETAILS_WIDTH = 280;
  const DEFAULT_CHAT_MAX_WIDTH = 736;
  // 原生会话详情的层级（`absolute z-20`，祖先没有层叠上下文）与表面样式（毛玻璃卡片）。
  const DETAILS_LAYER = 20;
  const DETAILS_SURFACE_CLASS = "dropdown-glass isolate rounded-2xl";
  // 顶栏 / 侧栏结构变动的合并窗口：流式输出期间最多每 500ms 同步一次（正文区变动本身已被忽略）。
  const DOM_SYNC_THROTTLE_MS = 500;
  const ICON = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1.4"/><rect x="2.25" y="9" width="4.75" height="4.75" rx="1.4"/><rect x="9" y="9" width="4.75" height="4.75" rx="1.4"/>'
    + '<path d="M11.4 1.9c.2 1.55.8 2.15 2.35 2.35-1.55.2-2.15.8-2.35 2.35-.2-1.55-.8-2.15-2.35-2.35 1.55-.2 2.15-.8 2.35-2.35Z"/></svg>';
  const isMac = /mac|darwin/i.test(String(window?.navigator?.userAgentData?.platform ?? window?.navigator?.platform ?? ""));
  const toggleHint = isMac ? "⌥⌘J" : "Ctrl+Alt+J";

  let disposed = false;
  let cardsAvailable = Boolean(hasCards);
  let topbarButton = null;
  // 入口照抄的原生按钮（class 与状态词汇来源）；第一级时还记下原生会话详情开关的外层包装。
  let entryReference = null;
  let entryWrapper = null;
  let entryTier = null;
  let cachedTopbarTop = 48;
  const activeModals = new Set();
  let modalYielded = false;
  let syncFrame = 0;
  let throttleTimer = 0;
  let drawer = null;

  const isOwnNode = (node) => {
    if (!node) return false;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el) return false;
    const elements = drawer?.elements;
    return (elements && (el === elements.rail || el === elements.backdrop || el === elements.floating
      || el === elements.resizer
      || elements.rail.contains(el) || elements.floating.contains(el)))
      || el.hasAttribute?.(ENTRY_MARK) || Boolean(el.closest?.(`[${ENTRY_MARK}]`))
      || (typeof el.id === "string" && el.id.startsWith("agent-companion"));
  };

  const validColor = (value) => {
    const trimmed = String(value ?? "").trim();
    if (!trimmed) return "";
    if (window?.CSS?.supports) {
      if (window.CSS.supports("color", trimmed)) return trimmed;
      if (window.CSS.supports("color", `hsl(${trimmed})`)) return `hsl(${trimmed})`;
      return "";
    }
    return trimmed;
  };

  const readTheme = ({ dark, token }) => {
    const pick = (...names) => names.map((name) => validColor(token(name))).find(Boolean) || "";
    const bg = pick("--card", "--popover", "--sidebar", "--background") || (dark ? "#18181b" : "#ffffff");
    const surface = pick("--background", "--sidebar") || bg;
    const fg = pick("--card-foreground", "--foreground", "--sidebar-foreground") || (dark ? "#f4f4f5" : "#18181b");
    const muted = pick("--muted-foreground") || (dark ? "#a1a1aa" : "#71717a");
    const border = pick("--border", "--sidebar-border") || (dark ? "rgba(255,255,255,.12)" : "rgba(17,24,39,.1)");
    const accent = pick("--accent", "--sidebar-accent");
    const focus = pick("--ring") || "#3a83f7";
    const hover = accent || `color-mix(in srgb, ${fg} ${dark ? "6%" : "4.5%"}, transparent)`;
    const active = `color-mix(in srgb, ${fg} ${dark ? "10%" : "8%"}, transparent)`;
    return {
      bg,
      surface,
      fg,
      muted,
      border,
      focus,
      radius: "14px",
      shadow: `0 0 0 1px ${border}`,
      variables: {
        "--cc-card-border-strong": `color-mix(in srgb, ${fg} ${dark ? "16%" : "15%"}, transparent)`,
        "--cc-card-fg-secondary": `color-mix(in srgb, ${fg} 65%, transparent)`,
        "--cc-card-input-bg": `color-mix(in srgb, ${fg} ${dark ? "4.5%" : "3.5%"}, transparent)`,
        "--cc-card-row-radius": "8px",
        "--cc-card-hover": hover,
        "--cc-card-active": active,
        "--cc-card-accent": dark ? "#60a5fa" : "#2563eb",
        "--cc-section-title-size": "11.5px",
        "--cc-section-title-weight": "500",
        "--cc-section-title-color": muted,
        "--cc-bar-track": `color-mix(in srgb, ${fg} ${dark ? "11%" : "8%"}, transparent)`,
        "--cc-bar-fill": dark ? "#d4d8e1" : "#2c313a",
        "--cc-warn": dark ? "#f09c42" : "#9f4f0c",
        "--cc-danger": dark ? "#f06d67" : "#c42b25",
        "--cc-ok": dark ? "#46b984" : "#238559"
      }
    };
  };

  const isVisibleRect = (el, { entering = false } = {}) => {
    if (!el?.isConnected || typeof el.getBoundingClientRect !== "function") return null;
    const style = window?.getComputedStyle?.(el);
    if (style && (style.display === "none" || style.visibility === "hidden" || (!entering && Number.parseFloat(style.opacity) <= 0.01))) return null;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 ? rect : null;
  };

  // ---------- 原生会话详情面板（槽位契约的宿主事实） ----------
  const inSidePanel = (el) => Boolean(el?.closest?.(SIDE_PANEL_SELECTOR));
  // 主聊天列：右侧工作区面板（另一个会话的分栏）里也有聊天列，只认不在它里面、且没被最大化面板挤走的那一列。
  const primaryChatColumn = () => {
    if (typeof document.querySelectorAll !== "function") return null;
    for (const column of document.querySelectorAll(CHAT_COLUMN_SELECTOR)) {
      if (inSidePanel(column) || column.getAttribute("data-chat-column-maximized-away") === "true") continue;
      return column;
    }
    return null;
  };
  // 主聊天列顶栏里的原生会话详情开关（不是我们自己的入口）。
  const findNativeToggle = () => {
    if (typeof document.querySelectorAll !== "function") return null;
    for (const wrapper of document.querySelectorAll(THREAD_PANEL_TOGGLE_SELECTOR)) {
      if (inSidePanel(wrapper) || isOwnNode(wrapper)) continue;
      const button = [...(wrapper.querySelectorAll?.("button") ?? [])].find((candidate) => !candidate.hasAttribute(ENTRY_MARK));
      if (button) return { wrapper, button };
    }
    return null;
  };
  const isToggleOn = (button) => button?.getAttribute("aria-pressed") === "true" || button?.hasAttribute?.("data-pressed") === true;
  const reportsState = (button) => Boolean(button?.hasAttribute?.("aria-pressed") || button?.hasAttribute?.("data-pressed"));
  // 正在退场的弹层（Base UI 的 data-ending-style / data-closed，Radix 的 data-state=closed）：已经关了，只是还在播放退场动画。
  const CLOSING_SELECTOR = '[data-ending-style], [data-closed], [data-state="closed"], [hidden]';
  // 看得见的原生会话详情面板：主聊天列里的内联卡片，或挂在开关下方的 popover。只在找不到原生开关时作为后备信号。
  const findNativeDetailsPanel = () => {
    const inline = primaryChatColumn()?.querySelector?.(DETAILS_PANEL_SELECTOR);
    if (inline && !inline.closest?.(CLOSING_SELECTOR) && isVisibleRect(inline)) return inline;
    const popover = document.querySelector?.(`${DETAILS_PANEL_SELECTOR}[data-thread-details-panel="popover"]`);
    return popover && !inSidePanel(popover) && !popover.closest?.(CLOSING_SELECTOR) && isVisibleRect(popover) ? popover : null;
  };
  // 原生会话详情是否打开：开关的 aria-pressed / data-pressed 就是 T3 自己的开合状态（内联与 popover 共用），以它为准；
  // 面板节点在退场动画期间（窗口在后台时动画不推进，会一直留着）仍在 DOM 里，不能拿来判断。
  const isNativeDetailsOpen = () => {
    const toggle = findNativeToggle();
    if (reportsState(toggle?.button)) return isToggleOn(toggle.button);
    return Boolean(findNativeDetailsPanel());
  };
  const readLength = (name, fallback) => {
    const raw = window?.getComputedStyle?.(document.documentElement)?.getPropertyValue?.(name)?.trim() ?? "";
    const value = Number.parseFloat(raw);
    if (!Number.isFinite(value) || value <= 0) return fallback;
    if (raw.endsWith("rem")) {
      const rootSize = Number.parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 16;
      return value * rootSize;
    }
    return raw.endsWith("px") || /^[\d.]+$/.test(raw) ? value : fallback;
  };
  // T3 会话详情内联时正文要让出的宽度（照抄原生 Vf：卡片左缘再留 32px，正文在剩余宽度里居中、最窄贴左留白）。
  const detailsRoom = (containerWidth, cardWidth, chatMaxWidth) => {
    if (containerWidth - cardWidth - DETAILS_CARD_INSET - DETAILS_CARD_GAP - LANE_PADDING < MIN_CHAT_WIDTH) return 0;
    const laneRight = containerWidth - DETAILS_CARD_INSET - cardWidth - DETAILS_CARD_GAP;
    const widest = Math.max(0, Math.min(chatMaxWidth, containerWidth - LANE_PADDING * 2));
    const lane = Math.max(0, Math.min(widest, laneRight - LANE_PADDING));
    const left = Math.max(LANE_PADDING, Math.min((containerWidth - lane) / 2, laneRight - lane));
    return Math.max(0, containerWidth - left * 2 - lane);
  };

  const nativePanel = {
    isNativeOpen: isNativeDetailsOpen,
    closeNative: () => {
      const toggle = findNativeToggle();
      if (!toggle || !isNativeDetailsOpen()) return false;
      toggle.button.click();
      return true;
    },
    isNativeToggleEvent: (event) => (event.composedPath?.() ?? []).some((node) => node?.nodeType === 1
      && node.tagName === "BUTTON" && !node.hasAttribute(ENTRY_MARK)
      && Boolean(node.closest?.(THREAD_PANEL_TOGGLE_SELECTOR)) && !inSidePanel(node)),
    findSlot: () => {
      const container = primaryChatColumn()?.querySelector?.(CHAT_CANVAS_SELECTOR);
      if (!container) return null;
      const width = readLength("--thread-details-panel-width", DEFAULT_DETAILS_WIDTH);
      const chatMaxWidth = readLength("--chat-content-max-width", DEFAULT_CHAT_MAX_WIDTH);
      // 查找栏占着同一个右上角（z-40）：同原生，卡片从它下面开始。
      let top = DETAILS_CARD_INSET;
      const findBar = container.querySelector?.(FIND_BAR_SELECTOR);
      const findRect = findBar ? isVisibleRect(findBar) : null;
      if (findRect) top += Math.max(0, Math.round(findRect.bottom - container.getBoundingClientRect().top));
      return {
        container,
        offsets: { top, right: DETAILS_CARD_INSET, bottom: DETAILS_CARD_INSET },
        width,
        layer: DETAILS_LAYER,
        surfaceClass: DETAILS_SURFACE_CLASS,
        room: (containerWidth, cardWidth = width) => detailsRoom(containerWidth, cardWidth, chatMaxWidth),
        roomVariables: (px) => ({ "--chat-lane-inset-end": `${px}px` }),
        roomProbe: { selector: ".messages-timeline-scroll", property: "padding-inline-end" }
      };
    }
  };

  // ---------- 入口 ----------
  /**
   * 仅检查明确顶栏/标题栏区域（绝不全页扫描 `document.querySelectorAll("button")`）：
   * 1. 原生会话详情开关 `[data-thread-panel-toggle]` 左侧（与它同在 `[data-panel-layout-controls]` 里，间距由宿主决定）；
   * 2. 显式动作容器 `[data-testid="topbar-actions"]` / `[data-slot="header-actions"]` / `header [data-slot="actions"]`；
   * 3. T3 稳定标题栏 `header[data-chat-header]` 或常规 `header` / `[data-slot="header"]` / `[role="banner"]` 内的右侧图标按钮；
   * 4. 仅有可见 `header[data-chat-header]` 且无右侧按钮时，直接挂在标题栏末尾。
   */
  const findTopbarAnchor = () => {
    if (typeof document.querySelector !== "function") return null;
    const innerWidth = window?.innerWidth || 1200;

    const toggle = findNativeToggle();
    if (toggle && toggle.wrapper.parentElement && isVisibleRect(toggle.button)) {
      return { container: toggle.wrapper.parentElement, beforeNode: toggle.wrapper, refButton: toggle.button, wrapper: toggle.wrapper, tier: "thread-panel-toggle" };
    }

    const explicitBar = document.querySelector(EXPLICIT_TOPBAR_SELECTOR);
    if (explicitBar && isVisibleRect(explicitBar)) {
      const refButton = [...(explicitBar.querySelectorAll?.("button") ?? [])]
        .find((btn) => !btn.hasAttribute(ENTRY_MARK) && isVisibleRect(btn)) ?? null;
      return { container: explicitBar, beforeNode: refButton, refButton, tier: "topbar" };
    }

    const headers = [...(document.querySelectorAll?.(HEADER_SCOPE_SELECTOR) ?? [])]
      .filter((el) => !isOwnNode(el) && !inSidePanel(el) && isVisibleRect(el));
    if (!headers.length) return null;

    const candidates = [];
    for (const header of headers) {
      for (const button of header.querySelectorAll?.("button") ?? []) {
        if (button.hasAttribute(ENTRY_MARK)) continue;
        if (button.closest?.('[role="dialog"], [role="menu"]')) continue;
        const rect = isVisibleRect(button);
        if (!rect) continue;
        if (rect.top < 0 || rect.bottom > 64 || rect.width > 48 || rect.height > 44) continue;
        if (rect.left < innerWidth / 2) continue;
        if (button.querySelector?.("svg")) candidates.push({ button, right: rect.right });
      }
    }
    if (candidates.length) {
      candidates.sort((a, b) => b.right - a.right);
      for (const { button } of candidates) {
        const parent = button.parentElement;
        if (!parent) continue;
        const display = window?.getComputedStyle?.(parent)?.display;
        if (display === "flex" || display === "inline-flex" || parent.tagName === "HEADER") {
          return { container: parent, beforeNode: button, refButton: button, tier: "topbar" };
        }
      }
    }

    const chatHeader = headers.find((el) => el.hasAttribute?.("data-chat-header"));
    if (chatHeader) {
      return { container: chatHeader, beforeNode: null, refButton: null, autoMarginLeft: true, tier: "topbar" };
    }
    return null;
  };

  // 照抄原生按钮时只留拖拽区豁免，其余外观（颜色、底色、圆角、内边距）全部交给宿主 class；
  // 没有可照抄的原生按钮（只挂在标题栏末尾）时才用 T3 变量画一个同尺寸的幽灵按钮。
  const FALLBACK_ENTRY_STYLE = [
    "display:inline-flex", "align-items:center", "justify-content:center",
    "width:28px", "height:28px", "padding:0", "border:0", "border-radius:8px",
    "background:transparent", "color:var(--foreground, currentColor)",
    "cursor:pointer", "flex:none", "-webkit-app-region:no-drag"
  ].join(";");
  const syncTopbarButtonState = () => {
    if (!topbarButton) return;
    const expanded = drawer?.isOpen() === true;
    topbarButton.dataset.active = String(expanded);
    if (entryReference) {
      mirrorNativeToggle(topbarButton, entryReference, expanded);
      return;
    }
    mirrorNativeToggle(topbarButton, null, expanded);
    topbarButton.style.background = expanded ? "var(--accent, color-mix(in srgb, currentColor 12%, transparent))" : "transparent";
  };

  const entryIntact = () => Boolean(topbarButton?.isConnected && (!entryReference || entryReference.isConnected)
    && (entryWrapper ? topbarButton.nextElementSibling === entryWrapper && !inSidePanel(entryWrapper)
      : topbarButton.closest?.(`${EXPLICIT_TOPBAR_SELECTOR}, ${HEADER_SCOPE_SELECTOR}`)));

  const ensureTopbarEntry = () => {
    if (disposed || !(cardsAvailable || hasSettings)) {
      topbarButton?.remove();
      topbarButton = null;
      entryReference = entryWrapper = entryTier = null;
      return null;
    }
    // 快路径：按钮仍紧挨着它照抄的原生按钮时不再重复遍历与触发强制重排。
    if (entryIntact()) {
      syncTopbarButtonState();
      return { anchored: true, tier: entryTier, top: cachedTopbarTop, right: 14 };
    }
    const found = findTopbarAnchor();
    if (!found) {
      topbarButton?.remove();
      topbarButton = null;
      entryReference = entryWrapper = entryTier = null;
      return null;
    }
    if (!topbarButton) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute(ENTRY_MARK, "topbar");
      btn.setAttribute("aria-label", "Agent Companion");
      btn.title = `Agent Companion  ${toggleHint}`;
      btn.innerHTML = ICON;
      btn.addEventListener("click", () => { drawer.setOpen(!drawer.isOpen()); });
      topbarButton = btn;
    }
    entryReference = found.refButton ?? null;
    entryWrapper = found.wrapper ?? null;
    entryTier = found.tier;
    topbarButton.setAttribute(ENTRY_MARK, found.tier);
    topbarButton.style.cssText = entryReference ? "-webkit-app-region:no-drag" : FALLBACK_ENTRY_STYLE;
    if (!entryReference) topbarButton.removeAttribute("class");
    topbarButton.style.marginLeft = found.autoMarginLeft ? "auto" : "";
    if (found.beforeNode) {
      if (topbarButton.parentElement !== found.beforeNode.parentElement || topbarButton.nextElementSibling !== found.beforeNode) {
        found.beforeNode.before(topbarButton);
      }
    } else if (topbarButton.parentElement !== found.container) {
      found.container.append(topbarButton);
    }
    syncTopbarButtonState();
    const rect = topbarButton.getBoundingClientRect?.();
    cachedTopbarTop = rect && rect.bottom > 0 ? Math.round(rect.bottom + 6) : 48;
    return { anchored: true, tier: entryTier, top: cachedTopbarTop, right: 14 };
  };

  // ---------- 宿主模态弹窗 ----------
  const effectiveRootZIndex = (el) => {
    let outer = null;
    for (let cur = el; cur && cur !== document.documentElement; cur = cur.parentElement) {
      const z = Number.parseInt(window?.getComputedStyle?.(cur)?.zIndex ?? "", 10);
      if (Number.isFinite(z) && z > 0) outer = z;
    }
    return outer;
  };

  const detectHostModal = () => {
    if (typeof document.querySelectorAll !== "function") return null;
    activeModals.clear();
    let minZ = Infinity;
    for (const el of document.querySelectorAll(MODAL_SELECTOR)) {
      // 淡入第一帧透明度为零，关闭动画结束并卸载前仍须让位。
      if (isOwnNode(el) || el.hidden || el.getAttribute("data-state") === "closed"
        || !isVisibleRect(el, { entering: el.hasAttribute("data-starting-style") || el.hasAttribute("data-open") })) continue;
      activeModals.add(el);
      const z = effectiveRootZIndex(el);
      if (z !== null && z < minZ) minZ = z;
    }
    if (!activeModals.size) return null;
    return { modalZ: Number.isFinite(minZ) ? minZ : 0 };
  };

  const syncModalLayer = () => {
    if (disposed || !drawer) return;
    const modal = detectHostModal();
    modalYielded = Boolean(modal);
    if (modalYielded) {
      host.dataset.modalYielded = "true";
      drawer.setModalCap(modal.modalZ >= 3 ? Math.min(20, modal.modalZ - 1) : (modal.modalZ === 2 ? 1 : 0));
    } else {
      delete host.dataset.modalYielded;
      drawer.setModalCap(null);
    }
  };

  const layoutStats = createLayoutStats();
  drawer = createFloatingDrawerAdapter({
    host,
    placement,
    onVisibilityChange: (event) => {
      syncTopbarButtonState();
      syncModalLayer();
      onVisibilityChange?.(event);
    },
    onError,
    hasCards,
    hasSettings,
    surface: "unified",
    readTheme,
    resolveAnchor: () => ensureTopbarEntry(),
    nativePanel,
    // 抽屉自己发起的定位（窗口缩放、开合、槽位尺寸变化）同样计入布局统计（Stage 2 CR P0-10：不留计时盲区）。
    measure: (kind, fn) => layoutStats.measure(fn, kind)
  });
  const runSync = ({ theme = true, layout = true, modal = true } = {}) => {
    if (disposed) return;
    layoutStats.measure(() => {
      // 先核对原生面板：它被外部打开时 Companion 先让位，再按最终开合定位。
      drawer.syncNative();
      if (theme) drawer.syncTheme();
      if (layout) drawer.syncLayout();
      if (modal) syncModalLayer();
    }, "full");
  };

  const scheduleSync = () => {
    if (disposed || syncFrame) return;
    const raf = window?.requestAnimationFrame ?? ((fn) => { fn(); return 0; });
    syncFrame = raf(() => {
      syncFrame = 0;
      runSync();
    });
  };

  const scheduleThrottledDomSync = () => {
    if (disposed || throttleTimer || syncFrame) return;
    if (typeof window?.setTimeout !== "function") {
      scheduleSync();
      return;
    }
    throttleTimer = window.setTimeout(() => {
      throttleTimer = 0;
      scheduleSync();
    }, DOM_SYNC_THROTTLE_MS);
  };

  const nodeMatchesOrContains = (node, selector) => {
    if (!node || node.nodeType !== 1) return false;
    return Boolean(node.matches?.(selector) || node.querySelector?.(selector));
  };

  const classifyDomMutations = (records) => {
    let urgent = false;
    let layoutMayChange = false;
    const drawerOpen = drawer?.isOpen() === true;
    for (const el of activeModals) if (!el.isConnected) return { urgent: true, layoutMayChange };
    for (const record of records) {
      const target = record.target;
      if (isOwnNode(target)) continue;
      if (record.type === "attributes") {
        if (activeModals.has(target) || target.matches?.(MODAL_SELECTOR)
          || (record.attributeName === "hidden" && target.querySelector?.(MODAL_SELECTOR))) {
          urgent = true;
          break;
        }
        // 原生会话详情开关的开合（点击、快捷键）：互斥要在同一帧里生效。
        if ((record.attributeName === "aria-pressed" || record.attributeName === "data-pressed")
          && target.closest?.(THREAD_PANEL_TOGGLE_SELECTOR)) {
          urgent = true;
          break;
        }
        if (record.attributeName === "data-chat-column-maximized-away") layoutMayChange = true;
        continue;
      }
      // 跳过对话正文区 / 时间线 / 侧栏内部的高频流式输出变更（但顶栏脱钩或弹窗出现仍立即响应）。
      const targetEl = target?.nodeType === 1 ? target : target?.parentElement;
      const inStreamingArea = Boolean(targetEl?.closest?.(STREAMING_IGNORE_SELECTOR));
      for (const node of record.addedNodes ?? []) {
        if (isOwnNode(node)) continue;
        if (nodeMatchesOrContains(node, MODAL_SELECTOR)) {
          urgent = true;
          break;
        }
        if (inStreamingArea) continue;
        // 原生会话详情面板出现（含 popover）：Companion 让位；Companion 打开时槽位结构变化要立即跟上。
        if (nodeMatchesOrContains(node, DETAILS_PANEL_SELECTOR) || (drawerOpen && nodeMatchesOrContains(node, SLOT_NODES_SELECTOR))) {
          urgent = true;
          break;
        }
        if (nodeMatchesOrContains(node, HEADER_SCOPE_SELECTOR) || nodeMatchesOrContains(node, EXPLICIT_TOPBAR_SELECTOR)
          || nodeMatchesOrContains(node, SLOT_NODES_SELECTOR)) {
          layoutMayChange = true;
        }
      }
      if (urgent) break;
      for (const node of record.removedNodes ?? []) {
        if (isOwnNode(node)) continue;
        if (topbarButton && (node === topbarButton || node.contains?.(topbarButton))) {
          urgent = true;
          break;
        }
        if (inStreamingArea) continue;
        if (nodeMatchesOrContains(node, DETAILS_PANEL_SELECTOR) || (drawerOpen && nodeMatchesOrContains(node, SLOT_NODES_SELECTOR))) {
          urgent = true;
          break;
        }
        if (nodeMatchesOrContains(node, HEADER_SCOPE_SELECTOR) || nodeMatchesOrContains(node, EXPLICIT_TOPBAR_SELECTOR)
          || nodeMatchesOrContains(node, SLOT_NODES_SELECTOR)) {
          layoutMayChange = true;
        }
      }
      if (urgent) break;
      if (!topbarButton?.isConnected && !inStreamingArea) {
        layoutMayChange = true;
      }
    }
    return { urgent, layoutMayChange };
  };

  const onEscapeKey = (event) => {
    if (disposed || event.defaultPrevented || event.key !== "Escape" || modalYielded || !drawer.isOpen()) return;
    const active = document.activeElement;
    const inDrawer = active === host
      || Boolean(host.shadowRoot?.activeElement)
      || Boolean(active && drawer.elements.rail.contains(active));
    if (inDrawer) {
      event.preventDefault();
      drawer.setOpen(false);
    }
  };

  const themeObserver = typeof window?.MutationObserver === "function"
    ? new window.MutationObserver(() => scheduleSync())
    : null;
  themeObserver?.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });

  const domObserver = typeof window?.MutationObserver === "function"
    ? new window.MutationObserver((records) => {
      const { urgent, layoutMayChange } = classifyDomMutations(records);
      if (urgent) scheduleSync();
      else if (layoutMayChange) scheduleThrottledDomSync();
    })
    : null;
  if (document.body) {
    domObserver?.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["open", "aria-modal", "role", "data-slot", "data-open", "data-state", "hidden",
        "data-base-ui-backdrop", "data-radix-dialog-overlay", "aria-pressed", "data-pressed", "data-chat-column-maximized-away"]
    });
  }

  const mediaQuery = window?.matchMedia?.("(prefers-color-scheme: dark)") ?? null;
  const onMediaChange = () => scheduleSync();
  mediaQuery?.addEventListener?.("change", onMediaChange);
  window?.addEventListener?.("keydown", onEscapeKey);

  // 初始化再同步一次顶栏锚点与模态层（此时 drawer 已构造完毕）
  runSync();

  return {
    setOpen: (next) => {
      const result = drawer.setOpen(next);
      syncTopbarButtonState();
      syncModalLayer();
      return result;
    },
    isOpen: () => drawer.isOpen(),
    setPlacement: (next) => drawer.setPlacement(next),
    setHasCards: (next) => {
      cardsAvailable = Boolean(next);
      drawer.setHasCards(cardsAvailable);
      syncTopbarButtonState();
    },
    isPlaced: () => drawer.isPlaced(),
    getDiagnostics: () => ({
      ...drawer.getDiagnostics(),
      modalYielded,
      layoutStats: layoutStats.snapshot()
    }),
    dispose() {
      if (disposed) return;
      disposed = true;
      if (syncFrame) window?.cancelAnimationFrame?.(syncFrame);
      if (throttleTimer) window?.clearTimeout?.(throttleTimer);
      themeObserver?.disconnect();
      domObserver?.disconnect();
      activeModals.clear();
      mediaQuery?.removeEventListener?.("change", onMediaChange);
      window?.removeEventListener?.("keydown", onEscapeKey);
      topbarButton?.remove();
      topbarButton = null;
      entryReference = entryWrapper = null;
      delete host.dataset.modalYielded;
      drawer.dispose();
    }
  };
}
