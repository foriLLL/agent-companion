import assert from "node:assert/strict";
import test from "node:test";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CodexSessions, parseTrace, STALLED_AFTER_MS, defaultCodexHome, endsWithQuestion, lastLifecycle, threadCreatedAt } from "../src/adapters/codex/sessions.mjs";
import { pickColor } from "../src/core/board/projection.mjs";
import { createTestBoard, createTestTasksService } from "./helpers/board.mjs";
import { retireLabel, undoRestoreOrder } from "../cards/tasks/renderer.mjs";
import { assertMode } from "./helpers/permissions.mjs";

// 01a18216-3b02 → 2026-10-28T10:37:37.410Z
const ID = "01a18216-3b02-7db0-b394-9543cce4d535";
const OTHER = "01a16ee9-4db8-79e2-87a3-af994b758350";
const context = { signal: new AbortController().signal };

async function withDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "companion-task-board-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const event = (timestamp, type, extra = {}) => JSON.stringify({ timestamp, type: "event_msg", payload: { type, ...extra } });
const pick = ({ status, at }) => ({ status, at });
const item = (timestamp, payload) => JSON.stringify({ timestamp, type: "response_item", payload });

async function writeRollout(codexHome, id, lines, { day } = {}) {
  const created = new Date(threadCreatedAt(id));
  const pad = (value) => String(value).padStart(2, "0");
  const directory = join(codexHome, "sessions", String(created.getFullYear()), pad(created.getMonth() + 1), day ?? pad(created.getDate()));
  await mkdir(directory, { recursive: true });
  const path = join(directory, `rollout-2026-10-28T18-37-37-${id}.jsonl`);
  await writeFile(path, `${lines.join("\n")}\n`);
  return path;
}

test("UUIDv7 会话 id 解析出创建时间；CODEX_HOME 只接受绝对路径", () => {
  assert.equal(new Date(threadCreatedAt(ID)).toISOString(), "2026-10-28T10:37:37.410Z");
  assert.equal(threadCreatedAt("not-a-uuid"), null);
  assert.equal(defaultCodexHome({ env: { CODEX_HOME: "/x/codex" }, home: "/h" }), "/x/codex");
  assert.equal(defaultCodexHome({ env: { CODEX_HOME: "relative" }, home: "/h" }), join("/h", ".codex"));
});

test("只取最后一个回合事件，截断行和其它记录被忽略", () => {
  const text = [
    "ated\":true}}",
    event("2026-10-28T10:00:00Z", "task_started"),
    JSON.stringify({ timestamp: "2026-10-28T10:00:01Z", type: "response_item", payload: { type: "message", content: "task_complete" } }),
    event("2026-10-28T10:05:00Z", "task_complete"),
    event("2026-10-28T10:06:00Z", "task_started"),
    event("2026-10-28T10:07:00Z", "token_count")
  ].join("\n");
  assert.deepEqual(pick(lastLifecycle(text)), { status: "running", at: Date.parse("2026-10-28T10:06:00Z") });
  assert.equal(lastLifecycle("{}\n"), null);
});

test("以问句收尾或有未回答的提问时为 asking", () => {
  assert.equal(endsWithQuestion("改好了。\n\n要我顺手提交吗？"), true);
  assert.equal(endsWithQuestion("Should I push it?**"), true);
  assert.equal(endsWithQuestion("为什么会这样？我查了一下，已经修好。"), false);
  assert.equal(endsWithQuestion(null), false);
  const asked = [event("2026-10-28T10:00:00Z", "task_started"), event("2026-10-28T10:01:00Z", "task_complete", { last_agent_message: "选 A 还是 B？" })];
  assert.deepEqual(pick(lastLifecycle(asked.join("\n"))), { status: "asking", at: Date.parse("2026-10-28T10:01:00Z") });
  const started = event("2026-10-28T10:00:00Z", "task_started");
  // 同步提问：工具输出就是回答。
  const sync = item("2026-10-28T10:00:30Z", { type: "function_call", name: "request_user_input", call_id: "s1" });
  assert.equal(lastLifecycle([started, sync].join("\n")).status, "asking");
  const syncAnswer = item("2026-10-28T10:00:40Z", { type: "function_call_output", call_id: "s1", output: "A" });
  assert.equal(lastLifecycle([started, sync, syncAnswer].join("\n")).status, "running");
  // 异步提问：输出立即返回 accepted，用户回答以 question_reply 消息回来才算答完。
  const call = item("2026-10-28T10:00:30Z", { type: "function_call", name: "request_user_input_async", call_id: "c1" });
  const accepted = item("2026-10-28T10:00:31Z", { type: "function_call_output", call_id: "c1", output: "{\"accepted\":true}" });
  const working = item("2026-10-28T10:00:35Z", { type: "reasoning" });
  assert.deepEqual([lastLifecycle([started, call, accepted, working].join("\n"))].map(({ status, activity }) => [status, activity]), [["asking", "在等你回答"]]);
  const reply = item("2026-10-28T10:01:00Z", { type: "message", role: "user", content: [{ type: "input_text", text: "<send_user_message_question_reply>\n[{\"questionItemId\":\"[\\\"request_user_input_async\\\",\\\"c1\\\",0]\",\"answer\":\"A\"}]" }] });
  assert.equal(lastLifecycle([started, call, accepted, working, reply].join("\n")).status, "running");
  assert.equal(lastLifecycle([call, event("2026-10-28T10:02:00Z", "task_started")].join("\n")).status, "running", "新回合清掉旧提问");
  // 异步提问后又补一句并结束回合：问题卡仍挂着，摘要取问题标题而不是补的那句。
  const titled = item("2026-10-28T10:00:30Z", { type: "function_call", name: "request_user_input_async", call_id: "c1", arguments: JSON.stringify({ questions: [{ title: "哪种时刻最让你觉得值？", options: ["A", "B"] }] }) });
  const done = event("2026-10-28T10:00:40Z", "task_complete", { last_agent_message: "挑最让你有成就感的那个。" });
  assert.deepEqual([lastLifecycle([started, titled, accepted, done].join("\n"))].map(({ status, summary }) => [status, summary]), [["asking", "哪种时刻最让你觉得值？"]]);
  assert.equal(lastLifecycle([started, titled, accepted, reply, done].join("\n")).status, "idle", "答完后回合结束就是普通回复");
  assert.equal(lastLifecycle([started, titled, accepted, event("2026-10-28T10:00:40Z", "turn_aborted")].join("\n")).status, "interrupted");
  // 尾部窗口里只有回合内条目：回合开始在窗口之前，仍在进行；异步提问照样识别。
  assert.equal(lastLifecycle([working].join("\n")), null, "不确定是窗口时不猜");
  assert.equal(lastLifecycle([working].join("\n"), { inTurn: true }).status, "running");
  assert.equal(lastLifecycle([call, accepted].join("\n"), { inTurn: true }).status, "asking");
});

