// client/web.ts 的全局抽屉接线：多 host 共用一个页面抽屉（每个 installation 各自登记，互不影响）、同 host 热重载替换、
// 上一版单例的清理、停止时零残留、原生端不执行、语言 / 任务数据源按需 / 订阅的对接。共享核心换成假的 createCompanionDrawer。
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

register("./helpers/tsx-hooks.mjs", import.meta.url);

const { DRAWER_SINGLETON_KEY, FOCUS_SIGNAL_DELAY_MS, drawerLocale, pageFocusSignals, startCompanionDrawer, unwrapReply } = await import("../client/web.ts");
const { DrawerBridge } = await import("../client/drawer-bridge.ts");

function fakeCore(log) {
  return {
    createCompanionDrawer(options) {
      let opened = false;
      const drawer = {
        options,
        sources: null,
        settings: [],
        notices: [],
        swaps: [],
        disposed: false,
        open: () => void (opened = true),
        close: () => void (opened = false),
        toggle: () => (opened = !opened),
        isOpen: () => opened,
        setTheme() {},
        setHeaderPresent() {},
        setWorkspace() {},
        setSettings: (values) => drawer.settings.push(values),
        setSources: async (sources, settings) => {
          drawer.sources = sources;
          drawer.swaps.push({ sources, settings });
        },
        notify: (event, focus) => (drawer.notices.push({ event, focus }), true),
        dispose: async () => {
          drawer.disposed = true;
        },
      };
      log.drawers.push(drawer);
      return drawer;
    },
  };
}

function fakeClient(log, name = "A") {
  const subscriptions = [];
  const client = {
    name,
    i18n: { locale: "en-US" },
    rpc: async (contract, input) => {
      log.rpc.push([name, contract.name, input]);
      if (contract.name === "companion.usage") return { fetchedAt: new Date().toISOString(), dataAt: null, providers: [], paseo: "empty", codex: "unavailable" };
      if (contract.name === "media.release") return { released: true };
      return { ok: true, result: { echoed: input.operation } };
    },
    subscribe: (contract, input, onEvent, options) => {
      const handle = { name: contract.name, input, onEvent, options, released: false, ready: Promise.resolve(), release: async () => (handle.released = true) };
      subscriptions.push(handle);
      return handle;
    },
    openSettings: (id) => log.settings.push([name, id]),
    composers: () => [],
    openScreen: () => {},
    paseo: {
      agents: {
        subscribe: () => () => log.agentStops.push(name),
        list: async () => {
          log.agentLists.push(name);
          return { entries: [], pageInfo: { nextCursor: null }, subscription: { release: () => undefined } };
        },
        ref: () => ({ setMetadata: async () => {} }),
      },
    },
  };
  return { client, subscriptions };
}

