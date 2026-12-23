/**
 * 宿主原生侧面板槽位（宿主无关）：Companion 是宿主原生右侧面板槽位里的「另一个面板」。
 *
 * 宿主各有一块原生右侧面板（T3 Code 的会话详情、Codex 的 Summary、Antigravity 的 Overview）。
 * Companion 打开时出现在同一个位置、同样的宽度与样式，两者互斥：开一个，另一个自动收起；
 * 宿主找不到槽位时，适配器退回自己的浮动抽屉，不报错。
 *
 * 分工：适配器只提供宿主特定的选择器与操作（NativePanelProvider），本模块负责宿主无关的部分——
 * - createNativePanelExclusivity：互斥状态机。开 Companion 前用宿主自己的开关关掉原生面板；
 *   原生面板被外部打开（点原生开关、快捷键或其它途径）时让 Companion 收起；原生拒绝关闭时 Companion 让位；
 * - createNativePanelSlot：槽位跟随。覆盖层按槽位容器的矩形与原生面板的放置精确定位（ResizeObserver /
 *   窗口缩放驱动，正文流式输出不触发任何布局读写），层级与原生面板相同；让位经宿主自己的 CSS 变量完成，
 *   首次实测变量确实被宿主样式消费才用，否则叠放；
 * - mirrorNativeToggle：入口按钮复用相邻原生开关的 class 与状态属性词汇（aria-pressed / data-pressed /
 *   data-state），颜色、尺寸、悬停与激活态都由宿主自己的样式决定，不硬编码。
 *
 * NativePanelProvider（适配器实现；每一项都可缺省，缺哪项就退化哪项）：
 * - isNativeOpen(): boolean —— 原生面板此刻是否打开（宿主语义：开关的 aria-pressed、面板节点是否在场）；
 * - closeNative(): boolean —— 用宿主自己的开关关闭原生面板，返回是否真的发起了关闭；
 * - isNativeToggleEvent(event): boolean —— 一次点击是否落在（本槽位的）原生面板开关上；
 * - findSlot(): NativePanelSlot | null —— 当前聊天面板的原生槽位：
 *     { container: Element,                         原生面板的定位容器（原生面板相对它放置）
 *       offsets: { top, right, bottom },            原生面板相对容器的内边距（px）
 *       width: number,                              原生面板宽度（px）
 *       layer?: number,                             原生面板在根层叠上下文里的 z-index（缺省 20）
 *       surfaceClass?: string,                      原生面板表面的 class，覆盖层直接复用宿主样式
 *       room?: (containerWidth, cardWidth) => number, 该宽度下原生面板让正文让出的宽度（0 = 叠放）
 *       roomVariables?: (px) => Record<string,string>, 让位时覆盖到容器上的宿主 CSS 变量
 *       roomProbe?: { selector, property } }        实测让位是否生效：容器内某节点的某个计算样式会随变量变化
 *
 * 本模块不 import 任何东西，每个导出的工厂都自包含（冒烟可以经 toString 注入页面，同各宿主适配器）。
 */

/**
 * 互斥状态机。Companion 开合的事实来源在适配器（isCompanionOpen），原生面板的事实来源在宿主（isNativeOpen）；
 * 本状态机只决定「谁让位」：
 * - beforeCompanionOpen()：Companion 即将打开。原生开着就经 closeNative 关掉（期间原生开关的点击不算用户操作），
 *   进入确认窗口：窗口内原生仍显示视为退场中；窗口结束仍开着视为原生拒绝关闭，Companion 让位（onYield）；
 * - sync()：DOM 变动后由适配器调用。原生从关到开（上升沿）且 Companion 开着 → onYield；返回是否让位；
 * - 捕获阶段监听 eventTarget 上的 click：点在原生开关上（isNativeToggleEvent）且 Companion 开着 → 先收起 Companion，
 *   原生点击照常传播，不劫持原生开关；
 * - cancel()：Companion 关闭时撤销确认窗口。
 */
