import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CodexSessions, threadCreatedAt } from "../src/adapters/codex/sessions.mjs";
import { companionDataDir } from "../src/platform/paths.mjs";
import { createTestBoard, createTestTasksService, tempDir } from "./helpers/board.mjs";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const A = "01a18216-3b02-7db0-b394-9543cce4d535";
const A2 = "01a18216-3b02-7db0-b394-000000000001";
const B = "01a16ee9-4db8-79e2-87a3-af994b758350";
const MISSING = "01a10000-0000-7000-8000-00000000dead";

async function writeRollout(codexHome, id, title) {
  const created = new Date(threadCreatedAt(id));
  const pad = (value) => String(value).padStart(2, "0");
  const directory = join(codexHome, "sessions", String(created.getFullYear()), pad(created.getMonth() + 1), pad(created.getDate()));
  await mkdir(directory, { recursive: true });
  const event = (timestamp, type) => JSON.stringify({ timestamp, type: "event_msg", payload: { type } });
  await writeFile(join(directory, `rollout-2026-10-28T18-37-37-${id}.jsonl`), `${[event("2026-10-28T10:00:00Z", "task_started"), event("2026-10-28T10:01:00Z", "task_complete")].join("\n")}\n`);
  return { id, title };
}

async function fixture(t) {
  const home = await tempDir(t, "board-cli-");
  const codexHome = join(home, "codex");
  const sessions = await Promise.all([[A, "重构播放器"], [A2, "重构看板"], [B, "写发布说明"]].map(([id, title]) => writeRollout(codexHome, id, title)));
  await writeFile(join(codexHome, "session_index.jsonl"), `${sessions.map(({ id, title }) => JSON.stringify({ id, thread_name: title })).join("\n")}\n`);
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, XDG_CONFIG_HOME: join(home, ".config"), APPDATA: join(home, "AppData") };
  delete env.AGENT_COMPANION_BOARD_HOST;
  delete env.AGENT_COMPANION_CONFIG_PATH;
  const dataDir = companionDataDir(home, { env });
  async function cli(...args) {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], { env, timeout: 20_000 });
      return { code: 0, stdout, stderr, json: args.includes("--json") ? JSON.parse(stdout) : null };
    } catch (error) {
      return { code: error.code, stdout: error.stdout, stderr: error.stderr, json: args.includes("--json") && error.stdout ? JSON.parse(error.stdout) : null };
    }
  }
  return { home, codexHome, dataDir, env, cli };
}

async function snapshotTree(root) {
  const entries = [];
  async function walk(dir) {
    let names = [];
    try { names = await readdir(dir); } catch { return; }
    for (const name of names.sort()) {
      const path = join(dir, name);
      const info = await stat(path);
      if (info.isDirectory()) await walk(path);
      else entries.push(`${relative(root, path)}:${info.size}:${info.mtimeMs}`);
    }
  }
  await walk(root);
  return entries;
}

test("board CLI：JSON 只走 stdout、诊断走 stderr；没有明确宿主时要求 --host；读操作零写盘", { timeout: 60_000 }, async (t) => {
  const { cli, home } = await fixture(t);
  const before = await snapshotTree(home);
  const hosts = await cli("board", "hosts", "--json");
  assert.equal(hosts.code, 0);
  assert.equal(hosts.stderr, "");
  assert.deepEqual(hosts.json.hosts.map((host) => [host.id, host.board.exists]), [["codex", false], ["antigravity", false], ["t3-code", false]]);
  assert.equal(hosts.json.context, null);

  const ambiguous = await cli("board", "list", "--json");
  assert.equal(ambiguous.code, 1);
  assert.equal(ambiguous.json.error.code, "UNKNOWN_HOST");
  assert.equal(ambiguous.json.error.candidates.length, 3);
  assert.match(ambiguous.stderr, /UNKNOWN_HOST/);

  const empty = await cli("board", "list", "--host", "codex", "--json");
  assert.deepEqual([empty.code, empty.json.revision, empty.json.tasks], [0, 0, []]);
  const sessions = await cli("board", "sessions", "--host", "codex", "--query", "重构", "--json");
  assert.deepEqual(sessions.json.sessions.map((session) => session.threadId).sort(), [A, A2].sort());
  assert.equal((await cli("action", "tasks", "list", "--host", "codex", "--json")).code, 0);
  assert.deepEqual(await snapshotTree(home), before, "hosts / list / sessions / action list 不写任何文件");

  const unknown = await cli("board", "list", "--host", "vscode", "--json");
  assert.deepEqual([unknown.code, unknown.json.error.code], [1, "UNKNOWN_HOST"]);
  const bad = await cli("board", "teleport", "--host", "codex", "--json");
  assert.equal(bad.json.error.code, "UNSUPPORTED");
  const help = await cli("board", "--help");
  assert.equal(help.stdout, "");
  assert.match(help.stderr, /board <命令>/);
});

