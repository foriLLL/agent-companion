import assert from "node:assert/strict";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { listBoardHosts } from "../src/adapters/board-hosts.mjs";
import { AntigravitySessions, parseAntigravityTrace, parseTaskChecklist } from "../src/adapters/antigravity/sessions.mjs";
import { CodexSessions, parseTrace } from "../src/adapters/codex/sessions.mjs";
import { T3CodeSessions } from "../src/adapters/t3-code/sessions.mjs";
import { SESSION_STATUSES, normalizeSessionSnapshot, normalizeSessionTrace } from "../src/core/board/contracts.mjs";
import { createTaskBoardController } from "../src/core/board/controller.mjs";
import { tempDir } from "./helpers/board.mjs";
import {
  codexEvent, codexItem, codexThreadId, createAntigravityDb, writeAntigravityTranscript, writeCodexIndex, writeCodexRollout
} from "./helpers/session-fixtures.mjs";
import { createT3FixtureDb } from "./helpers/t3-fixture.mjs";

// SessionSource v2 契约一致性：三端数据源跑同一套断言（readMany / list / subscribe / trace / fingerprint / 增量无读取）。

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const iso = (offset) => new Date(NOW + offset).toISOString();
const quiet = { info() {}, warn() {} };
const V2_METHODS = ["canonicalId", "aliases", "list", "listRecentUserSessions", "readMany", "trace", "fingerprint", "stamp", "subscribe", "status", "plan"];

async function codexFixture(t) {
  const codexHome = await tempDir(t, "conf-codex-");
  const created = NOW - 3_600_000;
  const running = codexThreadId(created, 1);
  const idle = codexThreadId(created, 2);
  const runningPath = await writeCodexRollout(codexHome, running, [
    codexEvent(iso(-60_000), "task_started"),
    codexItem(iso(-50_000), { type: "function_call", name: "exec_command", call_id: "c1", arguments: JSON.stringify({ cmd: "npm test" }) })
  ], { createdAt: created });
  await writeCodexRollout(codexHome, idle, [codexEvent(iso(-60_000), "task_started"), codexEvent(iso(-40_000), "task_complete", { last_agent_message: "完成了" })], { createdAt: created });
  await writeCodexIndex(codexHome, [{ id: running, title: "跑测试" }, { id: idle, title: "写文档" }]);
  return {
    host: "codex", running, idle, missing: codexThreadId(created, 99),
    source: new CodexSessions({ codexHome, now: () => NOW }),
    async touch() { await appendFile(runningPath, `${codexItem(iso(-1_000), { type: "function_call_output", call_id: "c1", output: "ok" })}\n`); }
  };
}

async function antigravityFixture(t) {
  const dataDir = await tempDir(t, "conf-agy-");
  const running = "11111111-1111-4111-8111-111111111111";
  const idle = "22222222-2222-4222-8222-222222222222";
  const store = createAntigravityDb(dataDir);
  t.after(() => store.close());
  store.put({ id: running, title: "跑测试", modifiedAt: NOW - 1_000, status: 2 });
  store.put({ id: idle, title: "写文档", modifiedAt: NOW - 30_000, status: 1 });
  await writeAntigravityTranscript(dataDir, idle, [
    { type: "USER_INPUT", created_at: iso(-60_000), content: "<USER_REQUEST>写文档</USER_REQUEST>" },
    { type: "PLANNER_RESPONSE", created_at: iso(-50_000), content: "写好了。" }
  ]);
  return {
    host: "antigravity", running, idle, missing: "33333333-3333-4333-8333-333333333333",
    source: new AntigravitySessions({ dataDir, now: () => NOW }),
    async touch() { store.put({ id: running, title: "跑测试（改名）", modifiedAt: NOW - 500, status: 2 }); }
  };
}

async function t3Fixture(t) {
  const dir = await tempDir(t, "conf-t3-");
  const dbPath = join(dir, "statev2.sqlite");
  const ids = createT3FixtureDb(dbPath, { nowMs: NOW });
  return {
    host: "t3-code", running: ids.runningId, idle: ids.mainId, missing: "019c8e12-0000-7000-8000-00000000dead",
    source: new T3CodeSessions({ dbPath, now: () => NOW }),
    async touch() {
      const db = new DatabaseSync(dbPath);
      try { db.prepare("UPDATE orchestration_v2_projection_threads SET title = ? WHERE thread_id = ?").run("改了名字", ids.runningId); }
      finally { db.close(); }
    }
  };
}

