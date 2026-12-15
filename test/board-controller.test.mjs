import assert from "node:assert/strict";
import test from "node:test";
import { chmod, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MAX_TRACE_BYTES, normalizeActivity, normalizeSessionTrace, normalizeTaskPlan, normalizeTurnStatus, traceSignature } from "../src/core/board/contracts.mjs";
import { BOARD_FILE_LIMIT, BoardStore, MAX_ACTIVE_TASKS, MAX_ARCHIVED_TASKS, TRASH_TTL_MS } from "../src/core/board/store.mjs";
import { assertMode } from "./helpers/permissions.mjs";
import { createTestBoard, tempDir } from "./helpers/board.mjs";

const A = "01a18216-3b02-7db0-b394-9543cce4d535";
const B = "01a16ee9-4db8-79e2-87a3-af994b758350";
const C = "01a10000-0000-7000-8000-00000000000c";

/** 可控的内存会话数据源：状态、计划、标题与指纹都由测试直接改。 */
function fakeSource() {
  const sessions = new Map();
  const source = {
    sessions,
    set(id, value) { sessions.set(id, { status: "idle", updatedAt: 1000, turnAt: 1000, activity: null, summary: null, plan: null, title: null, ...sessions.get(id), ...value }); },
    async canonicalId(id) { return id; },
    async aliases() { return []; },
    async projectOf(id) { return sessions.get(id)?.projectId ?? null; },
    async titles() { return new Map([...sessions].filter(([, value]) => value.title).map(([id, value]) => [id, value.title])); },
    async status(id) {
      const value = sessions.get(id);
      if (value?.fail) throw Object.assign(new Error("disk busy"), { code: "EBUSY" });
      return value ? { status: value.status, updatedAt: value.updatedAt, turnAt: value.turnAt, activity: value.activity, summary: value.summary } : { status: "missing" };
    },
    async plan(id) { return sessions.get(id)?.plan ?? null; },
    async trace() { return { model: "m", contextWindow: 1000, turns: [{ start: 1000, end: 2000, status: "completed", segments: [{ kind: "tool", lane: "shell", start: 1000, end: 1500, label: "npm test" }] }] }; },
    async stamp(id) { return JSON.stringify(sessions.get(id) ?? null); },
    async fingerprint(ids) { return JSON.stringify(ids.map((id) => sessions.get(id) ?? null)); },
    async listRecentUserSessions() { return []; }
  };
  return source;
}

async function fixture(t, options = {}) {
  const dataDir = await tempDir(t);
  const source = fakeSource();
  for (const id of [A, B, C]) source.set(id, {});
  const board = createTestBoard(t, { dataDir, source, ...options });
  return { dataDir, source, ...board };
}

async function filesIn(dir) {
  return (await readdir(dir)).sort();
}

test("v1 看板：读取只在内存迁移、零写盘；首次有效写入在锁内迁移到 v2 并冻结一份 v1 备份，v1 原文件不动", async (t) => {
  const { dataDir, controller, paths } = await fixture(t);
  const v1 = { version: 1, revision: 7, tasks: [
    { threadId: A, suggestedName: "旧任务", customName: "改过名", color: 3, projectId: "/repo", addedAt: 10, seenAt: 20, keepArchived: true },
    { threadId: "bad id", color: 1 },
    { threadId: B, color: 9, addedAt: 30 }
  ] };
  const v1Text = JSON.stringify(v1);
  await writeFile(paths.legacy, v1Text);
  const before = await filesIn(dataDir);
  const listed = await controller.list();
  assert.equal(listed.revision, 7, "沿用 v1 的 revision");
  assert.deepEqual(listed.tasks.map((task) => [task.threadId, task.name, task.color, task.keepArchived === true]), [[A, "改过名", 3, true], [B, "未命名会话", 0, false]]);
  await controller.get(A);
  await controller.sessions();
  assert.deepEqual(await filesIn(dataDir), before, "list / get / sessions 不写任何文件");

  const result = await controller.mutate({ type: "pin", threadId: A });
  assert.equal(result.revision, 8);
  const saved = JSON.parse(await readFile(paths.board, "utf8"));
  assert.equal(saved.version, 2);
  assert.equal(saved.tasks.find((task) => task.threadId === A).pinned, true);
  assert.equal(await readFile(paths.backup, "utf8"), v1Text, "冻结备份是迁移前的原文");
  assert.equal(await readFile(paths.legacy, "utf8"), v1Text, "旧版本写入器只会碰 v1 文件，v2 数据不受影响");
  assertMode(await stat(paths.board), 0o600);
  assertMode(await stat(paths.backup), 0o600);
  // 之后 v1 文件再被旧版本改写也不影响 v2。
  await writeFile(paths.legacy, JSON.stringify({ version: 1, revision: 99, tasks: [] }));
  assert.equal((await controller.list()).revision, 8);
  await controller.mutate({ type: "pin", threadId: A, pinned: false });
  assert.equal(await readFile(paths.backup, "utf8"), v1Text, "备份只在第一次迁移时写");
});