test("回合中途提问：结果时间取提问时间，加入看板或看过之后的新提问才能算未读", () => {
  const started = event("2026-10-28T10:00:00Z", "task_started");
  const first = item("2026-10-28T10:02:00Z", { type: "function_call", name: "request_user_input", call_id: "s1" });
  assert.deepEqual(pick(lastLifecycle([started, first].join("\n"))), { status: "asking", at: Date.parse("2026-10-28T10:02:00Z") });
  // 答完继续干活：回到回合开始时间；再问一次：取第二次提问的时间。
  const answer = item("2026-10-28T10:03:00Z", { type: "function_call_output", call_id: "s1", output: "A" });
  assert.deepEqual(pick(lastLifecycle([started, first, answer].join("\n"))), { status: "running", at: Date.parse("2026-10-28T10:00:00Z") });
  const second = item("2026-10-28T10:04:00Z", { type: "function_call", name: "request_user_input", call_id: "s2" });
  assert.deepEqual(pick(lastLifecycle([started, first, answer, second].join("\n"))), { status: "asking", at: Date.parse("2026-10-28T10:04:00Z") });
  // 异步提问后回合结束：回合结束时间更晚，照旧用它。
  const call = item("2026-10-28T10:00:30Z", { type: "function_call", name: "request_user_input_async", call_id: "c1" });
  const accepted = item("2026-10-28T10:00:31Z", { type: "function_call_output", call_id: "c1", output: "{\"accepted\":true}" });
  const done = event("2026-10-28T10:00:40Z", "task_complete", { last_agent_message: "先看看这两个选项。" });
  assert.deepEqual(pick(lastLifecycle([started, call, accepted].join("\n"))), { status: "asking", at: Date.parse("2026-10-28T10:00:30Z") });
  assert.deepEqual(pick(lastLifecycle([started, call, accepted, done].join("\n"))), { status: "asking", at: Date.parse("2026-10-28T10:00:40Z") });
  // 尾部窗口里看不到回合开始：仍以提问时间作为结果时间。
  assert.deepEqual(pick(lastLifecycle([first].join("\n"), { inTurn: true })), { status: "asking", at: Date.parse("2026-10-28T10:02:00Z") });
});

