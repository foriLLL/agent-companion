import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

/**
 * 只读 SQLite 查询（宿主会话库：Antigravity 摘要库、T3 statev2.sqlite、Codex 全局状态库）。
 *
 * 优先用进程内的只读 SQLite：Node 的 node:sqlite（DatabaseSync），Bun 编译的 .app / Linux 版用 bun:sqlite；
 * 两者都不可用（例如 Node 22.13 之前未开启实验特性）时才退回 sqlite3 命令行。
 * - 进程内连接按库路径复用，空闲 30 秒自动关闭；每次查询（或一批查询）在一个短只读事务里完成，
 *   WAL 库每次都读到最新提交（不能用 immutable 快照替代实时读取）。
 * - 宿主关闭、没有 -wal/-shm 而目录又不可写时，只读打开会报 CANTOPEN(14)，退回 immutable=1 快照读（不缓存连接）。
 * - querySqliteBatch 把一批查询合并成一次读取：进程内一个事务；命令行时一个子进程。
 * 数据源只在库文件身份变化时才查询，库没变时零 SQL、零子进程。
 */

const execFileAsync = promisify(execFile);
const IDLE_CLOSE_MS = 30_000;
const BATCH_MARKER = "__agent_companion_batch__";

function sqliteBinary(platform = process.platform) {
  return platform === "darwin" ? "/usr/bin/sqlite3" : "sqlite3";
}

function sqliteImmutableUri(filePath) {
  if (/^[A-Za-z]:[\\/]|^\\\\/.test(String(filePath))) {
    return `${pathToFileURL(filePath).href}?mode=ro&immutable=1`;
  }
  return `file:${encodeURI(filePath)}?mode=ro&immutable=1`;
}

// node:sqlite 在 Node 22 里仍会打印 ExperimentalWarning：只吞掉这一条（控制面 CLI 的 stderr 要干净），其它警告照常。
async function importQuietly(specifier) {
  const original = process.emitWarning;
  process.emitWarning = function emitWarning(warning, ...rest) {
    const text = typeof warning === "string" ? warning : warning?.message;
    const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type ?? warning?.name;
    if (type === "ExperimentalWarning" && /SQLite/i.test(String(text))) return;
    return original.call(this, warning, ...rest);
  };
  try { return await import(specifier); } finally { process.emitWarning = original; }
}

let engine;
/** 进程内只读 SQLite 引擎：{ open(target) → { all(sql), close() } }；都不可用时为 null。 */
async function loadEngine() {
  if (engine !== undefined) return engine;
  engine = null;
  try {
    const { DatabaseSync } = await importQuietly("node:sqlite");
    if (typeof DatabaseSync === "function") {
      engine = {
        name: "node:sqlite",
        open(target) {
          const db = new DatabaseSync(target, { readOnly: true });
          return { all: (sql) => db.prepare(sql).all().map((row) => ({ ...row })), exec: (sql) => db.exec(sql), close: () => db.close() };
        }
      };
      return engine;
    }
  } catch {}
  if (globalThis.Bun) {
    try {
      const { Database } = await import("bun:sqlite");
      engine = {
        name: "bun:sqlite",
        open(target) {
          const db = new Database(target, { readonly: true });
          return { all: (sql) => db.query(sql).all(), exec: (sql) => db.exec(sql), close: () => db.close() };
        }
      };
    } catch {}
  }
  return engine;
}

const isCantOpen = (error) => {
  const primary = Number(error?.errcode ?? error?.code) & 0xff;
  // 建不了 -wal/-shm 时报 CANTOPEN(14)，或在 prepare 时报 READONLY_CANTINIT（低 8 位为 8）。
  return primary === 14 || primary === 8 || /\(14\)|unable to open|CANTOPEN|readonly database/i.test(String(error?.message ?? error));
};

// 按库路径复用的只读连接；immutable 快照不缓存（看不到之后的提交）。
const connections = new Map();

function release(path) {
  const entry = connections.get(path);
  if (!entry) return;
  connections.delete(path);
  clearTimeout(entry.timer);
  try { entry.db.close(); } catch {}
}

function touch(path, entry) {
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => release(path), IDLE_CLOSE_MS);
  entry.timer.unref?.();
}

// 库文件被替换（inode 变了）时缓存的连接还指着旧文件：按身份校验，不一致就重开。
const inodeOf = (path) => { try { return statSync(path).ino; } catch { return null; } };

