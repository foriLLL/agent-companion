import assert from "node:assert/strict";
import test from "node:test";
import {
  createNativePanelExclusivity,
  createNativePanelSlot,
  mirrorNativeToggle
} from "../src/renderer/shell/native-panel-slot.mjs";
import { createFloatingDrawerAdapter } from "../src/renderer/shell/floating-drawer.mjs";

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
  click() { for (const fn of this.listeners.get("click") ?? []) fn({ type: "click", target: this }); }
  getBoundingClientRect() { return this.rect ?? { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  querySelector(selector) { return this.selectors?.[selector] ?? null; }
  attachShadow() {
    const root = new FakeElement("#shadow-root", this.ownerDocument);
    root.host = this;
    const button = new FakeElement("button", this.ownerDocument);
    root.append(button);
    root.querySelector = (selector) => (selector === "button" ? button : null);
    Object.defineProperty(root, "innerHTML", { set() {}, get() { return ""; } });
    this.shadowRoot = root;
    return root;
  }
}

function makeDom({ innerWidth = 1600, computed = () => ({}) } = {}) {
  const listeners = new Map();
  const resizeObservers = [];
  const window = {
    innerWidth,
    navigator: { platform: "MacIntel" },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    matchMedia: () => ({ matches: false }),
    setTimeout: () => 1,
    clearTimeout() {},
    getComputedStyle: (el) => ({
      getPropertyValue: () => "",
      colorScheme: "light",
      fontFamily: "sans-serif",
      backgroundColor: "rgba(0, 0, 0, 0)",
      ...computed(el)
    }),
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; this.targets = new Set(); resizeObservers.push(this); }
      observe(target) { this.targets.add(target); this.callback([{ target }]); }
      disconnect() { this.targets.clear(); }
    }
  };
  const document = {
    defaultView: window,
    createElement(tag) { return new FakeElement(tag, document); },
    getElementById(id) {
      const walk = (node) => (node.id === id ? node : node.children.map(walk).find(Boolean) ?? null);
      return walk(document.documentElement);
    },
    addEventListener(type, fn) { if (!listeners.has(`doc:${type}`)) listeners.set(`doc:${type}`, new Set()); listeners.get(`doc:${type}`).add(fn); },
    removeEventListener(type, fn) { listeners.get(`doc:${type}`)?.delete(fn); }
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
  room: () => 261,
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
    container: undefined, top: 64, right: 212, width: 280, maxHeight: 876, layer: 20,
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

function makeDrawer({ native = { open: false }, slotFixture = true } = {}) {
  const dom = makeDom({
    innerWidth: 1600,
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
  native.open = true;
  adapter.syncNative();
  assert.equal(adapter.isOpen(), false, "退化路径里互斥照常生效");

  native.open = false;
  setSlot(true);
  adapter.setOpen(true);
  assert.equal(rail.dataset.slot, "native");
  setSlot(false);
  adapter.syncLayout();
  assert.equal(rail.dataset.slot, "floating", "槽位消失（换会话、聊天列被挤走）时就地退回浮动抽屉");
  assert.equal(rail.style.padding, "6px 10px 12px");
  adapter.dispose();
  assert.equal(adapter.isPlaced(), false);
});
