import { createThemeMirror } from "./mirror-theme.mjs";
import { findOuterScroller, forwardOuterWheel } from "./scroll-handoff.mjs";
import { createTranslator } from "../platform/i18n.mjs";

// 左侧纯中性圆点快速定位条（D1）：
// - 仅在可见卡片 ≥ 2 且外层容器高度超过一屏（> 24px）时平滑显示，一屏能看完时自动隐身；
// - 挂载在文档根（id="agent-companion-nav"）并通过 createThemeMirror 跟随宿主亮暗色，不挤占卡片宽度；
// - 顶部阅读线 Scroll-Spy + 点击目标即时锁定（用户主动滚动立刻恢复实时跟随）；
// - 鼠标在圆点条上滚动滚轮直接驱动外层容器滚动。

const OVERFLOW_THRESHOLD_PX = 24;
const MIN_LEFT_GUTTER_PX = 24;
const READING_LINE_OFFSET_PX = 48;
const PIN_SETTLE_IDLE_MS = 160;
const PIN_SETTLE_MAX_MS = 1200;
// 通用模态语义（ARIA、原生 dialog 与常见组件库遮罩）；宿主自己的模态遮罩由适配器的 isModalOpen() 判断。
const MODAL_SELECTOR = '[aria-modal="true"], [role="alertdialog"], dialog:modal, [data-radix-dialog-overlay], [data-base-ui-backdrop], [data-slot="dialog-overlay"], [data-slot="dialog-backdrop"]';

const STYLE = `
  :host {
    color-scheme: light dark;
    font-family: var(--cc-card-font, var(--hg-font-family, -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif));
    -webkit-font-smoothing: antialiased;
    letter-spacing: -.006em;
    --nav-fg: var(--cc-card-fg, CanvasText);
    --nav-bg: var(--cc-card-bg, Canvas);
    --nav-muted: var(--cc-card-fg-muted, color-mix(in srgb, var(--nav-fg) 52%, transparent));
    --nav-border: var(--cc-card-border-strong, var(--cc-card-border, color-mix(in srgb, var(--nav-fg) 15%, transparent)));
    --dot-idle: color-mix(in srgb, var(--nav-fg) 22%, transparent);
    --dot-hover: color-mix(in srgb, var(--nav-fg) 52%, transparent);
    --dot-active: var(--nav-fg);
  }
  * { box-sizing: border-box; }
  .rail {
    position: fixed;
    left: 0;
    top: 0;
    transform: translate(-100%, -50%);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 7px 4px;
    border-radius: 999px;
    pointer-events: auto;
    user-select: none;
    -webkit-app-region: no-drag;
    opacity: 1;
    transition: opacity .16s ease, background-color .16s ease, box-shadow .16s ease;
  }
  .rail[data-hidden="true"] {
    opacity: 0;
    pointer-events: none;
  }
  .rail[hidden] { display: none; }
  .rail:hover,
  .rail:focus-within {
    background: color-mix(in srgb, var(--nav-bg) 90%, transparent);
    box-shadow: 0 0 0 .5px var(--nav-border), 0 8px 24px rgba(0, 0, 0, .12), 0 2px 6px rgba(0, 0, 0, .05);
  }
  .dot {
    all: unset;
    position: relative;
    cursor: pointer;
    width: 14px;
    height: 14px;
    display: grid;
    place-items: center;
    border-radius: 999px;
  }
  .dot:focus-visible {
    outline: 2px solid var(--cc-card-focus, #3a83f7);
    outline-offset: 1px;
  }
  .mark {
    width: 5px;
    height: 5px;
    border-radius: 999px;
    background: var(--dot-idle);
    transition: width .16s cubic-bezier(.22, 1, .36, 1), height .16s cubic-bezier(.22, 1, .36, 1), background-color .14s ease, transform .14s ease;
  }
  .dot:hover .mark {
    background: var(--dot-hover);
    transform: scale(1.18);
  }
  .dot[data-active="true"] .mark {
    width: 5px;
    height: 16px;
    background: var(--dot-active);
    transform: none;
  }
  .dot[data-collapsed="true"] .mark {
    background: transparent;
    box-shadow: inset 0 0 0 1.4px var(--dot-hover);
  }
  .dot[data-collapsed="true"][data-active="true"] .mark {
    box-shadow: inset 0 0 0 1.5px var(--dot-active);
  }
  .tip {
    position: absolute;
    right: calc(100% + 9px);
    top: 50%;
    transform: translateY(-50%) translateX(4px);
    opacity: 0;
    pointer-events: none;
    white-space: nowrap;
    max-width: 220px;
    padding: 4px 9px;
    border-radius: 8px;
    background: var(--nav-bg);
    color: var(--nav-fg);
    box-shadow: 0 0 0 .5px var(--nav-border), 0 10px 26px rgba(0, 0, 0, .14), 0 2px 6px rgba(0, 0, 0, .06);
    font-size: 11.5px;
    font-weight: 500;
    line-height: 1.35;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    transition: opacity .12s ease, transform .14s cubic-bezier(.22, 1, .36, 1);
  }
  .tip-title {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .tip-meta {
    font-size: 10.5px;
    font-weight: 450;
    color: var(--nav-muted);
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .tip-meta:empty { display: none; }
  .dot:hover .tip,
  .dot:focus-visible .tip {
    opacity: 1;
    transform: translateY(-50%) translateX(0);
  }
  @media (prefers-reduced-motion: reduce) {
    .rail, .mark, .tip { transition: none !important; }
  }
`;

