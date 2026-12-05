// Paseo 全局伴侣抽屉控制器（packages/companion-core/src/drawer）的单元测试：手写的最小假 DOM + 注入替身外壳、
// 提醒层与卡片，验证让位 / probeRoom 降级、窄屏浮层与 Esc、拖拽调宽钳位、媒体会话生命周期、单一提醒来源、
// 主题兜底与卸载零残留。真实 Chromium 里的同一套场景见 scripts/smoke-paseo-drawer.mjs。
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCompanionDrawer, TASKS_CARD_SETTINGS } from "../packages/companion-core/src/drawer/drawer.mjs";
import {
  DRAWER_HOST_ID,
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
    this.listeners = new Map();
    this.hidden = false;
    this.textContent = "";
    this.innerHTML = "";
    this.className = "";
    this.id = "";
    this.computed = null;
    this.rect = null;
  }
  get firstElementChild() { return this.children[0] ?? null; }
  append(...nodes) {
    for (const node of nodes) {
      node.parentNode?.children.splice(node.parentNode.children.indexOf(node), 1);
      node.parentNode = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(handler);
  }
  removeEventListener(type, handler) { this.listeners.get(type)?.delete(handler); }
  dispatch(type, event = {}) {
    const payload = { type, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...event };
    for (const handler of [...(this.listeners.get(type) ?? [])]) handler(payload);
    return payload;
  }
  listenerCount() { return [...this.listeners.values()].reduce((sum, set) => sum + set.size, 0); }
  attachShadow() { this.shadowRoot = new FakeNode(this.ownerDocument, "#shadow"); return this.shadowRoot; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return this.rect ? this.rect() : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  contains(node) {
    for (let current = node; current; current = current.parentNode) if (current === this) return true;
    return false;
  }
}

function createEnv({ innerWidth = 1440, innerHeight = 900, roomWorks = true, prefersDark = true, background = "rgb(24, 27, 26)" } = {}) {
  const intervals = new Map();
  const frames = new Map();
  const observers = [];
  let sequence = 0;
  const win = new FakeNode(null, "#window");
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
    getComputedStyle: (node) => ({ backgroundColor: "rgba(0, 0, 0, 0)", zIndex: "auto", display: "block", visibility: "visible", ...(node.computed ?? {}) }),
    MutationObserver: class {
      constructor(callback) { this.callback = callback; this.active = false; observers.push(this); }
      observe(target) { this.active = true; this.target = target; }
      disconnect() { this.active = false; }
    }
  });
  const doc = new FakeNode(null, "#document");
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
  const flushFrames = () => { for (const [id, callback] of [...frames]) { frames.delete(id); callback(); } };
  return { win, doc, root, intervals, frames, observers, flushFrames };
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

function fakeCard(id, log, { media = false } = {}) {
  return {
    id,
    media,
    manifest: { id, title: id, state: { scope: "target", version: 1 }, layout: { collapsible: true } },
    mount(ctx) {
      const record = { id, ctx, disposed: false, visible: [] };
      log.mounts.push(record);
      return {
        visibilityChanged: ({ visible }) => record.visible.push(visible),
        dispose: () => { record.disposed = true; }
      };
    }
  };
}