const FIXTURES = [codexFixture, antigravityFixture, t3Fixture];

for (const make of FIXTURES) {
  test(`SessionSource v2 契约（${make.name.replace("Fixture", "")}）：readMany / list / trace / fingerprint / subscribe`, { timeout: 20_000 }, async (t) => {
    const fixture = await make(t);
    const { source } = fixture;
    for (const method of V2_METHODS) assert.equal(typeof source[method], "function", `${fixture.host} 缺少 ${method}`);

    // readMany：每个请求的 id 都有条目；未知会话为 missing；结果可以无损归一为 SessionSnapshot。
    const ids = [fixture.running, fixture.idle, fixture.missing];
    const many = await source.readMany(ids);
    assert.deepEqual([...many.keys()], ids);
    for (const id of ids) {
      const entry = many.get(id);
      assert.equal(entry.error, undefined, `${fixture.host}:${id}`);
      assert.ok(SESSION_STATUSES.includes(entry.status.status), `${fixture.host}:${entry.status.status}`);
      const snapshot = normalizeSessionSnapshot({ threadId: id, aliases: entry.aliases, raw: entry.status, plan: entry.plan, title: entry.title });
      assert.equal(snapshot.threadId, id);
    }
    assert.equal(many.get(fixture.missing).status.status, "missing");
    assert.equal(many.get(fixture.running).status.status, "running");
    assert.ok(["idle", "asking"].includes(many.get(fixture.idle).status.status));
    assert.ok(many.get(fixture.idle).title, "标题随 readMany 一起给出");

    // list：分页游标稳定，不重复。
    const first = await source.list({ limit: 1 });
    assert.equal(first.sessions.length, 1);
    assert.equal(typeof first.nextCursor, "string");
    const second = await source.list({ limit: 1, cursor: first.nextCursor });
    assert.notEqual(second.sessions[0]?.threadId, first.sessions[0].threadId);
    await assert.rejects(source.list({ cursor: "-1" }), { code: "INVALID_ARGUMENT" });

    // trace：可以归一为契约 Trace。
    const trace = normalizeSessionTrace(await source.trace(fixture.running), { threadId: fixture.running });
    assert.ok(Array.isArray(trace.turns));
    assert.match(trace.sig, /^[0-9a-f]{16}$/);

    // fingerprint：没变化时稳定；内容变化后改变；订阅收到 onDirty，dispose 后不再回调。
    const before = await source.fingerprint([fixture.running, fixture.idle]);
    assert.equal(await source.fingerprint([fixture.running, fixture.idle]), before);
    const dirty = [];
    const subscription = source.subscribe([fixture.running, fixture.idle], (event) => dirty.push(event));
    await subscription.ready;
    await new Promise((resolve) => setTimeout(resolve, 300));
    dirty.length = 0;
    await fixture.touch();
    const deadline = Date.now() + 5_000;
    while (dirty.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(dirty.length > 0, `${fixture.host} 订阅收到变化`);
    assert.ok(dirty[0].ids === null || dirty[0].ids.includes(fixture.running));
    // 变化事件之后的指纹一定与之前不同（订阅期间身份由轮询维护，可能晚一拍：最多等一个轮询周期）。
    let after = await source.fingerprint([fixture.running, fixture.idle]);
    for (let round = 0; after === before && round < 10; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      after = await source.fingerprint([fixture.running, fixture.idle]);
    }
    assert.notEqual(after, before);
    subscription.dispose();
    const settled = dirty.length;
    await fixture.touch();
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(dirty.length, settled, "dispose 后不再回调");
  });
}

test("控制面经 readMany 一次读完看板：三端宿主的数据源都实现 v2 方法，看板视图状态一致", async (t) => {
  for (const boardHost of listBoardHosts()) {
    const source = boardHost.createSessions();
    for (const method of V2_METHODS) assert.equal(typeof source[method], "function", `${boardHost.id}.${method}`);
  }
  const fixture = await codexFixture(t);
  let calls = 0;
  const readMany = fixture.source.readMany.bind(fixture.source);
  fixture.source.readMany = async (...args) => { calls += 1; return readMany(...args); };
  const dataDir = await tempDir(t, "conf-board-");
  const controller = createTaskBoardController({
    hostInfo: { id: "codex", capabilities: { sessions: true, sessionPlan: true, sessionTrace: true } }, source: fixture.source, dataDir, isValidId: () => true, logger: quiet
  });
  t.after(() => controller.dispose());
  await controller.mutate({ type: "add", threadId: fixture.running });
  await controller.mutate({ type: "add", threadId: fixture.idle });
  calls = 0;
  const view = await controller.list();
  assert.equal(calls, 1, "整张看板一次 readMany");
  assert.deepEqual(Object.fromEntries(view.tasks.map((task) => [task.threadId, task.status])), { [fixture.running]: "running", [fixture.idle]: "idle" });
});

// ---- 各端特有的数据契约 ----

test("Codex：增量索引——文件身份不变零读取、追加只读新增、原地改写重建；Trace 带调用 id、子 Agent 关联与失败细分", async (t) => {
  const fixture = await codexFixture(t);
  const { source } = fixture;
  await source.status(fixture.running);
  const entry = () => [...source.summaries.values()].find((value) => value.lifecycle);
  const offset = entry().offset;
  await source.status(fixture.running);
  assert.equal(entry().offset, offset, "没有变化时不推进");
  await fixture.touch();
  const after = await source.status(fixture.running);
  assert.equal(after.activity, "思考中", "追加的工具输出被增量计入");
  assert.ok(entry().offset > offset);

  const child = "019c8e12-aaaa-7bbb-8ccc-000000000001";
  const parsed = parseTrace([
    codexEvent(iso(-10_000), "task_started"),
    codexItem(iso(-9_000), { type: "function_call", name: "spawn_agent", call_id: "spawn-1", arguments: "{}" }),
    codexItem(iso(-8_000), { type: "function_call", name: "exec_command", call_id: "exec-1", arguments: JSON.stringify({ cmd: "npm test" }) }),
    codexItem(iso(-7_000), { type: "function_call_output", call_id: "spawn-1", output: JSON.stringify({ agent_id: child }) }),
    codexItem(iso(-6_000), { type: "function_call_output", call_id: "exec-1", output: "Process exited with code 1" }),
    codexEvent(iso(-5_000), "task_complete")
  ].join("\n"));
  const tools = parsed.turns[0].segments.filter((segment) => segment.kind === "tool");
  assert.deepEqual(tools.map(({ invocationId, childThreadId, failed, failure }) => [invocationId, childThreadId ?? null, failed, failure ?? null]), [
    ["spawn-1", child, false, null], ["exec-1", null, true, "exit"]
  ]);
  const contract = normalizeSessionTrace(parsed, { threadId: fixture.running });
  assert.deepEqual(contract.turns[0].segments.filter((segment) => segment.kind === "tool").map(({ invocationId, childThreadId, failure }) => [invocationId, childThreadId ?? null, failure ?? null]), [
    ["spawn-1", child, null], ["exec-1", null, "exit"]
  ]);
});

test("Antigravity：task.md 任务清单优先、其次 companion-plan，没有真实步骤为 null；工具按调用 id 配对，缺 id 时标记 estimated；子会话关联", async (t) => {
  const dataDir = await tempDir(t, "conf-agy-plan-");
  const id = "44444444-4444-4444-8444-444444444444";
  const childId = "55555555-5555-4555-8555-555555555555";
  const store = createAntigravityDb(dataDir);
  t.after(() => store.close());
  store.put({ id, title: "计划", modifiedAt: NOW - 1_000, status: 2 });
  store.put({ id: childId, title: "子会话", modifiedAt: NOW - 2_000, createdAt: NOW - 39_000, parent: id });
  const plan = "```companion-plan\n" + JSON.stringify({ plan: [{ step: "读代码", status: "completed" }, { step: "写实现", status: "in_progress" }] }) + "\n```";
  await writeAntigravityTranscript(dataDir, id, [
    { type: "USER_INPUT", created_at: iso(-60_000), content: "开始" },
    { type: "PLANNER_RESPONSE", created_at: iso(-50_000), content: plan },
    { type: "PLANNER_RESPONSE", created_at: iso(-40_000), tool_calls: [{ name: "invoke_subagent", args: {} }, { name: "run_command", id: "call-2", args: { CommandLine: "\"ls\"" } }] },
    { type: "GENERIC", created_at: iso(-30_000), tool_call_id: "call-2", content: "Created At: x\n" },
    { type: "GENERIC", created_at: iso(-20_000), content: "子任务完成" }
  ]);
  const source = new AntigravitySessions({ dataDir, now: () => NOW });
  const fromMessage = await source.plan(id);
  assert.equal(fromMessage.source, "message");
  assert.deepEqual(fromMessage.steps.map(({ text, status }) => [text, status]), [["读代码", "completed"], ["写实现", "in_progress"]]);
  await writeFile(join(dataDir, "brain", id, "task.md"), "# 任务\n- [x] 读代码\n- [/] 写实现\n- [ ] 跑测试\n");
  const native = await source.plan(id);
  assert.equal(native.source, "native");
  assert.deepEqual(native.steps.map(({ status }) => status), ["completed", "in_progress", "pending"]);
  assert.equal(parseTaskChecklist("没有清单"), null);
  assert.equal(await source.plan(childId), null, "没有真实步骤时为 null");

  const trace = await source.trace(id);
  const tools = trace.turns.at(-1).segments.filter((segment) => segment.kind === "tool");
  const agent = tools.find((segment) => segment.lane === "agent");
  const command = tools.find((segment) => segment.lane === "shell");
  assert.equal(command.invocationId, "call-2");
  assert.equal(command.estimated, undefined, "按调用 id 配对的结果不是估算");
  assert.equal(agent.estimated, true, "没有调用 id、按顺序配对的结果标记 estimated");
  assert.equal(agent.childThreadId, childId, "子会话按创建时间关联到子 Agent 工具段");
  assert.deepEqual(parseAntigravityTrace([]).turns, []);
});

test("T3 Code：本机环境的复合键归一为线程 id；远端环境的同名线程返回不可用原因，绝不串读本机线程；指纹按排序后的逐行内容", async (t) => {
  const dir = await tempDir(t, "conf-t3-env-");
  const dbPath = join(dir, "statev2.sqlite");
  const ids = createT3FixtureDb(dbPath, { nowMs: NOW });
  const local = "0f0e0d0c-0b0a-4000-8000-000000000001";
  await writeFile(join(dir, "environment-id"), `${local}\n`);
  const source = new T3CodeSessions({ dbPath, now: () => NOW });
  assert.equal(await source.canonicalId(`${local}:${ids.mainId}`), ids.mainId);
  assert.deepEqual(await source.aliases(ids.mainId), [`${local}:${ids.mainId}`]);
  const viaComposite = await source.status(`${local}:${ids.mainId}`);
  assert.equal(viaComposite.status, (await source.status(ids.mainId)).status);

  const remote = `remote-env-1:${ids.mainId}`;
  const status = await source.status(remote);
  assert.equal(status.status, "missing");
  assert.deepEqual(status.degraded, { code: "REMOTE_ENVIRONMENT_UNAVAILABLE", retryable: false, environmentId: "remote-env-1" });
  assert.equal(await source.plan(remote), null);
  assert.deepEqual((await source.trace(remote)).turns, [], "不读本机同名线程的 Trace");
  assert.equal(await source.projectOf(remote), null);
  assert.equal(await source.canonicalId(remote), remote);
  assert.equal(await source.canonicalId(ids.longSubagentId), ids.longSubagentId, "自身含 `:` 的本机线程 id 原样保留");

  // 看板上的远端会话：视图带不可用原因，不显示本机同名线程的状态。
  const dataDir = await tempDir(t, "conf-t3-board-");
  const controller = createTaskBoardController({ hostInfo: { id: "t3-code", capabilities: { sessions: true } }, source, dataDir, isValidId: () => true, logger: quiet });
  t.after(() => controller.dispose());
  await controller.mutate({ type: "add", threadId: remote });
  const [task] = (await controller.list()).tasks;
  assert.equal(task.status, "missing");
  assert.equal(task.degraded.code, "REMOTE_ENVIRONMENT_UNAVAILABLE");

  // 同一组运行状态换了顺序（等长、同集合）：指纹改变（不再依赖顺序不定的 GROUP_CONCAT）。
  const before = await source.fingerprint([ids.mainId]);
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json) VALUES (?, ?, ?, 'codex', ?, ?, ?, '{}')")
      .run("run-x", ids.mainId, 2, "failed", iso(-5_000), iso(-4_000));
    db.prepare("UPDATE orchestration_v2_projection_runs SET status = 'failed' WHERE run_id = 'run-1'").run();
    db.prepare("UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-x'").run();
  } finally { db.close(); }
  const swapped = await source.fingerprint([ids.mainId]);
  assert.notEqual(swapped, before);
  const db2 = new DatabaseSync(dbPath);
  try {
    db2.prepare("UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run-1'").run();
    db2.prepare("UPDATE orchestration_v2_projection_runs SET status = 'failed' WHERE run_id = 'run-x'").run();
  } finally { db2.close(); }
  assert.notEqual(await source.fingerprint([ids.mainId]), swapped, "交换两条 run 的状态：集合相同、按行内容不同");
});