test("按创建日期定位 rollout，并区分进行中、等你回复、中断与无响应", async (t) => {
  const codexHome = await withDir(t);
  let now = Date.now();
  const sessions = new CodexSessions({ codexHome, now: () => now });
  const path = await writeRollout(codexHome, ID, [event("2026-10-28T10:00:00Z", "task_started")]);
  assert.equal((await sessions.status(ID)).status, "running");
  await writeFile(path, `${event("2026-10-28T10:00:00Z", "task_started")}\n${event("2026-10-28T10:01:00Z", "task_complete")}\n`);
  assert.equal((await sessions.status(ID)).status, "idle");
  await writeFile(path, `${event("2026-10-28T10:00:00Z", "task_started")}\n${event("2026-10-28T10:01:00Z", "turn_aborted")}\n`);
  assert.equal((await sessions.status(ID)).status, "interrupted");
  // 用户自己点停止（interrupted）或发新消息顶掉回合（replaced）：已停止，不算需要处理。
  for (const reason of ["interrupted", "replaced"]) {
    await writeFile(path, `${event("2026-10-28T10:00:00Z", "task_started")}\n${event("2026-10-28T10:01:00Z", "turn_aborted", { reason })}\n`);
    assert.equal((await sessions.status(ID)).status, "stopped", reason);
  }
  await writeFile(path, `${event("2026-10-28T10:00:00Z", "task_started")}\n${event("2026-10-28T10:01:00Z", "turn_aborted", { reason: "review_ended" })}\n`);
  assert.equal((await sessions.status(ID)).status, "interrupted", "其它原因仍按中断");
  await writeFile(path, `${event("2026-10-28T10:00:00Z", "task_started")}\n`);
  const old = new Date(now - STALLED_AFTER_MS - 60_000);
  await utimes(path, old, old);
  const stalled = await sessions.status(ID);
  assert.equal(stalled.status, "stalled");
  assert.equal(stalled.updatedAt, Math.round((await stat(path)).mtimeMs));
  now += 1;
  assert.equal(await sessions.locate(ID), path, "命中缓存路径");
});

test("日期目录对不上时回退遍历；找不到时区分已归档与缺失", async (t) => {
  const codexHome = await withDir(t);
  const sessions = new CodexSessions({ codexHome });
  const path = await writeRollout(codexHome, ID, [event("2026-10-28T10:00:00Z", "task_complete")], { day: "01" });
  assert.equal(await sessions.locate(ID), path);
  assert.deepEqual(await sessions.status(OTHER), { status: "missing", updatedAt: null, turnAt: null, activity: null, summary: null });
  await mkdir(join(codexHome, "archived_sessions"), { recursive: true });
  await writeFile(join(codexHome, "archived_sessions", `rollout-2026-10-25T01-15-48-${OTHER}.jsonl.zst`), "");
  assert.equal((await new CodexSessions({ codexHome }).status(OTHER)).status, "archived");
});

test("session_index 同一会话取最后一次的名字，并按文件变化缓存", async (t) => {
  const codexHome = await withDir(t);
  const sessions = new CodexSessions({ codexHome });
  assert.equal((await sessions.titles()).size, 0);
  const index = join(codexHome, "session_index.jsonl");
  await writeFile(index, [
    JSON.stringify({ id: ID, thread_name: "Respond to greeting" }),
    "{broken",
    JSON.stringify({ id: ID, thread_name: "  排查 Chrome 无痕模式差异 " }),
    JSON.stringify({ id: OTHER, thread_name: "" })
  ].join("\n"));
  const titles = await sessions.titles();
  assert.equal(titles.get(ID), "排查 Chrome 无痕模式差异");
  assert.equal(titles.has(OTHER), false);
  assert.equal(await sessions.titles(), titles);
});

async function serviceFixture(t, options = {}) {
  const dir = await withDir(t);
  const codexHome = join(dir, "codex");
  await mkdir(codexHome);
  const rolloutPath = await writeRollout(codexHome, ID, [event("2026-10-28T10:00:00Z", "task_started"), event("2026-10-28T10:01:00Z", "task_complete")]);
  await writeFile(join(codexHome, "session_index.jsonl"), `${JSON.stringify({ id: ID, thread_name: "Codex 起的名字" })}\n`);
  const opened = [];
  const { controller, store } = createTestBoard(t, { dataDir: dir, source: new CodexSessions({ codexHome }), openThread: async (id) => { opened.push(id); } });
  const { service, call } = createTestTasksService(controller, options);
  return { service, controller, store, dir, codexHome, opened, rolloutPath, call };
}

test("看板 0600 原子写；无改动不增加 revision；颜色取最少使用的（归档任务不占颜色）", async (t) => {
  const { call, store } = await serviceFixture(t);
  assert.deepEqual((await call("list")).revision, 0);
  const added = await call("add", { threadId: ID, title: " a  b " });
  assert.equal(added.revision, 1);
  assert.equal(added.tasks[0].suggestedName, "Codex 起的名字");
  assertMode(await stat(store.paths.board), 0o600);
  assert.equal((await call("rename", { threadId: ID, name: null })).revision, 1, "无改动不写盘");
  assert.equal(pickColor([]), 0);
  assert.equal(pickColor([{ color: 0, archivedAt: null }, { color: 1, archivedAt: null }, { color: 0, archivedAt: null }]), 2);
  assert.equal(pickColor([{ color: 0, archivedAt: 5 }]), 0);
});

