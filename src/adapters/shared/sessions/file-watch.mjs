import { watch as fsWatch } from "node:fs";
import { stat as fsStat } from "node:fs/promises";
import { basename, dirname } from "node:path";

/**
 * 会话数据源共用的文件身份缓存与变化订阅（只读，不碰文件内容）。
 *
 * - createStatCache：stat 结果缓存；被订阅（pin）的路径由事件与分级轮询负责刷新——一轮看板投影、指纹与订阅共用
 *   同一份身份，空闲时不重复 stat；但 pin 的缓存也有上限（pinMaxAgeMs），轮询万一没轮到时读取方会重新 stat，不会永远沿用旧身份。
 * - watchFiles：分级 stat 轮询 + 目录 fs.watch 加速。macOS 的 FSEvents 对「一直打开着的文件」的写入
 *   （Codex 正在写的 rollout、SQLite 的 WAL）在关闭前不报事件，所以变化检测以轮询为准、事件只用来提前发现。
 *   总速率不超过 totalRate 次/秒，按档位依次分配：
 *   - hot：正在进行的会话、数据库文件，每 hotMs 检查；
 *   - warm：共享索引、全局状态与最近活跃过的会话，每 warmMs 检查；
 *   - cold：其余（久未活动的会话）用剩下的额度轮流检查（每个文件最快每 coldMinMs 一次，可再用 coldRate 封顶）。
 *   同档到期的文件超出额度时轮流检查；classify(path) 每轮重新判定，会话状态变化后自动换档。
 *   跨档公平：warm / cold 文件等待超过各自的最长等待时间（warmMaxWaitMs / coldMaxWaitMs）后进入保底名额
 *   （每轮至少 1 个、最多四分之一的额度，按超期比例排序），hot 文件再多也不会让它们永远得不到检查。
 *   stat 失败（EACCES、EBUSY …）同样记下这次调度的时间，并按 failureBackoffMs 起指数退避（上限 failureMaxBackoffMs）：
 *   持续失败的文件不会一直占着保底名额、饿死其它文件；最后一次成功的身份单独保留，恢复后与它比较判断是否变化。
 */

/** 文件身份：设备、inode、修改时间与大小；同一路径被换成另一个文件（轮转、原子替换）或原地改写都会变。 */
export const fileIdentity = (info) => (info ? `${info.dev ?? 0}:${info.ino}:${info.mtimeMs}:${info.size}` : "-");

/**
 * SQLite WAL 文件的身份：不存在与空文件等价（只读连接打开库时可能新建一个空 WAL，内容没有任何变化；
 * checkpoint 把 WAL 截成空文件时主库文件本身会变）。
 */
export const walIdentity = (info) => (info && info.size > 0 ? fileIdentity(info) : "-");

export function createStatCache({ ttlMs = 0, pinMaxAgeMs = 30_000, now = Date.now, statImpl = fsStat } = {}) {
  const entries = new Map();
  const pins = new Map();
  const inflight = new Map();

  function load(path) {
    let pending = inflight.get(path);
    if (!pending) {
      pending = statImpl(path).then((info) => info, (error) => {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
        throw error;
      }).then((info) => {
        entries.set(path, { info, at: now() });
        return info;
      }).finally(() => inflight.delete(path));
      inflight.set(path, pending);
    }
    return pending;
  }

  return {
    /** 文件信息（不存在时 null）；fresh 时绕过缓存。 */
    async stat(path, { fresh = false } = {}) {
      const cached = entries.get(path);
      const age = cached ? now() - cached.at : Infinity;
      if (!fresh && cached && ((pins.has(path) && age < pinMaxAgeMs) || age < ttlMs)) return cached.info;
      return load(path);
    },
    peek(path) { return entries.get(path)?.info; },
    invalidate(path) { entries.delete(path); },
    pin(path) { pins.set(path, (pins.get(path) ?? 0) + 1); },
    unpin(path) {
      const count = (pins.get(path) ?? 0) - 1;
      if (count > 0) pins.set(path, count);
      else { pins.delete(path); entries.delete(path); }
    },
    get size() { return entries.size; }
  };
}

