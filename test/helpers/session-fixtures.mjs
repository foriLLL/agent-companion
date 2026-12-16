import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// 三个宿主会话数据源的最小真实磁盘夹具（session-source-conformance 与 bench-board 共用）。只写临时目录。

// ---------- Codex：sessions/YYYY/MM/DD/rollout-*.jsonl + session_index.jsonl ----------

export function codexEvent(timestamp, type, payload = {}) {
  return JSON.stringify({ timestamp, type: "event_msg", payload: { type, ...payload } });
}

export function codexItem(timestamp, payload) {
  return JSON.stringify({ timestamp, type: "response_item", payload });
}

const pad = (value) => String(value).padStart(2, "0");

/** UUIDv7 形式的会话 id：前 48 位是创建时间（毫秒），与 Codex 的日期目录对应。 */
export function codexThreadId(createdAt, serial) {
  const hex = createdAt.toString(16).padStart(12, "0");
  const tail = serial.toString(16).padStart(12, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-${tail}`;
}

export async function writeCodexRollout(codexHome, id, lines, { createdAt }) {
  const date = new Date(createdAt);
  const directory = join(codexHome, "sessions", String(date.getFullYear()), pad(date.getMonth() + 1), pad(date.getDate()));
  await mkdir(directory, { recursive: true });
  const path = join(directory, `rollout-${date.toISOString().slice(0, 19).replaceAll(":", "-")}-${id}.jsonl`);
  await writeFile(path, `${lines.join("\n")}\n`);
  return path;
}

export async function writeCodexIndex(codexHome, entries) {
  await writeFile(join(codexHome, "session_index.jsonl"), `${entries.map(({ id, title }) => JSON.stringify({ id, thread_name: title })).join("\n")}\n`);
}

// ---------- Antigravity：conversation_summaries.db（raw_summary 为 protobuf）+ brain/<id>/transcript.jsonl ----------

const varint = (value) => {
  const bytes = [];
  let rest = value;
  do {
    let byte = rest % 128;
    rest = Math.floor(rest / 128);
    if (rest) byte |= 0x80;
    bytes.push(byte);
  } while (rest);
  return Buffer.from(bytes);
};
export const pbField = (number, value) => {
  if (typeof value === "number") return Buffer.concat([varint(number * 8), varint(value)]);
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value), "utf8");
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
};
export const pbMessage = (...fields) => Buffer.concat(fields);
export const pbTime = (ms) => pbMessage(pbField(1, Math.floor(ms / 1000)), pbField(2, (ms % 1000) * 1e6));

/** CascadeTrajectorySummary：标题、修改时间、运行状态（1 空闲 / 2 运行）、创建时间；archived 写进注解（字段 15.4）。 */
export function antigravitySummary({ title = "", modifiedAt, status = 1, createdAt = modifiedAt, archived = false }) {
  return pbMessage(pbField(1, title), pbField(3, pbTime(modifiedAt)), pbField(5, status), pbField(7, pbTime(createdAt)),
    ...(archived ? [pbField(15, pbMessage(pbField(4, 1)))] : []));
}

// 和宿主一样每次写完就关闭连接：测试收尾删除临时目录时没有残留句柄（Windows 上打开的库文件删不掉）。
export function createAntigravityDb(dataDir) {
  const dbPath = join(dataDir, "conversation_summaries.db");
  const withDb = (fn) => { const db = new DatabaseSync(dbPath); try { return fn(db); } finally { db.close(); } };
  withDb((db) => db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, status TEXT, source TEXT, workspace_uris TEXT,
      last_modified_time TEXT, raw_summary BLOB, nesting_depth INTEGER NOT NULL DEFAULT 0, parent_conversation_id TEXT NOT NULL DEFAULT ''
    )`));
  return {
    put({ id, title = "", modifiedAt, status = 1, createdAt = modifiedAt, parent = "", archived = false }) {
      const raw = antigravitySummary({ title, modifiedAt, status, createdAt, archived });
      withDb((db) => db.prepare(`INSERT OR REPLACE INTO conversation_summaries
        (conversation_id, title, status, source, workspace_uris, last_modified_time, raw_summary, nesting_depth, parent_conversation_id)
        VALUES (?, ?, ?, 'CORTEX_TRAJECTORY_SOURCE_HUB', '["file:///work/repo"]', ?, ?, ?, ?)`).run(id, title, status === 2 ? "CASCADE_RUN_STATUS_RUNNING" : "CASCADE_RUN_STATUS_IDLE",
        new Date(modifiedAt).toISOString().replace("T", " ").replace("Z", "+00:00"), raw, parent ? 1 : 0, parent));
    },
    close() {}
  };
}

export async function writeAntigravityTranscript(dataDir, id, steps) {
  const logs = join(dataDir, "brain", id, ".system_generated", "logs");
  await mkdir(logs, { recursive: true });
  const path = join(logs, "transcript.jsonl");
  await writeFile(path, `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`);
  return path;
}