function env() {
  const log = { drawers: [], rpc: [], settings: [], agentStops: [], agentLists: [] };
  globalThis.__RN_OS__ = "web";
  globalThis.document = { body: {} };
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  delete globalThis[DRAWER_SINGLETON_KEY];
  return log;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const realDrawer = (log) => log.drawers[0];

test("R[01] 两个 host：A 播放时 B 加载不影响 A；从 A / B 的入口分别打开切到各自的数据源；卸载 B 后 A 照常可用；最后一个停止才销毁抽屉", async () => {
  const log = env();
  const bridgeA = new DrawerBridge();
  const a = fakeClient(log, "A");
  const stopA = startCompanionDrawer(a.client, { bridge: bridgeA, jumpScreenId: "jump", loadCore: () => fakeCore(log) });
  bridgeA.headerMounted("w1", { surface0: "#111" }, "host-a");
  assert.equal(bridgeA.toggle(), true, "A 打开抽屉");
  const drawer = realDrawer(log);
  const sourcesA = drawer.sources;
  assert.ok(sourcesA, "第一个 host 直接展示");

  // B 加载（A 正在播放）：页面上仍是同一个抽屉，A 的数据源、开关状态与桥都不变。
  const bridgeB = new DrawerBridge();
  const b = fakeClient(log, "B");
  const stopB = startCompanionDrawer(b.client, { bridge: bridgeB, jumpScreenId: "jump", loadCore: () => fakeCore(log) });
  bridgeB.headerMounted("w9", { surface0: "#111" }, "host-b");
  await tick();
  assert.equal(log.drawers.length, 1, "只有一个页面抽屉");
  assert.equal(drawer.disposed, false);
  assert.equal(drawer.sources, sourcesA, "B 加载不切走 A 的数据源（A 的播放不中断）");
  assert.equal(drawer.isOpen(), true);
  assert.equal(bridgeA.attached, true);
  assert.equal(bridgeA.isOpen(), true);
  assert.equal(bridgeB.isOpen(), false, "B 的入口看到的是「抽屉没在展示 B」");
  assert.ok(a.subscriptions.every((item) => !item.released), "A 的订阅都还在");

  // 从 B 的入口打开：切到 B 的数据源并保持打开；B 的设置推送此时生效。
  b.subscriptions.find((item) => item.name === "companion.settings").onEvent({ hongguo: false });
  assert.deepEqual(drawer.settings, [], "B 还没在展示时，它的设置不改抽屉");
  assert.equal(bridgeB.toggle(), true);
  assert.notEqual(drawer.sources, sourcesA);
  const sourcesB = drawer.sources;
  assert.deepEqual(drawer.swaps.at(-1).settings, { hongguo: false }, "切到 B 时带上 B 的设置");
  assert.equal(drawer.isOpen(), true);
  assert.equal(bridgeA.isOpen(), false);
  assert.equal(bridgeB.toggle(), false, "同一个 host 的入口再按一次是收起");
  assert.equal(bridgeA.toggle(), true, "A 的入口：切回 A 并打开");
  assert.equal(drawer.sources, sourcesA);

  // 额度 / 媒体调用发给当时展示的 host。
  await sourcesB.usage({ force: false });
  assert.equal(log.rpc.at(-1)[0], "B");
  await sourcesA.media.release("hongguo", "t1");
  assert.deepEqual(log.rpc.at(-1), ["A", "media.release", { card: "hongguo", targetId: "t1" }]);

  // A 的提醒在展示 B 时照常显示，「去处理」走 A。
  bridgeB.open();
  a.subscriptions.find((item) => item.name === "companion.attention").onEvent({ id: "perm:1", kind: "permission", agentId: "a1", title: "t", body: "" });
  assert.equal(drawer.notices.length, 1);
  assert.equal(typeof drawer.notices[0].focus, "function");

  // 卸载 B（正在展示 B）：切回 A，抽屉不销毁，A 的入口照常工作。
  await stopB();
  assert.equal(drawer.disposed, false);
  assert.equal(drawer.sources, sourcesA, "B 走了，抽屉回到 A");
  assert.ok(b.subscriptions.every((item) => item.released));
  assert.equal(bridgeB.attached, false);
  assert.equal(bridgeA.attached, true);
  assert.equal(bridgeA.isOpen(), true);
  assert.equal(bridgeA.toggle(), false);
  assert.equal(bridgeA.toggle(), true);
  assert.ok(globalThis[DRAWER_SINGLETON_KEY], "还有 host 在用时保留登记");

  await stopA();
  assert.equal(drawer.disposed, true, "最后一个 host 停止才销毁抽屉");
  assert.equal(globalThis[DRAWER_SINGLETON_KEY], undefined);
  assert.equal(bridgeA.attached, false);
  await stopA();
});

test("R[01] 同一个 host 热重载：新登记接手展示（抽屉不关），旧登记撤掉；之后旧停止函数不影响新登记", async () => {
  const log = env();
  const oldBridge = new DrawerBridge();
  const stopOld = startCompanionDrawer(fakeClient(log, "old").client, { bridge: oldBridge, jumpScreenId: "jump", loadCore: () => fakeCore(log) });
  oldBridge.headerMounted("w1", { surface0: "#111" }, "h1");
  oldBridge.open();
  const drawer = realDrawer(log);
  const oldSources = drawer.sources;

  const newBridge = new DrawerBridge();
  const stopNew = startCompanionDrawer(fakeClient(log, "new").client, { bridge: newBridge, jumpScreenId: "jump", loadCore: () => fakeCore(log) });
  assert.equal(drawer.sources, oldSources, "还不知道新登记是哪个 host 时不动");
  newBridge.headerMounted("w1", { surface0: "#111" }, "h1");
  await tick();
  assert.notEqual(drawer.sources, oldSources, "同 host 的新登记接手");
  assert.equal(drawer.isOpen(), true);
  assert.equal(oldBridge.isOpen(), false, "旧登记已撤，操作无效");
  assert.equal(oldBridge.toggle(), false);
  assert.equal(drawer.isOpen(), true);
  await stopOld();
  assert.equal(drawer.disposed, false);
  assert.equal(newBridge.isOpen(), true);
  await stopNew();
  assert.equal(drawer.disposed, true);
});

test("上一版插件留下的页面单例（只有 stop()）：先停掉它再建 hub，不出现两个抽屉", async () => {
  const log = env();
  let stopped = 0;
  globalThis[DRAWER_SINGLETON_KEY] = { stop: async () => void (stopped += 1) };
  const stop = startCompanionDrawer(fakeClient(log).client, { bridge: new DrawerBridge(), jumpScreenId: "jump", loadCore: () => fakeCore(log) });
  assert.equal(stopped, 1);
  assert.equal(globalThis[DRAWER_SINGLETON_KEY].protocol, 2);
  await stop();
});

test("原生端 / 没有 document：不加载共享核心、不建抽屉，返回 null", () => {
  const log = env();
  let loaded = 0;
  globalThis.__RN_OS__ = "ios";
  assert.equal(startCompanionDrawer(fakeClient(log).client, { bridge: new DrawerBridge(), jumpScreenId: "jump", loadCore: () => (loaded++, fakeCore(log)) }), null);
  globalThis.__RN_OS__ = "web";
  delete globalThis.document;
  assert.equal(startCompanionDrawer(fakeClient(log).client, { bridge: new DrawerBridge(), jumpScreenId: "jump", loadCore: () => (loaded++, fakeCore(log)) }), null);
  assert.equal(loaded, 0);
});

test("R[08] 语言：中文用中文，其余回退英文；抽屉每次挂载卡片时读当前语言", () => {
  assert.equal(drawerLocale("zh-CN"), "zh-CN");
  assert.equal(drawerLocale("zh-Hant-TW"), "zh-CN");
  assert.equal(drawerLocale("en-US"), "en");
  assert.equal(drawerLocale("ja"), "en");
  assert.equal(drawerLocale(undefined), "en");
  const log = env();
  const { client } = fakeClient(log);
  client.i18n = { locale: "zh-CN" };
  const stop = startCompanionDrawer(client, { bridge: new DrawerBridge(), jumpScreenId: "jump", loadCore: () => fakeCore(log) });
  const { locale } = realDrawer(log).options;
  assert.equal(typeof locale, "function", "不是启动时读一次的定值");
  assert.equal(locale(), "zh-CN");
  client.i18n = { locale: "fr" };
  assert.equal(locale(), "en", "切换界面语言后下次挂载即生效");
  void stop();
});

test("R[05] 任务数据源按需：没有卡片 acquire 时不读 Agent 列表；acquire 开始读取、全部 release 后结束订阅", async () => {
  const log = env();
  const { client } = fakeClient(log);
  const stop = startCompanionDrawer(client, { bridge: new DrawerBridge(), jumpScreenId: "jump", loadCore: () => fakeCore(log) });
  const { tasks } = realDrawer(log).sources;
  await tick();
  assert.deepEqual(log.agentLists, [], "注册时不读任务");
  const source = tasks.acquire();
  assert.equal(typeof source.rpc, "function");
  assert.equal(source.threads.pinnable, true);
  await tick();
  assert.deepEqual(log.agentLists, ["A"]);
  tasks.release();
  assert.ok(log.agentStops.length >= 1, "释放后结束订阅");
  await stop();
});

test("数据源接线：设置推送 → setSettings；companion.attention → notify；媒体会话只用 ready 的 session，提醒事件不走这一路；额度 / 媒体调用 / 释放走插件 RPC", async () => {
  const log = env();
  const { client, subscriptions } = fakeClient(log);
  const stop = startCompanionDrawer(client, { bridge: new DrawerBridge(), jumpScreenId: "jump", loadCore: () => fakeCore(log) });
  const drawer = realDrawer(log);
  drawer.options.openSettings();
  assert.deepEqual(log.settings, [["A", "companion"]]);

  subscriptions.find((item) => item.name === "companion.settings").onEvent({ hongguo: false });
  assert.deepEqual(drawer.settings, [{ hongguo: false }]);
  subscriptions.find((item) => item.name === "companion.attention").onEvent({ id: "perm:1", kind: "permission", agentId: "a1", title: "t", body: "b", pause: true });
  assert.equal(drawer.notices.length, 1);

  const usage = await drawer.sources.usage({ force: true });
  assert.deepEqual(log.rpc.at(-1), ["A", "companion.usage", { force: true }]);
  assert.equal(Array.isArray(usage.providers), true, "额度结果已转成原版卡片的数据形状");

  const ready = [];
  const errors = [];
  const stopMedia = drawer.sources.media.connect("hongguo", "t1", { ready: (session) => ready.push(session), error: (error) => errors.push(error) });
  const media = subscriptions.find((item) => item.name === "media.session");
  assert.deepEqual(media.input, { card: "hongguo", targetId: "t1" });
  media.onEvent({ type: "attention", event: { id: "x" } });
  media.onEvent({ type: "ready", session: "s1" });
  assert.deepEqual(ready, ["s1"]);
  assert.equal(drawer.notices.length, 1, "媒体会话上的提醒不重复显示（单一提醒来源）");
  media.options.onClosed({ error: new Error("断开") });
  assert.equal(errors.length, 1);
  stopMedia();
  assert.equal(media.released, true);
  media.onEvent({ type: "ready", session: "s2" });
  assert.deepEqual(ready, ["s1"], "结束订阅后不再回调");

  const reply = await drawer.sources.media.call({ card: "hongguo", targetId: "t1", operation: "feed.list", params: { page: 1 }, binary: false });
  assert.deepEqual(reply, { echoed: "feed.list" });
  const call = log.rpc.find(([, name]) => name === "media.call");
  assert.equal(call[2].card, "hongguo");
  assert.equal(call[2].targetId, "t1");
  assert.equal(typeof call[2].requestId, "string", "媒体请求带 requestId，可以续取");
  await drawer.sources.media.release("hongguo", "t1");
  assert.deepEqual(log.rpc.at(-1), ["A", "media.release", { card: "hongguo", targetId: "t1" }]);
  await stop();
  assert.ok(subscriptions.filter((item) => item.name !== "media.session").every((item) => item.released));
});

test("unwrapReply：成功取结果；失败抛带 code / retryable 的 Error；pending 抛可重试错误", () => {
  assert.deepEqual(unwrapReply({ ok: true, result: { a: 1 } }), { a: 1 });
  assert.throws(() => unwrapReply({ ok: false, error: { code: "X", message: "坏了", retryable: false } }), (error) => error.code === "X" && error.retryable === false);
  assert.throws(() => unwrapReply({ pending: true }), (error) => error.code === "RPC_PENDING" && error.retryable === true);
});

// ── 实机问题回归 ──────────────────────────────────────────────────────────

function fakeTarget() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener: (type, listener, options) => listeners.set(type, { listener, options }),
    removeEventListener: (type, listener) => {
      if (listeners.get(type)?.listener === listener) listeners.delete(type);
    },
    fire: (type) => listeners.get(type)?.listener(),
  };
}

