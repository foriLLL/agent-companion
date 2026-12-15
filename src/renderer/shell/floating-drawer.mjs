/**
 * 通用浮动抽屉布局底座（供非 Summary 嵌入式宿主复用，如后续接入 T3 Code 或自定义宿主适配器）。
 *
 * 职责：
 * - 自有 Shadow DOM 悬浮入口按钮（无原生标题栏锚点时始终可用），支持可选原生锚点回调（resolveAnchor）；
 * - 固定右侧毛玻璃背板 + 抽屉容器（rail），绑定 ⌥⌘J / Ctrl+Alt+J 开关快捷键；
 * - 明暗由 documentElement 的 class / data-theme / color-scheme 判断，设计令牌由适配器的 readTheme 提供；
 * - 完整实现 CardRuntime 约定的适配器契约：setOpen / isOpen / setPlacement / setHasCards / isPlaced / getDiagnostics / dispose。
 */

const DEFAULT_ICON = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1.4"/><rect x="2.25" y="9" width="4.75" height="4.75" rx="1.4"/><rect x="9" y="9" width="4.75" height="4.75" rx="1.4"/>'
  + '<path d="M11.4 1.9c.2 1.55.8 2.15 2.35 2.35-1.55.2-2.15.8-2.35 2.35-.2-1.55-.8-2.15-2.35-2.35 1.55-.2 2.15-.8 2.35-2.35Z"/></svg>';

