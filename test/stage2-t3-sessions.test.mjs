import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createT3CodeThreads } from "../src/adapters/t3-code/renderer-threads.mjs";
import { T3CodeSessions } from "../src/adapters/t3-code/sessions.mjs";
import { querySqliteBatch } from "../src/sqlite.mjs";
import { createTestBoard, tempDir } from "./helpers/board.mjs";
import { createT3FixtureDb } from "./helpers/t3-fixture.mjs";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");

async function t3Fixture(t, { environmentId = "local-env-1" } = {}) {
  const dir = await tempDir(t, "t3-stage2-");
  const dbPath = join(dir, "statev2.sqlite");
  const ids = createT3FixtureDb(dbPath, { nowMs: NOW });
  if (environmentId) await writeFile(join(dir, "environment-id"), `${environmentId}\n`);
  const batches = [];
  const source = new T3CodeSessions({
    dbPath, now: () => NOW,
    queryBatch: async (path, statements) => { batches.push(statements); return querySqliteBatch(path, statements); }
  });
  return { dir, dbPath, ids, source, batches };
}

/** 最小的 T3 侧栏 DOM：一条远端环境的线程（与本机线程同 id），路由停在远端线程上。 */
function remoteRouteDocument({ envId, threadId }) {
  const attrs = new Map([["data-thread-item", `${envId}:${threadId}`]]);
  const item = {
    nodeType: 1, tagName: "LI", children: [], parentElement: null, textContent: "远端线程", isConnected: true,
    getAttribute: (key) => attrs.get(key) ?? null, hasAttribute: (key) => attrs.has(key),
    querySelector: () => null, closest: (selector) => (selector === "li[data-thread-item]" ? item : null)
  };
  const win = {
    location: { pathname: `/threads/${envId}/${threadId}` },
    history: { state: {}, pushState() { throw new Error("不应导航"); } },
    PopStateEvent: class extends Event {},
    dispatchEvent() {}, addEventListener() {}, removeEventListener() {}, setInterval: () => 1, clearInterval() {}
  };
  return {
    defaultView: win, title: "远端线程 - T3 Code", head: { append() {} }, documentElement: { append() {} },
    getElementById: () => null, createElement: () => ({}),
    querySelector: () => null,
    querySelectorAll: (selector) => (selector === "li[data-thread-item]" ? [item] : [])
  };
}

// Stage 2 CR P0-01：访问 /threads/remote-1/<id> 时不能读到本机同名线程。
test("T3 远端线程端到端：路由 → current() 复合键 → 加入看板 → 状态 / 详情 / Trace 都是 REMOTE_ENVIRONMENT_UNAVAILABLE，绝不串读本机同名线程", async (t) => {
  const { dir, ids, source } = await t3Fixture(t);
  const threads = createT3CodeThreads({ document: remoteRouteDocument({ envId: "remote-1", threadId: ids.mainId }) });
  t.after(() => threads.dispose());
  const current = threads.current();
  assert.equal(current.id, `remote-1:${ids.mainId}`, "current() 带上路由里的环境");
  assert.equal(threads.has(ids.mainId), false, "裸 id 不等于远端那一行");

  const { controller } = createTestBoard(t, { dataDir: dir, source, hostId: "t3-code" });
  const added = await controller.mutate({ type: "add", threadId: current.id, title: current.title });
  assert.equal(added.threadId, `remote-1:${ids.mainId}`, "远端会话保留复合键，不被归一成本机线程 id");

  const [task] = (await controller.list()).tasks;
  assert.equal(task.status, "missing");
  assert.deepEqual(task.degraded, { code: "REMOTE_ENVIRONMENT_UNAVAILABLE", retryable: false, environmentId: "remote-1" });
  assert.equal(task.summary, null, "没有读到本机同名线程的回复");
  assert.equal(task.plan, null, "没有读到本机同名线程的计划");

  const detail = await controller.get(current.id, { trace: true });
  assert.deepEqual(detail.task.degraded, { code: "REMOTE_ENVIRONMENT_UNAVAILABLE", retryable: false, environmentId: "remote-1" }, "单个读取（snapshotOf）同样保留原因");
  assert.deepEqual(detail.trace.turns, []);
  assert.deepEqual(detail.trace.unavailable, { code: "REMOTE_ENVIRONMENT_UNAVAILABLE", retryable: false, environmentId: "remote-1" }, "Trace 保留远端不可用原因");

  // 同一个线程的本机写法照常可读，两者互不串。
  const local = await controller.mutate({ type: "add", threadId: `local-env-1:${ids.mainId}` });
  assert.equal(local.threadId, ids.mainId, "本机环境的复合键才归一为裸线程 id");
  const localTask = (await controller.list()).tasks.find((entry) => entry.threadId === ids.mainId);
  assert.equal(localTask.status, "idle");
  assert.ok(localTask.aliases.includes(`local-env-1:${ids.mainId}`));
});