export function createNativePanelExclusivity({
  isCompanionOpen,
  isNativeOpen,
  closeNative,
  onYield,
  onSettled = null,
  isNativeToggleEvent = null,
  eventTarget = null,
  settleMs = 600,
  now = () => Date.now(),
  setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimer = (id) => globalThis.clearTimeout(id),
  onError = null
} = {}) {
  if (typeof isCompanionOpen !== "function" || typeof isNativeOpen !== "function" || typeof onYield !== "function") {
    throw new TypeError("Native panel exclusivity requires isCompanionOpen, isNativeOpen and onYield");
  }
  const report = (error) => { try { onError?.(error); } catch {} };
  const attempt = (fn, fallback) => { try { return fn(); } catch (error) { report(error); return fallback; } };
  let disposed = false;
  let driving = false;
  // 发起关闭原生面板后的确认窗口：{ until, expired }。
  let closing = null;
  let timer = null;
  // 最近一次观测到的原生开合（上升沿判定用；确认窗口里记为「期望已关」）与最近一次实际读到的原生开合。
  let lastNative = false;
  let observedNative = false;
  let closes = 0;
  let yields = 0;
  let lastYield = null;

  const readNative = () => {
    observedNative = Boolean(attempt(isNativeOpen, false));
    return observedNative;
  };
  const companionOpen = () => Boolean(attempt(isCompanionOpen, false));
  const stopTimer = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  const finishClosing = () => {
    stopTimer();
    closing = null;
  };
  const yieldTo = (reason) => {
    yields += 1;
    lastYield = reason;
    attempt(() => onYield(reason), undefined);
    return true;
  };

  const sync = () => {
    if (disposed) return false;
    const nativeNow = readNative();
    if (closing) {
      if (!nativeNow) {
        finishClosing();
        lastNative = false;
        return false;
      }
      // 退场中：原生面板还在，但这是我们刚发起的关闭，不算外部打开。
      if (!closing.expired && now() < closing.until) return false;
      finishClosing();
      lastNative = true;
      return companionOpen() ? yieldTo("native-refused") : false;
    }
    const rising = nativeNow && !lastNative;
    lastNative = nativeNow;
    return rising && companionOpen() ? yieldTo("native-opened") : false;
  };

  const beforeCompanionOpen = () => {
    if (disposed) return false;
    finishClosing();
    const nativeNow = readNative();
    lastNative = nativeNow;
    if (!nativeNow || typeof closeNative !== "function") return false;
    driving = true;
    let initiated = false;
    try { initiated = Boolean(attempt(closeNative, false)); } finally { driving = false; }
    if (!initiated) return false;
    closes += 1;
    // 期望原生已关；确认窗口结束时再核对一次（原生没有任何 DOM 变动时也能发现它拒绝关闭）。
    lastNative = false;
    closing = { until: now() + settleMs, expired: false };
    timer = setTimer(() => {
      timer = null;
      if (disposed || !closing) return;
      closing.expired = true;
      const yielded = sync();
      if (!yielded) attempt(() => onSettled?.(), undefined);
    }, settleMs);
    return true;
  };

  const onClick = (event) => {
    if (disposed || driving || !companionOpen()) return;
    if (attempt(() => isNativeToggleEvent(event), false)) yieldTo("native-toggle");
  };
  const listening = typeof isNativeToggleEvent === "function" && typeof eventTarget?.addEventListener === "function";
  if (listening) eventTarget.addEventListener("click", onClick, true);

  return {
    beforeCompanionOpen,
    sync,
    cancel: finishClosing,
    isDriving: () => driving,
    isClosing: () => closing !== null,
    // 最近一次 sync / beforeCompanionOpen 实际读到的原生开合（含退场中），调用方据此决定是否先不显示 Companion。
    nativeOpen: () => observedNative,
    diagnostics: () => ({ nativeOpen: lastNative, closing: closing !== null, closes, yields, lastYield }),
    dispose() {
      if (disposed) return;
      disposed = true;
      finishClosing();
      if (listening) eventTarget.removeEventListener("click", onClick, true);
    }
  };
}

/**
 * 槽位跟随：覆盖层精确对齐原生面板的位置。
 * - place()：找槽位、量容器矩形，返回覆盖层的 fixed 定位 { top, right, width, maxHeight, layer, surfaceClass, room, roomTier }；
 *   找不到槽位（或容器不可见、放不下）返回 null，调用方退回浮动抽屉；
 * - 打开期间观察容器尺寸（ResizeObserver 回调里布局已是干净的，读矩形不强制重排），变化时回调 onGeometryChange；
 * - 让位：在容器上加自有标记 data-agent-companion-room，由自有样式表以 !important 覆盖宿主的 CSS 变量；
 *   每个容器首次让位前实测一次变量是否真被宿主样式消费，不生效就叠放（roomTier = "overlay"）；
 * - release()：撤掉让位与观察（关闭时）；dispose() 额外移除自有样式表。
 */
