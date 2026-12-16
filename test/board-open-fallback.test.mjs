import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { T3CodeSessions } from "../src/adapters/t3-code/sessions.mjs";
import { createTestBoard, createTestTasksService, tempDir } from "./helpers/board.mjs";
import { createT3FixtureDb } from "./helpers/t3-fixture.mjs";

// 看板「打开」的落点改道：宿主可选给出 resolveOpenTarget（T3 的子 Agent 会话没有侧栏入口，改开父会话）。
// 核心不认识任何宿主，只认这个可选能力；没有改道时行为与以前完全一致。

const CHILD = "01a18216-3b02-7db0-b394-9543cce4d535";
const PARENT = "01a16ee9-4db8-79e2-87a3-af994b758350";
const PLAIN = "01a10000-0000-7000-8000-00000000000c";

function fakeSource({ redirects = new Map(), fail = false } = {}) {
  const source = {
    async canonicalId(id) { return id; },
    async aliases(id) { return id === PARENT ? [`local:${PARENT}`] : []; },
    async status() { return { status: "idle", updatedAt: 1000, turnAt: 1000, activity: null, summary: null }; },
    async stamp(id) { return id; },
    async fingerprint(ids) { return ids.join(); }
  };
  source.resolveOpenTarget = async (id) => {
    if (fail) throw new Error("db busy");
    return redirects.get(id) ?? null;
  };
  return source;
}

function opener(errorFor = new Set()) {
  const opened = [];
  const openThread = async (id) => {
    if (errorFor.has(id)) throw Object.assign(new Error(`会话不可用：${id}`), { code: "THREAD_UNAVAILABLE" });
    opened.push(id);
  };
  return { opened, openThread };
}

test("子 Agent 任务：打开父会话，并把「已改道」交回界面；resolveOpen 只读、带父会话别名", async (t) => {
  const dataDir = await tempDir(t);
  const { opened, openThread } = opener();
  const source = fakeSource({ redirects: new Map([[CHILD, { threadId: PARENT, reason: "subagent" }]]) });
  const { controller } = createTestBoard(t, { dataDir, source, isValidId: () => true, openThread });
  assert.equal(controller.supports.openFallback, true);

  assert.deepEqual(await controller.resolveOpen(CHILD), {
    threadId: PARENT, aliases: [`local:${PARENT}`], fallback: { from: CHILD, reason: "subagent" }
  });
  assert.deepEqual(opened, [], "resolveOpen 不打开任何东西");

  assert.deepEqual(await controller.open(CHILD), { opened: true, threadId: PARENT, fallback: { from: CHILD, reason: "subagent" } });
  assert.deepEqual(opened, [PARENT], "实际打开的是父会话");
});

test("普通任务：落点不变，open 返回值与以前一致", async (t) => {
  const dataDir = await tempDir(t);
  const { opened, openThread } = opener();
  const source = fakeSource({ redirects: new Map([[CHILD, { threadId: PARENT, reason: "subagent" }]]) });
  const { controller } = createTestBoard(t, { dataDir, source, isValidId: () => true, openThread });
  assert.deepEqual(await controller.resolveOpen(PLAIN), { threadId: PLAIN, aliases: [], fallback: null });
  assert.deepEqual(await controller.open(PLAIN), { opened: true });
  assert.deepEqual(opened, [PLAIN]);
});

test("父会话也打不开（宿主不给落点）：照原会话打开，原来的错误原样抛出，不假装成功", async (t) => {
  const dataDir = await tempDir(t);
  const { opened, openThread } = opener(new Set([CHILD]));
  const source = fakeSource();
  const { controller } = createTestBoard(t, { dataDir, source, isValidId: () => true, openThread });
  assert.deepEqual(await controller.resolveOpen(CHILD), { threadId: CHILD, aliases: [], fallback: null });
  await assert.rejects(controller.open(CHILD), { code: "THREAD_UNAVAILABLE" });
  assert.deepEqual(opened, []);
});

