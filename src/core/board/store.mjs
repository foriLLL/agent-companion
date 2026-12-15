import { randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, open, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { withFileLock } from "../fs/file-lock.mjs";
import { replaceFile } from "../fs/replace-file.mjs";
import { boardError } from "./contracts.mjs";

/**
 * 任务看板跨进程事务存储（v2）。
 *
 * 文件（同一数据目录，按宿主 storageSuffix 区分）：
 * - `task-board{suffix}.v2.json`：v2 看板（本模块是唯一写入器）；
 * - `task-board{suffix}.json`：v1 看板，只读；首次有效写入时在锁内迁移到 v2，并另存一份冻结备份
 *   `task-board{suffix}.v1-backup.json`。v1 文件原样保留，回滚到旧版本时旧写入器只会改它，碰不到 v2 数据。
 *   迁移严格：缺少 tasks、结构非法一律 BOARD_CORRUPT；条目全部保留、绝不静默截断，迁移后的文档超出容量时拒绝迁移；
 *   备份与 v2 文档先各自写好并 fsync 临时文件，最终发布前一刻复核 v1 文件身份（inode / mtime / size），
 *   期间被旧写入器改过就丢弃临时文件、重新读取再迁移；
 * - `task-recent{suffix}.json`：最近打开的会话（Option+Tab 顺序），同样经跨进程文件锁写入。
 *
 * 事务红线：
 * - 只有 ENOENT 允许当作空看板；损坏、未知的新版本、超过 1 MiB、权限异常一律报 BOARD_CORRUPT 并拒写；
 * - 读（read）没有任何写盘副作用；
 * - 写在文件锁内重新读取并严格校验 → 校验 ifRevision → 应用确定性修改 → 无变化直接返回 →
 *   revision + 1 → 同目录 0600 临时文件 → fsync → 原子替换。耗时的会话查询由调用方在锁外完成。
 */

export const BOARD_VERSION = 2;
export const MAX_ACTIVE_TASKS = 100;
export const MAX_ARCHIVED_TASKS = 500;
export const MAX_SUPPRESSED = 500;
export const MAX_TRASH = 50;
export const TRASH_TTL_MS = 7 * 24 * 60 * 60_000;
export const MAX_RECENT = 100;
export const BOARD_FILE_LIMIT = 1024 * 1024;
export const NAME_LIMIT = 120;
export const GROUP_LIMIT = 60;
export const COLOR_COUNT = 8;
const LOCK_TIMEOUT_MS = 5000;

export function boardPaths({ dataDir, storageSuffix = "" }) {
  return Object.freeze({
    board: join(dataDir, `task-board${storageSuffix}.v2.json`),
    legacy: join(dataDir, `task-board${storageSuffix}.json`),
    backup: join(dataDir, `task-board${storageSuffix}.v1-backup.json`),
    recent: join(dataDir, `task-recent${storageSuffix}.json`)
  });
}

export function normalizeName(value, limit = NAME_LIMIT) {
  if (typeof value !== "string") return null;
  const name = value.replace(/\s+/g, " ").trim().slice(0, limit);
  return name || null;
}

const time = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);

/** v2 任务记录严格校验：任一字段非法返回 null（调用方据此判定文件损坏）。 */
export function parseTaskRecord(raw, isValidId) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.threadId !== "string" || !isValidId(raw.threadId)) return null;
  if (!Number.isInteger(raw.color) || raw.color < 0 || raw.color >= COLOR_COUNT) return null;
  const addedAt = time(raw.addedAt);
  const seenAt = time(raw.seenAt);
  if (!addedAt || !seenAt) return null;
  for (const key of ["customName", "suggestedName", "projectId", "group"]) {
    if (raw[key] !== null && raw[key] !== undefined && typeof raw[key] !== "string") return null;
  }
  if (raw.archivedAt !== null && raw.archivedAt !== undefined && !time(raw.archivedAt)) return null;
  if (raw.pinned !== undefined && typeof raw.pinned !== "boolean") return null;
  return {
    threadId: raw.threadId,
    customName: normalizeName(raw.customName),
    suggestedName: normalizeName(raw.suggestedName),
    projectId: typeof raw.projectId === "string" && raw.projectId.length <= 1024 ? raw.projectId : null,
    group: normalizeName(raw.group, GROUP_LIMIT),
    color: raw.color,
    pinned: raw.pinned === true,
    addedAt,
    seenAt,
    archivedAt: time(raw.archivedAt),
    ...(raw.keepArchived === true ? { keepArchived: true } : {})
  };
}