test("v1 迁移严格：缺少 tasks / 结构非法报 BOARD_CORRUPT，不当成空看板；损坏时零写盘", async (t) => {
  const { dataDir, controller, paths } = await fixture(t);
  for (const [text, reason] of [
    [JSON.stringify({ version: 1, revision: 3 }), "缺少 tasks"],
    [JSON.stringify({ version: 1, tasks: {} }), "tasks 不是数组"],
    [JSON.stringify({ version: 1, revision: -2, tasks: [] }), "revision"],
    [JSON.stringify([]), "顶层不是对象"]
  ]) {
    await writeFile(paths.legacy, text);
    const before = await filesIn(dataDir);
    await assert.rejects(controller.list(), (error) => error.code === "BOARD_CORRUPT" && error.message.includes(reason), reason);
    await assert.rejects(controller.mutate({ type: "add", threadId: A }), { code: "BOARD_CORRUPT" });
    assert.deepEqual(await filesIn(dataDir), before, `${reason}：不迁移、不备份`);
  }
});

test("v1 迁移不截断：101 个任务全部可读；会让活跃任务超过 100 的写入拒绝迁移（零写盘），归档一个后完整迁移", async (t) => {
  const { dataDir, controller, paths } = await fixture(t);
  const id = (index) => `01a10000-0000-7000-8000-${String(index).padStart(12, "0")}`;
  const v1Text = JSON.stringify({ version: 1, revision: 4, tasks: Array.from({ length: MAX_ACTIVE_TASKS + 1 }, (_, index) => ({ threadId: id(index), color: index % 8, addedAt: 100 + index })) });
  await writeFile(paths.legacy, v1Text);
  const listed = await controller.list();
  assert.equal(listed.tasks.length, MAX_ACTIVE_TASKS + 1, "读取不截断");
  const before = await filesIn(dataDir);
  await assert.rejects(controller.mutate({ type: "pin", threadId: id(0) }), (error) => error.code === "TASK_BOARD_FULL" && /拒绝迁移/.test(error.message));
  assert.deepEqual(await filesIn(dataDir), before, "拒绝迁移时既不写 v2 也不写备份");
  await controller.mutate({ type: "archive", threadId: id(MAX_ACTIVE_TASKS) });
  const saved = JSON.parse(await readFile(paths.board, "utf8"));
  assert.equal(saved.tasks.length, MAX_ACTIVE_TASKS + 1, "迁移后一个任务也没丢");
  assert.equal(saved.tasks.filter((task) => task.archivedAt === null).length, MAX_ACTIVE_TASKS);
  assert.equal(await readFile(paths.backup, "utf8"), v1Text, "备份与读取的原文逐字节一致");
});

test("v1 迁移期间旧写入器改了 v1 文件：复核文件身份后按新内容重新迁移，备份是实际迁移的那份原文；持续变化时放弃", async (t) => {
  const dataDir = await tempDir(t);
  const source = fakeSource();
  for (const id of [A, B]) source.set(id, {});
  const original = JSON.stringify({ version: 1, revision: 2, tasks: [{ threadId: A, customName: "旧名字", color: 1, addedAt: 10 }] });
  const rewritten = JSON.stringify({ version: 1, revision: 5, tasks: [{ threadId: A, customName: "旧版本刚改的名字", color: 1, addedAt: 10 }, { threadId: B, color: 2, addedAt: 20 }] });
  let writes = 0;
  const hooks = { async beforeMigrate({ attempt }) { if (attempt === 1) { writes += 1; await writeFile(store.paths.legacy, rewritten); } } };
  const { controller, paths, store: base } = createTestBoard(t, { dataDir, source });
  const store = new BoardStore({ paths, isValidId: base.isValidId, testHooks: hooks });
  await writeFile(paths.legacy, original);
  await store.transact((draft) => { draft.tasks[0].pinned = true; return { changed: true }; });
  assert.equal(writes, 1);
  assert.equal(await readFile(paths.backup, "utf8"), rewritten, "备份是复核后真正迁移的那份内容，而不是旧快照或之后的文件");
  const saved = JSON.parse(await readFile(paths.board, "utf8"));
  assert.deepEqual([saved.revision, saved.tasks.map((task) => [task.threadId, task.customName, task.pinned])], [6, [[A, "旧版本刚改的名字", true], [B, null, false]]]);
  assert.equal((await controller.list()).revision, 6);

  // 每次复核都发现变化：有限次重试后报 REVISION_CONFLICT，零写盘。
  const other = await tempDir(t);
  const { paths: otherPaths } = createTestBoard(t, { dataDir: other, source });
  let flips = 0;
  const unstable = new BoardStore({ paths: otherPaths, isValidId: base.isValidId, testHooks: { async beforeMigrate() { flips += 1; await writeFile(otherPaths.legacy, JSON.stringify({ version: 1, revision: flips, tasks: [] })); } } });
  await writeFile(otherPaths.legacy, original);
  await assert.rejects(unstable.transact((draft) => { draft.suppressed.push({ threadId: A, at: 1 }); return { changed: true }; }), { code: "REVISION_CONFLICT" });
  assert.equal(flips, 3);
  assert.deepEqual((await filesIn(other)).filter((name) => !name.endsWith(".lock")), ["task-board.json"]);
});