test("board CLI 全部子命令：add / rename / group / color / pin / read / archive / unarchive / close / remove / restore / get --trace", { timeout: 60_000 }, async (t) => {
  const { cli } = await fixture(t);
  const added = await cli("board", "add", A, "--host", "codex", "--json");
  assert.deepEqual([added.code, added.json.revision, added.json.task.name], [0, 1, "重构播放器"]);
  assert.equal((await cli("board", "add", MISSING, "--host", "codex", "--json")).json.error.code, "NOT_FOUND", "只能加入宿主里存在的会话");
  assert.equal((await cli("board", "add", "../etc", "--host", "codex", "--json")).json.error.code, "INVALID_ID");
  await cli("board", "add", B, "--host", "codex", "--json");

  // 只有一个宿主有看板之后可以省略 --host。
  const listed = await cli("board", "list", "--json");
  assert.deepEqual(listed.json.tasks.map((task) => task.threadId), [B, A]);

  assert.equal((await cli("board", "rename", A, "我的任务", "--json")).json.task.name, "我的任务");
  assert.equal((await cli("board", "rename", A, "--reset", "--json")).json.task.name, "重构播放器");
  assert.equal((await cli("board", "rename", A, "--json")).json.error.code, "INVALID_ARGUMENT");
  assert.equal((await cli("board", "group", A, "本周交付", "--json")).json.task.group, "本周交付");
  assert.equal((await cli("board", "color", A, "5", "--json")).json.task.color, 5);
  assert.equal((await cli("board", "color", A, "9", "--json")).json.error.code, "INVALID_ARGUMENT");
  assert.equal((await cli("board", "pin", A, "--json")).json.task.pinned, true);
  assert.deepEqual((await cli("board", "list", "--json")).json.tasks.map((task) => task.threadId), [A, B], "置顶的排最前");
  assert.equal((await cli("board", "pin", A, "--off", "--json")).json.task.pinned, false);
  assert.equal((await cli("board", "read", A, "--json")).json.task.unread, false);

  const archived = await cli("board", "archive", A, "--json");
  assert.equal(archived.json.task.archived, true);
  assert.deepEqual((await cli("board", "list", "--archived", "--json")).json.tasks.map((task) => [task.threadId, task.group]), [[A, "本周交付"]]);
  assert.equal((await cli("board", "unarchive", A, "--json")).json.task.archived, false);
  const closed = await cli("board", "close", B, "--json");
  assert.deepEqual([closed.json.task.archived, closed.json.revision], [true, closed.json.revision]);

  const removed = await cli("board", "remove", A, "--json");
  const token = removed.json.removed.token;
  assert.match(token, /^[A-Za-z0-9_-]{6,64}$/);
  assert.equal((await cli("board", "get", A, "--json")).json.error.code, "NOT_FOUND");
  const restored = await cli("board", "restore", token, "--json");
  assert.deepEqual([restored.json.task.threadId, restored.json.task.group, restored.json.task.color], [A, "本周交付", 5], "撤销放回保留分组与颜色");

  const detail = await cli("board", "get", A, "--trace", "--json");
  assert.equal(detail.json.task.threadId, A);
  assert.ok(Array.isArray(detail.json.trace.turns));
  assert.match(detail.json.trace.sig, /^[0-9a-f]{16}$/);
  const human = await cli("board", "list");
  assert.match(human.stdout, /重构播放器/);
  assert.equal(human.stderr, "");
  const described = await cli("board", "--describe");
  assert.ok(JSON.parse(described.stdout).actions.some((action) => action.name === "pin" && action.kind === "write"));
});

test("歧义与并发：唯一前缀可用、多候选报 AMBIGUOUS_TASK 并给出候选（零写入）、--if-revision 冲突（零写入）", { timeout: 60_000 }, async (t) => {
  const { cli } = await fixture(t);
  await cli("board", "add", A, "--host", "codex", "--json");
  await cli("board", "add", A2, "--host", "codex", "--json");
  const revision = (await cli("board", "list", "--json")).json.revision;
  const ambiguous = await cli("board", "archive", "01a18216", "--json");
  assert.equal(ambiguous.code, 1);
  assert.equal(ambiguous.json.error.code, "AMBIGUOUS_TASK");
  assert.deepEqual(ambiguous.json.error.candidates.map((candidate) => candidate.threadId).sort(), [A, A2].sort());
  assert.match(ambiguous.stderr, /AMBIGUOUS_TASK/);
  const byQuery = await cli("board", "archive", "--query", "重构", "--json");
  assert.equal(byQuery.json.error.code, "AMBIGUOUS_TASK");
  assert.equal((await cli("board", "list", "--json")).json.revision, revision, "歧义时零写入");
  assert.equal((await cli("board", "get", "01a18216-3b02-7db0-b394-9543", "--json")).json.task.threadId, A, "唯一前缀");
  assert.equal((await cli("board", "get", "--query", "看板", "--json")).json.task.threadId, A2);

  const conflict = await cli("board", "pin", A, "--if-revision", String(revision - 1), "--json");
  assert.deepEqual([conflict.code, conflict.json.error.code, conflict.json.error.revision], [1, "REVISION_CONFLICT", revision]);
  assert.equal((await cli("board", "list", "--json")).json.revision, revision, "冲突时零写入");
  const ok = await cli("board", "pin", A, "--if-revision", String(revision), "--json");
  assert.equal(ok.json.revision, revision + 1);
});