test("落点查询失败、给出非法 id 或指回自己：一律照原会话打开", async (t) => {
  const dataDir = await tempDir(t);
  const failing = createTestBoard(t, { dataDir, source: fakeSource({ fail: true }), isValidId: () => true, openThread: async () => {} });
  assert.deepEqual(await failing.controller.resolveOpen(CHILD), { threadId: CHILD, aliases: [], fallback: null });

  const other = await tempDir(t);
  const redirects = new Map([[CHILD, { threadId: "../escape", reason: "subagent" }], [PLAIN, { threadId: PLAIN, reason: "subagent" }]]);
  const { controller } = createTestBoard(t, {
    dataDir: other, source: fakeSource({ redirects }), isValidId: (id) => typeof id === "string" && !id.includes(".."), openThread: async () => {}
  });
  assert.equal((await controller.resolveOpen(CHILD)).fallback, null);
  assert.equal((await controller.resolveOpen(PLAIN)).fallback, null);
  await assert.rejects(controller.resolveOpen("../x"), { code: "INVALID_ID" });
});

test("没有改道能力的宿主：supports.openFallback=false，卡片 RPC resolveOpen 回 supported=false", async (t) => {
  const dataDir = await tempDir(t);
  const source = fakeSource();
  delete source.resolveOpenTarget;
  const { controller } = createTestBoard(t, { dataDir, source, isValidId: () => true });
  assert.equal(controller.supports.openFallback, false);
  const { call } = createTestTasksService(controller);
  assert.deepEqual(await call("resolveOpen", { threadId: CHILD }), { supported: false, fallback: null });
  await assert.rejects(call("resolveOpen", { threadId: CHILD, extra: 1 }), { code: "RPC_INVALID_PARAMS" });
});

// ---- T3 适配器：线程谱系与落点 ----

async function t3Fixture(t, extraThreads = []) {
  const dir = await tempDir(t, "t3-open-fallback-");
  const dbPath = join(dir, "statev2.sqlite");
  const nowMs = Date.parse("2026-12-15T12:00:00.000Z");
  const ids = createT3FixtureDb(dbPath, { nowMs });
  const iso = (offset) => new Date(nowMs + offset).toISOString();
  const db = new DatabaseSync(dbPath);
  const insert = db.prepare(`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json)
    VALUES (?, 'proj-1', ?, 'codex', 'full-access', 'default', NULL, ?, ?, NULL, ?, ?)`);
  for (const row of extraThreads(ids)) insert.run(row.id, row.title, iso(-30_000), iso(-10_000), row.deleted ? iso(-5_000) : null, JSON.stringify(row.payload));
  db.close();
  return { ids, sessions: new T3CodeSessions({ dbPath, now: () => nowMs }), dir };
}

const ORPHAN = "thread:delegated-task:orphan-0001";
const ORPHAN_WITH_ROOT = "thread:delegated-task:orphan-root-0002";
const NESTED = "thread:delegated-task:nested-0003";
const DEAD_PARENT_CHILD = "thread:delegated-task:dead-parent-0004";

const extra = (ids) => [
  { id: ORPHAN, title: "父会话缺失的子 Agent", payload: { lineage: { relationshipToParent: "subagent", parentThreadId: "thread:gone-parent", rootThreadId: "thread:gone-root" } } },
  { id: ORPHAN_WITH_ROOT, title: "父会话缺失、根会话在", payload: { lineage: { relationshipToParent: "subagent", parentThreadId: "thread:gone-parent", rootThreadId: ids.mainId } } },
  { id: NESTED, title: "子 Agent 的子 Agent", payload: { lineage: { relationshipToParent: "subagent", parentThreadId: ids.longSubagentId, rootThreadId: ids.mainId } } },
  { id: DEAD_PARENT_CHILD, title: "父会话已删除", payload: { lineage: { relationshipToParent: "subagent", parentThreadId: ids.deletedId, rootThreadId: ids.runningId } } }
];