/** v1 任务（宽松，沿用旧版的白名单与默认值）→ v2 记录；无效项返回 null 由迁移丢弃。 */
function migrateV1Task(raw, isValidId, now) {
  if (!raw || typeof raw !== "object") return null;
  const threadId = String(raw.threadId ?? "");
  if (!isValidId(threadId)) return null;
  const addedAt = time(raw.addedAt) ?? now;
  return {
    threadId,
    customName: normalizeName(raw.customName),
    suggestedName: normalizeName(raw.suggestedName),
    projectId: typeof raw.projectId === "string" && raw.projectId.length <= 1024 ? raw.projectId : null,
    group: null,
    color: Number.isInteger(raw.color) && raw.color >= 0 && raw.color < COLOR_COUNT ? raw.color : 0,
    pinned: false,
    addedAt,
    seenAt: time(raw.seenAt) ?? addedAt,
    archivedAt: null,
    ...(raw.keepArchived === true ? { keepArchived: true } : {})
  };
}

function parseSuppression(raw, isValidId) {
  if (!raw || typeof raw !== "object" || typeof raw.threadId !== "string" || !isValidId(raw.threadId) || !time(raw.at)) return null;
  return { threadId: raw.threadId, at: raw.at, ...(typeof raw.key === "string" && raw.key.length <= 1024 ? { key: raw.key } : {}) };
}

function parseTrash(raw, isValidId) {
  if (!raw || typeof raw !== "object" || typeof raw.token !== "string" || !/^[A-Za-z0-9_-]{6,64}$/.test(raw.token)) return null;
  const task = parseTaskRecord(raw.task, isValidId);
  if (!task || !Number.isSafeInteger(raw.index) || raw.index < 0 || !time(raw.removedAt)) return null;
  return { token: raw.token, task, index: raw.index, removedAt: raw.removedAt };
}

export function emptyBoard() {
  return { version: BOARD_VERSION, revision: 0, tasks: [], suppressed: [], trash: [] };
}

function corrupt(path, reason, cause) {
  return boardError("BOARD_CORRUPT", `看板文件 ${basename(path)} 无法安全读取（${reason}），已拒绝写入以免覆盖数据`, {
    reason, path, ...(cause ? { cause } : {})
  });
}

function parseList(list, parse, path, field) {
  if (!Array.isArray(list)) throw corrupt(path, `${field} 不是数组`);
  const items = list.map(parse);
  if (items.some((item) => item === null)) throw corrupt(path, `${field} 含无效条目`);
  return items;
}

/** 严格解析 v2 文档。 */
export function parseBoardDocument(data, { path, isValidId }) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw corrupt(path, "顶层不是对象");
  if (data.version !== BOARD_VERSION) {
    throw corrupt(path, Number.isInteger(data.version) && data.version > BOARD_VERSION ? `来自更新版本的格式 v${data.version}` : "版本号无效");
  }
  if (!Number.isSafeInteger(data.revision) || data.revision < 0) throw corrupt(path, "revision 无效");
  const tasks = parseList(data.tasks, (raw) => parseTaskRecord(raw, isValidId), path, "tasks");
  if (new Set(tasks.map((task) => task.threadId)).size !== tasks.length) throw corrupt(path, "tasks 含重复会话");
  return {
    version: BOARD_VERSION,
    revision: data.revision,
    tasks,
    suppressed: parseList(data.suppressed ?? [], (raw) => parseSuppression(raw, isValidId), path, "suppressed"),
    trash: parseList(data.trash ?? [], (raw) => parseTrash(raw, isValidId), path, "trash")
  };
}

/**
 * v1 文档 → v2 内存结构（不写盘）。结构严格：顶层必须是对象、tasks 必须是数组（缺失不当成空看板）；
 * 单个条目沿用旧版的宽松语义（无效 id、重复项丢弃，旧版本自己也不认它们），有效条目全部保留、不截断——
 * 超出容量由写入时的容量检查拒绝迁移。
 */