// Stage 2 CR P0-02：等长、同时间、同状态的工具命令改写必须改变指纹。
test("T3 指纹：工具命令 npm test → npm lint（同长度、同时间、同状态、同行数）改变指纹，与 Trace 签名同步", async (t) => {
  const { dbPath, ids, source } = await t3Fixture(t);
  const fingerprint1 = await source.fingerprint([ids.mainId]);
  const stamp1 = await source.stamp(ids.mainId);
  const trace1 = await source.trace(ids.mainId);
  const db = new DatabaseSync(dbPath);
  const row = db.prepare("SELECT payload_json, updated_at, status FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'it-3'").get();
  db.prepare("UPDATE orchestration_v2_projection_turn_items SET payload_json = ? WHERE turn_item_id = 'it-3'").run(row.payload_json.replace("npm test", "npm lint"));
  db.close();
  const after = new DatabaseSync(dbPath);
  const changed = after.prepare("SELECT payload_json, updated_at, status FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'it-3'").get();
  after.close();
  assert.equal(changed.payload_json.length, row.payload_json.length);
  assert.equal(changed.updated_at, row.updated_at);
  assert.equal(changed.status, row.status);
  // 让文件身份确定变化（同一秒内的 WAL 写入 mtime 可能不变）：重新 stat。
  source.statCache.invalidate(dbPath);
  source.statCache.invalidate(`${dbPath}-wal`);
  const stamp2 = await source.stamp(ids.mainId);
  const trace2 = await source.trace(ids.mainId);
  assert.notEqual(stamp2, stamp1, "Trace 戳随命令内容变化");
  assert.ok(trace2.turns[0].segments.some((segment) => segment.label === "运行 npm lint"));
  assert.ok(trace1.turns[0].segments.some((segment) => segment.label === "运行 npm test"));
  // 看板指纹覆盖最新 run 的条目内容：同样变化。
  assert.notEqual(await source.fingerprint([ids.mainId]), fingerprint1);
});

test("T3 投影：可选表（subagents）缺失时按表降级，计划照常读出；指纹与 Trace 不报错", async (t) => {
  const { dbPath, ids, source } = await t3Fixture(t);
  const db = new DatabaseSync(dbPath);
  db.exec("DROP TABLE orchestration_v2_projection_subagents");
  db.close();
  source.statCache.invalidate(dbPath);
  source.statCache.invalidate(`${dbPath}-wal`);
  const plan = await source.plan(ids.mainId);
  assert.ok(plan?.steps.length === 3, "缺 subagents 表不影响计划");
  assert.match(await source.stamp(ids.mainId), /^[0-9a-f]{32}$/);
  const trace = await source.trace(ids.mainId);
  assert.equal(trace.turns.length, 1);
  const many = await source.readMany([ids.mainId]);
  assert.ok(many.get(ids.mainId).plan);
});

// Stage 2 CR P0-08：同一未变化线程连续读 Trace 零 SQL。
test("T3 Trace：按 (库版本, 线程) 缓存投影，库没变时连续读取零 SQL；时间相关的 stalled 在返回时按当前时间计算", async (t) => {
  const { dir, ids, batches } = await t3Fixture(t);
  let clock = NOW;
  const source = new T3CodeSessions({
    dbPath: join(dir, "statev2.sqlite"), now: () => clock,
    queryBatch: async (path, statements) => { batches.push(statements); return querySqliteBatch(path, statements); }
  });
  await source.stamp(ids.runningId);
  const first = await source.trace(ids.runningId);
  batches.length = 0;
  for (let index = 0; index < 3; index += 1) {
    await source.stamp(ids.runningId);
    await source.trace(ids.runningId);
    await source.plan(ids.runningId);
  }
  assert.equal(batches.length, 0, "库没变：Trace、戳与计划都零 SQL");
  assert.equal(first.turns.at(-1).status, "running");
  clock = NOW + 20 * 60_000;
  const later = await source.trace(ids.runningId);
  assert.equal(later.turns.at(-1).status, "stalled", "stalled 按本次时间计算，不被缓存冻结");
  assert.equal(batches.length, 0);
  clock = NOW;
  assert.equal((await source.trace(ids.runningId)).turns.at(-1).status, "running", "缓存的是与时间无关的部分");
});

