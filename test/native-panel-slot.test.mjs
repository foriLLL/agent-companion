import assert from "node:assert/strict";
import test from "node:test";
import {
  createNativePanelExclusivity,
  createNativePanelSlot,
  mirrorNativeToggle
} from "../src/renderer/shell/native-panel-slot.mjs";
import { createFloatingDrawerAdapter } from "../src/renderer/shell/floating-drawer.mjs";
import { createCardNav } from "../src/renderer/shell/card-nav.mjs";

// ---------- 假时钟与假 DOM（只实现被测代码用到的部分） ----------

function fakeTimers() {
  let nextId = 1;
  const pending = new Map();
  return {
    setTimer: (fn, ms) => { const id = nextId++; pending.set(id, { fn, ms }); return id; },
    clearTimer: (id) => { pending.delete(id); },
    pending: () => pending.size,
    fireAll() {
      for (const [id, { fn }] of [...pending]) { pending.delete(id); fn(); }
    }
  };
}

class FakeElement {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.dataset = {};
    this.hidden = false;
    this.id = "";
    this.className = "";
    this.textContent = "";
    this.listeners = new Map();
    this.classList = { contains: (name) => String(this.className).split(/\s+/).includes(name) };
    const props = new Map();
    this.style = {
      _props: props,
      set cssText(value) { this._css = String(value); },
      get cssText() { return this._css ?? ""; },
      setProperty(name, value) { props.set(name, String(value)); },
      getPropertyValue(name) { return props.get(name) ?? ""; },
      getPropertyPriority() { return ""; },
      removeProperty(name) { props.delete(name); }
    };
    this.rect = null;
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  append(...nodes) {
    for (const node of nodes) {
      node.parentNode?.children.splice(node.parentNode.children.indexOf(node), 1);
      node.parentNode = this;
      this.children.push(node);
    }
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }
  get parentElement() { return this.parentNode; }
  replaceChildren(...nodes) {
    for (const child of [...this.children]) child.remove();
    this.append(...nodes);
  }
  contains(node) { return node === this || this.children.some((child) => child.contains(node)); }
  get isConnected() {
    if (this === this.ownerDocument.documentElement) return true;
    return Boolean(this.parentNode?.isConnected || this.host?.isConnected);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  dispatchEvent(event) {
    const payload = typeof event === "string" ? { type: event, target: this } : { target: this, ...event };
    for (const fn of [...(this.listeners.get(payload.type) ?? [])]) fn(payload);
    return true;
  }
  click() { for (const fn of this.listeners.get("click") ?? []) fn({ type: "click", target: this }); }
  getBoundingClientRect() { return this.rect ?? { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  querySelector(selector) { return this.selectors?.[selector] ?? null; }
  closest(selector) {
    for (let cur = this; cur; cur = cur.parentNode) {
      if (selector === '[data-agent-companion-scroller="true"]' && cur.getAttribute("data-agent-companion-scroller") === "true") return cur;
    }
    return null;
  }
  querySelectorAll(selector) {
    const results = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (selector === ".dot" && child.className === "dot") results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }
  attachShadow() {
    const root = new FakeElement("#shadow-root", this.ownerDocument);
    root.host = this;
    const button = new FakeElement("button", this.ownerDocument);
    root.append(button);
    root.querySelector = (selector) => (selector === "button" ? button : null);
    let html = "";
    Object.defineProperty(root, "innerHTML", {
      set(value) { html = String(value); },
      get() { return html; }
    });
    this.shadowRoot = root;
    return root;
  }
}

function makeDom({ innerWidth = 1600, computed = () => ({}), localStorage = null, requestAnimationFrame = null } = {}) {
  const listeners = new Map();
  const resizeObservers = [];
  const window = {
    innerWidth,
    innerHeight: 960,
    navigator: { platform: "MacIntel" },
    ...(localStorage ? { localStorage } : {}),
    ...(requestAnimationFrame ? { requestAnimationFrame, cancelAnimationFrame: requestAnimationFrame.cancel } : {}),
    CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    dispatchEvent(event) {
      for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event);
      return true;
    },
    matchMedia: () => ({ matches: false }),
    setTimeout: () => 1,
    clearTimeout() {},
    getComputedStyle: (el) => ({
      getPropertyValue: () => "",
      colorScheme: "light",
      fontFamily: "sans-serif",
      backgroundColor: "rgba(0, 0, 0, 0)",
      position: el?.style?.cssText?.includes("position:fixed") ? "fixed" : "static",
      zIndex: el?.style?.zIndex ?? "auto",
      overflowY: el?.style?.cssText?.includes("overflow:auto") ? "auto" : "visible",
      ...computed(el)
    }),
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; this.targets = new Set(); resizeObservers.push(this); }
      observe(target) { this.targets.add(target); this.callback([{ target }]); }
      unobserve(target) { this.targets.delete(target); }
      disconnect() { this.targets.clear(); }
    }
  };
  const document = {
    defaultView: window,
    hidden: false,
    createElement(tag) { return new FakeElement(tag, document); },
    getElementById(id) {
      const walk = (node) => (node.id === id ? node : node.children.map(walk).find(Boolean) ?? null);
      return walk(document.documentElement);
    },
    addEventListener(type, fn) { if (!listeners.has(`doc:${type}`)) listeners.set(`doc:${type}`, new Set()); listeners.get(`doc:${type}`).add(fn); },
    removeEventListener(type, fn) { listeners.get(`doc:${type}`)?.delete(fn); },
    dispatchEvent(event) {
      for (const fn of [...(listeners.get(`doc:${event.type}`) ?? [])]) fn(event);
      return true;
    }
  };
  document.documentElement = new FakeElement("html", document);
  document.head = new FakeElement("head", document);
  document.body = new FakeElement("body", document);
  document.documentElement.append(document.head, document.body);
  return { window, document, listeners, resizeObservers };
}