test("加入看板默认用推荐名，可改名，留空回到推荐名；重复加入不改动", async (t) => {
  const { call, store } = await serviceFixture(t);
  const empty = await call("list");
  assert.deepEqual([empty.revision, empty.tasks], [0, []]);
  let board = await call("add", { threadId: ID, title: "侧栏标题", projectId: "/repo" });
  assert.equal(board.revision, 1);
  assert.equal(board.tasks[0].name, "Codex 起的名字", "session_index 的最新名字优先于加入时的侧栏标题");
  assert.equal(board.tasks[0].status, "idle");
  assert.equal(board.tasks[0].projectId, "/repo");
  assert.equal((await call("add", { threadId: ID, title: "again" })).revision, 1);
  board = await call("rename", { threadId: ID, name: "  重构播放器  " });
  assert.equal(board.tasks[0].name, "重构播放器");
  assert.equal(board.tasks[0].customName, "重构播放器");
  board = await call("rename", { threadId: ID, name: null });
  assert.equal(board.tasks[0].name, "Codex 起的名字");
  assert.equal(board.tasks[0].customName, null);
  board = await call("add", { threadId: OTHER, title: "第二个任务" });
  assert.deepEqual(board.tasks.map((task) => [task.threadId, task.name, task.status, task.color]), [
    [OTHER, "第二个任务", "missing", 1], [ID, "Codex 起的名字", "idle", 0]
  ]);
  assert.equal((await store.read()).tasks.length, 2, "任务长期保留在数据文件里");
});

test("完成即移出，可按原位置撤销；参数严格校验", async (t) => {
  const { call } = await serviceFixture(t);
  await call("add", { threadId: ID, title: "一" });
  await call("add", { threadId: OTHER, title: "二" });
  await call("rename", { threadId: ID, name: "自定义" });
  const removed = await call("remove", { threadId: ID });
  assert.deepEqual(removed.tasks.map((task) => task.threadId), [OTHER]);
  assert.equal(removed.removed.index, 1);
  assert.match(removed.removed.token, /^[A-Za-z0-9_-]{6,64}$/);
  const restored = await call("restore", { token: removed.removed.token });
  assert.deepEqual(restored.tasks.map((task) => [task.threadId, task.name, task.color]), [[OTHER, "二", 1], [ID, "自定义", 0]]);
  assert.equal((await call("remove", { threadId: "01a10000-0000-7000-8000-000000000000" })).removed, null);
  await assert.rejects(call("add", { threadId: "../etc" }), { code: "RPC_INVALID_PARAMS" });
  await assert.rejects(call("add", { threadId: ID, extra: 1 }), { code: "RPC_INVALID_PARAMS" });
  await assert.rejects(call("rename", { threadId: ID, name: 1 }), { code: "RPC_INVALID_PARAMS" });
  await assert.rejects(call("restore", { token: "x" }), { code: "RPC_INVALID_PARAMS" });
  await assert.rejects(call("restore", { token: removed.removed.token }), { code: "NOT_FOUND" }, "撤销令牌只能用一次");
});

test("批量移出后撤销按移出的逆序放回，每个任务回到原位置", async (t) => {
  const { call } = await serviceFixture(t);
  const ids = [
    "01a10000-0000-7000-8000-00000000000a",
    "01a10000-0000-7000-8000-00000000000b",
    "01a10000-0000-7000-8000-00000000000c",
    "01a10000-0000-7000-8000-00000000000d"
  ];
  // 新加入的排在最前：看板顺序是 d c b a。
  for (const id of ids) await call("add", { threadId: id, title: id.at(-1) });
  const original = (await call("list")).tasks.map((task) => task.threadId);
  // 与渲染端 removeArchived 一样按看板顺序逐个移出，记下的 index 是移出前面那些之后的位置。
  const entries = [];
  for (const id of [original[0], original[2], original[3]]) {
    const { removed } = await call("remove", { threadId: id });
    entries.push({ task: removed.task, index: removed.index, token: removed.token });
  }
  assert.deepEqual(entries.map(({ index }) => index), [0, 1, 1]);
  let board;
  for (const { token } of undoRestoreOrder(entries)) board = await call("restore", { token });
  assert.deepEqual(board.tasks.map((task) => task.threadId), original);
  assert.deepEqual(entries.map(({ task }) => task.threadId), [original[0], original[2], original[3]], "不改动传入的数组");
});

test("第二行旧文字：减少动效或动画没开始时立即移除，否则等动画结束", () => {
  const fakeLabel = (animations) => {
    const classes = new Set(["label", "in"]);
    const listeners = new Map();
    return {
      removed: false,
      classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), has: (name) => classes.has(name) },
      addEventListener: (type, listener) => listeners.set(type, listener),
      getAnimations: () => animations,
      remove() { this.removed = true; },
      fire: (type) => listeners.get(type)?.()
    };
  };
  const motion = { matchMedia: () => ({ matches: false }) };
  const reduced = { matchMedia: () => ({ matches: true }) };

  const animating = fakeLabel([{}]);
  retireLabel(animating, motion);
  assert.equal(animating.classList.has("out"), true);
  assert.equal(animating.classList.has("in"), false);
  assert.equal(animating.removed, false, "动画进行中先留着");
  animating.fire("animationend");
  assert.equal(animating.removed, true);

  const withReducedMotion = fakeLabel([{}]);
  retireLabel(withReducedMotion, reduced);
  assert.equal(withReducedMotion.removed, true, "prefers-reduced-motion 下 animationend 不会触发");

  const notStarted = fakeLabel([]);
  retireLabel(notStarted, motion);
  assert.equal(notStarted.removed, true, "animation:none 或不可见时没有动画可等");
});

