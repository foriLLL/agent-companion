import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createService as createUsageService } from "../cards/usage/service.mjs";
import { boardPaths } from "../src/core/board/store.mjs";
import { normalizeCodexRateLimits as reexportedNormalize } from "../cards/usage/codex-usage.mjs";
import { normalizeCodexRateLimits as platformNormalize } from "../src/platform/usage/codex-usage.mjs";
import { getHost, hasHost } from "../src/adapters/index.mjs";
import { getRendererHost, hasRendererHost } from "../src/adapters/renderer.mjs";
import { createT3CodeThreads } from "../src/adapters/t3-code/renderer-threads.mjs";
import {
  filterT3CodeTargets,
  isT3CodeAppTarget,
  isT3CodeMainProcess,
  t3CodeDescriptor
} from "../src/adapters/t3-code/descriptor.mjs";
import {
  DEFAULT_T3_CODE_APP,
  DEFAULT_T3_CODE_NIGHTLY_APP,
  buildT3CodeLaunchArgs,
  createT3CodeSnapshot,
  isT3CodeDebugInstance,
  parseT3CodeDebugArgs,
  resolveT3CodeAppPath,
  resolveT3CodeExecutable,
  t3CodeHostAdapter
} from "../src/adapters/t3-code/index.mjs";
import { createT3CodeQuotaService } from "../src/adapters/t3-code/quota.mjs";
import { readT3EnabledProviders } from "../src/adapters/t3-code/settings.mjs";
import { T3CodeSessions } from "../src/adapters/t3-code/sessions.mjs";
import { openT3Code } from "../src/agent/open-t3-code.mjs";
import { CARD_MANIFESTS } from "../src/card-registry.mjs";
import { parseArgs } from "../src/commands/app.mjs";
import { runCli } from "../src/cli.mjs";
import { createCardApi, createHostApi } from "../src/platform/services/card-api.mjs";
import { createCardRuntime } from "../src/renderer/runtime/card-runtime.mjs";
import { createCardShell } from "../src/renderer/shell/card-shell.mjs";
import { createRpcClient } from "../src/renderer/platform/rpc-client.mjs";
import { requireRendererHost } from "../src/adapters/renderer.mjs";
import { normalizeSessionTrace } from "../src/core/board/contracts.mjs";

const turn = () => new Promise((resolve) => setImmediate(resolve));