// Stage 2 CR P2-4：发布备份（异步 hard-link）之后、发布 v2 之前再复核一次 v1 身份。
test("v1 迁移：备份发布之后、v2 发布之前旧写入器改了 v1：撤回本次备份并按新内容重迁，备份仍是真正迁移的那份原文", async (t) => {
  const dataDir = await tempDir(t);
  const source = fakeSource();
  for (const id of [A, B]) source.set(id, {});
  const original = JSON.stringify({ version: 1, revision: 2, tasks: [{ threadId: A, customName: "旧名字", color: 1, addedAt: 10 }] });
  const rewritten = JSON.stringify({ version: 1, revision: 7, tasks: [{ threadId: A, customName: "发布前一刻改的名字", color: 1, addedAt: 10 }, { threadId: B, color: 2, addedAt: 20 }] });
  const { paths, store: base } = createTestBoard(t, { dataDir, source });
  let publishes = 0;
  const store = new BoardStore({ paths, isValidId: base.isValidId, testHooks: { async beforePublish({ attempt }) {
    publishes += 1;
    if (attempt === 1) await writeFile(paths.legacy, rewritten);
  } } });
  await writeFile(paths.legacy, original);
  await store.transact((draft) => { draft.tasks[0].pinned = true; return { changed: true }; });
  assert.equal(publishes, 2, "第一次在最终复核时放弃，第二次按新内容发布");
  assert.equal(await readFile(paths.backup, "utf8"), rewritten, "第一次刚发布的备份已撤回，备份是真正迁移的那份原文");
  const saved = JSON.parse(await readFile(paths.board, "utf8"));
  assert.deepEqual(saved.tasks.map((task) => [task.threadId, task.customName]), [[A, "发布前一刻改的名字"], [B, null]]);
  assert.equal(await readFile(paths.legacy, "utf8"), rewritten, "v1 原文件原样保留");
});

test("损坏、未知新版本、超过 1 MiB 与权限异常一律 BOARD_CORRUPT 拒写，文件保持原样", async (t) => {
  const { controller, paths } = await fixture(t);
  const cases = [
    ["{broken", "不是有效 JSON"],
    [JSON.stringify({ version: 3, revision: 1, tasks: [] }), "更新版本"],
    [JSON.stringify({ version: 2, revision: 1, tasks: [{ threadId: A }] }), "无效条目"],
    [JSON.stringify({ version: 2, revision: -1, tasks: [] }), "revision"],
    [`${" ".repeat(BOARD_FILE_LIMIT)}{}`, "1 MiB"]
  ];
  for (const [text, reason] of cases) {
    await writeFile(paths.board, text);
    await assert.rejects(controller.list(), (error) => error.code === "BOARD_CORRUPT" && error.message.includes(reason), reason);
    await assert.rejects(controller.mutate({ type: "add", threadId: A }), { code: "BOARD_CORRUPT" });
    assert.equal(await readFile(paths.board, "utf8"), text, `${reason}：拒写`);
  }
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    await writeFile(paths.board, JSON.stringify({ version: 2, revision: 1, tasks: [] }));
    await chmod(paths.board, 0o000);
    t.after(() => chmod(paths.board, 0o600).catch(() => {}));
    await assert.rejects(controller.mutate({ type: "add", threadId: A }), (error) => error.code === "BOARD_CORRUPT" && /权限/.test(error.message));
  }
});

