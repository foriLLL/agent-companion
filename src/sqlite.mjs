import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function sqliteBinary(platform = process.platform) {
  return platform === "darwin" ? "/usr/bin/sqlite3" : "sqlite3";
}

let cachedNodeSqlite = undefined;
async function loadNodeSqlite() {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite;
  try {
    const mod = await import("node:sqlite");
    cachedNodeSqlite = typeof mod?.DatabaseSync === "function" ? mod.DatabaseSync : null;
  } catch {
    cachedNodeSqlite = null;
  }
  return cachedNodeSqlite;
}

function sqliteImmutableUri(filePath) {
  if (/^[A-Za-z]:[\\/]|^\\\\/.test(String(filePath))) {
    return `${pathToFileURL(filePath).href}?mode=ro&immutable=1`;
  }
  return `file:${encodeURI(filePath)}?mode=ro&immutable=1`;
}

async function queryViaNodeSqlite(DatabaseSync, filePath, sql, platform) {
  const execute = (target) => {
    const db = new DatabaseSync(target, { readOnly: true });
    try {
      return db.prepare(sql).all().map((row) => ({ ...row }));
    } finally {
      db.close();
    }
  };
  try {
    return execute(filePath);
  } catch (error) {
    // 建不了 -wal/-shm 时 node:sqlite 报 CANTOPEN(14)，或在 prepare 时报 READONLY_CANTINIT(1544，低 8 位为 8)。
    const primary = Number(error?.errcode) & 0xff;
    if (primary !== 14 && primary !== 8 && !/\(14\)|unable to open|CANTOPEN/i.test(String(error?.message ?? error))) throw error;
    return execute(sqliteImmutableUri(filePath, platform));
  }
}

// 库是 WAL 模式；宿主关闭、没有 -wal/-shm 时，只读连接建不了 shm 会报 CANTOPEN(14)，退回 immutable=1 快照读。
// Windows 没有自带 sqlite3 命令行，用 Node 内置的 node:sqlite（Node 22.13+）；macOS / Linux 保持原来的 sqlite3 CLI：
// 异步子进程不占 agent 主线程，Bun 编译的 .app / Linux 版也没有 node:sqlite。node:sqlite 不可用时同样退回 CLI。
export async function querySqlite(path, sql, {
  execFileImpl, binary, platform = process.platform,
  useNodeSqlite = platform === "win32" && execFileImpl === undefined && binary === undefined
} = {}) {
  if (useNodeSqlite) {
    const DatabaseSync = await loadNodeSqlite();
    if (DatabaseSync) return queryViaNodeSqlite(DatabaseSync, path, sql, platform);
  }
  const runExec = execFileImpl ?? execFileAsync;
  const bin = binary ?? sqliteBinary(platform);
  const run = (target) => runExec(bin, ["-readonly", "-json", target, sql], {
    timeout: 5000,
    maxBuffer: 16 * 1024 * 1024,
    ...(platform === "win32" ? { windowsHide: true } : {})
  });
  let stdout;
  try { ({ stdout } = await run(path)); }
  catch (error) {
    if (!/\(14\)|unable to open/i.test(String(error?.stderr ?? error?.message ?? error))) throw error;
    ({ stdout } = await run(sqliteImmutableUri(path, platform)));
  }
  return stdout.trim() ? JSON.parse(stdout) : [];
}