async function makeTempDir(t, prefix = "t3-code-adapter-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function createT3FixtureDb(dbPath, { nowMs = Date.parse("2026-12-15T12:00:00.000Z") } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      scripts_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      default_provider TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      interaction_mode TEXT NOT NULL,
      active_provider_thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT,
      status TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      provider_thread_id TEXT,
      provider_turn_id TEXT,
      parent_item_id TEXT,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_subagents (
      subagent_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      parent_node_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT,
      child_thread_id TEXT,
      origin TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      driver TEXT
    );
    CREATE TABLE orchestration_v2_projection_plans (
      plan_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
  `);

  const iso = (offsetMs) => new Date(nowMs + offsetMs).toISOString();
  const mainId = "019c8e12-3456-7890-abcd-ef0123456789";
  const runningId = "019c8e12-3456-7890-abcd-ef0123456790";
  const askingId = "019c8e12-3456-7890-abcd-ef0123456791";
  const archivedId = "019c8e12-3456-7890-abcd-ef0123456792";
  const deletedId = "019c8e12-3456-7890-abcd-ef0123456793";
  const sideChatId = "019c8e12-3456-7890-abcd-ef0123456794";
  const longSubagentId = "thread:019c8e12-3456-7890-abcd-ef0123456789:subagent%3Aworker-alpha:child%2Fstep-001:session_long_identifier_exceeding_128_characters_0123456789abcdef";

  db.prepare(`INSERT INTO projection_projects (project_id, title, workspace_root, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, NULL)`)
    .run("proj-1", "Companion Repo", "/workspace/codex-companion", iso(-3_600_000), iso(-60_000));

  const insertThread = db.prepare(`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json)
    VALUES (?, ?, ?, ?, 'full-access', 'default', NULL, ?, ?, ?, ?, ?)`);

  insertThread.run(mainId, "proj-1", "实现 T3CodeAdapter", "codex", iso(-120_000), iso(-10_000), null, null,
    JSON.stringify({ modelSelection: { model: "gpt-5.4" }, lineage: {} }));
  insertThread.run(runningId, "proj-1", "正在跑测试", "antigravity", iso(-60_000), iso(-5_000), null, null,
    JSON.stringify({ modelSelection: { model: "gemini-4-neon" }, lineage: {} }));
  insertThread.run(askingId, "proj-1", "等你审批", "codex", iso(-50_000), iso(-3_000), null, null,
    JSON.stringify({ lineage: {} }));
  insertThread.run(archivedId, "proj-1", "已归档线程", "codex", iso(-40_000), iso(-30_000), iso(-20_000), null,
    JSON.stringify({ lineage: {} }));
  insertThread.run(deletedId, "proj-1", "已删除线程", "codex", iso(-40_000), iso(-30_000), null, iso(-20_000),
    JSON.stringify({ lineage: {} }));
  insertThread.run(sideChatId, "proj-1", "侧边分支", "codex", iso(-30_000), iso(-10_000), null, null,
    JSON.stringify({ lineage: { sideChat: true } }));
  insertThread.run(longSubagentId, "proj-1", "子代理研究任务", "antigravity", iso(-90_000), iso(-15_000), null, null,
    JSON.stringify({ lineage: { relationshipToParent: "subagent", parentThreadId: mainId } }));

  const insertRun = db.prepare(`INSERT INTO orchestration_v2_projection_runs
    (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
    VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`);
  insertRun.run("run-1", mainId, 1, "codex", "completed", iso(-100_000), iso(-10_000),
    JSON.stringify({ workStartedAt: iso(-99_000), modelSelection: { model: "gpt-5.4" } }));
  insertRun.run("run-2", runningId, 1, "antigravity", "running", iso(-30_000), null,
    JSON.stringify({ workStartedAt: iso(-29_000), modelSelection: { model: "gemini-4-neon" } }));
  insertRun.run("run-3", askingId, 1, "codex", "running", iso(-20_000), null,
    JSON.stringify({ workStartedAt: iso(-19_000) }));

  const insertItem = db.prepare(`INSERT INTO orchestration_v2_projection_turn_items
    (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, ordinal, type, status, updated_at, payload_json)
    VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?)`);

  insertItem.run("it-1", mainId, "run-1", "n1", 1, "user_message", "completed", iso(-99_000), JSON.stringify({ text: "开始实现" }));
  insertItem.run("it-2", mainId, "run-1", "n1", 2, "reasoning", "completed", iso(-92_000), JSON.stringify({ startedAt: iso(-98_000), completedAt: iso(-92_000), text: "分析代码结构" }));
  insertItem.run("it-3", mainId, "run-1", "n1", 3, "command_execution", "completed", iso(-80_000), JSON.stringify({ startedAt: iso(-90_000), completedAt: iso(-80_000), input: "npm test", exitCode: 0 }));
  insertItem.run("it-4", mainId, "run-1", "n1", 4, "file_change", "completed", iso(-70_000), JSON.stringify({ startedAt: iso(-78_000), completedAt: iso(-70_000), fileName: "src/adapters/t3-code/sessions.mjs" }));
  insertItem.run("it-5", mainId, "run-1", "n2", 5, "subagent", "completed", iso(-40_000), JSON.stringify({ subagentId: "sub-1", title: "调研适配器", driver: "antigravity" }));
  insertItem.run("it-6", mainId, "run-1", "n1", 6, "file_search", "completed", iso(-30_000), JSON.stringify({ startedAt: iso(-35_000), completedAt: iso(-30_000), pattern: "t3-code" }));
  insertItem.run("it-7", mainId, "run-1", "n1", 7, "assistant_message", "completed", iso(-10_000), JSON.stringify({ startedAt: iso(-20_000), completedAt: iso(-10_000), phase: "final_answer", text: "已经完成全部改造。" }));

  insertItem.run("it-r1", runningId, "run-2", "nr1", 1, "command_execution", "running", iso(-5_000), JSON.stringify({ startedAt: iso(-10_000), input: "node --test" }));
  insertItem.run("it-a1", askingId, "run-3", "na1", 1, "secret_request", "running", iso(-3_000), JSON.stringify({ startedAt: iso(-4_000), label: "GitHub Token", secretStatus: "pending" }));

  db.prepare(`INSERT INTO orchestration_v2_projection_subagents
    (subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id, child_thread_id, origin, status, started_at, completed_at, updated_at, payload_json, driver)
    VALUES (?, ?, ?, ?, ?, NULL, ?, 'delegated', ?, ?, ?, ?, ?, ?)`)
    .run("sub-1", mainId, "run-1", "n2", "antigravity", longSubagentId, "completed", iso(-65_000), iso(-42_000), iso(-42_000),
      JSON.stringify({ title: "调研适配器" }), "antigravity");

  // 额外一条只存在于 subagents 表、未出现在 turn_items 的子代理记录
  db.prepare(`INSERT INTO orchestration_v2_projection_subagents
    (subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id, child_thread_id, origin, status, started_at, completed_at, updated_at, payload_json, driver)
    VALUES (?, ?, ?, ?, ?, NULL, ?, 'delegated', ?, ?, ?, ?, ?, ?)`)
    .run("sub-2", mainId, "run-1", "n3", "codex", "019c8e12-3456-7890-abcd-ef01234567ff", "completed", iso(-39_000), iso(-25_000), iso(-25_000),
      JSON.stringify({ title: "独立 CR 复核" }), "codex");

  db.prepare(`INSERT INTO orchestration_v2_projection_plans (plan_id, thread_id, run_id, node_id, kind, status, payload_json)
    VALUES (?, ?, ?, 'n1', 'todo_list', 'active', ?)`)
    .run("plan-1", mainId, "run-1", JSON.stringify({
      steps: [
        { id: "s1", text: "实现 descriptor", status: "completed", durationMs: 5000, durationAnchorAt: iso(-95_000) },
        { id: "s2", text: "实现 sessions", status: "running", durationAnchorAt: iso(-80_000) },
        { id: "s3", text: "跑浏览器冒烟", status: "pending" }
      ]
    }));

  db.close();
  return { mainId, runningId, askingId, archivedId, deletedId, sideChatId, longSubagentId };
}

test("T3CodeDescriptor 目标过滤：精确匹配 t3code://app 与 t3code-dev://app，排除辅助窗口", () => {
  assert.equal(hasHost("t3-code"), true);
  assert.equal(hasRendererHost("t3-code"), true);
  assert.equal(getHost("t3-code").displayName, "T3 Code");
  assert.equal(getHost("t3-code").storageSuffix, "-t3-code");
  assert.equal(getRendererHost("t3-code").descriptor.id, "t3-code");
  assert.equal(t3CodeDescriptor.capabilities.autoRelaunch, true);
  assert.equal(t3CodeDescriptor.capabilities.placement, false);
  assert.equal(t3CodeDescriptor.capabilities.planHint, false);
  assert.equal(t3CodeDescriptor.capabilities.deepLinkOpen, false);

  const targets = [
    { id: "main-prod", type: "page", url: "t3code://app/threads/local/019c8e12-3456-7890-abcd-ef0123456789", webSocketDebuggerUrl: "ws://127.0.0.1:9222/1" },
    { id: "main-dev", type: "page", url: "t3code-dev://app/", webSocketDebuggerUrl: "ws://127.0.0.1:9222/2" },
    { id: "main-snapshot-title", type: "page", title: "Fix snapshot test - T3 Code", url: "t3code://app/threads/local/019c8e12-3456-7890-abcd-ef0123456789", webSocketDebuggerUrl: "ws://127.0.0.1:9222/7" },
    { id: "main-pip-title", type: "page", title: "Debug preview pip layout - T3 Code", url: "t3code://app/threads/local/019c8e12-3456-7890-abcd-ef0123456790", webSocketDebuggerUrl: "ws://127.0.0.1:9222/9" },
    { id: "pair", type: "page", url: "t3code://pair/abc", webSocketDebuggerUrl: "ws://127.0.0.1:9222/3" },
    { id: "data-win", type: "page", url: "data:text/html,<h1>preview</h1>", webSocketDebuggerUrl: "ws://127.0.0.1:9222/4" },
    { id: "pip-path", type: "page", url: "t3code://app/preview-pip", webSocketDebuggerUrl: "ws://127.0.0.1:9222/5" },
    { id: "pip-query", type: "page", url: "t3code://app/?pip=1", webSocketDebuggerUrl: "ws://127.0.0.1:9222/6" },
    { id: "iframe", type: "iframe", url: "t3code://app/", webSocketDebuggerUrl: "ws://127.0.0.1:9222/8" }
  ];

  assert.deepEqual(filterT3CodeTargets(targets).map((t) => t.id), ["main-prod", "main-dev", "main-snapshot-title", "main-pip-title"]);
  assert.equal(isT3CodeAppTarget(targets[0]), true);
  assert.equal(isT3CodeAppTarget(targets[2]), true, "会话标题含 snapshot 的主窗口不得被误排");
  assert.equal(isT3CodeAppTarget(targets[3]), true, "会话标题含 preview pip 的主窗口不得被误排");
  assert.equal(isT3CodeAppTarget(targets[4]), false);
  assert.equal(isT3CodeAppTarget(targets[5]), false);
});

test("T3CodeDescriptor 进程过滤与快照：精确排除内嵌 server 子进程与 Helper", async () => {
  const exe = "/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)";
  assert.equal(isT3CodeMainProcess(`${exe} --remote-debugging-port=9555`, exe), true);
  assert.equal(isT3CodeMainProcess(exe, exe), true);
  assert.equal(
    isT3CodeMainProcess(`${exe} --require /Applications/T3 Code (Nightly).app/Contents/Resources/app.asar/apps/desktop/dist-electron/compileCache.cjs /Applications/T3 Code (Nightly).app/Contents/Resources/app.asar/apps/server/dist/bin.mjs --bootstrap-fd 3`, exe),
    false
  );
  assert.equal(isT3CodeMainProcess(`ELECTRON_RUN_AS_NODE=1 ${exe} /some/script.mjs`, exe), false);
  assert.equal(isT3CodeMainProcess(`${exe} --type=renderer`, exe), false);

  const psOutput = [
    `100 ${exe} --remote-debugging-port=9555 --remote-debugging-address=127.0.0.1 --proxy-server=http://127.0.0.1:7890`,
    `101 ${exe} --require /app/compileCache.cjs /app/apps/server/dist/bin.mjs --bootstrap-fd 3`,
    `102 /Applications/T3 Code (Nightly).app/Contents/Frameworks/T3 Code (Nightly) Helper.app/Contents/MacOS/Helper --type=gpu-process`
  ].join("\n");
  const snap = createT3CodeSnapshot({
    executable: exe,
    platform: "darwin",
    execFileImpl: async () => ({ stdout: psOutput, stderr: "" })
  });
  assert.deepEqual((await snap()).instances, [{ pid: 100, key: "100:9555", launchedAt: null, finishedLaunching: true, arguments: null,
    debugPort: 9555, debugAddress: "127.0.0.1", loopback: true, proxyPort: 7890 }]);

  // 路径解析兼容 Nightly / 正式版 / 环境变量覆盖
  assert.equal(resolveT3CodeAppPath({ env: {}, platform: "darwin", exists: (p) => p === DEFAULT_T3_CODE_NIGHTLY_APP }), DEFAULT_T3_CODE_NIGHTLY_APP);
  assert.equal(resolveT3CodeAppPath({ env: {}, platform: "darwin", exists: (p) => p === DEFAULT_T3_CODE_APP }), DEFAULT_T3_CODE_APP);
  assert.equal(resolveT3CodeAppPath({ env: { AGENT_COMPANION_T3_CODE_APP: "/Custom/T3.app" }, platform: "darwin" }), "/Custom/T3.app");
  assert.equal(resolveT3CodeExecutable({ appPath: DEFAULT_T3_CODE_NIGHTLY_APP, platform: "darwin" }), exe);
  assert.deepEqual(buildT3CodeLaunchArgs(9555, 7890), [
    "--remote-debugging-port=9555",
    "--remote-debugging-address=127.0.0.1",
    "--proxy-server=http://127.0.0.1:7890",
    "--proxy-bypass-list=<local>;10.0.0.0/8;172.16.0.0/12;192.168.0.0/16"
  ]);
  assert.equal(isT3CodeDebugInstance({ known: true, debugPort: 9555, debugAddress: "127.0.0.1" }), true);
  assert.equal(isT3CodeDebugInstance({ known: true, debugPort: 9555, debugAddress: "0.0.0.0" }), false);
  assert.deepEqual(parseT3CodeDebugArgs(["--remote-debugging-port=9555"]), { port: 9555, address: null, loopback: true, proxyPort: null });
});

