import assert from "node:assert/strict";
import { test } from "node:test";
import { MediaHost, defaultSanitizeError } from "../server/media-host.ts";
import { resultFromEnvelope } from "../shared/envelope.ts";

const TARGET = "tPanel000000001";
const OTHER = "tPanel000000002";

function fakeTimers() {
  const pending = new Map();
  let next = 1;
  return {
    setTimeout(callback, ms) {
      const id = next++;
      pending.set(id, { callback, ms });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    runAll() {
      const entries = [...pending.entries()];
      pending.clear();
      for (const [, entry] of entries) entry.callback();
    },
    get size() {
      return pending.size;
    },
  };
}

function fakeService(log) {
  return {
    methods: {
      async "catalog.list"(params, context) {
        log.push(["catalog.list", params, context.targetId, context.binaryResponse]);
        return { items: [1, 2] };
      },
      async "playback.hls.fetch"(params, context) {
        log.push(["playback.hls.fetch", params, context.targetId, context.binaryResponse]);
        if (params.kind === "playlist") return { data: "#EXTM3U\n", encoding: "utf8", contentType: "application/vnd.apple.mpegurl" };
        return { data: new Uint8Array([7, 7, 7]), encoding: "binary", contentType: "video/mp2t" };
      },
      async "fail"() {
        throw Object.assign(new Error("boom X-Emby-Token=secret123 api_key=abc"), { code: "EMBY_NETWORK", retryable: true });
      },
      async "wait"(_params, context) {
        return new Promise((resolve, reject) => {
          context.signal.addEventListener("abort", () => reject(context.signal.reason), { once: true });
        });
      },
    },
    disposeTarget(targetId) {
      log.push(["disposeTarget", targetId]);
    },
    dispose() {
      log.push(["dispose"]);
    },
  };
}

function createHost({ enabled = { hongguo: true, emby: true } } = {}) {
  const log = [];
  const timers = fakeTimers();
  const created = [];
  const host = new MediaHost({
    createService: (card) => {
      created.push(card);
      return fakeService(log);
    },
    isEnabled: (card) => enabled[card],
    graceMs: 1000,
    timers,
  });
  return { host, log, timers, created, enabled };
}

async function open(host, card, targetId) {
  const controller = new AbortController();
  const events = [];
  await host.openSession(card, targetId, controller.signal, (event) => events.push(event));
  return { controller, events };
}

test("会话：订阅后推送 ready，RPC 只认已登记的 targetId 与卡片", async () => {
  const { host, log } = createHost();
  const missing = await host.callJson({ card: "emby", targetId: TARGET, operation: "catalog.list", params: {} });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "SESSION_NOT_FOUND");
  assert.equal(missing.error.retryable, true);

  const { events } = await open(host, "emby", TARGET);
  assert.deepEqual(events, [{ type: "ready" }]);
  assert.equal(host.activeSessions, 1);

  const ok = await host.callJson({ card: "emby", targetId: TARGET, operation: "catalog.list", params: { page: 1 } });
  assert.deepEqual(ok, { ok: true, result: { items: [1, 2] } });
  assert.deepEqual(log.at(-1), ["catalog.list", { page: 1 }, TARGET, false]);

  const wrongCard = await host.callJson({ card: "hongguo", targetId: TARGET, operation: "catalog.list", params: {} });
  assert.equal(wrongCard.error.code, "SESSION_NOT_FOUND");
  await assert.rejects(open(host, "hongguo", TARGET), (error) => error.code === "TARGET_CONFLICT");

  const unknown = await host.callJson({ card: "emby", targetId: TARGET, operation: "constructor", params: {} });
  assert.equal(unknown.error.code, "RPC_METHOD_NOT_FOUND");
});

test("二进制：media.bytes 以 binaryResponse 调用服务，结果装进信封", async () => {
  const { host, log } = createHost();
  await open(host, "hongguo", TARGET);
  const segment = await host.callBytes({ card: "hongguo", targetId: TARGET, operation: "playback.hls.fetch", params: { kind: "segment" } });
  assert.ok(segment instanceof Uint8Array);
  assert.deepEqual(log.at(-1), ["playback.hls.fetch", { kind: "segment" }, TARGET, true]);
  const decoded = resultFromEnvelope(segment);
  assert.equal(decoded.encoding, "binary");
  assert.deepEqual([...decoded.data], [7, 7, 7]);

  const playlist = resultFromEnvelope(await host.callBytes({ card: "hongguo", targetId: TARGET, operation: "playback.hls.fetch", params: { kind: "playlist" } }));
  assert.deepEqual(playlist, { data: "#EXTM3U\n", encoding: "utf8", contentType: "application/vnd.apple.mpegurl" });
});