test("换颜色；回合结束后未读，看过之后已读且已读时间只往后推", async (t) => {
  const { call, store } = await serviceFixture(t);
  let board = await call("add", { threadId: ID, title: "一" });
  // 回合在 2026-10-28 结束，早于加入时间，加入即视为已看过。
  assert.equal(board.tasks[0].unread, false);
  assert.equal(board.tasks[0].turnAt, Date.parse("2026-10-28T10:01:00Z"));
  board = await call("recolor", { threadId: ID, color: 7 });
  assert.equal(board.tasks[0].color, 7);
  await assert.rejects(call("recolor", { threadId: ID, color: 8 }), { code: "RPC_INVALID_PARAMS" });
  board = await call("restore", { token: (await call("remove", { threadId: ID })).removed.token });
  assert.equal(board.tasks[0].color, 7, "撤销放回保留颜色");
  await store.transact((draft) => { draft.tasks[0].seenAt = 5; return { changed: true }; });
  board = await call("list");
  assert.equal(board.tasks[0].unread, true, "已读时间早于回合结束");
  board = await call("seen", { threadId: ID, at: board.tasks[0].turnAt });
  assert.equal(board.tasks[0].unread, false);
  assert.equal((await call("seen", { threadId: ID, at: 10 })).revision, board.revision, "更早的已读时间不覆盖");
  await assert.rejects(call("seen", { threadId: ID, at: Date.now() + 3_600_000 }), { code: "RPC_INVALID_PARAMS" });
});

test("长轮询：内容没变时挂起，会话记录追加后立即返回新的进度", async (t) => {
  const { call, rolloutPath } = await serviceFixture(t);
  const first = await call("add", { threadId: ID, title: "一" });
  assert.equal(first.tasks[0].summary, null);
  const quiet = Date.now();
  assert.equal((await call("watch", { since: first.sig, waitMs: 400 })).sig, first.sig);
  assert.ok(Date.now() - quiet >= 350, "没变化时等满 waitMs");
  const immediate = Date.now();
  assert.equal((await call("watch", { since: "stale", waitMs: 5000 })).sig, first.sig, "since 不同立即返回");
  assert.ok(Date.now() - immediate < 300);
  const waiting = call("watch", { since: first.sig, waitMs: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await appendFile(rolloutPath, `${event("2026-10-28T10:05:00Z", "task_started")}\n${item("2026-10-28T10:05:01Z", { type: "custom_tool_call", name: "exec", call_id: "c", input: "await tools.exec_command({cmd:\"npm test\"})" })}\n`);
  const started = Date.now();
  const next = await waiting;
  assert.ok(Date.now() - started < 1500, "变化后很快返回");
  assert.equal(next.tasks[0].status, "running");
  assert.deepEqual(next.tasks[0].activity, { kind: "tool", label: "运行 npm test" }, "活动是结构化的");
  await assert.rejects(call("watch", { since: 1 }), { code: "RPC_INVALID_PARAMS" });
});

test("进度：工具调用、改文件、进度说明与回复摘要", () => {
  const turn = (...lines) => [event("2026-10-28T10:00:00Z", "task_started"), ...lines].join("\n");
  const say = (text) => item("2026-10-28T10:00:01Z", { type: "message", role: "assistant", content: [{ type: "output_text", text }] });
  const tool = (input) => item("2026-10-28T10:00:02Z", { type: "custom_tool_call", name: "exec", call_id: "x", input });
  const output = item("2026-10-28T10:00:03Z", { type: "custom_tool_call_output", call_id: "x", output: "很长的输出" });
  const reasoning = item("2026-10-28T10:00:04Z", { type: "reasoning" });
  assert.equal(lastLifecycle(turn()).activity, "思考中");
  assert.equal(lastLifecycle(turn(tool("const patch = \"*** Begin Patch\\n*** Update File: /repo/src/a.mjs\\n@@\""))).activity, "修改 a.mjs");
  assert.equal(lastLifecycle(turn(say("**先确认**当前分支。\n细节"), tool("x"), output, reasoning)).activity, "先确认当前分支。", "思考间隙显示最近的进度说明");
  const done = lastLifecycle([turn(), event("2026-10-28T10:01:00Z", "task_complete", { last_agent_message: "已完成：[报告](/a/b.md)\n- 第二行" })].join("\n"));
  assert.deepEqual([done.status, done.summary, done.activity], ["idle", "已完成：报告", undefined]);
  const asked = lastLifecycle([turn(), event("2026-10-28T10:01:00Z", "task_complete", { last_agent_message: "改好了。\n\n要我顺手提交吗？" })].join("\n"));
  assert.deepEqual([asked.status, asked.summary], ["asking", "要我顺手提交吗？"]);
});

test("Trace：思考、回复、工具首尾相接，token 挂在响应最后一段，进行中留开放段", () => {
  const say = (at, text) => item(at, { type: "message", role: "assistant", content: [{ type: "output_text", text }] });
  const tokens = (at, output, reasoning) => JSON.stringify({ timestamp: at, type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 900, output_tokens: output, reasoning_output_tokens: reasoning }, model_context_window: 1000 } } });
  const output = (at, callId, text) => JSON.stringify({ timestamp: at, type: "response_item", payload: { type: "custom_tool_call_output", call_id: callId, output: [{ type: "input_text", text }] } });
  const { model, contextWindow, turns } = parseTrace([
    JSON.stringify({ timestamp: "2026-10-28T10:00:00Z", type: "turn_context", payload: { model: "gpt-x" } }),
    event("2026-10-28T10:00:00Z", "task_started"),
    item("2026-10-28T10:00:04Z", { type: "reasoning" }),
    item("2026-10-28T10:00:06Z", { type: "reasoning" }),
    say("2026-10-28T10:00:08Z", "先跑测试。"),
    item("2026-10-28T10:00:09Z", { type: "custom_tool_call", name: "exec", call_id: "a", input: "tools.exec_command({cmd:\"npm test\"})" }),
    tokens("2026-10-28T10:00:10Z", 90, 30),
    output("2026-10-28T10:00:15Z", "a", "Script failed\nOutput:"),
    item("2026-10-28T10:00:18Z", { type: "custom_tool_call", name: "exec", call_id: "b", input: "\"*** Update File: /r/a.mjs\"" }),
    tokens("2026-10-28T10:00:18Z", 40, 0),
    output("2026-10-28T10:00:19Z", "b", "Script completed"),
    event("2026-10-28T10:00:25Z", "task_complete", { last_agent_message: "要提交吗？", time_to_first_token_ms: 1200 }),
    event("2026-10-28T10:01:00Z", "task_started"),
    item("2026-10-28T10:01:02Z", { type: "reasoning" })
  ].join("\n"));
  assert.deepEqual([model, contextWindow, turns.length], ["gpt-x", 1000, 2]);
  const [done, live] = turns;
  const sec = (ms) => ms === null ? null : (ms - Date.parse("2026-10-28T10:00:00Z")) / 1000;
  assert.deepEqual(done.segments.map(({ lane, kind, start, end, failed }) => [lane, kind, sec(start), sec(end), failed ?? null]), [
    ["model", "think", 0, 6, null], ["model", "reply", 6, 8, null], ["model", "call", 8, 9, null],
    ["shell", "tool", 10, 15, true], ["model", "call", 15, 18, null], ["edit", "tool", 18, 19, false]
  ], "连续思考合并；工具在响应结束后才开始");
  assert.deepEqual(done.segments[2].tokens, { output: 90, reasoning: 30, perSecond: 10 });
  assert.equal(done.segments[2].label, "准备运行 npm test");
  assert.deepEqual([done.status, done.asking, done.ttftMs, done.tokens.output], ["done", true, 1200, 130]);
  assert.deepEqual(live.segments.map(({ kind, end }) => [kind, end === null]), [["think", false], ["think", true]].slice(0, live.segments.length));
  assert.equal(live.segments.at(-1).end, null, "进行中的回合留一段开放的思考");
  assert.equal(live.status, "running");
});