test("实机回归 #2：当前会话的页面信号——路由变化、点击、按键、窗口焦点都推迟一拍合并成一次通知；取消后全部解绑", async () => {
  const win = fakeTarget();
  const doc = fakeTarget();
  let calls = 0;
  const stop = pageFocusSignals(win, doc, () => (calls += 1));
  assert.deepEqual([...win.listeners.keys()].sort(), ["focus", "hashchange", "popstate"]);
  assert.deepEqual([...doc.listeners.keys()].sort(), ["keyup", "pointerup", "visibilitychange"]);
  assert.equal(doc.listeners.get("pointerup").options.capture, true, "捕获阶段：Paseo 自己阻止冒泡也收得到");
  win.fire("popstate");
  doc.fire("pointerup");
  doc.fire("keyup");
  assert.equal(calls, 0, "推迟一拍，等 Paseo 切完标签");
  await new Promise((resolve) => setTimeout(resolve, FOCUS_SIGNAL_DELAY_MS + 30));
  assert.equal(calls, 1, "合并成一次");
  doc.fire("pointerup");
  stop();
  await new Promise((resolve) => setTimeout(resolve, FOCUS_SIGNAL_DELAY_MS + 30));
  assert.equal(calls, 1, "取消后排队中的通知也不再触发");
  assert.equal(win.listeners.size + doc.listeners.size, 0);
  assert.doesNotThrow(() => pageFocusSignals(null, {}, () => {})(), "没有事件目标时是空操作");
});

