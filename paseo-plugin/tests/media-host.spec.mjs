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
    entries() {
      return pending.entries();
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
      async "fail.bytes"() {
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
    isBinary: (_card, operation) => operation === "playback.hls.fetch" || operation === "fail.bytes",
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
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "ready");
  assert.equal(typeof events[0].session, "string");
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

  const bytes = await host.callBytes({ card: "emby", targetId: TARGET, operation: "fail.bytes", params: {} });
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test("P1-02：宽限期内重连沿用同一个 session，会话被回收后重建换新 session", async () => {
  const { host, timers } = createHost();
  const first = await open(host, "emby", TARGET);
  first.controller.abort();
  const again = await open(host, "emby", TARGET);
  assert.equal(again.events[0].session, first.events[0].session, "宽限期内重连：同一个后台会话");
  again.controller.abort();
  timers.runAll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.hasTarget(TARGET), false);
  const fresh = await open(host, "emby", TARGET);
  assert.notEqual(fresh.events[0].session, first.events[0].session, "回收后重建：新的 session，客户端据此重挂卡片");
});

test("P1-03 回归：关闭后立刻重新启用，旧服务的迟到清理不会销毁新面板的服务", async () => {
  const log = [];
  const services = [];
  const gate = deferred();
  const enabled = { hongguo: true, emby: true };
  const host = new MediaHost({
    createService: () => {
      const index = services.length;
      const service = {
        methods: {
          async "catalog.list"() {
            if (service.disposed) throw Object.assign(new Error("服务已销毁"), { code: "DISPOSED" });
            return { service: index };
          },
        },
        disposed: false,
        // 第一个服务停止上报很慢（等 gate）。
        disposeTarget: async (targetId) => {
          log.push(["disposeTarget", index, targetId]);
          if (index === 0) await gate.promise;
        },
        dispose: () => {
          service.disposed = true;
          log.push(["dispose", index]);
        },
      };
      services.push(service);
      return service;
    },
    isEnabled: (card) => enabled[card],
    graceMs: 1000,
    timers: fakeTimers(),
  });
  await open(host, "emby", TARGET);
  assert.deepEqual(await host.callJson({ card: "emby", targetId: TARGET, operation: "catalog.list", params: {} }), { ok: true, result: { service: 0 } });

  enabled.emby = false;
  const disabling = host.disableCard("emby");
  // 旧清理还卡在 disposeTarget 里：重新启用并打开新面板。
  enabled.emby = true;
  await open(host, "emby", OTHER);
  const during = await host.callJson({ card: "emby", targetId: OTHER, operation: "catalog.list", params: {} });
  assert.deepEqual(during, { ok: true, result: { service: 1 } }, "新面板用的是新建的服务");

  gate.resolve();
  await disabling;
  assert.deepEqual(log, [["disposeTarget", 0, TARGET], ["dispose", 0]], "只清理关闭前的旧服务");
  assert.equal(services[1].disposed, false);
  assert.equal(host.hasTarget(OTHER), true);
  const after = await host.callJson({ card: "emby", targetId: OTHER, operation: "catalog.list", params: {} });
  assert.deepEqual(after, { ok: true, result: { service: 1 } });
  await host.dispose();
});

function slowHost() {
  const timers = fakeTimers();
  const calls = [];
  const pending = [];
  const segment = (params, context) => {
    calls.push(params);
    const job = deferred();
    context.signal.addEventListener("abort", () => job.reject(Object.assign(new Error("aborted"), { code: "ABORTED" })), { once: true });
    pending.push({ job, signal: context.signal });
    return job.promise;
  };
  const host = new MediaHost({
    createService: () => ({
      methods: {
        segment,
        "segment.bytes": segment,
      },
      disposeTarget() {},
      dispose() {},
    }),
    isEnabled: () => true,
    isBinary: (_card, operation) => operation === "segment.bytes",
    graceMs: 1000,
    waitMs: 20_000,
    abandonMs: 45_000,
    timers,
  });
  return { host, timers, calls, pending };
}

function fireWait(timers) {
  // 只触发等待计时（waitMs），留下其它计时。
  for (const [id, entry] of [...timers.entries()]) {
    if (entry.ms === 20_000) {
      timers.clearTimeout(id);
      entry.callback();
    }
  }
}