test("CLI 与任务卡片 RPC 经同一个控制面：写入结果一致，CLI 写入后 RPC 立即读到；action 命令执行卡片声明的同一组动作", { timeout: 60_000 }, async (t) => {
  const { cli, codexHome, dataDir } = await fixture(t);
  await cli("board", "add", A, "--host", "codex", "--json");
  await cli("board", "rename", A, "CLI 起的名字", "--json");
  const { controller } = createTestBoard(t, { dataDir, source: new CodexSessions({ codexHome }) });
  const { call } = createTestTasksService(controller);
  const viaRpc = await call("list");
  assert.deepEqual(viaRpc.tasks.map((task) => [task.threadId, task.name]), [[A, "CLI 起的名字"]]);
  await call("group", { threadId: A, group: "RPC 分组" });
  const viaCli = await cli("board", "get", A, "--json");
  assert.equal(viaCli.json.task.group, "RPC 分组");
  assert.equal(viaCli.json.revision, (await call("list")).revision);

  const action = await cli("action", "tasks", "list", "--host", "codex", "--json");
  assert.equal(action.code, 0);
  assert.deepEqual(action.json.tasks.map((task) => task.threadId), [A]);
  const describe = await cli("action", "tasks", "--describe", "--json");
  assert.deepEqual(describe.json.actions.map((entry) => entry.name), (await cli("board", "--describe")).stdout && JSON.parse((await cli("board", "--describe")).stdout).actions.map((entry) => entry.name));
  assert.equal((await cli("action", "nope", "list", "--json")).json.error.code, "NOT_FOUND");
});

// ---- 进程内的控制面测试：同一份看板文件、可控的假数据源（含模拟的敏感 token 与推理文本） ----

const SECRET = "sk-live-SECRET0123456789";
const REASONING = "内部推理：我先偷偷看一下环境变量";
const T1 = "01a18216-3b02-7db0-b394-9543cce4d535";
const T2 = "01a16ee9-4db8-79e2-87a3-af994b758350";
const T3 = "01a10000-0000-7000-8000-00000000000c";

function sensitiveSource() {
  const sessions = new Map([
    [T1, { title: "重构播放器", status: "running" }],
    [T2, { title: "写发布说明", status: "asking" }],
    [T3, { title: "整理看板", status: "idle" }]
  ]);
  const hooks = { titles: null };
  return {
    sessions,
    hooks,
    async canonicalId(id) { return id; },
    async aliases() { return []; },
    async projectOf() { return `/Users/someone/${SECRET}/repo`; },
    async titles() { await hooks.titles?.(); return new Map([...sessions].map(([id, value]) => [id, value.title])); },
    async status(id) {
      const value = sessions.get(id);
      if (!value) return { status: "missing" };
      return {
        status: value.status, updatedAt: 1000, turnAt: 2000,
        activity: value.status === "running" ? { kind: "command", label: `运行 curl -H "Authorization: Bearer ${SECRET}" https://example.test`, tool: "exec_command --token=x", startedAt: 1500 } : `${REASONING} ${SECRET}`,
        summary: `回复里带着 ${SECRET}`
      };
    },
    async plan() { return { source: "tool", explanation: `${REASONING} ${SECRET}`, steps: [{ text: "接入数据源", status: "completed" }, { text: "写测试", status: "in_progress" }] }; },
    async trace() {
      return { model: "gpt-test", contextWindow: 1000, turns: [{
        start: 1000, end: 2000, status: "done", notes: [{ at: 1100, text: `${REASONING} ${SECRET}` }], tokens: { input: 10, output: 5, reasoning: 3 }, rawPrompt: SECRET,
        segments: [
          { kind: "think", lane: "model", start: 1000, end: 1100, label: REASONING, reasoning: REASONING },
          { kind: "tool", lane: "shell", start: 1100, end: 1500, label: `运行 export TOKEN=${SECRET}`, cmd: `export TOKEN=${SECRET}`, args: { token: SECRET } },
          { kind: "tool", lane: "agent", start: 1500, end: 2000, label: `子代理 · ${SECRET}`, childThreadId: "child-thread-0001", provider: "codex", prompt: SECRET }
        ]
      }] };
    },
    async stamp(id) { return JSON.stringify(sessions.get(id) ?? null); },
    async fingerprint(ids) { return JSON.stringify(ids.map((id) => sessions.get(id) ?? null)); },
    async listRecentUserSessions() { return []; }
  };
}