test("Trace 长轮询：会话记录追加后返回新的段", async (t) => {
  const { call, rolloutPath } = await serviceFixture(t);
  const first = await call("trace", { threadId: ID });
  assert.equal(first.turns.length, 1);
  const waiting = call("trace", { threadId: ID, since: first.sig, waitMs: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await appendFile(rolloutPath, `${event("2026-10-28T10:05:00Z", "task_started")}\n`);
  const next = await waiting;
  assert.notEqual(next.sig, first.sig);
  assert.equal(next.turns.at(-1).status, "running");
  await assert.rejects(call("trace", { threadId: "nope" }), { code: "RPC_INVALID_PARAMS" });
});

test("深链兜底只接受合法会话 id", async (t) => {
  const { call, opened } = await serviceFixture(t);
  assert.deepEqual(await call("open", { threadId: ID }), { opened: true });
  assert.deepEqual(opened, [ID]);
  await assert.rejects(call("open", { threadId: "x;rm" }), { code: "RPC_INVALID_PARAMS" });
});

test("看板文件只含白名单字段（v2）", async (t) => {
  const { call, store } = await serviceFixture(t);
  await call("add", { threadId: ID, title: "一", projectId: "/repo" });
  const saved = JSON.parse(await readFile(store.paths.board, "utf8"));
  assert.deepEqual(Object.keys(saved), ["version", "revision", "tasks", "suppressed", "trash"]);
  assert.equal(saved.version, 2);
  assert.deepEqual(Object.keys(saved.tasks[0]).sort(), ["addedAt", "archivedAt", "color", "customName", "group", "pinned", "projectId", "seenAt", "suggestedName", "threadId"]);
});

test("新建会话的客户端临时 id 按 Codex 绑定换成真实 id，看板两个 id 都认", async (t) => {
  const CLIENT = "55df1b41-eb1f-4317-a606-7543ae182ba0";
  const { call, opened, codexHome } = await serviceFixture(t);
  const statePath = join(codexHome, ".codex-global-state.json");
  // 还没绑定：按原 id 存，状态为缺失。
  let board = await call("add", { threadId: CLIENT, title: "新会话" });
  assert.deepEqual(board.tasks.map((task) => [task.threadId, task.status, task.aliases]), [[CLIENT, "missing", []]]);
  // 发出第一条消息后 Codex 写入绑定：存量任务按真实 id 读状态，并带上别名。
  await writeFile(statePath, JSON.stringify({ "electron-persisted-atom-state": {
    "client-thread-bindings-v1": { [`client-new-thread:${CLIENT}`]: ID, "client-new-thread:bad id": ID }
  } }));
  board = await call("list");
  assert.deepEqual(board.tasks.map((task) => [task.threadId, task.status, task.name, task.aliases]), [[CLIENT, "idle", "Codex 起的名字", [ID]]]);
  assert.equal((await call("trace", { threadId: CLIENT })).turns.length > 0, true, "Trace 也能按客户端 id 读到记录");
  await call("open", { threadId: CLIENT });
  assert.deepEqual(opened, [ID], "深链用真实 id");
  // 已绑定时加入：存真实 id；客户端 id 与真实 id 都视为同一任务。
  await call("remove", { threadId: CLIENT });
  board = await call("add", { threadId: CLIENT, title: "新会话" });
  assert.deepEqual(board.tasks.map((task) => [task.threadId, task.aliases]), [[ID, [CLIENT]]]);
  assert.equal((await call("add", { threadId: ID })).tasks.length, 1);
});

test("Codex 26.1111 起绑定按窗口存在 electron-owner-atoms:<hash> 下，也能换成真实 id", async (t) => {
  const CLIENT = "52c64417-e96b-46fc-b3ef-2e698cbd06d0";
  const OTHER = "0a5423a2-c421-41db-9885-7d2a4741cd63";
  const { call, codexHome } = await serviceFixture(t);
  const statePath = join(codexHome, ".codex-global-state.json");
  await call("add", { threadId: CLIENT, title: "新会话" });
  // 新旧两种位置同时存在、多个窗口各有一份时都要认；数组和非字符串值忽略。
  await writeFile(statePath, JSON.stringify({
    "electron-persisted-atom-state": { "draft-thread-identities-v1": { "new-conversation": `client-new-thread:${OTHER}` } },
    "electron-owner-atoms:b37c0cad": { "client-thread-bindings-v1": { [`client-new-thread:${CLIENT}`]: ID }, [`thread-client-id-v1:local%3A${ID}`]: `client-new-thread:${CLIENT}` },
    "electron-owner-atoms:other": { "client-thread-bindings-v1": [`client-new-thread:${OTHER}`] },
    "electron-owner-atoms:broken": { "client-thread-bindings-v1": { [`client-new-thread:${OTHER}`]: 42 } }
  }));
  const board = await call("list");
  assert.deepEqual(board.tasks.map((task) => [task.threadId, task.status, task.aliases]), [[CLIENT, "idle", [ID]]]);
});

test("宿主归档的任务由控制面移进看板归档（不删除）；放回活跃看板后带 keepArchived，不再自动归档", async (t) => {
  const { call, store, codexHome, rolloutPath } = await serviceFixture(t);
  await call("add", { threadId: ID, title: "一" });
  // 会话在 Codex 里归档：rollout 搬进 archived_sessions。
  const { rename } = await import("node:fs/promises");
  await mkdir(join(codexHome, "archived_sessions"), { recursive: true });
  const live = (await call("list")).tasks[0];
  assert.equal(live.archivePending, false);
  await rename(rolloutPath, join(codexHome, "archived_sessions", rolloutPath.split(/[\\/]/).at(-1)));
  const pending = await call("list");
  assert.deepEqual([pending.tasks[0].hostStatus, pending.tasks[0].archivePending, pending.tasks[0].archived], ["archived", true, false], "读操作只标记，不写盘");
  assert.equal((await store.read()).revision, 1);
  const reconciled = await call("reconcile");
  assert.deepEqual(reconciled.archived, [ID]);
  assert.deepEqual(reconciled.tasks, [], "活跃看板里不再显示");
  assert.equal(reconciled.archivedCount, 1);
  const archived = await call("list", { archived: true });
  assert.deepEqual(archived.tasks.map((task) => [task.threadId, task.archived, task.name]), [[ID, true, "Codex 起的名字"]], "保留可恢复记录");
  const back = await call("unarchive", { threadId: ID });
  assert.equal(back.tasks[0].keepArchived, true);
  assert.equal(back.tasks[0].archivePending, false, "用户放回后不再自动归档");
  assert.deepEqual((await call("reconcile")).archived, []);
  assert.equal((await store.read()).tasks[0].keepArchived, true, "标记写入数据文件");
});

async function stateDatabase(home) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(home, ".codex-global-state.sqlite"));
  db.exec("CREATE TABLE settings (scope TEXT, key TEXT, value TEXT, PRIMARY KEY (scope, key)) WITHOUT ROWID");
  return db;
}

