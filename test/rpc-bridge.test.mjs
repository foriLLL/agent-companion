import assert from "node:assert/strict";
import vm from "node:vm";
import { getEventListeners } from "node:events";
import { createServiceWithClips } from "./helpers/clips-card.mjs";
import test from "node:test";
import {
  CdpRpcBridge,
  DEFAULT_RPC_TIMEOUT_MS,
  RPC_BINDING_NAME,
  RPC_CANCEL_METHOD,
  RPC_PING_METHOD,
  sanitizeRpcError
} from "../src/rpc-bridge.mjs";

class FakeConnection {
  calls = [];
  responses = [];
  sinkName = "runtime";
  fallbackCalls = 0;
  subframeContexts = new Set();
  contextChecks = [];
  failContextChecks = 0;
  #listeners = new Map();

  on(method, listener) {
    let listeners = this.#listeners.get(method);
    if (!listeners) {
      listeners = new Set();
      this.#listeners.set(method, listeners);
    }
    listeners.add(listener);
    return () => this.off(method, listener);
  }

  off(method, listener) {
    const listeners = this.#listeners.get(method);
    const removed = listeners?.delete(listener) ?? false;
    if (listeners?.size === 0) this.#listeners.delete(method);
    return removed;
  }

  async send(method, params = {}) {
    if (method === "Runtime.evaluate" && params.expression === "window === window.top") {
      this.contextChecks.push(params.contextId);
      if (this.failContextChecks > 0) { this.failContextChecks -= 1; throw new Error("CDP 调用超时"); }
      return { result: { value: !this.subframeContexts.has(params.contextId) } };
    }
    this.calls.push({ method, params });
    if (method !== "Runtime.callFunctionOn") return {};

    const context = {
      __AGENT_COMPANION__: {
        emby: { receiveRpc: () => { this.fallbackCalls += 1; } },
        [this.sinkName]: {
          receiveRpc: (response) => this.responses.push({
            contextId: params.executionContextId,
            response: JSON.parse(JSON.stringify(response))
          })
        }
      }
    };
    const delivery = vm.runInNewContext(`(${params.functionDeclaration})`, context);
    const value = delivery(params.arguments[0].value);
    return { result: { value } };
  }

