import { open as fsOpen, stat as fsStat } from "node:fs/promises";

/**
 * 只追加的 JSONL 日志（Codex rollout、Claude 项目日志等）的增量归约缓存：与宿主无关，只依赖 node: 内置模块。
 *
 * 每个路径一个条目 `{ dev, ino, size, mtimeMs, offset, anchor, coverageFrom, state }`：
 * - 文件身份（dev + inode + 大小 + 修改时间）不变：零读取，直接返回缓存的归约状态；
 * - 同一个文件变长：先核对 offset 之前的 64 字节锚点（对不上说明原地改写），再只读 [offset, size) 的新增字节；
 * - 首次、轮转（inode 变了）、截断、等长改写、锚点不符或新增超过 maxAppendBytes：丢掉旧状态，只读文件尾部
 *   initialBytes 的窗口重建（大文件不全量读）。窗口从中途开始时丢掉第一段残行，并把窗口里第一个完整行的时间
 *   记为覆盖起点 coverageFrom（从文件开头读起为 0；时间读不出来为 Infinity，即覆盖范围未知），调用方据此判断
 *   某段时间的记录是否完整。
 *
 * 读取按 chunkBytes 分块、复用同一块缓冲；只把含任一 marker 的完整行解码成字符串交给 reducer，超过 maxLineBytes
 * 的单行（巨大的工具输出）整行跳过、不解码；末尾没写完的半行留到下次。同一路径的推进串行；条目数按 LRU 封顶。
 * 文件不存在（ENOENT / ENOTDIR）返回 null，其它 I/O 错误照常抛出，由调用方决定如何降级。
 *
 * reducer：`createState()` 新建状态，`applyLine(state, text)` 喂入一行（解析失败由 reducer 自行忽略）。
 */

const NEWLINE = 10;
const QUOTE = 34;
const ANCHOR_BYTES = 64;
const TIMESTAMP_KEY = Buffer.from("\"timestamp\":\"");
const TIMESTAMP_SCAN_BYTES = 64 * 1024;

export const JSONL_TAIL_DEFAULTS = Object.freeze({
  maxFiles: 16,
  initialBytes: 8 * 1024 * 1024,
  maxAppendBytes: 16 * 1024 * 1024,
  chunkBytes: 256 * 1024,
  maxLineBytes: 1024 * 1024
});

/** 一行 JSONL 里第一个 `"timestamp":"…"`（只看前 64KB，不解码整行）→ 毫秒；没有为 null。 */
export function lineTimestamp(line) {
  const head = line.subarray(0, TIMESTAMP_SCAN_BYTES);
  const at = head.indexOf(TIMESTAMP_KEY);
  if (at < 0) return null;
  const from = at + TIMESTAMP_KEY.length;
  const to = head.indexOf(QUOTE, from);
  if (to < 0 || to - from > 64) return null;
  const ms = Date.parse(head.toString("latin1", from, to));
  return Number.isFinite(ms) ? ms : null;
}

const sameFile = (entry, info) => entry.dev === info.dev && entry.ino === info.ino;