test("订阅驱动的看板：hub 用数据源订阅代替 400ms 轮询，空闲时不读会话内容；变化事件立即唤醒等待者", { timeout: 20_000 }, async (t) => {
  const fixture = await codexFixture(t);
  const dataDir = await tempDir(t, "conf-hub-");
  let polls = 0;
  const fingerprint = fixture.source.fingerprint.bind(fixture.source);
  fixture.source.fingerprint = async (...args) => { polls += 1; return fingerprint(...args); };
  const controller = createTaskBoardController({
    hostInfo: { id: "codex", capabilities: { sessions: true } }, source: fixture.source, dataDir, isValidId: () => true, logger: quiet,
    watchOptions: { sessionPollMs: 50 }
  });
  t.after(() => controller.dispose());
  await controller.mutate({ type: "add", threadId: fixture.running });
  const view = await controller.list();
  const started = Date.now();
  const waiting = controller.watch({ since: view.sig, waitMs: 8_000 });
  await new Promise((resolve) => setTimeout(resolve, 700));
  const idlePolls = polls;
  assert.ok(idlePolls <= 4, `订阅模式下不按 50ms 轮询指纹（实际 ${idlePolls} 次）`);
  await fixture.touch();
  const next = await waiting;
  assert.notEqual(next.sig, view.sig);
  assert.ok(Date.now() - started < 4_000, "变化事件立即唤醒");
});

