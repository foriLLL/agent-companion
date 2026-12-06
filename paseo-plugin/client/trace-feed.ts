// 任务看板悬停 Trace 的数据源：按需订阅单个 Agent 的 timeline，给原版卡片的 rpc("trace", { threadId, since, waitMs }) 长轮询。
// 纯逻辑，不碰 DOM：只用插件客户端的 paseo.agents.ref(id).timeline（refetch + subscribe），远程 host 同样可用，不读本机文件。
//
// - 只在卡片真的来要某个 Agent 的 Trace 时才订阅它的 timeline：先 subscribe（攒下实时事件）、等 ready 再 refetch 最近几回合，
//   历史之后的实时事件按 seq 去重接上；断线重连（subscription_restored）或 epoch 替换时重新读历史，已经实时看到的精确时刻保留；
// - 没有请求在等（浮层关了、切到别的任务）超过 lingerMs 就退订；同时最多留 MAX_IDLE_FEEDS 个空闲订阅；
// - dispose()（看板卸载、换 host、插件停止）立即退订全部，正在等的请求以 CARD_DISABLED 结束；
// - 长轮询：since 为空或与当前签名不同立即返回；相同时等到内容变化（最多每 throttleMs 唤醒一次）、超时或取消。
import {
  type StreamEventLike,
  type TimelineEntryLike,
  type TraceAgentLike,
  type TraceData,
  TraceRecorder,
  traceSignature,
} from "./timeline-trace.ts";

/** 定时器句柄（写成别名：client/ 的 DOM 审计会把小写泛型参数当成 HTML 标签）。 */
type SetTimeoutFn = typeof setTimeout;
type Timer = ReturnType<SetTimeoutFn>;
type Outcome = unknown;

export const TRACE_LINGER_MS = 10_000;
export const TRACE_THROTTLE_MS = 800;
export const TRACE_HISTORY_LIMIT = 400;
export const TRACE_WAIT_MAX_MS = 60_000;
/** 没有请求在等的订阅最多留这么多个（快速划过一串任务时不越攒越多）。 */
export const MAX_IDLE_FEEDS = 2;
/** 记下实时看到的 seq → 时刻，重读历史时用作精确起点；只留最近这么多条。 */
const MAX_SEQ_TIMES = 4000;

export interface TimelinePageLike {
  readonly entries?: readonly TimelineEntryLike[] | null;
  readonly agent?: TraceAgentLike | null;
  readonly window?: { readonly maxSeq?: number | null } | null;
  readonly epoch?: string | null;
}

/** timeline.subscribe 的事件：agent_stream 的 payload，或 replacement / subscription_restored / error。 */
export interface TimelineEventLike {
  readonly event?: StreamEventLike | { readonly type: string; readonly error?: unknown } | null;
  readonly timestamp?: string;
  readonly seq?: number;
  readonly epoch?: string;
}

/** 取消订阅函数，带 ready / release（Paseo 的 TimelineSubscription）。 */
export type TimelineSubscriptionLike = (() => unknown) & {
  readonly ready?: PromiseLike<Outcome>;
};

export interface TimelineHandleLike {
  readonly timeline: {
    refetch(options: { direction: "tail"; limit: number; wholeTurns: boolean }): PromiseLike<TimelinePageLike>;
    subscribe(handler: (event: TimelineEventLike) => void): TimelineSubscriptionLike;
  };
}

export interface TraceResponse extends TraceData {
  readonly threadId: string;
  readonly sig: string;
  readonly now: number;
}

export interface TraceFeedsOptions {
  /** paseo.agents.ref(id)（只用 timeline）。 */
  ref(agentId: string): TimelineHandleLike;
  /** 任务数据源里最新的 Agent 快照（状态、是否在等你、lastUsage）；没有时用 refetch 带回来的。 */
  agent?(agentId: string): TraceAgentLike | null | undefined;
  locale?: "zh-CN" | "en";
  onError?(error: unknown): void;
  lingerMs?: number;
  throttleMs?: number;
  historyLimit?: number;
  now?(): number;
}

