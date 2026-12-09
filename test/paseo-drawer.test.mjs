// Paseo 全局伴侣抽屉控制器（packages/companion-core/src/drawer）的单元测试：手写的最小假 DOM + 注入替身外壳、
// 提醒层与卡片，验证让位 / probeRoom 降级、窄屏浮层与 Esc、#overlay-root 层级、拖拽调宽钳位与偏好宽度、
// 媒体会话生命周期（换代不清空新播放器、释放全部被 dispose 等到）、设置到达前不挂卡片、换 host、单一提醒来源、
// 主题兜底与卸载零残留；侧栏工作区行左侧任务色竖条的挂载、改色、移出、虚拟列表补画与卸载零残留。
// 真实 Chromium 里的同一套场景见 scripts/smoke-paseo-drawer.mjs。
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCompanionDrawer, TASKS_CARD_SETTINGS } from "../packages/companion-core/src/drawer/drawer.mjs";
import {
  DRAWER_HOST_ID,
  DRAWER_Z_INDEX,
  ROOM_ATTR,
  ROOM_STYLE_ID,
  canInset,
  clampDrawerWidth,
  maxDrawerWidth,
  moveCard,
  orderCards,
  readDrawerPrefs,
  roomApplied
} from "../packages/companion-core/src/drawer/layout.mjs";
import { fallbackThemeColors, isDarkColor, parseColor } from "../packages/companion-core/src/theme.mjs";
import { createOverlayLayer } from "../src/renderer/shell/overlay-layer.mjs";
import { DRAWER_CARDS } from "../packages/companion-core/src/web.mjs";
import {
  BAR_COLOR_ATTR,
  BAR_MARK_ATTR,
  BAR_STYLE_ID_PREFIX,
  MAX_BAR_SEGMENTS,
  SIDEBAR_ROW_PREFIX,
  TAB_MARK,
  TAB_PREFIX,
  barBackground,
  barColorToken,
  createSidebarTaskBars,
  normalizeBarColors,
  sidebarBarsCss,
  sidebarRowKey,
  tabColorToken
} from "../packages/companion-core/src/drawer/sidebar-bars.mjs";

// ---------- 假 DOM ----------
class FakeStyle {
  constructor() { this.props = new Map(); this.cssText = ""; }
  setProperty(name, value) { this.props.set(name, String(value)); }
  getPropertyValue(name) { return this.props.get(name) ?? ""; }
  removeProperty(name) { this.props.delete(name); }
}

class FakeNode {
  constructor(doc, tagName) {
    this.ownerDocument = doc;
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.dataset = {};
    this.style = new FakeStyle();
    this.listeners = [];
    this.hidden = false;
    this.textContent = "";
    this.innerHTML = "";
    this.className = "";
    this.id = "";
    this.computed = null;
    this.rect = null;
  }
  get firstElementChild() { return this.children[0] ?? null; }
  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node === this.ownerDocument?.documentElement;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.children;
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  #detach(node) {
    if (!node.parentNode) return;
    node.parentNode.children.splice(node.parentNode.children.indexOf(node), 1);
    node.parentNode = null;
  }
  append(...nodes) {
    for (const node of nodes) {
      this.#detach(node);
      node.parentNode = this;
      this.children.push(node);
    }
  }
  insertBefore(node, reference) {
    this.#detach(node);
    const index = reference ? this.children.indexOf(reference) : -1;
    node.parentNode = this;
    if (index < 0) this.children.push(node); else this.children.splice(index, 0, node);
    this.ownerDocument?.moves?.push(node);
    return node;
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }
  remove() { if (this.parentNode) this.#detach(this); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(type, handler, options) {
    const capture = options === true || Boolean(options?.capture);
    this.listeners.push({ type, handler, capture });
  }
  removeEventListener(type, handler, options) {
    const capture = options === true || Boolean(options?.capture);
    this.listeners = this.listeners.filter((item) => !(item.type === type && item.handler === handler && item.capture === capture));
  }
  /** 先跑捕获阶段的监听，再跑冒泡阶段（与只在 window 上派发的真实顺序一致）。 */
  dispatch(type, event = {}) {
    const payload = { type, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...event };
    const matching = this.listeners.filter((item) => item.type === type);
    for (const item of [...matching.filter((entry) => entry.capture), ...matching.filter((entry) => !entry.capture)]) item.handler(payload);
    return payload;
  }
  listenerCount() { return this.listeners.length; }
  attachShadow() { this.shadowRoot = new FakeNode(this.ownerDocument, "#shadow"); return this.shadowRoot; }
  querySelector() { return null; }
  querySelectorAll(selector) {
    if (selector === "*") {
      const all = [];
      const walk = (node) => { for (const child of node.children) { all.push(child); walk(child); } };
      walk(this);
      return all;
    }
    return [];
  }
  getBoundingClientRect() { return this.rect ? this.rect() : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
}

