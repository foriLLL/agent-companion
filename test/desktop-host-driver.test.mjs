import test from "node:test";
import assert from "node:assert/strict";
import { CODEX_NOTIFICATIONS } from "../src/adapters/codex/descriptor.mjs";
import { codexHostAdapter } from "../src/adapters/codex/index.mjs";
import { createDesktopHostDriver } from "../src/adapters/shared/desktop/host-driver.mjs";
import { createHostConnector, createHostNotifier, launchDesktopHost } from "../src/adapters/shared/desktop/host-supervisor.mjs";
import { createRuntimeStateWriter } from "../src/core/runtime-state.mjs";
import { normalizeCompanionConfigV2 } from "../src/companion-config.mjs";
import { legacyRuntimeStateCodec } from "../src/platform/legacy-runtime-state.mjs";
import { clock, deferred, flush, logger, nativeBridge, stateStore } from "./helpers/agent.mjs";

function connector(options = {}) {
  return createHostConnector({ hostId: "codex", displayName: "Codex", logger, retryMs: 300, maxRetryMs: 5000, ...options });
}

test("launch 使用随机 loopback 端口，正确覆盖/删除全部代理环境键，显式 proxyPort 优先于配置", async () => {
  const bridge = nativeBridge();
  let port = 51230;
  const launch = (config, options) => launchDesktopHost({ hostAdapter: codexHostAdapter, nativeBridge: bridge, config,
    reservePort: async () => ++port, ...options });
  const result = await launch(normalizeCompanionConfigV2({ launch: { proxy: { enabled: true, port: 7891 } } }), { hidden: true });
  assert.equal(result.finishedLaunching, false);
  const first = bridge.calls.at(-1)[1];
  assert.deepEqual(first.env, { HTTP_PROXY: "http://127.0.0.1:7891", HTTPS_PROXY: "http://127.0.0.1:7891", http_proxy: "http://127.0.0.1:7891", https_proxy: "http://127.0.0.1:7891" });
  assert.deepEqual(first.unsetEnv, ["ALL_PROXY", "all_proxy"]);
  assert.deepEqual(first.args.slice(0, 3), ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=51231", "--proxy-server=http://127.0.0.1:7891"]);
  assert.equal(first.hidden, true);
  await launch(normalizeCompanionConfigV2({}), { hidden: false });
  assert.deepEqual(bridge.calls.at(-1)[1], { hidden: false,
    args: ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=51232"], env: {},
    unsetEnv: ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"] });
  // 显式 proxyPort 优先于配置里的禁用或旧端口（消除以代理重启时 watcher 尚未送达的竞态）。
  await launch(normalizeCompanionConfigV2({}), { hidden: false, proxyPort: 7892 });
  assert.ok(bridge.calls.at(-1)[1].args.includes("--proxy-server=http://127.0.0.1:7892"));
  assert.equal(bridge.calls.at(-1)[1].env.HTTPS_PROXY, "http://127.0.0.1:7892");
  assert.deepEqual(await launchDesktopHost({ hostAdapter: codexHostAdapter, nativeBridge: null }), { launched: false, reason: "native-helper-missing" });
});

test("attach 立即返回，后台按退避重试，配置变化传入 session，detach 停止并清掉连接状态", async () => {
  const timer = clock();
  const store = stateStore();
  const writer = createRuntimeStateWriter({ store, codec: legacyRuntimeStateCodec });
  await writer.update({ agentPid: 7 });
  const calls = [];
  let attempts = 0;
  const instance = connector({ sleepImpl: timer.sleepImpl,
    waitForTargets: async () => { attempts += 1; if (attempts < 3) throw new Error("CDP not ready"); },
    sessionFactory: options => { calls.push(["create", options]); return {
      start: async () => calls.push("start"), stop: async () => calls.push("stop"), applyConfig: async next => calls.push(["config", next])
    }; },
    onAttached: entry => writer.updateHost("codex", { port: entry.port, pid: entry.pid, key: entry.key }),
    onDetached: () => writer.updateHost("codex", { port: null, pid: null, key: null })
  });
  await instance.attach({ pid: 42, key: "42:1", port: 51234 });
  assert.equal(instance.attachment, null);
  await flush();
  assert.equal(attempts, 1);
  const next = normalizeCompanionConfigV2({ agent: { autoRelaunch: false } });
  await instance.applyConfig(next);
  await timer.advance(300);
  assert.equal(attempts, 2);
  await timer.advance(600);
  assert.equal(attempts, 3);
  assert.deepEqual(instance.attachment, { pid: 42, key: "42:1", port: 51234, proxyPort: null });
  assert.equal(calls[0][1].initialConfig, next);
  assert.equal(store.value.port, 51234, "旧顶层镜像与 hosts.codex 同步");
  await instance.applyConfig({ ...next, revision: 1 });
  assert.equal(calls.at(-1)[0], "config");
  await instance.detach({ key: "42:1", reason: "exited" });
  assert.equal(calls.at(-1), "stop");
  assert.equal(store.value.port, null);
  assert.equal(store.value.hosts.codex.port, null);
  assert.equal(store.value.agentPid, 7);
  await instance.close();
});

test("detach 取消尚未完成的 CDP 查询；过期结果不能创建会话", async () => {
  const pending = deferred();
  let signal, creates = 0;
  const instance = connector({ waitForTargets: (_port, options) => { signal = options.signal; return pending.promise; },
    sessionFactory: () => { creates += 1; throw new Error("must not create"); } });
  await instance.attach({ pid: 42, key: "42:1", port: 51234 });
  await flush();
  await instance.detach({ key: "42:1" });
  assert.equal(signal.aborted, true);
  pending.resolve([]);
  await flush();
  assert.equal(creates, 0);
  await instance.close();
});

test("detach 取消退避等待，替换实例时旧 session 先停止，同一时刻至多一个", async () => {
  const timer = clock();
  let fail = true, live = 0, peak = 0, attempts = 0;
  const events = [];
  const instance = connector({ sleepImpl: timer.sleepImpl, waitForTargets: async () => { attempts += 1; if (fail) throw new Error("not ready"); },
    sessionFactory: ({ port }) => { live += 1; peak = Math.max(peak, live); let stopped = false;
      events.push(["create", port]); return { start: async () => {}, applyConfig: async () => {}, stop: async () => {
        if (!stopped) { stopped = true; live -= 1; events.push(["stop", port]); }
      } };
    }
  });
  await instance.attach({ pid: 41, key: "41:1", port: 51231 });
  await flush();
  await instance.detach({ key: "41:1" });
  await timer.advance(10_000);
  assert.equal(attempts, 1);
  fail = false;
  await instance.attach({ pid: 42, key: "42:1", port: 51232 });
  await flush();
  await instance.attach({ pid: 43, key: "43:1", port: 51233 });
  await flush();
  assert.equal(peak, 1);
  assert.deepEqual(events, [["create", 51232], ["stop", 51232], ["create", 51233]]);
  await instance.close();
  assert.equal(live, 0);
});

test("运行时状态写入失败向调用方传播，内存状态保持上一次成功写入的值", async () => {
  const store = stateStore();
  const writer = createRuntimeStateWriter({ store, codec: legacyRuntimeStateCodec });
  await writer.updateHost("codex", { lastEvent: { event: "attempt", at: 1234 }, lastAttemptAt: 1234 });
  assert.deepEqual(store.value.lastEvent, { event: "attempt", at: 1234 });
  assert.equal(store.value.lastAttemptAt, 1234);
  store.save = async () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); };
  await assert.rejects(writer.updateHost("codex", { lastAttemptAt: 2345 }), { code: "ENOSPC" });
  assert.equal(writer.host("codex").lastAttemptAt, 1234);
  // 失败不阻塞之后的写入队列。
  store.save = async (next) => { store.value = structuredClone(next); };
  await writer.rememberHostKeys("antigravity", ["10:100"]);
  assert.deepEqual(store.value.antigravityHandledKeys, ["10:100"]);
  assert.deepEqual(store.value.hosts.antigravity.handledKeys, ["10:100"]);
});

test("中文通知各自限频十分钟，失败也限频，重开提醒 15 秒短窗口", async () => {
  let now = 0;
  const calls = [];
  const notify = createHostNotifier({ notifications: CODEX_NOTIFICATIONS, hostPlatform: "darwin", now: () => now, logger,
    notifyImpl: async (...args) => { calls.push(args); throw new Error("fake failure"); } });
  const kinds = Object.keys(CODEX_NOTIFICATIONS);
  for (const kind of kinds) await Promise.all([notify(kind), notify(kind)]);
  assert.equal(calls.length, kinds.length);
  assert.deepEqual(calls.map(call => call[1]), Object.values(CODEX_NOTIFICATIONS));
  now = 599_999;
  await notify("needs-restart");
  assert.equal(calls.length, kinds.length);
  now = 600_000;
  await notify("needs-restart");
  assert.equal(calls.length, kinds.length + 1);
  now = 14_999;
  await notify("reopening");
  assert.equal(calls.length, kinds.length + 1);
  now = 615_000;
  await notify("reopening");
  assert.equal(calls.length, kinds.length + 2);
  await notify("needs-restart", { closed: true });
  assert.equal(calls.length, kinds.length + 2, "已停止的宿主不再提醒");
});

test("默认通知器透传假 execFile，osascript 无独立真实调用", async () => {
  const calls = [];
  const notify = createHostNotifier({ notifications: CODEX_NOTIFICATIONS, hostPlatform: "darwin", logger,
    execFileImpl: async (...args) => { calls.push(args); } });
  await notify("needs-restart");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "/usr/bin/osascript");
  assert.equal(calls[0][1][2], CODEX_NOTIFICATIONS["needs-restart"]);
});