test("P1-06 回归：慢请求在 daemon 的 30 秒超时前回 pending，同一个 requestId 再取拿到结果，不重复执行", async () => {
  const { host, timers, calls, pending } = slowHost();
  await open(host, "emby", TARGET);
  const input = { card: "emby", targetId: TARGET, operation: "segment.bytes", params: { n: 1 }, requestId: "seg-1" };
  const first = host.callBytes(input);
  await new Promise((resolve) => setImmediate(resolve));
  fireWait(timers);
  const firstReply = await first;
  const { isPendingEnvelope } = await import("../shared/envelope.ts");
  assert.equal(isPendingEnvelope(firstReply), true, "20 秒还没完成：回 pending，而不是让宿主 30 秒超时");
  assert.equal(host.pendingRequests(TARGET), 1);

  const second = host.callBytes(input);
  await new Promise((resolve) => setImmediate(resolve));
  pending[0].job.resolve({ data: new Uint8Array([9]), encoding: "binary", contentType: "video/mp2t" });
  const result = resultFromEnvelope(await second);
  assert.deepEqual([...result.data], [9]);
  assert.equal(calls.length, 1, "轮询不会重复执行请求");
  assert.equal(host.pendingRequests(TARGET), 0);
  await host.dispose();
});

test("P1-06 回归：media.cancel 只中止这一个请求的 signal，其它请求与面板不受影响", async () => {
  const { host, timers, pending } = slowHost();
  await open(host, "emby", TARGET);
  const a = host.callJson({ card: "emby", targetId: TARGET, operation: "segment", params: { n: 1 }, requestId: "req-a" });
  const b = host.callJson({ card: "emby", targetId: TARGET, operation: "segment", params: { n: 2 }, requestId: "req-b" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.cancel("emby", TARGET, "req-a"), true);
  assert.equal(pending[0].signal.aborted, true, "被取消的请求在后台被中止");
  assert.equal(pending[1].signal.aborted, false, "别的请求继续");
  const cancelled = await a;
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.error.code, "ABORTED");
  assert.equal(host.cancel("emby", TARGET, "req-a"), false, "重复取消没有效果");
  assert.equal(host.cancel("hongguo", TARGET, "req-b"), false, "卡片不匹配不能取消");
  pending[1].job.resolve({ ok: 2 });
  assert.deepEqual(await b, { ok: true, result: { ok: 2 } });
  assert.equal(host.hasTarget(TARGET), true);
  fireWait(timers);
  await host.dispose();
});

test("P1-06：客户端不再来取的 pending 请求过了放弃期被中止；requestId 被另一个操作复用时拒绝", async () => {
  const { host, timers, pending } = slowHost();
  await open(host, "emby", TARGET);
  const input = { card: "emby", targetId: TARGET, operation: "segment", params: {}, requestId: "req-x" };
  const first = host.callJson(input);
  await new Promise((resolve) => setImmediate(resolve));
  fireWait(timers);
  assert.deepEqual(await first, { pending: true });

  const conflict = await host.callJson({ ...input, operation: "wait" });
  assert.equal(conflict.error.code, "REQUEST_CONFLICT", "同一 requestId 换方法");

  for (const [id, entry] of [...timers.entries()]) {
    if (entry.ms === 45_000) {
      timers.clearTimeout(id);
      entry.callback();
    }
  }
  assert.equal(pending[0].signal.aborted, true, "放弃期到了：中止后台请求");
  assert.equal(host.pendingRequests(TARGET), 0);
  await host.dispose();
});