export function migrateV1Document(data, { path, isValidId, now = Date.now() }) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw corrupt(path, "顶层不是对象");
  if (data.version !== undefined && data.version !== 1) throw corrupt(path, "版本号无效");
  if (!Array.isArray(data.tasks)) throw corrupt(path, data.tasks === undefined ? "缺少 tasks" : "tasks 不是数组");
  if (data.revision !== undefined && (!Number.isSafeInteger(data.revision) || data.revision < 0)) throw corrupt(path, "revision 无效");
  const tasks = [];
  const seen = new Set();
  for (const raw of data.tasks) {
    const task = migrateV1Task(raw, isValidId, now);
    if (!task || seen.has(task.threadId)) continue;
    seen.add(task.threadId);
    tasks.push(task);
  }
  return {
    version: BOARD_VERSION,
    revision: data.revision ?? 0,
    tasks,
    suppressed: [],
    trash: []
  };
}

/**
 * 读取文件原文：ENOENT 返回 null，其它异常（权限等）与超限一律视为不可安全读取。
 * 返回 `{ bytes, text, stamp }`；stamp 取自读内容的同一个句柄，与内容一一对应。
 */
async function readBoundedFile(path) {
  let handle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw corrupt(path, error?.code === "EACCES" || error?.code === "EPERM" ? "没有读取权限" : `读取失败 ${error?.code ?? ""}`.trim(), error?.code);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw corrupt(path, "不是普通文件");
    if (info.size > BOARD_FILE_LIMIT) throw corrupt(path, "超过 1 MiB");
    const bytes = await handle.readFile();
    if (bytes.length > BOARD_FILE_LIMIT) throw corrupt(path, "超过 1 MiB");
    return { bytes, text: bytes.toString("utf8"), stamp: stampOf(info) };
  } catch (error) {
    if (error?.code === "BOARD_CORRUPT") throw error;
    throw corrupt(path, `读取失败 ${error?.code ?? ""}`.trim(), error?.code);
  } finally {
    await handle.close();
  }
}

async function readBounded(path) {
  return (await readBoundedFile(path))?.text ?? null;
}

function parseJson(text, path) {
  try { return JSON.parse(text); } catch { throw corrupt(path, "不是有效 JSON"); }
}

const stampOf = (info) => `${info.ino}:${info.mtimeMs}:${info.size}`;

async function fileStamp(path) {
  try {
    return stampOf(await stat(path));
  } catch (error) {
    return error?.code === "ENOENT" ? "-" : "x";
  }
}

const MIGRATION_ATTEMPTS = 3;