export function createNativePanelSlot({
  document,
  findSlot,
  onGeometryChange = null,
  onError = null,
  styleId = "agent-companion-panel-room"
} = {}) {
  if (!document || typeof findSlot !== "function") throw new TypeError("Native panel slot requires a document and findSlot");
  const window = document.defaultView;
  const ROOM_MARK = "data-agent-companion-room";
  const report = (error) => { try { onError?.(error); } catch {} };
  let disposed = false;
  let current = null;
  let roomContainer = null;
  let roomPx = 0;
  let roomCss = "";
  let observer = null;
  let observed = null;
  let styleElement = null;
  // 每个容器的实测结论：true 生效、false 不生效。容器被宿主换掉后自然重测。
  const roomVerdicts = new WeakMap();
  const originalMarks = new WeakMap();

  const ensureStyle = () => {
    if (styleElement?.isConnected) return styleElement;
    styleElement = document.getElementById?.(styleId) ?? document.createElement("style");
    styleElement.id = styleId;
    (document.head ?? document.documentElement).append(styleElement);
    return styleElement;
  };
  const writeRoomCss = (css) => {
    if (css === roomCss && styleElement?.isConnected) return;
    roomCss = css;
    ensureStyle().textContent = css;
  };
  const declarations = (variables) => Object.entries(variables ?? {})
    .filter(([name, value]) => /^--[\w-]+$/.test(name) && typeof value === "string" && /^[\w\s.%()+\-*/,#]*$/.test(value))
    .map(([name, value]) => `${name}:${value} !important;`).join("");
  const mark = (container) => {
    if (!originalMarks.has(container)) originalMarks.set(container, container.getAttribute(ROOM_MARK));
    if (container.getAttribute(ROOM_MARK) !== "true") container.setAttribute(ROOM_MARK, "true");
  };
  const unmark = (container) => {
    if (!container || !originalMarks.has(container)) return;
    const original = originalMarks.get(container);
    originalMarks.delete(container);
    if (original === null) container.removeAttribute(ROOM_MARK);
    else container.setAttribute(ROOM_MARK, original);
  };
  const clearRoom = () => {
    if (roomContainer) unmark(roomContainer);
    roomContainer = null;
    roomPx = 0;
    if (roomCss) writeRoomCss("");
  };

  // 实测：变量写入后，probe 节点的计算样式必须随之变化（只读样式，不读几何）。写完立即撤掉。
  const verifyRoom = (slot) => {
    const { container } = slot;
    if (roomVerdicts.has(container)) return roomVerdicts.get(container);
    let verdict = false;
    try {
      const probe = slot.roomProbe?.selector ? container.querySelector(slot.roomProbe.selector) : null;
      const read = () => window.getComputedStyle(probe).getPropertyValue(slot.roomProbe.property);
      if (probe && typeof slot.roomVariables === "function") {
        const before = read();
        mark(container);
        writeRoomCss(`[${ROOM_MARK}="true"]{${declarations(slot.roomVariables(97))}}`);
        const after = read();
        verdict = Boolean(before) && before !== after;
      }
    } catch (error) {
      report(error);
      verdict = false;
    } finally {
      unmark(container);
      writeRoomCss("");
    }
    roomVerdicts.set(container, verdict);
    return verdict;
  };

  const applyRoom = (slot, px) => {
    if (!(px > 0) || typeof slot.roomVariables !== "function" || !verifyRoom(slot)) {
      clearRoom();
      return false;
    }
    if (roomContainer && roomContainer !== slot.container) unmark(roomContainer);
    roomContainer = slot.container;
    roomPx = px;
    mark(slot.container);
    writeRoomCss(`[${ROOM_MARK}="true"]{${declarations(slot.roomVariables(px))}}`);
    return true;
  };

  const observe = (container) => {
    if (observed === container) return;
    observer?.disconnect();
    observer = null;
    observed = container;
    if (!container || typeof window?.ResizeObserver !== "function") return;
    let first = true;
    observer = new window.ResizeObserver(() => {
      // 首次回调只是登记时的初始尺寸，place() 刚量过，不重复。
      if (first) { first = false; return; }
      if (!disposed) {
        try { onGeometryChange?.(); } catch (error) { report(error); }
      }
    });
    observer.observe(container);
  };

  const rectOf = (element) => {
    if (!element?.isConnected || typeof element.getBoundingClientRect !== "function") return null;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 ? rect : null;
  };

  const place = ({ widthOverride = null } = {}) => {
    if (disposed) return null;
    let slot = null;
    try { slot = findSlot(); } catch (error) { report(error); slot = null; }
    const container = slot?.container ?? null;
    const connected = Boolean(container?.isConnected);
    const rect = connected ? rectOf(container) : null;
    const offsets = { top: 12, right: 12, bottom: 12, ...(slot?.offsets ?? {}) };
    const baseWidth = Number(slot?.width);
    const minWidth = Number.isFinite(slot?.minWidth) ? slot.minWidth : Math.min(260, baseWidth);
    const requiredWidth = Number.isFinite(widthOverride) && widthOverride > 0 && widthOverride < baseWidth
      ? Math.min(baseWidth, Math.max(minWidth, Math.round(widthOverride)))
      : baseWidth;
    const height = rect ? Math.floor(rect.height - offsets.top - offsets.bottom) : 0;
    // 容器不可见、或连目标宽度都放不下（太窄 / 太矮）时不进槽位；容器仍在场时保留观察，等宿主拉宽后自动回槽。
    if (!slot || !rect || !(baseWidth > 0) || rect.width < requiredWidth + offsets.right || height < 120) {
      current = null;
      clearRoom();
      observe(connected ? container : null);
      return null;
    }
    const maxWidthCap = Number.isFinite(slot.maxWidth) ? slot.maxWidth : 720;
    const maxAvailable = Math.floor(rect.width - offsets.right);
    const maxFitWidth = Math.min(maxAvailable, Math.max(baseWidth, Math.floor(rect.width - offsets.right - 16)));
    const maxWidth = Math.max(minWidth, Math.min(maxWidthCap, maxFitWidth));
    const width = Number.isFinite(widthOverride) && widthOverride > 0
      ? Math.max(minWidth, Math.min(maxWidth, Math.round(widthOverride)))
      : Math.round(baseWidth);
    const viewportWidth = window?.innerWidth || document.documentElement?.clientWidth || rect.right;
    let room = 0;
    try { room = Math.max(0, Math.round(Number(slot.room?.(rect.width, width)) || 0)); } catch (error) { report(error); room = 0; }
    const roomed = applyRoom(slot, room);
    observe(container);
    current = {
      container,
      top: Math.round(rect.top + offsets.top),
      right: Math.max(0, Math.round(viewportWidth - rect.right + offsets.right)),
      width,
      minWidth,
      maxWidth,
      maxHeight: height,
      layer: Number.isFinite(slot.layer) ? slot.layer : 20,
      surfaceClass: typeof slot.surfaceClass === "string" ? slot.surfaceClass : "",
      room: roomed ? roomPx : 0,
      roomTier: room > 0 ? (roomed ? "native" : "overlay") : "none"
    };
    return current;
  };

  const release = () => {
    current = null;
    clearRoom();
    observe(null);
  };

  return {
    place,
    release,
    current: () => current,
    diagnostics: () => (current
      ? { slot: "native", room: current.room, roomTier: current.roomTier, width: current.width, layer: current.layer }
      : { slot: null }),
    dispose() {
      if (disposed) return;
      disposed = true;
      release();
      styleElement?.remove();
      styleElement = null;
    }
  };
}

/**
 * 入口按钮复用相邻原生开关：class 原样照抄（尺寸、颜色、悬停、焦点环、激活态都由宿主样式决定），
 * 激活态按原生开关自己的属性词汇表达——aria-pressed（Toggle）或 aria-expanded（Disclosure）、
 * Base UI 的 data-pressed、Radix 的 data-state（on/off 或 open/closed）。只改自己的按钮，不碰原生节点。
 */
export function mirrorNativeToggle(button, reference, pressed) {
  if (!button) return;
  const on = Boolean(pressed);
  if (reference) {
    const className = typeof reference.className === "string" ? reference.className : reference.getAttribute?.("class") ?? "";
    if (className && button.className !== className) button.className = className;
  }
  const setAttr = (name, value) => {
    if (value === null) {
      if (button.hasAttribute(name)) button.removeAttribute(name);
    } else if (button.getAttribute(name) !== value) button.setAttribute(name, value);
  };
  const usesExpanded = Boolean(reference?.hasAttribute?.("aria-expanded")) && !reference?.hasAttribute?.("aria-pressed");
  setAttr(usesExpanded ? "aria-expanded" : "aria-pressed", String(on));
  setAttr(usesExpanded ? "aria-pressed" : "aria-expanded", null);
  setAttr("data-pressed", on ? "" : null);
  const state = reference?.getAttribute?.("data-state");
  if (state === "on" || state === "off") setAttr("data-state", on ? "on" : "off");
  else if (state === "open" || state === "closed") setAttr("data-state", on ? "open" : "closed");
  else setAttr("data-state", null);
}
