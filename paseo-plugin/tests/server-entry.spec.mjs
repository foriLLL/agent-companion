// 插件后台入口（index.server.ts）与设置缓存的集成：用假的 PluginServerContext，不加载共享核心。
import assert from "node:assert/strict";
import { test } from "node:test";
import contribute from "../index.server.ts";
import { AttentionHub } from "../server/attention.ts";
import { SettingsCache } from "../server/settings-cache.ts";
import { DEFAULT_SETTINGS } from "../shared/contracts.ts";

function deferred() {
  let resolve;
  const promise = new Promise((ok) => {
    resolve = ok;
  });
  return { promise, resolve };
}

function settingsSource(initial) {
  const read = deferred();
  let listener = null;
  return {
    read,
    push: (values) => listener?.({ status: "ready", revision: String(Date.now()), values }),
    source: {
      read: () => read.promise,
      subscribe: (next) => {
        listener = next;
        return () => {
          listener = null;
        };
      },
    },
    initial,
  };
}

function fakeServer(settings) {
  const hooks = [];
  const handlers = new Map();
  const notifications = [];
  return {
    hooks,
    handlers,
    notifications,
    context: {
      registerSettings: () => settings.source,
      addHook(name, handler) {
        const entry = { name, handler, removed: false };
        hooks.push(entry);
        return () => {
          entry.removed = true;
        };
      },
      handle(contract, handler) {
        handlers.set(contract.name, handler);
      },
      notifications: {
        send: async (input) => {
          notifications.push(input);
          return { status: "sent", notificationId: "n1" };
        },
      },
    },
  };
}

const live = (hooks, name) => hooks.filter((hook) => hook.name === name && !hook.removed);

test("P1-01 回归：同一个 AttentionHub 在设置关闭提醒后不再通知、不再广播", async () => {
  const settings = settingsSource();
  const cache = new SettingsCache(settings.source);
  cache.start();
  settings.read.resolve({ status: "ready", revision: "1", values: { ...DEFAULT_SETTINGS } });
  const notifications = [];
  const broadcasts = [];
  const hub = new AttentionHub({
    getSettings: () => cache.load(),
    notify: async (input) => {
      notifications.push(input);
      return { status: "sent", notificationId: "n" };
    },
    broadcast: (event) => {
      broadcasts.push(event);
      return 1;
    },
    log: () => {},
  });
  const agent = { id: "agent-1", workspaceId: "w1", title: "A", background: false };
  await hub.onPermission(agent, { id: "r1", kind: "tool", name: "Bash" });
  assert.equal(notifications.length, 1);
  assert.equal(broadcasts.length, 1);

  settings.push({ ...DEFAULT_SETTINGS, tasks: false });
  assert.equal(cache.current.tasks, false);
  assert.equal((await cache.load()).tasks, false, "load() 返回当前值，而不是首次读到的值");
  await hub.onPermission(agent, { id: "r2", kind: "tool", name: "Bash" });
  await hub.onTurnAfter(agent, "t1", { kind: "completed" });
  assert.equal(notifications.length, 1, "关掉后不再通知");
  assert.equal(broadcasts.length, 1, "关掉后不再暂停播放");

  settings.push({ ...DEFAULT_SETTINGS, alertAttention: "off" });
  await hub.onPermission(agent, { id: "r3", kind: "tool", name: "Bash" });
  assert.equal(notifications.length, 1, "提醒级别改成不提醒也立即生效");
  await cache.dispose();
});

test("设置缓存：首次读取晚于订阅推送时，不用旧的读取结果覆盖新值", async () => {
  const settings = settingsSource();
  const cache = new SettingsCache(settings.source);
  cache.start();
  settings.push({ ...DEFAULT_SETTINGS, emby: false });
  settings.read.resolve({ status: "ready", revision: "0", values: { ...DEFAULT_SETTINGS } });
  assert.equal((await cache.load()).emby, false);
  await cache.dispose();
});