test("实机回归 #2：插件设置 tasksAutoAdd 推给任务数据源——关掉后只列手动加入的，打开后恢复自动显示", async () => {
  const log = env();
  const { client, subscriptions } = fakeClient(log);
  client.paseo.agents.list = async () => ({
    entries: [{ agent: { id: "a1", title: "t", status: "running", createdAt: new Date().toISOString(), metadata: {} }, project: {} }],
    pageInfo: { nextCursor: null },
    subscription: { release: () => undefined },
  });
  const stop = startCompanionDrawer(client, { bridge: new DrawerBridge(), jumpScreenId: "jump", loadCore: () => fakeCore(log) });
  const drawer = realDrawer(log);
  const settings = subscriptions.find((item) => item.name === "companion.settings");
  settings.onEvent({ tasksAutoAdd: false });
  const source = drawer.sources.tasks.acquire();
  assert.deepEqual((await source.rpc("list")).tasks, [], "数据源创建时就按当前设置（手动精选）");
  settings.onEvent({ tasksAutoAdd: true });
  assert.deepEqual(source.board().tasks.map((task) => task.threadId), ["a1"]);
  settings.onEvent({ tasks: true });
  assert.deepEqual(source.board().tasks.map((task) => task.threadId), ["a1"], "缺省即自动显示");
  assert.deepEqual(drawer.settings.at(-1), { tasks: true }, "设置照常交给抽屉");
  drawer.sources.tasks.release();
  await stop();
});

