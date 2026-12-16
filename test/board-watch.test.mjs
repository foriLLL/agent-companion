import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BoardStore } from "../src/core/board/store.mjs";
import { replaceFile } from "../src/core/fs/replace-file.mjs";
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
  // 与真实写入方一样用 replaceFile：Windows 上目标文件正被读取（监听复核）时 rename 会暂时报 EPERM，需要重试。
  await replaceFile(temporary, paths.board);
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

// ---- 首次订阅竞态、同 revision / 同 mtime 复核、响应逆序、休眠恢复 ----

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";

const silentWatcher = () => ({ close() {}, on() {} });

function replaceBoardSync(path, edit) {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  edit(raw);
  const temporary = `${path}.manual-${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(raw, null, 2)}\n`);
  renameSync(temporary, path);
}

test("首次订阅竞态：读视图之后、监听建立之前别的进程写了看板，监听建立后立即复核并返回（不等 stat 兜底）", async (t) => {
  let paths;
  let raced = false;
  // 监听建立的那一刻（视图已读完）模拟另一个进程写入；没有文件事件、stat 兜底 1 分钟。
  const watchImpl = () => {
    if (!raced) { raced = true; replaceBoardSync(paths.board, (raw) => { raw.revision += 1; raw.tasks[0].customName = "监听前写入"; }); }
    return silentWatcher();
  };
  const fixtureResult = await fixture(t, { watchImpl, statIntervalMs: 60_000, sessionPollMs: 60_000 });
  paths = fixtureResult.paths;
  const before = await fixtureResult.controller.list();
  const started = Date.now();
  const next = await fixtureResult.controller.watch({ since: before.sig, waitMs: 10_000 });
  assert.equal(raced, true);
  assert.equal(next.tasks[0].name, "监听前写入");
  assert.ok(Date.now() - started < 2000, `${Date.now() - started}ms`);
});

test("首次订阅竞态（会话）：读视图之后会话指纹变化，监听建立后立即按等待者自己的基线返回", async (t) => {
  let source;
  let raced = false;
  const watchImpl = () => {
    if (!raced) { raced = true; source.state.set(A, { activity: "监听前开始的新活动" }); }
    return silentWatcher();
  };
  const fixtureResult = await fixture(t, { watchImpl, statIntervalMs: 60_000, sessionPollMs: 60_000 });
  source = fixtureResult.source;
  const before = await fixtureResult.controller.list();
  const started = Date.now();
  const next = await fixtureResult.controller.watch({ since: before.sig, waitMs: 10_000 });
  assert.equal(next.tasks[0].activity.label, "监听前开始的新活动");
  assert.ok(Date.now() - started < 2000, `${Date.now() - started}ms`);
});

test("首次订阅竞态（Trace）：读 Trace 之后、共享轮询建立之前会话变化，订阅后立即返回新签名", async (t) => {
  const { controller, source } = await fixture(t);
  source.state.set(B, { traceStep: 1 });
  const first = await controller.trace(B);
  const original = source.trace.bind(source);
  let raced = false;
  // 长轮询内部先记会话戳、再读 Trace：在读完 Trace、订阅之前改掉会话。
  source.trace = async (id) => {
    const value = await original(id);
    if (!raced) { raced = true; queueMicrotask(() => source.state.set(B, { traceStep: 2, plan: { steps: [{ text: "订阅前的新计划", status: "pending" }] } })); }
    return value;
  };
  const started = Date.now();
  const next = await controller.trace(B, { since: first.sig, waitMs: 10_000 });
  assert.equal(raced, true);
  assert.notEqual(next.sig, first.sig);
  assert.ok(Date.now() - started < 2000, `${Date.now() - started}ms`);
});