async function inProcess(t) {
  const { runBoardCommand } = await import("../src/commands/board.mjs");
  const { runActionCommand } = await import("../src/commands/action.mjs");
  const dataDir = await tempDir(t, "board-inproc-");
  const source = sensitiveSource();
  const hosts = { codex: { createSessions: () => source } };
  const env = { AGENT_COMPANION_BOARD_HOST: "codex" };
  const run = async (runner, argv, extra = {}) => {
    let out = "";
    let err = "";
    const result = await runner(argv, { stdout: (text) => { out += text; }, stderr: (text) => { err += text; }, env, dataDir, hosts, ...extra });
    return { ...result, stdout: out, stderr: err, json: argv.includes("--json") && out ? JSON.parse(out) : null };
  };
  return {
    dataDir, source,
    board: (...argv) => run(runBoardCommand, argv),
    action: (...argv) => run(runActionCommand, argv, { configStore: { readV2: async () => null } }),
    runActionCommand: (argv, extra) => run(runActionCommand, argv, extra)
  };
}

test("Agent 控制面严格白名单：读（list / get --trace / sessions）与写（add / rename / …）的返回都不含原始推理、命令参数、token 或项目路径", async (t) => {
  const { board, action } = await inProcess(t);
  const outputs = [];
  const record = (result) => { outputs.push(result.stdout); return result; };
  const added = record(await board("add", T1, "--json"));
  assert.equal(added.exitCode, 0, added.stderr);
  record(await board("add", T2, "--json"));
  const listed = record(await board("list", "--json"));
  const running = listed.json.tasks.find((task) => task.threadId === T1);
  assert.deepEqual(running.activity, { kind: "command", label: "运行命令", category: "shell", startedAt: 1500 }, "只给类别与通用说明；非法的工具类型不外传");
  assert.equal(listed.json.tasks.find((task) => task.threadId === T2).activity.kind, "waitingInput");
  assert.deepEqual(running.plan.steps.map((step) => step.text), ["接入数据源", "写测试"], "计划步骤是对外的进度");
  for (const field of ["summary", "projectId"]) assert.equal(Object.hasOwn(running, field), false, `任务不含 ${field}`);
  assert.equal(Object.hasOwn(running.plan, "explanation"), false);

  const detail = record(await board("get", T1, "--trace", "--json"));
  const [turn] = detail.json.trace.turns;
  assert.equal(turn.status, "completed");
  assert.equal(Object.hasOwn(turn, "notes"), false, "Trace 不含自由文本的进度说明");
  assert.deepEqual(turn.segments.map((segment) => [segment.kind, segment.lane, segment.label]), [["think", "model", "思考"], ["tool", "shell", "运行命令"], ["tool", "agent", "子代理"]]);
  assert.deepEqual(Object.keys(turn.segments[2]).sort(), ["childThreadId", "end", "failed", "id", "kind", "label", "lane", "provider", "start"]);
  record(await board("sessions", "--json"));
  record(await action("tasks", "get", T1, "--trace", "--json"));
  record(await action("tasks", "list", "--json"));
  for (const argv of [["rename", T1, "新名字"], ["group", T1, "本周"], ["color", T1, "3"], ["pin", T1], ["read", T1], ["archive", T1], ["unarchive", T1], ["close", T2]]) {
    const result = record(await board(...argv, "--json"));
    assert.equal(result.exitCode, 0, `${argv[0]}：${result.stderr}`);
    assert.equal(Object.hasOwn(result.json.task, "summary"), false);
  }
  const removed = record(await board("remove", T1, "--json"));
  assert.deepEqual(Object.keys(removed.json.removed.task).sort(), ["addedAt", "archivedAt", "color", "customName", "group", "keepArchived", "pinned", "seenAt", "suggestedName", "threadId"], "撤销记录里也不含项目路径（keepArchived 来自刚才的 unarchive）");
  record(await board("restore", removed.json.removed.token, "--json"));
  record(await action("tasks", "rename", T1, "Agent 改的名字", "--json"));
  // 人读输出同样走白名单。
  outputs.push((await board("get", T1, "--trace")).stdout, (await board("list")).stdout);
  for (const text of outputs) {
    assert.doesNotMatch(text, /SECRET|sk-live|内部推理|Authorization|export TOKEN|\/Users\/someone/, text.slice(0, 200));
  }
});

test("任务卡片（页面）仍能看到宿主的活动与段落说明，但数据源的未知原始字段同样不透传", async (t) => {
  const { dataDir, source } = await inProcess(t);
  const { controller } = createTestBoard(t, { dataDir, source });
  const { call } = createTestTasksService(controller);
  await call("add", { threadId: T1 });
  const trace = await call("trace", { threadId: T1 });
  const [turn] = trace.turns;
  assert.equal(turn.segments[1].label.startsWith("运行"), true, "页面是用户自己的界面，保留宿主说明");
  for (const segment of turn.segments) for (const field of ["cmd", "args", "reasoning", "prompt"]) assert.equal(Object.hasOwn(segment, field), false, field);
  assert.equal(Object.hasOwn(turn, "rawPrompt"), false);
});