test("驱动把会话自愈事件经状态机记录链路记为最近事件；没有 sessionFactory 时拒绝创建", async () => {
  const store = stateStore();
  const writer = createRuntimeStateWriter({ store, codec: legacyRuntimeStateCodec });
  let options;
  const driver = createDesktopHostDriver({
    hostAdapter: codexHostAdapter, hostPlatform: "darwin", nativeBridge: null, logger, now: () => 4321,
    snapshot: async () => ({ instances: [{ pid: 42, key: "42:1", launchedAt: 1, arguments: ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=51234"] }], observedAt: 4321 }),
    waitForTargets: async () => {}, setTimer: () => 0, clearTimer() {},
    sessionFactory: received => { options = received; return { start: async () => {}, stop: async () => {}, applyConfig: async () => {} }; },
    onRecord: (event, _details, lastEvent) => writer.updateHost("codex", { lastEvent })
  });
  await driver.start();
  await flush();
  assert.equal(options.host, "codex");
  assert.equal(typeof options.onEvent, "function");
  await options.onEvent("session-reset", { targetId: "main", attempts: 1, reason: "RPC 自检失败：RPC_TIMEOUT" });
  assert.deepEqual(store.value.lastEvent, { event: "session-reset", at: 4321 });
  await driver.stop();
  assert.throws(() => createDesktopHostDriver({ hostAdapter: codexHostAdapter }), /sessionFactory/);
});

test("实例身份：可安全连接与可自动重开分开表达；fallback 快照（arguments 为 null）已接上时状态不再误判为未连接", async () => {
  const { desktopSnapshot, instanceIdentity, isAttachedInstance, toDesktopSnapshot } = await import("../src/adapters/shared/desktop/snapshot.mjs");
  const { desktopHostStatus } = await import("../src/adapters/shared/desktop/host-supervisor.mjs");
  const { requireHost } = await import("../src/adapters/index.mjs");
  const { t3CodeInstance } = await import("../src/adapters/t3-code/index.mjs");
  const { antigravityInstance } = await import("../src/adapters/antigravity/index.mjs");
  const t3 = requireHost("t3-code");
  const fallback = t3CodeInstance(100, ["--remote-debugging-port=9555", "--remote-debugging-address=127.0.0.1"]);
  assert.deepEqual(instanceIdentity(fallback, { isDebugInstance: t3.isDebugInstance }), { argumentsKnown: false, connectable: true, relaunchable: false, debugPort: 9555 });
  const native = toDesktopSnapshot([{ pid: 101, launchedAt: 5, arguments: ["--remote-debugging-port=9556", "--remote-debugging-address=127.0.0.1"] }], { parseArgs: t3.parseDebugArgs }).instances[0];
  assert.deepEqual(instanceIdentity(native, { isDebugInstance: t3.isDebugInstance }), { argumentsKnown: true, connectable: true, relaunchable: true, debugPort: 9556 });
  const exposed = antigravityInstance(102, ["--remote-debugging-port=9557", "--remote-debugging-address=0.0.0.0"]);
  assert.equal(instanceIdentity(exposed).connectable, false, "监听非本机地址的实例不连接");
  assert.equal(instanceIdentity({ pid: 103, key: "103:0", arguments: null, debugPort: null }).connectable, false);

  const snapshot = desktopSnapshot([fallback]);
  const attachment = { key: fallback.key, port: 9555 };
  assert.equal(isAttachedInstance(fallback, attachment), true);
  assert.equal(desktopHostStatus({ hostAdapter: t3, snapshot, attachment }).attached, true, "fallback 快照里同一个本机实例：已接上");
  assert.equal(desktopHostStatus({ hostAdapter: t3, snapshot, attachment: { ...attachment, port: 9999 } }).attached, false, "端口变了");
  assert.equal(desktopHostStatus({ hostAdapter: t3, snapshot, attachment: { ...attachment, key: "100:1" } }).attached, false, "实例换了");
  assert.equal(desktopHostStatus({ hostAdapter: t3, snapshot, attachment, available: false }).attached, false, "agent 不在运行");
  assert.equal(desktopHostStatus({ hostAdapter: t3, snapshot: desktopSnapshot([exposed]), attachment: { key: exposed.key, port: 9557 } }).attached, false);
});