test("容量上限：活跃 100、归档 500，超限明确报错、零写入（不静默截断）", async (t) => {
  const { controller, store } = await fixture(t);
  const record = (index, archivedAt = null) => ({ threadId: `01a10000-0000-7000-8000-${String(index).padStart(12, "0")}`, customName: null, suggestedName: null,
    projectId: null, group: null, color: 0, pinned: false, addedAt: 1, seenAt: 1, archivedAt });
  await store.transact((draft) => { draft.tasks = Array.from({ length: MAX_ACTIVE_TASKS }, (_, index) => record(index)); return { changed: true }; });
  await assert.rejects(controller.mutate({ type: "add", threadId: A }), { code: "TASK_BOARD_FULL" });
  assert.equal((await store.read()).revision, 1);
  await store.transact((draft) => {
    draft.tasks = Array.from({ length: MAX_ARCHIVED_TASKS }, (_, index) => record(1000 + index, 5));
    draft.tasks.push(record(5000));
    return { changed: true };
  });
  await assert.rejects(controller.mutate({ type: "archive", threadId: record(5000).threadId }), { code: "ARCHIVE_FULL" });
  assert.equal((await store.read()).tasks.at(-1).archivedAt, null);
});

test("全部写操作语义：add / rename(--reset) / group / color / pin / read / archive / unarchive / close / remove / restore", async (t) => {
  let clock = 10_000;
  const { controller, source, store } = await fixture(t, { now: () => clock });
  source.set(A, { title: "宿主标题", turnAt: 9_000 });
  let result = await controller.mutate({ type: "add", threadId: A, title: "加入时的标题" });
  assert.deepEqual([result.added, result.revision], [true, 1]);
  assert.equal((await controller.mutate({ type: "add", threadId: A })).changed, false, "重复加入不改动");
  assert.equal((await controller.get(A)).task.name, "宿主标题");

  await controller.mutate({ type: "rename", threadId: A, name: "  我的  任务 " });
  assert.equal((await controller.get(A)).task.name, "我的 任务");
  await controller.mutate({ type: "rename", threadId: A, name: null });
  assert.equal((await controller.get(A)).task.name, "宿主标题", "reset 恢复宿主标题");

  await controller.mutate({ type: "group", threadId: A, group: "本周交付" });
  await controller.mutate({ type: "color", threadId: A, color: 6 });
  await controller.mutate({ type: "pin", threadId: A });
  await controller.mutate({ type: "add", threadId: B });
  let view = await controller.list();
  assert.deepEqual(view.tasks.map((task) => [task.threadId, task.pinned]), [[A, true], [B, false]], "置顶的任务排最前，与加入顺序无关");
  assert.deepEqual([view.tasks[0].group, view.tasks[0].color], ["本周交付", 6]);
  await assert.rejects(controller.mutate({ type: "color", threadId: A, color: 8 }), { code: "INVALID_ARGUMENT" });

  // 已读水位：只往后推到最近已观察的回合。
  source.set(A, { turnAt: 20_000 });
  assert.equal((await controller.get(A)).task.unread, true);
  await controller.mutate({ type: "read", threadId: A });
  assert.equal((await controller.get(A)).task.unread, false);
  assert.equal((await controller.mutate({ type: "read", threadId: A, at: 15_000 })).changed, false, "更早的已读时间不覆盖");

  // 归档保留标题、分组、颜色与位置；unarchive 放回原处。
  clock = 30_000;
  await controller.mutate({ type: "archive", threadId: A });
  view = await controller.list();
  assert.deepEqual(view.tasks.map((task) => task.threadId), [B]);
  assert.equal(view.archivedCount, 1);
  const archived = (await controller.list({ archived: true })).tasks[0];
  assert.deepEqual([archived.threadId, archived.archivedAt, archived.group, archived.color, archived.name], [A, 30_000, "本周交付", 6, "宿主标题"]);
  await controller.mutate({ type: "unarchive", threadId: A });
  assert.deepEqual((await controller.list()).tasks.map((task) => task.threadId), [A, B]);

  // close = 已读 + 归档，原子完成（只增加一次 revision）。
  source.set(B, { turnAt: 40_000 });
  const revision = (await store.read()).revision;
  result = await controller.mutate({ type: "close", threadId: B });
  assert.equal(result.revision, revision + 1);
  const closed = (await store.read()).tasks.find((task) => task.threadId === B);
  assert.deepEqual([closed.seenAt, closed.archivedAt !== null], [40_000, true]);

  // remove 留下撤销记录与 suppression；restore 按令牌放回原位置。
  const removed = await controller.mutate({ type: "remove", threadId: A });
  assert.equal(removed.removed.index, 1, "看板存储顺序（新加入在前），与置顶后的显示顺序无关");
  assert.equal((await store.read()).suppressed.some((entry) => entry.threadId === A), true, "自动发现不再加回");
  assert.equal((await controller.mutate({ type: "add", threadId: A, auto: true })).skipped, "suppressed");
  await controller.mutate({ type: "restore", token: removed.removed.token });
  const restored = await controller.get(A);
  assert.deepEqual([restored.task.group, restored.task.color, restored.task.pinned], ["本周交付", 6, true]);
  assert.equal((await store.read()).suppressed.some((entry) => entry.threadId === A), false);
  await assert.rejects(controller.mutate({ type: "restore", token: removed.removed.token }), { code: "NOT_FOUND" });
  await assert.rejects(controller.mutate({ type: "teleport" }), { code: "UNSUPPORTED" });
});

