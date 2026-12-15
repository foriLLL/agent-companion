import { CARD_ID_PATTERN } from "./core/card-id.mjs";

export const RPC_BINDING_NAME = "__AGENT_COMPANION_RPC__";
export const RPC_CANCEL_METHOD = "rpc.cancel";
// 传输层自检：页面经 binding 发出、后台收到、回包投递回页面，整条链路走一遍，不进入任何业务服务。
export const RPC_PING_METHOD = "rpc.ping";
// 按需送页面代码：页面经 rpc.load 请求共享资源（{ kind: "asset", id, hash }）或卡片界面
// （{ kind: "card", id, hash, artifact }：带着页面拿到的卡片哈希与注入产物版本），bridge 只执行当前注入产物里预构建、
// 已登记、哈希与产物版本一致、且当前配置启用的代码（loadCode 解析，解析不到一律拒绝），执行完才回包。
export const RPC_LOAD_METHOD = "rpc.load";
// 卡片 id 与 manifest 共用同一个定义；共享资源 id 用同样的字符集。
const LOAD_ID = CARD_ID_PATTERN;
const LOAD_HASH = /^[0-9a-f]{16,64}$/;
const LOAD_TOKEN = /^[A-Za-z0-9_.:-]{1,128}$/;
// 页面登记函数的结果：defined（交给运行时挂载）/ registered（随整页注入登记）才算送达；invalid、missing 都是失败。
const LOADED_STATUSES = new Set(["defined", "registered"]);
// Subtitle burn-in may need to download a track and wait up to 40 seconds for
// FFmpeg's first fragmented-MP4 initialization box. Keep the bridge deadline
// above that end-to-end path; renderer requests still cancel shorter methods.
export const DEFAULT_RPC_TIMEOUT_MS = 70_000;

const DEFAULT_BRIDGE_KEY = "__AGENT_COMPANION__";
// Runtime.addBinding 会把 binding 暴露给 target 内的每个执行上下文，包括同进程 iframe。
// RPC 能改配置、重启 Codex、读会话记录，只接受顶层页面的调用；window 与 top 都是
// 不可伪造属性，子框架里的脚本无法让这个表达式为真。
const MAIN_FRAME_CHECK = "window === window.top";
const MAX_REQUEST_LENGTH = 1024 * 1024;
const MAX_RESPONSE_LENGTH = 16 * 1024 * 1024;
// app:// 的 CSP 禁止 Renderer 直连 loopback，媒体只能经 CDP 参数投递。V8 会把
// 已消费的 Base64 留作可回收垃圾，但不会及时感知 CDP 外部字符串带来的系统内存
// 压力；按已投递体积主动触发一次完整回收，把峰值从数 GB 收敛到数百 MB。
const DEFAULT_RENDERER_GC_THRESHOLD_BYTES = 192 * 1024 * 1024;

class RpcBridgeError extends Error {
  constructor(code, message, { retryable = false } = {}) {
    super(message);
    this.name = "RpcBridgeError";
    this.code = code;
    this.retryable = retryable;
  }
}

function isRequestId(value) {
  return (typeof value === "string" && value.length > 0 && value.length <= 128)
    || (typeof value === "number" && Number.isSafeInteger(value));
}

function requestKey(executionContextId, requestId) {
  return `${executionContextId}:${typeof requestId}:${String(requestId)}`;
}