export function createCardNav({
  document: doc,
  host,
  stack,
  getItems,
  isSuppressed = () => false,
  isModalOpen = () => false,
  onJump = () => {},
  locale = "zh-CN"
} = {}) {
  const t = createTranslator(locale);
  const win = doc?.defaultView ?? null;
  const supported = Boolean(doc?.documentElement?.append && win?.getComputedStyle);
  const mirror = supported ? createThemeMirror({ doc, source: host }) : null;

  let navHost = null;
  let railEl = null;
  let outerScroller = null;
  let resizeObserver = null;
  let modalObserver = null;
  let activeModal = null;
  let disposed = false;
  let visible = false;
  let activeId = null;
  let pinnedId = null;
  let pinLocked = false;
  let pinTimer = 0;
  let pinDeadline = 0;
  let syncFrame = 0;
  let renderedSignature = "";
  let currentItems = [];

  const clearPin = () => {
    pinLocked = false;
    pinnedId = null;
    pinDeadline = 0;
    if (pinTimer) {
      win?.clearTimeout(pinTimer);
      pinTimer = 0;
    }
  };

  const unlockPin = () => {
    pinLocked = false;
    pinDeadline = 0;
    if (pinTimer) {
      win?.clearTimeout(pinTimer);
      pinTimer = 0;
    }
  };

  const schedulePinUnlock = (delay = PIN_SETTLE_IDLE_MS) => {
    if (!pinLocked) return;
    if (pinTimer) win?.clearTimeout(pinTimer);
    const remaining = pinDeadline ? Math.max(0, pinDeadline - Date.now()) : delay;
    if (remaining <= 0) {
      unlockPin();
      return;
    }
    pinTimer = win?.setTimeout(() => {
      pinTimer = 0;
      unlockPin();
    }, Math.min(delay, remaining)) ?? 0;
  };

  const onOuterScroll = () => {
    if (pinLocked) {
      schedulePinUnlock(PIN_SETTLE_IDLE_MS);
    } else if (pinnedId) {
      pinnedId = null;
    }
    updateSpy();
  };

  const onOuterScrollEnd = () => {
    if (pinLocked) unlockPin();
  };

  const onOuterInteract = () => {
    if (pinnedId || pinLocked) clearPin();
  };

  const attachOuter = (nextOuter) => {
    if (outerScroller === nextOuter) return;
    if (outerScroller) {
      outerScroller.removeEventListener("scroll", onOuterScroll);
      outerScroller.removeEventListener("scrollend", onOuterScrollEnd);
      outerScroller.removeEventListener("wheel", onOuterInteract);
      outerScroller.removeEventListener("pointerdown", onOuterInteract);
      resizeObserver?.unobserve(outerScroller);
    }
    outerScroller = nextOuter;
    if (outerScroller) {
      outerScroller.addEventListener("scroll", onOuterScroll, { passive: true });
      outerScroller.addEventListener("scrollend", onOuterScrollEnd, { passive: true });
      outerScroller.addEventListener("wheel", onOuterInteract, { passive: true });
      outerScroller.addEventListener("pointerdown", onOuterInteract, { passive: true });
      resizeObserver?.observe(outerScroller);
    }
  };

  const ensureMounted = () => {
    if (!supported || disposed) return false;
    if (navHost?.isConnected) return true;
    navHost = doc.createElement("div");
    navHost.id = "agent-companion-nav";
    navHost.style.cssText = "all:initial !important;position:fixed !important;inset:0 !important;z-index:2147483646 !important;"
      + "pointer-events:none !important;color-scheme:light dark !important";
    const shadow = navHost.attachShadow({ mode: "open" });
    const style = doc.createElement("style");
    style.textContent = STYLE;
    railEl = doc.createElement("nav");
    railEl.className = "rail";
    railEl.dataset.hidden = "true";
    railEl.inert = true;
    railEl.setAttribute("aria-label", t("卡片快速定位", "Quick jump to cards"));
    railEl.addEventListener("wheel", (event) => {
      if (!visible) return;
      clearPin();
      forwardOuterWheel(event, host);
    }, { passive: false });
    shadow.append(style, railEl);
    doc.documentElement.append(navHost);
    mirror?.attach(navHost);
    return true;
  };

  const applyActive = (id) => {
    activeId = id ?? null;
    if (!railEl) return;
    for (const button of railEl.querySelectorAll(".dot")) {
      button.dataset.active = String(button.dataset.card === activeId);
    }
  };

  const renderDots = (items) => {
    currentItems = items;
    if (!railEl) return;
    const signature = items.map((item) => `${item.id}\u0000${item.title}\u0000${item.summary}\u0000${item.collapsed ? 1 : 0}`).join("\u0001");
    if (signature === renderedSignature) {
      applyActive(activeId);
      return;
    }
    renderedSignature = signature;
    railEl.replaceChildren(...items.map((item) => {
      const button = doc.createElement("button");
      button.type = "button";
      button.className = "dot";
      button.dataset.card = item.id;
      button.dataset.collapsed = String(Boolean(item.collapsed));
      button.dataset.active = String(item.id === activeId);
      button.setAttribute("aria-label", t("定位到 {title}", "Jump to {title}", { title: item.title }));
      const mark = doc.createElement("span");
      mark.className = "mark";
      const tip = doc.createElement("span");
      tip.className = "tip";
      const title = doc.createElement("span");
      title.className = "tip-title";
      title.textContent = item.title;
      const meta = doc.createElement("span");
      meta.className = "tip-meta";
      meta.textContent = item.summary || "";
      tip.append(title, meta);
      button.append(mark, tip);
      button.addEventListener("click", (event) => {
        if (!visible) return;
        event.preventDefault();
        event.stopPropagation();
        pinnedId = item.id;
        pinLocked = true;
        pinDeadline = Date.now() + PIN_SETTLE_MAX_MS;
        schedulePinUnlock(650);
        applyActive(item.id);
        onJump(item.id, outerScroller);
      });
      return button;
    }));
  };

  const updateSpy = () => {
    if (!visible || !outerScroller || !currentItems.length) return;
    if (pinnedId && currentItems.some((item) => item.id === pinnedId)) {
      applyActive(pinnedId);
      return;
    }
    const outerRect = outerScroller.getBoundingClientRect();
    let next = currentItems[0];
    if (outerScroller.scrollTop <= 2) {
      next = currentItems[0];
    } else if (outerScroller.scrollTop + outerScroller.clientHeight >= outerScroller.scrollHeight - 2) {
      next = currentItems[currentItems.length - 1];
    } else {
      const lineY = outerRect.top + READING_LINE_OFFSET_PX;
      for (const item of currentItems) {
        if (item.element.getBoundingClientRect().top <= lineY) next = item;
        else break;
      }
    }
    applyActive(next?.id ?? null);
  };

  const isModalVisible = (el) => {
    if (!el || el === host || el === navHost || host?.contains?.(el) || navHost?.contains?.(el)) return false;
    if (el.hidden || el.getAttribute?.("aria-hidden") === "true" || el.getAttribute?.("data-state") === "closed") return false;
    const style = win?.getComputedStyle?.(el);
    if (style) {
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
      if (Number.parseFloat(style.opacity) <= 0 && style.pointerEvents === "none") return false;
    }
    if (typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
    }
    return true;
  };

  const adapterYielded = () => host?.dataset?.modalYielded === "true" || host?.dataset?.modalScrim === "true";
  const hasHostModal = () => {
    activeModal = null;
    if (adapterYielded()) return true;
    try { if (isModalOpen()) return true; } catch {}
    const candidates = doc.querySelectorAll?.(MODAL_SELECTOR);
    if (candidates) {
      for (const el of candidates) {
        if (isModalVisible(el)) {
          activeModal = el;
          return true;
        }
      }
      return false;
    }
    return Boolean(doc.querySelector?.(MODAL_SELECTOR));
  };

  const hide = () => {
    visible = false;
    if (railEl) {
      railEl.dataset.hidden = "true";
      railEl.inert = true;
    }
  };

  // 导航在文档根上，不会随抽屉降层。模态出现时跳过淡出，连同当前悬停的提示立即退出命中和布局。
  const yieldToModal = () => {
    clearPin();
    attachOuter(null);
    hide();
    if (railEl) railEl.hidden = true;
  };

  const resolveHostLayer = () => {
    if (!outerScroller) return "2147483646";
    const parent = outerScroller.parentElement;
    if ((parent !== doc.documentElement && parent !== doc.body)
      || !outerScroller.hasAttribute?.("data-agent-companion-scroller")) {
      return "2147483646";
    }
    const style = win?.getComputedStyle?.(outerScroller);
    if (style?.position !== "fixed") return "2147483646";
    const rawZ = style?.zIndex ?? outerScroller.style?.zIndex ?? "";
    const parsed = Number.parseInt(rawZ, 10);
    return Number.isFinite(parsed) ? String(parsed) : "2147483646";
  };

  const sync = () => {
    if (!supported || disposed) return;
    if (!host?.isConnected || isSuppressed()) {
      attachOuter(null);
      hide();
      return;
    }
    if (doc.fullscreenElement || hasHostModal()) return yieldToModal();
    const items = getItems();
    const outer = findOuterScroller(host);
    attachOuter(outer);
    if (!outer || items.length < 2) {
      hide();
      return;
    }
    const hostRect = host.getBoundingClientRect();
    const outerRect = outer.getBoundingClientRect();
    const overflow = outer.scrollHeight > outer.clientHeight + OVERFLOW_THRESHOLD_PX;
    const anchorX = Math.min(hostRect.left, outerRect.left) - 6;
    if (!overflow || hostRect.width < 1 || hostRect.height < 1 || outerRect.height < 1 || anchorX < MIN_LEFT_GUTTER_PX) {
      hide();
      return;
    }
    if (!ensureMounted()) return;
    const nextLayer = resolveHostLayer();
    if (navHost.style.getPropertyValue("z-index") !== nextLayer) {
      navHost.style.setProperty("z-index", nextLayer, "important");
    }
    mirror?.sync();
    renderDots(items);
    const centerY = Math.round(Math.max(48, Math.min(win.innerHeight - 48, outerRect.top + outerRect.height / 2)));
    const leftPx = `${Math.round(anchorX)}px`;
    const topPx = `${centerY}px`;
    if (railEl.style.left !== leftPx) railEl.style.left = leftPx;
    if (railEl.style.top !== topPx) railEl.style.top = topPx;
    visible = true;
    railEl.hidden = false;
    railEl.dataset.hidden = "false";
    railEl.inert = false;
    updateSpy();
  };

  const scheduleSync = () => {
    if (!supported || disposed || syncFrame) return;
    if (typeof win.requestAnimationFrame === "function") {
      syncFrame = win.requestAnimationFrame(() => {
        syncFrame = 0;
        sync();
      });
    } else {
      sync();
    }
  };

  // 弹窗不一定改变抽屉尺寸。只检查增删的子树和模态属性，避免正文流式输出触发全页查询。
  const modalChanged = ({ type, target, addedNodes, attributeName }) => {
    if (type === "childList") {
      if (activeModal && !activeModal.isConnected) return true;
      for (const node of addedNodes) {
        if (node.nodeType === 1 && (node.matches(MODAL_SELECTOR) || node.querySelector(MODAL_SELECTOR))) return true;
      }
      return false;
    }
    // 也要识别撤销模态属性的情况，此时选择器已不再匹配。
    return target === host || target === activeModal || target.matches(MODAL_SELECTOR)
      || (attributeName === "hidden" && target.querySelector(MODAL_SELECTOR));
  };

  // 使用 scheduleSync（rAF 合并）避免在 adapter.position() 同步重排循环内触发嵌套强制布局。
  const onHostLayout = (event) => {
    const detail = event?.detail;
    if (detail?.immediate && visible && railEl && navHost?.isConnected && !disposed && !isSuppressed()) {
      if (Number.isFinite(detail.left)) {
        const anchorX = Math.round(detail.left - 6);
        if (anchorX < MIN_LEFT_GUTTER_PX) {
          hide();
        } else {
          const leftPx = `${anchorX}px`;
          if (railEl.style.left !== leftPx) railEl.style.left = leftPx;
        }
      }
      if (detail.zIndex !== undefined && detail.zIndex !== "") {
        const parsed = Number.parseInt(String(detail.zIndex), 10);
        if (Number.isFinite(parsed)) {
          const nextLayer = String(parsed);
          if (navHost.style.getPropertyValue("z-index") !== nextLayer) {
            navHost.style.setProperty("z-index", nextLayer, "important");
          }
        }
      }
    }
    scheduleSync();
  };
  if (supported) {
    if (typeof win.ResizeObserver === "function") {
      resizeObserver = new win.ResizeObserver(scheduleSync);
      if (host) resizeObserver.observe(host);
      if (stack) resizeObserver.observe(stack);
    }
    if (typeof win.MutationObserver === "function" && host) {
      modalObserver = new win.MutationObserver((records) => {
        // 适配器可能在 rAF 内才写入让位标记，不能再等下一帧才隐藏。
        if (disposed || isSuppressed()) return;
        if (adapterYielded()) {
          if (visible) yieldToModal();
        } else if (records.some(modalChanged)) scheduleSync();
      });
      modalObserver.observe(host, { attributes: true, attributeFilter: ["data-modal-yielded", "data-modal-scrim"] });
      if (doc.body) modalObserver.observe(doc.body, {
        subtree: true, childList: true, attributes: true,
        attributeFilter: ["aria-modal", "role", "open", "aria-hidden", "hidden", "data-state", "data-slot", "data-open", "data-radix-dialog-overlay", "data-base-ui-backdrop"]
      });
    }
    host?.addEventListener?.("agent-companion:layout", onHostLayout);
    win.addEventListener("resize", scheduleSync);
    doc.addEventListener("fullscreenchange", scheduleSync);
  }

  return Object.freeze({
    sync,
    scheduleSync,
    clearPin,
    diagnostics: () => ({ visible, active: activeId, count: currentItems.length }),
    dispose() {
      if (disposed) return;
      disposed = true;
      clearPin();
      if (syncFrame) {
        win?.cancelAnimationFrame?.(syncFrame);
        syncFrame = 0;
      }
      attachOuter(null);
      modalObserver?.disconnect();
      activeModal = null;
      resizeObserver?.disconnect();
      resizeObserver = null;
      host?.removeEventListener?.("agent-companion:layout", onHostLayout);
      win?.removeEventListener?.("resize", scheduleSync);
      doc?.removeEventListener?.("fullscreenchange", scheduleSync);
      mirror?.disconnect();
      navHost?.remove();
      navHost = null;
      railEl = null;
      currentItems = [];
      renderedSignature = "";
      visible = false;
      activeId = null;
    }
  });
}