test("订阅的分级轮询：总 stat 速率不超过 totalRate，hot 文件优先、每个 hot 周期都检查；身份变化回调 onDirty", async (t) => {
  const { createStatCache, watchFiles } = await import("../src/adapters/shared/sessions/file-watch.mjs");
  // 虚拟时钟：真实定时器在 Windows 上有约 15.6ms 粒度，20ms 的 tick 实际约 31ms，速率与覆盖断言会随机失败。
  // 从接近真实时间戳的值开始：未检查过的文件按 checkedAt=0 计算等待时间，时钟从 0 起会让 cold 文件迟迟不到期。
  const start = 1_000_000;
  let clock = start;
  const timers = new Set();
  const setTimer = (fn, ms) => { const timer = { fn, at: clock + ms }; timers.add(timer); return timer; };
  const clearTimer = (timer) => { timers.delete(timer); };
  const runUntil = async (end) => {
    while (true) {
      const next = [...timers].sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > end) break;
      timers.delete(next);
      clock = Math.max(clock, next.at);
      next.fn();
      for (let index = 0; index < 20; index += 1) await Promise.resolve();
      await new Promise((resolve) => setImmediate(resolve));
    }
    clock = Math.max(clock, end);
  };
  const identities = new Map();
  const stats = [];
  const statCache = createStatCache({ now: () => clock, statImpl: async (path) => { stats.push([clock, path]); return { ino: 1, mtimeMs: identities.get(path) ?? 1, size: 1 }; } });
  const paths = ["/hot", ...Array.from({ length: 60 }, (_, index) => `/cold-${index}`)];
  const dirty = [];
  const watcher = watchFiles({
    paths, statCache, classify: (path) => (path === "/hot" ? "hot" : "cold"), watchImpl: () => { throw new Error("no watch"); },
    tickMs: 20, hotMs: 20, coldMinMs: 200, totalRate: 150, debounceMs: 5, onDirty: (changed) => dirty.push(...changed),
    now: () => clock, setTimer, clearTimer
  });
  t.after(() => watcher.dispose());
  await runUntil(start + 520);
  const window = stats.filter(([at]) => at >= stats[0][0] + 100);
  const seconds = (window.at(-1)[0] - window[0][0]) / 1000;
  assert.ok(window.length / seconds <= 150 * 1.25, `总速率 ${Math.round(window.length / seconds)}/s`);
  assert.ok(window.filter(([, path]) => path === "/hot").length >= (seconds * 1000) / 20 * 0.9, "hot 文件每个周期都检查");
  assert.ok(new Set(stats.map(([, path]) => path)).size >= 40, "cold 文件轮流检查");
  identities.set("/hot", 2);
  await runUntil(clock + 80);
  assert.deepEqual(dirty, ["/hot"]);
});
