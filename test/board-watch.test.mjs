import assert from "node:assert/strict";
import test from "node:test";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BoardStore } from "../src/core/board/store.mjs";
import { createBoardWatchHub } from "../src/core/board/watch.mjs";
import { createTestBoard, tempDir } from "./helpers/board.mjs";

const A = "01a18216-3b02-7db0-b394-9543cce4d535";
const B = "01a16ee9-4db8-79e2-87a3-af994b758350";

function memorySource() {
  const state = new Map();
  return {
    state,
    async canonicalId(id) { return id; },
    async aliases() { return []; },
    async titles() { return new Map(); },
    async status(id) { return { status: "running", updatedAt: 1, turnAt: 1, activity: state.get(id)?.activity ?? "思考中", summary: null }; },
    async plan(id) { return state.get(id)?.plan ?? null; },
    async trace(id) { return { turns: [{ start: 1, end: null, status: "running", segments: [] }], plan: null, step: state.get(id)?.traceStep }; },
    async stamp(id) { return JSON.stringify(state.get(id) ?? null); },
    async fingerprint(ids) { return JSON.stringify(ids.map((id) => state.get(id) ?? null)); }
  };
}

async function fixture(t, watchOptions = {}) {
  const dataDir = await tempDir(t, "board-watch-");
  const source = memorySource();
  const { controller, store, paths } = createTestBoard(t, { dataDir, source, watchOptions });
  await controller.mutate({ type: "add", threadId: A });
  return { dataDir, source, controller, store, paths };
}

test("另一个进程原子替换看板文件：挂起的 watch 立即返回新视图（目录监听，不靠轮询）", async (t) => {
  // stat 兜底调到 1 分钟，证明是文件事件唤醒的。
  const { controller, paths } = await fixture(t, { statIntervalMs: 60_000, sessionPollMs: 60_000 });
  const before = await controller.list();
  const waiting = controller.watch({ since: before.sig, waitMs: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  // 模拟 CLI：另一个 BoardStore 实例（同一份文件）写入，写法是临时文件 + rename。
  const other = new BoardStore({ paths, isValidId: (id) => /^[0-9a-f-]{36}$/.test(id) });
  const started = Date.now();
  await other.transact((draft) => { draft.tasks[0].customName = "CLI 改的名字"; return { changed: true }; });
  const next = await waiting;
  const elapsed = Date.now() - started;
  assert.equal(next.tasks[0].name, "CLI 改的名字");
  assert.equal(next.revision, before.revision + 1);
  assert.ok(elapsed < 1000, `CLI 写入到看板更新 ${elapsed}ms`);
  assert.ok(next.viewSeq > before.viewSeq);
  assert.equal(next.epoch, before.epoch);
});

test("等长的计划内容修改（看板 revision 不变）由会话指纹唤醒，视图签名变化", async (t) => {
  const { controller, source } = await fixture(t, { statIntervalMs: 60_000, sessionPollMs: 50 });
  source.state.set(A, { plan: { steps: [{ text: "实现 sessions", status: "in_progress" }] } });
  const before = await controller.list();
  const waiting = controller.watch({ since: before.sig, waitMs: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 80));
  source.state.set(A, { plan: { steps: [{ text: "实现 SESSIONS", status: "in_progress" }] } });
  const next = await waiting;
  assert.equal(next.revision, before.revision);
  assert.notEqual(next.sig, before.sig);
  assert.equal(next.tasks[0].plan.steps[0].text, "实现 SESSIONS");
});

test("事件丢失兜底：没有文件事件时 1–2 秒内由轻量 stat 发现变化", async (t) => {
  const watchImpl = () => ({ close() {}, on() {} });
  const { controller, paths } = await fixture(t, { watchImpl, statIntervalMs: 200, sessionPollMs: 60_000 });
  const before = await controller.list();
  const waiting = controller.watch({ since: before.sig, waitMs: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const other = new BoardStore({ paths, isValidId: () => true });
  const started = Date.now();
  await other.transact((draft) => { draft.tasks[0].pinned = true; return { changed: true }; });
  const next = await waiting;
  assert.equal(next.tasks[0].pinned, true);
  assert.ok(Date.now() - started < 2000);
});

test("同 revision 的复核：文件被替换成相同大小、相同 mtime 的内容时仍按 revision 判断；超时返回原视图且无盲区", async (t) => {
  const { controller, paths } = await fixture(t, { statIntervalMs: 60_000, sessionPollMs: 60_000 });
  const before = await controller.list();
  // 等待超时：没有变化时等满 waitMs 后返回同一签名（页面随即续订，不再额外等待）。
  const quiet = Date.now();
  const unchanged = await controller.watch({ since: before.sig, waitMs: 300 });
  assert.equal(unchanged.sig, before.sig);
  assert.ok(Date.now() - quiet >= 250);
  // 原子替换成内容不同但长度相同的文件。
  const waiting = controller.watch({ since: before.sig, waitMs: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const raw = JSON.parse(await (await import("node:fs/promises")).readFile(paths.board, "utf8"));
  raw.revision += 1;
  raw.tasks[0].color = (raw.tasks[0].color + 1) % 8;
  const temporary = join(paths.board, "..", ".manual.tmp");
  await writeFile(temporary, `${JSON.stringify(raw, null, 2)}\n`);
  await rename(temporary, paths.board);
  const next = await waiting;
  assert.equal(next.revision, before.revision + 1);
});

test("viewSeq / epoch：本进程写入立即唤醒等待者，viewSeq 单调递增；hub 只在有人等待时监听", async (t) => {
  const dataDir = await tempDir(t, "board-hub-");
  const { store } = createTestBoard(t, { dataDir, source: memorySource() });
  let watchers = 0;
  const hub = createBoardWatchHub({
    store, statIntervalMs: 60_000, sessionPollMs: 60_000,
    watchImpl: () => { watchers += 1; return { close() { watchers -= 1; }, on() {} }; }
  });
  t.after(() => hub.dispose());
  assert.equal(watchers, 0, "没有等待者时不监听");
  const first = hub.wait({ waitMs: 5000 });
  assert.equal(watchers, 1);
  const seq = hub.viewSeq;
  hub.bump("local");
  assert.deepEqual(await first, { changed: true, reason: "local" });
  assert.equal(hub.viewSeq, seq + 1);
  assert.equal(watchers, 0, "最后一个等待者离开后停止监听");
  const aborter = new AbortController();
  const aborted = hub.wait({ waitMs: 5000, signal: aborter.signal });
  aborter.abort(new Error("stop"));
  await assert.rejects(aborted, /stop/);
  assert.equal(hub.waiting, 0);
  assert.match(hub.epoch, /^[0-9a-f]{8}$/);
});

test("Trace 长轮询共享同一会话的戳轮询：会话变化时所有等待者一起返回新签名", async (t) => {
  const { controller, source } = await fixture(t);
  source.state.set(B, { traceStep: 1 });
  const first = await controller.trace(B);
  const waits = [controller.trace(B, { since: first.sig, waitMs: 5000 }), controller.trace(B, { since: first.sig, waitMs: 5000 })];
  await new Promise((resolve) => setTimeout(resolve, 60));
  source.state.set(B, { traceStep: 2, plan: { steps: [{ text: "新计划", status: "pending" }] } });
  const results = await Promise.all(waits);
  for (const result of results) assert.notEqual(result.sig, first.sig);
  assert.equal(typeof results[0].now, "number");
});