test("引用解析：完整 id、唯一前缀、--query；多候选报 AMBIGUOUS_TASK 并给出候选、零写入；--if-revision 冲突零写入", async (t) => {
  const { controller, source, store } = await fixture(t);
  source.set(A, { title: "重构播放器" });
  source.set(B, { title: "重构看板" });
  await controller.mutate({ type: "add", threadId: A });
  await controller.mutate({ type: "add", threadId: B });
  assert.equal((await controller.get("01a18216")).task.threadId, A, "唯一前缀");
  await assert.rejects(controller.get("01a1"), (error) => error.code === "AMBIGUOUS_TASK" && error.candidates.length === 2);
  await assert.rejects(controller.get(null, { query: "重构" }), { code: "AMBIGUOUS_TASK" });
  assert.equal((await controller.get(null, { query: "看板" })).task.threadId, B);
  await assert.rejects(controller.get("zzzzzzzz"), { code: "NOT_FOUND" });
  await assert.rejects(controller.get("a/../b"), { code: "INVALID_ID" });
  const revision = (await store.read()).revision;
  await assert.rejects(controller.mutate({ type: "archive", query: "重构" }), { code: "AMBIGUOUS_TASK" });
  await assert.rejects(controller.mutate({ type: "archive", threadId: A }, { ifRevision: revision - 1 }), { code: "REVISION_CONFLICT", revision });
  assert.equal((await store.read()).revision, revision, "冲突与歧义都不写盘");
  assert.equal((await controller.mutate({ type: "archive", threadId: A }, { ifRevision: revision })).revision, revision + 1);
});

test("等长计划内容修改：视图签名与 Trace 签名都变化；活动与计划同时给出、互不遮挡", async (t) => {
  const { controller, source } = await fixture(t);
  const plan = (text) => ({ steps: [{ text: "实现 descriptor", status: "completed" }, { text, status: "in_progress" }] });
  source.set(A, { status: "running", activity: "运行 npm test", plan: plan("实现 sessions") });
  await controller.mutate({ type: "add", threadId: A });
  const before = await controller.list();
  const traceBefore = await controller.trace(A);
  assert.deepEqual(before.tasks[0].activity, { kind: "tool", label: "运行 npm test" });
  assert.deepEqual([before.tasks[0].plan.active, before.tasks[0].plan.steps[1].text], [1, "实现 sessions"]);
  source.set(A, { plan: plan("实现 SESSIONS") });
  const after = await controller.list();
  const traceAfter = await controller.trace(A);
  assert.notEqual(after.sig, before.sig);
  assert.notEqual(traceAfter.sig, traceBefore.sig);
  assert.equal(after.revision, before.revision, "计划变化不是看板写入");
  // Trace 签名排除动态 now，同内容两次读取签名一致。
  assert.equal((await controller.trace(A)).sig, traceAfter.sig);
});

