// 新会话自动加入看板：定期经宿主适配器提供的 listRecentUserSessions() 获取近期用户新开的会话，
// 首次只取基线，之后将新出现的会话交给 onSession 加入看板。
// - 启动后第一轮只取基线：已有的条目全部记为已知，不加；
// - 处理过的条目（无论收不收）都记为已知，所以用户把自动加入的任务移出后不会被再加回来；
// - 元数据暂未就绪（ready: false）时本轮不记，下轮再读；连续 GIVE_UP_MS 仍读不出来就放弃；加入看板失败同样重试到 GIVE_UP_MS；
// - 创建时间早于启动前 GRACE_MS 的不收：从归档里恢复的旧会话不会误加；
// - 基线只在内存里：后台服务重启时重新取，停机期间新建的会话不补。
export const AUTO_ADD_INTERVAL_MS = 2000;
const GIVE_UP_MS = 30_000;
const GRACE_MS = 10 * 60_000;

export function createSessionWatcher({
  sessions,
  codexSessions,
  listRecentUserSessions,
  onSession,
  isValidId = (id) => typeof id === "string" && id !== "",
  intervalMs = AUTO_ADD_INTERVAL_MS,
  now = Date.now,
  logger = console,
  setTimer = (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return () => clearTimeout(timer); }
}) {
  const source = sessions ?? codexSessions;
  const listEntries = typeof listRecentUserSessions === "function"
    ? listRecentUserSessions
    : typeof source?.listRecentUserSessions === "function"
      ? (options) => source.listRecentUserSessions(options)
      : null;

  let running = false;
  let startedAt = 0;
  let known = null;
  const failing = new Map();
  let cancelTimer = null;
  let scanning = null;
  let ready = Promise.resolve();
  let generation = 0;

  // 兼容旧测试替身（仅提供 recentRollouts / sessionMeta，不提供 listRecentUserSessions）。
  async function legacyListEntries({ skipKeys, baselineOnly }) {
    const keys = await source.recentRollouts();
    if (baselineOnly) return keys.map((key) => ({ key, known: true, ready: true, id: null, createdAt: null }));
    const entries = [];
    for (const key of keys) {
      if (skipKeys?.has(key)) {
        entries.push({ key, known: true, ready: true, id: null, createdAt: null });
        continue;
      }
      const meta = await source.sessionMeta(key).catch(() => null);
      if (!meta) {
        entries.push({ key, ready: false, id: null, createdAt: null });
        continue;
      }
      const id = typeof meta.id === "string" ? meta.id : null;
      const created = !id ? null : source.createdAt?.(meta) ?? null;
      const userSession = source.isUserSession ? source.isUserSession(meta) : true;
      entries.push({ key, ready: true, id: userSession ? id : null, createdAt: created });
    }
    return entries;
  }

  // 每一轮记下开始时的 generation；中途被停止（或停止后又重新开始）就放弃本轮，不动新一轮的状态。
  async function scan() {
    const run = generation;
    const reader = listEntries ?? legacyListEntries;
    const entries = await reader({ skipKeys: known, baselineOnly: !known });
    if (run !== generation) return;
    if (!known) {
      known = new Set(entries.map((entry) => entry.key));
      return;
    }
    const seen = known;
    const listed = new Set(entries.map((entry) => entry.key));
    // 跨过零点后过期目录不再列出，已知集合跟着收缩，不会一直变大。
    for (const key of seen) if (!listed.has(key)) seen.delete(key);
    for (const key of failing.keys()) if (!listed.has(key)) failing.delete(key);
    for (const entry of entries) {
      if (run !== generation) return;
      const { key } = entry;
      if (entry.known || seen.has(key)) continue;
      if (entry.ready === false) {
        const first = failing.get(key) ?? now();
        failing.set(key, first);
        if (now() - first >= GIVE_UP_MS) { failing.delete(key); seen.add(key); }
        continue;
      }
      seen.add(key);
      const id = typeof entry.id === "string" ? entry.id : null;
      const created = Number.isFinite(entry.createdAt) ? entry.createdAt : null;
      if (!id || !isValidId(id) || (created !== null && created < startedAt - GRACE_MS)) {
        failing.delete(key);
        continue;
      }
      try {
        await onSession({ threadId: id });
        failing.delete(key);
      } catch (error) {
        // 加入失败（例如看板文件一时写不进去）：先不算处理过，下轮再试；连续 GIVE_UP_MS 仍失败才放弃。只在第一次记日志。
        if (!failing.has(key)) logger.warn?.(`[agent-companion] 新会话加入看板失败：${error?.code ?? error?.message ?? error}`);
        const first = failing.get(key) ?? now();
        failing.set(key, first);
        if (now() - first < GIVE_UP_MS) seen.delete(key);
        else failing.delete(key);
      }
    }
  }

  // 串行执行：上一轮没完成不开下一轮，扫描失败不影响下一轮。同一个错误连着出现只记一次，免得每轮刷一行日志。
  let lastFailure = null;
  function scanOnce() {
    scanning ??= scan()
      .then(() => { lastFailure = null; }, (error) => {
        const reason = String(error?.code ?? error?.message ?? error);
        if (reason !== lastFailure) logger.warn?.(`[agent-companion] 扫描新会话失败：${reason}`);
        lastFailure = reason;
      })
      .finally(() => { scanning = null; });
    return scanning;
  }

  function tick() {
    cancelTimer = null;
    if (!running) return;
    void scanOnce().finally(() => {
      if (running && !cancelTimer) cancelTimer = setTimer(tick, intervalMs);
    });
  }

  return {
    get running() { return running; },
    /** 开始监视；已在运行时不重取基线。返回第一轮（基线）完成的 Promise。 */
    start() {
      if (running) return ready;
      running = true;
      generation += 1;
      startedAt = now();
      known = null;
      failing.clear();
      // 停止前的一轮可能还没结束：等它退出后再取基线。
      const first = Promise.resolve(scanning).then(() => scanOnce());
      ready = first;
      void first.finally(() => {
        if (running && !cancelTimer) cancelTimer = setTimer(tick, intervalMs);
      });
      return first;
    },
    stop() {
      if (!running) return;
      running = false;
      generation += 1;
      cancelTimer?.();
      cancelTimer = null;
      known = null;
      failing.clear();
    },
    scanOnce
  };
}