test("--query 与位置参数：rename / group / color 等全部动作都能用 --query 定位，位置值落到正确的参数上", async (t) => {
  const { board } = await inProcess(t);
  for (const id of [T1, T2, T3]) assert.equal((await board("add", id, "--json")).exitCode, 0);
  const task = async (id) => (await board("get", id, "--json")).json.task;
  assert.equal((await board("rename", "--query", "播放器", "播放器重构", "--json")).json.task.name, "播放器重构");
  assert.equal((await board("rename", "新名字", "--query", "播放器", "--json")).json.task.name, "新名字", "--query 写在后面同样生效");
  assert.equal((await board("rename", "--query", "新名字", "--reset", "--json")).json.task.name, "重构播放器");
  assert.equal((await board("group", "--query", "发布", "本周交付", "--json")).json.task.group, "本周交付");
  assert.equal((await board("group", "--query", "发布", "--reset", "--json")).json.task.group, null);
  assert.equal((await board("color", "--query", "整理", "2", "--json")).json.task.color, 2);
  assert.equal((await board("pin", "--query", "整理", "--json")).json.task.pinned, true);
  assert.equal((await board("pin", "--query", "整理", "--off", "--json")).json.task.pinned, false);
  assert.equal((await board("read", "--query", "整理", "--json")).json.task.unread, false);
  assert.equal((await board("archive", "--query", "整理", "--json")).json.task.archived, true);
  assert.equal((await board("unarchive", "--query", "整理", "--json")).json.task.archived, false);
  assert.equal((await board("close", "--query", "整理", "--json")).json.task.archived, true);
  assert.equal((await board("get", "--query", "发布", "--json")).json.task.threadId, T2);
  const removed = await board("remove", "--query", "发布", "--json");
  assert.equal(removed.json.removed.task.threadId, T2);
  assert.equal((await board("restore", removed.json.removed.token, "--json")).json.task.threadId, T2);
  assert.equal((await task(T1)).name, "重构播放器");
  // 互斥与多余参数仍然报错。
  assert.equal((await board("rename", T1, "名字", "--query", "播放器", "--json")).json.error.code, "INVALID_ARGUMENT", "id 与 --query 二选一：多出来的位置值报错");
  assert.equal((await board("color", "--query", "播放器", "--json")).json.error.code, "INVALID_ARGUMENT", "缺必需的颜色");
  assert.equal((await board("archive", "--json")).json.error.code, "INVALID_ARGUMENT");
});

test("全局参数严格：重复的 --host / --json / 动作参数、缺值、空值一律 INVALID_ARGUMENT，不静默取第一个", async (t) => {
  const { board, action } = await inProcess(t);
  await board("add", T1, "--json");
  for (const argv of [
    ["list", "--host", "codex", "--host", "antigravity", "--json"],
    ["list", "--host", "codex", "--host", "codex", "--json"],
    ["list", "--json", "--json"],
    ["list", "--host", "--json"],
    ["list", "--host=", "--json"],
    ["list", "--json", "--host"],
    ["list", "--query", "a", "--query", "b", "--json"],
    ["list", "--query", "--json"],
    ["rename", T1, "--json", "--host=codex", "--host=t3-code", "--reset"],
    ["hosts", "--host", "codex", "--host", "t3-code", "--json"],
    ["hosts", "--host", "--json"],
    ["pin", T1, "--off", "--off", "--json"],
    ["pin", T1, "--off=yes", "--json"]
  ]) {
    const result = await board(...argv);
    assert.equal(result.exitCode, 1, argv.join(" "));
    assert.equal(result.json.error.code, "INVALID_ARGUMENT", argv.join(" "));
  }
  assert.equal((await action("tasks", "list", "--host", "codex", "--host", "codex", "--json")).json.error.code, "INVALID_ARGUMENT");
  assert.equal((await action("tasks", "--describe", "--host", "--json")).json.error.code, "INVALID_ARGUMENT");
  assert.equal((await board("list", "--host=codex", "--json")).exitCode, 0, "--flag=value 形式照常可用");
});