function resourceHost() {
  const timers = fakeTimers();
  const opened = [];
  const stopped = [];
  const jobs = [];
  const host = new MediaHost({
    createService: () => ({
      methods: {
        // 慢的 playback.open：不理会 signal（像已经提交到上游的操作），完成后产生一个播放会话。
        "playback.open"(params, context) {
          const job = deferred();
          jobs.push(job);
          return job.promise.then(() => {
            const playbackId = `p${opened.length + 1}`;
            opened.push([playbackId, context.targetId]);
            return { playbackId };
          });
        },
        async "playback.stop"(params, context) {
          stopped.push([params.playbackId, context.targetId]);
          return { stopped: true };
        },
        async "items.list"() {
          return { items: [] };
        },
        async "playback.hls.fetch"() {
          return { data: new Uint8Array([1]), encoding: "binary" };
        },
      },
      disposeTarget() {},
      dispose() {},
    }),
    isEnabled: () => true,
    graceMs: 1000,
    waitMs: 20_000,
    abandonMs: 45_000,
    timers,
  });
  return { host, timers, opened, stopped, jobs };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("R2-P1-04 回归：playback.open 已完成但结果未被领取时取消，按 playbackId 回收播放会话", async () => {
  const { host, timers, opened, stopped, jobs } = resourceHost();
  await open(host, "emby", TARGET);
  const input = { card: "emby", targetId: TARGET, operation: "playback.open", params: { itemId: "i1" }, requestId: "open-1" };
  const first = host.callJson(input);
  await settle();
  fireWait(timers);
  assert.deepEqual(await first, { pending: true });
  jobs[0].resolve();
  await settle();
  assert.deepEqual(opened, [["p1", TARGET]], "后台已经打开成功，结果还没交给客户端");
  assert.equal(host.cancel("emby", TARGET, "open-1"), true);
  await settle();
  assert.deepEqual(stopped, [["p1", TARGET]], "取消时回收已经打开的播放");
  await host.dispose();
});

test("R2-P1-04 回归：取消后 playback.open 才完成、或客户端放弃不再来取，都回收；已交付的结果不回收", async () => {
  const { host, timers, stopped, jobs } = resourceHost();
  await open(host, "emby", TARGET);
  // 取消时还在跑，之后才完成。
  const running = host.callJson({ card: "emby", targetId: TARGET, operation: "playback.open", params: {}, requestId: "open-a" });
  await settle();
  host.cancel("emby", TARGET, "open-a");
  assert.equal((await running).error.code, "ABORTED");
  jobs[0].resolve();
  await settle();
  await settle();
  assert.deepEqual(stopped, [["p1", TARGET]]);

  // 放弃：回了 pending 之后客户端再也没来取。
  const abandoned = host.callJson({ card: "emby", targetId: TARGET, operation: "playback.open", params: {}, requestId: "open-b" });
  await settle();
  fireWait(timers);
  assert.deepEqual(await abandoned, { pending: true });
  jobs[1].resolve();
  await settle();
  for (const [id, entry] of [...timers.entries()]) {
    if (entry.ms === 45_000) {
      timers.clearTimeout(id);
      entry.callback();
    }
  }
  await settle();
  assert.deepEqual(stopped, [["p1", TARGET], ["p2", TARGET]]);

  // 正常交付：不回收。
  const delivered = host.callJson({ card: "emby", targetId: TARGET, operation: "playback.open", params: {}, requestId: "open-c" });
  await settle();
  jobs[2].resolve();
  assert.deepEqual(await delivered, { ok: true, result: { playbackId: "p3" } });
  assert.equal(host.cancel("emby", TARGET, "open-c"), false, "交付后请求已结束");
  await settle();
  assert.equal(stopped.length, 2);
  await host.dispose();
});

test("R2-P1-07 回归：同一面板完成 100 次请求后，target signal 上的监听器数量不变", async () => {
  const { getEventListeners } = await import("node:events");
  const { host } = resourceHost();
  await open(host, "emby", TARGET);
  const signal = host.targetSignal(TARGET);
  const before = getEventListeners(signal, "abort").length;
  for (let index = 0; index < 100; index += 1) {
    const reply = await host.callJson({ card: "emby", targetId: TARGET, operation: "items.list", params: { index }, requestId: `r-${index}` });
    assert.equal(reply.ok, true);
  }
  for (let index = 0; index < 20; index += 1) {
    const pending = host.callJson({ card: "emby", targetId: TARGET, operation: "playback.open", params: { index }, requestId: `c-${index}` });
    await settle();
    host.cancel("emby", TARGET, `c-${index}`);
    await pending;
  }
  assert.equal(host.pendingRequests(TARGET), 0);
  assert.equal(getEventListeners(signal, "abort").length, before, "完成或取消的请求都解绑了监听");
  await host.dispose();
});

test("R2-P2-05 回归：同一 requestId 换参数续取被拒绝；送错通道的方法不执行", async () => {
  const { host, timers, opened } = resourceHost();
  await open(host, "emby", TARGET);
  const first = host.callJson({ card: "emby", targetId: TARGET, operation: "playback.open", params: { itemId: "a", start: 1 }, requestId: "same" });
  await settle();
  fireWait(timers);
  assert.deepEqual(await first, { pending: true });
  const other = await host.callJson({ card: "emby", targetId: TARGET, operation: "playback.open", params: { itemId: "b", start: 1 }, requestId: "same" });
  assert.equal(other.error.code, "REQUEST_CONFLICT", "参数不同不会拿到第一次的结果");
  // 参数键顺序不同但内容相同：视为同一个请求的续取。
  const again = host.callJson({ card: "emby", targetId: TARGET, operation: "playback.open", params: { start: 1, itemId: "a" }, requestId: "same" });
  await settle();
  fireWait(timers);
  assert.deepEqual(await again, { pending: true });

  const { decodeEnvelope } = await import("../shared/envelope.ts");
  const wrongBytes = await host.callBytes({ card: "emby", targetId: TARGET, operation: "playback.open", params: {}, requestId: "wrong-1" });
  assert.equal(decodeEnvelope(wrongBytes).header.error.code, "RPC_CHANNEL_MISMATCH");
  const wrongJson = await host.callJson({ card: "emby", targetId: TARGET, operation: "playback.hls.fetch", params: {} });
  assert.equal(wrongJson.error.code, "RPC_CHANNEL_MISMATCH");
  assert.equal(opened.length, 0, "送错通道的 playback.open 没有执行");
  await host.dispose();
});
