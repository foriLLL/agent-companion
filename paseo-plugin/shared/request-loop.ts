// 客户端的「带 requestId 轮询」：Paseo 插件 RPC 在 daemon 侧 30 秒超时，慢请求（首片、seek 后的分片、
// playback.open）由后台每次最多等 MEDIA_WAIT_MS 后回 pending，这里带同一个 requestId 再取，直到拿到结果。
// 取消（signal 中止）时立即结束本地等待，并调 cancel 让后台中止这一个请求。
// 纯逻辑，不依赖 React / DOM，可在 Node 里测试。

export interface RequestLoopOptions<Reply> {
  /** 带 requestId 发一次请求。 */
  send(requestId: string): Promise<Reply>;
  /** 回包是否是「还没完成」。 */
  isPending(reply: Reply): boolean;
  /** 通知后台中止这个请求（尽力而为，失败忽略）。 */
  cancel(requestId: string): Promise<unknown>;
  signal?: AbortSignal;
  requestId?: string;
  /** 连续 pending 的上限，防止后台异常时无限轮询（默认 30 次，约 10 分钟）。 */
  maxPolls?: number;
}

let sequence = 0;

/** requestId：只含字母、数字、下划线、连字符，满足后台的校验。不依赖 crypto（Hermes 上不一定有）。 */
export function createRequestId(random: () => number = Math.random, now: () => number = Date.now): string {
  sequence = (sequence + 1) % 36 ** 4;
  const noise = Math.floor(random() * 36 ** 6).toString(36).padStart(6, "0");
  return `r${now().toString(36)}${sequence.toString(36)}${noise}`;
}

function abortError(signal: AbortSignal): unknown {
  const reason = (signal as AbortSignal & { reason?: unknown }).reason;
  return reason ?? Object.assign(new Error("请求已取消"), { code: "ABORTED", retryable: false });
}

export async function requestWithPolling<Reply>(options: RequestLoopOptions<Reply>): Promise<Reply> {
  const { signal } = options;
  const requestId = options.requestId ?? createRequestId();
  const maxPolls = options.maxPolls ?? 30;
  if (signal?.aborted) throw abortError(signal);

  let onAbort: (() => void) | null = null;
  const aborted = new Promise<never>((_resolve, reject) => {
    if (!signal) return;
    onAbort = () => {
      options.cancel(requestId).catch(() => undefined);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  // 没有 signal 时这个 Promise 永不结束；有 signal 但从未中止时也不能留下未处理的拒绝。
  aborted.catch(() => undefined);
  try {
    for (let poll = 0; ; poll += 1) {
      let reply: Reply;
      try {
        reply = await Promise.race([options.send(requestId), aborted]);
      } catch (error) {
        // 传输本身失败（断线、宿主超时）：后台的请求可能还在跑或已经完成，尽力让它中止并回收产生的资源。
        // signal 中止的情况已经在 onAbort 里发过 cancel。
        if (!signal?.aborted) options.cancel(requestId).catch(() => undefined);
        throw error;
      }
      if (!options.isPending(reply)) return reply;
      if (poll + 1 >= maxPolls) {
        options.cancel(requestId).catch(() => undefined);
        throw Object.assign(new Error("请求等待过久"), { code: "RPC_TIMEOUT", retryable: true });
      }
    }
  } finally {
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}