test("错误：保留 code / retryable，消息里的凭证被抹掉", async () => {
  const { host } = createHost();
  await open(host, "emby", TARGET);
  const json = await host.callJson({ card: "emby", targetId: TARGET, operation: "fail", params: {} });
  assert.equal(json.ok, false);
  assert.equal(json.error.code, "EMBY_NETWORK");
  assert.equal(json.error.retryable, true);
  assert.doesNotMatch(json.error.message, /secret123|abc/);

  const bytes = await host.callBytes({ card: "emby", targetId: TARGET, operation: "fail", params: {} });
  assert.throws(() => resultFromEnvelope(bytes), (error) => error.code === "EMBY_NETWORK" && !/secret123/.test(error.message));

  const redacted = defaultSanitizeError(new Error("Authorization: Bearer abc.def access_token=zzz token=yyy"));
  assert.doesNotMatch(redacted.message, /abc\.def|zzz|yyy/);
  assert.equal(defaultSanitizeError({ code: "lower-case" }).code, "RPC_ERROR");
});

test("宽限回收：订阅断开后过宽限期才 disposeTarget，期间重新订阅不回收", async () => {
  const { host, log, timers } = createHost();
  const first = await open(host, "emby", TARGET);
  first.controller.abort();
  assert.equal(timers.size, 1);
  assert.equal(host.hasTarget(TARGET), true);

  await open(host, "emby", TARGET);
  assert.equal(timers.size, 0, "重新订阅取消宽限计时");
  timers.runAll();
  assert.equal(host.hasTarget(TARGET), true);
  assert.equal(log.some(([name]) => name === "disposeTarget"), false);

  const second = await open(host, "emby", OTHER);
  await host.callJson({ card: "emby", targetId: OTHER, operation: "catalog.list", params: {} });
  second.controller.abort();
  timers.runAll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.hasTarget(OTHER), false);
  assert.deepEqual(log.filter(([name]) => name === "disposeTarget"), [["disposeTarget", OTHER]]);
});

test("release：立即回收并中止进行中的请求", async () => {
  const { host, log } = createHost();
  await open(host, "hongguo", TARGET);
  const pending = host.callJson({ card: "hongguo", targetId: TARGET, operation: "wait", params: {} });
  assert.equal(await host.release("emby", TARGET), false, "别的卡片不能释放");
  assert.equal(await host.release("hongguo", TARGET), true);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "TARGET_CLOSED");
  assert.deepEqual(log.at(-1), ["disposeTarget", TARGET]);
  assert.equal(await host.release("hongguo", TARGET), false);
});

test("提醒广播：推给所有打开的面板，断开的不再收到", async () => {
  const { host } = createHost();
  const a = await open(host, "hongguo", TARGET);
  const b = await open(host, "emby", OTHER);
  const event = { id: "perm:a:1", kind: "permission", agentId: "a", workspaceId: null, title: "t", body: "b", pause: true, at: "2026-01-01T00:00:00.000Z" };
  assert.equal(host.broadcast(event), 2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(a.events.at(-1), { type: "attention", event });
  assert.deepEqual(b.events.at(-1), { type: "attention", event });
  b.controller.abort();
  assert.equal(host.broadcast(event), 1);
});

test("关闭卡片：回收该卡片的会话与服务，拒绝新请求；重新启用时重建服务", async () => {
  const { host, log, created, enabled } = createHost();
  await open(host, "emby", TARGET);
  await open(host, "hongguo", OTHER);
  await host.callJson({ card: "emby", targetId: TARGET, operation: "catalog.list", params: {} });
  enabled.emby = false;
  await host.disableCard("emby");
  assert.equal(host.hasTarget(TARGET), false);
  assert.equal(host.hasTarget(OTHER), true);
  assert.deepEqual(log.slice(-2), [["disposeTarget", TARGET], ["dispose"]]);
  await assert.rejects(open(host, "emby", TARGET), (error) => error.code === "CARD_DISABLED");
  const refused = await host.callJson({ card: "emby", targetId: TARGET, operation: "catalog.list", params: {} });
  assert.equal(refused.error.code, "CARD_DISABLED");

  enabled.emby = true;
  await open(host, "emby", TARGET);
  await host.callJson({ card: "emby", targetId: TARGET, operation: "catalog.list", params: {} });
  assert.deepEqual(created, ["emby", "emby"]);
});

test("插件停止：回收全部会话与服务，之后拒绝新会话", async () => {
  const { host, log } = createHost();
  await open(host, "emby", TARGET);
  await open(host, "hongguo", OTHER);
  await host.callJson({ card: "emby", targetId: TARGET, operation: "catalog.list", params: {} });
  await host.callJson({ card: "hongguo", targetId: OTHER, operation: "catalog.list", params: {} });
  await host.dispose();
  assert.equal(host.activeSessions, 0);
  assert.equal(log.filter(([name]) => name === "disposeTarget").length, 2);
  assert.equal(log.filter(([name]) => name === "dispose").length, 2);
  await assert.rejects(open(host, "emby", TARGET), (error) => error.code === "RPC_UNAVAILABLE");
  await host.dispose();
});