// 槽位容器：右侧原生面板的定位容器，带一个随 --chat-lane-inset-end 变化的让位探针。
function makeContainer(dom, { rect = { top: 52, left: 300, right: 1400, bottom: 952, width: 1100, height: 900 }, consumes = true } = {}) {
  const container = new FakeElement("div", dom.document);
  container.rect = rect;
  dom.document.body.append(container);
  const lane = new FakeElement("div", dom.document);
  container.append(lane);
  container.selectors = { ".lane": lane };
  return { container, lane, consumes };
}

function laneComputed(dom, fixture) {
  return (el) => {
    if (el !== fixture.lane) return {};
    return {
      getPropertyValue(property) {
        if (property !== "padding-inline-end") return "";
        const css = dom.document.getElementById("agent-companion-panel-room")?.textContent ?? "";
        const match = /--chat-lane-inset-end:(\d+)px/.exec(css);
        const marked = fixture.container.getAttribute("data-agent-companion-room") === "true";
        return `${48 + (fixture.consumes && marked && match ? Number(match[1]) : 0)}px`;
      }
    };
  };
}

const slotOf = (fixture, overrides = {}) => ({
  container: fixture.container,
  offsets: { top: 12, right: 12, bottom: 12 },
  width: 280,
  layer: 20,
  surfaceClass: "dropdown-glass rounded-2xl",
  room: (_containerWidth, cardWidth = 280) => Math.max(0, cardWidth - 19),
  roomVariables: (px) => ({ "--chat-lane-inset-end": `${px}px` }),
  roomProbe: { selector: ".lane", property: "padding-inline-end" },
  ...overrides
});

// ---------- 互斥状态机 ----------

test("互斥：打开 Companion 时用原生开关关掉原生面板，退场中不让位，原生关完即结束确认", () => {
  const timers = fakeTimers();
  let native = true;
  let companion = false;
  const yields = [];
  let drivingSeen = null;
  const exclusivity = createNativePanelExclusivity({
    isCompanionOpen: () => companion,
    isNativeOpen: () => native,
    closeNative: () => { drivingSeen = exclusivity.isDriving(); return true; },
    onYield: (reason) => yields.push(reason),
    now: () => 0,
    ...timers
  });
  assert.equal(exclusivity.beforeCompanionOpen(), true, "原生开着时发起关闭");
  assert.equal(drivingSeen, true, "关闭原生面板期间标记为自己驱动");
  assert.equal(exclusivity.isDriving(), false);
  assert.equal(exclusivity.isClosing(), true);
  companion = true;
  // 原生还在退场：不算外部打开。
  assert.equal(exclusivity.sync(), false);
  assert.equal(exclusivity.nativeOpen(), true, "退场中实际读到的仍是开着");
  native = false;
  assert.equal(exclusivity.sync(), false);
  assert.equal(exclusivity.isClosing(), false, "原生关完即结束确认窗口");
  assert.equal(timers.pending(), 0, "确认计时器随之撤销");
  assert.deepEqual(yields, []);
  assert.deepEqual(exclusivity.diagnostics(), { nativeOpen: false, closing: false, closes: 1, yields: 0, lastYield: null });
  exclusivity.dispose();
});

test("互斥：原生拒绝关闭时，确认窗口结束 Companion 让位；按时关掉则只回调 onSettled", () => {
  const timers = fakeTimers();
  let native = true;
  let companion = false;
  const yields = [];
  let settled = 0;
  const exclusivity = createNativePanelExclusivity({
    isCompanionOpen: () => companion,
    isNativeOpen: () => native,
    closeNative: () => true,
    onYield: (reason) => { yields.push(reason); companion = false; },
    onSettled: () => { settled += 1; },
    now: () => 0,
    ...timers
  });
  exclusivity.beforeCompanionOpen();
  companion = true;
  timers.fireAll();
  assert.deepEqual(yields, ["native-refused"]);
  assert.equal(settled, 0);

  // 原生按时关掉但期间没有任何 DOM 变动：计时器到点核对一次，不让位并通知调用方补位。
  native = true;
  exclusivity.beforeCompanionOpen();
  companion = true;
  native = false;
  timers.fireAll();
  assert.deepEqual(yields, ["native-refused"]);
  assert.equal(settled, 1);
  exclusivity.dispose();
});

test("互斥：原生面板被外部打开（上升沿）时让位，Companion 关着或原生一直开着都不重复让位", () => {
  let native = false;
  let companion = true;
  const yields = [];
  const exclusivity = createNativePanelExclusivity({
    isCompanionOpen: () => companion,
    isNativeOpen: () => native,
    closeNative: () => true,
    onYield: (reason) => yields.push(reason)
  });
  assert.equal(exclusivity.sync(), false);
  native = true;
  assert.equal(exclusivity.sync(), true, "快捷键等外部途径打开原生面板：Companion 让位");
  assert.deepEqual(yields, ["native-opened"]);
  assert.equal(exclusivity.sync(), false, "原生一直开着不重复让位");
  native = false;
  exclusivity.sync();
  companion = false;
  native = true;
  assert.equal(exclusivity.sync(), false, "Companion 关着时原生打开与它无关");
  assert.equal(exclusivity.diagnostics().yields, 1);
  exclusivity.dispose();
});

