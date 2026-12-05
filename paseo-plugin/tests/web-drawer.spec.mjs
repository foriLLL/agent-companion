// client/web.ts 的全局抽屉接线：页面级单例（热重载 / 重复 contribute 先销毁旧抽屉）、停止时零残留、
// 原生端不执行、数据源与订阅的对接。共享核心换成假的 createCompanionDrawer。
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

register("./helpers/tsx-hooks.mjs", import.meta.url);

const { DRAWER_SINGLETON_KEY, startCompanionDrawer, unwrapReply } = await import("../client/web.ts");
const { DrawerBridge } = await import("../client/drawer-bridge.ts");

function fakeCore(log) {
  return {
    createCompanionDrawer(options) {
      const drawer = {
        options,
        settings: [],
        notices: [],
        disposed: false,
        open: false,
        open_() {},
        close() {},
        toggle() {
          drawer.open = !drawer.open;
          return drawer.open;
        },
        isOpen: () => drawer.open,
        setTheme() {},
        setHeaderPresent() {},
        setWorkspace() {},
        setSettings: (values) => drawer.settings.push(values),
        notify: (event) => (drawer.notices.push(event), true),
        dispose: async () => {
          drawer.disposed = true;
        },
      };
      drawer.open = false;
      log.drawers.push(drawer);
      return drawer;
    },
  };
}

function fakeClient(log) {
  const subscriptions = [];
  const client = {
    i18n: { locale: "en-US" },
    rpc: async (contract, input) => {
      log.rpc.push([contract.name, input]);
      if (contract.name === "companion.usage") return { fetchedAt: new Date().toISOString(), dataAt: null, providers: [], paseo: "empty", codex: "unavailable" };
      if (contract.name === "media.release") return { released: true };
      return { ok: true, result: { echoed: input.operation } };
    },
    subscribe: (contract, input, onEvent, options) => {
      const handle = { name: contract.name, input, onEvent, options, released: false, ready: Promise.resolve(), release: async () => (handle.released = true) };
      subscriptions.push(handle);
      return handle;
    },
    openSettings: (id) => log.settings.push(id),
    composers: () => [],
    openScreen: () => {},
    paseo: {
      agents: {
        subscribe: () => () => log.agentStops.push(1),
        list: async () => ({ entries: [], pageInfo: { nextCursor: null }, subscription: { release: () => undefined } }),
        ref: () => ({ setMetadata: async () => {} }),
      },
    },
  };
  return { client, subscriptions };
}

function env() {
  const log = { drawers: [], rpc: [], settings: [], agentStops: [] };
  globalThis.__RN_OS__ = "web";
  globalThis.document = { body: {} };
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  delete globalThis[DRAWER_SINGLETON_KEY];
  return log;
}

test("页面级单例：重复 contribute / 热重载先销毁旧抽屉（释放订阅、撤下桥）再建新的；停止后清掉全局登记", async () => {
  const log = env();
  const bridge = new DrawerBridge();
  const first = fakeClient(log);
  const stopFirst = startCompanionDrawer(first.client, { bridge, jumpScreenId: "jump", loadCore: () => fakeCore(log) });
  assert.equal(typeof stopFirst, "function");
  assert.ok(globalThis[DRAWER_SINGLETON_KEY]);
  assert.equal(bridge.attached, true);
  assert.deepEqual(first.subscriptions.map((item) => item.name), ["companion.settings", "companion.attention"]);

  const second = fakeClient(log);
  const stopSecond = startCompanionDrawer(second.client, { bridge, jumpScreenId: "jump", loadCore: () => fakeCore(log) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(log.drawers.length, 2);
  assert.equal(log.drawers[0].disposed, true, "旧抽屉被销毁");
  assert.equal(log.drawers[1].disposed, false);
  assert.ok(first.subscriptions.every((item) => item.released), "旧抽屉的订阅全部释放");
  assert.equal(bridge.attached, true, "旧实例的 detach 不会撤掉新控制器");
  assert.equal(bridge.toggle(), true);
  assert.equal(log.drawers[1].open, true, "桥指向新抽屉");

  await stopFirst();
  assert.equal(log.drawers[1].disposed, false, "旧停止函数重复调用不影响新抽屉");
  await stopSecond();
  assert.equal(log.drawers[1].disposed, true);
  assert.equal(globalThis[DRAWER_SINGLETON_KEY], undefined, "停止后清掉全局登记");
  assert.equal(bridge.attached, false);
  assert.ok(second.subscriptions.every((item) => item.released));
  await stopSecond();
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

test("数据源接线：设置推送 → setSettings；companion.attention → notify；媒体会话只用 ready 的 session，提醒事件不走这一路；额度 / 媒体调用 / 释放走插件 RPC", async () => {
  const log = env();
  const { client, subscriptions } = fakeClient(log);
  const stop = startCompanionDrawer(client, { bridge: new DrawerBridge(), jumpScreenId: "jump", loadCore: () => fakeCore(log) });
  const drawer = log.drawers[0];
  assert.equal(drawer.options.locale, "en", "跟随 Paseo 界面语言");
  drawer.options.openSettings();
  assert.deepEqual(log.settings, ["companion"]);

  subscriptions.find((item) => item.name === "companion.settings").onEvent({ hongguo: false });
  assert.deepEqual(drawer.settings, [{ hongguo: false }]);
  subscriptions.find((item) => item.name === "companion.attention").onEvent({ id: "perm:1", kind: "permission", agentId: "a1", title: "t", body: "b", pause: true });
  assert.equal(drawer.notices.length, 1);

  const usage = await drawer.options.sources.usage({ force: true });
  assert.deepEqual(log.rpc.at(-1), ["companion.usage", { force: true }]);
  assert.equal(Array.isArray(usage.providers), true, "额度结果已转成原版卡片的数据形状");

  const ready = [];
  const errors = [];
  const stopMedia = drawer.options.sources.media.connect("hongguo", "t1", { ready: (session) => ready.push(session), error: (error) => errors.push(error) });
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

  const reply = await drawer.options.sources.media.call({ card: "hongguo", targetId: "t1", operation: "feed.list", params: { page: 1 }, binary: false });
  assert.deepEqual(reply, { echoed: "feed.list" });
  const call = log.rpc.find(([name]) => name === "media.call");
  assert.equal(call[1].card, "hongguo");
  assert.equal(call[1].targetId, "t1");
  assert.equal(typeof call[1].requestId, "string", "媒体请求带 requestId，可以续取");
  await drawer.options.sources.media.release("hongguo", "t1");
  assert.deepEqual(log.rpc.at(-1), ["media.release", { card: "hongguo", targetId: "t1" }]);
  await stop();
});

test("unwrapReply：成功取结果；失败抛带 code / retryable 的 Error；pending 抛可重试错误", () => {
  assert.deepEqual(unwrapReply({ ok: true, result: { a: 1 } }), { a: 1 });
  assert.throws(() => unwrapReply({ ok: false, error: { code: "X", message: "坏了", retryable: false } }), (error) => error.code === "X" && error.retryable === false);
  assert.throws(() => unwrapReply({ pending: true }), (error) => error.code === "RPC_PENDING" && error.retryable === true);
});