export function createJsonlTailCache({
  createState,
  applyLine,
  markers = [],
  maxFiles = JSONL_TAIL_DEFAULTS.maxFiles,
  initialBytes = JSONL_TAIL_DEFAULTS.initialBytes,
  maxAppendBytes = JSONL_TAIL_DEFAULTS.maxAppendBytes,
  chunkBytes = JSONL_TAIL_DEFAULTS.chunkBytes,
  maxLineBytes = JSONL_TAIL_DEFAULTS.maxLineBytes,
  statImpl = fsStat,
  openImpl = fsOpen
} = {}) {
  if (typeof createState !== "function" || typeof applyLine !== "function") throw new TypeError("createJsonlTailCache 需要 createState 与 applyLine");
  const needles = markers.map((marker) => (Buffer.isBuffer(marker) ? marker : Buffer.from(String(marker))));
  const entries = new Map();
  const chains = new Map();
  const stats = { hits: 0, appends: 0, rebuilds: 0, bytesRead: 0, linesParsed: 0, linesSkipped: 0 };

  const wanted = (line) => needles.length === 0 || needles.some((needle) => line.indexOf(needle) >= 0);

  /**
   * 把 [start, end) 里的完整行逐个喂给 state。返回消费到的绝对位置（最后一个换行之后）与第一个完整行的时间。
   * skipFirst：窗口从文件中途开始，第一段残行不算。
   */
  async function scan(path, start, end, skipFirst, state) {
    const handle = await openImpl(path, "r");
    try {
      const chunk = Buffer.allocUnsafe(Math.max(1, Math.min(chunkBytes, end - start)));
      let carry = null;
      let skipping = skipFirst;
      let oversized = false;
      let firstAt;
      let position = start;
      let consumed = start;
      while (position < end) {
        const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, end - position), position);
        if (bytesRead <= 0) break;
        stats.bytesRead += bytesRead;
        const view = chunk.subarray(0, bytesRead);
        let from = 0;
        for (let newline = view.indexOf(NEWLINE); newline >= 0; newline = view.indexOf(NEWLINE, from)) {
          const piece = view.subarray(from, newline);
          if (skipping) skipping = false;
          // 跳过的超长行不定覆盖起点：后一行的时间同样是它之前所有记录的上界。
          else if (oversized || (carry?.length ?? 0) + piece.length > maxLineBytes) stats.linesSkipped += 1;
          else {
            const line = carry ? Buffer.concat([carry, piece]) : piece;
            if (firstAt === undefined) firstAt = lineTimestamp(line);
            if (line.length && wanted(line)) { stats.linesParsed += 1; applyLine(state, line.toString("utf8")); }
          }
          carry = null;
          oversized = false;
          from = newline + 1;
          consumed = position + from;
        }
        if (from < bytesRead && !skipping) {
          // 没有换行的剩余部分：可能是写到一半的行，或跨块的长行。超长的整行跳过，不再累积。
          const rest = view.subarray(from);
          if (oversized || (carry?.length ?? 0) + rest.length > maxLineBytes) { carry = null; oversized = true; }
          else carry = carry ? Buffer.concat([carry, rest]) : Buffer.from(rest);
        }
        position += bytesRead;
      }
      return { consumed, firstAt: firstAt ?? null };
    } finally {
      await handle.close();
    }
  }

  async function readAnchor(path, offset) {
    const length = Math.min(ANCHOR_BYTES, offset);
    if (length <= 0) return Buffer.alloc(0);
    const handle = await openImpl(path, "r");
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset - length);
      stats.bytesRead += bytesRead;
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  async function rebuild(path, info) {
    stats.rebuilds += 1;
    const start = Math.max(0, info.size - initialBytes);
    const state = createState();
    const { consumed, firstAt } = await scan(path, start, info.size, start > 0, state);
    // 从中途开始的窗口：第一个完整行之前的记录不在缓存里。时间读不出来时覆盖范围未知（Infinity）。
    const coverageFrom = start === 0 ? 0 : (firstAt ?? Infinity);
    const anchor = await readAnchor(path, consumed);
    return { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, offset: consumed, anchor, coverageFrom, state };
  }

  async function append(path, entry, info) {
    if (!(await readAnchor(path, entry.offset)).equals(entry.anchor)) return null;
    const { consumed } = await scan(path, entry.offset, info.size, false, entry.state);
    stats.appends += 1;
    const anchor = consumed === entry.offset ? entry.anchor : await readAnchor(path, consumed);
    return { ...entry, size: info.size, mtimeMs: info.mtimeMs, offset: consumed, anchor };
  }

  async function advance(path) {
    let info;
    try {
      info = await statImpl(path);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") { entries.delete(path); return null; }
      throw error;
    }
    if (!info.isFile()) { entries.delete(path); return null; }
    let entry = entries.get(path);
    if (entry && sameFile(entry, info) && entry.size === info.size && entry.mtimeMs === info.mtimeMs) {
      stats.hits += 1;
    } else {
      // 只有同一个文件真正变长且新增不超过上限才走追加；其余（含等长改写、touch）一律重建，绝不沿用旧状态。
      const grown = entry && sameFile(entry, info) && info.size > entry.size && info.size - entry.offset <= maxAppendBytes;
      entries.delete(path);
      // 追加读到一半出错时 state 已喂进部分行：条目已先移出缓存，下次重建，不会重复计入。
      entry = (grown ? await append(path, entry, info) : null) ?? await rebuild(path, info);
    }
    entries.delete(path);
    entries.set(path, entry);
    while (entries.size > maxFiles) entries.delete(entries.keys().next().value);
    return entry;
  }

  return {
    /**
     * 推进到文件当前末尾，返回 `{ state, coverageFrom, identity }`；文件不存在为 null。
     * state 是缓存里的同一个对象：调用方只读，不要修改。
     */
    read(path) {
      const run = (chains.get(path) ?? Promise.resolve()).then(() => advance(path));
      const settled = run.catch(() => {});
      chains.set(path, settled);
      void settled.then(() => { if (chains.get(path) === settled) chains.delete(path); });
      return run.then((entry) => (entry
        ? { state: entry.state, coverageFrom: entry.coverageFrom, identity: `${entry.dev}:${entry.ino}:${entry.mtimeMs}:${entry.size}` }
        : null));
    },
    delete(path) { entries.delete(path); },
    has(path) { return entries.has(path); },
    get size() { return entries.size; },
    stats
  };
}