test("SQLite 绑定优先于迁移前的 JSON，自动加入和侧栏临时 id 对应同一条已读任务", async (t) => {
  const { call, store, opened, codexHome: home } = await serviceFixture(t);
  const temp = "52c64417-e96b-46fc-b3ef-2e698cbd06d0";
  const key = `client-new-thread:${temp}`;
  await writeFile(join(home, ".codex-global-state.json"), JSON.stringify({ "client-thread-bindings-v1": { [key]: OTHER } }));
  const db = await stateDatabase(home);
  try {
    const put = db.prepare("INSERT INTO settings VALUES(?,?,?)");
    put.run("electron-owner-atoms:1", "client-thread-bindings-v1", JSON.stringify({ [key]: ID }));
    put.run("electron-owner-atoms:2", "client-thread-bindings-v1", "{");
    put.run("global", "thread-project-assignments", JSON.stringify({ [ID]: { projectId: "desktop" } }));
  } finally { db.close(); }
  await call("add", { threadId: ID });
  await store.transact((draft) => { for (const task of draft.tasks) task.seenAt = 1; return { changed: true }; });
  const { tasks: [task] } = await call("list");
  assert.deepEqual([task.aliases, task.projectId, task.unread], [[temp], "desktop", true]);
  assert.equal((await call("add", { threadId: temp })).tasks.length, 1);
  await call("open", { threadId: temp });
  assert.deepEqual(opened, [ID]);
  assert.equal((await call("seen", { threadId: task.threadId, at: task.turnAt })).tasks[0].unread, false);
});