export function createFloatingDrawerAdapter({
  host,
  placement = "standalone-button",
  onVisibilityChange,
  onError,
  hasCards = true,
  hasSettings = false,
  panelWidth = 380,
  topOffset = 48,
  rightOffset = 14,
  surface = "unified",
  railId = "agent-companion-rail",
  entryId = "agent-companion-entry",
  resolveAnchor = null,
  // 主题令牌全部由宿主适配器提供（readTheme 返回 bg / fg / muted / border / focus …）；缺省时只用中性的明暗兜底色。
  readTheme = null,
  icon = DEFAULT_ICON,
  // 开关快捷键：缺省 ⌥⌘J / Ctrl+Alt+J；宿主与原生快捷键冲突时由适配器换掉。
  shortcut = { code: "KeyJ", label: { mac: "⌥⌘J", other: "Ctrl+Alt+J" } },
  // 布局计时入口（宿主适配器的布局统计）：抽屉自己发起的每一次定位（窗口缩放、开合）都经它计时，不藏耗时。
  measure = null
} = {}) {
  if (!host?.shadowRoot) throw new TypeError("Floating drawer adapter requires a host with an open ShadowRoot");
  const document = host.ownerDocument;
  const window = document.defaultView;
  const isMac = /mac|darwin/i.test(String(window?.navigator?.userAgentData?.platform ?? window?.navigator?.platform ?? ""));
  const toggleHint = isMac ? shortcut.label.mac : shortcut.label.other;
  const isToggleShortcut = (event) => event.code === shortcut.code && event.altKey && !event.shiftKey
    && (isMac ? (event.metaKey && !event.ctrlKey) : (event.ctrlKey && !event.metaKey));
  const reportError = (error) => { try { onError?.(error); } catch {} };
  const timed = (kind, fn) => (typeof measure === "function" ? measure(kind, fn) : fn());

  let disposed = false;
  let open = false;
  let cardsAvailable = Boolean(hasCards);
  let lastVisibility = null;
  let entryTier = "floating";
  const hostStyles = new Map();

  const notifyVisibility = (visible, reason) => {
    if (lastVisibility?.visible === visible && lastVisibility?.reason === reason) return;
    lastVisibility = { visible, reason, placement };
    try { onVisibilityChange?.({ ...lastVisibility }); } catch (error) { reportError(error); }
  };

  const backdrop = document.createElement("div");
  backdrop.id = `${railId}-backdrop`;
  backdrop.hidden = true;
  backdrop.setAttribute("aria-hidden", "true");
  backdrop.style.cssText = [
    "position:fixed", "z-index:2147483644", "pointer-events:none", "box-sizing:border-box",
    `top:${topOffset}px`, `right:${rightOffset}px`, `width:min(${panelWidth}px, calc(100vw - 16px))`,
    `height:calc(100vh - ${topOffset + 16}px)`,
    "background:var(--hg-rail-bg, rgba(255,255,255,.48))",
    "backdrop-filter:blur(14px) saturate(1.4)", "-webkit-backdrop-filter:blur(14px) saturate(1.4)"
  ].join(";");
  document.documentElement.append(backdrop);

  const rail = document.createElement("div");
  rail.id = railId;
  rail.hidden = true;
  rail.setAttribute("data-agent-companion-scroller", "true");
  rail.setAttribute("role", "dialog");
  rail.setAttribute("aria-label", "Agent Companion");
  rail.style.cssText = [
    "position:fixed", "z-index:2147483646", `top:${topOffset}px`, `right:${rightOffset}px`, "box-sizing:border-box",
    `width:min(${panelWidth}px, calc(100vw - 16px))`, `max-height:calc(100vh - ${topOffset + 16}px)`, "overflow:auto",
    "overscroll-behavior:contain", "scrollbar-width:none", "padding:6px 10px 12px", "background:transparent",
    "color:var(--hg-panel-color, #1f1f1f)", "-webkit-app-region:no-drag"
  ].join(";");
  rail.append(host);
  document.documentElement.append(rail);

  const floating = document.createElement("div");
  floating.id = entryId;
  floating.hidden = true;
  floating.style.cssText = `position:fixed;z-index:2147483645;top:${topOffset + 4}px;right:${rightOffset + 2}px;-webkit-app-region:no-drag`;
  const floatingRoot = floating.attachShadow({ mode: "open" });
  floatingRoot.innerHTML = `<style>
    button{all:unset;box-sizing:border-box;width:34px;height:34px;border-radius:10px;display:grid;place-items:center;cursor:pointer;
      background:var(--hg-panel-bg,#fff);color:var(--hg-panel-color,#1f1f1f);box-shadow:var(--hg-panel-shadow,0 0 0 1px rgba(17,24,39,.1))}
    button:hover{filter:brightness(.96)} button[aria-expanded=true]{outline:2px solid color-mix(in srgb,currentColor 30%,transparent)}
  </style><button type="button" aria-label="Agent Companion" title="Agent Companion  ${toggleHint}" aria-expanded="false">${icon}</button>`;
  const floatingButton = floatingRoot.querySelector("button");
  document.documentElement.append(floating);

  const setHostVar = (name, value) => {
    if (!value || host.style.getPropertyValue(name) === value) return;
    if (!hostStyles.has(name)) hostStyles.set(name, { value: host.style.getPropertyValue(name), priority: host.style.getPropertyPriority(name) });
    host.style.setProperty(name, value);
  };

  const syncTheme = () => {
    if (disposed || !window?.getComputedStyle) return;
    const html = document.documentElement;
    const root = window.getComputedStyle(html);
    const token = (name) => root.getPropertyValue(name).trim();
    const themeAttr = (html.getAttribute("data-theme") || html.dataset?.theme || "").toLowerCase();
    const dark = html.classList.contains("dark") || themeAttr === "dark" || root.colorScheme === "dark"
      ? true
      : html.classList.contains("light") || themeAttr === "light" || root.colorScheme === "light"
        ? false
        : Boolean(window.matchMedia?.("(prefers-color-scheme: dark)").matches);
    const custom = typeof readTheme === "function" ? (readTheme({ document, window, dark, token }) ?? {}) : {};
    const bg = custom.bg || (dark ? "#1e1f22" : "#fff");
    const fg = custom.fg || (dark ? "#e8e8ea" : "#1f1f1f");
    const muted = custom.muted || (dark ? "#9aa0a6" : "#656c76");
    const border = custom.border || (dark ? "rgba(255,255,255,.12)" : "rgba(17,24,39,.09)");
    const focus = custom.focus || "#3a83f7";
    const font = custom.font || window.getComputedStyle(document.body)?.fontFamily || "system-ui, -apple-system, sans-serif";
    const radius = custom.radius || "14px";
    const shadow = custom.shadow || `0 0 0 1px ${border}`;
    const cardSurface = custom.cardSurface || `color-mix(in srgb, ${bg} ${dark ? "94%" : "92%"}, transparent)`;
    const railSurface = custom.surface || bg;
    if (surface) host.dataset.surface = surface;
    setHostVar("--hg-panel-bg", bg);
    setHostVar("--hg-panel-color", fg);
    setHostVar("--hg-panel-radius", radius);
    setHostVar("--hg-panel-shadow", shadow);
    setHostVar("--hg-header-bg", "transparent");
    setHostVar("--hg-header-color", muted);
    setHostVar("--hg-divider", border);
    setHostVar("--hg-font-family", font);
    setHostVar("--hg-card-bg", cardSurface);
    setHostVar("--cc-card-bg", bg);
    setHostVar("--cc-card-surface", cardSurface);
    setHostVar("--cc-card-fg", fg);
    setHostVar("--cc-card-fg-muted", muted);
    setHostVar("--cc-card-border", border);
    setHostVar("--cc-card-focus", focus);
    setHostVar("--cc-card-radius", radius);
    setHostVar("--cc-card-shadow", shadow);
    setHostVar("--cc-card-font", font);
    setHostVar("--cc-card-gap", surface === "unified" ? "0px" : "12px");
    if (custom.variables && typeof custom.variables === "object") {
      for (const [name, value] of Object.entries(custom.variables)) {
        if (typeof value === "string" && value) setHostVar(name, value);
      }
    }
    const scheme = dark ? "dark" : "light";
    setHostVar("color-scheme", scheme);
    if (rail.style.colorScheme !== scheme) rail.style.colorScheme = scheme;
    if (floating.style.colorScheme !== scheme) floating.style.colorScheme = scheme;
    backdrop.style.setProperty("--hg-rail-bg", `color-mix(in srgb, ${railSurface} ${dark ? "54%" : "48%"}, transparent)`);
    for (const name of ["--hg-panel-bg", "--hg-panel-color", "--hg-panel-radius", "--hg-panel-shadow"]) {
      rail.style.setProperty(name, host.style.getPropertyValue(name));
      floating.style.setProperty(name, host.style.getPropertyValue(name));
    }
  };

  const syncLayout = () => {
    if (disposed) return;
    const anchor = typeof resolveAnchor === "function" ? resolveAnchor({ document, window }) : null;
    entryTier = anchor?.tier || "floating";
    floating.hidden = disposed || Boolean(anchor?.anchored) || !(cardsAvailable || hasSettings);
    floatingButton.setAttribute("aria-expanded", String(open));
    const top = Number.isFinite(anchor?.top) ? anchor.top : topOffset;
    const right = Number.isFinite(anchor?.right) ? anchor.right : rightOffset;
    rail.style.top = `${top}px`;
    rail.style.right = `${right}px`;
    rail.style.maxHeight = `calc(100vh - ${top + 16}px)`;
    backdrop.style.top = `${top}px`;
    backdrop.style.right = `${right}px`;
    backdrop.style.height = `calc(100vh - ${top + 16}px)`;
    rail.hidden = !open;
    backdrop.hidden = !open;
  };

  const setOpen = (next) => {
    if (disposed) return false;
    const desired = Boolean(next) && (cardsAvailable || hasSettings);
    if (desired === open) return open;
    open = desired;
    syncTheme();
    timed("full", syncLayout);
    notifyVisibility(open, open ? "popover" : "closed");
    return open;
  };

  const onFloatingClick = () => { setOpen(!open); };
  const onKeyDown = (event) => {
    if (disposed) return;
    if (isToggleShortcut(event)) {
      event.preventDefault();
      setOpen(!open);
    }
  };
  const onResize = () => { timed("geometry", syncLayout); };

  floatingButton.addEventListener("click", onFloatingClick);
  window?.addEventListener?.("keydown", onKeyDown, true);
  window?.addEventListener?.("resize", onResize);

  syncTheme();
  syncLayout();
  notifyVisibility(false, "initial");

  return {
    setOpen,
    isOpen: () => open,
    syncTheme,
    syncLayout,
    elements: Object.freeze({ rail, backdrop, floating }),
    setPlacement(next) {
      placement = next ?? placement;
      syncLayout();
    },
    setHasCards(next) {
      cardsAvailable = Boolean(next);
      if (!cardsAvailable && !hasSettings && open) setOpen(false);
      else syncLayout();
    },
    isPlaced: () => !disposed && host.isConnected,
    getDiagnostics: () => ({
      mode: "standalone-button",
      open,
      entry: entryTier,
      disposed
    }),
    dispose() {
      if (disposed) return;
      disposed = true;
      open = false;
      floatingButton.removeEventListener("click", onFloatingClick);
      window?.removeEventListener?.("keydown", onKeyDown, true);
      window?.removeEventListener?.("resize", onResize);
      for (const [name, original] of hostStyles) {
        if (original.value) host.style.setProperty(name, original.value, original.priority);
        else host.style.removeProperty(name);
      }
      hostStyles.clear();
      if (surface && host.dataset.surface === surface) delete host.dataset.surface;
      rail.remove();
      backdrop.remove();
      floating.remove();
    }
  };
}