export interface TraceFeeds {
  request(agentId: string, since: unknown, waitMs: number, signal?: AbortSignal): Promise<TraceResponse>;
  /** Agent 快照变了（状态、审批）：对应的 Trace 重新收尾。 */
  agentChanged(agentId: string): void;
  /** 当前有几个 timeline 订阅（测试与诊断用）。 */
  readonly size: number;
  dispose(): void;
}

function rpcError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

interface Waiter {
  since: string;
  wake(): void;
}

interface Feed {
  readonly agentId: string;
  recorder: TraceRecorder;
  sub: TimelineSubscriptionLike | null;
  /** 读历史期间到达的实时事件，读完按 seq 去重后补上。 */
  buffer: TimelineEventLike[] | null;
  maxSeq: number;
  seqAt: Map<number, number>;
  pageAgent: TraceAgentLike | null;
  ready: Promise<Outcome>;
  failure: unknown;
  loading: boolean;
  dirty: boolean;
  data: TraceData | null;
  sig: string;
  users: number;
  idleSince: number;
  linger: Timer | null;
  flushTimer: Timer | null;
  lastFlush: number;
  waiters: Set<Waiter>;
  closed: boolean;
  generation: number;
}

export function createTraceFeeds(options: TraceFeedsOptions): TraceFeeds {
  const feeds = new Map<string, Feed>();
  const lingerMs = options.lingerMs ?? TRACE_LINGER_MS;
  const throttleMs = options.throttleMs ?? TRACE_THROTTLE_MS;
  const historyLimit = options.historyLimit ?? TRACE_HISTORY_LIMIT;
  const now = options.now ?? Date.now;
  let stopped = false;
  const report = (error: unknown) => {
    try {
      options.onError?.(error);
    } catch {
      // 上报失败不影响 Trace。
    }
  };

  const agentOf = (feed: Feed): TraceAgentLike | null => {
    try {
      return options.agent?.(feed.agentId) ?? feed.pageAgent;
    } catch {
      return feed.pageAgent;
    }
  };

  const current = (feed: Feed): { data: TraceData; sig: string } => {
    if (feed.dirty || !feed.data) {
      feed.data = feed.recorder.build(agentOf(feed), now());
      feed.sig = traceSignature(feed.data);
      feed.dirty = false;
    }
    return { data: feed.data, sig: feed.sig };
  };

  const flush = (feed: Feed) => {
    feed.flushTimer = null;
    feed.lastFlush = now();
    if (feed.closed || feed.waiters.size === 0) return;
    const { sig } = current(feed);
    for (const waiter of [...feed.waiters]) if (waiter.since !== sig) waiter.wake();
  };
  /** 内容可能变了：有请求在等就（节流后）唤醒签名已经不同的那些。 */
  const touch = (feed: Feed) => {
    feed.dirty = true;
    if (feed.closed || feed.waiters.size === 0 || feed.flushTimer) return;
    const wait = Math.max(0, feed.lastFlush + throttleMs - now());
    feed.flushTimer = setTimeout(() => flush(feed), wait);
  };

  const unsubscribe = (feed: Feed) => {
    const sub = feed.sub;
    feed.sub = null;
    if (!sub) return;
    try {
      // 返回的函数本身就是取消订阅（Paseo 的 TimelineSubscription）。
      sub();
    } catch (error) {
      report(error);
    }
  };

  const close = (feed: Feed, reason: Error | null) => {
    if (feed.closed) return;
    feed.closed = true;
    if (feeds.get(feed.agentId) === feed) feeds.delete(feed.agentId);
    if (feed.linger) clearTimeout(feed.linger);
    if (feed.flushTimer) clearTimeout(feed.flushTimer);
    feed.linger = null;
    feed.flushTimer = null;
    unsubscribe(feed);
    feed.buffer = null;
    if (reason) feed.failure = reason;
    for (const waiter of [...feed.waiters]) waiter.wake();
    feed.waiters.clear();
  };

  const applyLive = (feed: Feed, message: TimelineEventLike) => {
    const event = message.event as StreamEventLike | null | undefined;
    if (!event || typeof event.type !== "string") return;
    const at = Date.parse(message.timestamp ?? "");
    const seq = typeof message.seq === "number" && Number.isFinite(message.seq) ? message.seq : null;
    if (seq !== null && Number.isFinite(at) && !feed.seqAt.has(seq)) {
      feed.seqAt.set(seq, at);
      if (feed.seqAt.size > MAX_SEQ_TIMES) feed.seqAt.delete(feed.seqAt.keys().next().value as number);
    }
    // 读历史时已经包含的事件不再重复记。
    if (seq !== null && seq <= feed.maxSeq) return;
    feed.recorder.stream(event, Number.isFinite(at) ? at : now());
    if (seq !== null) feed.maxSeq = Math.max(feed.maxSeq, seq);
    touch(feed);
  };

  /** 读最近几回合的历史，再补上期间攒下的实时事件。重连 / epoch 替换后也走这里（已看到的精确时刻保留）。 */
  const load = (feed: Feed): Promise<Outcome> => {
    const generation = ++feed.generation;
    feed.loading = true;
    feed.buffer = [];
    const run = (async () => {
      if (feed.sub?.ready) await feed.sub.ready;
      const page = await options.ref(feed.agentId).timeline.refetch({ direction: "tail", limit: historyLimit, wholeTurns: true });
      if (feed.closed || generation !== feed.generation) return;
      const entries = Array.isArray(page?.entries) ? page.entries : [];
      const recorder = new TraceRecorder({ locale: options.locale });
      recorder.history(entries, { precise: feed.seqAt });
      feed.recorder = recorder;
      feed.pageAgent = page?.agent ?? feed.pageAgent;
      const windowMax = page?.window?.maxSeq;
      feed.maxSeq = typeof windowMax === "number" && Number.isFinite(windowMax) ? windowMax : entries.reduce((max, entry) => Math.max(max, entry.seqEnd), -1);
      const buffered = feed.buffer ?? [];
      feed.buffer = null;
      feed.loading = false;
      feed.failure = null;
      for (const message of buffered) applyLive(feed, message);
      touch(feed);
    })();
    return run.catch((error: unknown) => {
      if (feed.closed || generation !== feed.generation) return;
      report(error);
      close(feed, Object.assign(error instanceof Error ? error : new Error(String(error)), { code: (error as { code?: unknown })?.code ?? "TRACE_UNAVAILABLE" }));
    });
  };

  const onMessage = (feed: Feed, message: TimelineEventLike) => {
    if (feed.closed || stopped) return;
    const type = (message?.event as { type?: unknown } | null | undefined)?.type;
    if (type === "error") {
      // 订阅出错时 Paseo 已经释放了这个观察：关掉，下一次请求重新订阅。
      close(feed, rpcError("TRACE_UNAVAILABLE", String((message.event as { error?: unknown }).error ?? "timeline subscription failed")));
      return;
    }
    if (type === "subscription_restored" || type === "replacement") {
      // 断线期间可能漏了事件 / 换了 epoch：重新读历史。
      if (type === "replacement") feed.maxSeq = -1;
      feed.ready = load(feed);
      return;
    }
    if (feed.buffer) {
      feed.buffer.push(message);
      return;
    }
    applyLive(feed, message);
  };

  const create = (agentId: string): Feed => {
    const feed: Feed = {
      agentId,
      recorder: new TraceRecorder({ locale: options.locale }),
      sub: null,
      buffer: [],
      maxSeq: -1,
      seqAt: new Map(),
      pageAgent: null,
      ready: Promise.resolve(),
      failure: null,
      loading: true,
      dirty: true,
      data: null,
      sig: "",
      users: 0,
      idleSince: now(),
      linger: null,
      flushTimer: null,
      lastFlush: 0,
      waiters: new Set(),
      closed: false,
      generation: 0,
    };
    feeds.set(agentId, feed);
    try {
      feed.sub = options.ref(agentId).timeline.subscribe((message) => onMessage(feed, message));
      // ready 失败（订阅没建起来）由 load 里的 await 接住。
      void Promise.resolve(feed.sub?.ready).catch(() => undefined);
    } catch (error) {
      report(error);
      close(feed, rpcError("TRACE_UNAVAILABLE", error instanceof Error ? error.message : String(error)));
      return feed;
    }
    feed.ready = load(feed);
    return feed;
  };

  /** 空闲订阅太多时，先退掉闲得最久的。 */
  const trimIdle = () => {
    const idle = [...feeds.values()].filter((feed) => feed.users === 0).sort((a, b) => a.idleSince - b.idleSince);
    while (idle.length > MAX_IDLE_FEEDS) close(idle.shift() as Feed, null);
  };

  const response = (feed: Feed): TraceResponse => {
    const { data, sig } = current(feed);
    return { threadId: feed.agentId, ...data, sig, now: now() };
  };

  const waitChange = (feed: Feed, since: string, waitMs: number, signal?: AbortSignal) =>
    new Promise((resolve: (value?: Outcome) => void, reject: (error: Error) => void) => {
      if (signal?.aborted) {
        reject(rpcError("ABORTED", "请求已取消"));
        return;
      }
      const waiter: Waiter = { since, wake: () => finish(null) };
      const timer = setTimeout(() => finish(null), Math.max(0, Math.min(waitMs, TRACE_WAIT_MAX_MS)));
      const abort = () => finish(rpcError("ABORTED", "请求已取消"));
      function finish(error: Error | null) {
        clearTimeout(timer);
        feed.waiters.delete(waiter);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve();
      }
      feed.waiters.add(waiter);
      signal?.addEventListener("abort", abort, { once: true });
      // 进来之前内容已经变了（例如快照刚更新）：按节流尽快唤醒。
      if (feed.dirty) touch(feed);
    });

  const awaitReady = (feed: Feed, signal?: AbortSignal) =>
    new Promise((resolve: (value?: Outcome) => void, reject: (error: Error) => void) => {
      if (signal?.aborted) {
        reject(rpcError("ABORTED", "请求已取消"));
        return;
      }
      const abort = () => reject(rpcError("ABORTED", "请求已取消"));
      signal?.addEventListener("abort", abort, { once: true });
      const settle = () => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      feed.ready.then(settle, settle);
    });

  async function request(agentId: string, since: unknown, waitMs: number, signal?: AbortSignal): Promise<TraceResponse> {
    if (stopped) throw rpcError("CARD_DISABLED", "任务看板已关闭");
    let feed = feeds.get(agentId);
    if (!feed) {
      feed = create(agentId);
      trimIdle();
    }
    feed.users += 1;
    if (feed.linger) clearTimeout(feed.linger);
    feed.linger = null;
    try {
      // 重连后重读历史期间也等它读完，不返回半份。
      while (feed.loading && !feed.closed) {
        const pending = feed.ready;
        await awaitReady(feed, signal);
        if (feed.ready === pending) break;
      }
      if (feed.closed) throw (feed.failure as Error | null) ?? rpcError("CARD_DISABLED", "任务看板已关闭");
      const sinceSig = typeof since === "string" && since ? since : null;
      if (sinceSig === null || current(feed).sig !== sinceSig || waitMs <= 0) return response(feed);
      await waitChange(feed, sinceSig, waitMs, signal);
      if (feed.closed) throw (feed.failure as Error | null) ?? rpcError("CARD_DISABLED", "任务看板已关闭");
      return response(feed);
    } finally {
      feed.users = Math.max(0, feed.users - 1);
      if (feed.users === 0 && !feed.closed) {
        feed.idleSince = now();
        const idle = feed;
        idle.linger = setTimeout(() => close(idle, null), lingerMs);
        trimIdle();
      }
    }
  }

  return {
    request,
    agentChanged(agentId) {
      const feed = feeds.get(agentId);
      if (feed && !feed.closed) touch(feed);
    },
    get size() {
      return feeds.size;
    },
    dispose() {
      if (stopped) return;
      stopped = true;
      for (const feed of [...feeds.values()]) close(feed, rpcError("CARD_DISABLED", "任务看板已关闭"));
      feeds.clear();
    },
  };
}