test("互斥：捕获阶段点原生开关先收起 Companion；自己驱动的点击、Companion 关着、dispose 之后都不让位", () => {
  const target = new EventTarget();
  let companion = true;
  let native = true;
  const yields = [];
  const click = (toggle) => { const event = new Event("click"); event.toggle = toggle; target.dispatchEvent(event); };
  const exclusivity = createNativePanelExclusivity({
    isCompanionOpen: () => companion,
    isNativeOpen: () => native,
    // 我们自己点原生开关关闭它：这次点击不能把刚要打开的 Companion 收起。
    closeNative: () => { click(true); native = false; return true; },
    onYield: (reason) => { yields.push(reason); companion = false; },
    isNativeToggleEvent: (event) => event.toggle === true,
    eventTarget: target,
    setTimer: () => 1,
    clearTimer() {}
  });
  exclusivity.beforeCompanionOpen();
  assert.deepEqual(yields, [], "自己驱动的原生点击不算用户操作");
  click(false);
  assert.deepEqual(yields, [], "别处的点击不让位");
  click(true);
  assert.deepEqual(yields, ["native-toggle"], "用户点原生开关：Companion 先让位");
  click(true);
  assert.equal(yields.length, 1, "Companion 已关时不再让位");
  companion = true;
  exclusivity.dispose();
  click(true);
  assert.equal(yields.length, 1, "dispose 后移除捕获监听");
});

test("互斥：关不掉原生面板时不进入确认窗口也不误让位；回调异常只上报", () => {
  const errors = [];
  let native = true;
  const exclusivity = createNativePanelExclusivity({
    isCompanionOpen: () => true,
    isNativeOpen: () => native,
    closeNative: () => false,
    onYield: () => assert.fail("不应让位"),
    onError: (error) => errors.push(error.message)
  });
  assert.equal(exclusivity.beforeCompanionOpen(), false);
  assert.equal(exclusivity.isClosing(), false);
  assert.equal(exclusivity.sync(), false, "开 Companion 前原生就开着且关不掉：不是上升沿");
  exclusivity.dispose();

  const failing = createNativePanelExclusivity({
    isCompanionOpen: () => true,
    isNativeOpen: () => { throw new Error("boom"); },
    onYield: () => assert.fail("读取失败按关闭处理"),
    onError: (error) => errors.push(error.message)
  });
  assert.equal(failing.sync(), false);
  assert.deepEqual(errors, ["boom"]);
  failing.dispose();
  assert.throws(() => createNativePanelExclusivity({}), TypeError);
});

// ---------- 槽位跟随与让位 ----------

test("槽位：按容器矩形与原生放置算出覆盖层位置，让位经宿主 CSS 变量且先实测生效", () => {
  const dom = makeDom({ innerWidth: 1600 });
  const fixture = makeContainer(dom);
  let probeReads = 0;
  const computed = laneComputed(dom, fixture);
  dom.window.getComputedStyle = (el) => {
    if (el === fixture.lane) probeReads += 1;
    return { getPropertyValue: () => "", ...computed(el) };
  };
  let geometryChanges = 0;
  const slot = createNativePanelSlot({ document: dom.document, findSlot: () => slotOf(fixture), onGeometryChange: () => { geometryChanges += 1; } });
  const placed = slot.place();
  assert.deepEqual({ ...placed, container: undefined }, {
    container: undefined, top: 64, right: 212, width: 280, minWidth: 260, maxWidth: 720, maxHeight: 876, layer: 20,
    surfaceClass: "dropdown-glass rounded-2xl", room: 261, roomTier: "native"
  });
  assert.equal(fixture.container.getAttribute("data-agent-companion-room"), "true", "让位只加自有标记");
  assert.match(dom.document.getElementById("agent-companion-panel-room").textContent, /--chat-lane-inset-end:261px !important;/);
  assert.equal(probeReads, 2, "首次让位前实测一次（写入前后各读一次）");
  slot.place();
  assert.equal(probeReads, 2, "同一容器的实测结论缓存，不重复探测");

  // ResizeObserver：登记时的初始回调不算，之后的尺寸变化回调调用方重新定位。
  assert.equal(geometryChanges, 0);
  dom.resizeObservers.at(-1).callback([]);
  assert.equal(geometryChanges, 1);

  slot.release();
  assert.equal(fixture.container.hasAttribute("data-agent-companion-room"), false, "关闭后撤掉让位标记");
  assert.equal(dom.document.getElementById("agent-companion-panel-room").textContent, "");
  assert.equal(dom.resizeObservers.at(-1).targets.size, 0, "关闭后不再观察容器");
  slot.dispose();
  assert.equal(dom.document.getElementById("agent-companion-panel-room"), null, "dispose 移除自有样式表");
});

