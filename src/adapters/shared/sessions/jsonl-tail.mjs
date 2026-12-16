import { open as fsOpen, stat as fsStat } from "node:fs/promises";

/**
 * 只追加的 JSONL 日志（Codex rollout、Claude 项目日志等）的增量归约缓存：与宿主无关，只依赖 node: 内置模块。
 *
 * 前提：日志只在末尾追加（append-only），已写入的字节不再改动。缓存据此只核对少量字节、不重读旧内容；
 * 违反前提的改写只能尽量发现（见下面的双锚点），发现不了时缓存的归约状态可能与文件内容不一致，直到下次轮转或重建。
 *
 * 每个路径一个条目 `{ dev, ino, size, mtimeMs, offset, head, anchor, coverageFrom, gaps, lastAt, state }`：
 * - 文件身份（dev + inode + 大小 + 修改时间）不变：零读取，直接返回缓存的归约状态；
 * - 同一个文件变长：先核对两个锚点——文件开头的 64 字节（head）与 offset 之前的 64 字节（anchor），一次打开、
 *   O(1) 读取；任一对不上说明文件被原地改写过，再只读 [offset, size) 的新增字节；
 * - 首次、轮转（inode 变了）、截断、等长改写、锚点不符或新增超过 maxAppendBytes：丢掉旧状态，只读文件尾部
 *   initialBytes 的窗口重建（大文件不全量读）。窗口从中途开始时丢掉第一段残行，并把窗口里第一个读得出时间的完整行
 *   的时间记为覆盖起点 coverageFrom（从文件开头读起为 0）。窗口里一个时间都读不出来时暂记 Infinity（覆盖范围未知），
 *   之后追加的行一旦读出时间就以它作为覆盖起点，不会永久停在未知。调用方据此判断某段时间的记录是否完整。
 *
 * 读取按 chunkBytes 分块、复用同一块缓冲；只把含任一 marker 的完整行解码成字符串交给 reducer，超过 maxLineBytes
 * 的单行（巨大的工具输出）整行跳过、不解码，但它流过缓冲时会顺带查找 marker：含 marker 的超长行（可能带用量）
 * 记一个覆盖缺口 `{ from, to }`（前一个读出时间的行到后一个读出时间的行，后者还没出现时 to 为 Infinity），调用方
 * 把落在缺口里的时间段视为不完整，而不是给出残缺的总量。缺口最多 MAX_GAPS 个，超出时把最早的并入覆盖起点。
 * 末尾没写完的半行留到下次。同一路径的推进串行；条目数按 LRU 封顶。
 * 文件不存在（ENOENT / ENOTDIR）返回 null，其它 I/O 错误照常抛出，由调用方决定如何降级。
 *
 * reducer：`createState()` 新建状态，`applyLine(state, text)` 喂入一行（解析失败由 reducer 自行忽略）。
 */