test("P2-04 回归：插件先停止、设置后读完时不再注册计划 hook", async () => {
  const settings = settingsSource();
  const server = fakeServer(settings);
  const stop = contribute(server.context);
  assert.equal(live(server.hooks, "agent.open.before").length, 0);
  await stop();
  settings.read.resolve({ status: "ready", revision: "1", values: { ...DEFAULT_SETTINGS, planHint: true } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(server.hooks.filter((hook) => hook.name === "agent.open.before").length, 0, "迟到的读取不会注册 hook");
  assert.equal(live(server.hooks, "agent.permission.before").length, 0);
});

test("计划 hook 随设置开关注册与移除", async () => {
  const settings = settingsSource();
  const server = fakeServer(settings);
  const stop = contribute(server.context);
  settings.read.resolve({ status: "ready", revision: "1", values: { ...DEFAULT_SETTINGS, planHint: true } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(live(server.hooks, "agent.open.before").length, 1);
  settings.push({ ...DEFAULT_SETTINGS, planHint: false });
  assert.equal(live(server.hooks, "agent.open.before").length, 0);
  await stop();
});

test("P2-05 回归：测试提醒不带 Agent 时不提供「去处理」，传入真实 Agent 时才可跳转", async () => {
  const settings = settingsSource();
  const server = fakeServer(settings);
  const stop = contribute(server.context);
  settings.read.resolve({ status: "ready", revision: "1", values: { ...DEFAULT_SETTINGS } });
  const sendTest = server.handlers.get("attention.test");
  await sendTest({});
  assert.equal(server.notifications.length, 1);
  assert.equal("open" in server.notifications[0], false, "没有指向虚构 Agent 的跳转");
  assert.equal(JSON.stringify(server.notifications[0]).includes("agent-companion-test"), false);
  await sendTest({ agentId: "agent-real" });
  assert.deepEqual(server.notifications[1].open, { type: "agent", agentId: "agent-real" });
  await stop();
});

test("设置推送订阅：先推当前值，之后随修改推送，中止后不再推", async () => {
  const settings = settingsSource();
  const server = fakeServer(settings);
  const stop = contribute(server.context);
  settings.read.resolve({ status: "ready", revision: "1", values: { ...DEFAULT_SETTINGS } });
  const pushed = [];
  const controller = new AbortController();
  const done = server.handlers.get("companion.settings")({}, { push: (values) => pushed.push(values), signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  settings.push({ ...DEFAULT_SETTINGS, emby: false });
  controller.abort();
  await done;
  settings.push({ ...DEFAULT_SETTINGS, hongguo: false });
  assert.deepEqual(pushed.map((values) => [values.hongguo, values.emby]), [[true, true], [true, false]]);
  await stop();
});

test("R[09] 测试提醒只按 companion.attention 计数：一个抽屉客户端算一次，不把它的播放会话订阅重复算进去", async () => {
  const settings = settingsSource();
  const server = fakeServer(settings);
  const stop = contribute(server.context);
  settings.read.resolve({ status: "ready", revision: "1", values: { ...DEFAULT_SETTINGS } });
  const sendTest = server.handlers.get("attention.test");
  assert.equal((await sendTest({})).delivered, 0, "没有抽屉客户端时没有送达");

  const received = [];
  const controller = new AbortController();
  const done = server.handlers.get("companion.attention")({}, { push: (event) => received.push(event), signal: controller.signal });
  const result = await sendTest({});
  assert.equal(result.delivered, 1, "一个客户端只算一次");
  assert.equal(received.length, 1);
  controller.abort();
  await done;
  assert.equal((await sendTest({})).delivered, 0, "退订后不再计数");

  // 接线本身：后台的提醒广播只走 AttentionFeed，不再加上 MediaHost 的播放会话数（客户端忽略那一路上的提醒）。
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../index.server.ts", import.meta.url), "utf8");
  const wiring = /broadcast:\s*\(event\)\s*=>\s*([^,\n]+)/.exec(source)?.[1] ?? "";
  assert.match(wiring, /attentionFeed\.broadcast\(event\)/);
  assert.doesNotMatch(wiring, /media\.broadcast/);
  await stop();
});