test("T3 lineage：只读谱系来自已加载的线程索引；不是子 Agent 的 relationshipToParent 为 null，未知线程为 null", async (t) => {
  const { ids, sessions } = await t3Fixture(t, extra);
  const statements = [];
  const queryBatch = sessions.queryBatch;
  sessions.queryBatch = async (path, batch) => { statements.push(batch.length); return queryBatch(path, batch); };
  assert.deepEqual(await sessions.lineage(ids.longSubagentId), { parentThreadId: ids.mainId, rootThreadId: null, relationshipToParent: "subagent" });
  assert.deepEqual(await sessions.lineage(NESTED), { parentThreadId: ids.longSubagentId, rootThreadId: ids.mainId, relationshipToParent: "subagent" });
  assert.deepEqual(await sessions.lineage(ids.mainId), { parentThreadId: null, rootThreadId: null, relationshipToParent: null });
  assert.equal(await sessions.lineage("019c8e12-0000-0000-0000-000000000000"), null);
  assert.equal(statements.length, 1, "多次查询共用同一份线程索引，只加载一次");
});

test("T3 resolveOpenTarget：子 Agent → 父会话；父缺失用根；父自己也是子 Agent 用根；父 / 根都不在返回 null；普通会话 null", async (t) => {
  const { ids, sessions } = await t3Fixture(t, extra);
  assert.deepEqual(await sessions.resolveOpenTarget(ids.longSubagentId), { threadId: ids.mainId, reason: "subagent" });
  assert.deepEqual(await sessions.resolveOpenTarget(ORPHAN_WITH_ROOT), { threadId: ids.mainId, reason: "subagent" });
  assert.deepEqual(await sessions.resolveOpenTarget(NESTED), { threadId: ids.mainId, reason: "subagent" });
  assert.deepEqual(await sessions.resolveOpenTarget(DEAD_PARENT_CHILD), { threadId: ids.runningId, reason: "subagent" });
  assert.equal(await sessions.resolveOpenTarget(ORPHAN), null);
  assert.equal(await sessions.resolveOpenTarget(ids.mainId), null);
  assert.equal(await sessions.resolveOpenTarget(ids.sideChatId), null, "旁聊不是子 Agent，不改道");
});

test("T3 看板端到端：任务卡片 RPC resolveOpen 给出父会话与改道标记；父会话缺失时照原会话、不标记", async (t) => {
  const { ids, sessions, dir } = await t3Fixture(t, extra);
  const { controller } = createTestBoard(t, { dataDir: dir, source: sessions, hostId: "t3-code" });
  assert.equal(controller.supports.openFallback, true);
  assert.equal(controller.supports.open, false, "T3 不走后台深链，由页面路由打开");
  const { call } = createTestTasksService(controller);

  const child = await call("resolveOpen", { threadId: ids.longSubagentId });
  assert.equal(child.supported, true);
  assert.equal(child.threadId, ids.mainId);
  assert.deepEqual(child.fallback, { from: ids.longSubagentId, reason: "subagent" });
  assert.ok(Array.isArray(child.aliases));

  assert.deepEqual(await call("resolveOpen", { threadId: ORPHAN }), { supported: true, threadId: ORPHAN, aliases: [], fallback: null });
  const plain = await call("resolveOpen", { threadId: ids.mainId });
  assert.equal(plain.threadId, ids.mainId);
  assert.equal(plain.fallback, null);
  // 没有后台深链：父会话缺失时 open 仍报原来的 UNSUPPORTED，不假装成功。
  await assert.rejects(call("open", { threadId: ORPHAN }), { code: "UNSUPPORTED" });
});

test("Codex / Antigravity 的会话数据源没有 resolveOpenTarget：看板不改道", async () => {
  const { requireHost } = await import("../src/adapters/index.mjs");
  for (const hostId of ["codex", "antigravity"]) {
    const host = requireHost(hostId);
    const Source = host.sessionSource;
    assert.equal(typeof Source?.prototype?.resolveOpenTarget, "undefined", `${hostId} 不应提供改道`);
  }
});