test("CLI 与页面 RPC 全部写动作双向一致：一侧写入、另一侧立即读到同样的结果", async (t) => {
  const { dataDir, source, board } = await inProcess(t);
  const { controller } = createTestBoard(t, { dataDir, source });
  const { call } = createTestTasksService(controller);
  const viaCli = async (id) => (await board("get", id, "--json")).json.task;
  const viaRpc = async (id) => (await call("list")).tasks.find((task) => task.threadId === id) ?? (await call("list", { archived: true })).tasks.find((task) => task.threadId === id);
  const same = async (id, pick) => assert.deepEqual(pick(await viaCli(id)), pick(await viaRpc(id)));

  // CLI → 页面
  await board("add", T1, "--json");
  await same(T1, (task) => [task.threadId, task.name]);
  for (const [argv, pick] of [
    [["rename", T1, "CLI 名字"], (task) => task.name],
    [["group", T1, "CLI 分组"], (task) => task.group],
    [["color", T1, "6"], (task) => task.color],
    [["pin", T1], (task) => task.pinned],
    [["read", T1], (task) => task.unread],
    [["archive", T1], (task) => task.archived],
    [["unarchive", T1], (task) => task.archived],
    [["close", T1], (task) => [task.archived, task.unread]]
  ]) {
    assert.equal((await board(...argv, "--json")).exitCode, 0, argv[0]);
    await same(T1, pick);
  }
  const removed = await board("remove", T1, "--json");
  assert.equal((await call("list")).tasks.some((task) => task.threadId === T1), false);
  await board("restore", removed.json.removed.token, "--json");
  assert.ok(await viaRpc(T1));

  // 页面 → CLI
  await call("add", { threadId: T2 });
  await same(T2, (task) => [task.threadId, task.name]);
  for (const [method, params, pick] of [
    ["rename", { threadId: T2, name: "页面名字" }, (task) => task.name],
    ["group", { threadId: T2, group: "页面分组" }, (task) => task.group],
    ["recolor", { threadId: T2, color: 4 }, (task) => task.color],
    ["pin", { threadId: T2, pinned: true }, (task) => task.pinned],
    ["seen", { threadId: T2, at: 2000 }, (task) => task.unread],
    ["archive", { threadId: T2 }, (task) => task.archived],
    ["unarchive", { threadId: T2 }, (task) => task.archived],
    ["close", { threadId: T2 }, (task) => [task.archived, task.unread]]
  ]) {
    await call(method, params);
    await same(T2, pick);
  }
  const gone = await call("remove", { threadId: T2 });
  assert.equal((await board("get", T2, "--json")).json.error.code, "NOT_FOUND");
  await call("restore", { token: gone.removed.token });
  assert.equal((await viaCli(T2)).name, "页面名字");
});

test("并发目标变化：--query 解析出目标后、提交前目标被别人移走，报 NOT_FOUND，绝不改到其它任务；--if-revision 冲突零写入", async (t) => {
  const { dataDir, source, board } = await inProcess(t);
  await board("add", T1, "--json");
  await board("add", T3, "--json");
  const { controller } = createTestBoard(t, { dataDir, source });
  // 解析 --query 时（读标题）另一个写入者移走了目标。
  source.hooks.titles = async () => { source.hooks.titles = null; await controller.mutate({ type: "remove", threadId: T1 }); };
  const raced = await board("rename", "--query", "播放器", "抢先改名", "--json");
  assert.equal(raced.json.error.code, "NOT_FOUND");
  const left = (await board("list", "--json")).json;
  assert.deepEqual(left.tasks.map((task) => [task.threadId, task.name]), [[T3, "整理看板"]], "剩下的任务没有被误改");
  const stale = await board("rename", T3, "过期修改", "--if-revision", String(left.revision - 1), "--json");
  assert.deepEqual([stale.json.error.code, stale.json.error.revision], ["REVISION_CONFLICT", left.revision]);
  assert.equal((await board("list", "--json")).json.revision, left.revision, "冲突时零写入");
});

test("通用 action CLI：版本与宿主资格在 import 卡片代码之前校验；读动作只拿到只读视图，写动作才有 mutate", async (t) => {
  const { runActionCommand, dataDir } = await inProcess(t);
  const root = await tempDir(t, "action-cards-");
  const marker = join(root, "imported.marker");
  const sdk = new URL("../sdk/actions.mjs", import.meta.url).href;
  const card = async (id, manifest) => {
    await mkdir(join(root, id), { recursive: true });
    await writeFile(join(root, id, "manifest.json"), JSON.stringify({
      id, title: id, version: 1, defaultEnabled: true, defaultOrder: 1,
      layout: { height: "content", minHeight: 0, scroll: "outer" }, lifecycle: { hidden: "retain", start: "immediate" },
      state: { scope: "global", version: 1 }, capabilities: ["rpc"], apiVersion: 2, serviceCapabilities: ["board"], ...manifest
    }));
    await writeFile(join(root, id, "actions.mjs"), `
      import { writeFileSync } from "node:fs";
      import { defineCardActions } from ${JSON.stringify(sdk)};
      writeFileSync(${JSON.stringify(marker)}, ${JSON.stringify(id)});
      export const actions = defineCardActions([
        { name: "peek", kind: "read", requires: ["board"], run: (api) => ({ keys: Object.keys(api).sort(), board: Object.keys(api.board).sort(), mutate: typeof api.board.mutate }) },
        { name: "poke", kind: "write", requires: ["board"], run: (api) => ({ mutate: typeof api.board.mutate }) }
      ]);
    `);
  };
  await card("future", { apiVersion: 3 });
  await card("elsewhere", { hosts: ["antigravity"] });
  await card("probe", {});
  const run = (argv) => runActionCommand([...argv, "--json"], { roots: [{ dir: root, source: "builtin" }], configStore: { readV2: async () => null }, dataDir });
  const future = await run(["future", "peek", "--host", "codex"]);
  assert.deepEqual([future.exitCode, future.json.error.code], [1, "UNSUPPORTED"]);
  assert.match(future.json.error.message, /v3/);
  const elsewhere = await run(["elsewhere", "peek", "--host", "codex"]);
  assert.deepEqual([elsewhere.exitCode, elsewhere.json.error.code], [1, "UNSUPPORTED"]);
  await assert.rejects(stat(marker), { code: "ENOENT" }, "版本过新或宿主不符的卡片代码一次也没有被 import");

  const peek = await run(["probe", "peek", "--host", "codex"]);
  assert.equal(peek.exitCode, 0, peek.stderr);
  assert.deepEqual(peek.json.keys, ["apiVersion", "board", "card", "host", "hostInfo"]);
  assert.equal(peek.json.mutate, "undefined", "读动作拿不到 mutate");
  assert.deepEqual(peek.json.board, ["get", "hostId", "hostInfo", "list", "recent", "session", "sessions", "supports", "trace", "watch"]);
  assert.equal((await run(["probe", "poke", "--host", "codex"])).json.mutate, "function", "写动作拿到完整控制面");
});

