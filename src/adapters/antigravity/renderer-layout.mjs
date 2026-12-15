/**
 * Antigravity 布局适配器：卡片区做成和原生 Overview 一样的标题栏面板，并按同一套断点逻辑让位。
 *
 * 入口按稳定程度分三级：
 * 1. 会话页标题栏里 Overview 开关（`data-testid="toggle-overview-panel"`）左侧插一个同款按钮，样式抄它的 class；
 * 2. 找不到 Overview 开关（新建会话、首页等）时，退到右上角标题栏最右侧的原生图标按钮（如 `⋮`）左侧；
 * 3. 标题栏完全无锚点时，右上角显示自有的悬浮按钮（避开右下角发送按钮与输入框）。
 * 各级都能用 ⌥⌘J 开关。
 *
 * 让位按 Antigravity 原生 Overview Panel 的三档断点（`large` / `medium` / `small` + 12px 迟滞）与三级实测方式执行：
 * 1. `native`：覆盖原生 `--overview-panel-reserve` / `--overview-panel-gutter-reserve`，复用宿主原生 500ms expo-out 过渡；
 * 2. `pad`：原生变量不再被消费时，在 `medium` 档给对话容器加 `padding-right` 让位；
 * 3. `clamp`：留白不生效时，直接限制对话容器 `max-width`；
 * 全部不可用或处于 `small` 档时，退回叠在对话上方的毛玻璃浮层。只增删 `data-companion-*` 属性与自有样式表，不改写原生 `style`/`class`。
 */
