import assert from "node:assert/strict";
import { appendFile, mkdir, open, readFile, rename, stat, utimes, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { AntigravitySessions, parseAntigravityTrace } from "../src/adapters/antigravity/sessions.mjs";
import { CodexSessions, lastLifecycle, parseTrace } from "../src/adapters/codex/sessions.mjs";
import { createStatCache, watchFiles } from "../src/adapters/shared/sessions/file-watch.mjs";
import { tempDir } from "./helpers/board.mjs";
import { codexEvent, codexItem, codexThreadId, createAntigravityDb, writeAntigravityTranscript, writeCodexIndex, writeCodexRollout } from "./helpers/session-fixtures.mjs";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const iso = (offset) => new Date(NOW + offset).toISOString();
const planMessage = (steps) => codexItem(iso(-50_000), {
  type: "message", role: "assistant", phase: "commentary",
  content: [{ type: "output_text", text: "```companion-plan\n" + JSON.stringify({ plan: steps }) + "\n```" }]
});
const waitFor = async (check, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
};

// ---- P0-03 Codex 等长改写 ----

test("Codex：同一 inode 等长改写（alpha → bravo，大小不变、末尾锚点不变）时已有实例重建摘要，计划与 Trace 戳都跟着变", async (t) => {
  const codexHome = await tempDir(t, "s2-codex-rewrite-");
  const created = NOW - 3_600_000;
  const id = codexThreadId(created, 1);
  const path = await writeCodexRollout(codexHome, id, [
    codexEvent(iso(-60_000), "task_started"),
    planMessage([{ step: "alpha", status: "in_progress" }]),
    codexItem(iso(-40_000), { type: "function_call", name: "exec_command", call_id: "c1", arguments: JSON.stringify({ cmd: "npm test" }) })
  ], { createdAt: created });
  const source = new CodexSessions({ codexHome, now: () => NOW });
  assert.equal((await source.plan(id)).steps[0].text, "alpha");
  const stampBefore = await source.stamp(id);
  const before = await stat(path);
  const text = await readFile(path, "utf8");
  const index = text.indexOf("alpha");
  const handle = await open(path, "r+");
  try { await handle.write(Buffer.from("bravo"), 0, 5, Buffer.byteLength(text.slice(0, index))); } finally { await handle.close(); }
  await utimes(path, new Date(), new Date(before.mtimeMs + 2000));
  const after = await stat(path);
  assert.equal(after.ino, before.ino, "同一 inode");
  assert.equal(after.size, before.size, "大小不变");
  source.statCache.invalidate(path);
  assert.equal((await source.plan(id)).steps[0].text, "bravo", "已有实例不再沿用旧计划");
  assert.equal((await new CodexSessions({ codexHome, now: () => NOW }).plan(id)).steps[0].text, "bravo");
  assert.notEqual(await source.stamp(id), stampBefore, "Trace 戳与摘要共用含 dev/ino 的身份，等长改写也会变");
  assert.match(await source.stamp(id), new RegExp(`:${after.ino}:`), "戳里带 inode");
});

// ---- P0-04 Codex 订阅跟随 ----

test("Codex 订阅：订阅时还没有会话记录的 id 由发现任务找到并接上；客户端临时 id 绑定后映射到真实文件；文件轮转后跟到新路径", async (t) => {
  const codexHome = await tempDir(t, "s2-codex-sub-");
  const created = NOW - 3_600_000;
  const later = codexThreadId(created, 7);
  const real = codexThreadId(created, 8);
  const temp = "0000aaaa-bbbb-4ccc-8ddd-000000000001";
  await writeCodexIndex(codexHome, []);
  const source = new CodexSessions({ codexHome, now: () => Date.now(), watchTiers: { tickMs: 20, hotMs: 20, warmMs: 40, coldMinMs: 80, debounceMs: 5, discoveryMs: 40 } });
  const events = [];
  const subscription = source.subscribe([later, temp], (event) => events.push(event));
  t.after(() => subscription.dispose());
  await subscription.ready;
  assert.deepEqual(subscription.unresolved.sort(), [later, temp].sort());

  // 1. 会话记录在订阅之后才出现（负缓存 60 秒也不影响）：发现任务接上，之后的写入唤醒订阅。
  const laterPath = await writeCodexRollout(codexHome, later, [codexEvent(iso(-1000), "task_started")], { createdAt: created });
  assert.ok(await waitFor(() => !subscription.unresolved.includes(later)), "发现任务找到新出现的会话记录");
  events.length = 0;
  await appendFile(laterPath, `${codexItem(iso(-500), { type: "function_call", name: "exec_command", call_id: "x", arguments: "{}" })}\n`);
  assert.ok(await waitFor(() => events.some((event) => event.ids === null || event.ids.includes(later))), "真实文件的写入唤醒订阅");

  // 2. 临时 id 绑定到真实 id（全局状态变化）：映射重建到真实会话记录。
  const realPath = await writeCodexRollout(codexHome, real, [codexEvent(iso(-1000), "task_started")], { createdAt: created });
  await writeFile(join(codexHome, ".codex-global-state.json"), JSON.stringify({ "client-thread-bindings-v1": { [`client-new-thread:${temp}`]: real } }));
  assert.ok(await waitFor(() => !subscription.unresolved.includes(temp)), "绑定出现后临时 id 接到真实文件");
  events.length = 0;
  await appendFile(realPath, `${codexItem(iso(-400), { type: "reasoning", summary: [] })}\n`);
  assert.ok(await waitFor(() => events.some((event) => event.ids === null || event.ids.includes(temp))), "真实文件的写入以临时 id 通知");

  // 3. 文件轮转（换了路径）：旧路径消失时重新定位，新路径的写入继续唤醒。
  const moved = laterPath.replace("rollout-", "rollout-0-");
  events.length = 0;
  await rename(laterPath, moved);
  assert.ok(await waitFor(() => events.some((event) => event.ids === null || event.ids?.includes(later))), "旧路径消失被发现");
  // 重建映射是异步的：等它接到新路径后再写入。
  await new Promise((resolve) => setTimeout(resolve, 200));
  events.length = 0;
  await appendFile(moved, `${codexItem(iso(-300), { type: "reasoning", summary: [] })}\n`);
  assert.ok(await waitFor(() => events.some((event) => event.ids === null || event.ids.includes(later))), "轮转后新路径的写入继续唤醒订阅");
  assert.equal(await source.locate(later), moved);
});

// ---- P1-05 Codex 并发工具与 spawn_agent ----

test("Codex：并发工具里一个先返回时活动仍是另一个运行中的工具；spawn_agent 的子会话 id 取自返回的结构化字段，不被参数正文里的 UUID 遮蔽", () => {
  const lifecycle = lastLifecycle([
    codexEvent(iso(-10_000), "task_started"),
    codexItem(iso(-9_000), { type: "function_call", name: "exec_command", call_id: "a", arguments: JSON.stringify({ cmd: "npm test" }) }),
    codexItem(iso(-8_000), { type: "function_call", name: "exec_command", call_id: "b", arguments: JSON.stringify({ cmd: "npm run lint" }) }),
    codexItem(iso(-7_000), { type: "function_call_output", call_id: "b", output: "ok" })
  ].join("\n"));
  assert.equal(lifecycle.activity, "运行 npm test", "b 返回后 a 仍在运行");
  const done = lastLifecycle([
    codexEvent(iso(-10_000), "task_started"),
    codexItem(iso(-9_000), { type: "function_call", name: "exec_command", call_id: "a", arguments: "{}" }),
    codexItem(iso(-7_000), { type: "function_call_output", call_id: "a", output: "ok" })
  ].join("\n"));
  assert.equal(done.activity, "思考中");

  const child = "019c8e12-aaaa-7bbb-8ccc-000000000001";
  const decoy = "019c8e12-dddd-7bbb-8ccc-0000000000ff";
  const existing = "019c8e12-eeee-7bbb-8ccc-000000000002";
  const trace = parseTrace([
    codexEvent(iso(-10_000), "task_started"),
    codexItem(iso(-9_000), { type: "function_call", name: "spawn_agent", call_id: "s", arguments: JSON.stringify({ message: `参考会话 ${decoy} 的结论` }) }),
    codexItem(iso(-8_500), { type: "function_call", name: "send_message", call_id: "m", arguments: JSON.stringify({ message: `别看 ${decoy}`, id: existing }) }),
    codexItem(iso(-8_000), { type: "function_call_output", call_id: "s", output: JSON.stringify({ agent_id: child, note: decoy }) }),
    codexItem(iso(-7_000), { type: "function_call_output", call_id: "m", output: "sent" }),
    codexEvent(iso(-5_000), "task_complete")
  ].join("\n"));
  const agents = trace.turns[0].segments.filter((segment) => segment.lane === "agent");
  assert.deepEqual(agents.map((segment) => [segment.invocationId, segment.childThreadId]), [["s", child], ["m", existing]]);
});

// ---- P0-05 分级轮询公平 ----

test("分级轮询：没有 fs.watch 事件、4 个以上持续活跃的 hot 会话，模拟时钟 60 秒内 warm / cold 文件也都得到检查", async () => {
  let clock = 0;
  const timers = new Set();
  const setTimer = (fn, ms) => { const timer = { fn, at: clock + ms }; timers.add(timer); return timer; };
  const clearTimer = (timer) => { timers.delete(timer); };
  const hot = ["/s/hot-1", "/s/hot-2", "/s/hot-3", "/s/hot-4", "/s/hot-5"];
  const warm = ["/s/warm-1", "/s/warm-2"];
  const cold = ["/s/cold-1", "/s/cold-2", "/s/cold-3", "/s/cold-4"];
  const checks = new Map();
  // hot 会话一直在写：每次 stat 的身份都不同。
  const statCache = createStatCache({
    now: () => clock,
    statImpl: async (path) => { checks.set(path, (checks.get(path) ?? 0) + 1); return { dev: 1, ino: 1, mtimeMs: hot.includes(path) ? clock : 1, size: 1 }; }
  });
  const watcher = watchFiles({
    paths: [...hot, ...warm, ...cold], statCache, now: () => clock, setTimer, clearTimer,
    classify: (path) => (hot.includes(path) ? "hot" : warm.includes(path) ? "warm" : "cold"),
    watchImpl: () => { throw new Error("no fs.watch"); }, onDirty() {}
  });
  while (clock < 60_000) {
    const next = [...timers].sort((a, b) => a.at - b.at)[0];
    if (!next) break;
    timers.delete(next);
    clock = Math.max(clock, next.at);
    next.fn();
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }
  watcher.dispose();
  for (const path of warm) assert.ok((checks.get(path) ?? 0) >= 10, `${path} 只检查了 ${checks.get(path) ?? 0} 次`);
  for (const path of cold) assert.ok((checks.get(path) ?? 0) >= 2, `${path} 只检查了 ${checks.get(path) ?? 0} 次`);
  for (const path of hot) assert.ok((checks.get(path) ?? 0) >= 120, `${path} 仍要高频检查（${checks.get(path) ?? 0} 次）`);
  const total = [...checks.values()].reduce((sum, value) => sum + value, 0);
  assert.ok(total <= 16 * 60 * 1.05, `总速率不超过 totalRate（${total} 次 / 60 秒）`);
});

test("stat 缓存：被订阅（pin）的身份也有最长有效期，轮询没轮到时读取方会重新 stat", async () => {
  let clock = 0;
  let mtime = 1;
  const statCache = createStatCache({ now: () => clock, pinMaxAgeMs: 1000, statImpl: async () => ({ dev: 1, ino: 1, mtimeMs: mtime, size: 1 }) });
  statCache.pin("/x");
  assert.equal((await statCache.stat("/x")).mtimeMs, 1);
  mtime = 2;
  clock = 500;
  assert.equal((await statCache.stat("/x")).mtimeMs, 1, "有效期内沿用");
  clock = 1500;
  assert.equal((await statCache.stat("/x")).mtimeMs, 2, "超过有效期重新 stat");
});

test("Codex：长时间没有写入的「进行中」会话（stalled）不再占用 hot 额度，恢复写入后回到 hot", async (t) => {
  const codexHome = await tempDir(t, "s2-codex-stalled-");
  const created = Date.now() - 3 * 3_600_000;
  const id = codexThreadId(created, 1);
  const path = await writeCodexRollout(codexHome, id, [codexEvent(new Date(created).toISOString(), "task_started")], { createdAt: created });
  const old = new Date(Date.now() - 2 * 3_600_000);
  await utimes(path, old, old);
  let checks = 0;
  const statCache = createStatCache({ statImpl: async (target) => { if (target === path) checks += 1; return stat(target); } });
  const source = new CodexSessions({ codexHome, statCache, watchTiers: { tickMs: 10, hotMs: 10, warmMs: 2000, coldMinMs: 2000, debounceMs: 5 } });
  assert.equal((await source.status(id)).status, "stalled");
  const subscription = source.subscribe([id], () => {});
  t.after(() => subscription.dispose());
  await subscription.ready;
  checks = 0;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(checks <= 2, `stalled 会话按 cold 档检查（300ms 内 ${checks} 次）`);
  await appendFile(path, `${codexItem(new Date().toISOString(), { type: "reasoning", summary: [] })}\n`);
  statCache.invalidate(path);
  assert.equal((await source.status(id)).status, "running", "重新写入后恢复为进行中");
  checks = 0;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(checks >= 8, `进行中的会话回到 hot 档（300ms 内 ${checks} 次）`);
});

// ---- P0-06 / P0-08 Antigravity ----

test("Antigravity：同一回合追加超过 530 KB 的工具输出后 companion-plan 仍在（已有实例增量推进，新实例冷启动扩大窗口）", async (t) => {
  const dataDir = await tempDir(t, "s2-agy-plan-");
  const id = "66666666-6666-4666-8666-666666666666";
  const store = createAntigravityDb(dataDir);
  t.after(() => store.close());
  store.put({ id, title: "长回合", modifiedAt: NOW - 1000, status: 2 });
  const plan = "```companion-plan\n" + JSON.stringify({ plan: [{ step: "读代码", status: "completed" }, { step: "写实现", status: "in_progress" }] }) + "\n```";
  const path = await writeAntigravityTranscript(dataDir, id, [
    { type: "USER_INPUT", created_at: iso(-60_000), content: "开始" },
    { type: "PLANNER_RESPONSE", created_at: iso(-50_000), content: plan },
    { type: "PLANNER_RESPONSE", created_at: iso(-40_000), tool_calls: [{ name: "run_command", id: "c1", args: {} }] }
  ]);
  const source = new AntigravitySessions({ dataDir, now: () => NOW });
  assert.equal((await source.plan(id))?.steps.length, 2);
  await appendFile(path, `${JSON.stringify({ type: "GENERIC", created_at: iso(-30_000), tool_call_id: "c1", content: `Created At: x\n${"y".repeat(530_000)}` })}\n`);
  source.statCache.invalidate(path);
  assert.equal((await source.plan(id))?.steps.length, 2, "已有实例：同一回合的计划保留");
  const fresh = new AntigravitySessions({ dataDir, now: () => NOW });
  assert.equal((await fresh.plan(id))?.steps.length, 2, "新实例：没在 512 KiB 里找到回合开头就扩大窗口");
  // 新的用户输入开始新回合：计划才过期。
  await appendFile(path, `${JSON.stringify({ type: "USER_INPUT", created_at: iso(-20_000), content: "下一个问题" })}\n`);
  source.statCache.invalidate(path);
  await appendFile(path, `${JSON.stringify({ type: "USER_INPUT", created_at: iso(-10_000), content: "再下一个" })}\n`);
  source.statCache.invalidate(path);
  assert.equal(await source.plan(id), null, "进入新回合后旧计划不再显示");
});

test("Antigravity：原生 task.md 与「没有清单」都按文件身份缓存，相同身份连续 readMany({ fresh: false }) 不再读取", async (t) => {
  const dataDir = await tempDir(t, "s2-agy-task-");
  const withTask = "77777777-7777-4777-8777-777777777777";
  const withoutTask = "88888888-8888-4888-8888-888888888888";
  const store = createAntigravityDb(dataDir);
  t.after(() => store.close());
  for (const id of [withTask, withoutTask]) {
    store.put({ id, title: id, modifiedAt: NOW - 1000, status: 1 });
    await writeAntigravityTranscript(dataDir, id, [{ type: "USER_INPUT", created_at: iso(-60_000), content: "开始" }]);
  }
  await writeFile(join(dataDir, "brain", withTask, "task.md"), "- [x] 一\n- [/] 二\n");
  await writeFile(join(dataDir, "brain", withoutTask, "task.md"), "# 只有标题，没有清单项\n");
  const require = createRequire(import.meta.url);
  const fsp = require("node:fs/promises");
  const original = fsp.readFile;
  let reads = 0;
  fsp.readFile = function counted(path, ...rest) { if (String(path).endsWith("task.md")) reads += 1; return original.call(this, path, ...rest); };
  syncBuiltinESMExports();
  t.after(() => { fsp.readFile = original; syncBuiltinESMExports(); });
  const source = new AntigravitySessions({ dataDir, now: () => NOW });
  const first = await source.readMany([withTask, withoutTask]);
  assert.equal(first.get(withTask).plan.source, "native");
  assert.equal(first.get(withoutTask).plan, null);
  const afterFirst = reads;
  assert.equal(afterFirst, 2);
  for (let round = 0; round < 3; round += 1) await source.readMany([withTask, withoutTask], { fresh: false });
  assert.equal(reads, afterFirst, "同一文件身份：解析结果（含空结果）直接复用");
  await writeFile(join(dataDir, "brain", withTask, "task.md"), "- [x] 一\n- [x] 二\n- [ ] 三\n");
  const changed = await source.readMany([withTask]);
  assert.equal(changed.get(withTask).plan.steps.length, 3, "文件变了才重新读取");
});

test("Antigravity：task.md 存在却读不出来时报计划读取失败（planError），不当成「没有计划」", async (t) => {
  const dataDir = await tempDir(t, "s2-agy-task-err-");
  const id = "99999999-9999-4999-8999-999999999999";
  const store = createAntigravityDb(dataDir);
  t.after(() => store.close());
  store.put({ id, title: "x", modifiedAt: NOW - 1000, status: 1 });
  await mkdir(join(dataDir, "brain", id, "task.md"), { recursive: true });
  const source = new AntigravitySessions({
    dataDir, now: () => NOW,
    statCache: createStatCache({ statImpl: async (path) => { if (String(path).endsWith("task.md")) throw Object.assign(new Error("busy"), { code: "EBUSY" }); return stat(path); } })
  });
  const entry = (await source.readMany([id])).get(id);
  assert.equal(entry.plan, null);
  assert.deepEqual(entry.planError, { code: "EBUSY", retryable: true });
});

// ---- P1-04 Antigravity 并发调用配对 ----

test("Antigravity Trace：普通步骤 id 不遮蔽 tool_call_id；只有 B 返回时 A 仍在运行、没有虚假的思考段；未知 id 不拿走别的调用", () => {
  const steps = [
    { type: "USER_INPUT", created_at: iso(-60_000), content: "开始" },
    { type: "PLANNER_RESPONSE", created_at: iso(-50_000), tool_calls: [{ name: "run_command", id: "call-a", args: {} }, { name: "run_command", id: "call-b", args: {} }] },
    { type: "GENERIC", id: "step-9", created_at: iso(-40_000), tool_call_id: "call-b", content: "Created At: x\n" },
    { type: "GENERIC", id: "step-10", created_at: iso(-35_000), tool_call_id: "call-zzz", content: "orphan" }
  ];
  const trace = parseAntigravityTrace(steps, { live: { running: true, waiting: false, status: "running", updatedAt: NOW } });
  const [turn] = trace.turns;
  const a = turn.segments.find((segment) => segment.invocationId === "call-a");
  const b = turn.segments.find((segment) => segment.invocationId === "call-b");
  assert.equal(a.end, null, "A 还没返回，仍在运行");
  assert.ok(Number.isFinite(b.end), "B 按 tool_call_id 配对结束");
  assert.equal(b.estimated, undefined);
  assert.ok(!turn.segments.some((segment) => segment.kind === "think" && segment.end === null), "有工具在运行时不补「思考中」段");
});

test("Antigravity Trace：子会话关联有时间上界，晚得多的子会话不会挂到更早已结束的子 Agent 调用上", () => {
  const steps = [
    { type: "USER_INPUT", created_at: iso(-600_000), content: "开始" },
    { type: "PLANNER_RESPONSE", created_at: iso(-590_000), tool_calls: [{ name: "invoke_subagent", id: "s1", args: {} }] },
    { type: "GENERIC", created_at: iso(-580_000), tool_call_id: "s1", content: "Created At: x\nCompleted At: y" },
    { type: "PLANNER_RESPONSE", created_at: iso(-570_000), content: "结束" }
  ];
  const trace = parseAntigravityTrace(steps, { children: [{ id: "late-child", createdAt: NOW - 1000 }], live: { running: false, status: "idle", updatedAt: NOW } });
  const agent = trace.turns[0].segments.find((segment) => segment.lane === "agent");
  assert.equal(agent.childThreadId, undefined);
  const matched = parseAntigravityTrace(steps, { children: [{ id: "child", createdAt: NOW - 585_000 }], live: { running: false, status: "idle", updatedAt: NOW } });
  assert.equal(matched.turns[0].segments.find((segment) => segment.lane === "agent").childThreadId, "child");
});

// ---- P1-07 Antigravity 自动发现排除归档 ----

test("Antigravity 自动发现：Hub 已归档的会话不会被加入看板（与 list() 同一资格）", async (t) => {
  const dataDir = await tempDir(t, "s2-agy-archived-");
  const store = createAntigravityDb(dataDir);
  t.after(() => store.close());
  const live = "aaaaaaaa-1111-4111-8111-111111111111";
  const archived = "aaaaaaaa-2222-4222-8222-222222222222";
  store.put({ id: live, title: "live", modifiedAt: NOW - 1000, createdAt: NOW - 2000 });
  store.put({ id: archived, title: "archived", modifiedAt: NOW - 1000, createdAt: NOW - 2000, archived: true });
  const source = new AntigravitySessions({ dataDir, now: () => NOW });
  assert.deepEqual((await source.listRecentUserSessions()).map((entry) => entry.id), [live]);
  assert.deepEqual((await source.list()).sessions.map((entry) => entry.threadId), [live]);
});