// Stage 2 CR P1-07：控制面经分页 list() 枚举（与自动发现同一资格），不含子 Agent、旁聊与宿主已归档的会话。
test("控制面 sessions：走分页 list()，过滤子 Agent / 旁聊 / 归档 / 已删除", async (t) => {
  const { dir, ids, source } = await t3Fixture(t);
  const { controller } = createTestBoard(t, { dataDir: dir, source, hostId: "t3-code" });
  const listed = await controller.sessions({ limit: 50 });
  const listedIds = listed.sessions.map((entry) => entry.threadId).sort();
  assert.deepEqual(listedIds, [ids.mainId, ids.runningId, ids.askingId].sort());
  for (const excluded of [ids.sideChatId, ids.longSubagentId, ids.archivedId, ids.deletedId]) assert.ok(!listedIds.includes(excluded), excluded);
  const recent = (await source.listRecentUserSessions()).map((entry) => entry.id).sort();
  assert.deepEqual(recent, listedIds, "自动发现与控制面同一资格");
});

// Stage 2 CR P1-06：计划读取失败与「确认没有计划」区分开，失败时沿用上一次计划并标记 degraded。
test("控制面：计划读取失败时沿用上一次可信计划并标记 PLAN_UNAVAILABLE，确认没有计划时才清空", async (t) => {
  const { dir, ids, source } = await t3Fixture(t);
  const { controller } = createTestBoard(t, { dataDir: dir, source, hostId: "t3-code" });
  await controller.mutate({ type: "add", threadId: ids.mainId });
  const first = (await controller.list()).tasks[0];
  assert.equal(first.plan.total, 3);
  const original = source.plan.bind(source);
  source.plan = async () => { throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }); };
  const failed = (await controller.list()).tasks[0];
  assert.equal(failed.plan?.total, 3, "读失败：保留上一次的计划");
  assert.deepEqual(failed.degraded, { code: "PLAN_UNAVAILABLE", retryable: true });
  const traced = await controller.trace(ids.mainId);
  assert.equal(traced.plan?.total, 3, "Trace 的计划区同样沿用");
  source.plan = async () => null;
  const cleared = (await controller.list()).tasks[0];
  assert.equal(cleared.plan, null, "确认没有计划才清空");
  assert.equal(cleared.degraded, undefined);
  source.plan = original;
});

// Stage 2 CR P1-08：项目归属以数据源当前值为准。
test("控制面：会话移到别的项目后显示当前项目，加入时持久化的项目只在数据源给不出时兜底", async (t) => {
  const { dir, dbPath, ids, source } = await t3Fixture(t);
  const { controller } = createTestBoard(t, { dataDir: dir, source, hostId: "t3-code" });
  await controller.mutate({ type: "add", threadId: ids.mainId, projectId: "/stale/project" });
  assert.equal((await controller.list()).tasks[0].projectId, "/workspace/codex-companion");
  const db = new DatabaseSync(dbPath);
  db.prepare("INSERT INTO projection_projects (project_id, title, workspace_root, created_at, updated_at, deleted_at) VALUES ('proj-2', 'Other', '/workspace/other', '2026-01-01', '2026-01-01', NULL)").run();
  db.prepare("UPDATE orchestration_v2_projection_threads SET project_id = 'proj-2' WHERE thread_id = ?").run(ids.mainId);
  db.close();
  assert.equal((await controller.list()).tasks[0].projectId, "/workspace/other");
  source.projectOf = async () => null;
  source.readMany = undefined;
  assert.equal((await controller.list()).tasks[0].projectId, "/stale/project", "数据源给不出时才用持久化值");
});
