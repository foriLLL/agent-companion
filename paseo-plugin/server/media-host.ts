import { type AttentionEvent, MEDIA_WAIT_MS, type MediaCallInput, type MediaCardId, type RpcErrorPayload } from "../shared/contracts.ts";
import { encodeEnvelope, envelopeFromResult } from "../shared/envelope.ts";

// 媒体卡片（红果、Emby）的后台调度：沿用 Codex 注入版的卡片服务契约
// （createService() → { methods, disposeTarget, dispose }），把 Paseo 的插件 RPC / 订阅接到上面。
//
// - 每个打开的面板有一个 targetId，持有一条 media.session 订阅；RPC 必须带着已登记的 targetId，
//   卡片服务按它归属播放会话（Emby 还校验 playbackId 归属）。
// - 订阅中止（面板关闭、断线、插件停止）后等一个宽限期再 disposeTarget：短暂断线重连时播放不中断；
//   宽限期内同一 targetId 重新订阅即取消回收。面板正常卸载会调 media.release 立即回收。
//   每次新建 target 记录都换一个 session 标识，随 ready 推给客户端：过了宽限期才重连时客户端看到
//   新的 session，就重新挂载卡片，不再拿已经回收的 playbackId 请求。
// - 带 requestId 的请求各有自己的 AbortController（挂在 target 的 signal 下）：media.cancel 只中止这一个；
//   每次 RPC 最多等 waitMs（低于 daemon 的 30 秒超时），没完成就回 pending，客户端带同一个 requestId 再取。
// - 卡片在设置里关闭时，该卡片的所有会话与服务一并回收；插件停止时全部回收（FFmpeg 进程与临时目录
//   由卡片服务的 dispose / disposeTarget 结束和删除）。

export interface CardServiceContext {
  targetId: string;
  signal: AbortSignal;
  binaryResponse: boolean;
}

export interface CardService {
  readonly methods: Readonly<Record<string, (params: unknown, context: CardServiceContext) => Promise<unknown>>>;
  disposeTarget?(targetId: string): unknown;
  dispose?(): unknown;
}

export type SessionEvent = { type: "ready"; session: string } | { type: "attention"; event: AttentionEvent };
export type SessionPush = (event: SessionEvent) => Promise<void> | void;

export interface TimerApi {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface MediaHostOptions {
  createService(card: MediaCardId): CardService;
  isEnabled(card: MediaCardId): boolean;
  sanitizeError?(error: unknown): RpcErrorPayload;
  graceMs?: number;
  /** 带 requestId 的请求每次 RPC 最多等多久。 */
  waitMs?: number;
  /** 客户端多久没来取结果就视为放弃，中止并丢弃这个请求。 */
  abandonMs?: number;
  timers?: TimerApi;
  log?(message: string): void;
  createSessionId?(): string;
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };

interface RequestRecord {
  operation: string;
  binary: boolean;
  controller: AbortController;
  outcome: Promise<Outcome>;
  abandonTimer: unknown;
}

interface TargetRecord {
  card: MediaCardId;
  session: string;
  controller: AbortController;
  pushes: Set<SessionPush>;
  graceTimer: unknown;
  requests: Map<string, RequestRecord>;
}

export type JsonReply = { ok: true; result: unknown } | { ok: false; error: RpcErrorPayload } | { pending: true };

export class MediaHostError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "MediaHostError";
    this.code = code;
    this.retryable = retryable;
  }
}

const DEFAULT_GRACE_MS = 15_000;
const PENDING = Symbol("pending");

