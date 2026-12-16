import { chmod, copyFile, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { replaceFile, withFileLock } from "../../sdk/service.mjs";

export const TODO_FILE_NAME = "todo.json";
export const MAX_ITEMS = 500;
export const MAX_TEXT_LENGTH = 500;
const FILE_LIMIT = 1024 * 1024;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const queues = new Map();

// 同一进程内先排队，再拿跨进程文件锁（<file>.lock）：三个宿主共用一个后台进程，
// 但 CLI / 旧版本进程也可能同时写；锁内重新读文件再改，谁也不会用旧快照覆盖对方。
function serialize(path, operation, timeoutMs) {
  const key = resolve(path);
  const pending = (queues.get(key) ?? Promise.resolve()).catch(() => {})
    .then(() => withFileLock(key, operation, { timeoutMs }));
  queues.set(key, pending);
  return pending.finally(() => { if (queues.get(key) === pending) queues.delete(key); });
}

function invalid(message) {
  return Object.assign(new Error(message), { code: "RPC_INVALID_PARAMS" });
}

/** 去掉换行与首尾空白，截到上限；空文本返回 ""。 */
export function normalizeText(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT_LENGTH);
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" && ID_PATTERN.test(raw.id) ? raw.id : null;
  const text = normalizeText(raw.text);
  if (!id || !text) return null;
  const createdAt = Number.isSafeInteger(raw.createdAt) && raw.createdAt > 0 ? raw.createdAt : 0;
  return { id, text, done: raw.done === true, createdAt };
}

/** 去重、丢弃无效项，并把已完成的稳定地排到未完成之后（各自保持原有相对顺序）。 */
export function normalizeItems(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const open = [];
  const done = [];
  for (const raw of value) {
    const item = normalizeItem(raw);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    (item.done ? done : open).push(item);
    if (seen.size >= MAX_ITEMS) break;
  }
  return [...open, ...done];
}

/**
 * 纯手工维护的待办清单：一个扁平数组，存在 <dataDir>/todo.json（0600，临时文件 + rename 原子替换）。
 * 每次修改都在文件锁内「重读 → 改 → 写」；返回 { revision, items }，revision 每写一次加一。
 */
export class TodoStore {
  constructor({ dataDir, path, now = Date.now, randomUUIDImpl = randomUUID, lockTimeoutMs = 5000 } = {}) {
    if (!path && !dataDir) throw new TypeError("TodoStore 需要 dataDir 或 path");
    this.path = path ?? join(dataDir, TODO_FILE_NAME);
    this.now = now;
    this.randomUUIDImpl = randomUUIDImpl;
    this.lockTimeoutMs = lockTimeoutMs;
  }

  /** 读当前内容；文件缺失为空清单，损坏时标出 corrupt 但不改动原文件。 */
  async read() {
    let contents;
    try {
      contents = await readFile(this.path, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return { revision: 0, items: [] };
      throw error;
    }
    try {
      if (Buffer.byteLength(contents) > FILE_LIMIT) throw new Error("too large");
      const parsed = JSON.parse(contents);
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.items)) throw new Error("bad shape");
      const revision = Number.isSafeInteger(parsed.revision) && parsed.revision >= 0 ? parsed.revision : 0;
      return { revision, items: normalizeItems(parsed.items) };
    } catch {
      return { revision: 0, items: [], corrupt: true };
    }
  }

  async list() {
    const { revision, items } = await this.read();
    return { revision, items };
  }

  async add(text) {
    const value = normalizeText(text);
    if (!value) throw invalid("待办内容不能为空");
    return this.#mutate((items) => {
      if (items.length >= MAX_ITEMS) throw Object.assign(new Error(`最多 ${MAX_ITEMS} 条待办`), { code: "TODO_FULL" });
      const item = { id: this.#newId(), text: value, done: false, createdAt: this.now() };
      const firstDone = items.findIndex((entry) => entry.done);
      // 新增的排在未完成的最后、已完成的前面。
      if (firstDone < 0) items.push(item); else items.splice(firstDone, 0, item);
      return items;
    });
  }

  async update(id, { text, done } = {}) {
    checkId(id);
    if (text === undefined && done === undefined) throw invalid("没有要修改的字段");
    if (done !== undefined && typeof done !== "boolean") throw invalid("done 必须是布尔值");
    const value = text === undefined ? undefined : normalizeText(text);
    if (value === "") throw invalid("待办内容不能为空");
    return this.#mutate((items) => {
      const item = items.find((entry) => entry.id === id);
      if (!item) return items;
      if (value !== undefined) item.text = value;
      if (done !== undefined && item.done !== done) {
        // 勾选完成：移到已完成的最上面；取消完成：回到未完成的最后。
        items.splice(items.indexOf(item), 1);
        item.done = done;
        const firstDone = items.findIndex((entry) => entry.done);
        if (firstDone < 0) items.push(item); else items.splice(firstDone, 0, item);
      }
      return items;
    });
  }

  async remove(id) {
    checkId(id);
    return this.#mutate((items) => items.filter((entry) => entry.id !== id));
  }

  /** 把 id 挪到 beforeId 前面；beforeId 为 null 时挪到同组（未完成 / 已完成）的最后。 */
  async move(id, beforeId = null) {
    checkId(id);
    if (beforeId !== null) checkId(beforeId);
    if (beforeId === id) throw invalid("不能挪到自己前面");
    return this.#mutate((items) => {
      const index = items.findIndex((entry) => entry.id === id);
      if (index < 0) return items;
      const [item] = items.splice(index, 1);
      let target = beforeId === null ? -1 : items.findIndex((entry) => entry.id === beforeId);
      if (target < 0) {
        // 找不到目标（可能已被另一处删掉）或明确挪到末尾：放到同组的最后，分组由 normalizeItems 保证。
        const firstDone = items.findIndex((entry) => entry.done);
        target = item.done || firstDone < 0 ? items.length : firstDone;
      }
      items.splice(target, 0, item);
      return items;
    });
  }

  async clearDone() {
    return this.#mutate((items) => items.filter((entry) => !entry.done));
  }

  #newId() {
    return this.randomUUIDImpl().replace(/-/g, "").slice(0, 16);
  }

  #mutate(change) {
    return serialize(this.path, async () => {
      const current = await this.read();
      if (current.corrupt) await this.#preserveCorrupt();
      const items = normalizeItems(change(current.items.map((item) => ({ ...item }))));
      const next = { version: 1, revision: current.revision + 1, items };
      await this.#write(next);
      return { revision: next.revision, items };
    }, this.lockTimeoutMs);
  }

  // 文件损坏时先原样备份一份再写新内容，手工维护的数据不会被静默清空。
  async #preserveCorrupt() {
    const backup = `${this.path}.corrupt-${this.now()}`;
    await copyFile(this.path, backup).catch(() => {});
  }

  async #write(data) {
    const serialized = `${JSON.stringify(data, null, 2)}\n`;
    if (Buffer.byteLength(serialized) > FILE_LIMIT) throw Object.assign(new Error("待办清单过大"), { code: "TODO_FULL" });
    const directory = dirname(this.path);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, `.todo-${process.pid}-${this.randomUUIDImpl()}.tmp`);
    try {
      await writeFile(temporary, serialized, { mode: 0o600, flag: "wx" });
      await replaceFile(temporary, this.path);
      await chmod(this.path, 0o600).catch(() => {});
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
  }
}

function checkId(id) {
  if (typeof id !== "string" || !ID_PATTERN.test(id)) throw invalid("id 无效");
}
