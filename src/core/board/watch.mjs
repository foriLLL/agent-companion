import { watch as fsWatch } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname } from "node:path";

/**
 * 每个宿主唯一的看板变化中心（BoardWatchHub）。只在有人等待时工作，CLI 这类一次性调用零开销：
 * - 看板目录 fs.watch（按文件名过滤，兼容原子 rename），事件 30ms 合并后复核：
 *   即使 mtime / size 看起来没变也重新读 revision；
 * - 1.5 秒一次轻量 stat 兜底（事件丢失、网络盘、休眠恢复）：身份戳没变时不读看板内容；
 * - 会话变化：数据源支持订阅（subscribeSessions，事件驱动 + 低频兜底）时主要在事件到来时复核指纹，
 *   另按 subscribedPollMs 低频复核一次（订阅漏报时的兜底；指纹走订阅维护的身份缓存，空闲时不读内容）；
 *   不支持订阅时按 sessionPollMs 轮询变化指纹（由控制面提供）；
 * - 最后一个等待者离开后监听再保留 lingerMs：页面拿到新视图立刻重新订阅，订阅与缓存不必反复重建；
 * - 本进程内的写入直接 bump。
 *
 * 首次订阅无盲区：等待者带上自己读视图时记下的基线（看板文件身份戳 / revision / 会话指纹），
 * 监听建立后立即复核一次；只要当前值与等待者自己的基线不同就立即返回，
 * 不依赖 hub 的全局基线（它可能是在等待者读视图之后才建立的）。Trace 的按 key 轮询同样按等待者基线判断。
 * epoch 是本运行时代次（epochAt 是它的开始时间），页面据此丢弃旧运行时迟到的视图。
 */
