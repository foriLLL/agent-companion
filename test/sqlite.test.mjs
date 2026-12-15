import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Stage 2 CR P1-02：并发首次查询共用一次引擎探测，不会有的走进程内、有的误走命令行。
test("sqlite：并发首次调用共用同一次引擎探测，结果一致", async () => {
  const fresh = await import(`../src/sqlite.mjs?engine-race=${Date.now()}`);
  const names = await Promise.all(Array.from({ length: 8 }, () => fresh.sqliteEngineName()));
  assert.equal(new Set(names).size, 1, `并发探测结果不一致：${names.join(", ")}`);
  assert.notEqual(names[0], "sqlite3-cli", "Node 22+ 应探测到进程内引擎");
});

// Stage 2 CR P1-03：只读打不开时，只有确认没有有效 WAL 才退回 immutable 快照。
test("sqlite：-wal 里还有提交时拒绝退回 immutable 快照（SQLITE_SNAPSHOT_UNSAFE），没有 WAL 才降级", async (t) => {
  const { querySqlite, immutableFallbackSafe } = await import("../src/sqlite.mjs");
  const dir = await mkdtemp(join(tmpdir(), "sqlite-wal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = join(dir, "state.db");
  await writeFile(db, "x");
  const calls = [];
  const execFileImpl = async (_binary, args) => {
    calls.push(args[2]);
    if (!String(args[2]).startsWith("file:")) { const error = new Error("fail"); error.stderr = "Error: unable to open database file (14)"; throw error; }
    return { stdout: "[{\"id\":1}]\n" };
  };
  assert.equal(immutableFallbackSafe(db), true, "没有 -wal：所有提交都在主库里");
  assert.deepEqual(await querySqlite(db, "SELECT 1", { execFileImpl, binary: "sqlite3" }), [{ id: 1 }]);
  await writeFile(`${db}-wal`, "");
  assert.equal(immutableFallbackSafe(db), true, "空 -wal 与不存在等价");
  await writeFile(`${db}-wal`, "pending-commit");
  assert.equal(immutableFallbackSafe(db), false);
  calls.length = 0;
  await assert.rejects(querySqlite(db, "SELECT 1", { execFileImpl, binary: "sqlite3" }), { code: "SQLITE_SNAPSHOT_UNSAFE", retryable: true });
  assert.deepEqual(calls, [db], "有未合并的 WAL 时不会再用 immutable URI 读旧快照");
});

test("sqlite：命令行多语句批次包在显式只读事务里，结果按语句对号", async () => {
  const { querySqliteBatch } = await import("../src/sqlite.mjs");
  let sql = null;
  const execFileImpl = async (_binary, args) => {
    sql = args[3];
    return { stdout: "[{\"a\":1}]\n[{\"__agent_companion_batch__\":\"__agent_companion_batch__\"}]\n[{\"__agent_companion_batch__\":\"__agent_companion_batch__\"}]\n" };
  };
  const results = await querySqliteBatch("/nope.db", ["SELECT 1 AS a", "SELECT 2 WHERE 0"], { execFileImpl, binary: "sqlite3" });
  assert.deepEqual(results, [[{ a: 1 }], []]);
  assert.match(sql, /^BEGIN DEFERRED;/);
  assert.match(sql, /COMMIT;$/);
});
