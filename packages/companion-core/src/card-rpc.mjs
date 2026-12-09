// 卡片的 rpc：与 src/renderer/platform/rpc-client.mjs 的 scoped() 同形，单独成文件便于在 Node 里测试
// （不引入任何 DOM / 卡片界面代码）。
//
// - call(method, params) 返回 Promise；call.request 返回 { id, promise, cancel }；call.cancel(id) 取消。
// - 每个请求带一个自己的 AbortSignal 交给 transport：取消、超时或卡片卸载时中止，transport 据此通知
//   后台中止这一个请求（media.cancel），而不是只丢掉本地 Promise、让后台继续占着 FFmpeg / 连接。
// - cleanup 方法（playback.stop）与原平台一致：卡片卸载后仍然发出，让后台停掉这张卡片开的播放。

const DEFAULT_TIMEOUT_MS = 70_000;

function rpcError(code, message, retryable = false) {
  return Object.assign(new Error(message), { code, retryable });
}

/** 渲染层的方法名可能带卡片前缀（如 emby.home.get），也可能不带（home.get）；统一去掉卡片前缀。 */
export function bareOperation(cardId, method) {
  const name = String(method ?? "");
  return name.startsWith(`${cardId}.`) ? name.slice(cardId.length + 1) : name;
}

/**
 * transport({ operation, params, binary, signal }) → Promise<result>
 * binary / cleanup：返回字节的方法与卡片卸载后仍要发出的清理方法（Set，裸方法名）。
 */
export function createCardRpc({ cardId, transport, signal, timeoutMs = DEFAULT_TIMEOUT_MS, binary = new Set(), cleanup = new Set() }) {
  const pending = new Map();
  let sequence = 0;
  function request(method, params = {}, options = {}) {
    const id = `${cardId}-${++sequence}`;
    const operation = bareOperation(cardId, method);
    const isCleanup = cleanup.has(operation);
    const controller = new AbortController();
    let abortRequest = () => {};
    const promise = new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      // 清理方法不受卡片卸载的 signal 影响，只受调用方自己的 signal 与超时约束。
      const signals = [...new Set([isCleanup ? null : signal, options.signal].filter(Boolean))];
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        pending.delete(id);
        if (timer) clearTimeout(timer);
        for (const item of signals) item.removeEventListener("abort", abort);
        if (error) {
          // 没拿到结果就结束（取消、超时、卡片卸载）：通知 transport 中止后台的这一个请求。
          if (!controller.signal.aborted) controller.abort(error);
          reject(error);
        } else {
          resolve(value);
        }
      };
      const abort = () => finish(rpcError("ABORTED", "请求已取消"));
      abortRequest = abort;
      if (signals.some((item) => item.aborted)) { finish(rpcError("ABORTED", "卡片已卸载")); return; }
      pending.set(id, abort);
      for (const item of signals) item.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => finish(rpcError("RPC_TIMEOUT", `${method} 请求超时`, true)), options.timeoutMs ?? timeoutMs);
      let sent;
      try {
        sent = transport({ operation, params: params ?? {}, binary: binary.has(operation), signal: controller.signal });
      } catch (error) {
        finish(error);
        return;
      }
      Promise.resolve(sent).then((value) => finish(null, value), (error) => finish(error));
    });
    return { id, promise, cancel: () => abortRequest() };
  }
  const call = (method, params, options) => request(method, params, options).promise;
  call.request = request;
  call.cancel = (id) => pending.get(id)?.();
  return call;
}