test("契约归一：计划上限与单个进行中、审批 / 输入等待优先、Trace 段数上限与截断标记", () => {
  const many = normalizeTaskPlan({ steps: Array.from({ length: 80 }, (_, index) => ({ text: `${"步".repeat(300)}${index}`, status: "in_progress" })) });
  assert.equal(many.total, 50);
  assert.equal(many.steps[0].text.length, 200);
  assert.equal(many.steps.filter((step) => step.status === "in_progress").length, 1);
  assert.equal(normalizeTaskPlan({ steps: [] }), null);
  assert.deepEqual(normalizeActivity("运行 npm test", "asking"), { kind: "waitingInput", label: "运行 npm test" });
  assert.deepEqual(normalizeActivity("等待审批：git push", "asking").kind, "waitingApproval");
  assert.deepEqual(normalizeActivity("在等你回答", "running").kind, "waitingInput");
  assert.equal(normalizeActivity("运行 x", "missing"), null);
  const segments = Array.from({ length: 2500 }, (_, index) => ({ lane: "shell", start: 1000 + index, end: 1001 + index, label: "x" }));
  const trace = normalizeSessionTrace({ turns: [{ start: 1000, segments }] }, { threadId: A });
  assert.equal(trace.truncated, true);
  assert.equal(trace.turns[0].segments.length, 2000);
  assert.equal(trace.sig, traceSignature(trace));
  const child = normalizeSessionTrace({ turns: [{ start: 1, segments: [{ lane: "agent", start: 1, end: 2, label: "子代理", childThreadId: "c1" }] }] }, { threadId: A });
  const otherChild = normalizeSessionTrace({ turns: [{ start: 1, segments: [{ lane: "agent", start: 1, end: 2, label: "子代理", childThreadId: "c2" }] }] }, { threadId: A });
  assert.notEqual(child.sig, otherChild.sig, "子 Agent 关联变化改变签名");
});

test("暂时读不到会话：沿用最后一次可信快照并标记 degraded；宿主归档只标记待归档，归并在独立事务里", async (t) => {
  const { controller, source, store } = await fixture(t);
  source.set(A, { status: "running", activity: "思考中", title: "任务 A" });
  await controller.mutate({ type: "add", threadId: A });
  await controller.list();
  source.set(A, { fail: true });
  const degraded = (await controller.list()).tasks[0];
  assert.deepEqual([degraded.status, degraded.name, degraded.degraded?.code], ["running", "任务 A", "EBUSY"]);
  source.set(A, { fail: false, status: "archived" });
  const pending = (await controller.list()).tasks[0];
  assert.deepEqual([pending.hostStatus, pending.archivePending, pending.archived], ["archived", true, false]);
  const revision = (await store.read()).revision;
  assert.equal((await store.read()).revision, revision, "list 不写盘");
  const result = await controller.mutate({ type: "reconcile" });
  assert.deepEqual(result.archived, [A]);
  assert.equal((await controller.list()).archivedCount, 1);
});

test("回合状态显式映射：成功（completed / done）、失败（failed）、中断（interrupted）、停止（stopped）各自独立，不把成功显示成中断", () => {
  const cases = [
    ["done", 2, "completed"], ["completed", 2, "completed"], ["success", 2, "completed"],
    ["failed", 2, "failed"], ["error", 2, "failed"],
    ["interrupted", 2, "interrupted"], ["aborted", 2, "interrupted"],
    ["stopped", 2, "stopped"], ["cancelled", 2, "stopped"], ["canceled", 2, "stopped"],
    ["stalled", 2, "stalled"], ["running", null, "running"],
    ["weird", 2, "completed"], [undefined, null, "running"]
  ];
  for (const [raw, end, expected] of cases) assert.equal(normalizeTurnStatus(raw, end), expected, String(raw));
  const trace = normalizeSessionTrace({ turns: cases.map(([status, end], index) => ({ start: 1000 + index, end: end ? 2000 + index : null, status, segments: [] })) }, { threadId: A, maxTurns: 50 });
  assert.deepEqual(trace.turns.map((turn) => turn.status), cases.map(([, , expected]) => expected));
});

test("Trace 字节预算：单个超大回合也按整份响应 512 KiB 裁剪最早的段落与进度说明，并标记 truncated", () => {
  const label = "很长的说明".repeat(60);
  const segments = Array.from({ length: 1900 }, (_, index) => ({ lane: "shell", kind: "tool", start: 1000 + index, end: 1001 + index, label: `${label}${index}` }));
  const notes = Array.from({ length: 30 }, (_, index) => ({ at: 1000 + index, text: "进度".repeat(400) }));
  const trace = normalizeSessionTrace({ turns: [{ start: 1000, end: 5000, status: "done", segments, notes }] }, { threadId: A });
  assert.equal(trace.truncated, true);
  assert.equal(trace.turns.length, 1);
  const bytes = Buffer.byteLength(JSON.stringify({ ...trace, now: Date.now() }));
  assert.ok(bytes <= MAX_TRACE_BYTES, `${bytes} > ${MAX_TRACE_BYTES}`);
  const kept = trace.turns[0].segments;
  assert.ok(kept.length > 0 && kept.length < 1900);
  assert.equal(kept.at(-1).start, 1000 + 1899, "保留最新的段落，裁掉最早的");
  assert.equal(kept[0].start, 1000 + 1900 - kept.length);
  assert.equal(trace.sig, traceSignature(trace));
  const small = normalizeSessionTrace({ turns: [{ start: 1000, end: 2000, status: "done", segments: segments.slice(0, 3) }] }, { threadId: A });
  assert.equal(small.truncated, false, "没超预算时不标记截断");
});

