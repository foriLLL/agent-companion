import { DatabaseSync } from "node:sqlite";

// T3 Code statev2.sqlite 的最小真实 schema 与一组覆盖各种状态的线程（t3-code-adapter / session-source-conformance 共用）。
export function createT3FixtureDb(dbPath, { nowMs = Date.parse("2026-12-15T12:00:00.000Z") } = {}) {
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
