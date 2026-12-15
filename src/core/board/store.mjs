import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, copyFile, mkdir, open, stat, unlink } from "node:fs/promises";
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
 *   `task-board{suffix}.v1-backup.json`。v1 文件原样保留，回滚到旧版本时旧写入器只会改它，碰不到 v2 数据；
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

/** v1 文档 → v2 内存结构（不写盘）。v1 本身就容忍无效项，这里沿用旧版语义丢弃它们。 */
export function migrateV1Document(data, { path, isValidId, now = Date.now() }) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw corrupt(path, "顶层不是对象");
  if (data.version !== undefined && data.version !== 1) throw corrupt(path, "版本号无效");
  if (data.tasks !== undefined && !Array.isArray(data.tasks)) throw corrupt(path, "tasks 不是数组");
  const tasks = [];
  const seen = new Set();
  for (const raw of data.tasks ?? []) {
    const task = migrateV1Task(raw, isValidId, now);
    if (!task || seen.has(task.threadId)) continue;
    seen.add(task.threadId);
    tasks.push(task);
    if (tasks.length >= MAX_ACTIVE_TASKS) break;
  }
  return {
    version: BOARD_VERSION,
    revision: Number.isSafeInteger(data.revision) && data.revision >= 0 ? data.revision : 0,
    tasks,
    suppressed: [],
    trash: []
  };
}

/** 读取文件文本：ENOENT 返回 null，其它异常（权限等）与超限一律视为不可安全读取。 */
async function readBounded(path) {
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
    return await handle.readFile("utf8");
  } catch (error) {
    if (error?.code === "BOARD_CORRUPT") throw error;
    throw corrupt(path, `读取失败 ${error?.code ?? ""}`.trim(), error?.code);
  } finally {
    await handle.close();
  }
}

function parseJson(text, path) {
  try { return JSON.parse(text); } catch { throw corrupt(path, "不是有效 JSON"); }
}

async function fileStamp(path) {
  try {
    const info = await stat(path);
    return `${info.ino}:${info.mtimeMs}:${info.size}`;
  } catch (error) {
    return error?.code === "ENOENT" ? "-" : "x";
  }
}

/** 同目录 0600 临时文件 → fsync → 原子替换；失败时删除临时文件。 */
async function writeDurable(path, text, randomUUIDImpl) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${basename(path)}.${process.pid}-${randomUUIDImpl()}.tmp`);
  let handle;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(text, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await replaceFile(temporary, path);
    await chmod(path, 0o600);
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

function lockedError() {
  return boardError("FILE_LOCKED", "看板正被其他进程写入，请稍后重试", { retryable: true });
}

export class BoardStore {
  constructor({ paths, isValidId, now = Date.now, randomUUIDImpl = randomUUID, lockTimeoutMs = LOCK_TIMEOUT_MS }) {
    if (!paths?.board || !paths?.legacy || !paths?.recent) throw new TypeError("BoardStore 需要 boardPaths() 给出的文件路径");
    if (typeof isValidId !== "function") throw new TypeError("BoardStore 需要会话 id 校验函数");
    this.paths = paths;
    this.isValidId = isValidId;
    this.now = now;
    this.randomUUIDImpl = randomUUIDImpl;
    this.lockTimeoutMs = lockTimeoutMs;
  }

  /** 只读：返回看板文档与它的来源（v2 / v1 / empty）。没有任何写盘副作用。 */
  async read() {
    const text = await readBounded(this.paths.board);
    if (text !== null) return { ...parseBoardDocument(parseJson(text, this.paths.board), { path: this.paths.board, isValidId: this.isValidId }), source: "v2" };
    const legacy = await readBounded(this.paths.legacy);
    if (legacy !== null) {
      return { ...migrateV1Document(parseJson(legacy, this.paths.legacy), { path: this.paths.legacy, isValidId: this.isValidId, now: this.now() }), source: "v1" };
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
      const current = await this.read();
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
      if (active > MAX_ACTIVE_TASKS) throw boardError("TASK_BOARD_FULL", `看板最多保留 ${MAX_ACTIVE_TASKS} 个活跃任务，请先完成或归档一些`);
      if (draft.tasks.length - active > MAX_ARCHIVED_TASKS) throw boardError("ARCHIVE_FULL", `归档最多保留 ${MAX_ARCHIVED_TASKS} 个任务，请先移除一些归档`);
      const next = { version: BOARD_VERSION, revision: current.revision + 1, tasks: draft.tasks, suppressed: draft.suppressed, trash: draft.trash };
      // 写出前按同一套规则自检，保证写出去的文件下次一定读得回来。
      parseBoardDocument(next, { path: this.paths.board, isValidId: this.isValidId });
      const text = `${JSON.stringify(next, null, 2)}\n`;
      if (Buffer.byteLength(text) > BOARD_FILE_LIMIT) throw boardError("BOARD_TOO_LARGE", "看板文件将超过 1 MiB，已拒绝写入");
      if (source === "v1") await this.#backupLegacy();
      await writeDurable(this.paths.board, text, this.randomUUIDImpl);
      return { board: { ...next, source: "v2" }, changed: true, value: outcome.value };
    }, { timeoutMs: this.lockTimeoutMs, randomUUIDImpl: this.randomUUIDImpl, onTimeout: lockedError });
  }

  // 首次迁移前冻结一份 v1 原文；备份已存在时不覆盖（保留最早的那份）。
  async #backupLegacy() {
    try {
      await copyFile(this.paths.legacy, this.paths.backup, fsConstants.COPYFILE_EXCL);
      await chmod(this.paths.backup, 0o600);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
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