test("撤销令牌查找时直接校验有效期：过期的移除记录即使还没被后续写入清扫，也不能再放回", async (t) => {
  let clock = 10_000_000;
  const { controller, store } = await fixture(t, { now: () => clock });
  await controller.mutate({ type: "add", threadId: A });
  await controller.mutate({ type: "add", threadId: B });
  const { removed } = await controller.mutate({ type: "remove", threadId: A });
  clock += TRASH_TTL_MS + 1;
  assert.equal((await store.read()).trash.length, 1, "过期记录还在文件里（没有写入触发清扫）");
  await assert.rejects(controller.mutate({ type: "restore", token: removed.token }), { code: "NOT_FOUND" });
  assert.equal((await controller.list()).tasks.some((task) => task.threadId === A), false);
  // 有效期内照常放回。
  const fresh = (await controller.mutate({ type: "remove", threadId: B })).removed;
  clock += TRASH_TTL_MS - 1;
  assert.equal((await controller.mutate({ type: "restore", token: fresh.token })).restored, true);
});

const TEMP = "client-new-thread-0001";
const REAL = "01a18216-3b02-7db0-b394-0000000000ab";

/** 临时 id 与真实 id 指向同一个会话的数据源。 */
function aliasingSource() {
  const source = fakeSource();
  source.set(TEMP, { title: "同一个会话" });
  source.set(REAL, { title: "同一个会话" });
  source.canonicalId = async (id) => (id === TEMP ? REAL : id);
  source.aliases = async (id) => (id === REAL || id === TEMP ? [TEMP] : []);
  return source;
}

async function duplicatedBoard(t, source) {
  const dataDir = await tempDir(t);
  const board = createTestBoard(t, { dataDir, source });
  // 先用临时 id 手动加入，绑定出现后又按真实 id 加了一次（绕过 add 的别名合并，模拟旧版本留下的重复）。
  await board.store.transact((draft) => {
    draft.tasks.push(
      { threadId: TEMP, customName: "先加入的", suggestedName: null, projectId: null, group: null, color: 1, pinned: false, addedAt: 100, seenAt: 100, archivedAt: null },
      { threadId: REAL, customName: null, suggestedName: null, projectId: null, group: null, color: 2, pinned: false, addedAt: 200, seenAt: 200, archivedAt: null }
    );
    return { changed: true };
  });
  return board;
}

test("重复条目：视图给出 reconcilePending；--query / 前缀 / 别名解析按规范 id 去重，不报 AMBIGUOUS_TASK；reconcile 只留先加入的那条", async (t) => {
  const source = aliasingSource();
  const { controller } = await duplicatedBoard(t, source);
  const view = await controller.list();
  assert.equal(view.reconcilePending, true, "只有重复条目、没有宿主归档时也要触发归并");
  assert.deepEqual(view.tasks.map((task) => task.threadId), [TEMP]);
  assert.equal((await controller.get(null, { query: "同一个" })).task.threadId, TEMP, "query 命中同一会话的两条时按去重规则取先加入的");
  assert.equal((await controller.get("client-new")).task.threadId, TEMP, "前缀同样去重");
  assert.equal((await controller.get(REAL)).task.threadId, REAL, "完整 id 精确命中");
  const renamed = await controller.mutate({ type: "rename", query: "同一个", name: "改名" });
  assert.equal(renamed.threadId, TEMP, "写入同样遵守去重规则");
  const result = await controller.mutate({ type: "reconcile" });
  assert.deepEqual(result.removed, [REAL]);
  const after = await controller.list();
  assert.deepEqual([after.reconcilePending, after.tasks.map((task) => task.name)], [false, ["改名"]]);
});