function redactSensitiveText(value) {
  return String(value)
    .replace(/(authorization\s*:\s*bearer\s+)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/((?:x-emby-token|access[_-]?token|api[_-]?key)\s*[=:]\s*["']?)[^\s,"'&;]+/gi, "$1[REDACTED]")
    .replace(/(token\s*=\s*["']?)[^\s,"'&;]+/gi, "$1[REDACTED]")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .slice(0, 500);
}

export function sanitizeRpcError(error) {
  const rawCode = typeof error?.code === "string" ? error.code : "RPC_ERROR";
  const code = /^[A-Z][A-Z0-9_.-]{0,63}$/.test(rawCode) ? rawCode : "RPC_ERROR";
  const rawMessage = typeof error?.message === "string" && error.message.length > 0
    ? error.message
    : "RPC 请求失败";

  return {
    code,
    message: redactSensitiveText(rawMessage),
    retryable: error?.retryable === true,
    ...(Number.isSafeInteger(error?.revision) && error.revision >= 0 ? { revision: error.revision } : {})
  };
}

const LARGE_STRING_FAST_PATH_BYTES = 64 * 1024;

function jsonStringLength(text) {
  // 纯 ASCII Base64/URL 字符串占绝大多数；只对需要转义的控制符、引号与反斜杠累加额外字节。
  let length = text.length + 2;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) length += 1;
    else if (code < 32) length += 5;
  }
  return length;
}

// 媒体分片（{ data: "<多 MB base64>", encoding, contentType, url }）如果走 JSON.stringify → JSON.parse，
// 每片要多做一次数 MB 序列化与反序列化，紧接着 CdpConnection.send 又要再 stringify 一遍。
// 对仅含原始值（且存在大字符串）的扁平普通对象走免拷贝校验路径，语义与 JSON 往返完全等价。
function tryFastSerializeFlatRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  if (typeof value.toJSON === "function") return null;
  let hasLargeString = false;
  let length = 2;
  let count = 0;
  let needsClone = false;
  const entries = Object.entries(value);
  for (const [key, entry] of entries) {
    if (entry === undefined) {
      needsClone = true;
      continue;
    }
    const type = typeof entry;
    if (type === "string") {
      if (entry.length >= LARGE_STRING_FAST_PATH_BYTES) hasLargeString = true;
      length += (count > 0 ? 1 : 0) + jsonStringLength(key) + 1 + jsonStringLength(entry);
    } else if (type === "boolean") {
      length += (count > 0 ? 1 : 0) + jsonStringLength(key) + 1 + (entry ? 4 : 5);
    } else if (entry === null) {
      length += (count > 0 ? 1 : 0) + jsonStringLength(key) + 1 + 4;
    } else if (type === "number") {
      if (!Number.isFinite(entry)) {
        needsClone = true;
        length += (count > 0 ? 1 : 0) + jsonStringLength(key) + 1 + 4;
      } else {
        length += (count > 0 ? 1 : 0) + jsonStringLength(key) + 1 + String(entry).length;
      }
    } else {
      return null;
    }
    count += 1;
  }
  if (!hasLargeString) return null;
  if (length > MAX_RESPONSE_LENGTH) {
    const error = new RpcBridgeError("RPC_RESPONSE_TOO_LARGE", "RPC 返回值超过大小限制");
    error.responseLength = length;
    throw error;
  }
  if (!needsClone) return { value, serializedLength: length };
  const cleaned = {};
  for (const [key, entry] of entries) {
    if (entry === undefined) continue;
    cleaned[key] = typeof entry === "number" && !Number.isFinite(entry) ? null : entry;
  }
  return { value: cleaned, serializedLength: length };
}

function serializeResult(value) {
  const fast = tryFastSerializeFlatRecord(value);
  if (fast) return fast;

  let serialized;
  try {
    serialized = JSON.stringify(value === undefined ? null : value);
  } catch {
    throw new RpcBridgeError("RPC_SERIALIZATION_ERROR", "RPC 返回值无法序列化");
  }

  if (serialized === undefined) {
    throw new RpcBridgeError("RPC_SERIALIZATION_ERROR", "RPC 返回值无法序列化");
  }
  if (serialized.length > MAX_RESPONSE_LENGTH) {
    const error = new RpcBridgeError("RPC_RESPONSE_TOO_LARGE", "RPC 返回值超过大小限制");
    error.responseLength = serialized.length;
    throw error;
  }

  return {
    value: JSON.parse(serialized),
    serializedLength: serialized.length
  };
}

function normalizeHandler(handler) {
  if (handler === undefined || handler === null) {
    return {
      dispatch: async () => {
        throw new RpcBridgeError("RPC_UNAVAILABLE", "卡片服务尚未初始化", { retryable: true });
      },
      disposeTarget: null,
      disposeContext: null
    };
  }
  if (typeof handler === "function") {
    return { dispatch: handler, disposeTarget: null, disposeContext: null };
  }
  if (typeof handler?.handleRpc === "function") {
    return {
      dispatch: handler.handleRpc.bind(handler),
      disposeTarget: typeof handler.disposeTarget === "function"
        ? handler.disposeTarget.bind(handler)
        : null,
      disposeContext: typeof handler.disposeContext === "function" ? handler.disposeContext.bind(handler) : null
    };
  }
  throw new TypeError("rpcHandler 必须是函数或实现 handleRpc(method, params, context) 的对象");
}

function parseRequest(payload) {
  if (typeof payload !== "string" || payload.length === 0 || payload.length > MAX_REQUEST_LENGTH) {
    throw new RpcBridgeError("RPC_INVALID_REQUEST", "RPC 请求载荷无效");
  }

  let request;
  try {
    request = JSON.parse(payload);
  } catch {
    throw new RpcBridgeError("RPC_INVALID_REQUEST", "RPC 请求不是合法 JSON");
  }

  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new RpcBridgeError("RPC_INVALID_REQUEST", "RPC 请求必须是对象");
  }
  if (!isRequestId(request.id)) {
    throw new RpcBridgeError("RPC_INVALID_REQUEST", "RPC 请求 id 无效");
  }
  if (typeof request.method !== "string" || request.method.length === 0 || request.method.length > 128) {
    const error = new RpcBridgeError("RPC_INVALID_REQUEST", "RPC method 无效");
    error.requestId = request.id;
    throw error;
  }
  if (
    request.params !== undefined
    && (request.params === null || typeof request.params !== "object" || Array.isArray(request.params))
  ) {
    // 平台方法遵循参数错误契约；旧卡片请求保留原有错误码。
    const code = request.method.startsWith("companion.") ? "RPC_INVALID_PARAMS" : "RPC_INVALID_REQUEST";
    const error = new RpcBridgeError(code, "RPC params 必须是对象");
    error.requestId = request.id;
    throw error;
  }

  const modern = Object.hasOwn(request, "cardId") || Object.hasOwn(request, "generation");
  if (modern && (typeof request.cardId !== "string" || !CARD_ID_PATTERN.test(request.cardId)
    || !Number.isSafeInteger(request.generation) || request.generation < 0
    || (request.method !== RPC_CANCEL_METHOD && !request.method.startsWith(`${request.cardId}.`)))) {
    const error = new RpcBridgeError("RPC_INVALID_REQUEST", "RPC 卡片命名空间或 generation 无效");
    error.requestId = request.id;
    throw error;
  }

  return {
    id: request.id,
    method: request.method,
    params: request.params ?? {},
    ...(modern ? { cardId: request.cardId, generation: request.generation } : {})
  };
}

export class CdpRpcBridge {
  #connection;
  #handler;
  #disposeTarget;
  #disposeContext;
  #generations = new Map();
  #contexts = new Set();
  #verifiedContexts = new Map();
  #targetId;
  #mediaTransport;
  #loadCode;
  #logger;
  #timeoutMs;
  #bindingName;
  #bridgeKey;
  #pending = new Map();
  #attached = false;
  #targetDisposed = false;
  #removeListeners = [];
  #rendererGcThresholdBytes;
  #rendererGarbageBytes = 0;
  #rendererGcTimer = null;
  #rendererGcInFlight = false;
  #deliveryCount = 0;

  constructor(connection, {
    handler,
    targetId = null,
    mediaTransport = undefined,
    loadCode = null,
    logger = console,
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
    bindingName = RPC_BINDING_NAME,
    bridgeKey = DEFAULT_BRIDGE_KEY,
    rendererGcThresholdBytes = DEFAULT_RENDERER_GC_THRESHOLD_BYTES
  } = {}) {
    if (!connection || typeof connection.send !== "function" || typeof connection.on !== "function") {
      throw new TypeError("connection 必须支持 send() 和 on()");
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new TypeError("RPC timeoutMs 必须是正数");
    }
    if (!Number.isSafeInteger(rendererGcThresholdBytes) || rendererGcThresholdBytes <= 0) {
      throw new TypeError("rendererGcThresholdBytes 必须是正整数");
    }

    this.#connection = connection;
    const normalizedHandler = normalizeHandler(handler);
    this.#handler = normalizedHandler.dispatch;
    this.#disposeTarget = normalizedHandler.disposeTarget;
    this.#disposeContext = normalizedHandler.disposeContext;
    this.#targetId = targetId;
    this.#mediaTransport = mediaTransport;
    this.#loadCode = typeof loadCode === "function" ? loadCode : null;
    this.#logger = logger;
    this.#timeoutMs = timeoutMs;
    this.#bindingName = bindingName;
    this.#bridgeKey = bridgeKey;
    this.#rendererGcThresholdBytes = rendererGcThresholdBytes;
  }

  get isAttached() {
    return this.#attached;
  }

  get deliveryCount() {
    return this.#deliveryCount;
  }

  get isGcInFlight() {
    return this.#rendererGcInFlight;
  }

  async attach() {
    if (this.#attached) return;
    this.#attached = true;

    const subscribe = (method, listener) => {
      const remove = this.#connection.on(method, listener);
      this.#removeListeners.push(typeof remove === "function"
        ? remove
        : () => this.#connection.off?.(method, listener));
    };

    subscribe("Runtime.bindingCalled", (params) => {
      void this.#handleBindingCalled(params).catch((error) => {
        this.#warn(`[agent-companion] RPC binding 处理失败：${sanitizeRpcError(error).message}`);
      });
    });
    subscribe("Runtime.executionContextDestroyed", (params) => {
      this.#abortContext(params?.executionContextId, new RpcBridgeError(
        "RPC_CONTEXT_DESTROYED",
        "Renderer 执行上下文已销毁"
      ));
    });
    subscribe("Runtime.executionContextsCleared", () => {
      for (const contextId of [...this.#contexts]) this.#abortContext(contextId, new RpcBridgeError("RPC_CONTEXT_DESTROYED", "Renderer 执行上下文已清空"));
      this.#verifiedContexts.clear();
    });
    subscribe("close", () => {
      this.detach(new RpcBridgeError("RPC_DISCONNECTED", "Renderer 已断开", { retryable: true }));
    });

    try {
      await this.#connection.send("Runtime.addBinding", { name: this.#bindingName });
    } catch (error) {
      this.detach(new RpcBridgeError("RPC_DISCONNECTED", "RPC binding 注册失败", { retryable: true }));
      throw error;
    }
  }

  detach(reason = new RpcBridgeError("RPC_DISCONNECTED", "RPC bridge 已关闭", { retryable: true })) {
    if (!this.#attached && this.#pending.size === 0) return;
    this.#attached = false;
    clearTimeout(this.#rendererGcTimer);
    this.#rendererGcTimer = null;
    this.#rendererGarbageBytes = 0;
    for (const remove of this.#removeListeners.splice(0)) remove();
    this.#abortAll(reason);
    this.#generations.clear();
    this.#contexts.clear();
    this.#verifiedContexts.clear();
    this.#disposeTargetOnce();
  }

  async #handleBindingCalled(params) {
    if (!this.#attached || params?.name !== this.#bindingName) return;
    const executionContextId = params.executionContextId;
    if (!Number.isInteger(executionContextId)) return;

    // 校验期间上下文可能已销毁或 bridge 已关闭；只有仍是同一次校验结果时才继续。
    const verification = this.#verifyContext(executionContextId);
    if (!await verification) return;
    if (!this.#attached || this.#verifiedContexts.get(executionContextId) !== verification) return;

    let request;
    try {
      request = parseRequest(params.payload);
    } catch (error) {
      if (isRequestId(error?.requestId)) {
        await this.#sendResponse(executionContextId, {
          id: error.requestId,
          ok: false,
          error: sanitizeRpcError(error)
        });
      }
      return;
    }

    if (request.method === RPC_PING_METHOD) {
      await this.#sendResponse(executionContextId, { id: request.id, ok: true, result: { pong: true } });
      return;
    }
    if (request.method === RPC_LOAD_METHOD) {
      await this.#handleLoad(executionContextId, request);
      return;
    }

    this.#contexts.add(executionContextId);
    try { this.#acceptGeneration(executionContextId, request); }
    catch (error) {
      await this.#sendResponse(executionContextId, { id: request.id, ok: false, error: sanitizeRpcError(error) });
      return;
    }

    if (request.method === RPC_CANCEL_METHOD) {
      await this.#handleCancellation(executionContextId, request);
      return;
    }

    const key = requestKey(executionContextId, request.id);
    if (this.#pending.has(key)) {
      await this.#sendResponse(executionContextId, {
        id: request.id,
        ok: false,
        error: sanitizeRpcError(new RpcBridgeError("RPC_DUPLICATE_REQUEST", "RPC 请求 id 重复"))
      });
      return;
    }

    const controller = new AbortController();
    const entry = { controller, executionContextId, requestId: request.id, cardId: request.cardId, generation: request.generation, canReply: true };
    this.#pending.set(key, entry);

    let rejectOnAbort;
    const aborted = new Promise((resolve, reject) => {
      rejectOnAbort = () => reject(controller.signal.reason ?? new RpcBridgeError("RPC_CANCELLED", "RPC 请求已取消"));
      controller.signal.addEventListener("abort", rejectOnAbort, { once: true });
    });
    const timeout = setTimeout(() => {
      controller.abort(new RpcBridgeError("RPC_TIMEOUT", `${request.method} 请求超时`, { retryable: true }));
    }, this.#timeoutMs);
    timeout.unref?.();

    try {
      const result = await Promise.race([
        Promise.resolve().then(() => this.#handler(request.method, request.params, {
          signal: controller.signal,
          requestId: request.id,
          targetId: this.#targetId,
          executionContextId,
          ...(this.#mediaTransport ? { mediaTransport: this.#mediaTransport } : {}),
          ...(request.cardId === undefined ? {} : { cardId: request.cardId, generation: request.generation })
        })),
        aborted
      ]);
      if (entry.canReply && this.#attached) {
        const serialized = serializeResult(result);
        await this.#sendResponse(executionContextId, {
          id: request.id,
          ok: true,
          result: serialized.value
        });
        this.#recordRendererGarbage(serialized.serializedLength);
      }
    } catch (error) {
      if (error?.code === "RPC_RESPONSE_TOO_LARGE") {
        this.#warn(
          `[agent-companion] ${request.method} RPC 返回值超过大小限制：${error.responseLength} 字符`
        );
      }
      if (entry.canReply && this.#attached) {
        await this.#sendResponse(executionContextId, {
          id: request.id,
          ok: false,
          error: sanitizeRpcError(error)
        });
      }
    } finally {
      clearTimeout(timeout);
      controller.signal.removeEventListener("abort", rejectOnAbort);
      this.#pending.delete(key);
    }
  }

  // 每个执行上下文只校验一次；子框架的调用不处理也不回复。CDP 调用失败不缓存，下次重试。
  #verifyContext(executionContextId) {
    const cached = this.#verifiedContexts.get(executionContextId);
    if (cached) return cached;
    const verification = Promise.resolve().then(() => this.#connection.send("Runtime.evaluate", {
      expression: MAIN_FRAME_CHECK,
      contextId: executionContextId,
      returnByValue: true
    })).then((evaluation) => {
      const allowed = !evaluation?.exceptionDetails && evaluation?.result?.value === true;
      if (!allowed && this.#verifiedContexts.get(executionContextId) === verification) {
        this.#warn(`[agent-companion] 忽略非顶层页面的 RPC 调用（执行上下文 ${executionContextId}）`);
      }
      return allowed;
    }, () => {
      if (this.#verifiedContexts.get(executionContextId) === verification) this.#verifiedContexts.delete(executionContextId);
      return false;
    });
    this.#verifiedContexts.set(executionContextId, verification);
    return verification;
  }

  #acceptGeneration(executionContextId, request) {
    if (request.cardId === undefined) return;
    const key = JSON.stringify([executionContextId, request.cardId]);
    const previous = this.#generations.get(key);
    if (previous && request.generation < previous.generation) throw new RpcBridgeError("RPC_STALE_GENERATION", "卡片实例已过期");
    if (request.method === RPC_CANCEL_METHOD) return;
    this.#generations.set(key, { executionContextId, generation: request.generation });
    const disposing = request.method === `${request.cardId}.lifecycle.dispose`;
    if (!disposing && previous?.generation === request.generation) return;
    for (const entry of this.#pending.values()) {
      if (entry.executionContextId !== executionContextId || entry.cardId !== request.cardId) continue;
      if (entry.generation < request.generation || (disposing && entry.generation === request.generation)) {
        entry.controller.abort(new RpcBridgeError("RPC_CANCELLED", "卡片实例已替换或关闭"));
      }
    }
  }

  // 在请求方所在的执行上下文里执行预构建代码；参数、登记与哈希任一不符都拒绝，不执行任何东西。
  async #handleLoad(executionContextId, request) {
    const { kind, id, hash, artifact } = request.params ?? {};
    const hashOk = kind === "asset" ? hash === undefined || LOAD_HASH.test(hash) : hash === undefined || LOAD_TOKEN.test(hash);
    const valid = (kind === "asset" || kind === "card") && LOAD_ID.test(id ?? "") && hashOk && (artifact === undefined || LOAD_TOKEN.test(artifact));
    const expression = valid ? this.#loadCode?.({ kind, id, hash, artifact }) ?? null : null;
    if (typeof expression !== "string") {
      await this.#sendResponse(executionContextId, { id: request.id, ok: false, error: sanitizeRpcError(new RpcBridgeError("RPC_LOAD_UNAVAILABLE", "请求的页面代码不可用")) });
      return;
    }
    try {
      const evaluation = await this.#connection.send("Runtime.evaluate", {
        expression, contextId: executionContextId, returnByValue: true, awaitPromise: false, userGesture: false
      });
      if (evaluation?.exceptionDetails) throw new RpcBridgeError("RPC_LOAD_FAILED", "页面代码执行失败");
      // 执行了不等于登记成功：代码没调用登记函数（missing）或模块不合格（invalid）都按加载失败回复，页面据此放重试占位。
      const status = evaluation?.result?.value?.status ?? null;
      if (!LOADED_STATUSES.has(status)) throw new RpcBridgeError("RPC_LOAD_FAILED", "页面代码没有登记");
      await this.#sendResponse(executionContextId, { id: request.id, ok: true, result: { loaded: true, status } });
    } catch (error) {
      await this.#sendResponse(executionContextId, { id: request.id, ok: false, error: sanitizeRpcError(error) });
    }
  }

  async #handleCancellation(executionContextId, request) {
    const targetRequestId = request.params.requestId;
    let cancelled = false;

    if (isRequestId(targetRequestId)) {
      const entry = this.#pending.get(requestKey(executionContextId, targetRequestId));
      if (entry && entry.cardId === request.cardId && entry.generation === request.generation && !entry.controller.signal.aborted) {
        cancelled = true;
        entry.controller.abort(new RpcBridgeError("RPC_CANCELLED", "RPC 请求已取消"));
      }
    }

    await this.#sendResponse(executionContextId, {
      id: request.id,
      ok: true,
      result: { cancelled }
    });
  }

  #abortContext(executionContextId, reason) {
    if (!Number.isInteger(executionContextId)) return;
    this.#verifiedContexts.delete(executionContextId);
    for (const entry of this.#pending.values()) {
      if (entry.executionContextId !== executionContextId) continue;
      entry.canReply = false;
      entry.controller.abort(reason);
    }
    this.#contexts.delete(executionContextId);
    for (const [key, value] of this.#generations) if (value.executionContextId === executionContextId) this.#generations.delete(key);
    if (this.#disposeContext) Promise.resolve().then(() => this.#disposeContext(this.#targetId, executionContextId)).catch(error => {
      this.#warn(`[agent-companion] 清理 renderer 上下文失败：${sanitizeRpcError(error).message}`);
    });
  }

  #abortAll(reason) {
    for (const entry of this.#pending.values()) {
      entry.canReply = false;
      entry.controller.abort(reason);
    }
  }

  #disposeTargetOnce() {
    if (this.#targetDisposed || !this.#disposeTarget || this.#targetId === null) return;
    this.#targetDisposed = true;
    Promise.resolve()
      .then(() => this.#disposeTarget(this.#targetId))
      .catch((error) => {
        this.#warn(`[agent-companion] 清理 renderer ${this.#targetId} 失败：${sanitizeRpcError(error).message}`);
      });
  }

  async #sendResponse(executionContextId, response) {
    // 响应作为 CDP 调用参数传入，绝不拼进 JavaScript 源码。Runtime.evaluate 会让 V8
    // 为每个不同的大响应创建匿名脚本，视频 Base64 因此在 ScriptStore 中长期滞留。
    const evaluation = await this.#connection.send("Runtime.callFunctionOn", {
      // 只投递给平台运行时的公共入口；旧版页面会被注入器按产物身份整体换掉，不再兼容早期卡片自带的回调。
      functionDeclaration: `function(response) { const sink = globalThis[${JSON.stringify(this.#bridgeKey)}]?.runtime; if (typeof sink?.receiveRpc !== "function") return false; sink.receiveRpc(response); return true; }`,
      executionContextId,
      arguments: [{ value: response }],
      awaitPromise: false,
      returnByValue: true,
      userGesture: false
    });

    if (evaluation?.exceptionDetails || evaluation?.result?.value !== true) {
      throw new RpcBridgeError("RPC_DELIVERY_FAILED", "RPC 响应无法投递到 Renderer", { retryable: true });
    }
    this.#deliveryCount += 1;
  }

  #warn(message) {
    Promise.resolve().then(() => this.#logger.warn?.(message)).catch(() => {});
  }

  #recordRendererGarbage(serializedLength) {
    if (!Number.isSafeInteger(serializedLength) || serializedLength <= 0) return;
    this.#rendererGarbageBytes += serializedLength;
    this.#scheduleRendererGc();
  }

  #scheduleRendererGc() {
    if (
      this.#rendererGarbageBytes < this.#rendererGcThresholdBytes
      || this.#rendererGcTimer !== null
      || this.#rendererGcInFlight
      || !this.#attached
    ) return;
    this.#rendererGarbageBytes = 0;
    this.#rendererGcTimer = setTimeout(() => {
      this.#rendererGcTimer = null;
      if (!this.#attached || this.#rendererGcInFlight) return;
      this.#rendererGcInFlight = true;
      void this.#connection.send("HeapProfiler.collectGarbage").catch((error) => {
        if (this.#attached) {
          this.#warn(`[agent-companion] Renderer 媒体内存回收失败：${sanitizeRpcError(error).message}`);
        }
      }).finally(() => {
        this.#rendererGcInFlight = false;
        this.#scheduleRendererGc();
      });
    }, 0);
    this.#rendererGcTimer.unref?.();
  }
}