// ---- Stage 1 CR 第 2 轮回归 ----

test("参数边界按原始 argv 一次解析：remove --query --host codex release 报缺值，绝不把 release 当成 --query 误删", async (t) => {
  const { board, action } = await inProcess(t);
  await board("add", T1, "--json");
  assert.equal((await board("rename", T1, "release", "--json")).json.task.name, "release");
  for (const argv of [
    ["remove", "--query", "--host", "codex", "release", "--json"],
    ["remove", "--query", "--json", "release"],
    ["rename", "--query", "--host=codex", "release", "新名字", "--json"]
  ]) {
    const result = await board(...argv);
    assert.deepEqual([result.exitCode, result.json.error.code], [1, "INVALID_ARGUMENT"], argv.join(" "));
    assert.match(result.json.error.message, /--query 需要取值/);
  }
  const viaAction = await action("tasks", "remove", "--query", "--host", "codex", "release", "--json");
  assert.deepEqual([viaAction.exitCode, viaAction.json.error.code], [1, "INVALID_ARGUMENT"], "action CLI 同一规则");
  const after = await board("get", T1, "--json");
  assert.equal(after.json.task.name, "release", "任务原样保留");
  assert.equal((await board("remove", "--host", "codex", "--query", "release", "--json")).json.removed.task.threadId, T1, "参数完整时照常可用");
});

test("CLI 错误输出白名单脱敏：hosts 不暴露看板绝对路径；数据源底层异常（SQLite 路径、完整 SQL）只给 INTERNAL_ERROR", async (t) => {
  const { runBoardCommand } = await import("../src/commands/board.mjs");
  const { runActionCommand } = await import("../src/commands/action.mjs");
  const dataDir = await tempDir(t, "board-redact-");
  const dbPath = join(dataDir, "private", ".t3", "userdata", "state.sqlite");
  const failing = Object.assign(new Error(`Command failed: /usr/bin/sqlite3 -readonly -json ${dbPath} SELECT payload_json FROM projection_threads WHERE thread_id = 'secret-thread'`), { code: 1, stderr: `Error: unable to open ${dbPath}` });
  let broken = false;
  const base = sensitiveSource();
  const source = { ...base, async canonicalId(id) { if (broken) throw failing; return id; }, async trace() { throw failing; } };
  const capture = async (runner, argv, extra = {}) => {
    let out = "";
    let err = "";
    const result = await runner(argv, { stdout: (text) => { out += text; }, stderr: (text) => { err += text; }, env: { AGENT_COMPANION_BOARD_HOST: "codex" }, dataDir, hosts: { codex: { createSessions: () => source } }, ...extra });
    return { ...result, out, err };
  };
  await capture(runBoardCommand, ["add", T1, "--json"]);
  broken = true;
  for (const [runner, argv, extra] of [
    [runBoardCommand, ["get", T1, "--trace", "--json"]],
    [runBoardCommand, ["add", T2, "--json"]],
    [runActionCommand, ["tasks", "add", T2, "--json"], { configStore: { readV2: async () => null } }]
  ]) {
    const result = await capture(runner, argv, extra);
    assert.equal(result.exitCode, 1, argv.join(" "));
    assert.deepEqual(JSON.parse(result.out).error, { code: "INTERNAL_ERROR", message: "操作没有完成（内部错误，诊断信息已省略）" });
    for (const text of [result.out, result.err]) {
      assert.doesNotMatch(text, /sqlite3|SELECT|secret-thread|state\.sqlite/);
      assert.equal(text.includes(dataDir), false, "不含本机路径");
    }
  }
  // 看板文件损坏：hosts 只给格式与脱敏后的错误，不给路径。
  await writeFile(join(dataDir, "task-board.v2.json"), "{not json");
  const hosts = await capture(runBoardCommand, ["hosts", "--json"]);
  assert.equal(hosts.exitCode, 0);
  const codex = JSON.parse(hosts.out).hosts.find((host) => host.id === "codex");
  assert.equal(codex.board.format, "corrupt");
  assert.equal(codex.board.error.code, "BOARD_CORRUPT");
  assert.equal(hosts.out.includes(dataDir), false);
  for (const host of JSON.parse(hosts.out).hosts) assert.equal(Object.hasOwn(host.board, "path"), false, `${host.id} 不含 path`);
});

