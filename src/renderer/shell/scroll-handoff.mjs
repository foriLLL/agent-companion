// 边界停顿 + 二次续滑（Momentum-Gated Scroll Handoff）：
// 内部可滚卡片（如红果、Emby）保留 overscroll-behavior: contain，一次连续惯性滑到顶/底边界时先稳稳刹停，
// 避免把下一张卡片顶走；短暂停顿（默认 180ms）后再次起手，或原本就停在边界上直接滑动时，
// 自动将纵向滚轮位移接力给平台自有的外层卡片容器（只认带平台标记的容器，绝不接管或透传给宿主正文对话）。

export const DEFAULT_HANDOFF_PAUSE_MS = 180;
export const OUTER_SCROLLER_ATTR = "data-agent-companion-scroller";
const CODEX_SCROLL_ROOT_ATTR = "data-agent-companion-scroll-root";
const LINE_HEIGHT_PX = 16;

function isScrollableOverflow(value) {
  return value === "auto" || value === "scroll" || value === "overlay";
}

function getComputed(node) {
  return node?.ownerDocument?.defaultView?.getComputedStyle?.(node) ?? null;
}

function isManagedOuterScroller(node) {
  return Boolean(node?.hasAttribute?.(OUTER_SCROLLER_ATTR) || node?.hasAttribute?.(CODEX_SCROLL_ROOT_ATTR));
}

function isAtEdge(scroller, dir) {
  if (dir < 0) return scroller.scrollTop <= 0.5;
  return scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1;
}

/**
 * 向上跨 ShadowRoot 寻找平台自有的外层纵向滚动容器（带 data-agent-companion-scroller 或
 * data-agent-companion-scroll-root 标记）。遇到未标记的宿主容器或文档根时返回 null，绝不误操作宿主对话区。
 */
export function findOuterScroller(start) {
  let node = start;
  const doc = start?.ownerDocument;
  while (node) {
    node = node.parentElement ?? (node.parentNode?.nodeType === 11 ? node.parentNode.host : null);
    if (!node || node === doc?.documentElement || node === doc?.body) break;
    if (!isManagedOuterScroller(node)) continue;
    const style = getComputed(node);
    if (style && isScrollableOverflow(style.overflowY)) return node;
  }
  return null;
}

/**
 * 收集事件路径上位于卡片边界（boundary）内、所有真正可纵向滚动的容器（由内到外）。
 * 若途经独立顶层浮层（position: fixed 或带 popover 属性），返回 blocked: true 不接管。
 */
export function findInnerScrollers(event, boundary) {
  const path = typeof event.composedPath === "function" ? event.composedPath() : [event.target];
  const scrollers = [];
  for (const node of path) {
    if (!node || node.nodeType !== 1) continue;
    const style = getComputed(node);
    if (style) {
      if (node !== boundary && (style.position === "fixed" || node.hasAttribute?.("popover"))) {
        return { blocked: true, scrollers: [] };
      }
      if (isScrollableOverflow(style.overflowY) && node.scrollHeight > node.clientHeight + 1) {
        scrollers.push(node);
      }
    }
    if (node === boundary) break;
  }
  return { blocked: false, scrollers };
}

/** 把不同 deltaMode（像素 / 行 / 页）统一换算为像素位移。 */
export function normalizeWheelDeltaY(event, pageHeight = 400) {
  const raw = Number(event.deltaY) || 0;
  if (!raw) return 0;
  if (event.deltaMode === 1) return raw * LINE_HEIGHT_PX;
  if (event.deltaMode === 2) return raw * Math.max(100, pageHeight);
  return raw;
}

/** 直接将纵向滚轮位移转发给平台外层容器（供卡片标题条与左侧定位点点条使用）；外层已到边界时仍吞掉事件避免透传宿主。 */
export function forwardOuterWheel(event, host, { onForward } = {}) {
  if (event.ctrlKey || event.defaultPrevented) return false;
  if (Math.abs(event.deltaX || 0) >= Math.abs(event.deltaY || 0) || !event.deltaY) return false;
  const outer = findOuterScroller(host);
  if (!outer) return false;
  const deltaY = normalizeWheelDeltaY(event, outer.clientHeight);
  if (!deltaY) return false;
  event.preventDefault();
  if (outer.scrollHeight <= outer.clientHeight + 1) return true;
  const dir = deltaY > 0 ? 1 : -1;
  if (isAtEdge(outer, dir)) return true;
  outer.scrollTop += deltaY;
  onForward?.(outer, deltaY);
  return true;
}

