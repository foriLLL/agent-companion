// 设置面板（settings-panel.mjs）只属于 Codex / Antigravity 注入版，由 card-runtime 在 configureSettings 时传入；
// 外壳不直接引入它，Paseo 插件的共享核心（@agent-companion/core）打包抽屉时就不会带上这些用不到的代码。
import { createCardNav } from "./card-nav.mjs";
import { createScrollHandoff, forwardOuterWheel } from "./scroll-handoff.mjs";
import { createTranslator, localizeTitle } from "../platform/i18n.mjs";

const COLLAPSE_STORAGE_KEY = "agent-companion.shell.collapsed";
const VALID_HEADER_TONES = new Set(["", "muted", "warn", "danger", "ok"]);
const HEADER_TEXT_LIMIT = 80;
const HEADER_ACTION_LIMIT = 3;

function readCollapsedSet(storage) {
  if (!storage || typeof storage.getItem !== "function") return new Set();
  try {
    const raw = storage.getItem(COLLAPSE_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item) => typeof item === "string" && item.length > 0));
  } catch {
    return new Set();
  }
}

function writeCollapsedSet(storage, set) {
  if (!storage || typeof storage.setItem !== "function") return;
  try {
    storage.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify([...set]));
  } catch {
    // 存档受限时忽略持久化失败，不影响当前会话的折叠交互。
  }
}

function sanitizeHeaderText(value) {
  if (typeof value !== "string") return "";
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length > HEADER_TEXT_LIMIT ? `${compact.slice(0, HEADER_TEXT_LIMIT - 1)}…` : compact;
}

// Windows 的 Chromium 滚动条常驻且偏宽：在外框与每张卡片的宿主上标 data-companion-os="windows"，
// 卡片与设置页的样式据此换成 4px 细条；其它平台不标记，保持系统滚动条。
function isWindowsPage(win) {
  const navigatorRef = win?.navigator;
  return /^win/i.test(String(navigatorRef?.userAgentData?.platform || navigatorRef?.platform || ""));
}