test("T3CodeSessions 完整 SQLite fixture：线程/项目/状态/计划/含子代理 Trace/长 ID/listRecentUserSessions/fingerprint", async (t) => {
  const dir = await makeTempDir(t, "t3-sessions-");
  const dbPath = join(dir, "statev2.sqlite");
  const nowMs = Date.parse("2026-12-15T12:00:00.000Z");
  const ids = createT3FixtureDb(dbPath, { nowMs });

  const sessions = new T3CodeSessions({ dbPath, now: () => nowMs });
  assert.equal(sessions.isValidId(ids.mainId), true);
  assert.equal(sessions.isValidId(ids.longSubagentId), true);
  assert.equal(sessions.isValidId("../escape"), false);
  assert.equal(await sessions.canonicalId(ids.longSubagentId), ids.longSubagentId);
  assert.deepEqual(await sessions.aliases(ids.mainId), []);

  const titles = await sessions.titles();
  assert.equal(titles.get(ids.mainId), "实现 T3CodeAdapter");
  assert.equal(titles.get(ids.longSubagentId), "子代理研究任务");
  assert.equal(titles.has(ids.deletedId), false);

  assert.equal(await sessions.projectOf(ids.mainId), "/workspace/codex-companion");
  assert.equal(await sessions.projectLabel("proj-1"), "Companion Repo");
  assert.equal(await sessions.projectLabel("/workspace/codex-companion"), "Companion Repo");

  // listRecentUserSessions 过滤 subagent / sideChat / archived / deleted
  const recent = await sessions.listRecentUserSessions();
  assert.deepEqual(recent.map((r) => r.id).sort(), [ids.mainId, ids.runningId, ids.askingId].sort());
  const skipped = await sessions.listRecentUserSessions({ skipKeys: new Set([ids.mainId]) });
  assert.equal(skipped.find((r) => r.id === ids.mainId).known, true);
  const baseline = await sessions.listRecentUserSessions({ baselineOnly: true });
  assert.equal(baseline.every((r) => r.known === true), true);

  // status 覆盖 idle / running / asking / archived / missing / stalled
  const stMain = await sessions.status(ids.mainId);
  assert.equal(stMain.status, "idle");
  assert.equal(stMain.summary, "已经完成全部改造。");

  const stRun = await sessions.status(ids.runningId);
  assert.equal(stRun.status, "running");
  assert.match(stRun.activity, /npm|node --test/);

  const stAsk = await sessions.status(ids.askingId);
  assert.equal(stAsk.status, "asking");
  assert.match(stAsk.summary, /GitHub Token/);

  assert.equal((await sessions.status(ids.archivedId)).status, "archived");
  assert.equal((await sessions.status(ids.deletedId)).status, "missing");
  assert.equal((await sessions.status("019c8e12-0000-0000-0000-000000000000")).status, "missing");

  const stalledSessions = new T3CodeSessions({ dbPath, now: () => nowMs + 20 * 60_000 });
  assert.equal((await stalledSessions.status(ids.runningId)).status, "stalled");

  // plan 归一化 running -> in_progress
  const plan = await sessions.plan(ids.mainId);
  assert.equal(plan.steps.length, 3);
  assert.deepEqual(plan.steps.map((s) => s.status), ["completed", "in_progress", "pending"]);
  assert.equal(await sessions.plan(ids.runningId), null);

  // trace：runs -> turns，turn_items 映射到 model/shell/edit/agent/other，并补齐 subagents 时间/childThreadId/provider
  const trace = await sessions.trace(ids.mainId);
  assert.equal(trace.model, "gpt-5.4");
  assert.equal(trace.turns.length, 1);
  const lanes = trace.turns[0].segments.map((s) => s.lane);
  assert.ok(lanes.includes("model"));
  assert.ok(lanes.includes("shell"));
  assert.ok(lanes.includes("edit"));
  assert.ok(lanes.includes("agent"));
  assert.ok(lanes.includes("other"));

  const agentSegments = trace.turns[0].segments.filter((s) => s.lane === "agent");
  assert.equal(agentSegments.length, 2, "应包含关联的 subagent 与独立补齐的 subagent");
  assert.equal(agentSegments[0].childThreadId, ids.longSubagentId);
  assert.equal(agentSegments[0].provider, "antigravity");
  assert.equal(agentSegments[0].start, nowMs - 65_000);
  assert.equal(agentSegments[0].end, nowMs - 42_000);
  assert.equal(agentSegments[1].provider, "codex");

  const askTrace = await sessions.trace(ids.askingId);
  assert.equal(askTrace.turns[0].asking, true);
  assert.ok(askTrace.turns[0].segments.some((s) => s.lane === "you"));

  // fingerprint / stamp 变更检测（WAL 更新即变化）
  const fp1 = await sessions.fingerprint([ids.mainId]);
  const st1 = await sessions.stamp(ids.mainId);
  const db2 = new DatabaseSync(dbPath);
  db2.prepare("UPDATE orchestration_v2_projection_threads SET title = ? WHERE thread_id = ?").run("新标题", ids.mainId);
  db2.close();
  const fp2 = await sessions.fingerprint([ids.mainId]);
  const st2 = await sessions.stamp(ids.mainId);
  assert.notEqual(fp1, fp2);
  assert.notEqual(st1, st2);
  assert.equal((await sessions.titles()).get(ids.mainId), "新标题");

  // 等长的计划内容修改（「实现 sessions」→「实现 SESSIONS」）：指纹与 Trace 签名都必须变化，不能用长度充当内容版本。
  const traceBefore = normalizeSessionTrace(await sessions.trace(ids.mainId), { threadId: ids.mainId, plan: await sessions.plan(ids.mainId) });
  const fpBefore = await sessions.fingerprint([ids.mainId]);
  const db3 = new DatabaseSync(dbPath);
  const { payload_json: payload } = db3.prepare("SELECT payload_json FROM orchestration_v2_projection_plans WHERE plan_id = 'plan-1'").get();
  const edited = payload.replace("实现 sessions", "实现 SESSIONS");
  assert.equal(Buffer.byteLength(edited), Buffer.byteLength(payload));
  db3.prepare("UPDATE orchestration_v2_projection_plans SET payload_json = ? WHERE plan_id = 'plan-1'").run(edited);
  db3.close();
  const fpAfter = await sessions.fingerprint([ids.mainId]);
  const traceAfter = normalizeSessionTrace(await sessions.trace(ids.mainId), { threadId: ids.mainId, plan: await sessions.plan(ids.mainId) });
  assert.notEqual(fpAfter, fpBefore, "等长计划修改改变指纹");
  assert.notEqual(traceAfter.sig, traceBefore.sig, "等长计划修改改变 Trace 签名");
  assert.ok(traceAfter.plan.steps.some((step) => step.text === "实现 SESSIONS"));

  // 缺失库 / 空库容错
  const emptyDbPath = join(dir, "empty.sqlite");
  const emptyDb = new DatabaseSync(emptyDbPath);
  emptyDb.exec("CREATE TABLE unrelated (x TEXT);");
  emptyDb.close();
  const emptySessions = new T3CodeSessions({ dbPath: emptyDbPath });
  assert.equal((await emptySessions.titles()).size, 0);
  assert.deepEqual(await emptySessions.listRecentUserSessions(), []);
  assert.equal((await emptySessions.status(ids.mainId)).status, "missing");

  const missingSessions = new T3CodeSessions({ dbPath: join(dir, "does-not-exist.sqlite") });
  assert.equal((await missingSessions.titles()).size, 0);
  assert.equal(await missingSessions.fingerprint([ids.mainId]), "-|-");
});

