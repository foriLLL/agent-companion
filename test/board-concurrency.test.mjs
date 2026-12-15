import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BoardStore, boardPaths, parseBoardDocument } from "../src/core/board/store.mjs";

const WRITER = fileURLToPath(new URL("../scripts/fixtures/board-writer.mjs", import.meta.url));
const isValidId = (id) => /^[a-z0-9-]{8,}$/.test(id);
const WRITERS = 8;
const WRITES = 50;

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), "board-concurrency-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WRITER, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr, pid: child.pid }));
  });
}

async function seed(store) {
  await store.transact((draft) => {
    for (let writer = 0; writer < WRITERS; writer += 1) {
      draft.tasks.push({ threadId: `writer-${String(writer).padStart(4, "0")}`, customName: null, suggestedName: null, projectId: null,
        group: null, color: writer % 8, pinned: false, addedAt: 1_000 + writer, seenAt: 1_000, archivedAt: null });
    }
    return { changed: true };
  });
}

test(`${WRITERS} 个真实子进程各执行 ${WRITES} 次确定性写入：零丢失、零损坏，revision 与有效更新数严格一致`, { timeout: 120_000 }, async (t) => {
  const dataDir = await temporary(t);
  const store = new BoardStore({ paths: boardPaths({ dataDir }), isValidId });
  await seed(store);
  const results = await Promise.all(Array.from({ length: WRITERS }, (_, writer) => run([dataDir, String(writer), String(WRITES)])));
  for (const result of results) assert.equal(result.code, 0, result.stderr);

  const raw = JSON.parse(await readFile(boardPaths({ dataDir }).board, "utf8"));
  const board = parseBoardDocument(raw, { path: "board", isValidId });
  assert.equal(board.revision, 1 + WRITERS * WRITES, "每一次有效写入都基于上一次的结果，revision 一次不少");
  assert.equal(board.tasks.length, WRITERS);
  for (let writer = 0; writer < WRITERS; writer += 1) {
    const task = board.tasks.find((item) => item.threadId === `writer-${String(writer).padStart(4, "0")}`);
    assert.equal(task.customName, `w${writer}-${WRITES - 1}`);
    assert.equal(task.seenAt, 1_000 + WRITES, "每个写入器的 50 次自增全部保留");
  }
});

test("写入器在持锁期间崩溃：遗留的锁按「owner 已退出」回收，看板保持上一次的完整内容", { timeout: 60_000 }, async (t) => {
  const dataDir = await temporary(t);
  const store = new BoardStore({ paths: boardPaths({ dataDir }), isValidId, lockTimeoutMs: 10_000 });
  await seed(store);
  const crashed = await run([dataDir, "0", "1", "crash"]);
  assert.equal(crashed.code, 3);
  const lock = JSON.parse(await readFile(`${boardPaths({ dataDir }).board}.lock`, "utf8"));
  assert.equal(lock.pid, crashed.pid, "崩溃的写入器留下了锁");
  const { board } = await store.transact((draft) => { draft.tasks[0].pinned = true; return { changed: true }; });
  assert.equal(board.revision, 2);
  assert.equal(board.tasks.length, WRITERS);
  assert.equal(board.tasks[0].pinned, true);
});

test("死锁恢复：仍存活的进程持锁时按时报 FILE_LOCKED 且零写入；锁的持有者退出后立即恢复", { timeout: 60_000 }, async (t) => {
  const dataDir = await temporary(t);
  const paths = boardPaths({ dataDir });
  const store = new BoardStore({ paths, isValidId, lockTimeoutMs: 200 });
  await seed(store);
  // 当前测试进程自己就是一个存活的持有者。
  await writeFile(`${paths.board}.lock`, JSON.stringify({ pid: process.pid }));
  await assert.rejects(store.transact((draft) => { draft.tasks[0].pinned = true; return { changed: true }; }), { code: "FILE_LOCKED", retryable: true });
  assert.equal((await store.read()).revision, 1);
  // 换成一个已经退出的进程：回收后写入成功。
  const gone = await run([dataDir, "0", "0"]);
  await writeFile(`${paths.board}.lock`, JSON.stringify({ pid: gone.pid }));
  const recovered = new BoardStore({ paths, isValidId, lockTimeoutMs: 5000 });
  const { board } = await recovered.transact((draft) => { draft.tasks[0].pinned = true; return { changed: true }; });
  assert.equal(board.revision, 2);
});

test("同一进程内的并发事务同样串行：ifRevision 冲突零写入", async (t) => {
  const dataDir = await temporary(t);
  const store = new BoardStore({ paths: boardPaths({ dataDir }), isValidId });
  await seed(store);
  const writes = Array.from({ length: 20 }, (_, index) => store.transact((draft) => {
    draft.tasks[index % WRITERS].seenAt += 1;
    return { changed: true };
  }));
  await Promise.all(writes);
  assert.equal((await store.read()).revision, 21);
  await assert.rejects(store.transact(() => ({ changed: true }), { ifRevision: 3 }), { code: "REVISION_CONFLICT", revision: 21, expected: 3 });
  assert.equal((await store.read()).revision, 21);
});