function setup({ env: envOptions, storage = memoryStorage(), settings, withMedia = true } = {}) {
  const env = createEnv(envOptions);
  const log = { mounts: [], connects: [], releases: [], stops: [], focus: [], usage: [], tasksDisposed: 0, errors: [] };
  const handlers = new Map();
  const sources = {
    usage: async ({ force }) => { log.usage.push(force); return { ok: true }; },
    tasks: { rpc: async () => ({ tasks: [] }), threads: { trace: false }, dispose: () => { log.tasksDisposed += 1; } },
    focusAgent: (agentId) => log.focus.push(agentId),
    media: withMedia ? {
      connect(card, targetId, callbacks) {
        log.connects.push([card, targetId]);
        handlers.set(card, callbacks);
        return () => log.stops.push([card, targetId]);
      },
      call: async () => ({}),
      release: async (card, targetId) => { log.releases.push([card, targetId]); return { released: true }; }
    } : undefined
  };
  const drawer = createCompanionDrawer({
    document: env.doc,
    storage,
    locale: "zh-CN",
    settings,
    cards: [fakeCard("usage", log), fakeCard("tasks", log), fakeCard("hongguo", log, { media: true }), fakeCard("emby", log, { media: true })],
    createShell: fakeShell(log),
    createAttentionLayer: fakeLayer(log),
    createMediaRpc: ({ transport }) => (operation, params) => transport({ operation, params }),
    sources,
    openSettings: () => log.focus.push("settings"),
    onError: (error) => log.errors.push(error)
  });
  const shadow = env.doc.getElementById(DRAWER_HOST_ID).shadowRoot;
  const panel = shadow.children.find((node) => node.className === "panel");
  const edge = shadow.children.find((node) => node.className === "edge");
  const resize = panel.children.find((node) => node.className === "resize");
  return { env, log, drawer, handlers, storage, panel, edge, resize, sources };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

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
  const { env, drawer, panel } = setup();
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
  assert.equal(env.doc.getElementById(DRAWER_HOST_ID).style.cssText.includes("z-index:900"), true, "层级低于宿主弹层（1000 / 9999）");
  drawer.close();
  assert.equal(env.root.hasAttribute(ROOM_ATTR), false, "关闭即撤销让位");
});

test("probeRoom 失败（宿主样式不让收缩）：撤销属性，降级为浮层并记入诊断", () => {
  const { env, drawer, panel } = setup({ env: { roomWorks: false } });
  drawer.open();
  assert.equal(drawer.diagnostics().mode, "overlay");
  assert.equal(drawer.diagnostics().roomFallback, "probe-failed");
  assert.equal(env.root.hasAttribute(ROOM_ATTR), false);
  assert.equal(panel.dataset.mode, "overlay");
});

test("窄屏浮层：不让位；Esc 收起；宿主弹层开着、事件已被处理或让位模式下 Esc 不拦", () => {
  const { env, drawer } = setup({ env: { innerWidth: 820 } });
  drawer.open();
  assert.equal(drawer.diagnostics().mode, "overlay");
  assert.equal(drawer.diagnostics().roomFallback, "narrow");
  assert.equal(env.root.hasAttribute(ROOM_ATTR), false);

  // 宿主 Modal（body 下 z-index ≥ 1000 的可见层）：Esc 留给宿主。
  const modal = env.doc.createElement("div");
  modal.computed = { zIndex: "9999" };
  modal.rect = () => ({ left: 0, top: 0, right: 820, bottom: 900, width: 820, height: 900 });
  env.doc.body.append(modal);
  env.observers[0].callback([]);
  assert.equal(drawer.diagnostics().hostOverlay, true, "宿主弹层出现时让出指针");
  env.win.dispatch("keydown", { key: "Escape" });
  assert.equal(drawer.isOpen(), true);
  modal.remove();
  env.observers[0].callback([]);
  assert.equal(drawer.diagnostics().hostOverlay, false);

  env.win.dispatch("keydown", { key: "Escape", defaultPrevented: true });
  assert.equal(drawer.isOpen(), true, "宿主已经处理过的 Esc 不再收起");
  env.win.dispatch("keydown", { key: "Escape" });
  assert.equal(drawer.isOpen(), false);

  // 宽屏让位模式下 Esc 不收起（不是浮层，不挡任何东西）。
  env.win.innerWidth = 1440;
  drawer.open();
  assert.equal(drawer.diagnostics().mode, "inset");
  env.win.dispatch("keydown", { key: "Escape" });
  assert.equal(drawer.isOpen(), true);
});

