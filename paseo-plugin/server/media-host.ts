import type { AttentionEvent, MediaCallInput, MediaCardId, RpcErrorPayload } from "../shared/contracts.ts";
import { encodeEnvelope, envelopeFromResult } from "../shared/envelope.ts";

// 媒体卡片（红果、Emby）的后台调度：沿用 Codex 注入版的卡片服务契约
// （createService() → { methods, disposeTarget, dispose }），把 Paseo 的插件 RPC / 订阅接到上面。
//
// - 每个打开的面板有一个 targetId，持有一条 media.session 订阅；RPC 必须带着已登记的 targetId，
//   卡片服务按它归属播放会话（Emby 还校验 playbackId 归属）。
// - 订阅中止（面板关闭、断线、插件停止）后等一个宽限期再 disposeTarget：短暂断线重连时播放不中断；
//   宽限期内同一 targetId 重新订阅即取消回收。面板正常卸载会调 media.release 立即回收。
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

export type SessionEvent = { type: "ready" } | { type: "attention"; event: AttentionEvent };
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
  timers?: TimerApi;
  log?(message: string): void;
}

interface TargetRecord {
  card: MediaCardId;
  controller: AbortController;
  pushes: Set<SessionPush>;
  graceTimer: unknown;
}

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

const defaultTimers: TimerApi = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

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
  #disposed = false;

  constructor(options: MediaHostOptions) {
    this.#options = options;
    this.#timers = options.timers ?? defaultTimers;
    this.#graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  }

  get activeSessions(): number {
    return this.#targets.size;
  }

  hasTarget(targetId: string): boolean {
    return this.#targets.has(targetId);
  }

  /** media.session 订阅：登记 targetId，signal 中止后进入宽限回收。 */
  async openSession(card: MediaCardId, targetId: string, signal: AbortSignal, push: SessionPush): Promise<void> {
    this.#assertUsable(card);
    let record = this.#targets.get(targetId);
    if (record && record.card !== card) throw new MediaHostError("TARGET_CONFLICT", "面板标识已被另一张卡片使用");
    if (!record) {
      record = { card, controller: new AbortController(), pushes: new Set(), graceTimer: null };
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
    await push({ type: "ready" });
  }

  #detach(targetId: string, record: TargetRecord, push: SessionPush): void {
    record.pushes.delete(push);
    if (record.pushes.size > 0 || this.#targets.get(targetId) !== record || record.graceTimer !== null) return;
    record.graceTimer = this.#timers.setTimeout(() => {
      record.graceTimer = null;
      if (this.#targets.get(targetId) === record && record.pushes.size === 0) void this.#disposeTarget(targetId, record);
    }, this.#graceMs);
  }

  async release(card: MediaCardId, targetId: string): Promise<boolean> {
    const record = this.#targets.get(targetId);
    if (!record || record.card !== card) return false;
    await this.#disposeTarget(targetId, record);
    return true;
  }

  async #disposeTarget(targetId: string, record: TargetRecord): Promise<void> {
    if (this.#targets.get(targetId) !== record) return;
    this.#targets.delete(targetId);
    if (record.graceTimer !== null) this.#timers.clearTimeout(record.graceTimer);
    record.graceTimer = null;
    record.pushes.clear();
    // react-native 的全局类型里 AbortController.abort 没有 reason 参数；Node 运行时支持。
    (record.controller as { abort(reason?: unknown): void }).abort(new MediaHostError("TARGET_CLOSED", "播放面板已关闭"));
    const service = this.#services.get(record.card);
    try {
      await service?.disposeTarget?.(targetId);
    } catch (error) {
      this.#options.log?.(`[agent-companion] ${record.card} 会话清理失败：${defaultSanitizeError(error).code}`);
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

  async #invoke(input: MediaCallInput, binaryResponse: boolean): Promise<unknown> {
    this.#assertUsable(input.card);
    const record = this.#targets.get(input.targetId);
    if (!record || record.card !== input.card) {
      throw new MediaHostError("SESSION_NOT_FOUND", "播放面板的后台会话已失效，请重新打开面板", true);
    }
    const service = this.#service(input.card);
    const method = Object.hasOwn(service.methods, input.operation) ? service.methods[input.operation] : undefined;
    if (typeof method !== "function") throw new MediaHostError("RPC_METHOD_NOT_FOUND", `未知方法：${input.card}.${input.operation}`);
    if (record.controller.signal.aborted) throw new MediaHostError("TARGET_CLOSED", "播放面板已关闭", true);
    return method(input.params ?? {}, { targetId: input.targetId, signal: record.controller.signal, binaryResponse });
  }

  /** media.call：JSON 方法，错误带 code / retryable 回传。 */
  async callJson(input: MediaCallInput): Promise<{ ok: true; result: unknown } | { ok: false; error: RpcErrorPayload }> {
    try {
      const result = await this.#invoke(input, false);
      return { ok: true, result: result ?? null };
    } catch (error) {
      return { ok: false, error: this.#sanitize(error) };
    }
  }

  /** media.bytes：返回字节的方法，结果与错误都装进二进制信封。 */
  async callBytes(input: MediaCallInput): Promise<Uint8Array> {
    try {
      return envelopeFromResult(await this.#invoke(input, true));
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

  /** 设置里关掉某张卡片：结束它的所有会话并释放服务（下次启用时重新创建）。 */
  async disableCard(card: MediaCardId): Promise<void> {
    const targets = [...this.#targets].filter(([, record]) => record.card === card);
    await Promise.allSettled(targets.map(([targetId, record]) => this.#disposeTarget(targetId, record)));
    const service = this.#services.get(card);
    this.#services.delete(card);
    try {
      await service?.dispose?.();
    } catch (error) {
      this.#options.log?.(`[agent-companion] ${card} 服务释放失败：${defaultSanitizeError(error).code}`);
    }
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    const targets = [...this.#targets];
    await Promise.allSettled(targets.map(([targetId, record]) => this.#disposeTarget(targetId, record)));
    const services = [...this.#services.values()];
    this.#services.clear();
    await Promise.allSettled(services.map(async (service) => service.dispose?.()));
  }
}