// 外框属于平台；业务只能在内层 ShadowRoot 内渲染。
// onCollapse(id, collapsed)：可选，卡片折叠状态变化后回调（Paseo 全局抽屉据此释放 / 重连媒体会话）。
export function createCardShell({ document: doc = document, hostId = "agent-companion-root", storage = null, locale = "zh-CN", onCollapse = null } = {}) {
  const t = createTranslator(locale);
  const windowsPage = isWindowsPage(doc.defaultView);
  const host = doc.createElement("div");
  host.id = hostId;
  if (windowsPage) host.setAttribute("data-companion-os", "windows");
  host.setAttribute("aria-label", t("Companion 卡片", "Companion Cards"));
  host.style.cssText = "display:block;width:100%;min-width:0;flex:none;color-scheme:light dark;pointer-events:auto";
  const root = host.attachShadow({ mode: "open" });
  const style = doc.createElement("style");
  style.textContent = `
    :host { font-family:var(--cc-card-font,var(--hg-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif));
      -webkit-font-smoothing:antialiased;letter-spacing:-.006em; }
    .shell { display:block;min-width:0; }
    .stack { display:flex;flex-direction:column;gap:var(--cc-card-gap,12px);min-width:0;reading-flow:flex-visual; }
    .slot { position:relative;display:block;flex:none;min-width:0;width:100%;box-sizing:border-box;
      border:0;border-radius:var(--cc-card-radius,var(--hg-panel-radius,16px));
      background:var(--cc-card-surface,var(--hg-card-bg,var(--cc-card-bg,Canvas)));color:var(--cc-card-fg,CanvasText);
      box-shadow:var(--cc-card-shadow,var(--hg-panel-shadow,var(--elevation-prominent,0 0 0 .5px rgba(26,28,31,.117),0 3px 7.5px #0000000a,0 0 20px #0000000d)));
      overflow:clip;contain:style;transition:box-shadow .22s ease; }
    .slot[hidden] { display:none; }
    .slot[data-nav-flash="true"] {
      box-shadow:inset 0 0 0 1.5px color-mix(in srgb,var(--cc-card-fg,currentColor) 36%,transparent),
        var(--cc-card-shadow,var(--hg-panel-shadow,var(--elevation-prominent,0 0 0 .5px rgba(26,28,31,.117),0 3px 7.5px #0000000a,0 0 20px #0000000d)));
    }
    /* B1 统一吸顶轻标题条：承载折叠/展开、标题摘要与可选右侧动作按钮，并在鼠标停于标题条上滚动时直接驱动外层容器。 */
    .slot-head {
      position:sticky;top:0;z-index:3;display:flex;align-items:center;min-width:0;
      background:var(--cc-slot-head-bg,color-mix(in srgb,var(--cc-card-bg,Canvas) 94%,transparent));
      backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);
      transition:background-color .12s ease;
    }
    .slot-head:hover { background:color-mix(in srgb,var(--cc-slot-head-bg,var(--cc-card-bg,Canvas)) 88%,var(--cc-card-hover,rgba(127,127,127,.08))); }
    .slot-bar {
      flex:1;display:flex;align-items:center;gap:6px;min-width:0;min-height:36px;
      margin:0;padding:11px var(--cc-card-pad-x,16px) 8px calc(var(--cc-card-pad-x,16px) - 2px);border:0;box-sizing:border-box;text-align:left;cursor:pointer;user-select:none;
      font:inherit;color:inherit;background:transparent;
    }
    .slot-head:has(.slot-action:not([hidden])) .slot-bar { padding-right:4px; }
    .slot[data-collapsed="true"] .slot-bar { padding-top:10px;padding-bottom:10px;padding-right:var(--cc-card-pad-x,16px); }
    .slot-bar:focus-visible { outline:2px solid var(--cc-card-focus, #3a83f7);outline-offset:-2px; }
    .slot-action {
      flex:none;display:grid;place-items:center;width:22px;height:22px;padding:0;
      margin:3px calc(var(--cc-card-pad-x,16px) - 4px) 0 0;border:0;border-radius:6px;
      background:transparent;color:var(--cc-card-fg-muted,color-mix(in srgb,currentColor 52%,transparent));
      cursor:pointer;transition:background-color .14s,color .14s;
    }
    .slot-action[hidden], .slot[data-collapsed="true"] .slot-action { display:none; }
    .slot-action:hover:not(:disabled) { background:var(--cc-card-hover,color-mix(in srgb,currentColor 6%,transparent));color:var(--cc-card-fg,currentColor); }
    .slot-action:focus-visible { outline:2px solid var(--cc-card-focus, #3a83f7);outline-offset:1px; }
    .slot-action:disabled { opacity:.5;cursor:default; }
    .slot-action svg { display:block;width:13px;height:13px;fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round; }
    .slot-action[data-busy] svg { animation:slot-spin .75s linear infinite; }
    @keyframes slot-spin { to { transform:rotate(360deg); } }
    /* setHeader({ actions })：摘要左侧的文字小按钮。有按钮时摘要移出标题条、与按钮并排（button 里不能再嵌 button），
       标题条只留标题与提示；宽度不够时依次压缩提示、摘要、标题，更窄时按钮只留图标，按钮本身始终完整可点。 */
    .slot-head[data-actions] { container-type:inline-size; }
    .slot-head[data-actions] .slot-bar { flex:1 1 auto;padding-right:4px; }
    .slot-head[data-actions] .slot-title { flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis; }
    .slot-head[data-actions] .slot-hint { flex:1 1 0;width:0; }
    .slot-actions { flex:none;display:flex;align-items:center;gap:4px;margin:3px calc(var(--cc-card-pad-x,16px) - 4px) 0 4px; }
    .slot-actions:has(+ .slot-summary:not(:empty):not([data-collapsed-only="true"])) { margin-right:0; }
    .slot-actions[hidden], .slot[data-collapsed="true"] .slot-actions { display:none; }
    .slot-toggle {
      display:inline-flex;align-items:center;gap:4px;height:20px;padding:0 7px 0 6px;border:0;border-radius:6px;box-sizing:border-box;
      font:inherit;font-size:11px;font-weight:450;line-height:1;white-space:nowrap;cursor:pointer;
      background:transparent;color:var(--cc-card-fg-muted,color-mix(in srgb,currentColor 52%,transparent));
      box-shadow:inset 0 0 0 .5px var(--cc-card-border-strong,color-mix(in srgb,currentColor 16%,transparent));
      transition:background-color .14s,color .14s;
    }
    .slot-toggle svg { flex:none;display:block;width:12px;height:12px;fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round; }
    .slot-toggle:hover:not(:disabled) { background:var(--cc-card-hover,color-mix(in srgb,currentColor 6%,transparent));color:var(--cc-card-fg,currentColor); }
    .slot-toggle[aria-pressed="true"] { background:var(--cc-card-active,color-mix(in srgb,currentColor 9%,transparent));color:var(--cc-card-fg,currentColor);font-weight:550; }
    .slot-toggle:focus-visible { outline:2px solid var(--cc-card-focus, #3a83f7);outline-offset:1px; }
    .slot-toggle:disabled { opacity:.5;cursor:default; }
    /* 再窄就只剩一两个字的提示残片，不如不显示。 */
    @container (max-width:350px) { .slot-head[data-actions] .slot-hint { display:none; } }
    @container (max-width:280px) {
      .slot-head[data-actions] .slot-toggle:has(svg) { padding:0 5px; }
      .slot-head[data-actions] .slot-toggle:has(svg) span { display:none; }
    }
    .slot-chev { flex:none;width:13px;height:13px;color:var(--cc-card-fg-muted,color-mix(in srgb,currentColor 50%,transparent));
      transition:transform .16s cubic-bezier(.22,1,.36,1),color .12s ease; }
    .slot-head:hover .slot-chev { color:var(--cc-card-fg,currentColor); }
    .slot[data-collapsed="true"] .slot-chev { transform:rotate(-90deg); }
    .slot-title { flex:none;font-size:12px;font-weight:560;line-height:1.3;color:var(--cc-card-fg,currentColor);white-space:nowrap; }
    .slot-hint { flex:0 2 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
      font-size:11px;font-weight:400;line-height:1.3;
      color:var(--cc-card-fg-muted,color-mix(in srgb,currentColor 46%,transparent));opacity:.78; }
    .slot-hint:empty { display:none; }
    .slot-summary { flex:0 1 auto;margin-left:auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
      font-size:11px;font-weight:450;line-height:1.3;color:var(--cc-card-fg-muted,color-mix(in srgb,currentColor 52%,transparent)); }
    .slot-summary:empty { display:none; }
    .slot-head > .slot-summary { flex:0 9999 auto;min-width:3em;margin-left:0;box-sizing:content-box;text-align:right;cursor:pointer;user-select:none;
      padding:11px var(--cc-card-pad-x,16px) 8px 8px; }
    .slot[data-collapsed="true"] .slot-head > .slot-summary { padding-top:10px;padding-bottom:10px; }
    .slot:not([data-collapsed="true"]) .slot-head:has(.slot-action:not([hidden])) > .slot-summary { padding-right:4px; }
    .slot-summary[data-tone="warn"] { color:var(--cc-warn,#9f4f0c);font-weight:500; }
    .slot-summary[data-tone="danger"] { color:var(--cc-danger,#c42b25);font-weight:500; }
    .slot-summary[data-tone="ok"] { color:var(--cc-ok,#238559);font-weight:500; }
    .slot:not([data-collapsed="true"]) .slot-summary[data-collapsed-only="true"] { display:none; }
    .body { position:relative;display:block;min-width:0; }
    .content { display:block;min-width:0; }
    .content[data-has-slot-bar] { --cc-card-body-pad-top:6px; }
    /* 折叠保留内部 DOM、scrollTop 与正在播放的媒体（不设 display:none 避免重置滚动与媒体状态）。 */
    .slot[data-collapsed="true"] > .body {
      height:0 !important;min-height:0 !important;max-height:0 !important;overflow:hidden !important;
      visibility:hidden;pointer-events:none;
    }
    .slot[data-collapsed="true"] > .error { display:none; }
    .edge-glow {
      position:absolute;left:14px;right:14px;height:2px;border-radius:99px;pointer-events:none;z-index:4;
      background:linear-gradient(90deg,transparent,color-mix(in srgb,var(--cc-card-fg,currentColor) 26%,transparent),transparent);
      opacity:0;transition:opacity .18s ease;
    }
    .edge-glow[data-edge="top"] { top:0; }
    .edge-glow[data-edge="bottom"] { bottom:0; }
    .edge-glow[data-show="true"] { opacity:1; }
    .error { padding:24px 16px;min-height:140px;box-sizing:border-box; }
    .error[hidden],.content[hidden] { display:none; }
    .error p { font-size:12.5px;line-height:1.6;overflow-wrap:anywhere;color:var(--cc-card-fg-muted,inherit); }
    .error button { font:inherit;font-size:12px;font-weight:500;cursor:pointer;padding:6px 12px;
      border:1px solid var(--cc-card-border,color-mix(in srgb,currentColor 14%,transparent));
      border-radius:8px;background:transparent;color:inherit; }
    .error button:hover { background:var(--cc-card-hover,color-mix(in srgb,currentColor 7%,transparent)); }
    .platform-bar { display:flex;align-items:center;justify-content:flex-end;gap:8px;margin-bottom:6px;
      min-width:0;color:var(--cc-card-fg,CanvasText); }
    .platform-bar[hidden], .platform-bar [hidden] { display:none; }
    .platform-bar .brand { display:none;align-items:center;gap:6px;margin-right:auto;min-width:0;
      font-size:12px;font-weight:600;color:var(--cc-card-fg,CanvasText); }
    .platform-bar .brand svg { flex:none;width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.2;
      stroke-linecap:round;stroke-linejoin:round;opacity:.75; }
    .platform-bar p { margin:0 auto 0 0;font-size:12px;color:var(--cc-card-fg-muted,currentColor); }
    .settings-entry { position:relative;display:flex;align-items:center;justify-content:center;gap:4px;height:26px;padding:0 6px 0 8px;
      border:0;border-radius:8px;cursor:pointer;background:transparent;font:inherit;font-size:11.5px;line-height:1;white-space:nowrap;
      color:var(--cc-card-fg-muted,var(--hg-header-color,var(--cc-card-fg-muted, color-mix(in srgb,currentColor 50%,transparent))));
      transition:background-color .14s,color .14s; }
    .settings-entry:hover, .settings-entry[aria-expanded="true"] {
      background:var(--cc-card-hover, color-mix(in srgb,currentColor 7%,transparent));
      color:var(--cc-card-fg, currentColor); }
    .settings-entry:focus-visible { outline:2px solid var(--cc-card-focus, #3a83f7);outline-offset:2px; }
    .settings-entry[data-update]::after { content:"";position:absolute;top:4px;right:3px;width:6px;height:6px;border-radius:50%;
      background:#e5484d;box-shadow:0 0 0 1.5px var(--cc-card-bg,Canvas); }
    .settings-entry svg { flex:none;width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.15;stroke-linecap:round; }
    /* 统一面板模式（如 Antigravity）：所有启用卡片收拢进一张细边大面板，由各区块自身 border-top 分隔，
       与 CSS order / DOM 顺序解耦，且空态或仅开设置页时底边不叠双线。 */
    :host([data-surface="unified"]) .shell {
      position:relative;
      border-radius:var(--cc-card-radius,var(--hg-panel-radius,14px));
      background:var(--cc-card-surface,var(--cc-card-bg,Canvas));
      color:var(--cc-card-fg,CanvasText);
      box-shadow:var(--cc-card-shadow,0 0 0 1px var(--cc-card-border,rgba(17,24,39,.09)));
      overflow:clip;
    }
    /* 宿主模态弹窗被根层叠上下文隔离、原生遮罩无法盖到外层弹层时，由宿主适配器打开兜底蒙层并透传点击。 */
    :host([data-modal-scrim="true"]) { pointer-events:none !important; }
    :host([data-surface="unified"][data-modal-scrim="true"]) .shell::after,
    :host(:not([data-surface="unified"])[data-modal-scrim="true"]) .slot::after {
      content:"";position:absolute;inset:0;border-radius:inherit;z-index:20;pointer-events:none;
      background:var(--cc-modal-scrim,rgba(0,0,0,.22));
    }
    :host([data-surface="unified"]) .shell:not(:has(> .platform-bar:not([hidden]), > #companion-settings:not([hidden]), > .stack > .slot:not([hidden]))) {
      background:transparent;box-shadow:none;
    }
    :host([data-surface="unified"]) .platform-bar {
      margin:0;padding:7px 8px 7px 12px;
      background:color-mix(in srgb,var(--cc-card-fg,currentColor) 2.5%,transparent);
    }
    :host([data-surface="unified"]) .platform-bar .brand { display:inline-flex; }
    :host([data-surface="unified"]) .platform-bar p { margin:0;font-size:11.5px; }
    :host([data-surface="unified"]) .settings-entry { width:24px;height:24px;padding:0;border-radius:6px; }
    :host([data-surface="unified"]) .settings-entry span { display:none; }
    :host([data-surface="unified"]) .stack { gap:0; }
    :host([data-surface="unified"]) .platform-bar[hidden] + .stack,
    :host([data-surface="unified"]) .platform-bar[hidden] + #companion-settings[hidden] + .stack { margin-top:-1px; }
    :host([data-surface="unified"]) .slot {
      border-radius:0;background:transparent;box-shadow:none;
      border-top:1px solid var(--cc-card-border,rgba(17,24,39,.09));
    }
    :host([data-surface="unified"]) .slot[data-nav-flash="true"] {
      box-shadow:inset 0 0 0 1.5px color-mix(in srgb,var(--cc-card-fg,currentColor) 32%,transparent);
    }
    :host([data-surface="unified"]) .slot-bar {
      min-height:32px;padding:7px 12px 6px 11px;
    }
    :host([data-surface="unified"]) .slot-head:has(.slot-action:not([hidden])) .slot-bar {
      padding-right:4px;
    }
    :host([data-surface="unified"]) .slot-action {
      margin:1px 8px 0 0;
    }
    :host([data-surface="unified"]) .slot-actions { margin-top:1px; }
    :host([data-surface="unified"]) .slot-head > .slot-summary,
    :host([data-surface="unified"]) .slot[data-collapsed="true"] .slot-head > .slot-summary { padding:7px 12px 6px 8px; }
    :host([data-surface="unified"]) .slot[data-collapsed="true"] .slot-bar {
      padding-top:7px;padding-bottom:7px;padding-right:12px;
    }
    :host([data-surface="unified"]) .content[data-has-slot-bar] {
      --cc-card-body-pad-top:8px;
    }
    :host([data-surface="unified"]) #companion-settings {
      margin:0;border-radius:0;box-shadow:none;background:transparent;
      border-top:1px solid var(--cc-card-border,rgba(17,24,39,.09));
    }
    :host([data-surface="unified"]) .platform-bar[hidden] ~ #companion-settings { border-top:0; }
    @media (prefers-reduced-motion:reduce) {
      .slot, .slot-bar, .slot-toggle, .slot-chev, .edge-glow { transition:none !important; }
    }
  `;
  const shell = doc.createElement("div");
  shell.className = "shell";
  const platformBar = doc.createElement("div");
  platformBar.className = "platform-bar";
  platformBar.hidden = true;
  const brand = doc.createElement("span");
  brand.className = "brand";
  brand.setAttribute("aria-hidden", "true");
  brand.innerHTML = '<svg viewBox="0 0 16 16"><rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1.4"/><rect x="2.25" y="9" width="4.75" height="4.75" rx="1.4"/><rect x="9" y="9" width="4.75" height="4.75" rx="1.4"/><path d="M11.4 1.9c.2 1.55.8 2.15 2.35 2.35-1.55.2-2.15.8-2.35 2.35-.2-1.55-.8-2.15-2.35-2.35 1.55-.2 2.15-.8 2.35-2.35Z"/></svg><span>Companion</span>';
  const empty = doc.createElement("p");
  empty.hidden = true;
  const settingsButton = doc.createElement("button");
  settingsButton.className = "settings-entry";
  settingsButton.type = "button";
  settingsButton.setAttribute("aria-label", t("Companion 设置", "Companion Settings"));
  settingsButton.setAttribute("aria-expanded", "false");
  settingsButton.setAttribute("aria-controls", "companion-settings");
  settingsButton.title = t("Companion 设置", "Companion Settings");
  settingsButton.innerHTML = `<span>${t("卡片配置", "Settings")}</span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 5h5.25m3.5 0h2.25M2.5 11h2.25m3.5 0h5.25"/><circle cx="9.5" cy="5" r="1.75"/><circle cx="6.5" cy="11" r="1.75"/></svg>`;
  platformBar.append(brand, empty, settingsButton);
  const stack = doc.createElement("div");
  stack.className = "stack";
  shell.append(platformBar, stack);
  root.append(style, shell);

  const slots = new Map();
  let collapseStorage = storage;
  let collapsedIds = readCollapsedSet(collapseStorage);
  let settings;
  let hostVisible = true;
  let updateTimer = null;
  let stopUpdateRefresh = () => {};
  const win = doc.defaultView ?? globalThis;
  const flashTimers = new Map();
  const brakeTimers = new Map();

  const flashEdgeBrake = (slot, dir) => {
    if (!slot?.topGlow || !slot?.bottomGlow) return;
    const target = dir < 0 ? slot.topGlow : slot.bottomGlow;
    const other = dir < 0 ? slot.bottomGlow : slot.topGlow;
    delete other.dataset.show;
    target.dataset.show = "true";
    const prev = brakeTimers.get(slot.id);
    if (prev) win.clearTimeout?.(prev);
    brakeTimers.set(slot.id, win.setTimeout?.(() => {
      delete slot.topGlow.dataset.show;
      delete slot.bottomGlow.dataset.show;
      brakeTimers.delete(slot.id);
    }, 220));
  };

  const scrollHandoff = createScrollHandoff({ onEdgeBrake: flashEdgeBrake });

  const orderedVisibleSlots = () => {
    const domOrder = [...stack.children];
    return [...slots.values()]
      .filter((entry) => !entry.outer.hidden)
      .sort((left, right) => {
        const diff = (Number(left.outer.style.order) || 0) - (Number(right.outer.style.order) || 0);
        if (diff) return diff;
        const domDiff = domOrder.indexOf(left.outer) - domOrder.indexOf(right.outer);
        return domDiff || (left.seq - right.seq);
      });
  };

  // 宿主模态判断由运行时在适配器就绪后接入（setModalProbe），外壳本身不认识任何宿主的遮罩。
  let modalProbe = () => false;
  const nav = createCardNav({
    document: doc,
    host,
    stack,
    locale,
    isModalOpen: () => modalProbe(),
    getItems: () => orderedVisibleSlots().map((entry) => ({
      id: entry.id,
      title: entry.headerTitle,
      summary: entry.headerSummary,
      collapsed: entry.collapsed,
      element: entry.outer
    })),
    isSuppressed: () => !hostVisible || Boolean(settings && !settings.element.hidden),
    onJump: (id, outer) => {
      const entry = slots.get(id);
      if (!entry) return;
      if (entry.collapsed) entry.setCollapsed(false);
      if (outer && typeof outer.scrollTo === "function") {
        const outerRect = outer.getBoundingClientRect();
        const slotRect = entry.outer.getBoundingClientRect();
        const top = Math.max(0, outer.scrollTop + (slotRect.top - outerRect.top) - 6);
        const reduce = Boolean(win.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
        outer.scrollTo({ top, behavior: reduce ? "auto" : "smooth" });
      }
      entry.outer.dataset.navFlash = "true";
      const prev = flashTimers.get(id);
      if (prev) win.clearTimeout?.(prev);
      flashTimers.set(id, win.setTimeout?.(() => {
        delete entry.outer.dataset.navFlash;
        flashTimers.delete(id);
      }, 420));
    }
  });

  // 有新版本要手动处理，或刚自动更新完还没看过说明时，在「卡片配置」上标红点。
  function markUpdate(status) {
    const manual = status?.available && (!status.canApply || !status.auto || status.error) && !status.pending;
    const kind = status?.notice ? "updated" : manual ? "available" : "";
    if (kind) settingsButton.dataset.update = kind; else delete settingsButton.dataset.update;
    settingsButton.title = kind === "updated" ? t("Companion 已更新到 {version}", "Companion updated to {version}", { version: status.notice.to }) : kind === "available"
      ? t("Companion 有新版本 {version}", "Companion {version} available", { version: status.latest.version }) : t("Companion 设置", "Companion Settings");
  }
  const toggleSettings = () => {
    if (!settings) return;
    if (!settings.element.hidden) {
      settings.close();
      nav.scheduleSync();
    } else {
      settingsButton.setAttribute("aria-expanded", "true");
      void settings.open();
      nav.scheduleSync();
    }
  };
  settingsButton.addEventListener("click", toggleSettings);

  let nextSeq = 0;

  function add(manifest, retry) {
    const id = manifest.id;
    const cardTitle = localizeTitle(manifest, locale);
    // 默认 opt-in：避免给尚未适配 data-has-slot-bar 的既有第三方插件增加重复标题栏。
    const collapsible = manifest.layout?.collapsible === true;
    const outer = doc.createElement("section");
    outer.className = "slot";
    outer.dataset.card = id;
    outer.dataset.collapsible = String(collapsible);
    outer.setAttribute("aria-label", cardTitle);

    const ACTION_ICONS = {
      refresh: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.2 8a5.2 5.2 0 1 1-1.3-3.45"/><path d="M13.2 2.8v2.3h-2.3"/></svg>',
      group: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.6 3.6h6.2M5.2 6.6h8.2M2.6 9.8h6.2M5.2 12.8h8.2"/></svg>'
    };
    let head = null;
    let bar = null;
    let titleEl = null;
    let hintEl = null;
    let summaryEl = null;
    let actionEl = null;
    let actionClickHandler = null;
    let actionsEl = null;
    const actionButtons = new Map();
    let onBarWheel = null;
    const onActionClick = (event) => {
      event.stopPropagation();
      try { actionClickHandler?.(); } catch {}
    };
    // 摘要左侧的动作按钮：按 id 复用节点，卡片频繁更新标题时焦点与悬停状态不丢。
    // 按钮与标题条是兄弟节点，点击、键盘触发都不会折叠卡片；阻止冒泡再防宿主或外层监听误认。
    function syncActions(next) {
      const list = (Array.isArray(next) ? next : [])
        .filter((item, index, all) => item && typeof item.id === "string" && item.id && typeof item.onClick === "function"
          && sanitizeHeaderText(item.label) && all.findIndex((other) => other?.id === item.id) === index)
        .slice(0, HEADER_ACTION_LIMIT);
      const keep = new Set(list.map((item) => item.id));
      for (const [actionId, record] of actionButtons) {
        if (keep.has(actionId)) continue;
        record.element.remove();
        actionButtons.delete(actionId);
      }
      list.forEach((item, index) => {
        let record = actionButtons.get(item.id);
        if (!record) {
          const element = doc.createElement("button");
          element.type = "button";
          element.className = "slot-toggle";
          element.dataset.action = item.id;
          record = { element, icon: null, label: null, onClick: null };
          const current = record;
          element.addEventListener("click", (event) => {
            event.stopPropagation();
            try { current.onClick?.(); } catch {}
          });
          actionButtons.set(item.id, record);
        }
        const { element } = record;
        record.onClick = item.onClick;
        const label = sanitizeHeaderText(item.label);
        const iconName = Object.hasOwn(ACTION_ICONS, item.icon) ? item.icon : "";
        if (record.label !== label || record.icon !== iconName) {
          record.label = label;
          record.icon = iconName;
          element.innerHTML = iconName ? ACTION_ICONS[iconName] : "";
          const text = doc.createElement("span");
          text.textContent = label;
          element.append(text);
          element.setAttribute("aria-label", label);
        }
        element.title = sanitizeHeaderText(item.title) || label;
        element.disabled = Boolean(item.disabled);
        // 给了布尔 active 的是开关按钮；没给的是普通动作，不能带 aria-pressed。
        if (typeof item.active === "boolean") element.setAttribute("aria-pressed", String(item.active));
        else element.removeAttribute("aria-pressed");
        if (actionsEl.children[index] !== element) actionsEl.insertBefore(element, actionsEl.children[index] ?? null);
      });
      const shown = list.length > 0;
      if (shown === (summaryEl.parentNode === head)) return;
      actionsEl.hidden = !shown;
      if (shown) {
        head.dataset.actions = "";
        head.insertBefore(summaryEl, actionEl);
        // 摘要移出了标题条，读屏仍要把它和折叠按钮一起念出来。
        bar.setAttribute("aria-describedby", summaryEl.id);
      } else {
        delete head.dataset.actions;
        bar.append(summaryEl);
        bar.removeAttribute("aria-describedby");
      }
    }
    // 摘要在标题条外面时，点它照旧折叠 / 展开；还在标题条里时由标题条自己处理。
    const onSummaryClick = () => { if (summaryEl.parentNode === head) entry.setCollapsed(!entry.collapsed); };
    if (collapsible) {
      head = doc.createElement("div");
      head.className = "slot-head";
      bar = doc.createElement("button");
      bar.type = "button";
      bar.className = "slot-bar";
      bar.setAttribute("aria-expanded", "true");
      bar.innerHTML = '<svg class="slot-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
      titleEl = doc.createElement("span");
      titleEl.className = "slot-title";
      titleEl.textContent = cardTitle;
      hintEl = doc.createElement("span");
      hintEl.className = "slot-hint";
      summaryEl = doc.createElement("span");
      summaryEl.className = "slot-summary";
      summaryEl.id = `slot-summary-${id}`;
      summaryEl.addEventListener("click", onSummaryClick);
      actionsEl = doc.createElement("div");
      actionsEl.className = "slot-actions";
      actionsEl.hidden = true;
      bar.append(titleEl, hintEl, summaryEl);
      actionEl = doc.createElement("button");
      actionEl.type = "button";
      actionEl.className = "slot-action";
      actionEl.hidden = true;
      actionEl.addEventListener("click", onActionClick);
      onBarWheel = (event) => {
        nav.clearPin();
        forwardOuterWheel(event, host);
      };
      head.addEventListener("wheel", onBarWheel, { passive: false });
      head.append(bar, actionsEl, actionEl);
      outer.append(head);
    }

    const body = doc.createElement("div");
    body.className = "body";
    const content = doc.createElement("div");
    content.className = "content";
    content.style.minHeight = `${manifest.layout.minHeight}px`;
    content.style.overflowY = manifest.layout.scroll === "inner" ? "auto" : "visible";
    if (manifest.layout.scroll === "inner") {
      content.style.overscrollBehavior = "contain";
    }
    if (manifest.layout.height === "viewport") {
      content.style.height = "var(--cc-card-height, min(640px, 70vh))";
    }
    if (collapsible) {
      // 通知卡片内部 Shadow DOM 已有平台吸顶标题栏，允许卡片按需隐藏重复大标题。
      content.setAttribute("data-has-slot-bar", "true");
    }
    if (windowsPage) content.setAttribute("data-companion-os", "windows");
    const cardRoot = content.attachShadow({ mode: "open" });

    const topGlow = doc.createElement("div");
    topGlow.className = "edge-glow";
    topGlow.dataset.edge = "top";
    topGlow.setAttribute("aria-hidden", "true");
    const bottomGlow = doc.createElement("div");
    bottomGlow.className = "edge-glow";
    bottomGlow.dataset.edge = "bottom";
    bottomGlow.setAttribute("aria-hidden", "true");
    body.append(content, topGlow, bottomGlow);

    const errorBox = doc.createElement("div");
    errorBox.className = "error";
    errorBox.hidden = true;
    errorBox.setAttribute("role", "alert");
    const title = doc.createElement("strong");
    title.textContent = t("{title} 暂时不可用", "{title} unavailable", { title: cardTitle });
    const message = doc.createElement("p");
    const button = doc.createElement("button");
    button.type = "button";
    button.textContent = t("重试", "Retry");
    button.addEventListener("click", retry);
    errorBox.append(title, message, button);

    outer.append(body, errorBox);
    stack.append(outer);

    const onBarClick = () => { entry.setCollapsed(!entry.collapsed); };
    const onContentWheel = (event) => {
      scrollHandoff.handleWheel(event, { boundary: content, host, slot: entry });
    };

    const syncSummaryDisplay = () => {
      if (!summaryEl) return;
      const useCollapsed = entry.collapsed && entry.headerCollapsedSummary !== null;
      const text = useCollapsed ? entry.headerCollapsedSummary : entry.headerSummary;
      if (summaryEl.textContent !== text) summaryEl.textContent = text;
      const tone = useCollapsed && entry.headerCollapsedTone !== null ? entry.headerCollapsedTone : entry.headerTone;
      if (tone) summaryEl.dataset.tone = tone;
      else delete summaryEl.dataset.tone;
    };

    const entry = {
      id,
      seq: ++nextSeq,
      outer,
      root: cardRoot,
      topGlow,
      bottomGlow,
      collapsible,
      collapsed: false,
      headerTitle: cardTitle,
      headerHint: "",
      headerSummary: "",
      headerCollapsedSummary: null,
      headerTone: "",
      headerCollapsedTone: null,
      // 本卡折叠状态的订阅者（运行时据此把「抽屉可见 ∧ 本卡展开」交给卡片的可见性与 effects 暂停）。
      collapseListeners: new Set(),
      onCollapseChange(listener) {
        if (typeof listener !== "function") return () => {};
        entry.collapseListeners.add(listener);
        return () => entry.collapseListeners.delete(listener);
      },
      setCollapsed(next) {
        if (!collapsible) return false;
        const flag = Boolean(next);
        if (entry.collapsed === flag) return flag;
        entry.collapsed = flag;
        if (flag) {
          outer.dataset.collapsed = "true";
          bar?.setAttribute("aria-expanded", "false");
          content.setAttribute("inert", "");
          collapsedIds.add(id);
        } else {
          delete outer.dataset.collapsed;
          bar?.setAttribute("aria-expanded", "true");
          content.removeAttribute("inert");
          collapsedIds.delete(id);
        }
        syncSummaryDisplay();
        writeCollapsedSet(collapseStorage, collapsedIds);
        nav.scheduleSync();
        if (typeof onCollapse === "function") {
          try { onCollapse(id, flag); } catch { /* 回调出错不影响折叠本身。 */ }
        }
        for (const listener of [...entry.collapseListeners]) {
          try { listener(flag); } catch { /* 回调出错不影响折叠本身。 */ }
        }
        return flag;
      },
      setHeader(next = {}) {
        if (!next || typeof next !== "object") return;
        let changed = false;
        if (Object.hasOwn(next, "title")) {
          const text = sanitizeHeaderText(next.title) || cardTitle;
          if (text !== entry.headerTitle) {
            entry.headerTitle = text;
            if (titleEl) titleEl.textContent = text;
            changed = true;
          }
        }
        if (Object.hasOwn(next, "hint")) {
          const text = sanitizeHeaderText(next.hint);
          if (text !== entry.headerHint) {
            entry.headerHint = text;
            if (hintEl) hintEl.textContent = text;
            changed = true;
          }
        }
        if (hintEl && Object.hasOwn(next, "hintTitle")) {
          const tip = sanitizeHeaderText(next.hintTitle);
          if (tip) hintEl.title = tip;
          else hintEl.removeAttribute("title");
        }
        if (Object.hasOwn(next, "summary")) {
          const text = sanitizeHeaderText(next.summary);
          if (text !== entry.headerSummary) {
            entry.headerSummary = text;
            changed = true;
          }
        }
        if (Object.hasOwn(next, "collapsedSummary")) {
          const text = next.collapsedSummary === null ? null : sanitizeHeaderText(next.collapsedSummary);
          if (text !== entry.headerCollapsedSummary) {
            entry.headerCollapsedSummary = text;
            changed = true;
          }
        }
        if (Object.hasOwn(next, "tone")) {
          entry.headerTone = VALID_HEADER_TONES.has(next.tone) ? next.tone : "";
        }
        if (Object.hasOwn(next, "collapsedTone")) {
          entry.headerCollapsedTone = next.collapsedTone === null ? null
            : VALID_HEADER_TONES.has(next.collapsedTone) ? next.collapsedTone : "";
        }
        syncSummaryDisplay();
        if (summaryEl && Object.hasOwn(next, "collapsedOnly")) {
          if (next.collapsedOnly) summaryEl.dataset.collapsedOnly = "true";
          else delete summaryEl.dataset.collapsedOnly;
        }
        if (actionEl && Object.hasOwn(next, "action")) {
          const act = next.action;
          if (!act || typeof act !== "object" || typeof act.onClick !== "function") {
            actionClickHandler = null;
            actionEl.hidden = true;
          } else {
            actionClickHandler = act.onClick;
            const svg = ACTION_ICONS[act.icon] ?? ACTION_ICONS.refresh;
            if (actionEl.dataset.icon !== (act.icon || "refresh")) {
              actionEl.dataset.icon = act.icon || "refresh";
              actionEl.innerHTML = svg;
            }
            actionEl.setAttribute("aria-label", sanitizeHeaderText(act.label) || t("操作", "Action"));
            actionEl.title = sanitizeHeaderText(act.title || act.label) || "";
            actionEl.disabled = Boolean(act.disabled);
            if (act.busy) actionEl.setAttribute("data-busy", "");
            else actionEl.removeAttribute("data-busy");
            actionEl.hidden = false;
          }
        }
        if (actionsEl && Object.hasOwn(next, "actions")) syncActions(next.actions);
        if (changed) nav.scheduleSync();
      },
      showError(error) {
        body.hidden = true;
        content.hidden = true;
        errorBox.hidden = false;
        message.textContent = error?.message || t("卡片加载失败，请重试", "Failed to load card. Please retry.");
        nav.scheduleSync();
      },
      clearError() {
        body.hidden = false;
        content.hidden = false;
        errorBox.hidden = true;
        nav.scheduleSync();
      },
      remove() {
        entry.collapseListeners.clear();
        button.removeEventListener("click", retry);
        if (bar) bar.removeEventListener("click", onBarClick);
        if (actionEl) actionEl.removeEventListener("click", onActionClick);
        if (summaryEl) summaryEl.removeEventListener("click", onSummaryClick);
        actionButtons.clear();
        if (head && onBarWheel) head.removeEventListener("wheel", onBarWheel);
        content.removeEventListener("wheel", onContentWheel);
        const fTimer = flashTimers.get(id);
        if (fTimer) { win.clearTimeout?.(fTimer); flashTimers.delete(id); }
        const bTimer = brakeTimers.get(id);
        if (bTimer) { win.clearTimeout?.(bTimer); brakeTimers.delete(id); }
        outer.remove();
        slots.delete(id);
        nav.scheduleSync();
      }
    };

    content.addEventListener("wheel", onContentWheel, { passive: false });

    if (bar) {
      bar.addEventListener("click", onBarClick);
      if (collapsedIds.has(id)) entry.setCollapsed(true);
    }

    slots.set(id, entry);
    nav.scheduleSync();
    return entry;
  }

  function reorder(order) {
    // moveBefore 在保留 iframe/视频状态的同时同步辅助技术阅读顺序。
    // 旧 Chromium 使用视觉顺序兜底，不采用会重置 iframe 的 appendChild。
    let anchor = null;
    for (let index = order.length - 1; index >= 0; index--) {
      const slot = slots.get(order[index]);
      if (!slot) continue;
      slot.outer.style.order = String(index);
      if (typeof stack.moveBefore === "function" && slot.outer.nextSibling !== anchor) {
        try { stack.moveBefore(slot.outer, anchor); } catch { /* 断开状态采用 CSS 顺序。 */ }
      }
      anchor = slot.outer;
    }
    nav.scheduleSync();
  }

  return {
    host, root, add, reorder,
    configureCollapseStorage(nextStorage) {
      collapseStorage = nextStorage ?? null;
      collapsedIds = readCollapsedSet(collapseStorage);
      for (const entry of slots.values()) {
        if (entry.collapsible) entry.setCollapsed(collapsedIds.has(entry.id));
      }
    },
    configureSettings({ createSettingsPanel, call, connection, cardSettings, cardTitles, locale: settingsLocale = locale, host: hostInfo = null }) {
      if (settings) return;
      if (typeof createSettingsPanel !== "function") throw new TypeError("configureSettings 需要传入设置面板工厂 createSettingsPanel");
      settings = createSettingsPanel({ document: doc, call, connection, cardSettings, cardTitles, locale: settingsLocale, host: hostInfo, onUpdateStatus: markUpdate, onClose() {
        settingsButton.setAttribute("aria-expanded", "false");
        settingsButton.focus({ preventScroll: true });
        nav.scheduleSync();
      } });
      // 更新状态只读后台本地记录，不访问网络。后台每 6 小时检查一次，结果不会推给页面：
      // 红点在挂载时、每 5 分钟、Codex 窗口回到前台时各同步一次，后台刚发现新版本也能很快标上。
      const refreshUpdate = () => {
        if (!settings || !settings.element.hidden) return;
        Promise.resolve().then(() => call("companion.update.status", {})).then(markUpdate, () => {});
      };
      const refreshVisible = () => { if (doc.visibilityState !== "hidden") refreshUpdate(); };
      refreshUpdate();
      updateTimer = win.setInterval(refreshUpdate, 5 * 60_000);
      updateTimer?.unref?.();
      win.addEventListener?.("focus", refreshVisible);
      doc.addEventListener?.("visibilitychange", refreshVisible);
      stopUpdateRefresh = () => {
        win.clearInterval(updateTimer);
        win.removeEventListener?.("focus", refreshVisible);
        doc.removeEventListener?.("visibilitychange", refreshVisible);
      };
      settings.element.id = "companion-settings";
      shell.insertBefore(settings.element, stack);
      platformBar.hidden = false;
    },
    // 后送来的卡片带着自己的设置时，在设置面板里补上它那一节。
    addCardSettings(entry) { settings?.addCard(entry); },
    setCardTitles(id, titles) { settings?.setCardTitles?.(id, titles); },
    setEmptyState({ enabled, count }) {
      empty.hidden = count > 0;
      empty.textContent = enabled ? t("暂无启用的卡片", "No cards enabled") : t("卡片已关闭", "Cards disabled");
      nav.scheduleSync();
    },
    setVisible(next) {
      hostVisible = Boolean(next);
      nav.scheduleSync();
    },
    syncNav: () => nav.sync(),
    setModalProbe(probe) {
      modalProbe = typeof probe === "function" ? probe : () => false;
      nav.scheduleSync();
    },
    isSettingsOpen: () => Boolean(settings && !settings.element.hidden),
    // 页面整体重新注入（例如卸载插件后卡片目录变化）时，新外框接着打开设置并显示原来的提示。
    settingsState: () => (settings && !settings.element.hidden ? { open: true, notice: settings.notice?.() ?? "" } : null),
    openSettings(notice = "") {
      if (!settings || !settings.element.hidden) return;
      settingsButton.setAttribute("aria-expanded", "true");
      void settings.open({ notice });
      nav.scheduleSync();
    },
    get: (id) => slots.get(id),
    diagnostics: () => ({
      count: slots.size,
      ids: [...slots.keys()],
      collapsed: [...slots.values()].filter((entry) => entry.collapsed).map((entry) => entry.id),
      nav: nav.diagnostics()
    }),
    dispose() {
      settingsButton.removeEventListener("click", toggleSettings);
      stopUpdateRefresh();
      nav.dispose();
      for (const timer of flashTimers.values()) win.clearTimeout?.(timer);
      flashTimers.clear();
      for (const timer of brakeTimers.values()) win.clearTimeout?.(timer);
      brakeTimers.clear();
      settings?.destroy();
      for (const slot of [...slots.values()]) slot.remove();
      host.remove();
    }
  };
}
