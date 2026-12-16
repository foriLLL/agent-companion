import { createNativePanelExclusivity, createNativePanelSlot } from "./native-panel-slot.mjs";

/**
 * 通用浮动抽屉布局底座（供非 Summary 嵌入式宿主复用，如 T3 Code 或自定义宿主适配器）。
 *
 * 职责：
 * - 自有 Shadow DOM 悬浮入口按钮（无原生标题栏锚点时始终可用），支持可选原生锚点回调（resolveAnchor）；
 * - 固定右侧毛玻璃背板 + 抽屉容器（rail），绑定 ⌥⌘J / Ctrl+Alt+J 开关快捷键；
 * - 可选原生侧面板槽位（nativePanel，契约见 native-panel-slot.mjs）：找到槽位时抽屉就是原生槽位里的「另一个面板」——
 *   与原生面板同位、同宽、同层级、复用原生表面样式并经宿主 CSS 变量让位，与原生面板互斥；
 *   找不到槽位时退回右上角浮动抽屉，互斥照常生效；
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
  measure = null,
  // 宿主原生侧面板（NativePanelProvider，见 native-panel-slot.mjs）；缺省时只是浮动抽屉。
  nativePanel = null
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
  // 当前放置：原生槽位（slotted 为槽位几何）或浮动抽屉（null）；modalCap 为宿主模态弹窗压低后的层级上限。
  let slotted = null;
  let nativeSurface = "";
  let modalCap = null;
  const surfaceVerdicts = new Map();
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
  const FLOATING_RAIL = Object.freeze({ width: `min(${panelWidth}px, calc(100vw - 16px))`, padding: "6px 10px 12px", background: "transparent" });
  const TOP_LAYERS = Object.freeze({ backdrop: 2147483644, floating: 2147483645, rail: 2147483646 });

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
    // 原生槽位且复用了原生面板的表面 class：卡片外框透明、无描边，透出宿主自己的面板表面（毛玻璃、描边、圆角）。
    const native = Boolean(slotted && nativeSurface);
    const cardSurface = native ? "transparent" : custom.cardSurface || `color-mix(in srgb, ${bg} ${dark ? "94%" : "92%"}, transparent)`;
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
    setHostVar("--cc-card-radius", native ? "0px" : radius);
    setHostVar("--cc-card-shadow", native ? "none" : shadow);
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

  const applyLayers = () => {
    const cap = modalCap;
    if (slotted) {
      // 槽位：与原生面板同一层级（宿主菜单、弹窗照常盖在上面）；宿主模态弹窗更低时再压到它之下。
      rail.style.zIndex = String(cap === null ? slotted.layer : Math.max(0, Math.min(slotted.layer, cap)));
      floating.style.zIndex = cap === null ? String(TOP_LAYERS.floating) : (cap > 1 ? String(cap - 1) : "auto");
      backdrop.style.zIndex = "0";
      return;
    }
    if (cap === null) {
      backdrop.style.zIndex = String(TOP_LAYERS.backdrop);
      floating.style.zIndex = String(TOP_LAYERS.floating);
      rail.style.zIndex = String(TOP_LAYERS.rail);
    } else {
      rail.style.zIndex = cap > 0 ? String(cap) : "auto";
      floating.style.zIndex = cap > 1 ? String(cap - 1) : (cap > 0 ? "1" : "auto");
      backdrop.style.zIndex = cap > 2 ? String(cap - 2) : "0";
    }
  };

  // 复用原生面板表面的 class：只在实测生效（背景不透明）时采用，否则退回卡片自己的主题表面。结论按 class 缓存。
  const applyNativeSurface = (className) => {
    let verdict = className ? surfaceVerdicts.get(className) : false;
    if (className && verdict === undefined) {
      rail.className = className;
      rail.style.background = "";
      const background = window?.getComputedStyle?.(rail)?.backgroundColor ?? "";
      verdict = Boolean(background) && background !== "transparent" && background !== "rgba(0, 0, 0, 0)";
      surfaceVerdicts.set(className, verdict);
    }
    const next = verdict ? className : "";
    if (rail.className !== next) rail.className = next;
    rail.style.background = next ? "" : FLOATING_RAIL.background;
    if (next !== nativeSurface) {
      nativeSurface = next;
      return true;
    }
    return false;
  };

  const placeInSlot = (placed) => {
    rail.style.top = `${placed.top}px`;
    rail.style.right = `${placed.right}px`;
    rail.style.width = `${placed.width}px`;
    rail.style.maxHeight = `${placed.maxHeight}px`;
    rail.style.padding = "0";
    rail.dataset.slot = "native";
    backdrop.hidden = true;
    return applyNativeSurface(placed.surfaceClass);
  };

  const placeFloating = (anchor) => {
    const top = Number.isFinite(anchor?.top) ? anchor.top : topOffset;
    const right = Number.isFinite(anchor?.right) ? anchor.right : rightOffset;
    rail.style.top = `${top}px`;
    rail.style.right = `${right}px`;
    rail.style.width = FLOATING_RAIL.width;
    rail.style.maxHeight = `calc(100vh - ${top + 16}px)`;
    rail.style.padding = FLOATING_RAIL.padding;
    rail.dataset.slot = "floating";
    backdrop.style.top = `${top}px`;
    backdrop.style.right = `${right}px`;
    backdrop.style.height = `calc(100vh - ${top + 16}px)`;
    backdrop.hidden = !open;
    return applyNativeSurface("");
  };

  const syncLayout = () => {
    if (disposed) return;
    const anchor = typeof resolveAnchor === "function" ? resolveAnchor({ document, window }) : null;
    entryTier = anchor?.tier || "floating";
    floating.hidden = disposed || Boolean(anchor?.anchored) || !(cardsAvailable || hasSettings);
    floatingButton.setAttribute("aria-expanded", String(open));
    // 只在打开时找槽位：关闭期间不观察、不让位，也不读任何几何。
    let placed = null;
    if (open && slot) placed = slot.place();
    else slot?.release();
    const wasSlotted = Boolean(slotted);
    slotted = placed;
    const surfaceChanged = placed ? placeInSlot(placed) : placeFloating(anchor);
    applyLayers();
    rail.hidden = !open;
    if (surfaceChanged || wasSlotted !== Boolean(slotted)) syncTheme();
  };

  const setOpen = (next, reason = null) => {
    if (disposed) return false;
    const desired = Boolean(next) && (cardsAvailable || hasSettings);
    if (desired === open) return open;
    // 互斥：开之前用宿主自己的开关关掉原生面板；关时撤销确认窗口。
    if (desired) exclusivity?.beforeCompanionOpen();
    else exclusivity?.cancel();
    open = desired;
    syncTheme();
    timed("full", syncLayout);
    notifyVisibility(open, open ? (slotted ? "native-slot" : "popover") : (reason ?? "closed"));
    return open;
  };

  const slot = typeof nativePanel?.findSlot === "function"
    ? createNativePanelSlot({
      document,
      findSlot: () => nativePanel.findSlot(),
      onGeometryChange: () => { timed("geometry", syncLayout); },
      onError: reportError
    })
    : null;
  const exclusivity = typeof nativePanel?.isNativeOpen === "function"
    ? createNativePanelExclusivity({
      isCompanionOpen: () => open,
      isNativeOpen: () => nativePanel.isNativeOpen(),
      closeNative: typeof nativePanel.closeNative === "function" ? () => nativePanel.closeNative() : null,
      isNativeToggleEvent: typeof nativePanel.isNativeToggleEvent === "function" ? (event) => nativePanel.isNativeToggleEvent(event) : null,
      eventTarget: document,
      // 原生面板被打开（或拒绝关闭）：Companion 让位收起。
      onYield: () => { setOpen(false, "native-panel"); },
      onError: reportError,
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      clearTimer: (id) => window.clearTimeout(id)
    })
    : null;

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
    // 宿主 DOM 变动后由适配器调用：原生面板被外部打开时 Companion 让位。返回是否让位。
    syncNative: () => exclusivity?.sync() ?? false,
    // 宿主模态弹窗的层级上限（null 为没有弹窗）：抽屉与入口压到弹窗之下。
    setModalCap(cap) {
      modalCap = Number.isFinite(cap) ? cap : null;
      applyLayers();
    },
    isSlotted: () => Boolean(slotted),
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
      disposed,
      panel: {
        surface: slotted ? (nativeSurface ? "native" : "theme") : "floating",
        ...(slot ? slot.diagnostics() : { slot: null }),
        exclusivity: exclusivity?.diagnostics() ?? null
      }
    }),
    dispose() {
      if (disposed) return;
      disposed = true;
      open = false;
      exclusivity?.dispose();
      slot?.dispose();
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