function createEnv({ innerWidth = 1440, innerHeight = 900, roomWorks = true, prefersDark = true, background = "rgb(24, 27, 26)", overlayRoot = false } = {}) {
  const intervals = new Map();
  const frames = new Map();
  const observers = [];
  let sequence = 0;
  const win = new FakeNode(null, "#window");
  const rootVars = new Map();
  Object.assign(win, {
    innerWidth,
    innerHeight,
    matchMedia: (query) => ({ media: query, matches: query.includes("dark") ? prefersDark : false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (callback) => { const id = ++sequence; frames.set(id, callback); return id; },
    cancelAnimationFrame: (id) => frames.delete(id),
    setTimeout: (callback) => { const id = ++sequence; frames.set(id, callback); return id; },
    clearTimeout: (id) => frames.delete(id),
    setInterval: (callback, ms) => { const id = ++sequence; intervals.set(id, { callback, ms }); return id; },
    clearInterval: (id) => intervals.delete(id),
    getComputedStyle: (node) => ({
      backgroundColor: "rgba(0, 0, 0, 0)", zIndex: "auto", display: "block", visibility: "visible", pointerEvents: "auto", opacity: "1",
      ...(node.computed ?? {}),
      getPropertyValue: (name) => (node === doc.documentElement ? rootVars.get(name) ?? "" : "")
    }),
    MutationObserver: class {
      constructor(callback) { this.callback = callback; this.active = false; observers.push(this); }
      observe(target) { this.active = true; this.target = target; }
      disconnect() { this.active = false; }
    }
  });
  const doc = new FakeNode(null, "#document");
  doc.moves = [];
  doc.defaultView = win;
  doc.createElement = (tag) => new FakeNode(doc, tag);
  doc.documentElement = doc.createElement("html");
  doc.head = doc.createElement("head");
  doc.body = doc.createElement("body");
  doc.documentElement.append(doc.head, doc.body);
  doc.getElementById = (id) => {
    const walk = (node) => {
      if (node.id === id) return node;
      for (const child of node.children) { const found = walk(child); if (found) return found; }
      return null;
    };
    return walk(doc.documentElement);
  };
  doc.body.computed = { backgroundColor: background };
  const root = doc.createElement("div");
  root.id = "root";
  doc.body.append(root);
  // #root 的几何：带让位属性且样式能生效时右边缘收到抽屉左侧，否则占满整个窗口。
  root.rect = () => {
    const style = doc.getElementById(ROOM_STYLE_ID);
    const match = /calc\(100% - (\d+)px\)/.exec(style?.textContent ?? "");
    const inset = roomWorks && root.getAttribute(ROOM_ATTR) === "inset" && match ? Number(match[1]) : 0;
    return { left: 0, top: 0, right: win.innerWidth - inset, bottom: win.innerHeight, width: win.innerWidth - inset, height: win.innerHeight };
  };
  // Paseo 0.19 的 getOverlayRoot()：body 下 fixed、inset 0、pointer-events none、z-index 1 的浮层根。
  const makeOverlayRoot = () => {
    const overlay = doc.createElement("div");
    overlay.id = "overlay-root";
    overlay.computed = { zIndex: "1", pointerEvents: "none" };
    overlay.rect = () => ({ left: 0, top: 0, right: win.innerWidth, bottom: win.innerHeight, width: win.innerWidth, height: win.innerHeight });
    doc.body.append(overlay);
    return overlay;
  };
  if (overlayRoot) makeOverlayRoot();
  const flushFrames = () => { for (const [id, callback] of [...frames]) { frames.delete(id); callback(); } };
  const notifyObservers = () => { for (const observer of observers) if (observer.active) observer.callback([]); flushFrames(); };
  return { win, doc, root, rootVars, intervals, frames, observers, flushFrames, notifyObservers, makeOverlayRoot };
}

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key)
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

// ---------- 替身外壳 / 提醒层 / 卡片 ----------
function fakeShell(log) {
  return ({ document, hostId, storage, onCollapse }) => {
    const host = document.createElement("div");
    host.id = hostId;
    const root = host.attachShadow({ mode: "open" });
    const collapsed = new Set(JSON.parse(storage.getItem("agent-companion.shell.collapsed") ?? "[]"));
    const entries = new Map();
    const shell = {
      host,
      root,
      entries,
      order: null,
      disposed: false,
      add(manifest, retry) {
        const outer = document.createElement("section");
        const content = document.createElement("div");
        content.attachShadow({ mode: "open" });
        outer.append(content);
        const entry = {
          outer,
          root: content.shadowRoot,
          retry,
          headers: [],
          errors: [],
          get collapsed() { return collapsed.has(manifest.id); },
          setCollapsed(flag) {
            if (flag) collapsed.add(manifest.id); else collapsed.delete(manifest.id);
            onCollapse?.(manifest.id, flag);
          },
          setHeader(header) { entry.headers.push(header); },
          showError(error) { entry.errors.push(error); },
          clearError() {}
        };
        entries.set(manifest.id, entry);
        root.append(outer);
        return entry;
      },
      reorder(order) { shell.order = [...order]; },
      setEmptyState() {},
      dispose() { shell.disposed = true; host.remove(); }
    };
    log.shell = shell;
    return shell;
  };
}

function fakeLayer(log) {
  return () => {
    const layer = {
      notices: [],
      observed: 0,
      disposed: false,
      observe() { layer.observed += 1; return () => { layer.observed -= 1; }; },
      forCard(id) { return { id, notify: (notice) => { layer.notices.push({ card: id, ...notice }); return true; } }; },
      dispose() { layer.disposed = true; }
    };
    log.layer = layer;
    return layer;
  };
}

/** 卡片替身：挂载时往自己的根节点里放一个标记节点；dispose 可以设成慢的（log.slowDispose 里取一个 deferred）。 */
function fakeCard(id, log, { media = false, capabilities = [] } = {}) {
  return {
    id,
    media,
    manifest: { id, title: id, state: { scope: "target", version: 1 }, layout: { collapsible: true }, capabilities },
    mount(ctx) {
      const record = { id, ctx, disposed: false, visible: [], marker: ctx.root.ownerDocument.createElement("div") };
      record.marker.id = `${id}-${log.mounts.length}`;
      ctx.root.replaceChildren(record.marker); // 与真实卡片一致：挂载时接管整个根节点
      log.mounts.push(record);
      return {
        visibilityChanged: ({ visible }) => record.visible.push(visible),
        dispose: () => {
          const slow = log.slowDispose?.shift();
          if (!slow) { record.disposed = true; return undefined; }
          return slow.promise.then(() => { record.disposed = true; });
        }
      };
    }
  };
}

const ALL_ON = { usage: true, tasks: true, hongguo: true, emby: true };

function makeSources(log, handlers, { tag = "A", releaseGate = null } = {}) {
  return {
    usage: async ({ force }) => { log.usage.push([tag, force]); return { ok: true }; },
    tasks: {
      acquire: () => { log.taskLeases.push([tag, "acquire"]); return { rpc: async () => ({ tasks: [], tag }), threads: { trace: false, tag } }; },
      release: () => log.taskLeases.push([tag, "release"])
    },
    focusAgent: (agentId) => log.focus.push([tag, agentId]),
    media: {
      connect(card, targetId, callbacks) {
        log.connects.push([card, targetId, tag]);
        handlers.set(card, callbacks);
        return () => log.stops.push([card, targetId, tag]);
      },
      call: async () => ({}),
      release: async (card, targetId) => {
        if (releaseGate) await releaseGate.promise;
        log.releases.push([card, targetId, tag]);
        return { released: true };
      }
    }
  };
}

function setup({ env: envOptions, storage = memoryStorage(), settings = ALL_ON, locale = "zh-CN", releaseGate = null, overlay = false } = {}) {
  const env = createEnv(envOptions);
  const log = { mounts: [], connects: [], releases: [], stops: [], focus: [], usage: [], taskLeases: [], errors: [], slowDispose: [] };
  const handlers = new Map();
  const sources = makeSources(log, handlers, { releaseGate });
  const drawer = createCompanionDrawer({
    document: env.doc,
    storage,
    locale,
    settings: settings ?? undefined,
    cards: [
      fakeCard("usage", log),
      fakeCard("tasks", log, { capabilities: ["rpc", "threads", "overlay", "attention"] }),
      fakeCard("hongguo", log, { media: true }),
      fakeCard("emby", log, { media: true })
    ],
    ...(overlay ? { createOverlayLayer } : {}),
    createShell: fakeShell(log),
    createAttentionLayer: fakeLayer(log),
    createMediaRpc: ({ transport }) => (operation, params) => transport({ operation, params }),
    sources,
    openSettings: () => log.focus.push("settings"),
    onError: (error) => log.errors.push(error)
  });
  const host = env.doc.getElementById(DRAWER_HOST_ID);
  const shadow = host.shadowRoot;
  const panel = shadow.children.find((node) => node.className === "panel");
  const edge = shadow.children.find((node) => node.className === "edge");
  const resize = panel.children.find((node) => node.className === "resize");
  const empty = () => panel.children.find((node) => node.className === "scroller").children.find((node) => node.className === "empty");
  return { env, log, drawer, handlers, storage, host, panel, edge, resize, sources, empty };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const mountsOf = (log, id) => log.mounts.filter((item) => item.id === id);

// ---------- 纯逻辑 ----------
test("布局纯逻辑：宽度钳位 300 ~ min(560, 48vw)；让位条件；probeRoom 判定；排序", () => {
  assert.equal(maxDrawerWidth(1440), 560);
  assert.equal(maxDrawerWidth(1000), 480);
  assert.equal(maxDrawerWidth(500), 300, "窄窗口也不低于下限");
  assert.equal(clampDrawerWidth(10, 1440), 300);
  assert.equal(clampDrawerWidth(9999, 1000), 480);
  assert.equal(clampDrawerWidth(Number.NaN, 1440), 380, "坏值回默认宽度");
  assert.equal(canInset(1440, 380), true);
  assert.equal(canInset(899, 300), false, "窗口 < 900 一律浮层");
  assert.equal(canInset(1000, 480), false, "让位后对话区不足 560 时浮层");
  assert.equal(roomApplied({ right: 1060 }, 1440, 380), true);
  assert.equal(roomApplied({ right: 1440 }, 1440, 380), false);
  assert.equal(roomApplied(null, 1440, 380), false);
  assert.deepEqual(orderCards(["usage", "tasks", "hongguo", "emby"], ["emby", "gone", "usage"]), ["emby", "usage", "tasks", "hongguo"]);
  assert.deepEqual(moveCard(["usage", "tasks", "hongguo", "emby"], "emby", "usage"), ["emby", "usage", "tasks", "hongguo"]);
  assert.deepEqual(moveCard(["emby", "usage", "tasks", "hongguo"], "emby", "hongguo", true), ["usage", "tasks", "hongguo", "emby"]);
  assert.deepEqual(readDrawerPrefs({ getItem: () => "{bad" }), { open: false, width: 380, order: [] });
  assert.deepEqual(readDrawerPrefs({ getItem: () => JSON.stringify({ open: true, width: 421.4, order: ["tasks", "BAD", "tasks"] }) }), { open: true, width: 421, order: ["tasks"] });
});

test("主题兜底：按页面背景与 prefers-color-scheme 判亮暗；全透明不算背景", () => {
  assert.equal(parseColor("rgba(0, 0, 0, 0)"), null);
  assert.equal(isDarkColor("#181b1a"), true);
  assert.equal(isDarkColor("rgb(255, 255, 255)"), false);
  assert.equal(isDarkColor(fallbackThemeColors({ background: "rgb(255, 255, 255)", prefersDark: true }).surface0), false, "采样背景优先");
  assert.equal(isDarkColor(fallbackThemeColors({ background: null, prefersDark: true }).surface0), true, "采样不到时看系统偏好");
  assert.equal(isDarkColor(fallbackThemeColors({ background: null, prefersDark: false }).surface0), false);
});

// ---------- 控制器 ----------
test("宽屏让位：#root 只加 data-companion-room 属性 + 自有 <style>，probeRoom 读回生效；不写 #root 的 style / class", () => {
  const { env, drawer, panel, host } = setup();
  assert.equal(drawer.isOpen(), false);
  assert.equal(env.root.hasAttribute(ROOM_ATTR), false, "关闭时不让位");
  drawer.open();
  const diag = drawer.diagnostics();
  assert.equal(diag.mode, "inset");
  assert.equal(diag.roomFallback, null);
  assert.equal(env.root.getAttribute(ROOM_ATTR), "inset");
  const style = env.doc.getElementById(ROOM_STYLE_ID);
  assert.equal(style.parentNode, env.doc.head);
  assert.match(style.textContent, /calc\(100% - 380px\)/);
  assert.equal(env.root.style.props.size, 0);
  assert.equal(env.root.className, "");
  assert.equal(panel.dataset.mode, "inset");
  assert.ok(host.style.cssText.includes(`z-index:${DRAWER_Z_INDEX}`));
  drawer.close();
  assert.equal(env.root.hasAttribute(ROOM_ATTR), false, "关闭即撤销让位");
});

test("R[03] 层级：抽屉 z-index 1 且在 DOM 里排在 Paseo 的 #overlay-root 之前（之后才建的 #overlay-root 也在它后面），宿主菜单 / Modal 全部盖在抽屉上", () => {
  assert.equal(DRAWER_Z_INDEX, 1, "与 #overlay-root 同级，DOM 顺序在前即在下");
  // 宿主先建了 #overlay-root：抽屉插在它前面。
  const early = setup({ env: { overlayRoot: true } });
  const bodyIds = () => early.env.doc.body.children.map((node) => node.id);
  assert.deepEqual(bodyIds(), ["root", DRAWER_HOST_ID, "overlay-root"]);
  // 宿主之后才建 #overlay-root（getOverlayRoot 追加到 body 末尾）：自然在抽屉之后，抽屉不移动（移动会暂停播放）。
  const late = setup();
  late.drawer.open();
  late.env.makeOverlayRoot();
  late.env.notifyObservers();
  assert.deepEqual(late.env.doc.body.children.map((node) => node.id), ["root", DRAWER_HOST_ID, "overlay-root"]);
  assert.equal(late.env.doc.moves.length, 0, "顺序本来就对时不移动抽屉");
  // 有人把 #overlay-root 挪到抽屉前面：把抽屉移回它之前。
  const overlay = late.env.doc.getElementById("overlay-root");
  late.env.doc.body.insertBefore(overlay, late.host);
  late.env.doc.moves.length = 0;
  late.env.notifyObservers();
  assert.deepEqual(late.env.doc.body.children.map((node) => node.id), ["root", DRAWER_HOST_ID, "overlay-root"]);
});

test("R[03] Esc：#overlay-root 里有打开的菜单时，这一次 Esc 归宿主（即使宿主同一事件里就关掉了菜单），下一次 Esc 才收起浮层抽屉", () => {
  const env0 = { innerWidth: 820, overlayRoot: true };
  const { env, drawer } = setup({ env: env0 });
  drawer.open();
  assert.equal(drawer.diagnostics().mode, "overlay");
  const overlay = env.doc.getElementById("overlay-root");
  const menu = env.doc.createElement("div");
  menu.computed = { pointerEvents: "auto", zIndex: "10" };
  menu.rect = () => ({ left: 500, top: 60, right: 760, bottom: 300, width: 260, height: 240 });
  // 宿主的 Esc 监听（Paseo 的 dispatchTopOverlayKeyDown）：同步关掉最上层菜单，不调 preventDefault。
  env.win.addEventListener("keydown", (event) => { if (event.key === "Escape") menu.remove(); });
  overlay.append(menu);
  env.notifyObservers();
  assert.equal(drawer.diagnostics().hostOverlay, true, "#overlay-root 里的可见菜单算宿主浮层");
  env.win.dispatch("keydown", { key: "Escape" });
  assert.equal(overlay.children.length, 0, "宿主关掉了自己的菜单");
  assert.equal(drawer.isOpen(), true, "同一次 Esc 不再收起抽屉");
  env.win.dispatch("keydown", { key: "Escape" });
  assert.equal(drawer.isOpen(), false, "下一次 Esc 收起浮层抽屉");

  // #overlay-root 本身（pointer-events:none、空的）不算浮层；零尺寸 / 不可交互的子节点也不算。
  drawer.open();
  const idle = env.doc.createElement("div");
  idle.computed = { pointerEvents: "none" };
  idle.rect = () => ({ left: 0, top: 0, right: 820, bottom: 900, width: 820, height: 900 });
  overlay.append(idle, env.doc.createElement("span"));
  env.notifyObservers();
  assert.equal(drawer.diagnostics().hostOverlay, false);
  env.win.dispatch("keydown", { key: "Escape" });
  assert.equal(drawer.isOpen(), false);
});

test("probeRoom 失败（宿主样式不让收缩）：撤销属性，降级为浮层并记入诊断", () => {
  const { env, drawer, panel } = setup({ env: { roomWorks: false } });
  drawer.open();
  assert.equal(drawer.diagnostics().mode, "overlay");
  assert.equal(drawer.diagnostics().roomFallback, "probe-failed");
  assert.equal(env.root.hasAttribute(ROOM_ATTR), false);
  assert.equal(panel.dataset.mode, "overlay");
});

test("窄屏浮层：不让位；Esc 收起；body 级 Modal（z ≥ 1000）开着、事件已被处理或让位模式下 Esc 不拦", () => {
  const { env, drawer } = setup({ env: { innerWidth: 820 } });
  drawer.open();
  assert.equal(drawer.diagnostics().mode, "overlay");
  assert.equal(drawer.diagnostics().roomFallback, "narrow");
  assert.equal(env.root.hasAttribute(ROOM_ATTR), false);

  const modal = env.doc.createElement("div");
  modal.computed = { zIndex: "9999" };
  modal.rect = () => ({ left: 0, top: 0, right: 820, bottom: 900, width: 820, height: 900 });
  env.doc.body.append(modal);
  env.notifyObservers();
  assert.equal(drawer.diagnostics().hostOverlay, true);
  env.win.dispatch("keydown", { key: "Escape" });
  assert.equal(drawer.isOpen(), true);
  modal.remove();
  env.notifyObservers();
  assert.equal(drawer.diagnostics().hostOverlay, false);

  env.win.dispatch("keydown", { key: "Escape", defaultPrevented: true });
  assert.equal(drawer.isOpen(), true, "宿主已经处理过的 Esc 不再收起");
  env.win.dispatch("keydown", { key: "Escape" });
  assert.equal(drawer.isOpen(), false);

  env.win.innerWidth = 1440;
  drawer.open();
  assert.equal(drawer.diagnostics().mode, "inset");
  env.win.dispatch("keydown", { key: "Escape" });
  assert.equal(drawer.isOpen(), true, "让位模式下 Esc 不收起");
});

test("窗口缩放：从宽到窄自动改为浮层并撤销让位，回到宽屏再让位", () => {
  const { env, drawer } = setup();
  drawer.open();
  env.win.innerWidth = 800;
  env.win.dispatch("resize");
  env.flushFrames();
  assert.equal(drawer.diagnostics().mode, "overlay");
  assert.equal(env.root.hasAttribute(ROOM_ATTR), false);
  env.win.innerWidth = 1440;
  env.win.dispatch("resize");
  env.flushFrames();
  assert.equal(drawer.diagnostics().mode, "inset");
});

test("拖拽调宽：左边缘拖动钳位到 300 ~ min(560, 48vw)，松手才写进 paseo-companion.drawer", () => {
  const { env, drawer, resize, storage } = setup({ env: { innerWidth: 1000 } });
  drawer.open();
  assert.equal(drawer.diagnostics().mode, "inset");
  resize.dispatch("pointerdown", { button: 0, pointerId: 1 });
  resize.dispatch("pointermove", { clientX: 10 });
  assert.equal(drawer.diagnostics().width, 480, "上限 floor(1000 × 0.48)");
  assert.equal(drawer.diagnostics().mode, "overlay", "拖宽到让位后对话区不足 560 时改为浮层");
  const before = JSON.parse(storage.getItem("paseo-companion.drawer")).width;
  resize.dispatch("pointermove", { clientX: 990 });
  assert.equal(drawer.diagnostics().width, 300, "下限 300");
  assert.equal(JSON.parse(storage.getItem("paseo-companion.drawer")).width, before, "拖动过程中不写存档");
  resize.dispatch("pointerup", { pointerId: 1 });
  assert.equal(JSON.parse(storage.getItem("paseo-companion.drawer")).width, 300);
  assert.equal(drawer.diagnostics().mode, "inset");
  assert.match(env.doc.getElementById(ROOM_STYLE_ID).textContent, /calc\(100% - 300px\)/);
});

test("R[11] 缩小窗口只钳位当前宽度，不改用户选的宽度；窗口变回宽屏后恢复用户宽度", () => {
  const storage = memoryStorage({ "paseo-companion.drawer": JSON.stringify({ open: true, width: 520, order: [] }) });
  const { env, drawer } = setup({ storage });
  assert.equal(drawer.diagnostics().width, 520);
  env.win.innerWidth = 1000;
  env.win.dispatch("resize");
  env.flushFrames();
  assert.equal(drawer.diagnostics().width, 480, "当前窗口下钳位");
  assert.equal(drawer.diagnostics().prefWidth, 520);
  drawer.close();
  drawer.open();
  assert.equal(JSON.parse(storage.getItem("paseo-companion.drawer")).width, 520, "开关抽屉时存的仍是用户宽度");
  env.win.innerWidth = 1440;
  env.win.dispatch("resize");
  env.flushFrames();
  assert.equal(drawer.diagnostics().width, 520, "回到宽屏恢复用户宽度");
});

test("偏好按设备记忆：打开状态、宽度、顺序都在 paseo-companion.* 前缀下；Emby 默认收起", () => {
  const storage = memoryStorage({ "paseo-companion.drawer": JSON.stringify({ open: true, width: 420, order: ["tasks", "usage"] }) });
  const { drawer, log } = setup({ storage });
  assert.equal(drawer.isOpen(), true, "上次开着，刷新后仍开着");
  assert.equal(drawer.diagnostics().width, 420);
  assert.deepEqual(drawer.diagnostics().order, ["tasks", "usage", "hongguo", "emby"]);
  assert.deepEqual(log.shell.order, ["tasks", "usage", "hongguo", "emby"]);
  assert.deepEqual(JSON.parse(storage.getItem("paseo-companion.agent-companion.shell.collapsed")), ["emby"]);
  assert.equal(drawer.diagnostics().cards.emby.collapsed, true);
  for (const key of storage.map.keys()) assert.ok(key.startsWith("paseo-companion.") || key.startsWith("agent-companion.paseo.card."), key);
});

test("R[05] 恢复上次打开的抽屉：首份设置到达前只恢复外框，不挂任何卡片、不建媒体会话、不取任务订阅；到达后只挂启用的卡片", async () => {
  const storage = memoryStorage({ "paseo-companion.drawer": JSON.stringify({ open: true, width: 380, order: [] }) });
  const { drawer, log, empty, edge } = setup({ storage, settings: null });
  assert.equal(drawer.isOpen(), true, "外框照常恢复");
  assert.equal(drawer.diagnostics().settingsReady, false);
  assert.deepEqual(log.mounts, []);
  assert.deepEqual(log.connects, []);
  assert.deepEqual(log.taskLeases, []);
  assert.equal(empty().hidden, false);
  assert.match(empty().textContent, /正在读取/);
  assert.equal(log.shell.entries.get("hongguo").outer.hidden, true, "设置未到时卡片槽位也不显示");

  drawer.setSettings({ usage: true, tasks: false, hongguo: false, emby: true });
  assert.deepEqual(log.mounts.map((item) => item.id), ["usage"], "只挂启用的卡片");
  assert.deepEqual(log.connects, [], "红果关闭、Emby 收起：没有媒体会话");
  assert.deepEqual(log.taskLeases, [], "任务关闭：不取任务订阅");
  assert.equal(empty().hidden, true);

  drawer.setSettings({ usage: true, tasks: true, hongguo: false, emby: true });
  assert.deepEqual(log.taskLeases, [["A", "acquire"]], "打开任务时才开始订阅");
  drawer.setSettings({ usage: true, tasks: false, hongguo: false, emby: true });
  await tick();
  assert.deepEqual(log.taskLeases, [["A", "acquire"], ["A", "release"]], "关闭任务时释放订阅");
  assert.equal(edge.hidden, true);
});

test("额度 / 任务：首次打开才挂载；任务卡片拿到关闭自身提醒的设置、Paseo threads 与 tasks 提醒入口；额度 status 走数据源", async () => {
  const { drawer, log } = setup();
  assert.equal(log.mounts.length, 0, "抽屉没打开过时不挂任何卡片");
  drawer.open();
  const usage = mountsOf(log, "usage")[0];
  const tasks = mountsOf(log, "tasks")[0];
  assert.ok(usage && tasks);
  assert.deepEqual(tasks.ctx.settings, TASKS_CARD_SETTINGS);
  assert.equal(tasks.ctx.settings.alertAttention, "off");
  assert.equal(tasks.ctx.settings.alertDone, "off");
  assert.equal(tasks.ctx.threads.trace, false);
  assert.equal(typeof tasks.ctx.attention.notify, "function");
  assert.equal(usage.ctx.attention, undefined, "额度卡片没有提醒能力");
  await usage.ctx.rpc("status", { force: true });
  assert.deepEqual(log.usage, [["A", true]]);
  await assert.rejects(usage.ctx.rpc("other"), (error) => error.code === "RPC_UNKNOWN_METHOD");

  drawer.close();
  assert.equal(usage.disposed, false);
  assert.deepEqual(usage.visible, [false]);
  drawer.open();
  assert.equal(mountsOf(log, "usage").length, 1);
  drawer.setSettings({ ...ALL_ON, usage: false });
  await tick();
  assert.equal(usage.disposed, true);
  assert.equal(log.shell.entries.get("usage").outer.hidden, true);
});

test("R[08] 卡片每次挂载都取当前语言：切换界面语言后重新展开的卡片用新语言", async () => {
  let current = "zh-CN";
  const env = createEnv();
  const log = { mounts: [], connects: [], releases: [], stops: [], focus: [], usage: [], taskLeases: [], errors: [], slowDispose: [] };
  const handlers = new Map();
  const drawer = createCompanionDrawer({
    document: env.doc, storage: memoryStorage(), locale: () => current, settings: ALL_ON,
    cards: [fakeCard("usage", log), fakeCard("hongguo", log, { media: true })],
    createShell: fakeShell(log), createAttentionLayer: fakeLayer(log),
    createMediaRpc: ({ transport }) => (operation, params) => transport({ operation, params }),
    sources: makeSources(log, handlers)
  });
  drawer.open();
  handlers.get("hongguo").ready("s1");
  assert.equal(mountsOf(log, "hongguo")[0].ctx.locale, "zh-CN");
  current = "en";
  log.shell.entries.get("hongguo").setCollapsed(true);
  await tick();
  log.shell.entries.get("hongguo").setCollapsed(false);
  handlers.get("hongguo").ready("s2");
  assert.equal(mountsOf(log, "hongguo")[1].ctx.locale, "en");
  await drawer.dispose();
});

test("媒体会话：红果展开即连接，Emby 收起不连；同一 session 不重挂、新 session 重挂；折叠 / 关抽屉 / 关设置都立即 media.release", async () => {
  const { drawer, log, handlers } = setup();
  drawer.open();
  assert.deepEqual(log.connects.map(([card]) => card), ["hongguo"]);
  const [, firstTarget] = log.connects[0];
  assert.equal(mountsOf(log, "hongguo").length, 0, "ready 之前只显示连接中");
  handlers.get("hongguo").ready("s1");
  assert.equal(mountsOf(log, "hongguo").length, 1);
  handlers.get("hongguo").ready("s1");
  assert.equal(mountsOf(log, "hongguo").length, 1, "宽限期内重连（同一 session）不重挂，播放不中断");
  handlers.get("hongguo").ready("s2");
  await tick();
  assert.equal(mountsOf(log, "hongguo").length, 2, "会话被回收重建（新 session）重挂卡片");
  assert.equal(mountsOf(log, "hongguo")[0].disposed, true);

  log.shell.entries.get("hongguo").setCollapsed(true);
  await tick();
  assert.deepEqual(log.releases, [["hongguo", firstTarget, "A"]]);
  assert.deepEqual(log.stops, [["hongguo", firstTarget, "A"]]);
  assert.equal(mountsOf(log, "hongguo")[1].disposed, true);
  log.shell.entries.get("hongguo").setCollapsed(false);
  const secondTarget = drawer.diagnostics().cards.hongguo.targetId;
  assert.ok(secondTarget && secondTarget !== firstTarget);

  log.shell.entries.get("emby").setCollapsed(false);
  assert.deepEqual(log.connects.map(([card]) => card), ["hongguo", "hongguo", "emby"]);
  drawer.close();
  await tick();
  assert.deepEqual(log.releases.slice(1).map(([card]) => card).sort(), ["emby", "hongguo"]);
  assert.equal(drawer.diagnostics().cards.hongguo.targetId, null);

  drawer.open();
  await tick();
  handlers.get("hongguo").ready("s3");
  const releasesBefore = log.releases.length;
  drawer.setSettings({ ...ALL_ON, hongguo: false });
  await tick();
  assert.equal(log.releases.length, releasesBefore + 1);
  assert.equal(log.releases.at(-1)[0], "hongguo");
  assert.equal(log.shell.entries.get("hongguo").outer.hidden, true);
  assert.equal(log.connects.filter(([card]) => card === "hongguo").length, 3, "关闭后不再连接");
});

test("R[02] 会话换代：旧播放器的异步 dispose 结束（清空根节点）之后才挂新播放器，新播放器不会被清掉", async () => {
  const { drawer, log, handlers } = setup();
  drawer.open();
  handlers.get("hongguo").ready("s1");
  const root = log.shell.entries.get("hongguo").root;
  const first = mountsOf(log, "hongguo")[0];
  assert.deepEqual(root.children.map((node) => node.id), [first.marker.id]);
  const slow = deferred();
  log.slowDispose.push(slow);
  handlers.get("hongguo").ready("s2");
  handlers.get("hongguo").ready("s3");
  await tick();
  assert.equal(mountsOf(log, "hongguo").length, 1, "旧实例还在卸载：新实例先不挂");
  slow.resolve();
  await tick();
  await tick();
  const mounted = mountsOf(log, "hongguo");
  assert.equal(mounted.length, 2, "连续两次换代只挂最新一代");
  assert.deepEqual(root.children.map((node) => node.id), [mounted[1].marker.id], "根节点里是新播放器，没有被旧实例清空");
  assert.equal(drawer.diagnostics().cards.hongguo.mounted, true);

  // 收起后立刻展开：上一代还没卸载完时新会话等它结束再挂，同样不会被清空。
  const slow2 = deferred();
  log.slowDispose.push(slow2);
  log.shell.entries.get("hongguo").setCollapsed(true);
  log.shell.entries.get("hongguo").setCollapsed(false);
  assert.equal(log.connects.filter(([card]) => card === "hongguo").length, 1, "上一代卸载完成前不建新会话");
  slow2.resolve();
  await tick();
  await tick();
  assert.equal(log.connects.filter(([card]) => card === "hongguo").length, 2);
  handlers.get("hongguo").ready("s9");
  await tick();
  const latest = mountsOf(log, "hongguo").at(-1);
  assert.deepEqual(root.children.map((node) => node.id), [latest.marker.id]);
});

test("R[06] 关闭抽屉后立即卸载：dispose 一直等到折叠 / 关闭时发起的 media.release 完成；重复调用返回同一个 Promise", async () => {
  const gate = deferred();
  const { drawer, log, handlers } = setup({ releaseGate: gate });
  drawer.open();
  handlers.get("hongguo").ready("s1");
  drawer.close();
  assert.equal(drawer.diagnostics().inflight > 0, true, "关闭时发起的释放在进行中");
  let finished = false;
  const disposing = drawer.dispose();
  assert.equal(drawer.dispose(), disposing, "重复 stop 等同一批清理");
  void disposing.then(() => { finished = true; });
  await tick();
  await tick();
  assert.equal(finished, false, "media.release 没完成之前 dispose 不报告结束");
  assert.deepEqual(log.releases, []);
  gate.resolve();
  await disposing;
  assert.equal(finished, true);
  assert.equal(log.releases.length, 1);
  assert.equal(log.stops.length, 1);
});

test("换 host（setSources）：释放原 host 的媒体会话与任务订阅（发给原 host），再按新 host 的数据源与设置挂载", async () => {
  const { drawer, log, handlers } = setup();
  drawer.open();
  handlers.get("hongguo").ready("s1");
  const [, targetA] = log.connects[0];
  const handlersB = new Map();
  const sourcesB = makeSources(log, handlersB, { tag: "B" });
  const done = drawer.setSources(sourcesB, { usage: true, tasks: true, hongguo: true, emby: false });
  await done;
  await tick();
  assert.deepEqual(log.releases, [["hongguo", targetA, "A"]], "原 host 的会话释放发给原 host");
  assert.deepEqual(log.taskLeases, [["A", "acquire"], ["A", "release"], ["B", "acquire"]]);
  assert.equal(log.connects.at(-1)[2], "B", "红果在新 host 上重新连接");
  const usage = mountsOf(log, "usage").at(-1);
  await usage.ctx.rpc("status", {});
  assert.deepEqual(log.usage.at(-1), ["B", false]);
  assert.equal(log.shell.entries.get("emby").outer.hidden, true, "用新 host 的设置");
});

test("媒体会话出错：卡片显示错误、释放会话，不留半挂的播放器", async () => {
  const { drawer, log, handlers } = setup();
  drawer.open();
  handlers.get("hongguo").error(Object.assign(new Error("会话被拒绝"), { code: "CORE_UNAVAILABLE" }));
  await tick();
  assert.equal(log.shell.entries.get("hongguo").errors.length, 1);
  assert.equal(log.releases.length, 1);
  assert.equal(drawer.diagnostics().cards.hongguo.mounted, false);
});

test("单一提醒来源：companion.attention 事件经提醒层显示；有 agentId 才带「去处理」，点了走发出提醒的 host", () => {
  const { drawer, log } = setup();
  assert.equal(drawer.notify({ id: "perm:a1:1", kind: "permission", agentId: "a1", title: "部署", body: "等你审批", pause: true }), true);
  const [notice] = log.layer.notices;
  assert.equal(notice.card, "companion");
  assert.equal(notice.tone, "attention");
  assert.equal(notice.pause, true);
  assert.equal(notice.sticky, true);
  assert.equal(notice.key, "a1");
  assert.equal(notice.action.label, "去处理");
  notice.action.run();
  assert.deepEqual(log.focus, [["A", "a1"]]);
  const viaB = [];
  drawer.notify({ id: "perm:b1:1", kind: "permission", agentId: "b1", title: "B", body: "" }, (agentId) => viaB.push(agentId));
  log.layer.notices[1].action.run();
  assert.deepEqual(viaB, ["b1"], "提醒来自另一个 host 时用它自己的跳转");
  drawer.notify({ id: "done:a2:1", kind: "done", agentId: "a2", title: "补单测", body: "完成" });
  assert.equal(log.layer.notices[2].tone, "done");
  assert.equal(log.layer.notices[2].sticky, false);
  drawer.notify({ id: "test:1", kind: "permission", title: "测试提醒", body: "" });
  assert.equal(log.layer.notices[3].action, null, "测试提醒（没有 agentId）不显示「去处理」");
  assert.equal(drawer.notify({ kind: "done" }), false, "没有 id 的事件忽略");
});

test("顶栏在场 / 主题：有顶栏按钮时用推送的主题、不显示呼出条；没有时显示右边缘呼出条并按页面背景采样亮暗", () => {
  const { env, drawer, edge, host } = setup({ env: { background: "rgb(255, 255, 255)" } });
  assert.equal(edge.hidden, false, "还没有顶栏组件登记时显示呼出条");
  assert.equal(env.intervals.size, 1, "没有顶栏推送时定时采样页面背景");
  assert.equal(host.style.getPropertyValue("color-scheme"), "light", "白底页面用亮色");

  const dark = { surface0: "#181b1a", surface1: "#212423", surface2: "#2a2d2c", foreground: "#eee", foregroundMuted: "#999", border: "#333", accent: "#20b26b" };
  drawer.setTheme(dark);
  drawer.setHeaderPresent(true);
  assert.equal(edge.hidden, true);
  assert.equal(env.intervals.size, 0, "有顶栏推送时停止采样");
  assert.equal(host.style.getPropertyValue("color-scheme"), "dark", "顶栏推送的主题优先");
  assert.equal(host.style.getPropertyValue("--cc-card-bg"), "#212423", "卡片底色映射自 theme.colors.surface1");

  drawer.setHeaderPresent(false);
  assert.equal(host.style.getPropertyValue("color-scheme"), "light");
  assert.equal(edge.hidden, false);
  edge.dispatch("click");
  assert.equal(drawer.isOpen(), true);
  assert.equal(edge.hidden, true, "打开后呼出条隐藏");
});

test("R[10] 无顶栏页的主题采样：优先宿主主题变量与 #root 里应用自己的表面，不被 body 上按系统偏好给的底色带偏", () => {
  // 系统深色（body 是 index.html 按 prefers-color-scheme 给的 #181b1a），应用主题是浅色。
  const a = setup({ env: { background: "rgb(24, 27, 26)", prefersDark: true } });
  const appSurface = a.env.doc.createElement("div");
  appSurface.computed = { backgroundColor: "rgb(255, 255, 255)" };
  a.env.root.append(appSurface);
  a.drawer.setHeaderPresent(true);
  a.drawer.setHeaderPresent(false);
  assert.equal(a.host.style.getPropertyValue("color-scheme"), "light", "#root 里的应用表面优先于 body");

  const b = setup({ env: { background: "rgb(24, 27, 26)", prefersDark: true } });
  b.env.rootVars.set("--colors-surface0", "#fafafa");
  b.drawer.setHeaderPresent(true);
  b.drawer.setHeaderPresent(false);
  assert.equal(b.host.style.getPropertyValue("color-scheme"), "light", "宿主主题变量最优先");

  const c = setup({ env: { background: "rgba(0, 0, 0, 0)", prefersDark: false } });
  assert.equal(c.host.style.getPropertyValue("color-scheme"), "light", "什么都采样不到时看系统偏好");
});

test("卸载零残留：移除宿主节点、让位样式与 #root 属性、监听、定时器、观察器；释放全部媒体会话与任务订阅", async () => {
  const { env, drawer, log, handlers } = setup({ env: { overlayRoot: true } });
  drawer.open();
  handlers.get("hongguo").ready("s1");
  assert.ok(env.win.listenerCount() > 0);
  const done = drawer.dispose();
  assert.equal(env.doc.getElementById(DRAWER_HOST_ID), null);
  assert.equal(env.doc.getElementById(ROOM_STYLE_ID), null);
  assert.equal(env.root.hasAttribute(ROOM_ATTR), false);
  assert.equal(env.win.listenerCount(), 0);
  assert.equal(env.intervals.size, 0);
  assert.equal(env.frames.size, 0);
  assert.ok(env.observers.every((observer) => !observer.active), "body 与 #overlay-root 的观察器都断开");
  await done;
  assert.equal(log.releases.length, 1);
  assert.equal(log.stops.length, 1);
  assert.ok(log.mounts.every((item) => item.disposed));
  assert.equal(log.layer.disposed, true);
  assert.equal(log.shell.disposed, true);
  assert.deepEqual(log.taskLeases, [["A", "acquire"], ["A", "release"]], "任务订阅还回去");
  drawer.open();
  assert.equal(drawer.isOpen(), false);
  assert.equal(drawer.notify({ id: "x", kind: "done" }), false);
  await drawer.dispose();
});

test("实机回归：任务卡片的 autoAdd 跟随插件设置 tasksAutoAdd（默认开），切换时就地 updateSettings、不重挂卡片", async () => {
  const { drawer, log } = setup({ settings: { ...ALL_ON, tasksAutoAdd: false } });
  drawer.open();
  const tasks = mountsOf(log, "tasks")[0];
  assert.equal(tasks.ctx.settings.autoAdd, false, "手动精选：空态提示「打开一个会话，就能把它加入看板」");
  assert.equal(tasks.ctx.settings.alertAttention, "off", "其余卡片设置不变");
  drawer.setSettings({ ...ALL_ON, tasksAutoAdd: true });
  assert.equal(mountsOf(log, "tasks").length, 1, "不重挂");
  assert.equal(tasks.ctx.settings.autoAdd, true);
  drawer.setSettings({ ...ALL_ON });
  assert.equal(tasks.ctx.settings.autoAdd, true, "缺省即自动显示活跃会话");
  assert.equal(TASKS_CARD_SETTINGS.autoAdd, true);
  drawer.dispose();
});

test("真实的抽屉卡片表：任务看板声明 overlay（悬停 Trace 才会挂浮层），其它卡片不要浮层", () => {
  const capabilities = Object.fromEntries(DRAWER_CARDS.map((card) => [card.id, card.manifest.capabilities ?? []]));
  assert.ok(capabilities.tasks.includes("overlay"), "漏了 overlay 时 Trace 会退回顶层 popover，盖住 Paseo 的 Modal / 菜单");
  assert.ok(capabilities.tasks.includes("threads"));
  assert.deepEqual(Object.keys(capabilities).sort(), ["emby", "tasks", "usage"], "公开的 Paseo 抽屉不带红果");
  for (const id of ["usage", "emby"]) assert.equal(capabilities[id].includes("overlay"), false, id);
});

test("Trace 浮层层级：声明了 overlay 的任务卡片拿到原版浮层（topLayer=false），宿主节点在抽屉之后、#overlay-root 之前、z-index 1；换 host / 卸载时移除", async () => {
  const { drawer, log, env, host } = setup({ overlay: true, env: { overlayRoot: true } });
  drawer.open();
  const tasks = mountsOf(log, "tasks")[0];
  const usage = mountsOf(log, "usage")[0];
  assert.equal(usage.ctx.overlay, undefined, "没声明 overlay 的卡片没有浮层能力");
  assert.equal(tasks.ctx.overlay.topLayer, false, "浮层不在页面顶层：卡片不用 popover");
  const root = tasks.ctx.overlay.root;
  assert.ok(root, "第一次取 root 时建宿主节点");
  const overlayHost = env.doc.getElementById("agent-companion-overlay-tasks");
  const children = env.doc.body.children;
  const overlayRoot = env.doc.getElementById("overlay-root");
  assert.ok(children.indexOf(host) < children.indexOf(overlayHost), "在抽屉之后（盖在抽屉上）");
  assert.ok(children.indexOf(overlayHost) < children.indexOf(overlayRoot), "在 #overlay-root 之前（宿主弹窗、Cmd+K、下拉菜单盖在它上面）");
  assert.match(overlayHost.style.cssText, /z-index:1 !important/);
  assert.match(overlayHost.style.cssText, /pointer-events:none/);
  assert.equal(tasks.ctx.overlay.root, root, "再取复用同一层");

  // 关抽屉：任务卡片只标为不可见（卡片自己收起浮层），浮层宿主保留；换 host：卡片卸载，浮层随卡片 effects 移除。
  drawer.close();
  assert.ok(overlayHost.isConnected);
  drawer.open();
  await drawer.setSources(makeSources(log, new Map(), { tag: "B" }), ALL_ON);
  await tick();
  assert.equal(overlayHost.isConnected, false, "换 host 后旧卡片的浮层移除");
  assert.throws(() => tasks.ctx.overlay.root, (error) => error.code === "STATE_DISPOSED");
  const next = mountsOf(log, "tasks").at(-1);
  assert.notEqual(next, tasks);
  void next.ctx.overlay.root;
  assert.ok(env.doc.getElementById("agent-companion-overlay-tasks"));
  await drawer.dispose();
  assert.equal(env.doc.getElementById("agent-companion-overlay-tasks"), null, "卸载零残留");
});

// ---------- 侧栏工作区行左侧的任务色竖条（drawer/sidebar-bars.mjs） ----------
// 假 DOM 只认 sidebar-bars 用到的简单选择器：[attr]、[attr="v"]、[attr^="v"]，可带标签前缀（如 style[id^="..."]）。
function matchesSimple(node, selector) {
  const match = /^([a-z]*)((?:\[[^\]]+\])*)$/i.exec(selector.trim());
  if (!match) throw new Error(`假 DOM 不支持的选择器：${selector}`);
  if (match[1] && node.tagName !== match[1].toUpperCase()) return false;
  for (const [, name, op, value] of match[2].matchAll(/\[([\w-]+)(?:(\^?=)"([^"]*)")?\]/g)) {
    const actual = name === "id" ? (node.id || null) : node.getAttribute(name);
    if (actual === null) return false;
    if (op === "=" && actual !== value) return false;
    if (op === "^=" && !actual.startsWith(value)) return false;
  }
  return true;
}
function descendants(node) {
  const all = [];
  const walk = (parent) => { for (const child of parent.children) { all.push(child); walk(child); } };
  walk(node);
  return all;
}
function sidebarEnv() {
  const env = createEnv();
  const select = (scope, selector) => descendants(scope).filter((node) => selector.split(",").some((part) => matchesSimple(node, part)));
  env.doc.querySelectorAll = (selector) => select(env.doc.documentElement, selector);
  const nav = env.doc.createElement("nav");
  env.root.append(nav);
  const row = (key) => {
    const node = env.doc.createElement("div");
    node.nodeType = 1;
    node.setAttribute("data-testid", `${SIDEBAR_ROW_PREFIX}${key}`);
    node.setAttribute("style", "padding-left:8px");
    node.className = "css-view-g5y9jx r-position-bse0yd";
    node.matches = (selector) => matchesSimple(node, selector);
    node.querySelector = (selector) => select(node, selector)[0] ?? null;
    nav.append(node);
    return node;
  };
  const tab = (agentId) => {
    const node = env.doc.createElement("div");
    node.nodeType = 1;
    node.setAttribute("data-testid", `${TAB_PREFIX}${agentId}`);
    node.matches = (selector) => matchesSimple(node, selector);
    node.querySelector = (selector) => select(node, selector)[0] ?? null;
    nav.append(node);
    return node;
  };
  const companionAttrs = () => descendants(env.doc.documentElement)
    .flatMap((node) => [...node.attributes.keys()].filter((name) => name.startsWith("data-companion")));
  const barStyles = () => env.doc.querySelectorAll(`style[id^="${BAR_STYLE_ID_PREFIX}"]`);
  return { env, nav, row, tab, companionAttrs, barStyles };
}

test("侧栏竖条：键与 Paseo 行 testID 一致（serverId:workspaceId），颜色校验、限段、样式为 3px 宽的 ::before 竖条", () => {
  assert.equal(sidebarRowKey("srv-1", "ws-9"), "srv-1:ws-9");
  assert.deepEqual(normalizeBarColors(["#3FB37F", "red", 7, "#abc", "#3b8ff0", "#f08a36", "#ee6b8f"]), ["#3fb37f", "#abc", "#3b8ff0", "#f08a36"]);
  assert.equal(MAX_BAR_SEGMENTS, 4);
  assert.equal(barColorToken([]), null);
  assert.equal(barColorToken(["#3fb37f", "#3b8ff0"]), "3fb37f-3b8ff0");
  assert.equal(barBackground(["#3fb37f"]), "#3fb37f");
  assert.equal(barBackground(["#3fb37f", "#3b8ff0"]), "linear-gradient(to bottom,#3fb37f 0% 50%,#3b8ff0 50% 100%)");
  const css = sidebarBarsCss(["3fb37f", "3fb37f-3b8ff0", "3fb37f"]);
  assert.match(css, /\[data-companion-mark="task-bar"\]::before\{content:"";position:absolute;left:2px;top:50%;width:3px;/);
  assert.match(css, /border-radius:999px/);
  assert.match(css, /pointer-events:none/);
  assert.equal(css.match(/\[data-companion-color="3fb37f"\]/g).length, 1, "同一种颜色组合只出一条规则");
  assert.match(css, /\[data-companion-color="3fb37f-3b8ff0"\]\{--agent-companion-bar:linear-gradient\(to bottom,#3fb37f 0% 50%,#3b8ff0 50% 100%\);--agent-companion-bar-h:20px\}/);
});

test("侧栏竖条：只给命中的行加 data-companion-mark / data-companion-color，改色同步、移出清除，不碰 style / class", () => {
  const { env, row, barStyles } = sidebarEnv();
  const a = row("h1:ws-a");
  const b = row("h1:ws-b");
  const other = row("h2:ws-a");
  const errors = [];
  const bars = createSidebarTaskBars({ document: env.doc, window: env.win, onError: (error) => errors.push(error) });
  assert.equal(barStyles().length, 0, "没有任务时不建样式表");
  assert.equal(env.observers.length, 0, "没有任务时不观察 DOM");

  bars.set("h1:ws-a", ["#3fb37f"]);
  bars.set("h1:ws-b", ["#3B8FF0", "#f08a36"]);
  assert.equal(a.hasAttribute(BAR_MARK_ATTR), false, "下一帧才落到 DOM（合并多次 set）");
  assert.equal(env.frames.size, 1, "两次 set 只排一帧");
  env.flushFrames();
  assert.equal(a.getAttribute(BAR_MARK_ATTR), "task-bar");
  assert.equal(a.getAttribute(BAR_COLOR_ATTR), "3fb37f");
  assert.equal(b.getAttribute(BAR_COLOR_ATTR), "3b8ff0-f08a36", "多个任务：分段竖条");
  assert.equal(other.hasAttribute(BAR_MARK_ATTR), false, "别的 host 上同 id 的工作区不画");
  for (const node of [a, b]) {
    assert.equal(node.getAttribute("style"), "padding-left:8px", "不改原生内联 style");
    assert.equal(node.className, "css-view-g5y9jx r-position-bse0yd", "不改 class");
  }
  assert.equal(barStyles().length, 1);
  assert.match(barStyles()[0].textContent, /\[data-companion-color="3fb37f"\]\{--agent-companion-bar:#3fb37f\}/);
  assert.equal(bars.size, 2);

  // 改色：属性与样式表同步换掉，旧颜色的规则撤掉。
  bars.set("h1:ws-a", ["#ee6b8f"]);
  bars.flush();
  assert.equal(a.getAttribute(BAR_COLOR_ATTR), "ee6b8f");
  assert.doesNotMatch(barStyles()[0].textContent, /"3fb37f"/);
  // 同样的颜色再 set 不排帧。
  bars.set("h1:ws-a", ["#EE6B8F"]);
  assert.equal(env.frames.size, 0, "颜色没变不重画");

  // 移出看板：撤掉这一行的属性；全部撤掉后样式表与观察器也撤掉。
  bars.set("h1:ws-b", []);
  bars.flush();
  assert.equal(b.hasAttribute(BAR_MARK_ATTR), false);
  assert.equal(b.hasAttribute(BAR_COLOR_ATTR), false);
  assert.equal(a.getAttribute(BAR_COLOR_ATTR), "ee6b8f", "其它行不受影响");
  bars.set("h1:ws-a", null);
  bars.flush();
  assert.equal(a.hasAttribute(BAR_MARK_ATTR), false);
  assert.equal(barStyles().length, 0, "没有竖条时撤掉样式表");
  assert.ok(env.observers.every((observer) => !observer.active), "没有竖条时断开观察器");
  assert.deepEqual(errors, []);
  bars.dispose();
});

test("侧栏竖条：虚拟列表回收 / React 重绘换掉行节点时由 MutationObserver 补画；无关变化不排帧", () => {
  const { env, nav, row } = sidebarEnv();
  const bars = createSidebarTaskBars({ document: env.doc, window: env.win });
  row("h1:ws-a");
  bars.set("h1:ws-a", ["#3fb37f"]);
  bars.flush();
  const observer = env.observers.find((item) => item.active);
  assert.ok(observer, "有竖条时观察侧栏");
  assert.equal(observer.target, env.doc.body);

  // 对话区流式输出之类：新增的节点里没有侧栏行，不排帧。
  const text = env.doc.createElement("p");
  text.nodeType = 1;
  observer.callback([{ type: "childList", addedNodes: [text] }]);
  assert.equal(env.frames.size, 0, "无关变化忽略");

  // 行被卸载后重新挂上一个新节点（滚出视口再滚回来）。
  nav.replaceChildren();
  const fresh = row("h1:ws-a");
  assert.equal(fresh.hasAttribute(BAR_MARK_ATTR), false);
  observer.callback([{ type: "childList", addedNodes: [fresh] }]);
  assert.equal(env.frames.size, 1);
  env.flushFrames();
  assert.equal(fresh.getAttribute(BAR_COLOR_ATTR), "3fb37f", "新节点补上竖条");
  bars.dispose();
});

test("侧栏竖条卸载零残留：撤掉全部 data-companion-* 属性、样式表、观察器与待处理的帧；多实例只撤自己的，最后一个扫干净（含旧版本残留）", () => {
  const { env, row, companionAttrs, barStyles } = sidebarEnv();
  const a = row("h1:ws-a");
  const b = row("h2:ws-b");
  // 上一版插件（热重载、异常退出）留下的标记与样式：第一个实例启动时扫掉。
  const stale = row("h9:ws-old");
  stale.setAttribute(BAR_MARK_ATTR, "task-bar");
  stale.setAttribute(BAR_COLOR_ATTR, "123456");
  const staleStyle = env.doc.createElement("style");
  staleStyle.id = `${BAR_STYLE_ID_PREFIX}-old`;
  env.doc.head.append(staleStyle);

  const first = createSidebarTaskBars({ document: env.doc, window: env.win });
  assert.equal(stale.hasAttribute(BAR_MARK_ATTR), false, "启动时扫掉旧版本留下的标记");
  assert.equal(staleStyle.isConnected, false, "启动时扫掉旧版本留下的样式表");
  const second = createSidebarTaskBars({ document: env.doc, window: env.win });
  first.set("h1:ws-a", ["#3fb37f"]);
  second.set("h2:ws-b", ["#3b8ff0"]);
  env.flushFrames();
  assert.equal(barStyles().length, 2, "每个实例一张自己的样式表");

  first.set("h1:ws-a", ["#a07ae8"]);
  assert.equal(env.frames.size, 1, "有一帧待处理");
  first.dispose();
  assert.equal(env.frames.size, 0, "卸载时取消待处理的帧");
  assert.equal(a.hasAttribute(BAR_MARK_ATTR), false, "撤掉自己画的行");
  assert.equal(b.getAttribute(BAR_COLOR_ATTR), "3b8ff0", "别的实例（另一个 host）画的行不动");
  assert.equal(barStyles().length, 1);
  first.set("h1:ws-a", ["#3fb37f"]);
  assert.equal(env.frames.size, 0, "卸载后 set 不再生效");

  second.dispose();
  assert.deepEqual(companionAttrs(), [], "页面上不留任何 data-companion-* 属性");
  assert.equal(barStyles().length, 0, "不留样式表");
  assert.ok(env.observers.every((observer) => !observer.active), "观察器全部断开");
  assert.equal(env.win.__agentCompanionSidebarBars, undefined, "全局登记表随最后一个实例删除");
  second.dispose();
});

test("顶部 Agent Tab 上色（方案 A）：命中 workspace-tab-agent_<id> 贴底部 2px 细条 + 淡色微光，改色 / 移出 / 重绘补画 / 卸载零残留", () => {
  assert.equal(tabColorToken("#EE6B8F"), "ee6b8f");
  assert.equal(tabColorToken("not-a-color"), null);
  const css = sidebarBarsCss([], ["ee6b8f", "3fb37f"]);
  assert.match(css, /\[data-companion-mark="task-tab"\]\{position:relative;background-image:linear-gradient/);
  assert.match(css, /\[data-companion-mark="task-tab"\]::after\{content:"";position:absolute;left:7px;right:7px;bottom:1px;height:2px;/);
  assert.match(css, /\[data-companion-mark="task-tab"\]\[data-companion-color="ee6b8f"\]\{--agent-companion-tab:#ee6b8f\}/);

  const { env, nav, tab, companionAttrs, barStyles } = sidebarEnv();
  const t1 = tab("agent-1");
  const t2 = tab("agent-2");
  const bars = createSidebarTaskBars({ document: env.doc, window: env.win });

  bars.setTabs([["agent-1", "#ee6b8f"], ["agent-2", "#3fb37f"]]);
  assert.equal(bars.tabSize, 2);
  env.flushFrames();
  assert.equal(t1.getAttribute(BAR_MARK_ATTR), TAB_MARK);
  assert.equal(t1.getAttribute(BAR_COLOR_ATTR), "ee6b8f");
  assert.equal(t2.getAttribute(BAR_COLOR_ATTR), "3fb37f");
  assert.equal(barStyles().length, 1);

  // 相同映射再 setTabs 不排帧。
  bars.setTabs([["agent-1", "#EE6B8F"], ["agent-2", "#3fb37f"]]);
  assert.equal(env.frames.size, 0, "Tab 颜色未变不重画");

  // 改色与移出。
  bars.setTabs([["agent-1", "#a07ae8"]]);
  bars.flush();
  assert.equal(t1.getAttribute(BAR_COLOR_ATTR), "a07ae8");
  assert.equal(t2.hasAttribute(BAR_MARK_ATTR), false, "移出看板的 Tab 撤掉颜色");

  // 切换工作区后 Tab 节点重挂：MutationObserver 自动补画。
  const observer = env.observers.find((item) => item.active);
  assert.ok(observer);
  nav.replaceChildren();
  const t1Fresh = tab("agent-1");
  observer.callback([{ type: "childList", addedNodes: [t1Fresh] }]);
  assert.equal(env.frames.size, 1);
  env.flushFrames();
  assert.equal(t1Fresh.getAttribute(BAR_COLOR_ATTR), "a07ae8");

  bars.dispose();
  assert.deepEqual(companionAttrs(), [], "卸载后 Tab 不留任何属性");
  assert.equal(barStyles().length, 0);
});