test("reconcile 按准备阶段的 revision 提交：期间看板被改（保留的那条被移走），重新计算后不误删剩下的条目", async (t) => {
  const source = aliasingSource();
  const { controller, store } = await duplicatedBoard(t, source);
  const original = source.status.bind(source);
  let raced = false;
  source.status = async (id) => {
    // reconcile 准备阶段读会话状态时，另一个进程移走了「先加入的」那条。
    if (!raced) { raced = true; await store.transact((draft) => { draft.tasks = draft.tasks.filter((task) => task.threadId !== TEMP); return { changed: true }; }); }
    return original(id);
  };
  const result = await controller.mutate({ type: "reconcile" });
  assert.equal(raced, true);
  assert.deepEqual(result.removed, [], "重新计算后已经没有重复，不删任何条目");
  assert.deepEqual((await controller.list()).tasks.map((task) => task.threadId), [REAL], "会话仍在看板上");
  // 调用方自己给了 ifRevision 时冲突照常报出（零写入）。
  const revision = (await store.read()).revision;
  await assert.rejects(controller.mutate({ type: "reconcile" }, { ifRevision: revision - 1 }), { code: "REVISION_CONFLICT" });
});

// ---- Stage 1 CR 第 2 轮回归 ----

test("reconcile 显式 ifRevision 与准备阶段 revision 不一致：直接 REVISION_CONFLICT，绝不按旧快照在新 revision 上提交", async (t) => {
  const source = aliasingSource();
  const { controller, store } = await duplicatedBoard(t, source);
  const prepared = (await store.read()).revision;
  const original = source.status.bind(source);
  let raced = false;
  source.status = async (id) => {
    // 准备阶段另一个进程移走了「先加入的」那条，看板前进到 prepared + 1。
    if (!raced) { raced = true; await store.transact((draft) => { draft.tasks = draft.tasks.filter((task) => task.threadId !== TEMP); return { changed: true }; }); }
    return original(id);
  };
  // 调用方给的 ifRevision 恰好等于并发写入后的新 revision：旧实现按 r 的快照准备、按 r+1 提交，会把剩下的唯一条目当重复删掉。
  await assert.rejects(controller.mutate({ type: "reconcile" }, { ifRevision: prepared + 1 }), (error) => {
    assert.equal(error.code, "REVISION_CONFLICT");
    assert.equal(error.revision, prepared);
    return true;
  });
  assert.equal(raced, false, "revision 不一致时连准备阶段都不进入");
  source.status = original;
  await store.transact((draft) => { draft.tasks = draft.tasks.filter((task) => task.threadId !== TEMP); return { changed: true }; });
  const result = await controller.mutate({ type: "reconcile" }, { ifRevision: prepared + 1 });
  assert.deepEqual(result.removed, [], "准备与提交绑定同一 revision：没有重复就不删");
  assert.deepEqual((await controller.list()).tasks.map((task) => task.threadId), [REAL]);
  await assert.rejects(controller.mutate({ type: "reconcile" }, { ifRevision: -1 }), { code: "INVALID_ARGUMENT" });
});

test("v1 迁移先准备好备份与 v2 临时文件，再在最终发布前复核 v1 身份：准备期间被改就丢弃临时文件按新内容重来", async (t) => {
  const dataDir = await tempDir(t);
  const source = fakeSource();
  for (const id of [A, B]) source.set(id, {});
  const original = JSON.stringify({ version: 1, revision: 2, tasks: [{ threadId: A, customName: "旧名字", color: 1, addedAt: 10 }] });
  const rewritten = JSON.stringify({ version: 1, revision: 7, tasks: [{ threadId: A, customName: "准备期间改的名字", color: 1, addedAt: 10 }] });
  const { paths, store: base } = createTestBoard(t, { dataDir, source });
  const seen = [];
  const store = new BoardStore({ paths, isValidId: base.isValidId, testHooks: { async beforeMigrate({ attempt, staged }) {
    // 复核时两份临时文件都已写好并落盘：发布前只剩身份复核与原子发布。
    seen.push([attempt, staged.length, (await Promise.all(staged.map((path) => stat(path)))).every((info) => info.isFile())]);
    if (attempt === 1) await writeFile(paths.legacy, rewritten);
  } } });
  await writeFile(paths.legacy, original);
  await store.transact((draft) => { draft.tasks[0].pinned = true; return { changed: true }; });
  assert.deepEqual(seen, [[1, 2, true], [2, 2, true]]);
  assert.equal(await readFile(paths.backup, "utf8"), rewritten);
  const saved = JSON.parse(await readFile(paths.board, "utf8"));
  assert.deepEqual([saved.revision, saved.tasks.map((task) => [task.customName, task.pinned])], [8, [["准备期间改的名字", true]]]);
  assert.deepEqual((await filesIn(dataDir)).filter((name) => name.endsWith(".tmp")), [], "被丢弃的那轮临时文件全部清理");
});