test("实机回归 #3：额度 RPC 回 refresh: pending 时接着续查同一次刷新（最多两轮），卡片拿到完整的 Antigravity + Codex", async () => {
  const log = env();
  const { client } = fakeClient(log);
  const replies = [
    { fetchedAt: new Date().toISOString(), dataAt: null, providers: [], paseo: "empty", codex: "skipped", refresh: "pending" },
    { fetchedAt: new Date().toISOString(), dataAt: null, providers: [], paseo: "empty", codex: "skipped", refresh: "pending" },
    {
      fetchedAt: new Date().toISOString(), dataAt: null, paseo: "ok", codex: "skipped", refresh: "done",
      providers: [{ key: "paseo:antigravity:0", id: "antigravity", name: "Antigravity", plan: null, source: "paseo", status: "available", error: null, stale: false, limitReached: false, fetchedAt: null,
        windows: [{ id: "w", label: "Gemini · 5h", usedPct: 1, resetsAt: null, tone: null }], balances: [] }],
    },
  ];
  client.rpc = async (contract, input) => {
    log.rpc.push(["A", contract.name, input]);
    return replies.shift();
  };
  const stop = startCompanionDrawer(client, { bridge: new DrawerBridge(), jumpScreenId: "jump", loadCore: () => fakeCore(log) });
  const usage = await realDrawer(log).sources.usage({ force: true });
  assert.deepEqual(log.rpc.map(([, , input]) => input), [{ force: true }, {}, {}], "第一次带 force，续查不再 force");
  assert.deepEqual(usage.providers.map((provider) => provider.title), ["Antigravity"]);
  // 一直 pending 时最多续查两轮就交给卡片（卡片显示「正在刷新额度…」，下一次轮询再取）。
  const pending = { fetchedAt: new Date().toISOString(), dataAt: null, providers: [], paseo: "empty", codex: "skipped", refresh: "pending" };
  replies.push(pending, pending, pending, pending);
  const still = await realDrawer(log).sources.usage({});
  assert.equal(log.rpc.length, 6);
  assert.equal(replies.length, 1);
  assert.ok(still.notes.some((note) => note.text.startsWith("Refreshing usage")));
  await stop();
});