test("T3 Code 额度适配：读取非敏感 settings.json 并经统一 NormalizedQuota 返回", async (t) => {
  const dir = await makeTempDir(t, "t3-quota-");
  await writeFile(join(dir, "settings.json"), JSON.stringify({
    providerInstances: {
      codex: { driver: "codex", enabled: true, usageAccess: "allowed" },
      antigravity: { driver: "antigravity", enabled: true, usageAccess: "allowed" },
      claudeAgent: { driver: "claudeAgent", enabled: true, usageAccess: "denied" },
      disabledOne: { driver: "openai", enabled: false }
    }
  }));

  const providers = await readT3EnabledProviders({ dataDir: dir });
  assert.deepEqual(providers.map((p) => p.id), ["codex", "antigravity", "claudeAgent"]);

  const hostApi = createHostApi({ host: "t3-code" });
  assert.equal(hostApi.host, "t3-code", "api.host 保持字符串兼容 CARD_API_VERSION = 1");
  assert.equal(hostApi.hostInfo.id, "t3-code");
  assert.equal(hostApi.hostInfo.displayName, "T3 Code");
  assert.equal(hostApi.planHint, undefined);
  assert.equal(hostApi.codex, undefined, "非 Codex 宿主不提供 api.codex 兼容层");
  assert.ok(hostApi.quota);
  await assert.rejects(() => hostApi.sessions.open("019c8e12-3456-7890-abcd-ef0123456789"), { code: "UNSUPPORTED" });

  const codexHostApi = createHostApi({ host: "codex" });
  assert.equal(codexHostApi.host, "codex");
  assert.equal(codexHostApi.hostInfo.id, "codex");
  assert.ok(codexHostApi.codex, "Codex 宿主保留 api.codex 兼容层");
  assert.equal(typeof codexHostApi.codex.inspectProxy, "function");
  assert.equal(typeof codexHostApi.codex.launchEnvironment, "function");
  assert.equal(typeof codexHostApi.codex.createPlanHint, "function");
  assert.match(boardPaths({ dataDir: "/data", storageSuffix: codexHostApi.hostInfo.storageSuffix }).legacy, /[\\/]task-board\.json$/);
  assert.match(boardPaths({ dataDir: "/data", storageSuffix: codexHostApi.hostInfo.storageSuffix }).recent, /[\\/]task-recent\.json$/);
  assert.match(boardPaths({ dataDir: "/data", storageSuffix: hostApi.hostInfo.storageSuffix }).board, /task-board-t3-code\.v2\.json$/);
  assert.equal(reexportedNormalize, platformNormalize, "cards/usage/codex-usage.mjs 应为平台层薄 re-export");

  // 通过 cards/usage/service.mjs 零硬编码桥接到 T3 Code 额度服务
  const sampleLimits = {
    rateLimits: {
      limitId: "codex",
      planType: "pro",
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000 },
      secondary: { usedPercent: 40, windowDurationMins: 10_080, resetsAt: 1_800_300_000 }
    }
  };
  const service = createUsageService({
    ...createCardApi({
      manifest: CARD_MANIFESTS.find((m) => m.id === "usage"),
      hostApi: {
        ...hostApi,
        quota: {
          create: (opts) => createT3CodeQuotaService({
            ...opts,
            dataDir: dir,
            resolveCliImpl: () => "/usr/local/bin/codex",
            readImpl: async () => sampleLimits
          })
        }
      }
    })
  });
  t.after(() => service.dispose());

  const res = await service.methods.status({}, { signal: new AbortController().signal });
  assert.equal(res.ok, true);
  assert.equal(res.plan, "Pro");
  assert.equal(res.providers.length, 1);
  assert.equal(res.providers[0].id, "codex");
  assert.equal(res.providers[0].icon, "openai");
  assert.deepEqual(res.providers[0].items.map((i) => [i.label, i.remaining]), [["5 小时", 75], ["每周", 60]]);

  // 仅启用非 Codex Provider 时平稳降级，不报错
  const noCodexDir = await makeTempDir(t, "t3-quota-nocodex-");
  await writeFile(join(noCodexDir, "settings.json"), JSON.stringify({
    providerInstances: {
      antigravity: { driver: "antigravity", enabled: true, usageAccess: "allowed" }
    }
  }));
  const fallbackService = createT3CodeQuotaService({
    dataDir: noCodexDir,
    resolveCliImpl: () => null
  });
  t.after(() => fallbackService.dispose());
  const fallbackRes = await fallbackService.methods.status({}, {});
  assert.equal(fallbackRes.ok, true);
  assert.deepEqual(fallbackRes.providers, []);
  assert.ok(fallbackRes.notes?.length > 0);
});