test("同 revision 的内容变化：文件被原子替换成 revision 相同、内容不同的版本，按文件身份戳发现", async (t) => {
  const { controller, paths } = await fixture(t, { statIntervalMs: 60_000, sessionPollMs: 60_000 });
  const before = await controller.list();
  const waiting = controller.watch({ since: before.sig, waitMs: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  replaceBoardSync(paths.board, (raw) => { raw.tasks[0].pinned = true; });
  const next = await waiting;
  assert.equal(next.revision, before.revision, "revision 没变");
  assert.equal(next.tasks[0].pinned, true);
  assert.notEqual(next.sig, before.sig);
});

test("身份戳看起来没变（mtime 粒度粗、size 相同、inode 不变的原地改写）：仍按 revision 复核", async (t) => {
  const dataDir = await tempDir(t, "board-watch-frozen-");
  const source = memorySource();
  const { requireHost } = await import("../src/adapters/index.mjs");
  const { createTaskBoardController } = await import("../src/core/board/controller.mjs");
  const { boardPaths } = await import("../src/core/board/store.mjs");
  const descriptor = requireHost("codex").descriptor;
  // 网络盘 / FAT 等粗粒度时间戳：身份戳在改写前后完全一样。
  class FrozenStampStore extends BoardStore { async stamp() { return "frozen"; } }
  const paths = boardPaths({ dataDir, storageSuffix: descriptor.storageSuffix });
  const store = new FrozenStampStore({ paths, isValidId: descriptor.isValidSessionId });
  const controller = createTaskBoardController({ hostInfo: descriptor, source, dataDir, isValidId: descriptor.isValidSessionId, store,
    logger: { info() {}, warn() {} }, watchOptions: { statIntervalMs: 60_000, sessionPollMs: 60_000 } });
  t.after(() => controller.dispose());
  await controller.mutate({ type: "add", threadId: A });
  const before = await controller.list();
  const info = await stat(paths.board);
  const waiting = controller.watch({ since: before.sig, waitMs: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const raw = JSON.parse(await readFile(paths.board, "utf8"));
  const text = `${JSON.stringify(raw, null, 2).replace(`"revision": ${raw.revision}`, `"revision": ${raw.revision + 1}`)}\n`;
  assert.equal(Buffer.byteLength(text), info.size, "改写前后长度相同");
  writeFileSync(paths.board, text);
  assert.equal((await stat(paths.board)).ino, info.ino, "原地改写，inode 不变");
  const next = await waiting;
  assert.equal(next.revision, before.revision + 1);
});

test("响应逆序：并发的 list() 串行投影、viewSeq 各不相同且按开始顺序递增；先开始的慢投影不会晚于后开始的完成", async (t) => {
  const { controller, source, store } = await fixture(t, { statIntervalMs: 60_000, sessionPollMs: 60_000 });
  const original = source.status.bind(source);
  let slow = true;
  source.status = async (id) => {
    if (slow) { slow = false; await new Promise((resolve) => setTimeout(resolve, 120)); }
    return original(id);
  };
  const order = [];
  const first = controller.list().then((view) => { order.push("first"); return view; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await store.transact((draft) => { draft.tasks[0].customName = "第二次读取前写入"; return { changed: true }; });
  const second = controller.list().then((view) => { order.push("second"); return view; });
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(order, ["first", "second"]);
  assert.equal(a.epoch, b.epoch);
  assert.ok(b.viewSeq > a.viewSeq, `${a.viewSeq} → ${b.viewSeq}`);
  assert.ok(b.revision > a.revision);
  assert.equal(b.tasks[0].name, "第二次读取前写入");
  // 大量并发：(epoch, revision, viewSeq) 三元组互不相同，viewSeq 严格递增。
  const views = await Promise.all(Array.from({ length: 12 }, () => controller.list()));
  const seqs = views.map((view) => view.viewSeq);
  assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y));
  assert.equal(new Set(views.map((view) => `${view.epoch}:${view.revision}:${view.viewSeq}`)).size, views.length);
  assert.ok(Number.isFinite(a.epochAt));
});

test("休眠恢复：期间文件事件全部丢失、定时器停摆，恢复后第一轮 stat 兜底就发现变化", async (t) => {
  const timers = [];
  const setTimer = (callback, ms) => { const timer = { callback, ms, cleared: false, unref() {} }; timers.push(timer); return timer; };
  const clearTimer = (timer) => { if (timer) timer.cleared = true; };
  const fire = async (ms) => {
    for (const timer of timers.filter((entry) => entry.ms === ms && !entry.cleared)) { timer.cleared = true; await timer.callback(); }
  };
  const { controller, paths } = await fixture(t, { watchImpl: silentWatcher, setTimer, clearTimer, statIntervalMs: 1500, sessionPollMs: 400 });
  const before = await controller.list();
  let settled = false;
  const waiting = controller.watch({ since: before.sig, waitMs: 20_000 }).then((view) => { settled = true; return view; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(settled, false);
  // 「休眠」中：另一个进程写入，没有事件、没有定时器触发。
  replaceBoardSync(paths.board, (raw) => { raw.revision += 1; raw.tasks[0].customName = "休眠期间写入"; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(settled, false, "定时器停摆时不会凭空唤醒");
  // 「唤醒」：stat 兜底的定时器终于触发。
  await fire(1500);
  const next = await waiting;
  assert.equal(next.tasks[0].name, "休眠期间写入");
});

// ---- Stage 2：stalled 按到期时间唤醒 ----

import { STALLED_AFTER_MS } from "../src/core/board/contracts.mjs";
import { createTaskBoardController } from "../src/core/board/controller.mjs";

test("进行中的任务长时间没有写入：没有任何文件事件，watch 也按到期时间唤醒并返回 stalled", async (t) => {
  const dataDir = await tempDir(t, "board-stall-");
  const updatedAt = 1_000_000;
  const started = Date.now();
  // 当前时刻距离 stalled 只差 300ms（假时钟随真实时间推进）。
  const now = () => updatedAt + STALLED_AFTER_MS - 300 + (Date.now() - started);
  const source = {
    async canonicalId(id) { return id; }, async aliases() { return []; }, async titles() { return new Map(); },
    async status() { return { status: now() - updatedAt > STALLED_AFTER_MS ? "stalled" : "running", updatedAt, turnAt: updatedAt, activity: "思考中", summary: null }; },
    async stamp() { return "same"; }, async fingerprint() { return "same"; }
  };
  const controller = createTaskBoardController({ hostInfo: { id: "codex", capabilities: { sessions: true } }, source, dataDir, isValidId: () => true, now, logger: { info() {}, warn() {} }, watchOptions: { sessionPollMs: 60_000, statIntervalMs: 60_000 } });
  t.after(() => controller.dispose());
  await controller.mutate({ type: "add", threadId: A });
  const view = await controller.list();
  assert.equal(view.tasks[0].status, "running");
  const result = await controller.watch({ since: view.sig, waitMs: 10_000 });
  assert.equal(result.tasks[0].status, "stalled");
  assert.ok(Date.now() - started < 5_000, `到期后立即返回（${Date.now() - started}ms）`);
});