test("errorPayload：只认白名单错误码；消息去掉路径与 SQL；候选项只留标识与名字", async () => {
  const { errorPayload, redactMessage } = await import("../src/commands/cli-errors.mjs");
  assert.deepEqual(errorPayload(Object.assign(new Error("EACCES: /Users/a/b/c"), { code: "EACCES" })), { code: "INTERNAL_ERROR", message: "操作没有完成（内部错误，诊断信息已省略）" });
  assert.deepEqual(errorPayload(new Error("boom")), { code: "INTERNAL_ERROR", message: "操作没有完成（内部错误，诊断信息已省略）" });
  const ambiguous = errorPayload(Object.assign(new Error("匹配到 2 个任务"), {
    code: "AMBIGUOUS_TASK", revision: 3, candidates: [
      { threadId: T1, name: "a", archived: false, path: "/Users/x/y", raw: { token: "t" } },
      { threadId: T2, name: "看 /Users/x/secret/repo 的问题", archived: true }
    ]
  }));
  // 候选项名字里有路径迹象：整个字段隐藏（带空格的路径在哪里结束无从判断，局部替换可能漏掉后半段，Stage 2 终审 P1-17）。
  assert.deepEqual(ambiguous, { code: "AMBIGUOUS_TASK", message: "匹配到 2 个任务", revision: 3, candidates: [
    { threadId: T1, name: "a", archived: false }, { threadId: T2, name: "<redacted>", archived: true }
  ] });
  // 没有成对符号括起来的路径：从路径开头起到末尾全部去掉。
  assert.equal(redactMessage("读取 C:\\Users\\me\\AppData\\x.db 失败"), "读取 <path>");
  assert.equal(redactMessage("颜色 0-7，进度 1/2"), "颜色 0-7，进度 1/2", "单段斜杠不是路径");
  // 消息里有路径迹象时整条换成按错误码写死的安全模板（Stage 2 CR P1-17），不做局部替换。
  assert.match(errorPayload(Object.assign(new Error("坏了 /a/b/c"), { code: "SKILL_TARGET_UNSAFE" }), { codes: ["SKILL_TARGET_UNSAFE"] }).message, /^Skill 目标目录不安全/);
});

test("errorPayload / redactMessage：含空格、引号、Windows 盘符与 UNC 的路径不会只挖掉一半（Stage 2 CR P1-17）", async () => {
  const { errorPayload, redactMessage, containsSensitive } = await import("../src/commands/cli-errors.mjs");
  const leaks = ["Foo", "Bar", "settings", "Program", "Files", "AppData", "share", "secret", "me"];
  const messages = [
    "读取 /Users/Foo Bar/settings.json 失败",
    "读取 \"/Users/Foo Bar/My Documents/settings.json\" 失败",
    "读取 'C:\\Program Files\\App\\settings.json' 失败",
    "读取 C:\\Users\\me\\AppData\\Roaming\\x.db 失败",
    "打不开 \\\\server\\share\\secret\\x.json",
    "EACCES: permission denied, open '/Users/Foo Bar/.t3/userdata/settings.json'",
    "file:///Users/Foo%20Bar/settings.json 损坏",
    "~/Library/Application Support/x/settings.json 损坏"
  ];
  for (const message of messages) {
    assert.equal(containsSensitive(message), true, message);
    for (const code of ["FILE_LOCKED", "BOARD_CORRUPT", "LOCK_RELEASE_FAILED", "NOT_FOUND"]) {
      const payload = errorPayload(Object.assign(new Error(message), { code }));
      assert.equal(payload.code, code);
      for (const word of leaks) assert.ok(!payload.message.includes(word), `${code}：${payload.message} 泄露 ${word}`);
    }
  }
  // redactMessage：成对符号括起来的路径整段（含空格）换成 <path>；其余路径从开头起到末尾全部去掉，绝不留下后半段。
  assert.equal(redactMessage("看 /Users/Foo Bar/settings.json 的问题"), "看 <path>");
  assert.equal(redactMessage("看 \"C:\\Program Files\\App\\x.db\" 的问题"), "看 \"<path>\" 的问题");
  assert.equal(redactMessage("看 C:\\Users\\me\\x.db 的问题"), "看 <path>");
  // 没有路径迹象的消息原样保留（含单段斜杠）。
  assert.equal(errorPayload(Object.assign(new Error("颜色必须是 0–7，进度 1/2"), { code: "INVALID_ARGUMENT" })).message, "颜色必须是 0–7，进度 1/2");
  assert.equal(errorPayload(Object.assign(new Error("看板已更新到 revision 5，请重新读取后再修改"), { code: "REVISION_CONFLICT" })).message, "看板已更新到 revision 5，请重新读取后再修改");
});