test("CLI t3code [--restart] 参数解析与 openT3Code 温和重启流程", async () => {
  assert.equal(parseArgs(["t3code"]).command, "t3code");
  assert.equal(parseArgs(["t3code", "--restart"]).restart, true);

  const cliCalls = [];
  await runCli(["t3code", "--restart"], {
    openT3CodeImpl: async (opts) => {
      cliCalls.push(opts);
      return { launched: true, port: 9666, restarted: true };
    }
  });
  assert.equal(cliCalls.length, 1);
  assert.equal(cliCalls[0].restart, true);

  // 未传 restart 且正在运行时不强杀、不重启
  const needs = await openT3Code({
    platform: "darwin",
    appPath: DEFAULT_T3_CODE_NIGHTLY_APP,
    snapshot: async () => [{ pid: 500, port: null, address: null, loopback: true, proxyPort: null }]
  });
  assert.deepEqual(needs, { launched: false, reason: "needs-restart", pid: 500 });

  // 传 restart 时先温和退出再以调试端口+代理打开
  let running = [{ pid: 500, port: null, address: null, loopback: true, proxyPort: null }];
  const execCalls = [];
  const launched = await openT3Code({
    platform: "darwin",
    restart: true,
    appPath: DEFAULT_T3_CODE_NIGHTLY_APP,
    snapshot: async () => running,
    reservePort: async () => 9667,
    configStore: { loadV2: async () => ({ launch: { proxy: { enabled: true, port: 7890 } } }) },
    execFileImpl: async (file, args, options) => {
      execCalls.push({ file, args, options });
      if (file === "/usr/bin/osascript") running = [];
      return { stdout: "", stderr: "" };
    },
    env: { PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1" },
    sleepImpl: async () => {}
  });
  assert.deepEqual(launched, { launched: true, port: 9667, restarted: true, proxyPort: 7890 });
  assert.equal(execCalls[0].file, "/usr/bin/osascript");
  assert.equal(execCalls[1].file, "/usr/bin/open");
  assert.ok(execCalls[1].args.includes("--remote-debugging-port=9667"));
  assert.ok(execCalls[1].args.includes("--proxy-server=http://127.0.0.1:7890"));
  assert.equal(execCalls[1].options?.env?.ELECTRON_RUN_AS_NODE, undefined);

  // Windows 路径同样优雅 CloseMainWindow + detached spawn
  let winRunning = [{ pid: 601, port: null, address: null, loopback: true, proxyPort: null }];
  const winSpawns = [];
  const winLaunched = await openT3Code({
    platform: "win32",
    restart: true,
    appPath: "C:\\T3Code\\T3 Code.exe",
    snapshot: async () => winRunning,
    reservePort: async () => 9668,
    env: { PATH: "C:\\Windows", ELECTRON_RUN_AS_NODE: "1" },
    execFileImpl: async () => { winRunning = []; return { stdout: "" }; },
    spawnImpl: (file, args, options) => {
      winSpawns.push({ file, args, options });
      const child = new EventEmitter();
      child.unref = () => {};
      return child;
    },
    sleepImpl: async () => {}
  });
  assert.deepEqual(winLaunched, { launched: true, port: 9668, restarted: true });
  assert.equal(winSpawns[0].file, "C:\\T3Code\\T3 Code.exe");
  assert.equal(winSpawns[0].options?.env?.ELECTRON_RUN_AS_NODE, undefined);
});

test("createCardRuntime({ host: t3-code 渲染端宿主 }) 按能力矩阵挂载 5 张内置卡", async () => {
  class FakeEl extends EventTarget {
    constructor(tag, doc) {
      super();
      this.tagName = tag.toUpperCase();
      this.ownerDocument = doc;
      this.children = [];
      this.dataset = {};
      this.attributes = new Map();
      this.classList = { contains: () => false };
      this.style = {
        _m: new Map(),
        setProperty(k, v) { this._m.set(k, String(v)); },
        getPropertyValue(k) { return this._m.get(k) ?? ""; },
        getPropertyPriority() { return ""; },
        removeProperty(k) { this._m.delete(k); }
      };
      this.hidden = false;
    }
    set innerHTML(v) { this._html = String(v); }
    get innerHTML() { return this._html ?? ""; }
    set textContent(v) { this._text = String(v); this.replaceChildren(); }
    get textContent() { return (this._text ?? "") + this.children.map((c) => c.textContent).join(""); }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    removeAttribute(k) { this.attributes.delete(k); }
    hasAttribute(k) { return this.attributes.has(k); }
    append(...nodes) { for (const n of nodes) this.insertBefore(n, null); }
    insertBefore(child, anchor) {
      if (child.parentNode) child.remove();
      const idx = anchor ? this.children.indexOf(anchor) : this.children.length;
      this.children.splice(idx < 0 ? this.children.length : idx, 0, child);
      child.parentNode = this;
      return child;
    }
    replaceChildren(...nodes) {
      for (const c of [...this.children]) c.remove();
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    get parentElement() { return this.parentNode ?? null; }
    get nextSibling() { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1] ?? null; }
    get isConnected() { return this === this.ownerDocument.documentElement || this === this.ownerDocument.body || Boolean(this.parentNode?.isConnected || this.host?.isConnected); }
    contains(other) { return this === other || this.children.some((c) => c.contains(other)); }
    getRootNode() { return this.ownerDocument; }
    focus() { this.ownerDocument.activeElement = this; }
    querySelector(sel) {
      if (sel === "button") {
        const b = new FakeEl("button", this.ownerDocument);
        this.append(b);
        return b;
      }
      return null;
    }
    querySelectorAll() { return []; }
    attachShadow() {
      this.shadowRoot = new FakeEl("#shadow-root", this.ownerDocument);
      this.shadowRoot.host = this;
      return this.shadowRoot;
    }
  }

  const win = {
    innerWidth: 1200,
    innerHeight: 800,
    location: { pathname: "/threads/local/019c8e12-3456-7890-abcd-ef0123456789" },
    history: { state: { __TSR_index: 0 }, pushState() {} },
    navigator: { platform: "MacIntel" },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => "", colorScheme: "light", fontFamily: "sans-serif" })
  };
  const doc = {
    defaultView: win,
    visibilityState: "visible",
    title: "Test - T3 Code",
    createElement(tag) { return new FakeEl(tag, this); },
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => []
  };
  doc.documentElement = doc.createElement("html");
  doc.body = doc.createElement("body");
  doc.documentElement.append(doc.body);
  doc.activeElement = doc.body;

  const mounted = new Map();
  const renderers = Object.fromEntries(CARD_MANIFESTS.map((m) => [m.id, {
    mount(ctx) {
      mounted.set(m.id, {
        hasRpc: Boolean(ctx.rpc),
        hasThreads: Boolean(ctx.threads),
        hostId: ctx.host?.id ?? null,
        hasHostQuota: typeof ctx.host?.quota === "function"
      });
      return {};
    }
  }]));
  const backend = { getItem: () => null, setItem() {} };
  const runtime = createCardRuntime({
    host: requireRendererHost("t3-code"),
    manifests: CARD_MANIFESTS,
    renderers,
    config: {
      enabled: true,
      cards: Object.fromEntries(CARD_MANIFESTS.map((m) => [m.id, { enabled: true, settings: {} }]))
    },
    shellFactory: () => createCardShell({ document: doc }),
    rpcClient: createRpcClient({ binding: null }),
    localStorage: backend,
    sessionStorage: backend
  });
  runtime.setOpen(true);
  await turn();

  assert.deepEqual([...mounted.keys()].sort(), ["emby", "hongguo", "proxy", "tasks", "usage"]);
  assert.equal(mounted.get("tasks").hasThreads, true);
  assert.equal(mounted.get("tasks").hasRpc, true);
  assert.equal(mounted.get("usage").hostId, "t3-code");
  assert.equal(mounted.get("usage").hasHostQuota, false, "T3 Code 额度走后台 RPC 归一化");
  assert.equal(mounted.get("proxy").hasRpc, true);
  assert.equal(runtime.isPlaced(), true);
  assert.equal(runtime.getPlacement(), "standalone-button");
  await runtime.dispose();
  assert.equal(runtime.isMounted(), false);
});