  emit(method, params = {}) {
    for (const listener of [...(this.#listeners.get(method) ?? [])]) listener(params, { method, params });
  }
}

function emitRequest(connection, request, executionContextId = 7) {
  connection.emit("Runtime.bindingCalled", {
    name: RPC_BINDING_NAME,
    payload: JSON.stringify(request),
    executionContextId
  });
}

async function waitFor(predicate, message = "等待条件超时") {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

test("默认 RPC 超时覆盖字幕烧录的首次 FFmpeg 初始化窗口", () => {
  assert.equal(DEFAULT_RPC_TIMEOUT_MS, 70_000);
});

test("注册 binding，并把 RPC 结果定向送回来源 execution context", async () => {
  const connection = new FakeConnection();
  const calls = [];
  const disposedTargets = [];
  const service = {
    prefix: "emby",
    async handleRpc(method, params, context) {
      calls.push({ receiver: this.prefix, method, params, context });
      return { connected: true };
    },
    async disposeTarget(targetId) {
      disposedTargets.push(targetId);
    }
  };
  const bridge = new CdpRpcBridge(connection, { handler: service, targetId: "main" });

  await bridge.attach();
  assert.deepEqual(connection.calls[0], {
    method: "Runtime.addBinding",
    params: { name: RPC_BINDING_NAME }
  });

  emitRequest(connection, { id: "status-1", method: "connection.status", params: {} }, 42);
  await waitFor(() => connection.responses.length === 1);

  assert.equal(calls[0].receiver, "emby");
  assert.equal(calls[0].method, "connection.status");
  assert.equal(calls[0].context.targetId, "main");
  assert.equal(calls[0].context.executionContextId, 42);
  assert.equal(calls[0].context.requestId, "status-1");
  assert.equal(calls[0].context.signal instanceof AbortSignal, true);
  assert.equal("mediaTransport" in calls[0].context, false, "未启用媒体拦截时不声明传输方式");
  assert.deepEqual(connection.responses[0], {
    contextId: 42,
    response: { id: "status-1", ok: true, result: { connected: true } }
  });
  bridge.detach();
  bridge.detach();
  await waitFor(() => disposedTargets.length === 1);
  assert.deepEqual(disposedTargets, ["main"]);
});

test("启用媒体拦截的会话在 RPC 上下文中声明 intercept 传输", async () => {
  const connection = new FakeConnection();
  const contexts = [];
  const bridge = new CdpRpcBridge(connection, {
    handler: async (_method, _params, context) => { contexts.push(context); return {}; },
    targetId: "main",
    mediaTransport: "intercept"
  });
  await bridge.attach();
  emitRequest(connection, { id: "open-1", method: "playback.open", params: {} });
  await waitFor(() => contexts.length === 1);
  assert.equal(contexts[0].mediaTransport, "intercept");
  bridge.detach();
});

test("错误响应只暴露白名单字段并脱敏", async () => {
  const connection = new FakeConnection();
  const bridge = new CdpRpcBridge(connection, {
    handler: async () => {
      const error = new Error("Authorization: Bearer secret-token");
      error.code = "EMBY_AUTH_FAILED";
      error.retryable = false;
      error.internalState = { token: "secret-token" };
      throw error;
    }
  });
  await bridge.attach();

  emitRequest(connection, { id: 1, method: "auth.login", params: {} });
  await waitFor(() => connection.responses.length === 1);

  const response = connection.responses[0].response;
  assert.deepEqual(Object.keys(response.error).sort(), ["code", "message", "retryable"]);
  assert.equal(response.error.code, "EMBY_AUTH_FAILED");
  assert.doesNotMatch(JSON.stringify(response), /secret-token|internalState|stack/);
  assert.match(response.error.message, /\[REDACTED\]/);
  bridge.detach();
});

test("RPC 响应作为 callFunctionOn 参数投递，不生成携带响应数据的匿名脚本", async () => {
  const connection = new FakeConnection();
  const canary = "media-payload-must-not-enter-script-source";
  const bridge = new CdpRpcBridge(connection, {
    handler: async () => ({ canary, data: "A".repeat(1024 * 1024) })
  });
  await bridge.attach();

  emitRequest(connection, { id: "large", method: "resource.load", params: {} }, 99);
  await waitFor(() => connection.responses.length === 1);

  const delivery = connection.calls.find(({ method }) => method === "Runtime.callFunctionOn");
  assert.ok(delivery);
  assert.equal(delivery.params.executionContextId, 99);
  assert.doesNotMatch(delivery.params.functionDeclaration, new RegExp(canary));
  assert.equal(delivery.params.arguments[0].value.result.canary, canary);
  assert.equal(connection.calls.some(({ method }) => method === "Runtime.evaluate"), false);
  bridge.detach();
});

test("大体积 RPC 响应累计到阈值后主动回收 Renderer 媒体垃圾", async () => {
  const connection = new FakeConnection();
  const bridge = new CdpRpcBridge(connection, {
    rendererGcThresholdBytes: 128,
    handler: async () => ({ data: "A".repeat(256) })
  });
  await bridge.attach();

  emitRequest(connection, { id: "media", method: "playback.hls.fetch", params: {} });
  await waitFor(() => connection.calls.some(({ method }) => method === "HeapProfiler.collectGarbage"));

  const deliveryIndex = connection.calls.findIndex(({ method }) => method === "Runtime.callFunctionOn");
  const garbageIndex = connection.calls.findIndex(({ method }) => method === "HeapProfiler.collectGarbage");
  assert.ok(deliveryIndex >= 0 && garbageIndex > deliveryIndex);
  bridge.detach();
});

test("rpc.cancel 仅取消同 execution context 的目标请求", async () => {
  const connection = new FakeConnection();
  const signals = new Map();
  const handler = async (_method, _params, context) => {
    signals.set(`${context.executionContextId}:${context.requestId}`, context.signal);
    return new Promise((resolve, reject) => {
      context.signal.addEventListener("abort", () => reject(context.signal.reason), { once: true });
    });
  };
  const bridge = new CdpRpcBridge(connection, { handler });
  await bridge.attach();

  emitRequest(connection, { id: "same-id", method: "resource.load", params: {} }, 7);
  emitRequest(connection, { id: "same-id", method: "resource.load", params: {} }, 8);
  await waitFor(() => signals.size === 2);
  emitRequest(connection, {
    id: "cancel-1",
    method: RPC_CANCEL_METHOD,
    params: { requestId: "same-id" }
  }, 7);

  await waitFor(() => connection.responses.length === 2);
  assert.equal(signals.get("7:same-id").aborted, true);
  assert.equal(signals.get("8:same-id").aborted, false);
  const byId = new Map(connection.responses.map(({ response }) => [response.id, response]));
  assert.deepEqual(byId.get("cancel-1"), { id: "cancel-1", ok: true, result: { cancelled: true } });
  assert.equal(byId.get("same-id").error.code, "RPC_CANCELLED");
  bridge.detach();
});

test("超时会 abort handler 并返回可重试错误", async () => {
  const connection = new FakeConnection();
  let signal;
  const bridge = new CdpRpcBridge(connection, {
    timeoutMs: 10,
    handler: async (_method, _params, context) => {
      signal = context.signal;
      return new Promise(() => {});
    }
  });
  await bridge.attach();

  emitRequest(connection, { id: 9, method: "home.get", params: {} });
  await waitFor(() => connection.responses.length === 1);

  assert.equal(signal.aborted, true);
  assert.deepEqual(connection.responses[0].response, {
    id: 9,
    ok: false,
    error: { code: "RPC_TIMEOUT", message: "home.get 请求超时", retryable: true }
  });
  bridge.detach();
});

test("execution context 销毁和 renderer 断开都会 abort，且不向失效 context 回包", async () => {
  const connection = new FakeConnection();
  const signals = [];
  const bridge = new CdpRpcBridge(connection, {
    handler: async (_method, _params, context) => {
      signals.push(context.signal);
      return new Promise(() => {});
    }
  });
  await bridge.attach();

  emitRequest(connection, { id: "destroyed", method: "search", params: {} }, 11);
  await waitFor(() => signals.length === 1);
  connection.emit("Runtime.executionContextDestroyed", { executionContextId: 11 });
  await waitFor(() => signals[0].aborted);
  assert.equal(connection.responses.length, 0);

  emitRequest(connection, { id: "closed", method: "search", params: {} }, 12);
  await waitFor(() => signals.length === 2);
  connection.emit("close");
  await waitFor(() => signals[1].aborted);
  assert.equal(connection.responses.length, 0);
  assert.equal(bridge.isAttached, false);
});

test("sanitizeRpcError 丢弃未知 code 与内部字段", () => {
  assert.deepEqual(sanitizeRpcError({
    code: "not safe",
    message: "failed",
    retryable: true,
    stack: "private"
  }), {
    code: "RPC_ERROR",
    message: "failed",
    retryable: true
  });
});


test("响应只投递给平台运行时的公共 runtime.receiveRpc，不再回退到卡片自带的旧回调", async () => {
  const connection = new FakeConnection();
  connection.sinkName = "runtime";
  const bridge = new CdpRpcBridge(connection, { handler: async () => "ok" });
  await bridge.attach();
  emitRequest(connection, { id: "sink", method: "connection.status" });
  await waitFor(() => connection.responses.length === 1);
  assert.equal(connection.responses[0].response.result, "ok");
  assert.equal(connection.fallbackCalls, 0);
  bridge.detach();

  const legacy = new FakeConnection();
  legacy.sinkName = "legacy";
  const legacyBridge = new CdpRpcBridge(legacy, { handler: async () => "ok", logger: { warn() {} } });
  await legacyBridge.attach();
  emitRequest(legacy, { id: "sink", method: "connection.status" });
  await waitFor(() => legacy.calls.some(({ method }) => method === "Runtime.callFunctionOn"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(legacy.responses.length, 0);
  assert.equal(legacy.fallbackCalls, 0);
  legacyBridge.detach();
});

test("新 RPC 元数据校验并使用 CDP target/context，拒绝 namespace/generation 伪造", async () => {
  const connection = new FakeConnection();
  const calls = [];
  const bridge = new CdpRpcBridge(connection, { targetId: "trusted-target", handler: async (_method, _params, context) => { calls.push(context); return true; } });
  await bridge.attach();
  const invalid = [
    { cardId: "emby", generation: -1 }, { cardId: "emby", generation: 0.5 },
    { cardId: "emby", generation: Number.MAX_SAFE_INTEGER + 1 }, { cardId: "emby" },
    { generation: 1 }, { cardId: "clips", generation: 1 }
  ];
  for (const [index, metadata] of invalid.entries()) emitRequest(connection, { id: `bad-${index}`, method: "emby.connection.status", ...metadata });
  await waitFor(() => connection.responses.length === invalid.length);
  assert.equal(calls.length, 0);
  assert.ok(connection.responses.every(({ response }) => response.error.code === "RPC_INVALID_REQUEST"));
  emitRequest(connection, { id: "good", method: "emby.connection.status", cardId: "emby", generation: 0, targetId: "forged", executionContextId: 999, params: { targetId: "forged" } }, 19);
  await waitFor(() => calls.length === 1);
  assert.equal(calls[0].targetId, "trusted-target");
  assert.equal(calls[0].executionContextId, 19);
  assert.equal(calls[0].cardId, "emby");
  assert.equal(calls[0].generation, 0);
  bridge.detach();
});

test("generation 升级只取消该卡该 context，旧 dispose 不会送到服务", async () => {
  const connection = new FakeConnection();
  const signals = new Map();
  const bridge = new CdpRpcBridge(connection, { handler: async (_method, _params, context) => {
    signals.set(context.requestId, context.signal);
    if (context.requestId === "new") return true;
    return new Promise(() => {});
  } });
  await bridge.attach();
  emitRequest(connection, { id: "old", method: "emby.home.get", cardId: "emby", generation: 1 });
  emitRequest(connection, { id: "other-card", method: "clips.home", cardId: "clips", generation: 1 });
  emitRequest(connection, { id: "other-context", method: "emby.home.get", cardId: "emby", generation: 1 }, 8);
  await waitFor(() => signals.size === 3);
  emitRequest(connection, { id: "new", method: "emby.home.get", cardId: "emby", generation: 2 });
  await waitFor(() => signals.size === 4);
  assert.equal(signals.get("old").aborted, true);
  assert.equal(signals.get("other-card").aborted, false);
  assert.equal(signals.get("other-context").aborted, false);
  emitRequest(connection, { id: "stale-dispose", method: "emby.lifecycle.dispose", cardId: "emby", generation: 1 });
  await waitFor(() => connection.responses.some(({ response }) => response.id === "stale-dispose"));
  assert.equal(connection.responses.find(({ response }) => response.id === "stale-dispose").response.error.code, "RPC_STALE_GENERATION");
  assert.equal(signals.has("stale-dispose"), false);
  bridge.detach();
});

test("取消必须同时匹配 card/generation/context；旧无元数据取消无法取消新请求", async () => {
  const connection = new FakeConnection();
  let signal;
  const bridge = new CdpRpcBridge(connection, { handler: async (_method, _params, context) => { signal = context.signal; return new Promise(() => {}); } });
  await bridge.attach();
  emitRequest(connection, { id: "pending", method: "emby.home.get", cardId: "emby", generation: 2 });
  await waitFor(() => signal);
  emitRequest(connection, { id: "wrong-card", method: "rpc.cancel", cardId: "clips", generation: 2, params: { requestId: "pending" } });
  emitRequest(connection, { id: "wrong-context", method: "rpc.cancel", cardId: "emby", generation: 2, params: { requestId: "pending" } }, 8);
  emitRequest(connection, { id: "wrong-generation", method: "rpc.cancel", cardId: "emby", generation: 3, params: { requestId: "pending" } });
  emitRequest(connection, { id: "legacy-cancel", method: "rpc.cancel", params: { requestId: "pending" } });
  await waitFor(() => connection.responses.length === 4);
  assert.equal(signal.aborted, false);
  assert.ok(connection.responses.every(({ response }) => response.result.cancelled === false));
  emitRequest(connection, { id: "correct", method: "rpc.cancel", cardId: "emby", generation: 2, params: { requestId: "pending" } });
  await waitFor(() => signal.aborted);
  bridge.detach();
});

test("context 清理涵盖已经完成请求的现代和旧前端会话，且不会清理其他 context", async () => {
  const connection = new FakeConnection();
  const disposed = [];
  const bridge = new CdpRpcBridge(connection, { targetId: "real-target", handler: {
    handleRpc: async () => true,
    disposeContext: (target, contextId) => disposed.push([target, contextId])
  } });
  await bridge.attach();
  emitRequest(connection, { id: "a", method: "emby.connection.status", cardId: "emby", generation: 1 }, 7);
  emitRequest(connection, { id: "b", method: "connection.status" }, 8);
  await waitFor(() => connection.responses.length === 2);
  connection.emit("Runtime.executionContextDestroyed", { executionContextId: 7 });
  await waitFor(() => disposed.length === 1);
  assert.deepEqual(disposed, [["real-target", 7]]);
  connection.emit("Runtime.executionContextsCleared");
  await waitFor(() => disposed.length === 2);
  assert.deepEqual(disposed, [["real-target", 7], ["real-target", 8]]);
  bridge.detach();
});


test("公共 bridge 到真实 ServiceRegistry：禁用与旧 dispose 不影响另一张卡的进行中 RPC", async () => {
  const connection = new FakeConnection();
  const contexts = new Map();
  const disposed = [];
  let enabled = true;
  const service = createServiceWithClips({
    configStore: { loadV2: async () => ({ enabled: true, cards: { emby: { enabled } } }) },
    embyService: {
      handleRpc(_method, _params, context) { contexts.set(`emby-${context.generation}`, context); return { connected: true }; },
      disposeTarget(key) { disposed.push(["emby", key]); }
    },
    clipsService: {
      handleRpc(_method, _params, context) { contexts.set("clips", context); return new Promise(() => {}); },
      disposeTarget(key) { disposed.push(["clips", key]); }
    }
  });
  const bridge = new CdpRpcBridge(connection, { handler: service, targetId: "trusted-target" });
  await bridge.attach();
  emitRequest(connection, { id: "clips", method: "clips.home", cardId: "clips", generation: 1 });
  emitRequest(connection, { id: "emby-1", method: "emby.connection.status", cardId: "emby", generation: 1 });
  await waitFor(() => contexts.size === 2);
  emitRequest(connection, { id: "emby-2", method: "emby.connection.status", cardId: "emby", generation: 2 });
  await waitFor(() => contexts.size === 3);
  const priorDisposals = disposed.length;
  emitRequest(connection, { id: "old-dispose", method: "emby.lifecycle.dispose", cardId: "emby", generation: 1 });
  await waitFor(() => connection.responses.some(({ response }) => response.id === "old-dispose"));
  assert.equal(disposed.length, priorDisposals);
  assert.equal(contexts.get("clips").signal.aborted, false);
  enabled = false;
  await service.applyConfig({ enabled: true, cards: { emby: { enabled: false } } });
  assert.equal(contexts.get("emby-2").signal.aborted, true);
  assert.equal(contexts.get("clips").signal.aborted, false);
  emitRequest(connection, { id: "disabled", method: "emby.home.get", cardId: "emby", generation: 3 });
  await waitFor(() => connection.responses.some(({ response }) => response.id === "disabled"));
  assert.equal(connection.responses.find(({ response }) => response.id === "disabled").response.error.code, "CARD_DISABLED");
  assert.equal(disposed.some(([id]) => id === "clips"), false);
  bridge.detach();
  await waitFor(() => contexts.get("clips").signal.aborted);
});


test("超时与取消结束后移除 bridge 的 abort 监听器，不保留每次 RPC 闭包", async () => {
  const connection = new FakeConnection();
  const signals = [];
  const bridge = new CdpRpcBridge(connection, { timeoutMs: 10, handler: async (_method, _params, context) => {
    signals.push(context.signal);
    return new Promise(() => {});
  } });
  await bridge.attach();
  for (let i = 0; i < 12; i += 1) emitRequest(connection, { id: `timeout-${i}`, method: "emby.home.get", cardId: "emby", generation: 1 });
  await waitFor(() => connection.responses.length === 12);
  assert.equal(signals.length, 12);
  assert.ok(signals.every(signal => signal.aborted && getEventListeners(signal, "abort").length === 0));
  bridge.detach();
});

test("只处理顶层页面的 RPC：子框架上下文的调用不进入服务，也不回复", async () => {
  const connection = new FakeConnection();
  connection.subframeContexts.add(9);
  const handled = [];
  const warnings = [];
  const bridge = new CdpRpcBridge(connection, {
    handler: async (method, _params, context) => { handled.push([method, context.executionContextId]); return {}; },
    targetId: "main",
    logger: { warn: (message) => warnings.push(message) }
  });
  await bridge.attach();

  emitRequest(connection, { id: "frame-1", method: "companion.settings.patch", params: {} }, 9);
  emitRequest(connection, { id: "frame-2", method: "tasks.trace", params: {} }, 9);
  emitRequest(connection, { id: "top-1", method: "tasks.list", params: {} }, 7);
  await waitFor(() => connection.responses.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 5));

  assert.deepEqual(handled, [["tasks.list", 7]]);
  assert.deepEqual(connection.responses.map(({ contextId, response }) => [contextId, response.id]), [[7, "top-1"]]);
  // 每个上下文只校验一次，被拒绝的上下文只告警一次。
  assert.deepEqual(connection.contextChecks, [9, 7]);
  assert.equal(warnings.filter((message) => message.includes("非顶层页面")).length, 1);
  bridge.detach();
});

test("上下文销毁后重新校验；校验时 CDP 失败不缓存，下一次调用重试", async () => {
  const connection = new FakeConnection();
  const handled = [];
  const bridge = new CdpRpcBridge(connection, { handler: async (method) => { handled.push(method); return {}; }, targetId: "main" });
  await bridge.attach();

  connection.failContextChecks = 1;
  emitRequest(connection, { id: "lost", method: "tasks.list", params: {} }, 7);
  await waitFor(() => connection.contextChecks.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(handled, []);

  emitRequest(connection, { id: "retry", method: "tasks.list", params: {} }, 7);
  await waitFor(() => connection.responses.length === 1);
  assert.deepEqual(connection.contextChecks, [7, 7]);

  // 同一个 id 被新文档复用时（导航后变成子框架）不能沿用旧结论。
  connection.emit("Runtime.executionContextDestroyed", { executionContextId: 7 });
  connection.subframeContexts.add(7);
  emitRequest(connection, { id: "reused", method: "tasks.list", params: {} }, 7);
  await waitFor(() => connection.contextChecks.length === 3);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(handled, ["tasks.list"]);
  assert.equal(connection.responses.length, 1);
  bridge.detach();
});

test("rpc.ping 由 bridge 直接回包，不进入业务服务，也不受服务不可用影响", async () => {
  for (const handler of [undefined, async () => { throw new Error("不应调用业务服务"); }]) {
    const connection = new FakeConnection();
    const bridge = new CdpRpcBridge(connection, { handler, targetId: "main" });
    await bridge.attach();
    emitRequest(connection, { id: "ping-1", method: RPC_PING_METHOD }, 9);
    await waitFor(() => connection.responses.length === 1);
    assert.deepEqual(connection.responses[0], { contextId: 9, response: { id: "ping-1", ok: true, result: { pong: true } } });
    bridge.detach();
  }
});

test("rpc.ping 同样只接受顶层页面", async () => {
  const connection = new FakeConnection();
  connection.subframeContexts.add(11);
  const bridge = new CdpRpcBridge(connection, { handler: async () => ({}), targetId: "main" });
  await bridge.attach();
  emitRequest(connection, { id: "ping-sub", method: RPC_PING_METHOD }, 11);
  await waitFor(() => connection.contextChecks.includes(11));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(connection.responses.length, 0);
  bridge.detach();
});

test("平坦大 Base64 响应走零拷贝快速通道，累计 deliveryCount 且遵守上限校验", async () => {
  const connection = new FakeConnection();
  const payload = "A".repeat(128 * 1024);
  const bridge = new CdpRpcBridge(connection, {
    handler: async (method) => method === "huge"
      ? { data: "B".repeat(25 * 1024 * 1024), encoding: "base64", contentType: "video/mp4" }
      : { data: payload, encoding: "base64", contentType: "video/mp4" }
  });
  await bridge.attach();
  assert.equal(bridge.deliveryCount, 0);

  emitRequest(connection, { id: "seg-1", method: "emby.playback.hls.fetch", params: {} }, 7);
  await waitFor(() => connection.responses.length === 1);
  assert.equal(bridge.deliveryCount, 1);
  assert.deepEqual(connection.responses[0].response, {
    id: "seg-1",
    ok: true,
    result: { data: payload, encoding: "base64", contentType: "video/mp4" }
  });

  emitRequest(connection, { id: "too-big", method: "huge", params: {} }, 7);
  await waitFor(() => connection.responses.length === 2);
  assert.equal(connection.responses[1].response.ok, false);
  assert.equal(connection.responses[1].response.error.code, "RPC_RESPONSE_TOO_LARGE");
  bridge.detach();
});

// Stage 2 终审 P1-12：页面代码执行了但没有登记（invalid / missing）不能回「加载成功」。
test("rpc.load：代码执行后登记结果是 invalid / missing / 缺失时按 RPC_LOAD_FAILED 回复；defined / registered 才算送达", async () => {
  for (const [status, ok] of [["invalid", false], ["missing", false], [null, false], ["defined", true], ["registered", true]]) {
    const connection = new FakeConnection();
    const send = connection.send.bind(connection);
    connection.send = async (method, params = {}) => {
      if (method === "Runtime.evaluate" && params.expression === "/* card alpha */") {
        connection.calls.push({ method, params });
        return { result: { value: status === null ? undefined : { status, id: "alpha" } } };
      }
      return send(method, params);
    };
    const bridge = new CdpRpcBridge(connection, { handler: async () => ({}), targetId: "main", loadCode: () => "/* card alpha */" });
    await bridge.attach();
    emitRequest(connection, { id: `load-${status}`, method: "rpc.load", params: { kind: "card", id: "alpha", hash: "h-alpha", artifact: "art-1" } });
    await waitFor(() => connection.responses.length === 1);
    const { response } = connection.responses[0];
    assert.equal(response.ok, ok, `status=${status}`);
    if (ok) assert.deepEqual(response.result, { loaded: true, status });
    else assert.equal(response.error.code, "RPC_LOAD_FAILED", `status=${status}`);
    bridge.detach();
  }
});