/**
 * 订阅一组文件的变化：返回 `{ update(paths), dispose() }`。onDirty(paths) 收到变化过的路径（已从缓存失效）。
 * 目录监听失败（不存在、句柄不足、平台不支持）时只靠轮询。
 */
export function watchFiles({
  paths = [], onDirty, statCache, classify = () => "cold", watchImpl = fsWatch, totalRate = 16, coldRate = Infinity,
  // 路径 → 用于比较的身份（WAL 文件用 walIdentity：空文件与不存在等价，不因只读连接新建空 WAL 误报变化）。
  identityOf = (path) => (path.endsWith("-wal") ? walIdentity : fileIdentity),
  tickMs = 250, hotMs = 250, warmMs = 1000, coldMinMs = 5000, debounceMs = 60,
  warmMaxWaitMs = Math.max(warmMs * 4, 4000), coldMaxWaitMs = Math.max(coldMinMs * 4, 20_000),
  failureBackoffMs = 1000, failureMaxBackoffMs = 30_000,
  setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now
}) {
  let watched = new Set();
  const watchers = new Map();
  const dirty = new Set();
  // 路径 → 最后一次成功 stat 的身份（失败不覆盖）。
  const known = new Map();
  // 路径 → 最近一次调度检查的时间（成功与失败都记）。
  const checkedAt = new Map();
  // 路径 → 连续失败 `{ count, retryAt }`：退避期内不参与任何档位与保底名额。
  const failures = new Map();
  // 开始订阅的时刻：从没检查过的文件按它计算等待时间（新文件照常按所在档位立即到期）。
  const addedAt = new Map();
  const cursors = { hot: 0, warm: 0, cold: 0 };
  let debounce = null;
  let timer = null;
  let ticking = null;
  let disposed = false;

  function flush() {
    debounce = null;
    if (disposed || dirty.size === 0) return;
    const changed = [...dirty];
    dirty.clear();
    try { onDirty(changed); } catch {}
  }

  function mark(path) {
    statCache.invalidate(path);
    dirty.add(path);
    if (!debounce) { debounce = setTimer(flush, debounceMs); debounce?.unref?.(); }
  }

  function watchDirectory(directory) {
    if (watchers.has(directory)) return;
    let watcher = null;
    try {
      watcher = watchImpl(directory, { persistent: false }, (_event, filename) => {
        if (disposed) return;
        const name = filename ? String(filename) : null;
        for (const path of watched) {
          if (dirname(path) === directory && (name === null || basename(path) === name)) { known.delete(path); mark(path); }
        }
      });
      watcher.on?.("error", () => { watcher?.close?.(); watchers.set(directory, null); });
    } catch { watcher = null; }
    watchers.set(directory, watcher);
  }

  async function check(path) {
    // 基线：上次检查的结果；还没检查过时用缓存里（投影、指纹读过的）身份。
    const cached = statCache.peek(path);
    const format = identityOf(path);
    const previous = known.has(path) ? known.get(path) : cached !== undefined ? format(cached) : undefined;
    let info;
    try { info = await statCache.stat(path, { fresh: true }); }
    catch {
      // 失败同样算一次调度：记下时间并退避，最后一次成功的身份（known）原样保留。
      const count = (failures.get(path)?.count ?? 0) + 1;
      const at = now();
      checkedAt.set(path, at);
      failures.set(path, { count, retryAt: at + Math.min(failureMaxBackoffMs, failureBackoffMs * 2 ** Math.min(count - 1, 20)) });
      return;
    }
    failures.delete(path);
    checkedAt.set(path, now());
    const identity = format(info);
    if (previous !== undefined && previous !== identity) mark(path);
    known.set(path, identity);
  }

  /**
   * 一轮的检查清单：本轮额度 = totalRate × tickMs。
   * 1. 保底名额：等待超过最长等待时间的 warm / cold 文件（按超期比例从大到小）先占最多 reserve 个名额；
   * 2. 其余额度按 hot → warm → cold 依次分配；同档超出额度时轮流检查。
   */
  function due() {
    const at = now();
    const tiers = { hot: [], warm: [], cold: [] };
    const tierOf = new Map();
    for (const path of watched) {
      // 退避中的失败文件这一轮不参与分配。
      if ((failures.get(path)?.retryAt ?? 0) > at) continue;
      const raw = classify(path);
      const tier = tiers[raw] ? raw : "cold";
      tiers[tier].push(path);
      tierOf.set(path, tier);
    }
    const total = Math.max(1, Math.round((totalRate * tickMs) / 1000));
    let budget = total;
    const picked = [];
    const chosen = new Set();
    const elapsed = (path) => at - (checkedAt.get(path) ?? 0);
    const waited = (path) => at - (checkedAt.get(path) ?? addedAt.get(path) ?? at);
    const coldCap = Number.isFinite(coldRate) ? Math.max(1, Math.round((coldRate * tickMs) / 1000)) : Infinity;
    let coldTaken = 0;

    const maxWait = { warm: warmMaxWaitMs, cold: coldMaxWaitMs };
    const reserve = Math.min(budget, Math.max(1, Math.floor(total / 4)));
    const starving = [...tiers.warm, ...tiers.cold]
      .filter((path) => waited(path) >= maxWait[tierOf.get(path)])
      .sort((a, b) => waited(b) / maxWait[tierOf.get(b)] - waited(a) / maxWait[tierOf.get(a)]);
    for (const path of starving) {
      if (picked.length >= reserve) break;
      if (tierOf.get(path) === "cold" && coldTaken >= coldCap) continue;
      picked.push(path);
      chosen.add(path);
      if (tierOf.get(path) === "cold") coldTaken += 1;
    }
    budget -= picked.length;

    const take = (tier, list, limit) => {
      const candidates = list.filter((path) => !chosen.has(path));
      const count = Math.min(candidates.length, limit, budget);
      for (let index = 0; index < count; index += 1) picked.push(candidates[(cursors[tier] + index) % candidates.length]);
      cursors[tier] = candidates.length ? (cursors[tier] + count) % candidates.length : 0;
      budget -= count;
      return count;
    };
    take("hot", tiers.hot.filter((path) => elapsed(path) >= hotMs), Infinity);
    take("warm", tiers.warm.filter((path) => elapsed(path) >= warmMs), Infinity);
    if (tiers.cold.length) {
      const pace = Math.ceil((tiers.cold.length * tickMs) / coldMinMs);
      take("cold", tiers.cold.filter((path) => elapsed(path) >= coldMinMs), Math.max(0, Math.min(pace, coldCap) - coldTaken));
    }
    return picked;
  }

  function schedule() {
    if (disposed || timer) return;
    timer = setTimer(() => {
      timer = null;
      ticking = (async () => { for (const path of due()) { if (disposed) return; await check(path); } })()
        .finally(() => { ticking = null; schedule(); });
    }, tickMs);
    timer?.unref?.();
  }

  function update(next) {
    const wanted = new Set([...next].filter((path) => typeof path === "string" && path));
    for (const path of watched) if (!wanted.has(path)) { statCache.unpin(path); known.delete(path); checkedAt.delete(path); addedAt.delete(path); failures.delete(path); }
    for (const path of wanted) {
      if (watched.has(path)) continue;
      statCache.pin(path);
      addedAt.set(path, now());
      // 订阅前刚读过的身份作为基线：之后与它不同就算变化（覆盖「读完视图、订阅建立之前」的写入）。
      const info = statCache.peek(path);
      if (info !== undefined) known.set(path, identityOf(path)(info));
    }
    watched = wanted;
    const directories = new Set([...wanted].map((path) => dirname(path)));
    for (const [directory, watcher] of watchers) {
      if (!directories.has(directory)) { watcher?.close?.(); watchers.delete(directory); }
    }
    for (const directory of directories) watchDirectory(directory);
  }

  update(paths);
  schedule();
  return {
    update,
    get paths() { return [...watched]; },
    get idle() { return ticking === null; },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimer(debounce);
      clearTimer(timer);
      for (const watcher of watchers.values()) watcher?.close?.();
      watchers.clear();
      for (const path of watched) statCache.unpin(path);
      watched = new Set();
    }
  };
}