test("T3CodeSessions [P1-3]：preparing / waiting / 各类交互条目 asking / interrupted 归入 stopped", async (t) => {
  const dir = await makeTempDir(t, "t3-status-p1-3-");
  const dbPath = join(dir, "statev2.sqlite");
  const nowMs = Date.parse("2026-12-15T12:00:00.000Z");
  createT3FixtureDb(dbPath, { nowMs });

  const iso = (offsetMs) => new Date(nowMs + offsetMs).toISOString();
  const db = new DatabaseSync(dbPath);
  const addThread = (id, title) => db.prepare(`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json)
    VALUES (?, 'proj-1', ?, 'codex', 'full-access', 'default', NULL, ?, ?, NULL, NULL, '{}')`)
    .run(id, title, iso(-30_000), iso(-2_000));
  const addRun = (runId, threadId, ordinal, status) => db.prepare(`INSERT INTO orchestration_v2_projection_runs
    (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
    VALUES (?, ?, ?, 'codex', NULL, ?, ?, ?, '{}')`)
    .run(runId, threadId, ordinal, status, iso(-20_000), status === "interrupted" ? iso(-2_000) : null);
  const addItem = (itemId, threadId, runId, ordinal, type, status, payload = {}) => db.prepare(`INSERT INTO orchestration_v2_projection_turn_items
    (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, ordinal, type, status, updated_at, payload_json)
    VALUES (?, ?, ?, 'n1', NULL, NULL, NULL, ?, ?, ?, ?, ?)`)
    .run(itemId, threadId, runId, ordinal, type, status, iso(-2_000), JSON.stringify(payload));

  const prepId = "019c8e12-1111-1111-1111-000000000001";
  const waitRunId = "019c8e12-1111-1111-1111-000000000002";
  const approvalId = "019c8e12-1111-1111-1111-000000000003";
  const userInputId = "019c8e12-1111-1111-1111-000000000004";
  const linkReqId = "019c8e12-1111-1111-1111-000000000005";
  const interruptedId = "019c8e12-1111-1111-1111-000000000006";

  addThread(prepId, "准备中");
  addRun("r-prep", prepId, 1, "preparing");

  addThread(waitRunId, "run waiting");
  addRun("r-wait", waitRunId, 1, "waiting");

  addThread(approvalId, "审批请求");
  addRun("r-app", approvalId, 1, "running");
  addItem("i-app", approvalId, "r-app", 1, "approval_request", "waiting", { reason: "允许执行 rm" });

  addThread(userInputId, "用户输入请求");
  addRun("r-ui", userInputId, 1, "running");
  addItem("i-ui", userInputId, "r-ui", 1, "user_input_request", "pending", { question: "选哪个方案？" });

  addThread(linkReqId, "链接请求");
  addRun("r-link", linkReqId, 1, "running");
  addItem("i-link", linkReqId, "r-link", 1, "link_request", "in_progress", { title: "绑定远端环境" });

  addThread(interruptedId, "已中断");
  addRun("r-int", interruptedId, 1, "interrupted");

  db.close();

  const sessions = new T3CodeSessions({ dbPath, now: () => nowMs });
  assert.equal((await sessions.status(prepId)).status, "running");
  assert.equal((await sessions.status(waitRunId)).status, "asking");
  assert.equal((await sessions.trace(waitRunId)).turns[0].asking, true);

  const stApproval = await sessions.status(approvalId);
  assert.equal(stApproval.status, "asking");
  assert.match(stApproval.summary, /允许执行 rm/);

  const stUserInput = await sessions.status(userInputId);
  assert.equal(stUserInput.status, "asking");
  assert.match(stUserInput.summary, /选哪个方案/);

  const stLink = await sessions.status(linkReqId);
  assert.equal(stLink.status, "asking");
  assert.match(stLink.summary, /绑定远端环境/);

  assert.equal((await sessions.status(interruptedId)).status, "stopped");
  assert.equal((await sessions.trace(interruptedId)).turns[0].status, "stopped");
});

