import { createFloatingDrawerAdapter } from "../../renderer/shell/floating-drawer.mjs";

/**
 * T3 Code 渲染侧布局适配器：基于通用浮动抽屉底座（floating-drawer.mjs），
 * 同步 T3 Code 的 Tailwind / shadcn CSS 变量与 `html.dark` 主题，
 * 支持顶栏按钮锚点、右侧抽屉、Esc 收起与宿主模态弹窗让位。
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
  const MODAL_SELECTOR = '[aria-modal="true"], [role="alertdialog"], dialog[open], [data-radix-dialog-overlay], [data-base-ui-backdrop], [data-slot="dialog-overlay"]';
  const ICON = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1.4"/><rect x="2.25" y="9" width="4.75" height="4.75" rx="1.4"/><rect x="9" y="9" width="4.75" height="4.75" rx="1.4"/>'
    + '<path d="M11.4 1.9c.2 1.55.8 2.15 2.35 2.35-1.55.2-2.15.8-2.35 2.35-.2-1.55-.8-2.15-2.35-2.35 1.55-.2 2.15-.8 2.35-2.35Z"/></svg>';
  const isMac = /mac|darwin/i.test(String(window?.navigator?.userAgentData?.platform ?? window?.navigator?.platform ?? ""));
  const toggleHint = isMac ? "⌥⌘J" : "Ctrl+Alt+J";

  let disposed = false;
  let cardsAvailable = Boolean(hasCards);
  let topbarButton = null;
  let modalYielded = false;
  let syncFrame = 0;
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

  const findTopbarAnchor = () => {
    if (typeof document.querySelectorAll !== "function") return null;
    const innerWidth = window?.innerWidth || 1200;
    // 1. 优先寻找显式顶栏动作区
    const explicitBar = document.querySelector?.('[data-testid="topbar-actions"], [data-slot="header-actions"], header [data-slot="actions"]');
    if (explicitBar && isVisibleRect(explicitBar)) {
      const refButton = [...explicitBar.querySelectorAll("button")].find((btn) => !btn.hasAttribute(ENTRY_MARK) && isVisibleRect(btn)) ?? null;
      return { container: explicitBar, beforeNode: refButton, refButton };
    }
    // 2. 退到顶栏右侧的原生图标按钮（top < 56px, 右半屏）
    const candidates = [...document.querySelectorAll("header button, [data-slot=\"header\"] button, [role=\"banner\"] button, button")]
      .filter((button) => {
        if (button.hasAttribute(ENTRY_MARK)) return false;
        if (button.closest?.('[data-sidebar-row], [data-thread-item], [role="dialog"], [role="menu"]')) return false;
        const rect = isVisibleRect(button);
        if (!rect) return false;
        if (rect.top < 0 || rect.bottom > 56 || rect.width > 48 || rect.height > 44) return false;
        if (rect.left < innerWidth / 2) return false;
        return Boolean(button.querySelector?.("svg"));
      });
    if (!candidates.length) return null;
    candidates.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
    for (const button of candidates) {
      const parent = button.parentElement;
      if (!parent) continue;
      const display = window?.getComputedStyle?.(parent)?.display;
      if (display === "flex" || display === "inline-flex" || parent.tagName === "HEADER") {
        return { container: parent, beforeNode: button, refButton: button };
      }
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
    if (found.beforeNode) {
      if (topbarButton.parentElement !== found.beforeNode.parentElement || topbarButton.nextElementSibling !== found.beforeNode) {
        found.beforeNode.before(topbarButton);
      }
    } else if (topbarButton.parentElement !== found.container) {
      found.container.append(topbarButton);
    }
    syncTopbarButtonState();
    const rect = topbarButton.getBoundingClientRect?.();
    const top = rect && rect.bottom > 0 ? Math.round(rect.bottom + 6) : 48;
    return { anchored: true, tier: "topbar", top, right: 14 };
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
    resolveAnchor: () => ensureTopbarEntry()
  });

  const scheduleSync = () => {
    if (disposed || syncFrame) return;
    const raf = window?.requestAnimationFrame ?? ((fn) => { fn(); return 0; });
    syncFrame = raf(() => {
      syncFrame = 0;
      if (disposed) return;
      drawer.syncTheme();
      drawer.syncLayout();
      syncModalLayer();
    });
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
      if (records.some((record) => !isOwnNode(record.target))) scheduleSync();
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
  drawer.syncTheme();
  drawer.syncLayout();
  syncModalLayer();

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
      modalYielded
    }),
    dispose() {
      if (disposed) return;
      disposed = true;
      if (syncFrame) window?.cancelAnimationFrame?.(syncFrame);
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