/** 在 path 同目录写好 0600 临时文件并 fsync，返回临时文件路径（调用方负责发布或删除）。 */
async function stageFile(path, content, randomUUIDImpl) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${basename(path)}.${process.pid}-${randomUUIDImpl()}.tmp`);
  let handle;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = null;
    return temporary;
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/** 已就绪的临时文件原子替换到目标位置。 */
async function publishStaged(temporary, path) {
  await replaceFile(temporary, path);
  await chmod(path, 0o600);
}

/** 同目录 0600 临时文件 → fsync → 原子替换；失败时删除临时文件。 */
async function writeDurable(path, text, randomUUIDImpl) {
  const temporary = await stageFile(path, text, randomUUIDImpl);
  try { await publishStaged(temporary, path); }
  catch (error) { await unlink(temporary).catch(() => {}); throw error; }
}

function lockedError() {
  return boardError("FILE_LOCKED", "看板正被其他进程写入，请稍后重试", { retryable: true });
}

export class BoardStore {
  constructor({ paths, isValidId, now = Date.now, randomUUIDImpl = randomUUID, lockTimeoutMs = LOCK_TIMEOUT_MS, testHooks = null }) {
    if (!paths?.board || !paths?.legacy || !paths?.recent) throw new TypeError("BoardStore 需要 boardPaths() 给出的文件路径");
    if (typeof isValidId !== "function") throw new TypeError("BoardStore 需要会话 id 校验函数");
    this.paths = paths;
    this.isValidId = isValidId;
    this.now = now;
    this.randomUUIDImpl = randomUUIDImpl;
    this.lockTimeoutMs = lockTimeoutMs;
    // 只供测试在迁移复核前插入并发修改。
    this.testHooks = testHooks;
  }

  /** 只读：返回看板文档与它的来源（v2 / v1 / empty）。没有任何写盘副作用。 */
  async read() {
    const { legacy, ...document } = await this.#readSnapshot();
    return document;
  }

  // 读取看板；来源是 v1 时另带本次读取的原文字节与文件身份（只在锁内迁移时使用，不出现在 read() 的结果里）。
  async #readSnapshot() {
    const text = await readBounded(this.paths.board);
    if (text !== null) return { ...parseBoardDocument(parseJson(text, this.paths.board), { path: this.paths.board, isValidId: this.isValidId }), source: "v2" };
    const legacy = await readBoundedFile(this.paths.legacy);
    if (legacy !== null) {
      const document = migrateV1Document(parseJson(legacy.text, this.paths.legacy), { path: this.paths.legacy, isValidId: this.isValidId, now: this.now() });
      return { ...document, source: "v1", legacy };
    }
    return { ...emptyBoard(), source: "empty" };
  }

  /** 看板相关文件的身份戳（inode / mtime / size），供 watch 的轻量 stat 兜底与事件过滤。 */
  async stamp() {
    return (await Promise.all([fileStamp(this.paths.board), fileStamp(this.paths.legacy)])).join("|");
  }

  /**
   * 跨进程事务。apply(draft) 直接修改 draft（深拷贝）并返回 `{ changed, value }`；changed 为 false 时不写盘、不增加 revision。
   * ifRevision 给出且与锁内读到的 revision 不同时抛 REVISION_CONFLICT（零写入）。
   */
  async transact(apply, { ifRevision } = {}) {
    if (ifRevision !== undefined && (!Number.isSafeInteger(ifRevision) || ifRevision < 0)) {
      throw boardError("INVALID_ARGUMENT", "ifRevision 必须是非负整数");
    }
    return withFileLock(this.paths.board, async () => {
      for (let attempt = 1; ; attempt += 1) {
        const { legacy, ...current } = await this.#readSnapshot();
        if (ifRevision !== undefined && current.revision !== ifRevision) {
          throw boardError("REVISION_CONFLICT", `看板已更新到 revision ${current.revision}，请重新读取后再修改`, {
            revision: current.revision, expected: ifRevision
          });
        }
        const { source, ...document } = current;
        const draft = structuredClone(document);
        const outcome = (await apply(draft)) ?? {};
        if (!outcome.changed) return { board: current, changed: false, value: outcome.value };
        const now = this.now();
        draft.trash = draft.trash.filter((entry) => now - entry.removedAt < TRASH_TTL_MS).slice(-MAX_TRASH);
        draft.suppressed = draft.suppressed.slice(-MAX_SUPPRESSED);
        const active = draft.tasks.filter((task) => task.archivedAt === null).length;
        if (active > MAX_ACTIVE_TASKS) {
          throw boardError("TASK_BOARD_FULL", source === "v1"
            ? `旧版看板有 ${active} 个活跃任务，超过 ${MAX_ACTIVE_TASKS} 个的上限，已拒绝迁移；请先归档或移除一些（不会截断任何任务）`
            : `看板最多保留 ${MAX_ACTIVE_TASKS} 个活跃任务，请先完成或归档一些`);
        }
        if (draft.tasks.length - active > MAX_ARCHIVED_TASKS) throw boardError("ARCHIVE_FULL", `归档最多保留 ${MAX_ARCHIVED_TASKS} 个任务，请先移除一些归档`);
        const next = { version: BOARD_VERSION, revision: current.revision + 1, tasks: draft.tasks, suppressed: draft.suppressed, trash: draft.trash };
        // 写出前按同一套规则自检，保证写出去的文件下次一定读得回来。
        parseBoardDocument(next, { path: this.paths.board, isValidId: this.isValidId });
        const text = `${JSON.stringify(next, null, 2)}\n`;
        if (Buffer.byteLength(text) > BOARD_FILE_LIMIT) throw boardError("BOARD_TOO_LARGE", "看板文件将超过 1 MiB，已拒绝写入");
        if (source === "v1") {
          if (!await this.#migrate(legacy, text, attempt)) {
            if (attempt >= MIGRATION_ATTEMPTS) {
              throw boardError("REVISION_CONFLICT", "旧版看板在迁移期间被反复修改，已放弃本次迁移，请稍后重试", { revision: current.revision });
            }
            continue;
          }
        } else {
          await writeDurable(this.paths.board, text, this.randomUUIDImpl);
        }
        return { board: { ...next, source: "v2" }, changed: true, value: outcome.value };
      }
    }, { timeoutMs: this.lockTimeoutMs, randomUUIDImpl: this.randomUUIDImpl, onTimeout: lockedError });
  }

  /**
   * v1 → v2 迁移的发布：先把耗时的部分全部做完——v1 原文备份与 v2 文档各自写好同目录 0600 临时文件并 fsync，
   * 再复核 v1 文件身份（inode / mtime / size）；发布备份（hard-link）之后、发布 v2 文档（rename）之前再复核一次，
   * 两次复核之间的异步 link 也不会留出窗口。v1 文件不受本锁保护（旧版本写入器不认它），期间被改过就丢弃临时文件、
   * 返回 false 由调用方按新内容重来，绝不把旧内容迁走。
   * 备份写入的就是本次读取、校验并迁移的那份字节；备份已存在时不覆盖（hard-link 独占发布，保留最早的那份）。
   * 并发边界：旧写入器不参与本锁，最后一次复核与 rename 之间（一次系统调用的间隔）它仍可能写入 v1；这次写入不会丢——
   * v1 原文件始终原样保留，迁移后的 v2 只是不包含它（与旧版本自己的读改写竞态同级），不能靠锁消除。
   */
  async #migrate(legacy, text, attempt) {
    const staged = [];
    try {
      staged.push(await stageFile(this.paths.backup, legacy.bytes, this.randomUUIDImpl));
      staged.push(await stageFile(this.paths.board, text, this.randomUUIDImpl));
      await this.testHooks?.beforeMigrate?.({ attempt, staged: [...staged] });
      if (await fileStamp(this.paths.legacy) !== legacy.stamp) return false;
      let linked = false;
      try { await link(staged[0], this.paths.backup); linked = true; }
      catch (error) { if (error?.code !== "EEXIST") throw error; }
      await this.testHooks?.beforePublish?.({ attempt });
      // 最终发布前再复核一次：备份的 hard-link 是异步的，期间旧写入器可能改过 v1。变了就撤回本次刚发布的备份
      // （只在它仍是我们这次的那个 inode 时才删），下一轮按新内容重来，备份始终是真正迁移的那份原文。
      if (await fileStamp(this.paths.legacy) !== legacy.stamp) {
        if (linked) {
          const [published, ours] = await Promise.all([lstat(this.paths.backup).catch(() => null), lstat(staged[0]).catch(() => null)]);
          if (published && ours && published.ino === ours.ino && published.dev === ours.dev) await unlink(this.paths.backup).catch(() => {});
        }
        return false;
      }
      await publishStaged(staged[1], this.paths.board);
      staged.pop();
      return true;
    } finally {
      for (const temporary of staged) await unlink(temporary).catch(() => {});
    }
  }

  /** 最近打开的会话：读失败或损坏时返回空列表（只影响切换顺序，不影响看板）。 */
  async readRecent() {
    try {
      const text = await readBounded(this.paths.recent);
      if (text === null) return [];
      return normalizeRecent(JSON.parse(text)?.recent, this.isValidId);
    } catch {
      return [];
    }
  }

  /** 记一次打开：在跨进程锁内移到最前；已经在最前时不写盘。损坏的文件拒绝覆盖。 */
  async visit(id) {
    if (!this.isValidId(id)) throw boardError("INVALID_ID", "会话 id 无效");
    return withFileLock(this.paths.recent, async () => {
      const text = await readBounded(this.paths.recent);
      const recent = text === null ? [] : normalizeRecent(parseJson(text, this.paths.recent)?.recent, this.isValidId);
      if (recent[0] === id) return recent;
      const next = normalizeRecent([id, ...recent.filter((item) => item !== id)], this.isValidId);
      await writeDurable(this.paths.recent, `${JSON.stringify({ version: 1, recent: next }, null, 2)}\n`, this.randomUUIDImpl);
      return next;
    }, { timeoutMs: this.lockTimeoutMs, randomUUIDImpl: this.randomUUIDImpl, onTimeout: lockedError });
  }
}

function normalizeRecent(value, isValidId) {
  if (!Array.isArray(value)) return [];
  const recent = [];
  for (const id of value) {
    if (typeof id !== "string" || !isValidId(id) || recent.includes(id)) continue;
    recent.push(id);
    if (recent.length >= MAX_RECENT) break;
  }
  return recent;
}