test("T3CodeSessions [P1-4]：按最新 run.ordinal 选取计划，不展示旧 run 遗留的 active 计划", async (t) => {
  const dir = await makeTempDir(t, "t3-plan-p1-4-");
  const dbPath = join(dir, "statev2.sqlite");
  const nowMs = Date.parse("2026-12-15T12:00:00.000Z");
  createT3FixtureDb(dbPath, { nowMs });

  const iso = (offsetMs) => new Date(nowMs + offsetMs).toISOString();
  const db = new DatabaseSync(dbPath);
  const twoRunsId = "019c8e12-2222-2222-2222-000000000001";
  const stalePlanId = "019c8e12-2222-2222-2222-000000000002";

  for (const [id, title] of [[twoRunsId, "两轮计划"], [stalePlanId, "旧计划被覆盖"]]) {
    db.prepare(`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json)
      VALUES (?, 'proj-1', ?, 'codex', 'full-access', 'default', NULL, ?, ?, NULL, NULL, '{}')`)
      .run(id, title, iso(-50_000), iso(-1_000));
  }

  const insertRun = db.prepare(`INSERT INTO orchestration_v2_projection_runs
    (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
    VALUES (?, ?, ?, 'codex', NULL, ?, ?, ?, '{}')`);
  insertRun.run("r-old", twoRunsId, 1, "completed", iso(-40_000), iso(-30_000));
  insertRun.run("r-new", twoRunsId, 2, "completed", iso(-20_000), iso(-1_000));

  const insertPlan = db.prepare(`INSERT INTO orchestration_v2_projection_plans
    (plan_id, thread_id, run_id, node_id, kind, status, payload_json)
    VALUES (?, ?, ?, 'n1', 'todo_list', ?, ?)`);
  // 第 1 次 run 的旧计划保持 status='active' 且 4/6
  insertPlan.run("p-old", twoRunsId, "r-old", "active", JSON.stringify({
    steps: [1, 2, 3, 4, 5, 6].map((n) => ({ text: `old-${n}`, status: n <= 4 ? "completed" : "pending" }))
  }));
  // 第 2 次 run 的新计划 status='completed' 且 6/6
  insertPlan.run("p-new", twoRunsId, "r-new", "completed", JSON.stringify({
    steps: [1, 2, 3, 4, 5, 6].map((n) => ({ text: `new-${n}`, status: "completed" }))
  }));

  // 旧 run 有未收尾 active 计划，新 run 无计划 -> 不应展示已被覆盖的旧计划
  insertRun.run("rs-old", stalePlanId, 1, "completed", iso(-40_000), iso(-30_000));
  insertRun.run("rs-new", stalePlanId, 2, "completed", iso(-20_000), iso(-1_000));
  insertPlan.run("ps-old", stalePlanId, "rs-old", "active", JSON.stringify({
    steps: [{ text: "stale-step", status: "in_progress" }]
  }));
  db.close();

  const sessions = new T3CodeSessions({ dbPath, now: () => nowMs });
  const latestPlan = await sessions.plan(twoRunsId);
  assert.equal(latestPlan.planId, "p-new");
  assert.equal(latestPlan.steps.length, 6);
  assert.equal(latestPlan.steps.filter((s) => s.status === "completed").length, 6, "应返回第 2 次 run 的 6/6 计划");
  assert.equal(await sessions.plan(stalePlanId), null, "早已被更新 run 覆盖的旧计划不应展示");
});

test("T3CodeSessions [P1-5 & P2-3]：无关线程写入不触发指纹变化、缓存命中零 SQL、批量查询合并与超大 payload_json 安全解析", async (t) => {
  const dir = await makeTempDir(t, "t3-perf-p1-5-");
  const dbPath = join(dir, "statev2.sqlite");
  const nowMs = Date.parse("2026-12-15T12:00:00.000Z");
  const ids = createT3FixtureDb(dbPath, { nowMs });

  const iso = (offsetMs) => new Date(nowMs + offsetMs).toISOString();
  const hugeId = "019c8e12-3333-3333-3333-000000000001";
  const unrelatedId = "019c8e12-3333-3333-3333-000000000002";
  const db = new DatabaseSync(dbPath);
  db.prepare(`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json)
    VALUES (?, 'proj-1', '大输出线程', 'codex', 'full-access', 'default', NULL, ?, ?, NULL, NULL, ?)`)
    .run(hugeId, iso(-30_000), iso(-2_000), JSON.stringify({ modelSelection: { model: "gpt-5.4" }, hugeBlob: "x".repeat(500_000) }));
  db.prepare(`INSERT INTO orchestration_v2_projection_runs
    (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
    VALUES ('r-huge', ?, 1, 'codex', NULL, 'completed', ?, ?, '{}')`)
    .run(hugeId, iso(-20_000), iso(-1_000));
  // 插入含 > 2MB 命令输出的 turn_item 与带尾部提问的长回复
  db.prepare(`INSERT INTO orchestration_v2_projection_turn_items
    (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, ordinal, type, status, updated_at, payload_json)
    VALUES ('i-huge-cmd', ?, 'r-huge', 'n1', NULL, NULL, NULL, 1, 'command_execution', 'completed', ?, ?)`)
    .run(hugeId, iso(-10_000), JSON.stringify({ input: "npm test", exitCode: 0, output: "A".repeat(2_200_000) }));
  db.prepare(`INSERT INTO orchestration_v2_projection_turn_items
    (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, parent_item_id, ordinal, type, status, updated_at, payload_json)
    VALUES ('i-huge-msg', ?, 'r-huge', 'n1', NULL, NULL, NULL, 2, 'assistant_message', 'completed', ?, ?)`)
    .run(hugeId, iso(-1_000), JSON.stringify({ text: `首行摘要\n${"B".repeat(50_000)}\n需要我现在合并吗？` }));

  db.prepare(`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json)
    VALUES (?, 'proj-1', '无关线程', 'codex', 'full-access', 'default', NULL, ?, ?, NULL, NULL, '{}')`)
    .run(unrelatedId, iso(-30_000), iso(-5_000));
  db.close();

  const queries = [];
  const sessions = new T3CodeSessions({
    dbPath,
    now: () => nowMs,
    query: async (targetPath, sql) => {
      queries.push(sql);
      const { querySqlite } = await import("../src/sqlite.mjs");
      return querySqlite(targetPath, sql);
    }
  });

  // 1. 首次 fingerprint 走 1 条 SQL；未变化时再次调用走 stat 缓存（0 SQL）
  const fp1 = await sessions.fingerprint([ids.mainId, ids.runningId]);
  const qAfterFirstFp = queries.length;
  assert.equal(qAfterFirstFp, 1, "fingerprint 首次只需 1 条轻量化 SQL");
  const fp1Cached = await sessions.fingerprint([ids.mainId, ids.runningId]);
  assert.equal(fp1Cached, fp1);
  assert.equal(queries.length, qAfterFirstFp, "db+wal 未变时 fingerprint 应零 SQL 返回");

  // 2. 更新无关线程（产生 WAL 写入）后，目标线程集合的 fingerprint 保持不变
  const dbUnrelated = new DatabaseSync(dbPath);
  dbUnrelated.prepare("UPDATE orchestration_v2_projection_threads SET title = ?, updated_at = ? WHERE thread_id = ?")
    .run("无关线程已改名", iso(-100), unrelatedId);
  dbUnrelated.close();
  const fpAfterUnrelated = await sessions.fingerprint([ids.mainId, ids.runningId]);
  assert.equal(fpAfterUnrelated, fp1, "无关线程写入不应改变受关注线程的 fingerprint");

  // 3. 并发刷新 4 个线程的 status + plan 应合并为常数条 SQL（而非 3*N + 2 = 14 条）
  queries.length = 0;
  const targetIds = [ids.mainId, ids.runningId, ids.askingId, hugeId];
  const statuses = await Promise.all(targetIds.map((id) => sessions.status(id)));
  const plans = await Promise.all(targetIds.map((id) => sessions.plan(id)));
  assert.ok(queries.length <= 6, `并发刷新 4 个线程的 status+plan 应合并为常数条 SQL，实际 ${queries.length}`);
  assert.equal(statuses[0].status, "idle");
  assert.equal(statuses[1].status, "running");
  assert.equal(statuses[2].status, "asking");
  assert.equal(statuses[3].status, "asking", "超长回复尾部的提问应被 text_tail 正确识别");
  assert.match(statuses[3].summary, /需要我现在合并吗/);
  assert.ok(plans[0]);

  // 同一 dbStamp 下再次查 status/plan 命中缓存，零 SQL
  const qBeforeHit = queries.length;
  await Promise.all(targetIds.map((id) => sessions.status(id)));
  await Promise.all(targetIds.map((id) => sessions.plan(id)));
  assert.equal(queries.length, qBeforeHit, "同 dbStamp 二次读取 status/plan 应命中缓存零 SQL");

  // 4. 大 payload_json 的 trace 正常解析，且 SQL 未直接拉取裸 payload_json
  const hugeTrace = await sessions.trace(hugeId);
  assert.equal(hugeTrace.model, "gpt-5.4");
  assert.equal(hugeTrace.turns.length, 1);
  assert.equal(hugeTrace.turns[0].asking, true);
  assert.ok(hugeTrace.turns[0].segments.some((s) => s.lane === "shell" && s.label.includes("npm test")));
  assert.ok(queries.every((sql) => !/,\s*payload_json\b/.test(sql)), "所有 SQL 均应通过 json_extract 提取字段，不直接拉整列 payload_json");
});