test("SQLite 中只有 WAL 变化时也能唤醒看板，反向索引只补本机缺失的绑定", async (t) => {
  const { call, codexHome: home } = await serviceFixture(t);
  const temp = "55df1b41-eb1f-4317-a606-7543ae182ba0";
  const db = await stateDatabase(home);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    const put = db.prepare("INSERT INTO settings VALUES('electron-owner-atoms:test',?,?)");
    put.run("client-thread-bindings-v1", "{}");
    put.run(`thread-client-id-v1:remote%3A${ID}`, JSON.stringify(`client-new-thread:${OTHER}`));
    const initial = await call("add", { threadId: ID });
    assert.deepEqual(initial.tasks[0].aliases, []);
    const watching = call("watch", { since: initial.sig, waitMs: 6000 });
    await new Promise((resolve) => setTimeout(resolve, 80));
    put.run(`thread-client-id-v1:local%3A${ID}`, JSON.stringify(`client-new-thread:${temp}`));
    const next = await watching;
    assert.deepEqual(next.tasks[0].aliases, [temp]);
    assert.notEqual(next.sig, initial.sig);
  } finally { db.close(); }
});

test("SQLite 不可读时兼容旧 JSON，数据库恢复后更新，短暂故障不回退旧绑定", async (t) => {
  const home = await withDir(t);
  const sessions = new CodexSessions({ codexHome: home });
  const key = "client-new-thread:temporary-123";
  const dbPath = join(home, ".codex-global-state.sqlite");
  await writeFile(join(home, ".codex-global-state.json"), JSON.stringify({ "client-thread-bindings-v1": { [key]: OTHER } }));
  await writeFile(dbPath, "bad db");
  assert.equal(await sessions.canonicalId("temporary-123"), OTHER);
  await rm(dbPath);
  const db = await stateDatabase(home);
  try {
    const put = db.prepare("INSERT INTO settings VALUES('global',?,?)");
    put.run("client-thread-bindings-v1", JSON.stringify({ [key]: ID }));
    put.run(`thread-client-id-v1:local%3A${OTHER}`, JSON.stringify(key));
  } finally { db.close(); }
  assert.equal(await sessions.canonicalId("temporary-123"), ID);
  assert.deepEqual(await sessions.aliases(OTHER), []);
  await writeFile(dbPath, "unavailable");
  assert.equal(await sessions.canonicalId("temporary-123"), ID);
});

test("Codex 写入 .codex-global-state.json 绑定或项目归属后，长轮询立即返回新标题与归属", async (t) => {
  const CLIENT = "66df1b41-eb1f-4317-a606-7543ae182ba0";
  const { call, codexHome } = await serviceFixture(t);
  const statePath = join(codexHome, ".codex-global-state.json");
  const initial = await call("add", { threadId: CLIENT, title: "新会话" });
  const watching = call("watch", { since: initial.sig, waitMs: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  await writeFile(statePath, JSON.stringify({
    "electron-persisted-atom-state": {
      "client-thread-bindings-v1": { [`client-new-thread:${CLIENT}`]: ID },
      "thread-project-assignments": { [ID]: { projectId: "proj-1" } }
    }
  }));
  const next = await watching;
  assert.notEqual(next.sig, initial.sig);
  assert.deepEqual(next.tasks.map((task) => [task.threadId, task.name, task.projectId, task.aliases]), [[CLIENT, "Codex 起的名字", "proj-1", [ID]]]);
});