export function createBoardWatchHub({
  store,
  readSessionsStamp = async () => "",
  subscribeSessions = null,
  watchImpl = fsWatch,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  debounceMs = 30,
  statIntervalMs = 1500,
  sessionPollMs = 400,
  subscribedPollMs = 5_000,
  lingerMs = 0,
  now = Date.now,
  logger = console
}) {
  const epoch = randomUUID().slice(0, 8);
  const epochAt = now();
  const names = new Set([basename(store.paths.board), basename(store.paths.legacy)]);
  const waiters = new Set();
  const stamps = new Map();
  let viewSeq = 0;
  let watcher = null;
  let debounce = null;
  let statTimer = null;
  let sessionTimer = null;
  let lingerTimer = null;
  let subscription = null;
  let sessionIds = [];
  let running = false;
  let boardStamp = null;
  let boardRevision = null;
  let sessionStamp = null;
  let checking = null;
  let recheck = false;
  let disposed = false;

  function notify(reason) {
    viewSeq += 1;
    for (const waiter of [...waiters]) waiter.resolve({ changed: true, reason });
  }

  // 等待者自己的基线：读视图时记下的值与当前值任一不同，就说明它看到的视图已经过期。
  function settleBaselines(field, value, reason) {
    for (const waiter of [...waiters]) {
      const baseline = waiter.baseline;
      if (!baseline) continue;
      if (field === "board" ? (baseline.boardStamp !== undefined && (value.stamp !== baseline.boardStamp || value.revision !== baseline.revision))
        : (baseline.sessionsStamp !== undefined && value !== baseline.sessionsStamp)) {
        waiter.resolve({ changed: true, reason });
      }
    }
  }

  // 定时兜底（stat）只在身份戳变化时才读内容；目录事件、基线复核总是重新读 revision（mtime 粒度可能太粗）。
  async function readBoardMarks(reason) {
    const stamp = await store.stamp();
    if (reason === "stat" && stamp === boardStamp) return { stamp, revision: boardRevision };
    let revision = boardRevision;
    try { revision = (await store.read()).revision; } catch { revision = null; }
    return { stamp, revision };
  }

  // 复核看板文件：身份戳或 revision 任一变化都算变化（事件可能先于内容落盘，也可能 mtime 粒度太粗）。
  // 复核进行中又被要求复核时，结束后再跑一轮，保证有一次读取发生在请求之后。
  function checkBoard(reason) {
    if (checking) { recheck = true; return checking; }
    checking = readBoardMarks(reason).then((marks) => {
      const changed = boardStamp !== null && (marks.stamp !== boardStamp || marks.revision !== boardRevision);
      boardStamp = marks.stamp;
      boardRevision = marks.revision;
      settleBaselines("board", marks, reason);
      if (changed) notify(reason);
    }).catch((error) => logger.warn?.(`[agent-companion] 看板复核失败：${error?.message ?? error}`))
      .finally(() => {
        checking = null;
        if (recheck && !disposed && waiters.size > 0) { recheck = false; void checkBoard(reason); }
        recheck = false;
      });
    return checking;
  }

  async function checkSessions() {
    let stamp;
    try { stamp = await readSessionsStamp(); } catch { return; }
    settleBaselines("sessions", stamp, "sessions");
    if (sessionStamp !== null && stamp !== sessionStamp) {
      sessionStamp = stamp;
      notify("sessions");
    } else sessionStamp = stamp;
  }

  function scheduleStat() {
    if (disposed || !running) return;
    statTimer = setTimer(() => { statTimer = null; void checkBoard("stat").finally(scheduleStat); }, statIntervalMs);
    statTimer?.unref?.();
  }

  function scheduleSessions() {
    if (disposed || !running) return;
    const interval = subscription ? subscribedPollMs : sessionPollMs;
    if (!Number.isFinite(interval) || interval <= 0) return;
    sessionTimer = setTimer(() => { sessionTimer = null; void checkSessions().finally(scheduleSessions); }, interval);
    sessionTimer?.unref?.();
  }

  function start() {
    clearTimer(lingerTimer);
    lingerTimer = null;
    if (running) return;
    running = true;
    if (typeof subscribeSessions === "function") {
      try { subscription = subscribeSessions(sessionIds, () => { if (running) void checkSessions(); }); } catch { subscription = null; }
    }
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
    scheduleStat();
    scheduleSessions();
  }

  function stop() {
    running = false;
    clearTimer(lingerTimer);
    lingerTimer = null;
    subscription?.dispose?.();
    subscription = null;
    watcher?.close();
    watcher = null;
    for (const timer of [debounce, statTimer, sessionTimer]) clearTimer(timer);
    debounce = statTimer = sessionTimer = null;
    boardStamp = boardRevision = sessionStamp = null;
  }

  // 最后一个等待者离开：保留监听一小段时间，期间有新等待者就接着用。
  function release() {
    if (disposed || waiters.size > 0 || !running) return;
    if (lingerMs <= 0) { stop(); return; }
    clearTimer(lingerTimer);
    lingerTimer = setTimer(() => { lingerTimer = null; if (waiters.size === 0) stop(); }, lingerMs);
    lingerTimer?.unref?.();
  }

  /**
   * 等到下一次变化或超时；返回 { changed, reason }。中止时 reject。
   * baseline（可选）：`{ boardStamp, revision, sessionsStamp }`，等待者读视图时记下的值；监听建立后立即复核，
   * 当前值与它不同就立即返回。
   */
  function wait({ waitMs, signal, baseline = null } = {}) {
    if (disposed) return Promise.resolve({ changed: false, reason: "disposed" });
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      let settled = false;
      const waiter = {
        baseline,
        resolve(value) { if (settled) return; settled = true; cleanup(); resolve(value); },
        reject(error) { if (settled) return; settled = true; cleanup(); reject(error); }
      };
      const timer = setTimer(() => waiter.resolve({ changed: false, reason: "timeout" }), Math.max(0, waitMs ?? 0));
      const onAbort = () => waiter.reject(signal.reason);
      function cleanup() {
        clearTimer(timer);
        signal?.removeEventListener("abort", onAbort);
        waiters.delete(waiter);
        if (waiters.size === 0) release();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      const first = !running;
      waiters.add(waiter);
      start();
      // 监听已建立：立即复核一次（看板与会话），覆盖「读视图之后、监听建立之前」的变化。
      void checkBoard(first ? "baseline" : "recheck");
      void checkSessions();
    });
  }

  /**
   * 按 key 共享的轻量戳轮询（例如悬停中的 Trace）：同一个 key 的多个等待者共用一个定时器与同一次读取。
   * 戳变化或超时时返回。baseline（可选）是等待者读数据时记下的戳：订阅后立即读一次，与它不同就立即返回。
   */
  function waitStamp(key, readStamp, { waitMs, signal, intervalMs = 300, baseline } = {}) {
    signal?.throwIfAborted();
    let entry = stamps.get(key);
    if (!entry) {
      entry = { waiters: new Set(), timer: null, stamp: null };
      stamps.set(key, entry);
      const tick = async () => {
        entry.timer = null;
        let next;
        try { next = await readStamp(); } catch { next = entry.stamp; }
        for (const waiter of [...entry.waiters]) {
          if ((entry.stamp !== null && next !== entry.stamp) || (waiter.baseline !== undefined && next !== null && next !== waiter.baseline)) waiter.resolve(true);
        }
        entry.stamp = next;
        if (entry.waiters.size > 0 && !disposed) { entry.timer = setTimer(tick, intervalMs); entry.timer?.unref?.(); }
      };
      queueMicrotask(() => { void tick(); });
    }
    const current = entry;
    return new Promise((resolve, reject) => {
      let settled = false;
      const waiter = {
        baseline,
        resolve(changed) { if (settled) return; settled = true; cleanup(); resolve(changed); },
        reject(error) { if (settled) return; settled = true; cleanup(); reject(error); }
      };
      const timer = setTimer(() => waiter.resolve(false), Math.max(0, waitMs ?? 0));
      const onAbort = () => waiter.reject(signal.reason);
      function cleanup() {
        clearTimer(timer);
        signal?.removeEventListener("abort", onAbort);
        current.waiters.delete(waiter);
        if (current.waiters.size === 0) {
          clearTimer(current.timer);
          current.timer = null;
          if (stamps.get(key) === current) stamps.delete(key);
        }
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      current.waiters.add(waiter);
      // 订阅建立后立即复核本等待者的基线（共享轮询可能刚读过、要等下一轮）。
      if (baseline !== undefined) {
        void Promise.resolve().then(readStamp).then((value) => { if (value !== null && value !== baseline) waiter.resolve(true); }, () => {});
      }
    });
  }

  return {
    epoch,
    epochAt,
    get viewSeq() { return viewSeq; },
    get waiting() { return waiters.size; },
    get listening() { return running; },
    /** 控制面看板上的会话变了：订阅跟着换（数据源订阅支持 update 时原地更新）。 */
    setSessionIds(ids) {
      const next = [...ids];
      if (next.length === sessionIds.length && next.every((id, index) => id === sessionIds[index])) return;
      sessionIds = next;
      if (subscription?.update) void Promise.resolve(subscription.update(sessionIds)).catch(() => {});
    },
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