test("createT3CodeThreads [P0-1 & P2-2]：真实 li[data-thread-item] 解析、首冒号切分、干扰项过滤与 has() 精确判定", async () => {
  const threadA = "019c8e12-3456-7890-abcd-ef0123456789";
  const threadColon = "thread:delegated-task:019c8e12-3456-7890-abcd-ef0123456789";
  const missingId = "019c8e12-9999-9999-9999-999999999999";

  function makeNode(tag, attrs = {}, children = [], text = "") {
    const map = new Map(Object.entries(attrs));
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      children,
      parentElement: null,
      textContent: text,
      isConnected: true,
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      getAttribute: (k) => map.get(k) ?? null,
      setAttribute: (k, v) => map.set(k, String(v)),
      removeAttribute: (k) => map.delete(k),
      hasAttribute: (k) => map.has(k),
      querySelector(sel) {
        const all = (n) => n.children.flatMap((c) => [c, ...all(c)]);
        if (sel === "[data-sidebar-row]") return all(this).find((c) => c.hasAttribute("data-sidebar-row")) ?? null;
        if (sel.includes("truncate")) return all(this).find((c) => c.getAttribute("class")?.includes("truncate")) ?? null;
        return null;
      },
      querySelectorAll: () => [],
      closest(sel) {
        for (let cur = this; cur; cur = cur.parentElement) {
          if (sel === "li[data-thread-item]" && cur.tagName === "LI" && cur.hasAttribute("data-thread-item")) return cur;
          if (sel === "[data-project-id]" && cur.hasAttribute("data-project-id")) return cur;
        }
        return null;
      },
      click() { this.clicked = true; }
    };
    for (const c of children) c.parentElement = node;
    return node;
  }

  const rowA = makeNode("div", { role: "button", "data-sidebar-row": `local:${threadA}`, "aria-current": "page" }, [
    makeNode("span", { class: "truncate" }, [], "主线程")
  ]);
  const liA = makeNode("li", { "data-thread-item": `local:${threadA}`, "data-project-id": "proj-1" }, [rowA]);

  const rowColon = makeNode("div", { role: "button", "data-sidebar-row": `local:${threadColon}` }, [
    makeNode("span", { class: "truncate" }, [], "带冒号子代理")
  ]);
  const liColon = makeNode("li", { "data-thread-item": `local:${threadColon}`, "data-project-id": "proj-1" }, [rowColon]);

  const liMore = makeNode("li", { "data-thread-item": "settled:more" }, [
    makeNode("div", { role: "button", "data-sidebar-row": "settled:more" }, [], "Show more")
  ]);
  const groupRow = makeNode("div", { role: "button", "data-sidebar-row": "project:proj-1" }, [], "Project Header");
  const projMoreRow = makeNode("div", { role: "button", "data-sidebar-row": "local:proj-1:more" }, [], "More");

  const pushed = [];
  const win = {
    location: { pathname: "/" },
    history: {
      state: { __TSR_index: 0 },
      pushState(state, _title, url) {
        this.state = state;
        win.location.pathname = url;
        pushed.push(url);
      }
    },
    PopStateEvent: class PopStateEvent extends Event {
      constructor(type, init = {}) { super(type); this.state = init.state; }
    },
    dispatchEvent() {},
    addEventListener() {},
    removeEventListener() {},
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    getComputedStyle: () => ({ paddingLeft: "18px" })
  };
  const doc = {
    defaultView: win,
    title: "T3 Code",
    head: { append() {} },
    documentElement: { append() {} },
    createElement: (tag) => makeNode(tag),
    getElementById: () => null,
    querySelector(sel) {
      if (sel.includes('aria-current="page"')) return rowA;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "li[data-thread-item]") return [liA, liColon, liMore];
      return [];
    }
  };

  const threads = createT3CodeThreads({ document: doc });
  // 首页 `/` 下仍可通过真实侧栏项识别存在性与标题
  assert.equal(threads.has(threadA), true);
  assert.equal(threads.has(threadColon), true);
  assert.equal(threads.has(missingId), false, "未渲染且非当前路由的合法 ID 应返回 false");
  assert.equal(threads.has("settled:more"), false);
  assert.equal(threads.title(threadColon), "带冒号子代理");

  // 标记只作用于真实线程行，不误伤分组行与 :more 项
  threads.setMarks([{ id: threadA, color: 0 }, { id: threadColon, color: 3 }]);
  assert.equal(rowA.getAttribute("data-agent-companion-task"), "0");
  assert.equal(rowColon.getAttribute("data-agent-companion-task"), "3");
  assert.equal(groupRow.getAttribute("data-agent-companion-task"), null);
  assert.equal(projMoreRow.getAttribute("data-agent-companion-task"), null);
  assert.equal(liMore.children[0].getAttribute("data-agent-companion-task"), null);

  // 首页 `/` 点击看板任务可拿到侧栏拆出的 envId=local 并正确保留含 `:` 的完整 threadId
  const res = await threads.reveal(threadColon);
  assert.deepEqual(res, { ok: true });
  assert.equal(pushed[0], `/threads/local/${encodeURIComponent(threadColon)}`);
  assert.equal(threads.current().id, threadColon);
  threads.dispose();
});
