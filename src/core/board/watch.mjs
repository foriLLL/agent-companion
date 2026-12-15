import { watch as fsWatch } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname } from "node:path";

/**
 * 每个宿主唯一的看板变化中心（BoardWatchHub）。只在有人等待时工作，CLI 这类一次性调用零开销：
 * - 看板目录 fs.watch（按文件名过滤，兼容原子 rename），事件 30ms 合并后复核：
 *   即使 mtime / size 看起来没变也重新读 revision；
 * - 1.5 秒一次轻量 stat 兜底（事件丢失、网络盘、休眠恢复）；
 * - 有人等待时按 sessionPollMs 轮询会话数据源的变化指纹（由控制面提供）；
 * - 本进程内的写入直接 bump。
 * 每次检测到变化 viewSeq + 1；epoch 是本运行时代次，页面据 (epoch, viewSeq) 丢弃乱序迟到的旧视图。
 */
export function createBoardWatchHub({
  store,
  readSessionsStamp = async () => "",
  watchImpl = fsWatch,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  debounceMs = 30,
  statIntervalMs = 1500,
  sessionPollMs = 400,
  logger = console
}) {
  const epoch = randomUUID().slice(0, 8);
  const names = new Set([basename(store.paths.board), basename(store.paths.legacy)]);
  const waiters = new Set();
  const stamps = new Map();
  let viewSeq = 0;
  let watcher = null;
  let debounce = null;
  let statTimer = null;
  let sessionTimer = null;
  let boardStamp = null;
  let boardRevision = null;
  let sessionStamp = null;
  let checking = null;
  let disposed = false;

  function notify(reason) {
    viewSeq += 1;
    for (const waiter of [...waiters]) waiter.resolve({ changed: true, reason });
  }

  async function readBoardMarks() {
    const stamp = await store.stamp();
    let revision = boardRevision;
    try { revision = (await store.read()).revision; } catch { revision = null; }
    return { stamp, revision };
  }

  // 复核看板文件：身份戳或 revision 任一变化都算变化（事件可能先于内容落盘，也可能 mtime 粒度太粗）。
  function checkBoard(reason) {
    checking ??= readBoardMarks().then(({ stamp, revision }) => {
      const changed = boardStamp !== null && (stamp !== boardStamp || revision !== boardRevision);
      boardStamp = stamp;
      boardRevision = revision;
      if (changed) notify(reason);
    }).catch((error) => logger.warn?.(`[agent-companion] 看板复核失败：${error?.message ?? error}`))
      .finally(() => { checking = null; });
    return checking;
  }

  async function checkSessions() {
    let stamp;
    try { stamp = await readSessionsStamp(); } catch { return; }
    if (sessionStamp !== null && stamp !== sessionStamp) {
      sessionStamp = stamp;
      notify("sessions");
    } else sessionStamp = stamp;
  }

  function scheduleStat() {
    if (disposed || waiters.size === 0) return;
    statTimer = setTimer(() => { statTimer = null; void checkBoard("stat").finally(scheduleStat); }, statIntervalMs);
    statTimer?.unref?.();
  }

  function scheduleSessions() {
    if (disposed || waiters.size === 0) return;
    sessionTimer = setTimer(() => { sessionTimer = null; void checkSessions().finally(scheduleSessions); }, sessionPollMs);
    sessionTimer?.unref?.();
  }

  function start() {
    try {
      watcher = watchImpl(dirname(store.paths.board), { persistent: false }, (_event, filename) => {
        if (filename && !names.has(String(filename))) return;
        clearTimer(debounce);
        debounce = setTimer(() => { debounce = null; void checkBoard("event"); }, debounceMs);
      });
      watcher.on?.("error", () => { watcher?.close(); watcher = null; });
    } catch {
      // 目录还不存在或平台不支持：只靠 stat 兜底。
      watcher = null;
    }
    void Promise.all([checkBoard("baseline"), checkSessions()]);
    scheduleStat();
    scheduleSessions();
  }

  function stop() {
    watcher?.close();
    watcher = null;
    for (const timer of [debounce, statTimer, sessionTimer]) clearTimer(timer);
    debounce = statTimer = sessionTimer = null;
    boardStamp = boardRevision = sessionStamp = null;
  }

  /** 等到下一次变化或超时；返回 { changed, reason }。中止时 reject。 */
  function wait({ waitMs, signal } = {}) {
    if (disposed) return Promise.resolve({ changed: false, reason: "disposed" });
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve(value) { cleanup(); resolve(value); },
        reject(error) { cleanup(); reject(error); }
      };
      const timer = setTimer(() => waiter.resolve({ changed: false, reason: "timeout" }), Math.max(0, waitMs ?? 0));
      const onAbort = () => waiter.reject(signal.reason);
      function cleanup() {
        clearTimer(timer);
        signal?.removeEventListener("abort", onAbort);
        waiters.delete(waiter);
        if (waiters.size === 0) stop();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      const first = waiters.size === 0;
      waiters.add(waiter);
      if (first) start();
    });
  }

  /**
   * 按 key 共享的轻量戳轮询（例如悬停中的 Trace）：同一个 key 的多个等待者共用一个定时器与同一次读取。
   * 戳变化或超时时返回。
   */
  function waitStamp(key, readStamp, { waitMs, signal, intervalMs = 300 } = {}) {
    signal?.throwIfAborted();
    let entry = stamps.get(key);
    if (!entry) {
      entry = { waiters: new Set(), timer: null, stamp: null };
      stamps.set(key, entry);
      const tick = async () => {
        entry.timer = null;
        let next;
        try { next = await readStamp(); } catch { next = entry.stamp; }
        if (entry.stamp !== null && next !== entry.stamp) for (const waiter of [...entry.waiters]) waiter.resolve(true);
        entry.stamp = next;
        if (entry.waiters.size > 0 && !disposed) { entry.timer = setTimer(tick, intervalMs); entry.timer?.unref?.(); }
      };
      void tick();
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve(changed) { cleanup(); resolve(changed); },
        reject(error) { cleanup(); reject(error); }
      };
      const timer = setTimer(() => waiter.resolve(false), Math.max(0, waitMs ?? 0));
      const onAbort = () => waiter.reject(signal.reason);
      function cleanup() {
        clearTimer(timer);
        signal?.removeEventListener("abort", onAbort);
        entry.waiters.delete(waiter);
        if (entry.waiters.size === 0) {
          clearTimer(entry.timer);
          stamps.delete(key);
        }
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      entry.waiters.add(waiter);
    });
  }

  return {
    epoch,
    get viewSeq() { return viewSeq; },
    get waiting() { return waiters.size; },
    /** 本进程内的看板写入：立即唤醒等待者，并把基线更新到写入后的文件。 */
    bump(reason = "local") {
      boardStamp = null;
      notify(reason);
      if (waiters.size > 0) void checkBoard("baseline");
    },
    wait,
    waitStamp,
    dispose() {
      disposed = true;
      for (const waiter of [...waiters]) waiter.resolve({ changed: false, reason: "disposed" });
      for (const entry of stamps.values()) for (const waiter of [...entry.waiters]) waiter.resolve(false);
      stop();
    }
  };
}