function runEmbedded(sqliteEngine, path, statements) {
  const read = (db) => {
    if (statements.length === 1) return [db.all(statements[0])];
    // 一批查询在同一个只读事务里：彼此看到的是同一份快照。
    db.exec("BEGIN");
    try { return statements.map((sql) => db.all(sql)); } finally { try { db.exec("COMMIT"); } catch {} }
  };
  const ino = inodeOf(path);
  let entry = connections.get(path);
  if (entry && entry.ino !== ino) { release(path); entry = undefined; }
  if (!entry) {
    try {
      entry = { db: sqliteEngine.open(path), timer: null, ino };
      const result = read(entry.db);
      connections.set(path, entry);
      touch(path, entry);
      return result;
    } catch (error) {
      try { entry?.db.close(); } catch {}
      if (!isCantOpen(error)) throw error;
      const snapshot = sqliteEngine.open(sqliteImmutableUri(path));
      try { return read(snapshot); } finally { snapshot.close(); }
    }
  }
  try {
    const result = read(entry.db);
    touch(path, entry);
    return result;
  } catch (error) {
    // 连接可能因库被替换而失效：丢掉重开一次。
    release(path);
    if (!isCantOpen(error) && !/database disk image|file is not a database|no such table/i.test(String(error?.message))) throw error;
    return runEmbedded(sqliteEngine, path, statements);
  }
}

/** sqlite3 -json 连续输出的多个 JSON 数组（每个结果集一个；空结果不输出）→ 数组列表。 */
function parseJsonStream(text) {
  const values = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") inString = true;
    else if (char === "[") { if (depth === 0) start = index; depth += 1; }
    else if (char === "]") { depth -= 1; if (depth === 0 && start >= 0) { values.push(JSON.parse(text.slice(start, index + 1))); start = -1; } }
  }
  return values;
}

async function runCli(path, statements, { execFileImpl, binary, platform }) {
  const runExec = execFileImpl ?? execFileAsync;
  const bin = binary ?? sqliteBinary(platform);
  // 一批查询一个子进程：每条结果后跟一行标记，空结果集也能对上号。
  const sql = statements.length === 1 ? statements[0]
    : statements.map((statement) => `${statement.trim().replace(/;$/, "")};\nSELECT '${BATCH_MARKER}' AS ${BATCH_MARKER};`).join("\n");
  const run = (target) => runExec(bin, ["-readonly", "-json", target, sql], {
    timeout: 5000,
    maxBuffer: 16 * 1024 * 1024,
    ...(platform === "win32" ? { windowsHide: true } : {})
  });
  let stdout;
  try { ({ stdout } = await run(path)); }
  catch (error) {
    if (!/\(14\)|unable to open/i.test(String(error?.stderr ?? error?.message ?? error))) throw error;
    ({ stdout } = await run(sqliteImmutableUri(path)));
  }
  if (statements.length === 1) return [stdout.trim() ? JSON.parse(stdout) : []];
  const results = [];
  let current = [];
  for (const value of parseJsonStream(stdout)) {
    if (value.length === 1 && value[0]?.[BATCH_MARKER] === BATCH_MARKER) { results.push(current); current = []; }
    else current = value;
  }
  return results;
}

function useEmbeddedEngine({ execFileImpl, binary, useNodeSqlite, useEmbedded }) {
  if (useEmbedded !== undefined) return useEmbedded;
  if (useNodeSqlite !== undefined) return useNodeSqlite;
  return execFileImpl === undefined && binary === undefined;
}

/** 一条只读查询，返回行数组。options 里给了 execFileImpl / binary 时只走命令行（测试用）。 */
export async function querySqlite(path, sql, options = {}) {
  return (await querySqliteBatch(path, [sql], options))[0];
}

/** 一批只读查询合并成一次读取（同一快照），按顺序返回各自的行数组。 */
export async function querySqliteBatch(path, statements, options = {}) {
  const { platform = process.platform } = options;
  if (useEmbeddedEngine(options)) {
    const sqliteEngine = await loadEngine();
    if (sqliteEngine) return runEmbedded(sqliteEngine, path, statements);
  }
  return runCli(path, statements, { ...options, platform });
}

/** 关闭全部缓存的只读连接（进程退出、测试收尾）。 */
export function closeSqliteConnections() {
  for (const path of [...connections.keys()]) release(path);
}

export async function sqliteEngineName() {
  return (await loadEngine())?.name ?? "sqlite3-cli";
}