export function createAntigravityAdapter({ host, placement = "standalone-button", onVisibilityChange, onError, hasCards = true, hasSettings = false } = {}) {
  if (!host?.shadowRoot) throw new TypeError("Antigravity adapter requires a host with an open ShadowRoot");
  // 常量放在函数内：冒烟测试用 toString 注入函数本体。
  const RAIL_ID = "agent-companion-rail";
  const ENTRY_MARK = "data-agent-companion-entry";
  const OVERVIEW_SELECTOR = '[data-testid="toggle-overview-panel"]';
  const OVERVIEW_HOST_SELECTOR = '[data-testid="overview-panel-host"]';
  const OVERVIEW_PANEL_SELECTOR = '[data-testid="overview-panel"], [data-testid="battle-overview-dropdown"]';
  const ROUTE_ID = /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i;
  const CLIP_OVERFLOW = new Set(["hidden", "clip", "scroll", "auto"]);
  const REPLACED_TAGS = new Set(["IFRAME", "WEBVIEW", "CANVAS", "VIDEO", "IMG", "OBJECT", "EMBED"]);
  // 纯涂色/装饰过渡不影响几何布局，忽略它们避免悬停变色或圆角微调反复唤醒帧追踪；
  // 其它过渡（含 width / flex / grid / transform / inline-size / margin-inline-* / --* 自定义属性）一律跟踪。
  const PAINT_ONLY_TRANSITIONS = new Set([
    "color", "background-color", "border-color", "border-top-color", "border-right-color",
    "border-bottom-color", "border-left-color", "border-block-start-color", "border-block-end-color",
    "border-inline-start-color", "border-inline-end-color", "border-radius",
    "outline-color", "outline-width", "outline-offset", "text-decoration-color", "text-underline-offset",
    "letter-spacing", "caret-color", "fill", "stroke", "box-shadow", "text-shadow", "filter", "backdrop-filter"
  ]);
  // 弹层打开时只监听常见结构与分栏状态属性白名单，避免任意无关 data-*/aria-* 写入唤醒全页重排。
  const OPEN_MUTATION_OPTIONS = {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      "class", "style", "hidden", "inert",
      "data-state", "data-open", "data-closed", "data-collapsed",
      "data-panel-size", "data-panel-group-direction", "data-orientation", "data-side",
      "data-ending-style", "aria-hidden", "aria-expanded", "aria-pressed", "aria-modal", "open", "role"
    ]
  };
  // 弹层关闭时只监听模态框语义属性（打开 / 关闭对话框），不监听全页样式属性，避免流式输出期间频繁触发重检。
  const IDLE_MUTATION_OPTIONS = { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-modal", "open", "role"] };
  // 弹层关闭、入口稳定时的重检节流；对话正文流式输出（对话容器内部的增删）最多每 SLOW_CHECK_MS 兜底一次。
  const IDLE_CHECK_MS = 500;
  const SLOW_CHECK_MS = 1000;
  const MOTION_BURST_MS = 450;
  const MOTION_SETTLE_MS = 240;
  const MAX_TRACK_MS = 2500;
  const MAX_LAYOUT_OBSERVED = 64;
  const CAPTURE_PASSIVE = { capture: true, passive: true };
  const PANEL_WIDTH = 380;
  // 与 Antigravity 原生 Overview Panel（cEd）一致的断点迟滞（12px）与默认正文宽度（48rem）。
  const BREAKPOINT_HYSTERESIS = 12;
  const DEFAULT_CONVERSATION_REM = 48;
  // 标题栏按钮正常态与选中态的 class（Antigravity 的 HeaderButtonIcon：选中时换成 secondary 底色）。
  const NORMAL_CLASSES = ["bg-transparent", "text-secondary-foreground"];
  const SELECTED_CLASSES = ["bg-secondary", "text-foreground"];
  // 与 Codex 共用同一枚 16px 线框图标，线宽对齐顶栏原生图标。
  const ICON = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1.4"/><rect x="2.25" y="9" width="4.75" height="4.75" rx="1.4"/><rect x="9" y="9" width="4.75" height="4.75" rx="1.4"/>'
    + '<path d="M11.4 1.9c.2 1.55.8 2.15 2.35 2.35-1.55.2-2.15.8-2.35 2.35-.2-1.55-.8-2.15-2.35-2.35 1.55-.2 2.15-.8 2.35-2.35Z"/></svg>';
  const document = host.ownerDocument;
  const window = document.defaultView;
  const { MutationObserver } = window;
  const isMac = /mac|darwin/i.test(String(window.navigator?.userAgentData?.platform ?? window.navigator?.platform ?? ""));
  const TOGGLE_HINT = isMac ? "⌥⌘J" : "Ctrl+Alt+J";
  const isToggleShortcut = (event) => event.code === "KeyJ" && event.altKey && !event.shiftKey
    && (isMac ? (event.metaKey && !event.ctrlKey) : (event.ctrlKey && !event.metaKey));
  const reportError = (error) => { try { onError?.(error); } catch {} };
  let disposed = false;
  let open = false;
  let anchor = null;
  let frame = 0;
  let throttleTimer = 0;
  let lastEntryCheck = 0;
  let lastVisibility = null;
  const hostStyles = new Map();
  const nativeAttributes = new Map();
  const markNative = (node, name, value) => {
    let originals = nativeAttributes.get(node);
    if (!originals) nativeAttributes.set(node, originals = new Map());
    if (!originals.has(name)) originals.set(name, node.getAttribute(name));
    node.setAttribute(name, value);
  };
  const restoreNativeAttribute = (node, name) => {
    const originals = nativeAttributes.get(node);
    if (!originals?.has(name)) return;
    const value = originals.get(name);
    if (value === null) node.removeAttribute(name);
    else node.setAttribute(name, value);
    originals.delete(name);
    if (!originals.size) nativeAttributes.delete(node);
  };
  const dockStyle = document.createElement("style");
  dockStyle.id = `${RAIL_ID}-dock-style`;
  const probeStyle = document.createElement("style");
  probeStyle.id = `${RAIL_ID}-dock-probe`;

  const notifyVisibility = (visible, reason) => {
    if (lastVisibility?.visible === visible && lastVisibility?.reason === reason) return;
    lastVisibility = { visible, reason, placement };
    try { onVisibilityChange?.({ ...lastVisibility }); } catch (error) { reportError(error); }
  };

  // ---------- 弹层与羽化毛玻璃背板 ----------
  // 背板作为独立兄弟层放在弹层下方，用渐变遮罩把左/上下边缘平滑羽化，避免毛玻璃切出一条生硬的竖线。
  const backdrop = document.createElement("div");
  backdrop.id = `${RAIL_ID}-backdrop`;
  backdrop.hidden = true;
  backdrop.setAttribute("aria-hidden", "true");
  backdrop.style.cssText = [
    "position:fixed", "z-index:2147483644", "pointer-events:none", "box-sizing:border-box",
    "background:var(--hg-rail-bg, rgba(255,255,255,.48))",
    "backdrop-filter:blur(14px) saturate(1.4)", "-webkit-backdrop-filter:blur(14px) saturate(1.4)",
    "mask-image:linear-gradient(to right, transparent 0px, rgba(0,0,0,.4) 22px, #000 50px), linear-gradient(to bottom, transparent 0px, #000 18px, #000 calc(100% - 18px), transparent 100%)",
    "-webkit-mask-image:linear-gradient(to right, transparent 0px, rgba(0,0,0,.4) 22px, #000 50px), linear-gradient(to bottom, transparent 0px, #000 18px, #000 calc(100% - 18px), transparent 100%)",
    "mask-composite:intersect", "-webkit-mask-composite:source-in"
  ].join(";");
  document.documentElement.append(backdrop);

  const rail = document.createElement("div");
  rail.id = RAIL_ID;
  rail.hidden = true;
  rail.setAttribute("data-agent-companion-scroller", "true");
  rail.setAttribute("role", "dialog");
  rail.setAttribute("aria-label", "Agent Companion");
  rail.style.cssText = [
    "position:fixed", "z-index:2147483646", "top:48px", "right:12px", "box-sizing:border-box",
    `width:min(${PANEL_WIDTH}px, calc(100vw - 16px))`, "max-height:calc(100vh - 64px)", "overflow:auto",
    "overscroll-behavior:contain", "scrollbar-width:none", "padding:6px 10px 12px", "background:transparent",
    "color:var(--hg-panel-color, #1f1f1f)", "-webkit-app-region:no-drag"
  ].join(";");
  rail.append(host);
  document.documentElement.append(rail);

  // ---------- 悬浮入口（找不到标题栏锚点时，放在右上角避开底部输入框与发送按钮） ----------
  const floating = document.createElement("div");
  floating.id = "agent-companion-entry";
  floating.hidden = true;
  floating.style.cssText = "position:fixed;z-index:2147483645;top:52px;right:16px;-webkit-app-region:no-drag";
  const floatingRoot = floating.attachShadow({ mode: "open" });
  floatingRoot.innerHTML = `<style>
    button{all:unset;box-sizing:border-box;width:34px;height:34px;border-radius:10px;display:grid;place-items:center;cursor:pointer;
      background:var(--hg-panel-bg,#fff);color:var(--hg-panel-color,#1f1f1f);box-shadow:var(--hg-panel-shadow)}
    button:hover{filter:brightness(.96)} button[aria-expanded=true]{outline:2px solid color-mix(in srgb,currentColor 30%,transparent)}
  </style><button type="button" aria-label="Agent Companion" title="Agent Companion  ${TOGGLE_HINT}" aria-expanded="false">${ICON}</button>`;
  const floatingButton = floatingRoot.querySelector("button");
  document.documentElement.append(floating);

  // ---------- 主题：读 Antigravity 的设计变量 ----------
  const setHostVariable = (name, value) => {
    if (!value || host.style.getPropertyValue(name) === value) return;
    if (!hostStyles.has(name)) hostStyles.set(name, { value: host.style.getPropertyValue(name), priority: host.style.getPropertyPriority(name) });
    host.style.setProperty(name, value);
  };
  const syncStyles = () => {
    const root = window.getComputedStyle(document.documentElement);
    const token = (name) => root.getPropertyValue(name).trim();
    const colorToken = (name) => {
      const value = token(name);
      return value && (!window.CSS?.supports || window.CSS.supports("color", value)) ? value : "";
    };
    const html = document.documentElement;
    const themeAttr = (html.getAttribute("data-theme") || html.dataset?.theme || "").toLowerCase();
    const dark = html.classList.contains("dark") || themeAttr === "dark" || root.colorScheme === "dark"
      ? true
      : html.classList.contains("light") || themeAttr === "light" || root.colorScheme === "light"
        ? false
        : Boolean(window.matchMedia?.("(prefers-color-scheme: dark)").matches);
    const bg = colorToken("--card") || colorToken("--popover") || colorToken("--background") || (dark ? "#1e1f22" : "#fff");
    const surface = colorToken("--background") || bg;
    const fg = colorToken("--card-foreground") || colorToken("--foreground") || (dark ? "#e8e8ea" : "#1f1f1f");
    const muted = colorToken("--muted-foreground") || (dark ? "#9aa0a6" : "#656c76");
    const border = colorToken("--border") || (dark ? "rgba(255,255,255,.12)" : "rgba(17,24,39,.09)");
    const borderStrong = `color-mix(in srgb, ${fg} ${dark ? "16%" : "15%"}, transparent)`;
    const inputBg = `color-mix(in srgb, ${fg} ${dark ? "4.5%" : "3.5%"}, transparent)`;
    const focus = colorToken("--ring") || "#3a83f7";
    const hover = `color-mix(in srgb, ${fg} ${dark ? "6%" : "4.5%"}, transparent)`;
    const active = `color-mix(in srgb, ${fg} ${dark ? "10%" : "8%"}, transparent)`;
    const barTrack = `color-mix(in srgb, ${fg} ${dark ? "11%" : "8%"}, transparent)`;
    const barFill = dark ? "#d4d8e1" : "#2c313a";
    const accent = dark ? "#60a5fa" : "#2563eb";
    const warn = dark ? "#f09c42" : "#9f4f0c";
    const danger = dark ? "#f06d67" : "#c42b25";
    const ok = dark ? "#46b984" : "#238559";
    const font = window.getComputedStyle(document.body).fontFamily || "system-ui, -apple-system, sans-serif";
    const radius = "14px";
    const shadow = `0 0 0 1px ${border}`;
    const cardSurface = `color-mix(in srgb, ${bg} ${dark ? "94%" : "92%"}, transparent)`;
    host.dataset.surface = "unified";
    setHostVariable("--hg-panel-bg", bg);
    setHostVariable("--hg-panel-color", fg);
    setHostVariable("--hg-panel-radius", radius);
    // 毛玻璃底板上的统一容器只要一圈细边，避免多层投影显得脏。
    setHostVariable("--hg-panel-shadow", shadow);
    setHostVariable("--hg-header-bg", "transparent");
    setHostVariable("--hg-header-color", muted);
    setHostVariable("--hg-divider", border);
    setHostVariable("--hg-font-family", font);
    setHostVariable("--hg-font-weight", "400");
    setHostVariable("--cc-card-bg", bg);
    setHostVariable("--cc-card-surface", cardSurface);
    setHostVariable("--hg-card-bg", cardSurface);
    setHostVariable("--cc-card-fg", fg);
    setHostVariable("--cc-card-fg-muted", muted);
    setHostVariable("--cc-card-fg-secondary", `color-mix(in srgb, ${fg} 65%, transparent)`);
    setHostVariable("--cc-card-border", border);
    setHostVariable("--cc-card-border-strong", borderStrong);
    setHostVariable("--cc-card-input-bg", inputBg);
    setHostVariable("--cc-card-radius", radius);
    setHostVariable("--cc-card-row-radius", "8px");
    setHostVariable("--cc-card-shadow", shadow);
    setHostVariable("--cc-card-font", font);
    setHostVariable("--cc-card-hover", hover);
    setHostVariable("--cc-card-active", active);
    setHostVariable("--cc-card-focus", focus);
    setHostVariable("--cc-card-accent", accent);
    setHostVariable("--cc-card-gap", "0px");
    setHostVariable("--cc-section-title-size", "11.5px");
    setHostVariable("--cc-section-title-weight", "500");
    setHostVariable("--cc-section-title-color", muted);
    setHostVariable("--cc-bar-track", barTrack);
    setHostVariable("--cc-bar-fill", barFill);
    setHostVariable("--cc-warn", warn);
    setHostVariable("--cc-danger", danger);
    setHostVariable("--cc-ok", ok);
    const scheme = dark ? "dark" : "light";
    setHostVariable("color-scheme", scheme);
    if (rail.style.colorScheme !== scheme) rail.style.colorScheme = scheme;
    if (floating.style.colorScheme !== scheme) floating.style.colorScheme = scheme;
    // 弹层与羽化背板的外观跟着主题变化（它们在 host 外面，读不到 host 上的变量）。
    backdrop.style.setProperty("--hg-rail-bg", `color-mix(in srgb, ${surface} ${dark ? "54%" : "48%"}, transparent)`);
    for (const name of ["--hg-panel-bg", "--hg-panel-color", "--hg-panel-radius", "--hg-panel-shadow"]) {
      rail.style.setProperty(name, host.style.getPropertyValue(name));
      floating.style.setProperty(name, host.style.getPropertyValue(name));
    }
    syncEntryColors();
  };

  const setStyle = (node, property, value) => {
    if (node.style[property] !== value) node.style[property] = value;
  };
  const isOwnNode = (node) => {
    if (!node) return false;
    if (node === rail || node === backdrop || node === floating || node === dockStyle || node === probeStyle) return true;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el) return false;
    return rail.contains(el) || floating.contains(el) || el.hasAttribute?.(ENTRY_MARK)
      || Boolean(el.closest?.(`[${ENTRY_MARK}]`))
      || (typeof el.id === "string" && el.id.startsWith("agent-companion"));
  };
  const colorAlpha = (value) => {
    if (!value || value === "transparent" || value === "none") return 0;
    const slash = /\/\s*([\d.]+)(%?)\s*\)$/.exec(value);
    if (slash) {
      const num = Number.parseFloat(slash[1]);
      return Number.isFinite(num) ? (slash[2] ? num / 100 : num) : 0;
    }
    const rgba = /^(?:rgba|hsla)\([^,]+,[^,]+,[^,]+,\s*([\d.]+)(%?)\s*\)$/i.exec(value);
    if (rgba) {
      const num = Number.parseFloat(rgba[1]);
      return Number.isFinite(num) ? (rgba[2] ? num / 100 : num) : 0;
    }
    return /^(?:rgb|hsl|hwb|lab|lch|oklab|oklch|color)\(/i.test(value) ? 1 : 0;
  };
  // 宿主模态弹窗（如 Confirm Undo、确认框等）出现时：
  // 1) 通过 elementsFromPoint 实测全屏半透明遮罩 + 语义选择器定位弹窗与遮罩；
  // 2) 先将 rail / backdrop 退让到遮罩 z-index 之下并当场用 elementsFromPoint 实测是否已被原生遮罩覆盖；
  // 3) 若宿主根容器带 isolation:isolate / 层叠上下文隔离导致原生遮罩盖不过来，退到圆角兜底蒙层并透传点击。
  const BACKDROP_TOP_LAYER = "2147483644";
  const FLOATING_TOP_LAYER = "2147483645";
  const RAIL_TOP_LAYER = "2147483646";
  const MODAL_SELECTOR = '[aria-modal="true"], [role="alertdialog"], dialog[open], [data-radix-dialog-overlay], [data-base-ui-backdrop]';
  let modalYielded = false;
  let modalScrimFallback = false;
  const effectiveRootZIndex = (el) => {
    let outer = null;
    for (let cur = el; cur && cur !== document.documentElement; cur = cur.parentElement) {
      const z = Number.parseInt(window.getComputedStyle(cur).zIndex, 10);
      if (Number.isFinite(z) && z > 0) outer = z;
    }
    return outer;
  };
  const isVisibleElement = (el) => {
    if (!el || isOwnNode(el)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    if (Number.parseFloat(style.opacity) <= 0 && style.pointerEvents === "none") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const isFullscreenBackdrop = (el) => {
    if (!isVisibleElement(el)) return false;
    const style = window.getComputedStyle(el);
    if (style.position !== "fixed" && !(style.position === "absolute" && style.zIndex !== "auto")) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < window.innerWidth * 0.85 || rect.height < window.innerHeight * 0.85) return false;
    const opacity = Number.parseFloat(style.opacity);
    const alpha = colorAlpha(style.backgroundColor) * (Number.isFinite(opacity) ? opacity : 1);
    return (alpha >= 0.04 && alpha < 0.92)
      || Boolean(style.backdropFilter && style.backdropFilter !== "none")
      || Boolean(style.webkitBackdropFilter && style.webkitBackdropFilter !== "none")
      || Boolean(el.matches?.('[role="dialog"], [role="alertdialog"]') || el.querySelector?.('[role="dialog"], [role="alertdialog"]'));
  };
  const readScrimColor = (el) => {
    if (!el) return "rgba(0, 0, 0, 0.22)";
    const style = window.getComputedStyle(el);
    const bg = style.backgroundColor;
    const rawAlpha = colorAlpha(bg);
    const opacity = Number.parseFloat(style.opacity);
    const effective = rawAlpha * (Number.isFinite(opacity) ? opacity : 1);
    if (rawAlpha >= 0.04 && rawAlpha < 0.92) return bg;
    if (effective >= 0.04 && effective < 0.92) return `color-mix(in srgb, ${bg} ${Math.round(effective * 100)}%, transparent)`;
    return "rgba(0, 0, 0, 0.22)";
  };
  const detectHostModal = () => {
    let found = false;
    let minZ = Infinity;
    let scrimEl = null;
    const consider = (el, asScrim = false) => {
      found = true;
      if (asScrim && !scrimEl) scrimEl = el;
      const z = effectiveRootZIndex(el);
      if (z !== null && z < minZ) minZ = z;
    };
    // 1) 在视口左侧与顶边做多点命中测试：任何覆盖全屏的模态遮罩（无论 DOM 深度或类名）都会在至少两个边缘点命中。
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (w > 200 && h > 200) {
      const counts = new Map();
      for (const [px, py] of [[Math.round(w * 0.12), Math.round(h * 0.5)], [Math.round(w * 0.5), 16], [Math.round(w * 0.12), Math.round(h * 0.85)]]) {
        const seen = new Set();
        for (const el of document.elementsFromPoint(px, py)) {
          if (seen.has(el) || isOwnNode(el) || el === document.body || el === document.documentElement) continue;
          seen.add(el);
          if (isFullscreenBackdrop(el)) counts.set(el, (counts.get(el) ?? 0) + 1);
        }
      }
      for (const [el, hitCount] of counts) {
        if (hitCount >= 2) consider(el, true);
      }
    }
    // 2) 语义选择器（含原生 <dialog open>、aria-modal、alertdialog、Radix/Base UI 遮罩）。
    for (const el of document.querySelectorAll(MODAL_SELECTOR)) {
      if (!isVisibleElement(el) || el.closest?.(OVERVIEW_PANEL_SELECTOR)) continue;
      consider(el, isFullscreenBackdrop(el));
      if (el.previousElementSibling && isFullscreenBackdrop(el.previousElementSibling)) consider(el.previousElementSibling, true);
      if (el.parentElement && isFullscreenBackdrop(el.parentElement)) consider(el.parentElement, true);
    }
    if (!found) return null;
    return {
      modalZ: Number.isFinite(minZ) ? minZ : 0,
      scrimEl,
      scrimBg: readScrimColor(scrimEl)
    };
  };
  const isCoveredByHostScrim = (scrimEl) => {
    if (!scrimEl || rail.hidden) return false;
    const rect = host.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const cx = Math.min(Math.max(0, Math.round(rect.left + rect.width / 2)), Math.max(0, window.innerWidth - 1));
    const cy = Math.min(Math.max(0, Math.round(rect.top + rect.height / 2)), Math.max(0, window.innerHeight - 1));
    // 兜底蒙层期间 rail 带 pointer-events:none；实测命中栈时须临时恢复 auto，避免被 elementsFromPoint 跳过导致下一帧抖动。
    const prevPointer = rail.style.pointerEvents;
    if (prevPointer === "none") rail.style.pointerEvents = "auto";
    try {
      const stack = document.elementsFromPoint(cx, cy);
      const scrimIdx = stack.findIndex((el) => el === scrimEl || scrimEl.contains(el));
      const railIdx = stack.findIndex((el) => el === rail || rail.contains(el));
      return scrimIdx !== -1 && railIdx !== -1 && scrimIdx < railIdx;
    } finally {
      if (prevPointer === "none") rail.style.pointerEvents = prevPointer;
    }
  };
  const clearModalScrim = () => {
    modalScrimFallback = false;
    setStyle(rail, "pointerEvents", "");
    setStyle(backdrop, "opacity", "");
    delete host.dataset.modalScrim;
    host.style.removeProperty("--cc-modal-scrim");
  };
  const syncRailLayer = () => {
    const prevYielded = modalYielded;
    const modal = detectHostModal();
    modalYielded = Boolean(modal);
    if (modalYielded) host.dataset.modalYielded = "true";
    else delete host.dataset.modalYielded;
    if (!modal) {
      setStyle(backdrop, "zIndex", BACKDROP_TOP_LAYER);
      setStyle(floating, "zIndex", FLOATING_TOP_LAYER);
      setStyle(rail, "zIndex", RAIL_TOP_LAYER);
      clearModalScrim();
      if (prevYielded !== modalYielded) notifyHostLayout();
      return;
    }
    const { modalZ, scrimEl, scrimBg } = modal;
    let nextBackdrop = "auto";
    let nextFloating = "auto";
    let nextRail = "auto";
    if (modalZ >= 3) {
      const cap = Math.min(20, modalZ - 1);
      nextRail = String(cap);
      nextFloating = String(Math.max(1, cap - 1));
      nextBackdrop = String(Math.max(0, cap - 2));
    } else if (modalZ === 2) {
      nextRail = "1";
      nextFloating = "1";
      nextBackdrop = "0";
    }
    setStyle(backdrop, "zIndex", nextBackdrop);
    setStyle(floating, "zIndex", nextFloating);
    setStyle(rail, "zIndex", nextRail);
    // 实测原生遮罩是否已经盖到卡片上方；若被宿主 isolation:isolate 等层叠上下文挡住，启用圆角兜底蒙层并透传点击。
    if (!rail.hidden && !isCoveredByHostScrim(scrimEl)) {
      modalScrimFallback = true;
      setStyle(rail, "pointerEvents", "none");
      setStyle(backdrop, "opacity", "0");
      host.dataset.modalScrim = "true";
      host.style.setProperty("--cc-modal-scrim", scrimBg);
    } else {
      clearModalScrim();
    }
    if (prevYielded !== modalYielded) notifyHostLayout();
  };
  const isOpaqueCover = (el) => {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
    if (!REPLACED_TAGS.has(el.tagName) && colorAlpha(style.backgroundColor) < 0.9) return false;
    for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
      if (Number.parseFloat(window.getComputedStyle(node).opacity) < 0.9) return false;
    }
    return true;
  };
  // 计算节点经视口与祖先 overflow 裁剪后的可见矩形；隐藏、零尺寸、透明或被折叠容器裁没时返回 null。
  const visibleRect = (node) => {
    if (!node?.isConnected) return null;
    const style = window.getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || Number.parseFloat(style.opacity) <= 0.01) {
      return null;
    }
    const rect = node.getBoundingClientRect();
    let left = Math.max(0, rect.left);
    let top = Math.max(0, rect.top);
    let right = Math.min(window.innerWidth, rect.right);
    let bottom = Math.min(window.innerHeight, rect.bottom);
    if (right <= left || bottom <= top) return null;
    let fixed = style.position === "fixed";
    for (let parent = node.parentElement; parent && parent !== document.documentElement; parent = parent.parentElement) {
      const parentStyle = window.getComputedStyle(parent);
      if (parentStyle.display === "none" || Number.parseFloat(parentStyle.opacity) <= 0.01) return null;
      if (!fixed) {
        const containClip = /\b(?:paint|strict|content)\b/.test(parentStyle.contain || "")
          || parentStyle.contentVisibility === "auto" || parentStyle.contentVisibility === "hidden";
        const clipX = containClip || CLIP_OVERFLOW.has(parentStyle.overflowX);
        const clipY = containClip || CLIP_OVERFLOW.has(parentStyle.overflowY);
        if (clipX || clipY) {
          const parentRect = parent.getBoundingClientRect();
          if (clipX) {
            left = Math.max(left, parentRect.left);
            right = Math.min(right, parentRect.right);
          }
          if (clipY) {
            top = Math.max(top, parentRect.top);
            bottom = Math.min(bottom, parentRect.bottom);
          }
          if (right <= left || bottom <= top) return null;
        }
        if (parentStyle.position === "fixed") fixed = true;
      }
    }
    return { left, top, right, bottom, width: right - left, height: bottom - top };
  };
  const isPointExposed = (node, x, y, { allowDialogs = false } = {}) => {
    if (typeof document.elementsFromPoint !== "function") return true;
    const allowAncestor = window.getComputedStyle(node).pointerEvents === "none";
    const px = Math.min(Math.max(0, x), Math.max(0, window.innerWidth - 1));
    const py = Math.min(Math.max(0, y), Math.max(0, window.innerHeight - 1));
    for (const el of document.elementsFromPoint(px, py)) {
      if (el === node || node.contains(el) || (allowAncestor && el.contains(node))) return true;
      if (isOwnNode(el)) continue;
      if (el.closest?.('[role="tooltip"]')) continue;
      if (allowDialogs && el.closest?.('[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]')) return true;
      if (isOpaqueCover(el)) return false;
    }
    return false;
  };
  const isAnchorVisible = (button) => {
    const rect = visibleRect(button);
    return Boolean(rect && rect.width >= 1 && rect.height >= 1
      && isPointExposed(button, rect.left + rect.width / 2, rect.top + rect.height / 2, { allowDialogs: true }));
  };
  // 找当前真正可见且未被全屏侧栏盖住的正文对话容器，按稳定程度分三级：
  // 1. [data-cascade-id]（排除侧栏条目）；2. [data-testid="conversation-view"]；3. 输入框所在的半窗以上主面板。
  const isPaneExposed = (node, rect) => {
    const points = [
      [rect.left + rect.width * 0.2, rect.top + rect.height * 0.5],
      [rect.left + rect.width * 0.5, rect.top + rect.height * 0.5],
      [rect.left + rect.width * 0.8, rect.top + rect.height * 0.5],
      [rect.left + rect.width * 0.5, rect.top + rect.height * 0.2],
      [rect.left + rect.width * 0.5, rect.top + rect.height * 0.8]
    ];
    return points.some(([x, y]) => isPointExposed(node, x, y));
  };
  const findComposer = (root = document) => {
    let composer = null;
    let widest = 0;
    for (const node of root.querySelectorAll('textarea, [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]')) {
      if (isOwnNode(node) || node.closest?.("[data-sidebar-row-id]")) continue;
      const rect = visibleRect(node);
      if (rect && rect.height > 0 && rect.width > widest) { composer = node; widest = rect.width; }
    }
    return composer;
  };
  const findVisiblePane = (minWidth) => {
    const currentId = ROUTE_ID.exec(window.location.pathname)?.[1]?.toLowerCase() ?? null;
    const collect = (selector, source) => {
      const candidates = [];
      for (const node of document.querySelectorAll(selector)) {
        if (isOwnNode(node) || node.closest("[data-sidebar-row-id]")) continue;
        const rect = visibleRect(node);
        if (!rect || rect.width < minWidth || rect.height < 1) continue;
        if (!isPaneExposed(node, rect)) continue;
        const id = node.getAttribute("data-cascade-id")?.toLowerCase() ?? "";
        candidates.push({ node, rect, source, current: Boolean(currentId && id === currentId) });
      }
      if (!candidates.length) return null;
      const preferred = candidates.filter((item) => item.current);
      const pool = preferred.length ? preferred : candidates;
      pool.sort((a, b) => (b.rect.width - a.rect.width) || (b.rect.height - a.rect.height));
      return pool[0];
    };
    const byHook = collect("[data-cascade-id]", "cascade-id") ?? collect('[data-testid="conversation-view"]', "conversation-view");
    if (byHook) return byHook;
    const composer = findComposer();
    if (!composer) return null;
    const tall = [];
    for (let node = composer.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      if (isOwnNode(node)) continue;
      const rect = visibleRect(node);
      if (rect && rect.width >= minWidth && rect.height >= window.innerHeight / 2) tall.push({ node, rect });
    }
    const picked = tall.findLast(({ rect }) => rect.top >= 24) ?? tall.findLast(({ rect }) => rect.width < window.innerWidth - 8) ?? tall.at(-1);
    return picked && isPaneExposed(picked.node, picked.rect) ? { node: picked.node, rect: picked.rect, source: "composer", current: false } : null;
  };

  // ---------- 标题栏入口 ----------
  const entries = () => [...document.querySelectorAll(`[${ENTRY_MARK}]`)];
  // 图标颜色与透明度照抄同栏未选中的官方图标，避免比旁边按钮更深。
  const readNativeIconStyle = (button) => {
    const parent = button.parentElement;
    const siblings = parent ? [...parent.querySelectorAll("button")].filter((node) => !node.hasAttribute(ENTRY_MARK) && node.querySelector("svg")) : [];
    const unselected = siblings.find((node) => !node.classList.contains("bg-secondary")
      && node.getAttribute("aria-expanded") !== "true" && node.getAttribute("aria-pressed") !== "true");
    const target = unselected ?? siblings[0];
    if (!target) return { color: "", opacity: "" };
    const icon = target.querySelector("svg");
    const shape = icon?.querySelector("path,rect,circle,line,polyline,polygon");
    const buttonStyle = window.getComputedStyle(target);
    const iconStyle = icon ? window.getComputedStyle(icon) : buttonStyle;
    const shapeStyle = shape ? window.getComputedStyle(shape) : iconStyle;
    const explicitFill = shape?.getAttribute("fill") || icon?.getAttribute("fill");
    const color = [
      shapeStyle.stroke,
      explicitFill && explicitFill !== "none" ? shapeStyle.fill : "",
      iconStyle.color,
      buttonStyle.color
    ].find((value) => value && value !== "none" && value !== "transparent" && value !== "rgba(0, 0, 0, 0)") ?? "";
    const alpha = [buttonStyle.opacity, iconStyle.opacity, shapeStyle.opacity]
      .map((value) => Number.parseFloat(value))
      .filter((value) => Number.isFinite(value))
      .reduce((product, value) => product * value, 1);
    return { color, opacity: alpha < 0.999 ? String(Math.max(0.1, Number(alpha.toFixed(3)))) : "" };
  };
  const syncEntryColors = () => {
    for (const button of entries()) {
      const svg = button.querySelector("svg");
      if (open) {
        if (button.style.color) button.style.removeProperty("color");
        if (svg?.style.opacity) svg.style.removeProperty("opacity");
        continue;
      }
      const { color, opacity } = readNativeIconStyle(button);
      if (color) setStyle(button, "color", color);
      else if (button.style.color) button.style.removeProperty("color");
      if (svg) {
        if (opacity) setStyle(svg, "opacity", opacity);
        else if (svg.style.opacity) svg.style.removeProperty("opacity");
      }
    }
  };
  const setEntriesExpanded = () => {
    const expanded = String(open);
    for (const button of entries()) {
      button.classList.remove(...(open ? NORMAL_CLASSES : SELECTED_CLASSES));
      button.classList.add(...(open ? SELECTED_CLASSES : NORMAL_CLASSES));
      if (button.getAttribute("aria-expanded") !== expanded) button.setAttribute("aria-expanded", expanded);
    }
    syncEntryColors();
    if (floatingButton.getAttribute("aria-expanded") !== expanded) floatingButton.setAttribute("aria-expanded", expanded);
  };
  const makeEntry = (reference, tier) => {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute(ENTRY_MARK, tier);
    button.setAttribute("aria-label", "Agent Companion");
    button.title = `Agent Companion  ${TOGGLE_HINT}`;
    // 尺寸、圆角、悬停色都来自原生按钮；它若正处于选中态，换回普通态的两个 class。
    button.className = reference.className;
    button.classList.remove(...SELECTED_CLASSES);
    button.classList.add(...NORMAL_CLASSES);
    button.style.cssText = "-webkit-app-region:no-drag";
    button.innerHTML = ICON;
    button.addEventListener("click", onEntryClick);
    return button;
  };
  // 第二级锚点：没有可见的 Overview 开关（新建会话、首页、全屏侧栏等）时，找右上角标题栏里最右侧的原生图标按钮（如 ⋮）。
  const findTrailingAnchor = () => {
    const candidates = [...document.querySelectorAll("button")].filter((button) => {
      if (button.hasAttribute(ENTRY_MARK) || !button.querySelector("svg") || button.textContent.trim()) return false;
      if (button.closest('[data-sidebar-row-id], [role="dialog"], [role="menu"]')) return false;
      const box = button.getBoundingClientRect();
      if (box.width < 1 || box.height < 1 || box.width > 48 || box.height > 48 || box.top < 0 || box.bottom > 64 || box.left < window.innerWidth / 2) return false;
      const rect = visibleRect(button);
      if (!rect || rect.width > 48 || rect.height > 48 || rect.top < 0 || rect.bottom > 64 || rect.left < window.innerWidth / 2) return false;
      return isPointExposed(button, rect.left + rect.width / 2, rect.top + rect.height / 2, { allowDialogs: true });
    });
    if (!candidates.length) return null;
    candidates.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
    for (const button of candidates) {
      let slot = button;
      // 按钮被弹窗/提示触发器包了一层单子容器时，向上找到真正的横向 flex 标题栏。
      for (let depth = 0; depth < 2 && slot.parentElement; depth += 1) {
        const display = window.getComputedStyle(slot.parentElement).display;
        if (display === "flex" || display === "inline-flex") return { button, slot };
        if (slot.parentElement.children.length !== 1) break;
        slot = slot.parentElement;
      }
    }
    return null;
  };
  let entryTier = "floating";
  const ensureEntries = () => {
    const overviews = [...document.querySelectorAll(OVERVIEW_SELECTOR)].filter(isAnchorVisible);
    if (overviews.length > 0) {
      // Overview 开关被 React 移除、遮挡或切回会话页时，清理其它层级或孤立入口。
      for (const entry of entries()) {
        if (entry.getAttribute(ENTRY_MARK) !== "overview" || !overviews.includes(entry.nextElementSibling)) entry.remove();
      }
      for (const overview of overviews) {
        if (overview.previousElementSibling?.hasAttribute?.(ENTRY_MARK)) continue;
        overview.before(makeEntry(overview, "overview"));
      }
      entryTier = entries().length > 0 ? "overview-toggle" : "floating";
    } else {
      const trailing = findTrailingAnchor();
      for (const entry of entries()) {
        if (entry.getAttribute(ENTRY_MARK) !== "trailing" || !trailing || entry.nextElementSibling !== trailing.slot) entry.remove();
      }
      if (trailing && !trailing.slot.previousElementSibling?.hasAttribute?.(ENTRY_MARK)) {
        trailing.slot.before(makeEntry(trailing.button, "trailing"));
      }
      entryTier = entries().length > 0 ? "titlebar-trailing" : "floating";
    }
    const anchored = entries().length > 0;
    floating.hidden = disposed || anchored || !(hasCards || hasSettings);
    if (anchor && (!anchor.isConnected || !isAnchorVisible(anchor))) anchor = null;
    setEntriesExpanded();
  };

  // ---------- 对话区让位（与 Antigravity 原生 Overview Panel 一致） ----------
  let dockRoot = null;
  let dockKind = null;
  let dockBase = 0;
  let dockReserve = 0;
  let dockBreakpoint = null;
  let layoutBreakpoint = null;
  let paneSource = null;
  let roomFallbacks = 0;
  let failedRoom = new WeakMap();
  let drivingOverview = false;
  let closingOverviewUntil = 0;
  let nativeOverviewOpen = false;

  const isOverviewPanelVisible = () => [...document.querySelectorAll(OVERVIEW_PANEL_SELECTOR)]
    .some((el) => !el.hasAttribute("data-ending-style") && Boolean(visibleRect(el)));
  const findActiveOverviewToggle = () => [...document.querySelectorAll(OVERVIEW_SELECTOR)]
    .find((button) => isAnchorVisible(button)
      && (button.getAttribute("aria-pressed") === "true" || button.getAttribute("aria-expanded") === "true")) ?? null;

  const readConversationContentWidth = () => {
    const rootStyle = window.getComputedStyle(document.documentElement);
    const raw = rootStyle.getPropertyValue("--max-conversation-width").trim();
    if (raw === "100%") return window.innerWidth;
    const rootFontSize = Number.parseFloat(rootStyle.fontSize);
    const baseRem = Number.isFinite(rootFontSize) && rootFontSize > 0 ? rootFontSize : 16;
    const remMatch = /^([\d.]+)rem$/i.exec(raw);
    const pxMatch = /^([\d.]+)px$/i.exec(raw);
    const parsed = remMatch ? Number.parseFloat(remMatch[1]) * baseRem
      : pxMatch ? Number.parseFloat(pxMatch[1])
        : DEFAULT_CONVERSATION_REM * baseRem;
    return Math.max(0.3 * window.innerWidth, Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CONVERSATION_REM * baseRem);
  };
  const resolveBreakpoint = (hostWidth, reserve, prev) => {
    const contentWidth = readConversationContentWidth();
    const hysteresis = prev ? BREAKPOINT_HYSTERESIS : 0;
    if (hostWidth >= contentWidth + reserve * 2 + (prev === "large" ? 0 : hysteresis)) return "large";
    if (hostWidth >= contentWidth + 32 + reserve + (prev === "small" ? hysteresis : 0)) return "medium";
    return "small";
  };
  const roomFailed = (node, kind) => failedRoom.get(node)?.has(kind) === true;
  // 已实测成功的留白方案（按对话容器节点与方案缓存）：窗口在 medium / small 之间来回缩放、clearDock 之后再回到 medium 时
  // 直接沿用，不再每次 probeRoom（探测要交替写样式、读几何，会强制多次重排）。节点被替换（结构变化）时自然失效；
  // 每次打开卡片区与 failedRoom 一起清空，重新实测。
  let verifiedRoom = new WeakMap();
  const roomVerified = (node, kind) => verifiedRoom.get(node)?.has(kind) === true;
  const markRoomVerified = (node, kind) => {
    if (!verifiedRoom.has(node)) verifiedRoom.set(node, new Set());
    verifiedRoom.get(node).add(kind);
  };
  const markRoomFailed = (node, kind) => {
    if (!failedRoom.has(node)) failedRoom.set(node, new Set());
    failedRoom.get(node).add(kind);
    roomFallbacks += 1;
  };
  const clearDock = () => {
    dockStyle.remove();
    if (dockRoot) restoreNativeAttribute(dockRoot, "data-companion-dock");
    dockRoot = null;
    dockKind = null;
    dockBase = 0;
    dockReserve = 0;
    dockBreakpoint = null;
  };
  // clamp 让位会缩小对话容器自身宽度；定位弹层与判档时按让位前的可用右边界算，避免来回抖动。
  const unclampedPaneRect = (pane) => {
    if (!pane) return null;
    if (dockKind !== "clamp" || dockRoot !== pane.node) return pane.rect;
    const parent = pane.node.parentElement;
    const parentRect = parent ? visibleRect(parent) : null;
    let right = parentRect ? Math.min(window.innerWidth, parentRect.right) : Math.min(window.innerWidth, pane.rect.right + dockReserve);
    if (parent && parentRect) {
      const parentStyle = window.getComputedStyle(parent);
      const isRow = (parentStyle.display === "flex" || parentStyle.display === "inline-flex") && !parentStyle.flexDirection.startsWith("column");
      if (isRow) {
        for (const sibling of parent.children) {
          if (sibling === pane.node || isOwnNode(sibling)) continue;
          const sRect = visibleRect(sibling);
          if (sRect && sRect.left >= pane.rect.right - 2) right = Math.min(right, sRect.left);
        }
      }
    }
    right = Math.max(right, pane.rect.right);
    return { ...pane.rect, right, width: Math.max(0, right - pane.rect.left) };
  };
  const collectInsideNodes = (paneNode) => {
    const inside = [];
    const seen = new Set();
    const push = (node) => {
      if (!node || node === paneNode || isOwnNode(node) || seen.has(node)) return;
      const style = window.getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || style.position === "absolute" || style.position === "fixed") return;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      seen.add(node);
      inside.push(node);
    };
    const composer = findComposer(paneNode);
    if (composer) push(composer);
    for (const child of paneNode.children) {
      push(child);
      if (inside.length >= 6) break;
    }
    return inside;
  };
  const probeRoom = (plan) => {
    const residual = dockStyle.isConnected;
    if (residual) dockStyle.remove();
    markNative(plan.root, "data-companion-dock-probe", "root");
    const noTrans = '[data-companion-dock-probe="root"], [data-companion-dock-probe="root"] * { transition: none !important; }';
    probeStyle.textContent = plan.baselineDeclarations
      ? `${noTrans}\n[data-companion-dock-probe="root"] { ${plan.baselineDeclarations} }`
      : noTrans;
    document.documentElement.append(probeStyle);
    const before = plan.measure?.();
    probeStyle.textContent = `${noTrans}\n[data-companion-dock-probe="root"] { ${plan.probeDeclarations} }`;
    let ok = false;
    try {
      ok = Boolean(plan.works(before));
    } catch {
      ok = false;
    } finally {
      // 在移除 probe 前先在 transition:none 下还原并强制同步样式，确保随后写入 dockStyle 时
      // 原生 500ms var(--ease-expo-out) 过渡从当前基准值平滑启动，不会跳帧或反向闪动。
      probeStyle.textContent = noTrans;
      try { plan.measure?.(); } catch {}
      probeStyle.remove();
      restoreNativeAttribute(plan.root, "data-companion-dock-probe");
      if (residual) document.documentElement.append(dockStyle);
    }
    return ok;
  };
  const roomPlans = function* ({ hostNode, paneNode, paneRect, reserve, breakpoint }) {
    const limit = paneRect.right - reserve;
    const nativeRoot = hostNode ?? paneNode;
    // 第一级（native）：覆盖 Antigravity 原生 --overview-panel-reserve / --overview-panel-gutter-reserve，
    // 复用 ConversationView、输入框、回到底部按钮、宽表格与查找栏的原生布局及 500ms expo-out 动画。
    yield {
      kind: "native",
      root: nativeRoot,
      base: 0,
      baselineDeclarations: "--overview-panel-reserve:0px !important;",
      probeDeclarations: `--overview-panel-reserve:${reserve}px !important;`,
      declarations: breakpoint === "large"
        ? `--overview-panel-reserve:0px !important;--overview-panel-gutter-reserve:${reserve}px !important;`
        : `--overview-panel-reserve:${reserve}px !important;--overview-panel-gutter-reserve:0px !important;`,
      measure: () => Number.parseFloat(window.getComputedStyle(paneNode).paddingRight) || 0,
      works: (padAtZero) => {
        const padAtReserve = Number.parseFloat(window.getComputedStyle(paneNode).paddingRight) || 0;
        return Math.abs((padAtReserve - padAtZero) - reserve) <= 2;
      }
    };
    // large 档正文居中后右侧留白已经足够，不需要用 pad / clamp 推挤。
    if (breakpoint !== "medium") return;
    // 对话区内部节点只在真正探测时才收集（沿用已确认的方案时不必逐个读样式与几何）。
    let insideNodes = null;
    const inside = () => (insideNodes ??= collectInsideNodes(paneNode));
    const clear = (nodes) => nodes.every((node) => node.getBoundingClientRect().right <= limit + 1);
    const padBase = dockRoot === paneNode && dockKind === "pad"
      ? dockBase
      : (Number.parseFloat(window.getComputedStyle(paneNode).paddingRight) || 0);
    const reducedMotion = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
    const padTransition = reducedMotion ? "" : "transition:padding-right 500ms var(--ease-expo-out, cubic-bezier(0.16, 1, 0.3, 1)) !important;";
    const clampTransition = reducedMotion ? "" : "transition:max-width 500ms var(--ease-expo-out, cubic-bezier(0.16, 1, 0.3, 1)) !important;";
    // 第二级（pad）：原生变量失效时，给对话容器加右侧留白，让正文与输入框按自身布局重新居中/收窄。
    yield {
      kind: "pad",
      root: paneNode,
      base: padBase,
      probeDeclarations: `padding-right:${padBase + reserve}px !important;box-sizing:border-box !important;`,
      declarations: `padding-right:${padBase + reserve}px !important;box-sizing:border-box !important;${padTransition}`,
      measure: () => paneNode.getBoundingClientRect().right,
      works: () => {
        const rect = paneNode.getBoundingClientRect();
        const padRight = Number.parseFloat(window.getComputedStyle(paneNode).paddingRight) || 0;
        if (rect.right > paneRect.right + 1 || padRight < padBase + reserve - 2) return false;
        return inside().length === 0 || clear(inside());
      }
    };
    // 第三级（clamp）：留白不起作用时，直接限制对话容器宽度。
    const maxWidth = Math.max(0, Math.round(paneRect.width - reserve));
    yield {
      kind: "clamp",
      root: paneNode,
      base: 0,
      probeDeclarations: `max-width:${maxWidth}px !important;`,
      declarations: `max-width:${maxWidth}px !important;${clampTransition}`,
      measure: () => paneNode.getBoundingClientRect().right,
      works: () => paneNode.getBoundingClientRect().right <= limit + 1 && clear(inside())
    };
  };
  const planRoom = (context) => {
    for (const plan of roomPlans(context)) {
      if (roomFailed(plan.root, plan.kind)) continue;
      if ((plan.root === dockRoot && plan.kind === dockKind) || roomVerified(plan.root, plan.kind)) return plan;
      if (measureLayout("probe", () => probeRoom(plan))) { markRoomVerified(plan.root, plan.kind); return plan; }
      markRoomFailed(plan.root, plan.kind);
    }
    return null;
  };
  const syncDock = ({ pane, paneRect, reserve }) => {
    if (!pane || !paneRect || reserve <= 0) {
      layoutBreakpoint = null;
      clearDock();
      return;
    }
    const hostNode = pane.node.closest?.(OVERVIEW_HOST_SELECTOR) ?? null;
    const hostRect = hostNode ? visibleRect(hostNode) : null;
    const hostWidth = hostRect ? hostRect.width : paneRect.width;
    const breakpoint = resolveBreakpoint(hostWidth, reserve, layoutBreakpoint);
    layoutBreakpoint = breakpoint;
    if (breakpoint === "small") {
      clearDock();
      return;
    }
    const plan = planRoom({ hostNode, paneNode: pane.node, paneRect, reserve, breakpoint });
    if (!plan) {
      clearDock();
      return;
    }
    const sameRoot = plan.root === dockRoot && plan.kind === dockKind;
    if (!sameRoot) {
      clearDock();
      dockRoot = plan.root;
      dockKind = plan.kind;
      dockBase = plan.base;
      markNative(plan.root, "data-companion-dock", "root");
    }
    dockReserve = reserve;
    dockBreakpoint = breakpoint;
    const css = `[data-companion-dock="root"] { ${plan.declarations} }`;
    if (dockStyle.textContent !== css) dockStyle.textContent = css;
    if (!dockStyle.isConnected) document.documentElement.append(dockStyle);
  };

  let lastLayoutKey = "";
  const notifyHostLayout = () => {
    const key = `${rail.hidden ? 1 : 0}|${rail.style.left}|${rail.style.right}|${rail.style.top}|${rail.style.maxHeight}|${dockKind || ""}|${modalYielded ? 1 : 0}`;
    if (key === lastLayoutKey) return;
    lastLayoutKey = key;
    if (typeof window.CustomEvent === "function") {
      try { host.dispatchEvent(new window.CustomEvent("agent-companion:layout")); } catch {}
    }
  };
  const syncBackdrop = () => {
    try {
      // 处于 medium / large 让位态时卡片背后是干净背景，不需要毛玻璃遮罩；仅在 small 浮层态或让位降级时显示羽化背板。
      backdrop.hidden = disposed || rail.hidden || Boolean(dockKind);
      if (backdrop.hidden) return;
      const rect = rail.getBoundingClientRect();
      if (!rect.width || !rect.height) { backdrop.hidden = true; return; }
      const left = Math.max(0, rect.left - 38);
      const top = Math.max(0, rect.top - 14);
      const right = Math.min(window.innerWidth, rect.right + 8);
      const bottom = Math.min(window.innerHeight, rect.bottom + 14);
      setStyle(backdrop, "left", `${left}px`);
      setStyle(backdrop, "top", `${top}px`);
      setStyle(backdrop, "width", `${Math.max(0, right - left)}px`);
      setStyle(backdrop, "height", `${Math.max(0, bottom - top)}px`);
    } finally {
      notifyHostLayout();
    }
  };

  let trackedPane = null;
  let layoutObserved = [];
  let layoutResizeObserver = null;
  const syncLayoutObservation = (pane, target) => {
    trackedPane = pane?.isConnected ? pane : null;
    if (!layoutResizeObserver) return;
    const next = [];
    const seen = new Set();
    const add = (node) => {
      if (!node || node.nodeType !== 1 || node === document.documentElement || isOwnNode(node) || seen.has(node) || next.length >= MAX_LAYOUT_OBSERVED) return;
      seen.add(node);
      next.push(node);
    };
    if (!disposed && !rail.hidden) {
      // 沿对话容器与标题栏入口一路向上观察到 body（不在浅层截断），再补充每层分栏容器的直接兄弟节点
      // （左右侧栏、拖拽分隔区），确保深层 React 树里任意分栏尺寸变动都在当帧同步驱动弹层位置。
      const trackedPanes = pane ? [pane] : [...document.querySelectorAll("[data-cascade-id]")].filter((node) => !node.closest("[data-sidebar-row-id]")).slice(0, 3);
      const chains = [];
      for (const node of trackedPanes) {
        add(node);
        let ancestor = node.parentElement;
        for (let depth = 0; ancestor && ancestor !== document.documentElement && depth < 64; depth += 1) {
          add(ancestor);
          chains.push(ancestor);
          ancestor = ancestor.parentElement;
        }
      }
      if (target?.isConnected) {
        add(target);
        let ancestor = target.parentElement;
        for (let depth = 0; ancestor && ancestor !== document.documentElement && depth < 64; depth += 1) {
          add(ancestor);
          ancestor = ancestor.parentElement;
        }
      }
      add(document.body);
      for (const ancestor of chains) {
        if (next.length >= MAX_LAYOUT_OBSERVED) break;
        const count = ancestor.children.length;
        if (count < 2 || count > 12) continue;
        for (const child of ancestor.children) {
          add(child);
          if (next.length >= MAX_LAYOUT_OBSERVED) break;
        }
      }
    }
    if (next.length === layoutObserved.length && next.every((el, index) => el === layoutObserved[index])) return;
    for (const el of layoutObserved) layoutResizeObserver.unobserve(el);
    layoutObserved = next;
    for (const el of layoutObserved) layoutResizeObserver.observe(el);
  };

  let repositioning = false;
  let lastTarget = null;
  // 纯几何更新（observe: false）发现结构变了（入口或对话容器换了 / 看不见了）时置位：调用方据此补一次完整扫描。
  let structureDirty = false;
  const position = ({ observe = true } = {}) => {
    if (rail.hidden) {
      if (observe) syncLayoutObservation(null, null);
      layoutBreakpoint = null;
      paneSource = null;
      clearDock();
      syncBackdrop();
      return false;
    }
    if (repositioning) return false;
    repositioning = true;
    try {
      // 检测原生 Overview 面板是否通过快捷键等外部途径刚被打开；若是则收起 Companion 避免重叠。
      // 帧追踪（observe: false）只跟随几何移动，不做这项查询：Overview 打开会触发 DOM 变动，由监听复核处理。
      const overviewNow = observe ? isOverviewPanelVisible() || Boolean(findActiveOverviewToggle()) : nativeOverviewOpen;
      if (observe && Date.now() >= closingOverviewUntil) {
        if (!nativeOverviewOpen && overviewNow) {
          nativeOverviewOpen = true;
          window.queueMicrotask(() => { if (!disposed && open) setOpen(false); });
          return false;
        }
        nativeOverviewOpen = overviewNow;
      }
      const prevLeft = rail.style.left;
      const prevRight = rail.style.right;
      const prevTop = rail.style.top;
      const previousTarget = lastTarget;
      const previousPane = trackedPane;
      if (observe) structureDirty = false;
      // 帧追踪期间沿用上一次确认过的入口（仍挂着就只量位置），不必每帧做遮挡命中测试。
      const target = !observe && lastTarget?.isConnected ? lastTarget
        : (anchor?.isConnected && isAnchorVisible(anchor)) ? anchor : entries().find(isAnchorVisible) ?? null;
      lastTarget = target;
      const targetRect = target ? visibleRect(target) : null;
      const width = Math.min(PANEL_WIDTH, window.innerWidth - 16);
      // 卡片右边贴着对话区的右边框留 16px（rail 自身右内边距 10px，再让 6px），而不是跟着标题栏按钮：
      // 按钮离对话区右边框还有一段，跟着它右边会空出一大块。对话区取当前可见且未被全屏侧栏盖住的正文容器
      // （带 data-cascade-id、不在侧栏条目里）；没有可见对话区（如首页或侧栏全屏）时退到窗口右边。
      // 帧追踪（observe: false）期间对话区通常不变：已跟踪的对话区还挂着且可见就只量它的位置，
      // 不必每帧重新查询全部候选并做命中测试；监听复核（observe: true）照常完整查找。
      const minWidth = Math.min(200, Math.floor(width * 0.6));
      const trackedRect = !observe && trackedPane?.isConnected ? visibleRect(trackedPane) : null;
      const pane = trackedRect && trackedRect.width >= minWidth
        ? { node: trackedPane, rect: trackedRect, source: paneSource }
        : findVisiblePane(minWidth);
      const paneRect = unclampedPaneRect(pane);
      paneSource = pane?.source ?? null;
      if (!observe && ((previousTarget && target !== previousTarget) || (target && !targetRect) || (previousPane && pane?.node !== previousPane))) {
        structureDirty = true;
      }
      if (observe) syncLayoutObservation(pane?.node ?? null, target);
      else if (pane?.node?.isConnected) trackedPane = pane.node;
      let railLeft = window.innerWidth - 16 - width;
      if (targetRect) {
        const paneRight = paneRect?.right;
        const edge = Number.isFinite(paneRight) && paneRight > width ? Math.min(paneRight, window.innerWidth) : Math.max(targetRect.right, window.innerWidth - 8);
        railLeft = Math.max(8, Math.min(edge - 6 - width, window.innerWidth - width - 8));
        setStyle(rail, "left", `${railLeft}px`);
        setStyle(rail, "right", "auto");
        setStyle(rail, "top", `${Math.round(targetRect.bottom + 6)}px`);
        setStyle(rail, "bottom", "auto");
        setStyle(rail, "maxHeight", `calc(100vh - ${Math.round(targetRect.bottom + 18)}px)`);
      } else {
        setStyle(rail, "left", "auto");
        setStyle(rail, "right", "16px");
        setStyle(rail, "top", "94px");
        setStyle(rail, "bottom", "auto");
        setStyle(rail, "maxHeight", "calc(100vh - 110px)");
      }
      // 留白量对齐原生 Overview Panel：卡片左缘（railLeft + 10px）再往左留 8px（正文自身另带 1rem=16px 内边距，总间距 24px）。
      const reserve = paneRect ? Math.max(0, Math.round(paneRect.right - (railLeft + 10) + 8)) : 0;
      syncDock({ pane, paneRect, reserve });
      syncBackdrop();
      return rail.style.left !== prevLeft || rail.style.right !== prevRight || rail.style.top !== prevTop;
    } finally {
      repositioning = false;
    }
  };

  let motionFrame = 0;
  let motionUntil = 0;
  let motionHardStop = 0;
  let motionCooldownUntil = 0;
  // 本次帧追踪期间弹层是否真的跟着动过：停稳后只有动过（或结构变了）才补一次完整扫描。
  let motionMoved = false;
  const stopMotionTrack = () => {
    if (motionFrame) { window.cancelAnimationFrame(motionFrame); motionFrame = 0; }
    motionUntil = 0;
    motionHardStop = 0;
    motionCooldownUntil = 0;
    motionMoved = false;
  };
  const stepMotionTrack = () => {
    motionFrame = 0;
    if (disposed || rail.hidden) { stopMotionTrack(); return; }
    const now = Date.now();
    let moved = false;
    try { moved = measureLayout("geometry", () => position({ observe: false })); } catch (error) { reportError(error); }
    // 只要目标边界仍在移动（CSS 过渡、弹簧动画、WAAPI、拖拽分栏线），就顺延帧追踪直到彻底停稳。
    if (moved) { motionUntil = Math.max(motionUntil, now + MOTION_SETTLE_MS); motionMoved = true; }
    if (now < motionUntil && now < motionHardStop) {
      motionFrame = window.requestAnimationFrame(stepMotionTrack);
    } else {
      // 若是因为触达硬上限而强制停表，进入短冷却，阻止内部 flush/RO 在震荡场景下立刻重新拉满 2.5s。
      if (now >= motionHardStop && now < motionUntil) motionCooldownUntil = now + 1000;
      motionUntil = 0;
      motionHardStop = 0;
      // 停稳后的完整复核只在追踪期间真的动过、或结构可能变了时才做（纯几何跟随不必重新扫描入口、遮挡与对话容器）。
      const needsFull = motionMoved || structureDirty || !hasStableEntry();
      motionMoved = false;
      if (needsFull) schedule({ immediate: true });
    }
  };
  const trackMotion = (duration = MOTION_BURST_MS, { extendHardStop = true } = {}) => {
    if (disposed || rail.hidden) return;
    const now = Date.now();
    if (!extendHardStop && now < motionCooldownUntil) return;
    if (extendHardStop) motionCooldownUntil = 0;
    motionUntil = Math.max(motionUntil, now + duration);
    // 只有外部触发（交互/过渡/分栏 DOM 变动）顺延硬上限；内部“检测到移动”只补齐初次上限，防止震荡永不停表。
    if (extendHardStop || !motionHardStop) {
      motionHardStop = Math.max(motionHardStop, now + Math.max(duration, MAX_TRACK_MS));
    }
    if (!motionFrame) motionFrame = window.requestAnimationFrame(stepMotionTrack);
  };

  let observer = null;
  // 布局同步统计（诊断与 bench-renderer 用）：次数、耗时与最近 200 次的 P95。所有直接改动弹层位置的入口
  // （完整扫描 full、几何跟随 geometry）都经这里计时，嵌套的留白探测（probe）计入外层样本、另单独汇总，不藏耗时。
  // 工厂保持自包含（冒烟按 toString 注入页面），不引入模块。
  const layoutSamples = [];
  const layoutTotals = { runs: 0, totalMs: 0, maxMs: 0 };
  const layoutKinds = new Map();
  let layoutDepth = 0;
  const measureLayout = (kind, fn) => {
    const startedAt = performance.now();
    layoutDepth += 1;
    try { return fn(); } finally {
      layoutDepth -= 1;
      const elapsed = performance.now() - startedAt;
      const entry = layoutKinds.get(kind) ?? { runs: 0, totalMs: 0, maxMs: 0, samples: [] };
      entry.runs += 1;
      entry.totalMs += elapsed;
      entry.maxMs = Math.max(entry.maxMs, elapsed);
      entry.samples.push(elapsed);
      if (entry.samples.length > 200) entry.samples.shift();
      layoutKinds.set(kind, entry);
      if (layoutDepth === 0) {
        layoutTotals.runs += 1;
        layoutTotals.totalMs += elapsed;
        layoutTotals.maxMs = Math.max(layoutTotals.maxMs, elapsed);
        layoutSamples.push(elapsed);
        if (layoutSamples.length > 200) layoutSamples.shift();
      }
    }
  };
  const p95Of = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] : 0;
  };
  const layoutSnapshot = () => ({
    ...layoutTotals, p95Ms: p95Of(layoutSamples),
    samples: layoutSamples.map((value) => Math.round(value * 100) / 100),
    byKind: Object.fromEntries([...layoutKinds].map(([kind, entry]) => [kind, {
      runs: entry.runs, totalMs: Math.round(entry.totalMs * 100) / 100, maxMs: Math.round(entry.maxMs * 100) / 100, p95Ms: Math.round(p95Of(entry.samples) * 100) / 100
    }]))
  });
  const observeDom = () => {
    if (disposed || !observer) return;
    observer.takeRecords();
    observer.observe(document.documentElement, open ? OPEN_MUTATION_OPTIONS : IDLE_MUTATION_OPTIONS);
  };
  const withObserverPaused = (fn) => {
    observer?.disconnect();
    try { return fn(); }
    finally { observeDom(); }
  };

  const render = () => {
    if (disposed) return;
    if (throttleTimer) { window.clearTimeout(throttleTimer); throttleTimer = 0; }
    const available = hasCards || hasSettings;
    const visible = open && available;
    withObserverPaused(() => {
      rail.hidden = !visible;
      if (visible) { syncStyles(); ensureEntries(); syncRailLayer(); lastEntryCheck = Date.now(); measureLayout("full", () => position()); }
      else { stopMotionTrack(); syncLayoutObservation(null, null); layoutBreakpoint = null; paneSource = null; clearDock(); syncRailLayer(); syncBackdrop(); }
      setEntriesExpanded();
    });
    notifyVisibility(visible, visible ? "popover" : available ? "closed" : "no-cards");
  };
  const setOpen = (value, source = null) => {
    if (disposed) return;
    if (source) anchor = source;
    const nextOpen = Boolean(value);
    if (nextOpen && !open) {
      failedRoom = new WeakMap();
      verifiedRoom = new WeakMap();
      const overviewToggle = findActiveOverviewToggle()
        ?? (isOverviewPanelVisible() ? [...document.querySelectorAll(OVERVIEW_SELECTOR)].find(isAnchorVisible) : null);
      if (overviewToggle) {
        closingOverviewUntil = Date.now() + 600;
        nativeOverviewOpen = false;
        drivingOverview = true;
        try { overviewToggle.click(); } finally { drivingOverview = false; }
      } else {
        nativeOverviewOpen = false;
      }
    } else if (!nextOpen) {
      closingOverviewUntil = 0;
    }
    open = nextOpen;
    render();
  };

  function onEntryClick(event) {
    event.preventDefault();
    event.stopPropagation();
    setOpen(!open, event.currentTarget === floatingButton ? null : event.currentTarget);
  }
  floatingButton.addEventListener("click", onEntryClick);
  // 与原生 Overview 面板互斥：捕获阶段先收起 Companion，原生点击照常传播，不劫持 Overview 开关。
  const onNativeOverviewClick = (event) => {
    if (disposed || drivingOverview || !open) return;
    const trigger = event.composedPath().find((node) => node?.nodeType === 1 && node.matches?.(OVERVIEW_SELECTOR));
    if (trigger) setOpen(false);
  };

  // 面板打开后点对话、点输入框都不收起；只由入口按钮、⌥⌘J 或打开原生 Overview 开关收起。
  // Esc 只在焦点落在卡片里时收起：输入框里的 Esc 是 Antigravity 自己的（例如停止生成）。
  const ownsEvent = (event) => event.composedPath().some((node) => isOwnNode(node));
  // macOS 用 ⌥⌘J，Windows / Linux 用 Ctrl+Alt+J，在 window 捕获阶段处理，先于页面里的任何快捷键。
  const onToggleKeyDown = (event) => {
    if (!isToggleShortcut(event)) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(!open);
  };
  // Esc 在冒泡阶段处理（同 Codex 适配器）：设置页的确认框、卡片里的播放器、重命名输入框自己消费 Esc 时会
  // preventDefault（或停止传播），这里不再连带收起整个弹层，一次 Esc 只做一件事。
  // 挂在根元素上：在卡片自己的处理之后、宿主挂在 document / window 上的快捷键之前。
  const keyRoot = document.documentElement;
  const onEscapeKeyDown = (event) => {
    if (event.key !== "Escape" || event.defaultPrevented || !open || document.fullscreenElement || !ownsEvent(event)) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
  };
  const hasStableEntry = () => {
    const list = entries();
    return list.length > 0 && list.every((node) => node.isConnected && Boolean(node.nextElementSibling));
  };
  const flush = () => {
    frame = 0;
    if (disposed) return;
    lastEntryCheck = Date.now();
    let moved = false;
    try { measureLayout("full", () => withObserverPaused(() => { ensureEntries(); syncRailLayer(); moved = position(); })); } catch (error) { reportError(error); }
    if (moved && !rail.hidden) trackMotion(MOTION_SETTLE_MS, { extendHardStop: false });
  };
  const schedule = ({ immediate = false } = {}) => {
    if (frame || disposed) return;
    if (!open && !immediate && hasStableEntry()) {
      const wait = IDLE_CHECK_MS - (Date.now() - lastEntryCheck);
      if (wait > 0) {
        if (!throttleTimer) {
          throttleTimer = window.setTimeout(() => {
            throttleTimer = 0;
            schedule({ immediate: true });
          }, wait);
        }
        return;
      }
    }
    if (throttleTimer) { window.clearTimeout(throttleTimer); throttleTimer = 0; }
    frame = window.requestAnimationFrame(flush);
  };
  // 窗口缩放是纯几何变化：有 ResizeObserver 时由它在本帧布局完成后、绘制前统一跟随一次（同帧合并，不在这里再定位一遍）；
  // 没有时才在这里做一次几何跟随。入口、对话容器等结构没变就不做完整扫描。
  const onResize = () => {
    if (disposed) return;
    if (!rail.hidden && !layoutResizeObserver) {
      let moved = false;
      try { moved = measureLayout("geometry", () => position({ observe: false })); } catch (error) { reportError(error); }
      if (moved) trackMotion(MOTION_SETTLE_MS, { extendHardStop: false });
    }
    if (rail.hidden || structureDirty || !hasStableEntry()) schedule({ immediate: true });
  };
  const onThemeChange = () => { if (!disposed) withObserverPaused(syncStyles); };
  const isLayoutTarget = (raw) => {
    const node = raw?.nodeType === 1 ? raw : raw?.parentElement;
    if (!node || isOwnNode(node)) return false;
    // 忽略 SVG 图标/加载动画与单条侧栏会话行内部变动，避免无关刷新唤醒帧追踪。
    if (node.namespaceURI === "http://www.w3.org/2000/svg" || node.closest?.("[data-sidebar-row-id]")) return false;
    if (!trackedPane || !trackedPane.isConnected) return true;
    // 流式输出只修改对话容器内部子孙节点（含新消息淡入、骨架屏），不唤醒连续帧追踪；
    // 对话容器本身、祖先链、左右侧栏与顶栏的变动一律唤醒帧追踪。
    return node === trackedPane || !trackedPane.contains(node);
  };
  const isInfiniteAnimation = (el, animationName) => {
    if (!el || el.nodeType !== 1) return false;
    const style = window.getComputedStyle(el);
    const counts = (style.animationIterationCount || "").split(",").map((item) => item.trim()).filter(Boolean);
    if (!counts.length) return false;
    const names = (style.animationName || "").split(",").map((item) => item.trim());
    const idx = animationName ? names.indexOf(animationName) : 0;
    return counts[(idx >= 0 ? idx : 0) % counts.length] === "infinite";
  };
  const isLayoutTransition = (event) => {
    const prop = event.propertyName;
    return !prop || !PAINT_ONLY_TRANSITIONS.has(prop);
  };
  const isOwnDockTransition = (event) => Boolean(dockKind)
    && (event.target === trackedPane || event.target === dockRoot)
    && (event.propertyName === "padding-right" || event.propertyName === "max-width");
  const onMotionStart = (event) => {
    if (disposed || rail.hidden || ownsEvent(event) || isOwnDockTransition(event) || !isLayoutTarget(event.target)) return;
    if (event.type === "animationstart") {
      if (isInfiniteAnimation(event.target, event.animationName)) return;
    } else if (!isLayoutTransition(event) || event.propertyName === "opacity") {
      return;
    }
    trackMotion(MOTION_BURST_MS);
  };
  const onMotionEnd = (event) => {
    if (disposed || ownsEvent(event) || isOwnDockTransition(event) || !isLayoutTarget(event.target)) return;
    const isTransition = event.type.startsWith("transition");
    if (isTransition && !isLayoutTransition(event)) return;
    if (!isTransition && isInfiniteAnimation(event.target, event.animationName)) return;
    if (!rail.hidden && isTransition && event.propertyName !== "opacity") trackMotion(MOTION_SETTLE_MS);
    schedule();
  };
  const onPointerActivity = (event) => {
    if (disposed || rail.hidden || ownsEvent(event)) return;
    trackMotion(MOTION_BURST_MS);
  };
  const onPointerMove = (event) => {
    if (disposed || rail.hidden || !event.buttons || ownsEvent(event)) return;
    trackMotion(MOTION_SETTLE_MS);
  };
  const onShortcutActivity = (event) => {
    if (disposed || rail.hidden || ownsEvent(event)) return;
    if (!(event.metaKey || event.ctrlKey || event.altKey)) return;
    if (isToggleShortcut(event)) return;
    trackMotion(MOTION_BURST_MS);
  };
  const isOwnChildList = (record) => record.type === "childList"
    && (record.addedNodes.length > 0 || record.removedNodes.length > 0)
    && [...record.addedNodes, ...record.removedNodes].every((node) => isOwnNode(node));
  const isOwnMutation = (record) => isOwnNode(record.target)
    || isOwnChildList(record)
    || (record.type === "attributes" && typeof record.attributeName === "string"
      && (record.attributeName.startsWith("data-agent-companion") || record.attributeName.startsWith("data-companion-")));
  const isLayoutMutation = (record) => {
    if (isOwnMutation(record)) return false;
    const node = record.target?.nodeType === 1 ? record.target : record.target?.parentElement;
    if (!node || isOwnNode(node)) return false;
    if (node.namespaceURI === "http://www.w3.org/2000/svg" || node.closest?.("[data-sidebar-row-id]")) return false;
    if (!trackedPane || !trackedPane.isConnected) {
      // 卡片区关着时不跟踪对话区：正文对话容器（[data-cascade-id]）内部的流式输出同样不影响入口位置。
      const pane = node.closest?.("[data-cascade-id]");
      return !pane || pane === node;
    }
    // 直接挂在对话容器下的消息流增删（childList）属于正文内容更新，不唤醒帧追踪；
    // 只有对话容器自身的属性变动，或对话容器之外节点（祖先链、左右侧栏、顶栏）的变动才唤醒帧追踪。
    if (node === trackedPane) return record.type === "attributes";
    return !trackedPane.contains(node);
  };
  // 低频兜底只防入口或对话区被整体替换却没被认出来：入口都还在、对话区（卡片区开着时）也还挂在文档里，
  // 尺寸与位置变化由 ResizeObserver / resize 事件负责，不必重新测量（流式输出期间不强制同步布局）。
  let slowTimer = 0;
  const scheduleSlow = () => {
    if (disposed || slowTimer) return;
    slowTimer = window.setTimeout(() => {
      slowTimer = 0;
      if (hasStableEntry() && (rail.hidden || trackedPane?.isConnected)) return;
      schedule();
    }, SLOW_CHECK_MS);
  };
  // 语义节点（模态框、对话框、Overview 面板）与它们的开合属性先于「正文内部变动」过滤判断：
  // 对话容器里新弹出的模态框不是流式输出，必须立即重检层级与让位，不能落进低频兜底（入口稳定时兜底会直接返回）。
  const SEMANTIC_NODES = `${MODAL_SELECTOR}, [role="dialog"], dialog, ${OVERVIEW_PANEL_SELECTOR}`;
  const SEMANTIC_ATTRIBUTES = new Set(["aria-modal", "open", "role", "data-state", "data-open", "data-closed", "hidden", "inert", "data-ending-style"]);
  const MAX_SEMANTIC_SCAN = 64;
  const touchesSemanticNode = (node) => node?.nodeType === 1 && !isOwnNode(node)
    && Boolean(node.matches?.(SEMANTIC_NODES) || node.querySelector?.(SEMANTIC_NODES));
  const isSemanticMutation = (record) => {
    const target = record.target;
    if (target?.nodeType !== 1 || isOwnNode(target)) return false;
    if (record.type === "attributes") {
      return SEMANTIC_ATTRIBUTES.has(record.attributeName) && (target.matches?.(SEMANTIC_NODES) || record.attributeName === "aria-modal" || record.attributeName === "open");
    }
    if (record.type !== "childList") return false;
    let scanned = 0;
    for (const list of [record.addedNodes, record.removedNodes]) {
      for (const node of list) {
        if (++scanned > MAX_SEMANTIC_SCAN) return false;
        if (touchesSemanticNode(node)) return true;
      }
    }
    return false;
  };
  observer = new MutationObserver((records) => {
    let external = false;
    let layoutChanged = false;
    let semantic = false;
    for (const record of records) {
      if (isOwnMutation(record)) continue;
      external = true;
      if (isSemanticMutation(record)) { semantic = true; break; }
      if (!layoutChanged && isLayoutMutation(record)) layoutChanged = true;
    }
    if (!external) return;
    if (semantic) { schedule({ immediate: true }); return; }
    // 只有对话容器内部的变动（流式输出）：不唤醒帧追踪，也不每帧重排，低频兜底一次即可。
    if (!layoutChanged) { scheduleSlow(); return; }
    if (open && !rail.hidden) trackMotion(MOTION_BURST_MS);
    schedule();
  });
  observeDom();
  layoutResizeObserver = window.ResizeObserver ? new window.ResizeObserver(() => {
    if (disposed || rail.hidden) return;
    // ResizeObserver 在当前帧布局完成后、绘制前触发：同步更新 fixed 坐标实现零帧滞后（纯几何跟随，计入布局统计）。
    // 只有结构变了（入口 / 对话容器换了或看不见了）才补一次完整扫描，尺寸变化本身不重新扫描、不重新探测留白。
    try {
      const moved = measureLayout("geometry", () => position({ observe: false }));
      if (moved) trackMotion(MOTION_SETTLE_MS, { extendHardStop: false });
    } catch (error) { reportError(error); }
    if (structureDirty || !hasStableEntry()) schedule({ immediate: true });
  }) : null;
  const resizeObserver = window.ResizeObserver ? new window.ResizeObserver(syncBackdrop) : null;
  resizeObserver?.observe(rail);
  const themeObserver = new MutationObserver(onThemeChange);
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
  const colorScheme = window.matchMedia?.("(prefers-color-scheme: dark)");
  colorScheme?.addEventListener?.("change", onThemeChange);
  document.addEventListener("click", onNativeOverviewClick, true);
  window.addEventListener("keydown", onToggleKeyDown, true);
  window.addEventListener("keydown", onShortcutActivity, CAPTURE_PASSIVE);
  window.addEventListener("pointerdown", onPointerActivity, CAPTURE_PASSIVE);
  window.addEventListener("pointerup", onPointerActivity, CAPTURE_PASSIVE);
  window.addEventListener("pointermove", onPointerMove, CAPTURE_PASSIVE);
  keyRoot.addEventListener("keydown", onEscapeKeyDown);
  window.addEventListener("resize", onResize);
  document.addEventListener("transitionrun", onMotionStart, CAPTURE_PASSIVE);
  document.addEventListener("transitionend", onMotionEnd, CAPTURE_PASSIVE);
  document.addEventListener("transitioncancel", onMotionEnd, CAPTURE_PASSIVE);
  document.addEventListener("animationstart", onMotionStart, CAPTURE_PASSIVE);
  document.addEventListener("animationend", onMotionEnd, CAPTURE_PASSIVE);
  document.addEventListener("animationcancel", onMotionEnd, CAPTURE_PASSIVE);

  withObserverPaused(() => { syncStyles(); ensureEntries(); lastEntryCheck = Date.now(); });
  render();

  return Object.freeze({
    setPlacement(value) {
      if (!["standalone-button", "inline-in-summary"].includes(value)) throw new TypeError(`Unknown placement: ${value}`);
      // Antigravity 只有标题栏弹层一种摆法，两种设置都落在这里。
      placement = value;
    },
    setHasCards(value) {
      if (disposed || hasCards === Boolean(value)) return;
      hasCards = Boolean(value);
      withObserverPaused(ensureEntries);
      render();
    },
    setOpen(value) { setOpen(value); },
    isOpen: () => !disposed && open && !rail.hidden,
    isPlaced: () => !disposed && (hasCards || hasSettings) && host.isConnected,
    getDiagnostics: () => ({
      placement, mode: !disposed && !rail.hidden ? "popover" : "hidden", visible: !disposed && !rail.hidden,
      hasCards, hasSettings, disposed, tracking: Boolean(motionFrame),
      entry: entries().length > 0 ? entryTier : "floating",
      thread: paneSource,
      room: dockKind,
      roomFallbacks,
      breakpoint: layoutBreakpoint,
      modalYielded,
      modalScrimFallback,
      page: ROUTE_ID.test(window.location.pathname) ? "conversation" : "other",
      layoutStats: layoutSnapshot()
    }),
    dispose() {
      if (disposed) return;
      disposed = true;
      if (frame) window.cancelAnimationFrame(frame);
      if (throttleTimer) window.clearTimeout(throttleTimer);
      if (slowTimer) window.clearTimeout(slowTimer);
      throttleTimer = 0;
      slowTimer = 0;
      stopMotionTrack();
      trackedPane = null;
      layoutBreakpoint = null;
      paneSource = null;
      clearDock();
      probeStyle.remove();
      observer.disconnect();
      layoutResizeObserver?.disconnect();
      layoutObserved = [];
      resizeObserver?.disconnect();
      themeObserver.disconnect();
      colorScheme?.removeEventListener?.("change", onThemeChange);
      document.removeEventListener("click", onNativeOverviewClick, true);
      window.removeEventListener("keydown", onToggleKeyDown, true);
      window.removeEventListener("keydown", onShortcutActivity, true);
      window.removeEventListener("pointerdown", onPointerActivity, true);
      window.removeEventListener("pointerup", onPointerActivity, true);
      window.removeEventListener("pointermove", onPointerMove, true);
      keyRoot.removeEventListener("keydown", onEscapeKeyDown);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("transitionrun", onMotionStart, true);
      document.removeEventListener("transitionend", onMotionEnd, true);
      document.removeEventListener("transitioncancel", onMotionEnd, true);
      document.removeEventListener("animationstart", onMotionStart, true);
      document.removeEventListener("animationend", onMotionEnd, true);
      document.removeEventListener("animationcancel", onMotionEnd, true);
      floatingButton.removeEventListener("click", onEntryClick);
      for (const entry of entries()) entry.remove();
      for (const [property, { value, priority }] of hostStyles) {
        if (value) host.style.setProperty(property, value, priority);
        else host.style.removeProperty(property);
      }
      delete host.dataset.surface;
      delete host.dataset.modalYielded;
      delete host.dataset.modalScrim;
      host.style.removeProperty("--cc-modal-scrim");
      hostStyles.clear();
      host.remove();
      rail.remove();
      backdrop.remove();
      floating.remove();
      notifyVisibility(false, "disposed");
    }
  });
}