test("槽位：宿主不再消费让位变量时叠放；找不到槽位、容器不可见或放不下时退化为 null", () => {
  const dom = makeDom();
  const fixture = makeContainer(dom, { consumes: false });
  dom.window.getComputedStyle = (el) => ({ getPropertyValue: () => "", ...laneComputed(dom, fixture)(el) });
  let slotValue = slotOf(fixture);
  const slot = createNativePanelSlot({ document: dom.document, findSlot: () => slotValue });
  const placed = slot.place();
  assert.equal(placed.roomTier, "overlay", "变量写了但宿主样式没变：叠放");
  assert.equal(placed.room, 0);
  assert.equal(fixture.container.hasAttribute("data-agent-companion-room"), false);

  // 放不下内联卡片（宿主自己的判定给出 0）：同原生 popover 叠放，不让位。
  slotValue = slotOf(fixture, { room: () => 0 });
  assert.equal(slot.place().roomTier, "none");

  slotValue = null;
  assert.equal(slot.place(), null, "没有槽位");
  slotValue = slotOf(fixture);
  fixture.container.rect = { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  assert.equal(slot.place(), null, "容器不可见（如聊天列被最大化面板挤走）");
  fixture.container.rect = { top: 52, left: 1200, right: 1400, bottom: 952, width: 200, height: 900 };
  assert.equal(slot.place(), null, "容器比原生面板还窄");
  fixture.container.rect = { top: 52, left: 300, right: 1400, bottom: 152, width: 1100, height: 100 };
  assert.equal(slot.place(), null, "容器太矮");
  const errors = [];
  const throwing = createNativePanelSlot({ document: dom.document, findSlot: () => { throw new Error("selector"); }, onError: (error) => errors.push(error.message) });
  assert.equal(throwing.place(), null, "适配器异常也只退化");
  assert.deepEqual(errors, ["selector"]);
  slot.dispose();
  throwing.dispose();
});

test("槽位：窄容器按实际目标宽度判定，退化后保留 ResizeObserver 并在拉宽后自动回槽", () => {
  const dom = makeDom({ innerWidth: 1600 });
  const fixture = makeContainer(dom, { rect: { top: 52, left: 300, right: 590, bottom: 952, width: 290, height: 900 } });
  dom.window.getComputedStyle = (el) => ({ getPropertyValue: () => "", ...laneComputed(dom, fixture)(el) });
  let geometryChanges = 0;
  const slot = createNativePanelSlot({
    document: dom.document,
    findSlot: () => slotOf(fixture),
    onGeometryChange: () => { geometryChanges += 1; }
  });

  // 默认 280px + 12px = 292 > 290 放不下，但 260px 自定义宽度（260 + 12 = 272 <= 290）可以进槽。
  assert.equal(slot.place(), null, "默认 280px 在 290px 容器放不下");
  const narrowed = slot.place({ widthOverride: 260 });
  assert.equal(narrowed?.width, 260, "260px 自定义宽度在 290px 容器里不被 280px 误杀");
  assert.equal(narrowed?.room, 241, "让位宽度随 260px 同步计算");

  // 容器进一步缩窄到 200px 退化为 null，但仍 isConnected 时必须保留 ResizeObserver。
  fixture.container.rect = { top: 52, left: 300, right: 500, bottom: 952, width: 200, height: 900 };
  assert.equal(slot.place({ widthOverride: 260 }), null);
  const activeObserver = dom.resizeObservers.at(-1);
  assert.equal(activeObserver.targets.has(fixture.container), true, "窄容器退化后保留 ResizeObserver");

  // 宿主拉宽容器后，ResizeObserver 触发 onGeometryChange，自动重新进槽。
  fixture.container.rect = { top: 52, left: 300, right: 1100, bottom: 952, width: 800, height: 900 };
  activeObserver.callback([{ target: fixture.container }]);
  assert.equal(geometryChanges, 1);
  const restored = slot.place({ widthOverride: 260 });
  assert.equal(restored?.width, 260);

  // 容器真正脱钩时才停止观察。
  fixture.container.remove();
  assert.equal(slot.place(), null);
  assert.equal(activeObserver.targets.size, 0, "脱钩后停止观察");
  slot.dispose();
});

// ---------- 入口照抄原生开关 ----------

test("mirrorNativeToggle：照抄原生 class，激活态按原生自己的属性词汇表达", () => {
  const dom = makeDom();
  const toggle = new FakeElement("button", dom.document);
  toggle.className = "inline-flex h-7 text-foreground hover:bg-accent data-pressed:bg-(--contrast-accent)";
  toggle.setAttribute("aria-pressed", "false");
  const entry = new FakeElement("button", dom.document);
  mirrorNativeToggle(entry, toggle, true);
  assert.equal(entry.className, toggle.className);
  assert.equal(entry.getAttribute("aria-pressed"), "true");
  assert.equal(entry.getAttribute("data-pressed"), "");
  assert.equal(entry.hasAttribute("aria-expanded"), false);
  assert.equal(entry.hasAttribute("data-state"), false);
  mirrorNativeToggle(entry, toggle, false);
  assert.equal(entry.getAttribute("aria-pressed"), "false");
  assert.equal(entry.hasAttribute("data-pressed"), false);

  // Disclosure（aria-expanded）+ Radix data-state 的原生按钮。
  const disclosure = new FakeElement("button", dom.document);
  disclosure.className = "icon-button";
  disclosure.setAttribute("aria-expanded", "false");
  disclosure.setAttribute("data-state", "closed");
  mirrorNativeToggle(entry, disclosure, true);
  assert.equal(entry.getAttribute("aria-expanded"), "true");
  assert.equal(entry.hasAttribute("aria-pressed"), false);
  assert.equal(entry.getAttribute("data-state"), "open");
  const radixToggle = new FakeElement("button", dom.document);
  radixToggle.setAttribute("aria-pressed", "false");
  radixToggle.setAttribute("data-state", "off");
  mirrorNativeToggle(entry, radixToggle, true);
  assert.equal(entry.getAttribute("data-state"), "on");
  // 没有原生按钮可照抄：只维护自己的 aria-pressed，不清空已有 class。
  mirrorNativeToggle(entry, null, false);
  assert.equal(entry.getAttribute("aria-pressed"), "false");
  assert.equal(entry.className, "icon-button");
});

// ---------- 浮动抽屉底座接入原生槽位 ----------

function makeDrawer({ native = { open: false }, slotFixture = true, innerWidth = 1600, localStorage = null, requestAnimationFrame = null } = {}) {
  const dom = makeDom({
    innerWidth,
    localStorage,
    requestAnimationFrame,
    computed: (el) => (String(el.className).includes("dropdown-glass") ? { backgroundColor: "rgba(240, 240, 245, 0.84)" } : {})
  });
  const fixture = makeContainer(dom);
  const base = dom.window.getComputedStyle;
  dom.window.getComputedStyle = (el) => ({ ...base(el), ...laneComputed(dom, fixture)(el) });
  const host = dom.document.createElement("div");
  host.attachShadow({ mode: "open" });
  const events = [];
  let closes = 0;
  let slotAvailable = slotFixture;
  const adapter = createFloatingDrawerAdapter({
    host,
    hasCards: true,
    onVisibilityChange: (event) => events.push(event),
    nativePanel: {
      isNativeOpen: () => native.open,
      closeNative: () => { closes += 1; native.open = false; return true; },
      findSlot: () => (slotAvailable ? slotOf(fixture) : null)
    }
  });
  return { dom, fixture, host, adapter, events, native, closes: () => closes, setSlot: (value) => { slotAvailable = value; } };
}

test("浮动抽屉 + 原生槽位：打开时关掉原生面板，与原生同位同宽同层级、复用原生表面并让位", () => {
  const native = { open: true };
  const { adapter, events, fixture, closes, host } = makeDrawer({ native });
  const { rail, backdrop } = adapter.elements;
  adapter.setOpen(true);
  assert.equal(closes(), 1, "开 Companion 前用宿主开关关掉原生面板");
  assert.equal(adapter.isSlotted(), true);
  assert.equal(rail.dataset.slot, "native");
  assert.deepEqual([rail.style.top, rail.style.right, rail.style.width, rail.style.maxHeight], ["64px", "212px", "280px", "876px"]);
  assert.equal(rail.style.zIndex, "20", "与原生面板同一层级，宿主菜单与弹窗照常在上");
  assert.equal(rail.className, "dropdown-glass rounded-2xl", "实测生效后复用原生面板表面");
  assert.equal(backdrop.hidden, true, "槽位里不用自有毛玻璃背板");
  assert.equal(host.style.getPropertyValue("--cc-card-surface"), "transparent", "卡片外框透出原生表面");
  assert.equal(host.style.getPropertyValue("--cc-slot-head-bg"), "rgba(240, 240, 245, 0.84)", "吸顶标题条跟随原生表面底色");
  assert.equal(fixture.container.getAttribute("data-agent-companion-room"), "true");
  assert.deepEqual(events.at(-1), { visible: true, reason: "native-slot", placement: "standalone-button" });
  const diagnostics = adapter.getDiagnostics().panel;
  assert.equal(diagnostics.slot, "native");
  assert.equal(diagnostics.surface, "native");
  assert.equal(diagnostics.roomTier, "native");
  assert.equal(diagnostics.exclusivity.closes, 1);

  // 宿主模态弹窗：压到弹窗之下；弹窗关闭回到原生层级。
  adapter.setModalCap(5);
  assert.equal(rail.style.zIndex, "5");
  adapter.setModalCap(null);
  assert.equal(rail.style.zIndex, "20");

  // 原生关闭引起的 DOM 变动触发一次同步：确认窗口结束。
  assert.equal(adapter.syncNative(), false);
  assert.equal(adapter.getDiagnostics().panel.exclusivity.closing, false);
  // 原生面板被外部打开：Companion 让位，让位标记撤掉。
  native.open = true;
  assert.equal(adapter.syncNative(), true);
  assert.equal(adapter.isOpen(), false);
  assert.deepEqual(events.at(-1), { visible: false, reason: "native-panel", placement: "standalone-button" });
  assert.equal(fixture.container.hasAttribute("data-agent-companion-room"), false);
  assert.equal(rail.hidden, true);
  adapter.dispose();
  assert.equal(host.style.getPropertyValue("--cc-slot-head-bg"), "", "销毁后清理原生标题条底色变量");
});

test("浮动抽屉 + 原生槽位：找不到槽位时退回右上角浮动抽屉，互斥照常；槽位回来后重新进槽", () => {
  const native = { open: false };
  const { adapter, setSlot, host } = makeDrawer({ native, slotFixture: false });
  const { rail, backdrop } = adapter.elements;
  adapter.setOpen(true);
  assert.equal(adapter.isSlotted(), false);
  assert.equal(rail.dataset.slot, "floating");
  assert.equal(rail.style.width, "min(380px, calc(100vw - 16px))");
  assert.equal(rail.style.zIndex, "2147483646");
  assert.equal(rail.className, "");
  assert.equal(backdrop.hidden, false);
  assert.notEqual(host.style.getPropertyValue("--cc-card-surface"), "transparent", "浮动抽屉用卡片自己的主题表面");
  assert.equal(host.style.getPropertyValue("--cc-slot-head-bg"), "", "浮动抽屉不覆盖吸顶标题条底色");
  native.open = true;
  adapter.syncNative();
  assert.equal(adapter.isOpen(), false, "退化路径里互斥照常生效");

  native.open = false;
  setSlot(true);
  adapter.setOpen(true);
  assert.equal(rail.dataset.slot, "native");
  assert.equal(host.style.getPropertyValue("--cc-slot-head-bg"), "rgba(240, 240, 245, 0.84)");
  setSlot(false);
  adapter.syncLayout();
  assert.equal(rail.dataset.slot, "floating", "槽位消失（换会话、聊天列被挤走）时就地退回浮动抽屉");
  assert.equal(rail.style.padding, "6px 10px 12px");
  assert.equal(host.style.getPropertyValue("--cc-slot-head-bg"), "", "退回浮动抽屉后移除原生标题条底色");
  adapter.dispose();
  assert.equal(adapter.isPlaced(), false);
});

test("浮动抽屉 + 原生槽位：平移槽位即时通知 layout、拖拽调宽联动让位并支持双击恢复默认", () => {
  const native = { open: false };
  const stored = new Map();
  const storage = {
    getItem: (key) => (stored.has(key) ? stored.get(key) : null),
    setItem: (key, value) => stored.set(key, String(value)),
    removeItem: (key) => stored.delete(key)
  };
  const { dom, fixture, host, adapter } = makeDrawer({ native, localStorage: storage });
  const { rail, resizer } = adapter.elements;
  assert.match(resizer.shadowRoot.innerHTML, /:host\(\[hidden\]\)\{display:none !important;pointer-events:none !important\}/, "resizer 样式显式隐藏 hidden 状态");
  assert.equal(resizer.style.pointerEvents, "none", "关闭状态下禁用 resizer 命中");
  assert.equal(resizer.style.height, undefined, "关闭状态下不测量或写入 resizer 高度");
  const layoutEvents = [];
  host.addEventListener("agent-companion:layout", (event) => { layoutEvents.push(event.detail); });

  adapter.setOpen(true);
  assert.equal(resizer.hidden, false);
  assert.equal(resizer.style.pointerEvents, "auto");
  assert.equal(resizer.style.zIndex, "20");
  assert.equal(resizer.style.right, "487px", "resizer 紧贴抽屉左边缘（right 212 + width 280 - 5）");
  assert.match(dom.document.getElementById("agent-companion-panel-room").textContent, /--chat-lane-inset-end:261px !important;/);
  const beforeShift = layoutEvents.length;

  // 模拟打开右侧分栏：聊天列整体左移（宽高不变或变窄，right 减小），必须立即派发 layout 事件让圆点跟随。
  fixture.container.rect = { left: 0, top: 52, right: 860, bottom: 952, width: 860, height: 900 };
  adapter.syncLayout();
  assert.equal(rail.style.right, "752px");
  assert.equal(resizer.style.right, "1027px");
  assert.ok(layoutEvents.length > beforeShift, "抽屉横向平移必须立即派发 agent-companion:layout");
  assert.deepEqual(layoutEvents.at(-1), { immediate: true, zIndex: "20", left: 568 }, "layout 事件附带即时 left 与 zIndex");

  // 模拟向左拖拽 100px 增宽：宽度变为 380px、写入 localStorage、resizer 同步左移并再次派发 layout。
  rail.getBoundingClientRect = () => ({ left: 480, top: 64, right: 760, bottom: 940, width: 280, height: 876 });
  const releasedIds = [];
  resizer.setPointerCapture = () => {};
  resizer.releasePointerCapture = (id) => { releasedIds.push(id); };
  const beforeDrag = layoutEvents.length;
  resizer.dispatchEvent({ type: "pointerdown", button: 0, clientX: 500, pointerId: 1, preventDefault() {}, stopPropagation() {} });
  // 非同一 pointerId 的事件必须被忽略。
  dom.window.dispatchEvent({ type: "pointermove", pointerId: 2, buttons: 1, clientX: 200 });
  assert.equal(rail.style.width, "280px", "忽略错误 pointerId 的 pointermove");
  dom.window.dispatchEvent({ type: "pointermove", pointerId: 1, buttons: 1, clientX: 400 });
  assert.equal(rail.style.width, "380px");
  assert.match(dom.document.getElementById("agent-companion-panel-room").textContent, /--chat-lane-inset-end:361px !important;/, "调宽后聊天区让位变量随新宽度更新");
  assert.equal(resizer.style.right, "1127px");
  assert.ok(layoutEvents.length > beforeDrag);
  dom.window.dispatchEvent({ type: "pointerup", pointerId: 2 });
  assert.equal(stored.has("agent-companion:drawer-width"), false, "忽略错误 pointerId 的 pointerup");
  dom.window.dispatchEvent({ type: "pointerup", pointerId: 1 });
  assert.equal(stored.get("agent-companion:drawer-width"), "380");
  assert.deepEqual(releasedIds, [1], "拖拽结束主动释放 pointer capture");

  // 窗口临时缩小不覆盖已保存的 customWidth；拉回宽窗后恢复 380px。
  fixture.container.rect = { left: 0, top: 52, right: 340, bottom: 952, width: 340, height: 900 };
  adapter.syncLayout();
  assert.equal(rail.style.width, "312px", "窄容器下显示宽度按槽位上限夹紧（340 - 12 - 16）");
  assert.equal(stored.get("agent-companion:drawer-width"), "380", "临时缩小不覆盖已保存宽度");
  fixture.container.rect = { left: 0, top: 52, right: 860, bottom: 952, width: 860, height: 900 };
  adapter.syncLayout();
  assert.equal(rail.style.width, "380px");

  // 双击手柄恢复默认宽度并清除持久化。
  resizer.dispatchEvent({ type: "dblclick", preventDefault() {}, stopPropagation() {} });
  assert.equal(rail.style.width, "280px");
  assert.match(dom.document.getElementById("agent-companion-panel-room").textContent, /--chat-lane-inset-end:261px !important;/);
  assert.equal(stored.has("agent-companion:drawer-width"), false);

  // 模态压层时手柄隐藏、pointerEvents=none 且拒绝开始拖拽。
  adapter.setModalCap(5);
  assert.equal(resizer.hidden, true);
  assert.equal(resizer.style.pointerEvents, "none");
  assert.equal(resizer.style.zIndex, "5");
  resizer.dispatchEvent({ type: "pointerdown", button: 0, clientX: 500, pointerId: 3, preventDefault() {}, stopPropagation() {} });
  assert.equal(resizer.dataset.resizing, undefined, "模态压层时忽略 pointerdown");
  adapter.setModalCap(null);
  assert.equal(resizer.hidden, false);
  assert.equal(resizer.style.pointerEvents, "auto");
  assert.equal(resizer.style.zIndex, "20");

  adapter.dispose();
  assert.equal(resizer.isConnected, false, "销毁时清理拖拽手柄");
});

test("浮动抽屉：构造时恢复 localStorage 历史宽度并忽略无效值", () => {
  const stored = new Map([["agent-companion:drawer-width", "440"]]);
  const storage = {
    getItem: (key) => (stored.has(key) ? stored.get(key) : null),
    setItem: (key, value) => stored.set(key, String(value)),
    removeItem: (key) => stored.delete(key)
  };
  const first = makeDrawer({ localStorage: storage });
  first.adapter.setOpen(true);
  assert.equal(first.adapter.elements.rail.style.width, "440px", "构造时恢复合法历史宽度");
  first.adapter.dispose();

  for (const invalid of ["abc", "120", "9999", ""]) {
    stored.set("agent-companion:drawer-width", invalid);
    const next = makeDrawer({ localStorage: storage });
    next.adapter.setOpen(true);
    assert.equal(next.adapter.elements.rail.style.width, "280px", `无效宽度 ${JSON.stringify(invalid)} 回退默认`);
    next.adapter.dispose();
  }
});

test("浮动抽屉：拖拽中断清理（setOpen(false) / setModalCap / blur / visibilitychange / Escape / rAF 合并与上限对齐）", () => {
  const stored = new Map();
  const storage = {
    getItem: (key) => (stored.has(key) ? stored.get(key) : null),
    setItem: (key, value) => stored.set(key, String(value)),
    removeItem: (key) => stored.delete(key)
  };
  let nextFrameId = 1;
  const frames = new Map();
  const raf = (fn) => { const id = nextFrameId++; frames.set(id, fn); return id; };
  raf.cancel = (id) => { frames.delete(id); };
  const flushRaf = () => { for (const [id, fn] of [...frames]) { frames.delete(id); fn(); } };

  const { dom, fixture, adapter } = makeDrawer({ localStorage: storage, requestAnimationFrame: raf });
  const { rail, resizer } = adapter.elements;
  dom.document.documentElement.style.userSelect = "text";
  dom.document.documentElement.style.cursor = "default";
  rail.getBoundingClientRect = () => ({ left: 480, top: 64, right: 760, bottom: 940, width: 280, height: 876 });

  const startDrag = (pointerId) => {
    resizer.dispatchEvent({ type: "pointerdown", button: 0, clientX: 500, pointerId, preventDefault() {}, stopPropagation() {} });
    assert.equal(dom.document.documentElement.style.userSelect, "none");
    assert.equal(dom.document.documentElement.style.cursor, "ew-resize");
  };
  const assertClean = (label) => {
    assert.equal(dom.document.documentElement.style.userSelect, "text", `${label} 恢复 userSelect`);
    assert.equal(dom.document.documentElement.style.cursor, "default", `${label} 恢复 cursor`);
    assert.equal(resizer.dataset.resizing, undefined, `${label} 清理 resizing 标记`);
    assert.equal(dom.listeners.get("pointermove")?.size ?? 0, 0, `${label} 卸载 pointermove`);
    assert.equal(dom.listeners.get("pointerup")?.size ?? 0, 0, `${label} 卸载 pointerup`);
    assert.equal(dom.listeners.get("blur")?.size ?? 0, 0, `${label} 卸载 blur`);
    assert.equal(stored.has("agent-companion:drawer-width"), false, `${label} 不误写 localStorage`);
  };

  // 1) setOpen(false) 中断
  adapter.setOpen(true);
  startDrag(11);
  dom.window.dispatchEvent({ type: "pointermove", pointerId: 11, buttons: 1, clientX: 420 });
  adapter.setOpen(false);
  assertClean("setOpen(false)");

  // 2) setModalCap(5) 中断
  adapter.setOpen(true);
  startDrag(12);
  dom.window.dispatchEvent({ type: "pointermove", pointerId: 12, buttons: 1, clientX: 420 });
  adapter.setModalCap(5);
  assertClean("setModalCap(5)");
  adapter.setModalCap(null);

  // 3) window.blur 中断
  startDrag(13);
  dom.window.dispatchEvent({ type: "pointermove", pointerId: 13, buttons: 1, clientX: 420 });
  dom.window.dispatchEvent({ type: "blur" });
  assertClean("window.blur");

  // 4) document.visibilitychange (hidden) 中断
  startDrag(14);
  dom.document.hidden = true;
  dom.document.dispatchEvent({ type: "visibilitychange" });
  dom.document.hidden = false;
  assertClean("visibilitychange");

  // 5) Escape 中断
  startDrag(15);
  dom.window.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
  assertClean("Escape");

  // 6) 原生槽位拖到顶时，显示宽度与保存宽度严格一致；rAF 合并多次 move 并在松手时 flush。
  fixture.container.rect = { left: 300, top: 52, right: 800, bottom: 952, width: 500, height: 900 };
  adapter.syncLayout();
  startDrag(16);
  dom.window.dispatchEvent({ type: "pointermove", pointerId: 16, buttons: 1, clientX: 200 });
  dom.window.dispatchEvent({ type: "pointermove", pointerId: 16, buttons: 1, clientX: -300 });
  assert.equal(frames.size, 1, "同帧多次 pointermove 合并为 1 次 rAF");
  dom.window.dispatchEvent({ type: "pointerup", pointerId: 16 });
  assert.equal(frames.size, 0, "松手时立即 flush 待定 rAF");
  // 槽位最大允许宽度 = 500 - 12 - 16 = 472px
  assert.equal(rail.style.width, "472px", "槽位模式拖到顶按实际最大宽度夹紧");
  assert.equal(stored.get("agent-companion:drawer-width"), "472", "保存宽度与显示宽度严格一致");
  flushRaf();
  adapter.dispose();
});

test("card-nav：镜像宿主抽屉 z-index，避免圆点穿透 T3 浮层或图片预览遮罩", () => {
  const native = { open: false };
  const { dom, host, adapter } = makeDrawer({ native });
  const { rail } = adapter.elements;
  adapter.setOpen(true);
  Object.defineProperty(rail, "scrollHeight", { configurable: true, value: 1200 });
  Object.defineProperty(rail, "clientHeight", { configurable: true, value: 400 });
  Object.defineProperty(rail, "scrollTop", { configurable: true, value: 0, writable: true });
  rail.getBoundingClientRect = () => ({ left: 400, top: 64, right: 680, bottom: 464, width: 280, height: 400 });
  host.getBoundingClientRect = () => ({ left: 400, top: 64, right: 680, bottom: 1264, width: 280, height: 1200 });
  const itemA = dom.document.createElement("div");
  const itemB = dom.document.createElement("div");
  itemA.getBoundingClientRect = () => ({ top: 64, bottom: 564, left: 400, right: 680, width: 280, height: 500 });
  itemB.getBoundingClientRect = () => ({ top: 564, bottom: 1264, left: 400, right: 680, width: 280, height: 700 });
  const nav = createCardNav({
    document: dom.document,
    host,
    stack: host,
    getItems: () => [
      { id: "a", title: "A", summary: "", collapsed: false, element: itemA },
      { id: "b", title: "B", summary: "", collapsed: false, element: itemB }
    ]
  });
  nav.sync();
  const navHost = dom.document.getElementById("agent-companion-nav");
  const navRail = navHost.shadowRoot.children.find((el) => el.className === "rail");
  assert.ok(navHost, "已挂载圆点导航宿主");
  assert.equal(navHost.style.getPropertyValue("z-index"), "20", "原生槽位下圆点导航镜像抽屉 z-index=20，不强占顶层");
  assert.equal(navRail.style.left, "394px");

  // 带 immediate 的 agent-companion:layout 事件同帧更新圆点 left 与 z-index，无需等待 rAF。
  let rafCount = 0;
  dom.window.requestAnimationFrame = () => { rafCount += 1; return rafCount; };
  host.dispatchEvent(new dom.window.CustomEvent("agent-companion:layout", { detail: { immediate: true, left: 320, zIndex: "10" } }));
  assert.equal(navRail.style.left, "314px", "immediate layout 同帧更新 left");
  assert.equal(navHost.style.getPropertyValue("z-index"), "10", "immediate layout 同帧更新 z-index");
  assert.equal(rafCount, 1, "同时通过 scheduleSync 合并完整同步");
  delete dom.window.requestAnimationFrame;

  // 浮动模式下 host 因 rail padding 右偏 10px，圆点锚定 outerRect.left - 6，与左缘手柄零重叠。
  rail.getBoundingClientRect = () => ({ left: 400, top: 64, right: 780, bottom: 464, width: 380, height: 400 });
  host.getBoundingClientRect = () => ({ left: 410, top: 70, right: 770, bottom: 1270, width: 360, height: 1200 });
  nav.sync();
  assert.equal(navRail.style.left, "394px", "浮动模式锚定外框左缘 - 6px，不遮挡调宽手柄");

  // Base UI 图片预览遮罩出现时立即让位隐藏。
  const backdrop = dom.document.createElement("div");
  backdrop.setAttribute("data-slot", "dialog-backdrop");
  backdrop.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1400, bottom: 900, width: 1400, height: 900 });
  dom.document.body.append(backdrop);
  dom.document.querySelectorAll = (selector) => (selector.includes("dialog-backdrop") && backdrop.isConnected ? [backdrop] : []);
  nav.sync();
  assert.equal(nav.diagnostics().visible, false, "检测到 Base UI dialog-backdrop 立即让位隐藏");
  backdrop.remove();
  nav.sync();
  assert.equal(nav.diagnostics().visible, true);

  nav.dispose();
  adapter.dispose();

  // 嵌套非根容器（模拟 Codex Summary 内部 z-index: 1）不误镜像 z-index，保持默认 2147483646。
  const embeddedDom = makeDom({
    innerWidth: 1600,
    computed: (el) => {
      if (el === embeddedScroller) return { position: "relative", overflowY: "auto", zIndex: "1" };
      if (el === embeddedWrap) return { position: "absolute", zIndex: "1" };
      return {};
    }
  });
  const embeddedWrap = embeddedDom.document.createElement("div");
  const embeddedScroller = embeddedDom.document.createElement("div");
  embeddedScroller.setAttribute("data-agent-companion-scroll-root", "summary");
  Object.defineProperty(embeddedScroller, "scrollHeight", { configurable: true, value: 1200 });
  Object.defineProperty(embeddedScroller, "clientHeight", { configurable: true, value: 400 });
  Object.defineProperty(embeddedScroller, "scrollTop", { configurable: true, value: 0, writable: true });
  embeddedScroller.getBoundingClientRect = () => ({ left: 500, top: 64, right: 800, bottom: 464, width: 300, height: 400 });
  const embeddedHost = embeddedDom.document.createElement("div");
  embeddedHost.getBoundingClientRect = () => ({ left: 516, top: 64, right: 800, bottom: 1264, width: 284, height: 1200 });
  embeddedWrap.append(embeddedScroller);
  embeddedScroller.append(embeddedHost);
  embeddedDom.document.body.append(embeddedWrap);
  const embeddedA = embeddedDom.document.createElement("div");
  const embeddedB = embeddedDom.document.createElement("div");
  embeddedA.getBoundingClientRect = () => ({ top: 64, bottom: 564, left: 516, right: 800, width: 284, height: 500 });
  embeddedB.getBoundingClientRect = () => ({ top: 564, bottom: 1264, left: 516, right: 800, width: 284, height: 700 });
  const embeddedNav = createCardNav({
    document: embeddedDom.document,
    host: embeddedHost,
    stack: embeddedHost,
    getItems: () => [
      { id: "a", title: "A", summary: "", collapsed: false, element: embeddedA },
      { id: "b", title: "B", summary: "", collapsed: false, element: embeddedB }
    ]
  });
  embeddedNav.sync();
  const embeddedNavHost = embeddedDom.document.getElementById("agent-companion-nav");
  assert.equal(embeddedNavHost.style.getPropertyValue("z-index"), "2147483646", "非根级固定抽屉不误镜像内部 z-index: 1");
  embeddedNav.dispose();
});