/**
 * 创建可复用的内层→外层滚动接力状态机。
 * 状态按卡片边界内最外层可滚节点挂在 WeakMap 中，卡片切换内部视图或卸载时自动回收。
 */
export function createScrollHandoff({ pauseMs = DEFAULT_HANDOFF_PAUSE_MS, now = () => (typeof performance !== "undefined" ? performance.now() : Date.now()), onEdgeBrake, onHandoff } = {}) {
  const states = new WeakMap();
  const stateOf = (scroller) => {
    let entry = states.get(scroller);
    if (!entry) {
      entry = { lastWheelAt: -Infinity, lockedDir: 0, unlockedDir: 0, brakeCount: 0, minBrakeDelta: Infinity };
      states.set(scroller, entry);
    }
    return entry;
  };

  return Object.freeze({
    /**
     * 处理来自某张卡片 .content 的 wheel 事件。
     * 返回 "ignored" | "inner" | "brake" | "handoff" | "boundary-end" 便于测试断言。
     */
    handleWheel(event, { boundary, host, slot } = {}) {
      if (!event || event.ctrlKey || event.defaultPrevented) return "ignored";
      if (Math.abs(event.deltaX || 0) >= Math.abs(event.deltaY || 0) || !event.deltaY) return "ignored";
      const { blocked, scrollers } = findInnerScrollers(event, boundary);
      if (blocked || !scrollers.length) return "ignored";
      const outer = findOuterScroller(host);
      if (!outer || outer.scrollHeight <= outer.clientHeight + 1) return "ignored";

      const deltaY = normalizeWheelDeltaY(event, outer.clientHeight);
      if (!deltaY) return "ignored";
      const dir = deltaY > 0 ? 1 : -1;
      const absDelta = Math.abs(deltaY);
      const timestamp = now();
      // 只有卡片内整条滚动链全部到达该方向边界时才进入刹停/外层接力；若任一中间层仍可滚动则交还浏览器原生处理。
      const chainKey = scrollers[scrollers.length - 1];
      const state = stateOf(chainKey);
      const anyInnerCanScroll = scrollers.some((scroller) => !isAtEdge(scroller, dir));
      const isNewGesture = timestamp - state.lastWheelAt > pauseMs;

      if (anyInnerCanScroll) {
        state.lockedDir = dir;
        state.unlockedDir = 0;
        state.brakeCount = 0;
        state.minBrakeDelta = Infinity;
        state.lastWheelAt = timestamp;
        return "inner";
      }

      const outerCanScroll = !isAtEdge(outer, dir);

      if (state.unlockedDir === dir) {
        event.preventDefault();
        state.lastWheelAt = timestamp;
        if (!outerCanScroll) return "boundary-end";
        outer.scrollTop += deltaY;
        onHandoff?.(slot, outer, dir);
        return "handoff";
      }

      // 解锁条件：
      // 1. 距离上次滚轮停顿超过 pauseMs，属于新一轮主动滑动；
      // 2. 起手时本就已经停在该侧边界（不是刚从内层滚着撞过来的）；
      // 3. 触控板惯性衰减到极慢后出现明显二次加速拨动（仅像素模式）。
      const decisiveReSwipe = event.deltaMode === 0
        && state.brakeCount >= 2 && state.minBrakeDelta <= 6 && absDelta >= state.minBrakeDelta * 3 + 12;
      if (isNewGesture || state.lockedDir !== dir || decisiveReSwipe) {
        state.lockedDir = 0;
        state.unlockedDir = dir;
        state.brakeCount = 0;
        state.minBrakeDelta = Infinity;
        state.lastWheelAt = timestamp;
        event.preventDefault();
        if (!outerCanScroll) return "boundary-end";
        outer.scrollTop += deltaY;
        onHandoff?.(slot, outer, dir);
        return "handoff";
      }

      // 同一波连续惯性刚撞到卡片边界：原地刹停并给轻微边界反馈，防止把下一张卡片顶走。
      event.preventDefault();
      state.brakeCount += 1;
      state.minBrakeDelta = Math.min(state.minBrakeDelta, absDelta);
      state.lastWheelAt = timestamp;
      onEdgeBrake?.(slot, dir);
      return "brake";
    }
  });
}