const defaultTimers: TimerApi = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function defaultSessionId(): string {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/** react-native 的全局类型里 AbortController.abort 没有 reason 参数；Node 运行时支持。 */
function abortWith(controller: AbortController, reason: unknown): void {
  (controller as { abort(reason?: unknown): void }).abort(reason);
}

function reasonOf(signal: AbortSignal): unknown {
  return (signal as { reason?: unknown }).reason;
}

export function defaultSanitizeError(error: unknown): RpcErrorPayload {
  const value = error as { code?: unknown; message?: unknown; retryable?: unknown } | null;
  const rawCode = typeof value?.code === "string" ? value.code : "RPC_ERROR";
  const code = /^[A-Z][A-Z0-9_.-]{0,63}$/.test(rawCode) ? rawCode : "RPC_ERROR";
  const message = typeof value?.message === "string" && value.message ? value.message : "请求失败";
  return {
    code,
    message: message
      .replace(/(authorization\s*:\s*bearer\s+)[^\s,;]+/gi, "$1[REDACTED]")
      .replace(/((?:x-emby-token|access[_-]?token|api[_-]?key)\s*[=:]\s*["']?)[^\s,"'&;]+/gi, "$1[REDACTED]")
      .replace(/(token\s*=\s*["']?)[^\s,"'&;]+/gi, "$1[REDACTED]")
      .slice(0, 500),
    retryable: value?.retryable === true,
  };
}

export class MediaHost {
  readonly #options: MediaHostOptions;
  readonly #services = new Map<MediaCardId, CardService>();
  readonly #targets = new Map<string, TargetRecord>();
  readonly #timers: TimerApi;
  readonly #graceMs: number;
  readonly #waitMs: number;
  readonly #abandonMs: number;
  #disposed = false;

  constructor(options: MediaHostOptions) {
    this.#options = options;
    this.#timers = options.timers ?? defaultTimers;
    this.#graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    this.#waitMs = options.waitMs ?? MEDIA_WAIT_MS;
    this.#abandonMs = options.abandonMs ?? this.#waitMs * 2 + 5_000;
  }

  get activeSessions(): number {
    return this.#targets.size;
  }

  hasTarget(targetId: string): boolean {
    return this.#targets.has(targetId);
  }

  /** 正在进行（或已完成、等客户端来取）的带 requestId 的请求数。 */
  pendingRequests(targetId: string): number {
    return this.#targets.get(targetId)?.requests.size ?? 0;
  }

  /** media.session 订阅：登记 targetId，signal 中止后进入宽限回收。 */
  async openSession(card: MediaCardId, targetId: string, signal: AbortSignal, push: SessionPush): Promise<void> {
    this.#assertUsable(card);
    let record = this.#targets.get(targetId);
    if (record && record.card !== card) throw new MediaHostError("TARGET_CONFLICT", "面板标识已被另一张卡片使用");
    if (!record) {
      record = {
        card,
        session: (this.#options.createSessionId ?? defaultSessionId)(),
        controller: new AbortController(),
        pushes: new Set(),
        graceTimer: null,
        requests: new Map(),
      };
      this.#targets.set(targetId, record);
    }
    if (record.graceTimer !== null) {
      this.#timers.clearTimeout(record.graceTimer);
      record.graceTimer = null;
    }
    const current = record;
    current.pushes.add(push);
    const detach = () => this.#detach(targetId, current, push);
    if (signal.aborted) {
      detach();
      return;
    }
    signal.addEventListener("abort", detach, { once: true });
    await push({ type: "ready", session: current.session });
  }

  #detach(targetId: string, record: TargetRecord, push: SessionPush): void {
    record.pushes.delete(push);
    if (record.pushes.size > 0 || this.#targets.get(targetId) !== record || record.graceTimer !== null) return;
    record.graceTimer = this.#timers.setTimeout(() => {
      record.graceTimer = null;
      if (this.#targets.get(targetId) === record && record.pushes.size === 0) void this.#disposeTarget(targetId, record);
    }, this.#graceMs);
  }

  /** media.release：立即回收面板的会话（只能释放自己卡片的 targetId）。 */
  async release(card: MediaCardId, targetId: string): Promise<boolean> {
    const record = this.#targets.get(targetId);
    if (!record || record.card !== card) return false;
    await this.#disposeTarget(targetId, record);
    return true;
  }

  /** media.cancel：中止一个带 requestId 的请求。 */
  cancel(card: MediaCardId, targetId: string, requestId: string): boolean {
    const record = this.#targets.get(targetId);
    const request = record && record.card === card ? record.requests.get(requestId) : undefined;
    if (!record || !request) return false;
    this.#dropRequest(record, requestId, request, new MediaHostError("ABORTED", "请求已取消"));
    return true;
  }

  #dropRequest(record: TargetRecord, requestId: string, request: RequestRecord, reason?: unknown): void {
    if (record.requests.get(requestId) === request) record.requests.delete(requestId);
    if (request.abandonTimer !== null) this.#timers.clearTimeout(request.abandonTimer);
    request.abandonTimer = null;
    if (reason !== undefined && !request.controller.signal.aborted) abortWith(request.controller, reason);
  }

  /** 从登记表里摘下 target 并中止它的请求（同步完成），返回当时负责它的服务。 */
  #detachTarget(targetId: string, record: TargetRecord): CardService | undefined {
    if (this.#targets.get(targetId) !== record) return undefined;
    this.#targets.delete(targetId);
    if (record.graceTimer !== null) this.#timers.clearTimeout(record.graceTimer);
    record.graceTimer = null;
    record.pushes.clear();
    const reason = new MediaHostError("TARGET_CLOSED", "播放面板已关闭");
    for (const [requestId, request] of [...record.requests]) this.#dropRequest(record, requestId, request, reason);
    abortWith(record.controller, reason);
    return this.#services.get(record.card);
  }

  async #disposeTarget(targetId: string, record: TargetRecord): Promise<void> {
    if (this.#targets.get(targetId) !== record) return;
    const service = this.#detachTarget(targetId, record);
    await this.#disposeServiceTarget(record.card, service, targetId);
  }

  async #disposeServiceTarget(card: MediaCardId, service: CardService | undefined, targetId: string): Promise<void> {
    try {
      await service?.disposeTarget?.(targetId);
    } catch (error) {
      this.#options.log?.(`[agent-companion] ${card} 会话清理失败：${defaultSanitizeError(error).code}`);
    }
  }

  #assertUsable(card: MediaCardId): void {
    if (this.#disposed) throw new MediaHostError("RPC_UNAVAILABLE", "插件正在停止", true);
    if (!this.#options.isEnabled(card)) throw new MediaHostError("CARD_DISABLED", "这张卡片已在 Agent Companion 设置里关闭");
  }

  #service(card: MediaCardId): CardService {
    let service = this.#services.get(card);
    if (!service) {
      service = this.#options.createService(card);
      this.#services.set(card, service);
    }
    return service;
  }

  #target(input: MediaCallInput): TargetRecord {
    this.#assertUsable(input.card);
    const record = this.#targets.get(input.targetId);
    if (!record || record.card !== input.card) {
      throw new MediaHostError("SESSION_NOT_FOUND", "播放面板的后台会话已失效，请重新打开面板", true);
    }
    return record;
  }

  async #invoke(input: MediaCallInput, binaryResponse: boolean, signal: AbortSignal): Promise<unknown> {
    const service = this.#service(input.card);
    const method = Object.hasOwn(service.methods, input.operation) ? service.methods[input.operation] : undefined;
    if (typeof method !== "function") throw new MediaHostError("RPC_METHOD_NOT_FOUND", `未知方法：${input.card}.${input.operation}`);
    if (signal.aborted) throw reasonOf(signal) ?? new MediaHostError("TARGET_CLOSED", "播放面板已关闭", true);
    return method(input.params ?? {}, { targetId: input.targetId, signal, binaryResponse });
  }

  /** 执行一次调用：没有 requestId 时直接等结果；有 requestId 时最多等 waitMs，超时回 PENDING。 */
  async #execute(input: MediaCallInput, binary: boolean): Promise<Outcome | typeof PENDING> {
    let record: TargetRecord;
    try {
      record = this.#target(input);
    } catch (error) {
      return { ok: false, error };
    }
    const requestId = input.requestId;
    if (!requestId) {
      try {
        return { ok: true, value: await this.#invoke(input, binary, record.controller.signal) };
      } catch (error) {
        return { ok: false, error };
      }
    }
    let request = record.requests.get(requestId);
    if (request && (request.operation !== input.operation || request.binary !== binary)) {
      return { ok: false, error: new MediaHostError("REQUEST_CONFLICT", "请求标识已被另一个请求使用") };
    }
    if (!request) {
      const controller = new AbortController();
      const parent = record.controller.signal;
      if (parent.aborted) abortWith(controller, reasonOf(parent));
      else parent.addEventListener("abort", () => abortWith(controller, reasonOf(parent)), { once: true });
      const created: RequestRecord = {
        operation: input.operation,
        binary,
        controller,
        abandonTimer: null,
        outcome: Promise.resolve()
          .then(() => this.#invoke(input, binary, controller.signal))
          .then((value): Outcome => ({ ok: true, value }), (error: unknown): Outcome => ({ ok: false, error })),
      };
      request = created;
      record.requests.set(requestId, created);
    }
    const current = request;
    // 客户端还在取：重置「放弃」计时。
    if (current.abandonTimer !== null) this.#timers.clearTimeout(current.abandonTimer);
    current.abandonTimer = null;
    let waitTimer: unknown = null;
    const settled = await Promise.race([
      current.outcome,
      new Promise<typeof PENDING>((resolve) => {
        waitTimer = this.#timers.setTimeout(() => resolve(PENDING), this.#waitMs);
      }),
    ]);
    if (waitTimer !== null) this.#timers.clearTimeout(waitTimer);
    if (settled === PENDING) {
      if (record.requests.get(requestId) === current) {
        current.abandonTimer = this.#timers.setTimeout(() => {
          this.#dropRequest(record, requestId, current, new MediaHostError("ABORTED", "客户端不再等待这个请求"));
        }, this.#abandonMs);
      }
      return PENDING;
    }
    this.#dropRequest(record, requestId, current);
    return settled;
  }

  /** media.call：JSON 方法，错误带 code / retryable 回传。 */
  async callJson(input: MediaCallInput): Promise<JsonReply> {
    const outcome = await this.#execute(input, false);
    if (outcome === PENDING) return { pending: true };
    if (outcome.ok) return { ok: true, result: outcome.value ?? null };
    return { ok: false, error: this.#sanitize(outcome.error) };
  }

  /** media.bytes：返回字节的方法，结果与错误都装进二进制信封。 */
  async callBytes(input: MediaCallInput): Promise<Uint8Array> {
    const outcome = await this.#execute(input, true);
    if (outcome === PENDING) return encodeEnvelope({ pending: true });
    if (!outcome.ok) return encodeEnvelope({ error: this.#sanitize(outcome.error) });
    try {
      return envelopeFromResult(outcome.value);
    } catch (error) {
      return encodeEnvelope({ error: this.#sanitize(error) });
    }
  }

  #sanitize(error: unknown): RpcErrorPayload {
    const reason = error instanceof Error && error.name === "AbortError" && (error as { cause?: unknown }).cause
      ? (error as { cause?: unknown }).cause
      : error;
    return (this.#options.sanitizeError ?? defaultSanitizeError)(reason);
  }

  /** 把提醒推给所有打开的播放面板；返回推送到的面板数。 */
  broadcast(event: AttentionEvent): number {
    let delivered = 0;
    for (const record of this.#targets.values()) {
      for (const push of record.pushes) {
        delivered += 1;
        Promise.resolve()
          .then(() => push({ type: "attention", event }))
          .catch(() => {});
      }
    }
    return delivered;
  }

  /**
   * 设置里关掉某张卡片：结束它的所有会话并释放服务。
   * 先同步摘下旧的 target 与服务，再慢慢清理：清理期间用户重新开启卡片，新面板会拿到新建的服务，
   * 旧清理只作用于摘下来的旧实例。
   */
  async disableCard(card: MediaCardId): Promise<void> {
    const service = this.#services.get(card);
    this.#services.delete(card);
    const targets = [...this.#targets].filter(([, record]) => record.card === card);
    const detached = targets.map(([targetId, record]) => {
      this.#detachTarget(targetId, record);
      return targetId;
    });
    await Promise.allSettled(detached.map((targetId) => this.#disposeServiceTarget(card, service, targetId)));
    try {
      await service?.dispose?.();
    } catch (error) {
      this.#options.log?.(`[agent-companion] ${card} 服务释放失败：${defaultSanitizeError(error).code}`);
    }
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    const services = new Map(this.#services);
    const targets = [...this.#targets].map(([targetId, record]) => {
      const service = this.#detachTarget(targetId, record);
      return { targetId, card: record.card, service };
    });
    this.#services.clear();
    await Promise.allSettled(targets.map(({ targetId, card, service }) => this.#disposeServiceTarget(card, service, targetId)));
    await Promise.allSettled([...services.values()].map(async (service) => service.dispose?.()));
  }
}
