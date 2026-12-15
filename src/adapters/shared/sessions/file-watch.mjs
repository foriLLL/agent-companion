import { watch as fsWatch } from "node:fs";
import { stat as fsStat } from "node:fs/promises";
import { basename, dirname } from "node:path";

/**
 * 会话数据源共用的文件身份缓存与变化订阅（只读，不碰文件内容）。
 *
 * - createStatCache：stat 结果缓存；被订阅（pin）的路径由事件与分级轮询负责失效，不按 TTL 过期——
 *   一轮看板投影、指纹与订阅共用同一份身份，空闲时不重复 stat。
 * - watchFiles：分级 stat 轮询 + 目录 fs.watch 加速。macOS 的 FSEvents 对「一直打开着的文件」的写入
 *   （Codex 正在写的 rollout、SQLite 的 WAL）在关闭前不报事件，所以变化检测以轮询为准、事件只用来提前发现。
 *   总速率不超过 totalRate 次/秒，按档位依次分配：
 *   - hot：正在进行的会话、数据库文件，每 hotMs 检查；
 *   - warm：共享索引、全局状态与最近活跃过的会话，每 warmMs 检查；
 *   - cold：其余（久未活动的会话）用剩下的额度轮流检查（每个文件最快每 coldMinMs 一次，可再用 coldRate 封顶）。
 *   同档到期的文件超出额度时轮流检查；classify(path) 每轮重新判定，会话状态变化后自动换档。
 */

export const fileIdentity = (info) => (info ? `${info.ino}:${info.mtimeMs}:${info.size}` : "-");

/**
 * SQLite WAL 文件的身份：不存在与空文件等价（只读连接打开库时可能新建一个空 WAL，内容没有任何变化；
 * checkpoint 把 WAL 截成空文件时主库文件本身会变）。
 */
export const walIdentity = (info) => (info && info.size > 0 ? fileIdentity(info) : "-");

export function createStatCache({ ttlMs = 0, now = Date.now, statImpl = fsStat } = {}) {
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
      if (!fresh && cached && (pins.has(path) || now() - cached.at < ttlMs)) return cached.info;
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
  setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now
}) {
  let watched = new Set();
  const watchers = new Map();
  const dirty = new Set();
  const known = new Map();
  const checkedAt = new Map();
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
    try { info = await statCache.stat(path, { fresh: true }); } catch { return; }
    checkedAt.set(path, now());
    const identity = format(info);
    if (previous !== undefined && previous !== identity) mark(path);
    known.set(path, identity);
  }

  // 一轮的检查清单：本轮额度 = totalRate × tickMs，按 hot → warm → cold 依次分配；同档超出额度时轮流检查。
  function due() {
    const at = now();
    const tiers = { hot: [], warm: [], cold: [] };
    for (const path of watched) {
      const tier = classify(path);
      (tiers[tier] ?? tiers.cold).push(path);
    }
    let budget = Math.max(1, Math.round((totalRate * tickMs) / 1000));
    const picked = [];
    const take = (tier, list, limit) => {
      const count = Math.min(list.length, limit, budget);
      for (let index = 0; index < count; index += 1) picked.push(list[(cursors[tier] + index) % list.length]);
      cursors[tier] = list.length ? (cursors[tier] + count) % list.length : 0;
      budget -= count;
    };
    take("hot", tiers.hot.filter((path) => at - (checkedAt.get(path) ?? 0) >= hotMs), Infinity);
    take("warm", tiers.warm.filter((path) => at - (checkedAt.get(path) ?? 0) >= warmMs), Infinity);
    if (tiers.cold.length) {
      const pace = Math.ceil((tiers.cold.length * tickMs) / coldMinMs);
      const cap = Number.isFinite(coldRate) ? Math.max(1, Math.round((coldRate * tickMs) / 1000)) : Infinity;
      take("cold", tiers.cold.filter((path) => at - (checkedAt.get(path) ?? 0) >= coldMinMs), Math.min(pace, cap));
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
    for (const path of watched) if (!wanted.has(path)) { statCache.unpin(path); known.delete(path); checkedAt.delete(path); }
    for (const path of wanted) {
      if (watched.has(path)) continue;
      statCache.pin(path);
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