const NEWLINE = 10;
const QUOTE = 34;
const ANCHOR_BYTES = 64;
const MAX_GAPS = 32;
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

  const longestNeedle = needles.reduce((max, needle) => Math.max(max, needle.length), 0);

  /** 超长行的一段字节里有没有 marker（tail 是上一段末尾的几个字节，防止 marker 正好跨段）。 */
  function fragmentHit(tail, fragment) {
    if (needles.length === 0) return true;
    if (wanted(fragment)) return true;
    if (!tail?.length) return false;
    return wanted(Buffer.concat([tail, fragment.subarray(0, longestNeedle)]));
  }
  const tailOf = (fragment) => Buffer.from(fragment.subarray(Math.max(0, fragment.length - longestNeedle + 1)));

  /**
   * 把 [start, end) 里的完整行逐个喂给 ctx.state。返回消费到的绝对位置（最后一个换行之后）与第一个读得出时间的完整行的时间。
   * skipFirst：窗口从文件中途开始，第一段残行不算。ctx.gaps / ctx.lastAt 就地更新（覆盖缺口与最后读出的时间）。
   */
  async function scan(path, start, end, skipFirst, ctx) {
    const handle = await openImpl(path, "r");
    try {
      const chunk = Buffer.allocUnsafe(Math.max(1, Math.min(chunkBytes, end - start)));
      let carry = null;
      let skipping = skipFirst;
      let oversized = false;
      let oversizedHit = false;
      let oversizedTail = null;
      let firstAt = null;
      let position = start;
      let consumed = start;
      const openGap = () => {
        const last = ctx.gaps.at(-1);
        if (last && last.to === Infinity) return;
        ctx.gaps.push({ from: ctx.lastAt ?? -Infinity, to: Infinity });
      };
      const sawTime = (at) => {
        if (at === null) return;
        const last = ctx.gaps.at(-1);
        if (last && last.to === Infinity) last.to = at;
        ctx.lastAt = ctx.lastAt === null ? at : Math.max(ctx.lastAt, at);
        if (firstAt === null) firstAt = at;
      };
      while (position < end) {
        const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, end - position), position);
        if (bytesRead <= 0) break;
        stats.bytesRead += bytesRead;
        const view = chunk.subarray(0, bytesRead);
        let from = 0;
        for (let newline = view.indexOf(NEWLINE); newline >= 0; newline = view.indexOf(NEWLINE, from)) {
          const piece = view.subarray(from, newline);
          if (skipping) skipping = false;
          else if (oversized || (carry?.length ?? 0) + piece.length > maxLineBytes) {
            // 超长行整行跳过、不解码；它含 marker（可能带用量）时记一个覆盖缺口。
            stats.linesSkipped += 1;
            const hit = oversized ? oversizedHit || fragmentHit(oversizedTail, piece) : fragmentHit(null, carry ? Buffer.concat([carry, piece]) : piece);
            if (hit) openGap();
          } else {
            const line = carry ? Buffer.concat([carry, piece]) : piece;
            const parse = line.length > 0 && wanted(line);
            // 时间只在需要时读：要带用量的行、还没定下覆盖起点、或刚跳过超长行要给缺口收尾。
            if (parse || firstAt === null || ctx.gaps.at(-1)?.to === Infinity) sawTime(lineTimestamp(line));
            if (parse) { stats.linesParsed += 1; applyLine(ctx.state, line.toString("utf8")); }
          }
          carry = null;
          oversized = false;
          oversizedHit = false;
          oversizedTail = null;
          from = newline + 1;
          consumed = position + from;
        }
        if (from < bytesRead && !skipping) {
          // 没有换行的剩余部分：可能是写到一半的行，或跨块的长行。超长的整行跳过，不再累积（只顺带查 marker）。
          const rest = view.subarray(from);
          if (oversized) {
            oversizedHit ||= fragmentHit(oversizedTail, rest);
            oversizedTail = tailOf(rest);
          } else if ((carry?.length ?? 0) + rest.length > maxLineBytes) {
            const head = carry ? Buffer.concat([carry, rest]) : rest;
            oversizedHit = fragmentHit(null, head);
            oversizedTail = tailOf(head);
            carry = null;
            oversized = true;
          } else carry = carry ? Buffer.concat([carry, rest]) : Buffer.from(rest);
        }
        position += bytesRead;
      }
      return { consumed, firstAt };
    } finally {
      await handle.close();
    }
  }

  /** 两个锚点：文件开头与 offset 之前各至多 64 字节（同一次打开，O(1)）。 */
  async function readAnchors(path, offset) {
    const length = Math.min(ANCHOR_BYTES, offset);
    if (length <= 0) return { head: Buffer.alloc(0), anchor: Buffer.alloc(0) };
    const handle = await openImpl(path, "r");
    try {
      const head = Buffer.alloc(length);
      const anchor = Buffer.alloc(length);
      const first = await handle.read(head, 0, length, 0);
      const second = offset > length ? await handle.read(anchor, 0, length, offset - length) : null;
      stats.bytesRead += first.bytesRead + (second?.bytesRead ?? 0);
      const headBytes = head.subarray(0, first.bytesRead);
      return { head: headBytes, anchor: second ? anchor.subarray(0, second.bytesRead) : headBytes };
    } finally {
      await handle.close();
    }
  }

  // 缺口超出上限：最早的并入覆盖起点（那之前的记录视为不完整），只留最近的 MAX_GAPS 个。
  function capGaps(gaps, coverageFrom) {
    let coverage = coverageFrom;
    while (gaps.length > MAX_GAPS) coverage = Math.max(coverage, gaps.shift().to);
    return coverage;
  }

  async function rebuild(path, info) {
    stats.rebuilds += 1;
    const start = Math.max(0, info.size - initialBytes);
    const ctx = { state: createState(), gaps: [], lastAt: null };
    const { consumed, firstAt } = await scan(path, start, info.size, start > 0, ctx);
    // 从中途开始的窗口：第一个读得出时间的完整行之前的记录不在缓存里。一个时间都读不出来时覆盖范围暂时未知（Infinity）。
    const coverageFrom = capGaps(ctx.gaps, start === 0 ? 0 : (firstAt ?? Infinity));
    const { head, anchor } = await readAnchors(path, consumed);
    return { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, offset: consumed, head, anchor, coverageFrom, gaps: ctx.gaps, lastAt: ctx.lastAt, state: ctx.state };
  }

  async function append(path, entry, info) {
    const before = await readAnchors(path, entry.offset);
    if (!before.head.equals(entry.head) || !before.anchor.equals(entry.anchor)) return null;
    const ctx = { state: entry.state, gaps: [...entry.gaps], lastAt: entry.lastAt };
    const { consumed, firstAt } = await scan(path, entry.offset, info.size, false, ctx);
    stats.appends += 1;
    const anchor = consumed === entry.offset ? entry.anchor : (await readAnchors(path, consumed)).anchor;
    // 覆盖起点未知的条目：追加部分第一个读出的时间之后的记录都在缓存里，以它为覆盖起点。
    const coverageFrom = capGaps(ctx.gaps, entry.coverageFrom === Infinity && firstAt !== null ? firstAt : entry.coverageFrom);
    return { ...entry, size: info.size, mtimeMs: info.mtimeMs, offset: consumed, anchor, coverageFrom, gaps: ctx.gaps, lastAt: ctx.lastAt };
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
     * 推进到文件当前末尾，返回 `{ state, coverageFrom, gaps, identity }`；文件不存在为 null。
     * state 与 gaps 是缓存里的同一份对象：调用方只读，不要修改。
     */
    read(path) {
      const run = (chains.get(path) ?? Promise.resolve()).then(() => advance(path));
      const settled = run.catch(() => {});
      chains.set(path, settled);
      void settled.then(() => { if (chains.get(path) === settled) chains.delete(path); });
      return run.then((entry) => (entry
        ? { state: entry.state, coverageFrom: entry.coverageFrom, gaps: entry.gaps, identity: `${entry.dev}:${entry.ino}:${entry.mtimeMs}:${entry.size}` }
        : null));
    },
    delete(path) { entries.delete(path); },
    has(path) { return entries.has(path); },
    get size() { return entries.size; },
    stats
  };
}
