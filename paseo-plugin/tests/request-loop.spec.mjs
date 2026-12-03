import assert from "node:assert/strict";
import { test } from "node:test";
import { createCardRpc } from "../../packages/companion-core/src/card-rpc.mjs";
import { createRequestId, requestWithPolling } from "../shared/request-loop.ts";

test("requestId：满足后台校验，彼此不同", () => {
  const ids = new Set(Array.from({ length: 200 }, () => createRequestId()));
  assert.equal(ids.size, 200);
  for (const id of ids) assert.match(id, /^[A-Za-z0-9_-]{1,64}$/);
});

test("P1-06：pending 时带同一个 requestId 再取，直到拿到结果", async () => {
  const sent = [];
  const replies = [{ pending: true }, { pending: true }, { ok: true, result: 42 }];
  const reply = await requestWithPolling({
    send: async (requestId) => {
      sent.push(requestId);
      return replies.shift();
    },
    isPending: (value) => "pending" in value,
    cancel: async () => assert.fail("不应取消"),
  });
  assert.deepEqual(reply, { ok: true, result: 42 });
  assert.equal(sent.length, 3);
  assert.equal(new Set(sent).size, 1, "三次用的是同一个 requestId");
});

test("P1-06 回归：取消时立即结束本地等待，并通知后台中止这一个请求", async () => {
  const cancelled = [];
  const controller = new AbortController();
  let sent = null;
  const running = requestWithPolling({
    send: (requestId) => {
      sent = requestId;
      return new Promise(() => {});
    },
    isPending: () => false,
    cancel: async (requestId) => cancelled.push(requestId),
    signal: controller.signal,
  });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(Object.assign(new Error("请求已取消"), { code: "ABORTED" }));
  await assert.rejects(running, (error) => error.code === "ABORTED");
  assert.deepEqual(cancelled, [sent]);
});

test("轮询有上限：后台一直 pending 时报超时并取消", async () => {
  const cancelled = [];
  await assert.rejects(
    requestWithPolling({
      send: async () => ({ pending: true }),
      isPending: (value) => "pending" in value,
      cancel: async (requestId) => cancelled.push(requestId),
      maxPolls: 3,
      requestId: "fixed",
    }),
    (error) => error.code === "RPC_TIMEOUT",
  );
  assert.deepEqual(cancelled, ["fixed"]);
});

test("P1-06 回归：卡片 rpc 的 cancel / 超时 / 卸载会中止交给 transport 的 signal；清理方法不受卸载影响", async () => {
  const signals = [];
  const card = new AbortController();
  const rpc = createCardRpc({
    cardId: "emby",
    signal: card.signal,
    timeoutMs: 50,
    cleanup: new Set(["playback.stop"]),
    transport: ({ operation, signal }) => {
      signals.push([operation, signal]);
      if (operation === "playback.stop") return Promise.resolve({ stopped: true });
      return new Promise(() => {});
    },
  });
  const opening = rpc.request("emby.playback.open", {});
  opening.cancel();
  await assert.rejects(opening.promise, (error) => error.code === "ABORTED");
  assert.equal(signals[0][1].aborted, true, "取消：transport 的 signal 被中止（后台据此 media.cancel）");

  const slow = rpc("home.get", {});
  await assert.rejects(slow, (error) => error.code === "RPC_TIMEOUT");
  assert.equal(signals[1][1].aborted, true, "超时：同样中止");

  const pending = rpc("items.list", {}).catch((error) => error);
  card.abort();
  assert.equal((await pending).code, "ABORTED");
  assert.equal(signals[2][1].aborted, true, "卡片卸载：中止");

  assert.deepEqual(await rpc("playback.stop", {}), { stopped: true }, "卸载后清理方法照常发出");
  assert.equal(signals[3][1].aborted, false);
});

test("R2-P1-04 回归：传输本身失败（断线、宿主超时）时也通知后台取消这个请求", async () => {
  const cancelled = [];
  let sent = null;
  await assert.rejects(
    requestWithPolling({
      send: async (requestId) => {
        sent = requestId;
        throw Object.assign(new Error("Plugin request timed out"), { code: "TIMEOUT" });
      },
      isPending: () => false,
      cancel: async (requestId) => cancelled.push(requestId),
    }),
    (error) => error.code === "TIMEOUT",
  );
  assert.deepEqual(cancelled, [sent]);
});

test("R2-P2-05：插件后台的通道清单与 companion-core 卡片定义一致", async () => {
  const { CARD_CHANNELS } = await import("../../packages/companion-core/src/card-channels.mjs");
  const { MEDIA_BINARY_OPERATIONS, MEDIA_CARDS } = await import("../shared/contracts.ts");
  for (const card of MEDIA_CARDS) assert.deepEqual([...MEDIA_BINARY_OPERATIONS[card]].sort(), [...CARD_CHANNELS[card].binary].sort());
});