test("窗口缩放：从宽到窄自动改为浮层并撤销让位，回到宽屏再让位", () => {
  const { env, drawer } = setup();
  drawer.open();
  assert.equal(drawer.diagnostics().mode, "inset");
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
  // 1000 宽：默认 380 让位后剩 620 ≥ 560，可以让位。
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

test("额度 / 任务：首次打开才挂载；任务卡片拿到关闭自身提醒的设置、Paseo threads 与 tasks 提醒入口；额度 status 走数据源", async () => {
  const { drawer, log } = setup();
  assert.equal(log.mounts.length, 0, "抽屉没打开过时不挂任何卡片");
  drawer.open();
  const usage = log.mounts.find((item) => item.id === "usage");
  const tasks = log.mounts.find((item) => item.id === "tasks");
  assert.ok(usage && tasks);
  assert.deepEqual(tasks.ctx.settings, TASKS_CARD_SETTINGS);
  assert.equal(tasks.ctx.settings.alertAttention, "off");
  assert.equal(tasks.ctx.settings.alertDone, "off");
  assert.equal(tasks.ctx.threads.trace, false);
  assert.equal(typeof tasks.ctx.attention.notify, "function");
  assert.equal(usage.ctx.attention, undefined, "额度卡片没有提醒能力");
  await usage.ctx.rpc("status", { force: true });
  assert.deepEqual(log.usage, [true]);
  await assert.rejects(usage.ctx.rpc("other"), (error) => error.code === "RPC_UNKNOWN_METHOD");

  // 关闭抽屉：额度 / 任务不卸载，只标为不可见；再打开不重挂。
  drawer.close();
  assert.equal(usage.disposed, false);
  assert.deepEqual(usage.visible, [false]);
  drawer.open();
  assert.equal(log.mounts.filter((item) => item.id === "usage").length, 1);
  // 设置里关掉：卸载并隐藏。
  drawer.setSettings({ usage: false });
  await tick();
  assert.equal(usage.disposed, true);
  assert.equal(log.shell.entries.get("usage").outer.hidden, true);
});

test("媒体会话：红果展开即连接，Emby 收起不连；同一 session 不重挂、新 session 重挂；折叠 / 关抽屉 / 关设置都立即 media.release", async () => {
  const { drawer, log, handlers } = setup();
  drawer.open();
  assert.deepEqual(log.connects.map(([card]) => card), ["hongguo"]);
  const [, firstTarget] = log.connects[0];
  assert.equal(log.mounts.some((item) => item.id === "hongguo"), false, "ready 之前只显示连接中");
  handlers.get("hongguo").ready("s1");
  assert.equal(log.mounts.filter((item) => item.id === "hongguo").length, 1);
  handlers.get("hongguo").ready("s1");
  assert.equal(log.mounts.filter((item) => item.id === "hongguo").length, 1, "宽限期内重连（同一 session）不重挂，播放不中断");
  handlers.get("hongguo").ready("s2");
  assert.equal(log.mounts.filter((item) => item.id === "hongguo").length, 2, "会话被回收重建（新 session）重挂卡片");
  assert.equal(log.mounts.filter((item) => item.id === "hongguo")[0].disposed, true);

  // 折叠红果：卸载播放器 → media.release → 结束订阅。
  log.shell.entries.get("hongguo").setCollapsed(true);
  await tick();
  assert.deepEqual(log.releases, [["hongguo", firstTarget]]);
  assert.deepEqual(log.stops, [["hongguo", firstTarget]]);
  assert.equal(log.mounts.filter((item) => item.id === "hongguo")[1].disposed, true);
  // 重新展开：新 targetId。
  log.shell.entries.get("hongguo").setCollapsed(false);
  const secondTarget = drawer.diagnostics().cards.hongguo.targetId;
  assert.ok(secondTarget && secondTarget !== firstTarget);

  // 展开 Emby、关抽屉：两个会话都释放。
  log.shell.entries.get("emby").setCollapsed(false);
  assert.deepEqual(log.connects.map(([card]) => card), ["hongguo", "hongguo", "emby"]);
  drawer.close();
  await tick();
  assert.deepEqual(log.releases.slice(1).map(([card]) => card).sort(), ["emby", "hongguo"]);
  assert.equal(drawer.diagnostics().cards.hongguo.targetId, null);

  // 设置里关掉正在播放的红果：立即释放。
  drawer.open();
  handlers.get("hongguo").ready("s3");
  const releasesBefore = log.releases.length;
  drawer.setSettings({ hongguo: false });
  await tick();
  assert.equal(log.releases.length, releasesBefore + 1);
  assert.equal(log.releases.at(-1)[0], "hongguo");
  assert.equal(log.shell.entries.get("hongguo").outer.hidden, true);
  assert.equal(log.connects.filter(([card]) => card === "hongguo").length, 3, "关闭后不再连接");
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

test("单一提醒来源：companion.attention 事件经提醒层显示；有 agentId 才带「去处理」，点了切到对应 Agent", () => {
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
  assert.deepEqual(log.focus, ["a1"]);
  drawer.notify({ id: "done:a2:1", kind: "done", agentId: "a2", title: "补单测", body: "完成" });
  assert.equal(log.layer.notices[1].tone, "done");
  assert.equal(log.layer.notices[1].sticky, false);
  drawer.notify({ id: "test:1", kind: "permission", title: "测试提醒", body: "" });
  assert.equal(log.layer.notices[2].action, null, "测试提醒（没有 agentId）不显示「去处理」");
  assert.equal(drawer.notify({ kind: "done" }), false, "没有 id 的事件忽略");
});

test("顶栏在场 / 主题：有顶栏按钮时用推送的主题、不显示呼出条；没有时显示右边缘呼出条并按页面背景采样亮暗", () => {
  const { env, drawer, edge } = setup({ env: { background: "rgb(255, 255, 255)" } });
  const host = env.doc.getElementById(DRAWER_HOST_ID);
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

  // 进入设置页（顶栏图标卸载）：推送的暗色与白底页面不一致 → 改用采样兜底。
  drawer.setHeaderPresent(false);
  assert.equal(host.style.getPropertyValue("color-scheme"), "light");
  assert.equal(edge.hidden, false);
  edge.dispatch("click");
  assert.equal(drawer.isOpen(), true);
  assert.equal(edge.hidden, true, "打开后呼出条隐藏");
});

test("卸载零残留：移除宿主节点、让位样式与 #root 属性、监听、定时器、观察器；释放全部媒体会话与任务订阅", async () => {
  const { env, drawer, log, handlers } = setup();
  drawer.open();
  handlers.get("hongguo").ready("s1");
  assert.ok(env.win.listenerCount() > 0);
  const done = drawer.dispose();
  // 同步部分：DOM、样式、属性、监听立即消失（热重载时新抽屉马上就能建）。
  assert.equal(env.doc.getElementById(DRAWER_HOST_ID), null);
  assert.equal(env.doc.getElementById(ROOM_STYLE_ID), null);
  assert.equal(env.root.hasAttribute(ROOM_ATTR), false);
  assert.equal(env.win.listenerCount(), 0);
  assert.equal(env.intervals.size, 0);
  assert.equal(env.frames.size, 0);
  assert.ok(env.observers.every((observer) => !observer.active));
  await done;
  assert.equal(log.releases.length, 1);
  assert.equal(log.stops.length, 1);
  assert.ok(log.mounts.every((item) => item.disposed));
  assert.equal(log.layer.disposed, true);
  assert.equal(log.shell.disposed, true);
  assert.equal(log.tasksDisposed, 1);
  // 卸载后的调用都是空操作。
  drawer.open();
  assert.equal(drawer.isOpen(), false);
  assert.equal(drawer.notify({ id: "x", kind: "done" }), false);
  await drawer.dispose();
});
