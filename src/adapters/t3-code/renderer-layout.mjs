import { createFloatingDrawerAdapter } from "../../renderer/shell/floating-drawer.mjs";
import { createLayoutStats } from "../../renderer/shell/layout-stats.mjs";

/**
 * T3 Code 渲染侧布局适配器：基于通用浮动抽屉底座（floating-drawer.mjs），
 * 同步 T3 Code 的 Tailwind / shadcn CSS 变量与 `html.dark` 主题，
 * 优先挂载到 T3 稳定顶栏选择器（`[data-testid="topbar-actions"]` / `header[data-chat-header]` / `header`），
 * 无顶栏时退回固定悬浮入口；严格过滤正文流式输出 mutation 并节流，避免每帧强制重排。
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
  const BACKDROP_TOP_LAYER = "2147483644";
  const FLOATING_TOP_LAYER = "2147483645";
  const RAIL_TOP_LAYER = "2147483646";
  const EXPLICIT_TOPBAR_SELECTOR = '[data-testid="topbar-actions"], [data-slot="header-actions"], header [data-slot="actions"]';
  const HEADER_SCOPE_SELECTOR = 'header[data-chat-header], header, [data-slot="header"], [role="banner"]';
  const MODAL_SELECTOR = '[aria-modal="true"], [role="alertdialog"], dialog[open], [data-radix-dialog-overlay], [data-base-ui-backdrop], [data-slot="dialog-overlay"]';
  const STREAMING_IGNORE_SELECTOR = '[data-workspace-area="conversation"], .messages-timeline-scroll, [data-timeline-row-kind], [data-slot="sidebar"]';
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
  let cachedTopbarTop = 48;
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

  const isVisibleRect = (el) => {
    if (!el?.isConnected || typeof el.getBoundingClientRect !== "function") return null;
    const style = window?.getComputedStyle?.(el);
    if (style && (style.display === "none" || style.visibility === "hidden" || Number.parseFloat(style.opacity) <= 0.01)) return null;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 ? rect : null;
  };

  /**
   * 仅检查明确顶栏/标题栏区域（绝不全页扫描 `document.querySelectorAll("button")`）：
   * 1. 显式动作容器 `[data-testid="topbar-actions"]` / `[data-slot="header-actions"]` / `header [data-slot="actions"]`；
   * 2. T3 稳定标题栏 `header[data-chat-header]` 或常规 `header` / `[data-slot="header"]` / `[role="banner"]` 内的右侧图标按钮；
   * 3. 仅有可见 `header[data-chat-header]` 且无右侧按钮时，直接挂在标题栏末尾。
   */
  const findTopbarAnchor = () => {
    if (typeof document.querySelector !== "function") return null;
    const innerWidth = window?.innerWidth || 1200;

    const explicitBar = document.querySelector(EXPLICIT_TOPBAR_SELECTOR);
    if (explicitBar && isVisibleRect(explicitBar)) {
      const refButton = [...(explicitBar.querySelectorAll?.("button") ?? [])]
        .find((btn) => !btn.hasAttribute(ENTRY_MARK) && isVisibleRect(btn)) ?? null;
      return { container: explicitBar, beforeNode: refButton, refButton };
    }

    const headers = [...(document.querySelectorAll?.(HEADER_SCOPE_SELECTOR) ?? [])]
      .filter((el) => !isOwnNode(el) && isVisibleRect(el));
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
          return { container: parent, beforeNode: button, refButton: button };
        }
      }
    }

    const chatHeader = headers.find((el) => el.hasAttribute?.("data-chat-header"));
    if (chatHeader) {
      return { container: chatHeader, beforeNode: null, refButton: null, autoMarginLeft: true };
    }
    return null;
  };

  const syncTopbarButtonState = () => {
    if (!topbarButton) return;
    const expanded = drawer?.isOpen() === true;
    topbarButton.setAttribute("aria-expanded", String(expanded));
    topbarButton.dataset.active = String(expanded);
    topbarButton.style.background = expanded ? "var(--accent, color-mix(in srgb, currentColor 12%, transparent))" : "transparent";
  };

  const ensureTopbarEntry = () => {
    if (disposed || !(cardsAvailable || hasSettings)) {
      topbarButton?.remove();
      topbarButton = null;
      return null;
    }
    // 快路径：按钮已稳定挂在有效顶栏容器里时不再重复遍历与触发强制重排。
    if (topbarButton?.isConnected && topbarButton.closest?.(`${EXPLICIT_TOPBAR_SELECTOR}, ${HEADER_SCOPE_SELECTOR}`)) {
      syncTopbarButtonState();
      return { anchored: true, tier: "topbar", top: cachedTopbarTop, right: 14 };
    }
    const found = findTopbarAnchor();
    if (!found) {
      topbarButton?.remove();
      topbarButton = null;
      return null;
    }
    if (!topbarButton) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute(ENTRY_MARK, "topbar");
      btn.setAttribute("aria-label", "Agent Companion");
      btn.title = `Agent Companion  ${toggleHint}`;
      btn.style.cssText = [
        "display:inline-flex", "align-items:center", "justify-content:center",
        "width:28px", "height:28px", "padding:0", "border:0", "border-radius:6px",
        "background:transparent", "color:var(--muted-foreground, currentColor)",
        "cursor:pointer", "flex:none", "-webkit-app-region:no-drag"
      ].join(";");
      btn.innerHTML = ICON;
      btn.addEventListener("click", () => { drawer.setOpen(!drawer.isOpen()); });
      topbarButton = btn;
    }
    if (found.refButton?.className) {
      topbarButton.className = found.refButton.className;
    }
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
    return { anchored: true, tier: "topbar", top: cachedTopbarTop, right: 14 };
  };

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
    let found = false;
    let minZ = Infinity;
    for (const el of document.querySelectorAll(MODAL_SELECTOR)) {
      if (isOwnNode(el) || !isVisibleRect(el)) continue;
      found = true;
      const z = effectiveRootZIndex(el);
      if (z !== null && z < minZ) minZ = z;
    }
    if (!found) return null;
    return { modalZ: Number.isFinite(minZ) ? minZ : 0 };
  };

  const syncModalLayer = () => {
    if (disposed || !drawer) return;
    const modal = detectHostModal();
    modalYielded = Boolean(modal);
    const { rail, backdrop, floating } = drawer.elements;
    if (modalYielded) {
      host.dataset.modalYielded = "true";
      const cap = modal.modalZ >= 3 ? Math.min(20, modal.modalZ - 1) : (modal.modalZ === 2 ? 1 : 0);
      rail.style.zIndex = cap > 0 ? String(cap) : "auto";
      floating.style.zIndex = cap > 1 ? String(cap - 1) : (cap > 0 ? "1" : "auto");
      backdrop.style.zIndex = cap > 2 ? String(cap - 2) : "0";
    } else {
      delete host.dataset.modalYielded;
      backdrop.style.zIndex = BACKDROP_TOP_LAYER;
      floating.style.zIndex = FLOATING_TOP_LAYER;
      rail.style.zIndex = RAIL_TOP_LAYER;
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
    // 抽屉自己发起的定位（窗口缩放、开合）同样计入布局统计（Stage 2 CR P0-10：不留计时盲区）。
    measure: (kind, fn) => layoutStats.measure(fn, kind)
  });
  const runSync = ({ theme = true, layout = true, modal = true } = {}) => {
    if (disposed) return;
    layoutStats.measure(() => {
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
    for (const record of records) {
      const target = record.target;
      if (isOwnNode(target)) continue;
      if (record.type === "attributes") {
        if (nodeMatchesOrContains(target, MODAL_SELECTOR) || modalYielded) {
          urgent = true;
          break;
        }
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
        if (!inStreamingArea && (nodeMatchesOrContains(node, HEADER_SCOPE_SELECTOR) || nodeMatchesOrContains(node, EXPLICIT_TOPBAR_SELECTOR))) {
          layoutMayChange = true;
        }
      }
      if (urgent) break;
      for (const node of record.removedNodes ?? []) {
        if (isOwnNode(node)) continue;
        if (modalYielded || nodeMatchesOrContains(node, MODAL_SELECTOR)) {
          urgent = true;
          break;
        }
        if (topbarButton && (node === topbarButton || node.contains?.(topbarButton))) {
          urgent = true;
          break;
        }
        if (!inStreamingArea && (nodeMatchesOrContains(node, HEADER_SCOPE_SELECTOR) || nodeMatchesOrContains(node, EXPLICIT_TOPBAR_SELECTOR))) {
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
    if (disposed || event.defaultPrevented || event.key !== "Escape" || !drawer.isOpen()) return;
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
      attributeFilter: ["open", "aria-modal", "data-state", "hidden"]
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
      mediaQuery?.removeEventListener?.("change", onMediaChange);
      window?.removeEventListener?.("keydown", onEscapeKey);
      topbarButton?.remove();
      topbarButton = null;
      delete host.dataset.modalYielded;
      drawer.dispose();
    }
  };
}
