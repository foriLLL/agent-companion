import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CodexSessions, threadCreatedAt } from "../src/codex-sessions.mjs";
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
