import { watch as fsWatch } from "node:fs";
import { stat as fsStat } from "node:fs/promises";
import { basename, dirname } from "node:path";

/**
 * 会话数据源共用的文件身份缓存与变化订阅（只读，不碰文件内容）。
 *
 * - createStatCache：同一路径的 stat 结果在 ttlMs 内复用，一轮看板投影里对同一文件只 stat 一次；
 *   被订阅（pin）的路径由目录事件与低频兜底扫描负责失效，不按 TTL 过期——空闲时零 stat。
 * - watchFiles：按所在目录 fs.watch（文件被原子替换、轮转也收得到），事件按 debounceMs 合并后回调；
 *   另有 sweepMs 一次的兜底扫描（事件丢失、网络盘、休眠恢复），只 stat 不读内容。目录监听刚建立时
 *   （macOS FSEvents 流异步启动，最初一小段时间的写入可能收不到事件）在 settleMs 各补扫一次。
 */

export const fileIdentity = (info) => (info ? `${info.ino}:${info.mtimeMs}:${info.size}` : "-");

export function createStatCache({ ttlMs = 250, now = Date.now, statImpl = fsStat } = {}) {
  const entries = new Map();
  const pins = new Map();
  const inflight = new Map();

  async function load(path) {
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
 * 目录监听失败（不存在、句柄不足、平台不支持）时只靠兜底扫描。
 */
export function watchFiles({
  paths = [], onDirty, statCache, watchImpl = fsWatch, sweepMs = 12_000, debounceMs = 120, settleMs = [250, 1000],
  setTimer = setTimeout, clearTimer = clearTimeout
}) {
  let watched = new Set();
  const watchers = new Map();
  const dirty = new Set();
  const known = new Map();
  let debounce = null;
  let sweepTimer = null;
  let sweeping = null;
  const settleTimers = new Set();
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
    known.delete(path);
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
          if (dirname(path) === directory && (name === null || basename(path) === name)) mark(path);
        }
      });
      watcher.on?.("error", () => { watcher?.close?.(); watchers.set(directory, null); });
    } catch { watcher = null; }
    watchers.set(directory, watcher);
  }

  function sweep() {
    sweeping ??= (async () => {
      for (const path of watched) {
        if (disposed) return;
        let info;
        try { info = await statCache.stat(path, { fresh: true }); } catch { continue; }
        const identity = fileIdentity(info);
        if (known.has(path) && known.get(path) !== identity) mark(path);
        known.set(path, identity);
      }
    })().finally(() => { sweeping = null; });
    return sweeping;
  }

  function schedule() {
    if (disposed || sweepTimer) return;
    sweepTimer = setTimer(() => { sweepTimer = null; void sweep().finally(schedule); }, sweepMs);
    sweepTimer?.unref?.();
  }

  // 新建的目录监听要过一小会儿才真正生效：在此期间发生的写入靠这几次补扫发现。
  function settle() {
    for (const delay of settleMs) {
      const timer = setTimer(() => { settleTimers.delete(timer); void sweep(); }, delay);
      timer?.unref?.();
      settleTimers.add(timer);
    }
  }

  function update(next) {
    const wanted = new Set([...next].filter((path) => typeof path === "string" && path));
    for (const path of watched) if (!wanted.has(path)) { statCache.unpin(path); known.delete(path); }
    for (const path of wanted) {
      if (watched.has(path)) continue;
      statCache.pin(path);
      const info = statCache.peek(path);
      if (info !== undefined) known.set(path, fileIdentity(info));
    }
    watched = wanted;
    const directories = new Set([...wanted].map((path) => dirname(path)));
    for (const [directory, watcher] of watchers) {
      if (!directories.has(directory)) { watcher?.close?.(); watchers.delete(directory); }
    }
    const before = watchers.size;
    for (const directory of directories) watchDirectory(directory);
    if (watchers.size > before) settle();
  }

  update(paths);
  schedule();
  return {
    update,
    get paths() { return [...watched]; },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimer(debounce);
      clearTimer(sweepTimer);
      for (const timer of settleTimers) clearTimer(timer);
      settleTimers.clear();
      for (const watcher of watchers.values()) watcher?.close?.();
      watchers.clear();
      for (const path of watched) statCache.unpin(path);
      watched = new Set();
    }
  };
}
