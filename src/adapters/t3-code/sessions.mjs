import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { isSafeSessionId } from "../../core/host-contract.mjs";
import { querySqlite } from "../../sqlite.mjs";
import { STALLED_AFTER_MS, endsWithQuestion, firstLine } from "../shared/sessions/text.mjs";

export { querySqlite };

// 只读 T3 Code 本机 SQLite（~/.t3/userdata/statev2.sqlite），实现统一 SessionSource 契约。
// 绝不读取 ~/.t3/userdata/secrets/，绝不写入数据库。

const MAX_TRACE_TURNS = 6;
const MAX_TURN_NOTES = 20;
const MAX_FINGERPRINT_CACHE = 64;
const DAY_MS = 86_400_000;
const RUNNING_STATUSES = new Set(["running", "in_progress", "queued", "pending", "active", "starting", "preparing", "waiting"]);
const STOPPED_STATUSES = new Set(["cancelled", "canceled", "stopped", "aborted", "interrupted"]);
const FAILED_STATUSES = new Set(["failed", "error"]);
const WAITING_ITEM_TYPES = new Set(["approval_request", "user_input_request", "secret_request", "link_request", "question"]);
const WAITING_ITEM_STATUSES = new Set(["waiting", "pending", "running", "in_progress"]);

export function defaultT3CodeDataDir({ env = process.env, home = homedir() } = {}) {
  const custom = env.AGENT_COMPANION_T3_DATA_DIR;
  return custom && isAbsolute(custom) ? custom : join(home, ".t3", "userdata");
}

function safeJsonParse(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseTime(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value.includes("T") ? value : value.replace(" ", "T"));
  return Number.isFinite(ms) ? ms : null;
}

function sqlQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function isMissingSchemaError(error) {
  return /no such table|no such column/i.test(String(error?.stderr ?? error?.message ?? error));
}

async function fileStamp(filePath) {
  try {
    const info = await stat(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return "-";
  }
}

const clip = (text, limit = 120) => firstLine(typeof text === "string" ? text : "", limit);

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function pathLabel(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const cleaned = value.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return basename(cleaned) || cleaned;
}

export function t3ToolLane(type, payload = {}) {
  const kind = String(type ?? "").toLowerCase();
  if (kind === "reasoning" || kind === "assistant_message") return "model";
  if (kind === "command_execution") return "shell";
  if (kind === "file_change") return "edit";
  if (kind === "subagent") return "agent";
  if (WAITING_ITEM_TYPES.has(kind)) return "you";
  if (kind === "dynamic_tool") {
    const name = String(payload?.toolName ?? payload?.name ?? payload?.title ?? "").toLowerCase();
    if (/(?:ask_question|request_user_input|request_secret|approval|confirm)/.test(name)) return "you";
    if (/(?:run_command|exec_command|shell|terminal|bash|command)/.test(name)) return "shell";
    if (/(?:edit|write|replace|patch|delete_file|create_file)/.test(name)) return "edit";
    if (/(?:subagent|delegate|agent|spawn_agent|send_message|swarm)/.test(name)) return "agent";
    return "other";
  }
  return "other";
}

export function describeT3TurnItem(type, payload = {}) {
  const kind = String(type ?? "").toLowerCase();
  // 推理内容只用于模型自己思考，不进活动标签与 Trace（与 Codex / Antigravity 一致）。
  if (kind === "reasoning") return "思考";
  if (kind === "assistant_message") return clip(payload?.text, 80) || "回复";
  if (kind === "command_execution") {
    const cmd = clip(typeof payload?.input === "string" ? payload.input : payload?.title, 70);
    return cmd ? `运行 ${cmd}` : "运行命令";
  }
  if (kind === "file_change") {
    const file = pathLabel(payload?.fileName ?? payload?.path ?? payload?.title);
    return file ? `修改 ${file}` : "修改文件";
  }
  if (kind === "subagent") {
    const label = clip(payload?.title ?? payload?.role ?? payload?.prompt, 60);
    return label ? `子代理 · ${label}` : "派出子代理";
  }
  if (kind === "secret_request") {
    const label = clip(payload?.label ?? payload?.reason ?? payload?.title, 60);
    return label ? `等待输入 · ${label}` : "等你提供凭证";
  }
  if (WAITING_ITEM_TYPES.has(kind)) {
    return clip(payload?.title ?? payload?.question ?? payload?.reason ?? payload?.label, 60) || "等你处理";
  }
  if (kind === "file_search") {
    const pattern = clip(payload?.pattern ?? payload?.title, 60);
    return pattern ? `搜索 ${pattern}` : "搜索文件";
  }
  if (kind === "web_search") {
    const query = clip(payload?.query ?? payload?.title, 60);
    return query ? `查网页 · ${query}` : "查网页";
  }
  if (kind === "todo_list") return "更新计划";
  if (kind === "dynamic_tool") {
    const name = String(payload?.toolName ?? payload?.name ?? "").trim();
    const title = clip(payload?.title, 60);
    if (title) return title;
    return name ? `调用 ${name}` : "调用工具";
  }
  if (kind === "error") return clip(payload?.message ?? payload?.summary ?? payload?.title, 80) || "执行出错";
  if (kind === "notification") return clip(payload?.summary ?? payload?.title, 80) || "系统通知";
  return clip(payload?.title ?? payload?.summary, 80) || `调用 ${kind || "工具"}`;
}

function normalizePlanStatus(raw) {
  const value = String(raw ?? "").toLowerCase();
  if (value === "completed" || value === "done") return "completed";
  if (value === "running" || value === "in_progress" || value === "active") return "in_progress";
  return "pending";
}

function extractPlanSteps(rawStepsOrPayload) {
  const rawSteps = Array.isArray(rawStepsOrPayload)
    ? rawStepsOrPayload
    : Array.isArray(rawStepsOrPayload?.steps)
      ? rawStepsOrPayload.steps
      : Array.isArray(rawStepsOrPayload?.items)
        ? rawStepsOrPayload.items
        : [];
  const steps = [];
  for (const raw of rawSteps) {
    if (!raw || typeof raw !== "object") continue;
    const text = String(raw.text ?? raw.step ?? raw.title ?? raw.label ?? "").trim();
    if (!text) continue;
    const status = normalizePlanStatus(raw.status);
    const start = parseTime(raw.startedAt ?? raw.start ?? raw.durationAnchorAt);
    const end = parseTime(raw.completedAt ?? raw.end)
      ?? (start !== null && Number.isFinite(raw.durationMs) && raw.durationMs > 0 && status === "completed"
        ? start + raw.durationMs
        : null);
    steps.push({
      text,
      status,
      ...(start !== null ? { start } : {}),
      ...(end !== null ? { end } : {})
    });
  }
  return steps;
}

function jx(col, path) {
  return `CASE WHEN json_valid(${col}) THEN json_extract(${col}, '${path}') ELSE NULL END`;
}

function jxText(col, path, limit = 200) {
  return `CASE WHEN json_valid(${col}) AND json_type(${col}, '${path}') = 'text' THEN substr(json_extract(${col}, '${path}'), 1, ${limit}) ELSE NULL END`;
}

// 全程在 SQL 层通过 json_extract 仅提取轻量字段，绝不把可能包含大段命令输出/diff 的整块 payload_json 拉出子进程。
const THREADS_SQL = `SELECT thread_id, project_id, title, default_provider, created_at, updated_at, archived_at, deleted_at,
    ${jxText("payload_json", "$.title", 200)} AS payload_title,
    ${jxText("payload_json", "$.projectId", 240)} AS payload_project_id,
    ${jxText("payload_json", "$.modelSelection.model", 160)} AS model,
    ${jx("payload_json", "$.createdAt")} AS payload_created_at,
    ${jx("payload_json", "$.updatedAt")} AS payload_updated_at,
    ${jx("payload_json", "$.archivedAt")} AS payload_archived_at,
    ${jx("payload_json", "$.deletedAt")} AS payload_deleted_at,
    ${jxText("payload_json", "$.lineage.relationshipToParent", 64)} AS lineage_rel,
    ${jxText("payload_json", "$.relationshipToParent", 64)} AS payload_rel,
    ${jx("payload_json", "$.lineage.sideChat")} AS lineage_side_chat,
    ${jx("payload_json", "$.sideChat")} AS payload_side_chat,
    ${jx("payload_json", "$.lineage.workflowStep")} AS lineage_workflow_step,
    CASE WHEN json_valid(payload_json) AND json_type(payload_json, '$.delegatedFrom') = 'object' THEN 1 ELSE 0 END AS delegated_from,
    ${jxText("payload_json", "$.handoff.state", 64)} AS handoff_state
  FROM orchestration_v2_projection_threads`;

const PROJECTS_SQL = `SELECT project_id, title, workspace_root, deleted_at
  FROM projection_projects`;

const RUNS_SELECT = `SELECT run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at,
    ${jx("payload_json", "$.requestedAt")} AS payload_requested_at,
    ${jx("payload_json", "$.workStartedAt")} AS work_started_at,
    ${jx("payload_json", "$.startedAt")} AS started_at,
    ${jx("payload_json", "$.completedAt")} AS payload_completed_at,
    ${jxText("payload_json", "$.modelSelection.model", 160)} AS model
  FROM orchestration_v2_projection_runs`;

const TURN_ITEMS_SELECT = `SELECT turn_item_id, thread_id, run_id, node_id, parent_item_id, ordinal, type, status, updated_at,
    ${jx("payload_json", "$.startedAt")} AS payload_started_at,
    ${jx("payload_json", "$.completedAt")} AS payload_completed_at,
    ${jx("payload_json", "$.updatedAt")} AS payload_updated_at,
    ${jxText("payload_json", "$.phase", 64)} AS payload_phase,
    ${jx("payload_json", "$.exitCode")} AS payload_exit_code,
    ${jxText("payload_json", "$.secretStatus", 64)} AS payload_secret_status,
    ${jxText("payload_json", "$.toolName", 160)} AS payload_tool_name,
    ${jxText("payload_json", "$.name", 160)} AS payload_name,
    ${jxText("payload_json", "$.title", 200)} AS payload_title,
    ${jxText("payload_json", "$.input", 200)} AS payload_input,
    ${jxText("payload_json", "$.fileName", 240)} AS payload_file_name,
    ${jxText("payload_json", "$.path", 240)} AS payload_path,
    ${jxText("payload_json", "$.pattern", 160)} AS payload_pattern,
    ${jxText("payload_json", "$.query", 160)} AS payload_query,
    ${jxText("payload_json", "$.label", 160)} AS payload_label,
    ${jxText("payload_json", "$.reason", 160)} AS payload_reason,
    ${jxText("payload_json", "$.question", 200)} AS payload_question,
    ${jxText("payload_json", "$.role", 120)} AS payload_role,
    ${jxText("payload_json", "$.prompt", 200)} AS payload_prompt,
    ${jxText("payload_json", "$.message", 200)} AS payload_message,
    ${jxText("payload_json", "$.summary", 200)} AS payload_summary,
    ${jxText("payload_json", "$.subagentId", 240)} AS payload_subagent_id,
    ${jxText("payload_json", "$.childThreadId", 512)} AS payload_child_thread_id,
    ${jxText("payload_json", "$.providerThreadId", 240)} AS payload_provider_thread_id,
    ${jxText("payload_json", "$.driver", 120)} AS payload_driver,
    ${jxText("payload_json", "$.providerInstanceId", 120)} AS payload_provider_instance_id,
    ${jxText("payload_json", "$.text", 240)} AS payload_text_head,
    CASE WHEN json_valid(payload_json) AND json_type(payload_json, '$.text') = 'text' AND length(json_extract(payload_json, '$.text')) > 240
      THEN substr(json_extract(payload_json, '$.text'), -240)
      ELSE NULL END AS payload_text_tail
  FROM orchestration_v2_projection_turn_items`;

const SUBAGENTS_SELECT = `SELECT subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id, child_thread_id, origin, status, started_at, completed_at, updated_at, driver,
    ${jxText("payload_json", "$.driver", 120)} AS payload_driver,
    ${jxText("payload_json", "$.childThreadId", 512)} AS payload_child_thread_id,
    ${jxText("payload_json", "$.providerThreadId", 240)} AS payload_provider_thread_id,
    ${jx("payload_json", "$.startedAt")} AS payload_started_at,
    ${jx("payload_json", "$.completedAt")} AS payload_completed_at,
    ${jx("payload_json", "$.updatedAt")} AS payload_updated_at,
    ${jxText("payload_json", "$.title", 160)} AS payload_title,
    ${jxText("payload_json", "$.prompt", 160)} AS payload_prompt
  FROM orchestration_v2_projection_subagents`;

function mapRunRow(row) {
  return {
    runId: String(row.run_id ?? ""),
    threadId: String(row.thread_id ?? ""),
    ordinal: Number(row.ordinal) || 0,
    provider: nonEmptyString(row.provider),
    status: String(row.status ?? "").toLowerCase(),
    requestedAt: parseTime(row.requested_at) ?? parseTime(row.payload_requested_at),
    startedAt: parseTime(row.work_started_at) ?? parseTime(row.started_at) ?? parseTime(row.requested_at),
    completedAt: parseTime(row.completed_at) ?? parseTime(row.payload_completed_at),
    model: nonEmptyString(row.model)
  };
}

function mapTurnItemRow(row) {
  const textHead = nonEmptyString(row.payload_text_head);
  const textTail = nonEmptyString(row.payload_text_tail);
  const text = textHead ? (textTail ? `${textHead}\n${textTail}` : textHead) : null;
  const exitCode = typeof row.payload_exit_code === "number" && Number.isInteger(row.payload_exit_code)
    ? row.payload_exit_code
    : null;
  const payload = {
    ...(nonEmptyString(row.payload_phase) ? { phase: row.payload_phase } : {}),
    ...(exitCode !== null ? { exitCode } : {}),
    ...(nonEmptyString(row.payload_secret_status) ? { secretStatus: row.payload_secret_status } : {}),
    ...(nonEmptyString(row.payload_tool_name) ? { toolName: row.payload_tool_name } : {}),
    ...(nonEmptyString(row.payload_name) ? { name: row.payload_name } : {}),
    ...(nonEmptyString(row.payload_title) ? { title: row.payload_title } : {}),
    ...(nonEmptyString(row.payload_input) ? { input: row.payload_input } : {}),
    ...(nonEmptyString(row.payload_file_name) ? { fileName: row.payload_file_name } : {}),
    ...(nonEmptyString(row.payload_path) ? { path: row.payload_path } : {}),
    ...(nonEmptyString(row.payload_pattern) ? { pattern: row.payload_pattern } : {}),
    ...(nonEmptyString(row.payload_query) ? { query: row.payload_query } : {}),
    ...(nonEmptyString(row.payload_label) ? { label: row.payload_label } : {}),
    ...(nonEmptyString(row.payload_reason) ? { reason: row.payload_reason } : {}),
    ...(nonEmptyString(row.payload_question) ? { question: row.payload_question } : {}),
    ...(nonEmptyString(row.payload_role) ? { role: row.payload_role } : {}),
    ...(nonEmptyString(row.payload_prompt) ? { prompt: row.payload_prompt } : {}),
    ...(nonEmptyString(row.payload_message) ? { message: row.payload_message } : {}),
    ...(nonEmptyString(row.payload_summary) ? { summary: row.payload_summary } : {}),
    ...(nonEmptyString(row.payload_subagent_id) ? { subagentId: row.payload_subagent_id } : {}),
    ...(nonEmptyString(row.payload_child_thread_id) ? { childThreadId: row.payload_child_thread_id } : {}),
    ...(nonEmptyString(row.payload_provider_thread_id) ? { providerThreadId: row.payload_provider_thread_id } : {}),
    ...(nonEmptyString(row.payload_driver) ? { driver: row.payload_driver } : {}),
    ...(nonEmptyString(row.payload_provider_instance_id) ? { providerInstanceId: row.payload_provider_instance_id } : {}),
    ...(text !== null ? { text } : {})
  };
  return {
    itemId: String(row.turn_item_id ?? ""),
    threadId: String(row.thread_id ?? ""),
    runId: typeof row.run_id === "string" ? row.run_id : null,
    nodeId: typeof row.node_id === "string" ? row.node_id : null,
    parentItemId: typeof row.parent_item_id === "string" ? row.parent_item_id : null,
    ordinal: Number(row.ordinal) || 0,
    type: String(row.type ?? "").toLowerCase(),
    status: String(row.status ?? "").toLowerCase(),
    startedAt: parseTime(row.payload_started_at),
    completedAt: parseTime(row.payload_completed_at),
    updatedAt: parseTime(row.updated_at) ?? parseTime(row.payload_updated_at),
    payload
  };
}

function mapSubagentRow(row) {
  return {
    subagentId: String(row.subagent_id ?? ""),
    threadId: String(row.thread_id ?? ""),
    runId: typeof row.run_id === "string" ? row.run_id : null,
    parentNodeId: typeof row.parent_node_id === "string" ? row.parent_node_id : null,
    provider: nonEmptyString(row.provider) || nonEmptyString(row.driver) || nonEmptyString(row.payload_driver),
    childThreadId: nonEmptyString(row.child_thread_id) || nonEmptyString(row.payload_child_thread_id),
    providerThreadId: nonEmptyString(row.provider_thread_id) || nonEmptyString(row.payload_provider_thread_id),
    status: String(row.status ?? "").toLowerCase(),
    startedAt: parseTime(row.started_at) ?? parseTime(row.payload_started_at),
    completedAt: parseTime(row.completed_at) ?? parseTime(row.payload_completed_at),
    updatedAt: parseTime(row.updated_at) ?? parseTime(row.payload_updated_at),
    title: clip(nonEmptyString(row.payload_title) ?? nonEmptyString(row.payload_prompt), 60)
  };
}

function mapPlanRow(row) {
  if (!row) return null;
  const runOrdinal = row.run_ordinal === null || row.run_ordinal === undefined ? null : Number(row.run_ordinal);
  const latestRunOrdinal = row.latest_run_ordinal === null || row.latest_run_ordinal === undefined ? null : Number(row.latest_run_ordinal);
  const runStatus = String(row.run_status ?? "").toLowerCase();
  // 只展示最新一次运行或仍在运行中的计划，不展示早已被更新一次 run 覆盖的旧计划。
  if (runOrdinal !== null && latestRunOrdinal !== null && runOrdinal < latestRunOrdinal && !RUNNING_STATUSES.has(runStatus)) {
    return null;
  }
  const stepsRaw = safeJsonParse(row.steps_json);
  const steps = extractPlanSteps(stepsRaw);
  if (!steps.length) return null;
  return {
    planId: String(row.plan_id ?? ""),
    kind: typeof row.kind === "string" ? row.kind : "todo_list",
    status: typeof row.status === "string" ? row.status : "active",
    steps
  };
}

function isWaitingItem(item) {
  if (t3ToolLane(item.type, item.payload) !== "you") return false;
  if (WAITING_ITEM_STATUSES.has(item.status) || RUNNING_STATUSES.has(item.status)) return true;
  if (item.type === "secret_request" && item.payload?.secretStatus === "pending") return true;
  return false;
}

function buildStatusEntry(thread, runs, items) {
  const baseUpdatedAt = thread.updatedAt ?? thread.createdAt ?? null;
  const latestRun = runs.at(-1) ?? null;
  const lastItem = items.at(-1) ?? null;
  const latestTimestamp = Math.max(
    ...[baseUpdatedAt, latestRun?.completedAt, latestRun?.startedAt, lastItem?.updatedAt].filter(Number.isFinite)
  );
  const updatedAt = Number.isFinite(latestTimestamp) ? latestTimestamp : baseUpdatedAt;

  // 正在等待用户操作（审批、提问、密钥、关联确认）的未完成条目
  const waitingItem = items.findLast(isWaitingItem);
  if (waitingItem) {
    const waitAt = waitingItem.updatedAt ?? waitingItem.startedAt ?? updatedAt;
    return {
      isRunning: false,
      result: {
        status: "asking",
        updatedAt,
        turnAt: waitAt,
        activity: "在等你处理",
        summary: describeT3TurnItem(waitingItem.type, waitingItem.payload)
      }
    };
  }

  // 最新 run 本身处于 waiting 状态时直接判为 asking
  if (latestRun?.status === "waiting") {
    const waitAt = lastItem?.updatedAt ?? latestRun.startedAt ?? updatedAt;
    const waitSummary = lastItem && lastItem.type !== "user_message"
      ? describeT3TurnItem(lastItem.type, lastItem.payload)
      : "在等你处理";
    return {
      isRunning: false,
      result: {
        status: "asking",
        updatedAt,
        turnAt: waitAt,
        activity: "在等你处理",
        summary: waitSummary
      }
    };
  }

  if (latestRun && RUNNING_STATUSES.has(latestRun.status)) {
    const activeItem = items.findLast((item) => RUNNING_STATUSES.has(item.status) && item.type !== "user_message")
      ?? items.findLast((item) => item.type !== "user_message");
    const activity = activeItem && activeItem.type !== "reasoning" ? describeT3TurnItem(activeItem.type, activeItem.payload) : "思考中";
    return {
      isRunning: true,
      result: {
        status: "running",
        updatedAt,
        turnAt: updatedAt,
        activity,
        summary: null
      }
    };
  }

  const lastAssistant = items.findLast((item) => item.type === "assistant_message" && typeof item.payload?.text === "string" && item.payload.text.trim());
  const assistantText = lastAssistant?.payload?.text ?? "";
  const lastError = items.findLast((item) => item.type === "error" || FAILED_STATUSES.has(item.status));
  const turnAt = latestRun?.completedAt ?? lastAssistant?.completedAt ?? lastAssistant?.updatedAt ?? updatedAt;

  if (latestRun && STOPPED_STATUSES.has(latestRun.status)) {
    return { isRunning: false, result: { status: "stopped", updatedAt, turnAt, activity: null, summary: clip(assistantText) } };
  }
  if (latestRun && FAILED_STATUSES.has(latestRun.status)) {
    const errSummary = lastError ? describeT3TurnItem(lastError.type, lastError.payload) : null;
    return { isRunning: false, result: { status: "interrupted", updatedAt, turnAt, activity: null, summary: errSummary ?? clip(assistantText) } };
  }

  if (endsWithQuestion(assistantText)) {
    const questionLine = clip(assistantText.trimEnd().split("\n").at(-1));
    return { isRunning: false, result: { status: "asking", updatedAt, turnAt, activity: null, summary: questionLine } };
  }
  return { isRunning: false, result: { status: "idle", updatedAt, turnAt, activity: null, summary: clip(assistantText) } };
}

export class T3CodeSessions {
  constructor({
    home = homedir(),
    dataDir,
    dbPath,
    env = process.env,
    now = Date.now,
    query = (path, sql) => querySqlite(path, sql)
  } = {}) {
    this.dataDir = dataDir ?? defaultT3CodeDataDir({ env, home });
    this.dbPath = dbPath ?? join(this.dataDir, "statev2.sqlite");
    this.now = now;
    this.query = query;
    this.cache = { stamp: null, threads: new Map(), projects: new Map(), projectsByRoot: new Map() };
    this.statusCache = { stamp: null, entries: new Map() };
    this.planCache = { stamp: null, entries: new Map() };
    this.fingerprintCache = new Map();
    this.stampInflight = null;
    this.loading = null;
    this.statusBatch = null;
    this.planBatch = null;
  }

  isValidId(id) {
    return isSafeSessionId(id);
  }

  async dbStamp() {
    this.stampInflight ??= Promise.all([fileStamp(this.dbPath), fileStamp(`${this.dbPath}-wal`)])
      .then(([db, wal]) => `${db}|${wal}`)
      .finally(() => { this.stampInflight = null; });
    return this.stampInflight;
  }

  async safeQuery(sql, knownStamp = null) {
    const stamp = knownStamp ?? await this.dbStamp();
    if (stamp.startsWith("-|")) return [];
    try {
      const rows = await this.query(this.dbPath, sql);
      return Array.isArray(rows) ? rows : [];
    } catch (error) {
      if (isMissingSchemaError(error) || error?.code === "ENOENT") return [];
      throw error;
    }
  }

  async loadIndex() {
    const stamp = await this.dbStamp();
    if (stamp === this.cache.stamp) return this.cache;
    if (stamp.startsWith("-|")) {
      return { stamp, threads: new Map(), projects: new Map(), projectsByRoot: new Map() };
    }
    this.loading ??= (async () => {
      try {
        const [threadRows, projectRows] = await Promise.all([
          this.safeQuery(THREADS_SQL, stamp),
          this.safeQuery(PROJECTS_SQL, stamp)
        ]);
        const projects = new Map();
        const projectsByRoot = new Map();
        for (const row of projectRows) {
          if (!row?.project_id || row.deleted_at) continue;
          const entry = {
            projectId: String(row.project_id),
            title: typeof row.title === "string" && row.title.trim() ? row.title.trim() : null,
            workspaceRoot: typeof row.workspace_root === "string" && row.workspace_root.trim() ? row.workspace_root.trim() : null
          };
          projects.set(entry.projectId, entry);
          if (entry.workspaceRoot) projectsByRoot.set(entry.workspaceRoot, entry);
        }

        const threads = new Map();
        for (const row of threadRows) {
          const id = typeof row?.thread_id === "string" ? row.thread_id : "";
          if (!this.isValidId(id)) continue;
          const relationshipToParent = nonEmptyString(row.lineage_rel) ?? nonEmptyString(row.payload_rel);
          const sideChat = Boolean(row.lineage_side_chat) || Boolean(row.payload_side_chat);
          const workflowStep = Boolean(row.lineage_workflow_step);
          const delegatedFrom = Boolean(row.delegated_from);
          const departed = row.handoff_state === "departed";
          const title = (typeof row.title === "string" && row.title.trim())
            || (typeof row.payload_title === "string" && row.payload_title.trim())
            || null;
          threads.set(id, {
            id,
            projectId: (typeof row.project_id === "string" && row.project_id) || nonEmptyString(row.payload_project_id),
            title: title ? title.slice(0, 200) : null,
            defaultProvider: nonEmptyString(row.default_provider),
            model: nonEmptyString(row.model),
            createdAt: parseTime(row.created_at) ?? parseTime(row.payload_created_at),
            updatedAt: parseTime(row.updated_at) ?? parseTime(row.payload_updated_at),
            archived: Boolean(row.archived_at || row.payload_archived_at),
            deleted: Boolean(row.deleted_at || row.payload_deleted_at),
            relationshipToParent,
            sideChat,
            workflowStep,
            delegatedFrom,
            departed
          });
        }
        this.cache = { stamp, threads, projects, projectsByRoot };
        return this.cache;
      } finally {
        this.loading = null;
      }
    })();
    return this.loading;
  }

  async thread(id) {
    if (!this.isValidId(id)) return null;
    const { threads } = await this.loadIndex();
    return threads.get(id) ?? null;
  }

  async canonicalId(id) {
    return id;
  }

  async aliases() {
    return [];
  }

  async titles() {
    const { threads } = await this.loadIndex();
    const map = new Map();
    for (const thread of threads.values()) {
      if (thread.deleted) continue;
      if (thread.title) map.set(thread.id, thread.title);
    }
    return map;
  }

  async projectOf(id) {
    const { threads, projects } = await this.loadIndex();
    const thread = this.isValidId(id) ? threads.get(id) : null;
    if (!thread?.projectId) return null;
    const project = projects.get(thread.projectId);
    return project?.workspaceRoot || thread.projectId;
  }

  async projectLabel(projectId) {
    if (typeof projectId !== "string" || !projectId) return null;
    const { projects, projectsByRoot } = await this.loadIndex();
    const project = projects.get(projectId) ?? projectsByRoot.get(projectId) ?? null;
    if (project?.title) return project.title;
    if (project?.workspaceRoot) return pathLabel(project.workspaceRoot);
    return /[\\/]/.test(projectId) ? pathLabel(projectId) : null;
  }

  async listRecentUserSessions({ skipKeys = null, baselineOnly = false } = {}) {
    const { threads } = await this.loadIndex();
    const since = this.now() - 2 * DAY_MS;
    const candidates = [...threads.values()].filter((thread) => {
      if (thread.deleted || thread.archived) return false;
      if (thread.relationshipToParent === "subagent") return false;
      if (thread.sideChat || thread.workflowStep || thread.delegatedFrom || thread.departed) return false;
      const timestamp = thread.createdAt ?? thread.updatedAt ?? 0;
      return timestamp >= since;
    });
    if (baselineOnly) {
      return candidates.map((thread) => ({ key: thread.id, known: true, ready: true, id: thread.id, createdAt: null }));
    }
    return candidates.map((thread) => {
      if (skipKeys?.has(thread.id)) return { key: thread.id, known: true, ready: true, id: thread.id, createdAt: null };
      return {
        key: thread.id,
        ready: true,
        id: thread.id,
        createdAt: Number.isFinite(thread.createdAt) ? thread.createdAt : null
      };
    });
  }

  async loadRuns(id, knownStamp = null) {
    const quoted = sqlQuote(id);
    const rows = await this.safeQuery(
      `${RUNS_SELECT}
       WHERE thread_id = ${quoted}
       ORDER BY ordinal ASC, requested_at ASC`,
      knownStamp
    );
    return rows.map(mapRunRow);
  }

  async loadRunsBatch(ids, knownStamp = null) {
    if (!ids.length) return new Map();
    const inList = ids.map(sqlQuote).join(",");
    const rows = await this.safeQuery(
      `${RUNS_SELECT}
       WHERE thread_id IN (${inList})
       ORDER BY thread_id ASC, ordinal ASC, requested_at ASC`,
      knownStamp
    );
    const byThread = new Map(ids.map((id) => [id, []]));
    for (const row of rows) {
      const mapped = mapRunRow(row);
      if (byThread.has(mapped.threadId)) byThread.get(mapped.threadId).push(mapped);
    }
    return byThread;
  }

  async loadTurnItems(id, runIds = null, knownStamp = null) {
    const quoted = sqlQuote(id);
    const runClause = Array.isArray(runIds) && runIds.length > 0
      ? ` AND (run_id IN (${runIds.map(sqlQuote).join(",")}) OR run_id IS NULL)`
      : "";
    const rows = await this.safeQuery(
      `${TURN_ITEMS_SELECT}
       WHERE thread_id = ${quoted}${runClause}
       ORDER BY ordinal ASC, updated_at ASC`,
      knownStamp
    );
    return rows.map(mapTurnItemRow);
  }

  async loadTurnItemsBatch(ids, runIds = null, knownStamp = null) {
    if (!ids.length) return new Map();
    const inList = ids.map(sqlQuote).join(",");
    const runClause = Array.isArray(runIds) && runIds.length > 0
      ? ` AND (run_id IN (${runIds.map(sqlQuote).join(",")}) OR run_id IS NULL)`
      : "";
    const rows = await this.safeQuery(
      `${TURN_ITEMS_SELECT}
       WHERE thread_id IN (${inList})${runClause}
       ORDER BY thread_id ASC, ordinal ASC, updated_at ASC`,
      knownStamp
    );
    const byThread = new Map(ids.map((id) => [id, []]));
    for (const row of rows) {
      const mapped = mapTurnItemRow(row);
      if (byThread.has(mapped.threadId)) byThread.get(mapped.threadId).push(mapped);
    }
    return byThread;
  }

  async loadSubagents(id, knownStamp = null) {
    const quoted = sqlQuote(id);
    const rows = await this.safeQuery(
      `${SUBAGENTS_SELECT}
       WHERE thread_id = ${quoted}
       ORDER BY started_at ASC, subagent_id ASC`,
      knownStamp
    );
    return rows.map(mapSubagentRow);
  }

  async loadPlansBatch(ids, knownStamp = null) {
    if (!ids.length) return new Map();
    const inList = ids.map(sqlQuote).join(",");
    const rows = await this.safeQuery(
      `SELECT thread_id, plan_id, run_id, kind, status, steps_json, run_ordinal, run_status, latest_run_ordinal
       FROM (
         SELECT p.thread_id, p.plan_id, p.run_id, p.kind, p.status,
           CASE WHEN json_valid(p.payload_json)
             THEN COALESCE(json_extract(p.payload_json, '$.steps'), json_extract(p.payload_json, '$.items'))
             ELSE NULL END AS steps_json,
           r.ordinal AS run_ordinal,
           r.status AS run_status,
           (SELECT MAX(r2.ordinal) FROM orchestration_v2_projection_runs r2 WHERE r2.thread_id = p.thread_id) AS latest_run_ordinal,
           ROW_NUMBER() OVER (PARTITION BY p.thread_id ORDER BY COALESCE(r.ordinal, -1) DESC, p.rowid DESC) AS rn
         FROM orchestration_v2_projection_plans p
         LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = p.run_id AND r.thread_id = p.thread_id
         WHERE p.thread_id IN (${inList})
       )
       WHERE rn = 1`,
      knownStamp
    );
    const byThread = new Map(ids.map((id) => [id, null]));
    for (const row of rows) {
      const threadId = String(row.thread_id ?? "");
      if (byThread.has(threadId)) byThread.set(threadId, mapPlanRow(row));
    }
    return byThread;
  }

  materializeStatus(entry) {
    if (!entry.isRunning) return entry.result;
    const updatedAt = entry.result.updatedAt;
    const stalled = Number.isFinite(updatedAt) && this.now() - updatedAt > STALLED_AFTER_MS;
    return stalled ? { ...entry.result, status: "stalled" } : entry.result;
  }

  enqueuePlanBatch(stamp, id) {
    if (this.planBatch && this.planBatch.stamp !== stamp) {
      this.planBatch = null;
    }
    if (!this.planBatch) {
      const batch = { stamp, ids: new Set(), waiters: new Map() };
      this.planBatch = batch;
      queueMicrotask(async () => {
        if (this.planBatch === batch) this.planBatch = null;
        const ids = [...batch.ids];
        try {
          const results = await this.loadPlansBatch(ids, stamp);
          if (this.planCache.stamp !== stamp) this.planCache = { stamp, entries: new Map() };
          for (const targetId of ids) {
            const value = results.get(targetId) ?? null;
            this.planCache.entries.set(targetId, value);
            for (const { resolve } of batch.waiters.get(targetId) ?? []) resolve(value);
          }
        } catch (error) {
          for (const list of batch.waiters.values()) {
            for (const { reject } of list) reject(error);
          }
        }
      });
    }
    this.planBatch.ids.add(id);
    return new Promise((resolve, reject) => {
      if (!this.planBatch.waiters.has(id)) this.planBatch.waiters.set(id, []);
      this.planBatch.waiters.get(id).push({ resolve, reject });
    });
  }

  enqueueStatusBatch(stamp, thread) {
    if (this.statusBatch && this.statusBatch.stamp !== stamp) {
      this.statusBatch = null;
    }
    if (!this.statusBatch) {
      const batch = { stamp, threads: new Map(), waiters: new Map() };
      this.statusBatch = batch;
      queueMicrotask(async () => {
        if (this.statusBatch === batch) this.statusBatch = null;
        const ids = [...batch.threads.keys()];
        try {
          const runsByThread = await this.loadRunsBatch(ids, stamp);
          const latestRunIds = [];
          for (const runs of runsByThread.values()) {
            const latest = runs.at(-1);
            if (latest?.runId) latestRunIds.push(latest.runId);
          }
          const itemsByThread = await this.loadTurnItemsBatch(ids, latestRunIds, stamp);
          if (this.statusCache.stamp !== stamp) this.statusCache = { stamp, entries: new Map() };
          for (const targetId of ids) {
            const targetThread = batch.threads.get(targetId);
            const runs = runsByThread.get(targetId) ?? [];
            const latestRunId = runs.at(-1)?.runId ?? null;
            const allItems = itemsByThread.get(targetId) ?? [];
            const items = latestRunId
              ? allItems.filter((item) => item.runId === latestRunId || item.runId === null)
              : allItems;
            const entry = buildStatusEntry(targetThread, runs, items);
            this.statusCache.entries.set(targetId, entry);
            const value = this.materializeStatus(entry);
            for (const { resolve } of batch.waiters.get(targetId) ?? []) resolve(value);
          }
        } catch (error) {
          for (const list of batch.waiters.values()) {
            for (const { reject } of list) reject(error);
          }
        }
      });
    }
    this.statusBatch.threads.set(thread.id, thread);
    return new Promise((resolve, reject) => {
      if (!this.statusBatch.waiters.has(thread.id)) this.statusBatch.waiters.set(thread.id, []);
      this.statusBatch.waiters.get(thread.id).push({ resolve, reject });
    });
  }

  async plan(id) {
    if (!this.isValidId(id)) return null;
    const index = await this.loadIndex();
    const thread = index.threads.get(id);
    if (!thread || thread.deleted) return null;
    if (this.planCache.stamp === index.stamp && this.planCache.entries.has(id)) {
      return this.planCache.entries.get(id);
    }
    return this.enqueuePlanBatch(index.stamp, id);
  }

  async status(id) {
    if (!this.isValidId(id)) {
      return { status: "missing", updatedAt: null, turnAt: null, activity: null, summary: null };
    }
    const index = await this.loadIndex();
    const thread = index.threads.get(id);
    if (!thread || thread.deleted) {
      return { status: "missing", updatedAt: null, turnAt: null, activity: null, summary: null };
    }
    const baseUpdatedAt = thread.updatedAt ?? thread.createdAt ?? null;
    if (thread.archived) {
      return { status: "archived", updatedAt: baseUpdatedAt, turnAt: baseUpdatedAt, activity: null, summary: null };
    }
    if (this.statusCache.stamp === index.stamp && this.statusCache.entries.has(id)) {
      return this.materializeStatus(this.statusCache.entries.get(id));
    }
    return this.enqueueStatusBatch(index.stamp, thread);
  }

  async trace(id) {
    if (!this.isValidId(id)) {
      return { model: null, contextWindow: null, turns: [], updatedAt: null };
    }
    const index = await this.loadIndex();
    const thread = index.threads.get(id);
    if (!thread || thread.deleted) {
      return { model: null, contextWindow: null, turns: [], updatedAt: null };
    }
    const allRuns = await this.loadRuns(thread.id, index.stamp);
    const selectedRuns = allRuns.slice(-MAX_TRACE_TURNS);
    const runIds = selectedRuns.map((run) => run.runId);
    const [items, subagents] = await Promise.all([
      this.loadTurnItems(thread.id, runIds, index.stamp),
      this.loadSubagents(thread.id, index.stamp)
    ]);

    const subagentById = new Map();
    const subagentByChild = new Map();
    const subagentsByRun = new Map();
    for (const sub of subagents) {
      if (sub.subagentId) subagentById.set(sub.subagentId, sub);
      if (sub.childThreadId) subagentByChild.set(sub.childThreadId, sub);
      if (sub.runId) {
        if (!subagentsByRun.has(sub.runId)) subagentsByRun.set(sub.runId, []);
        subagentsByRun.get(sub.runId).push(sub);
      }
    }

    const itemsByRun = new Map(selectedRuns.map((run) => [run.runId, []]));
    for (const item of items) {
      if (item.runId && itemsByRun.has(item.runId)) {
        itemsByRun.get(item.runId).push(item);
      } else if (selectedRuns.length > 0) {
        itemsByRun.get(selectedRuns.at(-1).runId).push(item);
      }
    }

    let model = thread.model ?? thread.defaultProvider ?? null;
    const turns = [];
    for (const run of selectedRuns) {
      if (run.model) model = run.model;
      else if (run.provider && !model) model = run.provider;

      const runItems = itemsByRun.get(run.runId) ?? [];
      const running = RUNNING_STATUSES.has(run.status);
      const turnStart = run.startedAt
        ?? run.requestedAt
        ?? runItems.map((item) => item.startedAt ?? item.updatedAt).find(Number.isFinite)
        ?? thread.updatedAt
        ?? this.now();
      const turn = {
        start: turnStart,
        end: running ? null : (run.completedAt ?? null),
        status: running
          ? "running"
          : STOPPED_STATUSES.has(run.status)
            ? "stopped"
            : FAILED_STATUSES.has(run.status)
              ? "failed"
              : "done",
        ttftMs: null,
        asking: run.status === "waiting",
        segments: [],
        notes: [],
        tokens: { input: 0, output: 0, reasoning: 0 }
      };

      const matchedSubagents = new Set();
      let cursor = turnStart;
      for (const item of runItems) {
        if (item.type === "user_message" || item.type === "checkpoint") continue;
        const lane = t3ToolLane(item.type, item.payload);
        const label = describeT3TurnItem(item.type, item.payload);
        const itemRunning = RUNNING_STATUSES.has(item.status);
        const failed = FAILED_STATUSES.has(item.status)
          || (item.type === "command_execution" && Number.isInteger(item.payload?.exitCode) && item.payload.exitCode !== 0);

        if (lane === "model") {
          const kind = item.type === "reasoning" ? "think" : "reply";
          const start = item.startedAt ?? cursor;
          const end = itemRunning ? null : (item.completedAt ?? item.updatedAt ?? start);
          const safeStart = Math.max(turnStart, start);
          const safeEnd = end === null ? null : Math.max(safeStart, end);
          turn.segments.push({ kind, lane: "model", start: safeStart, end: safeEnd, label });
          if (item.type === "assistant_message" && label && item.payload?.phase !== "final_answer") {
            turn.notes = [...turn.notes, { at: safeStart, text: label }].slice(-MAX_TURN_NOTES);
          }
          if (item.type === "assistant_message" && endsWithQuestion(item.payload?.text ?? "")) {
            turn.asking = true;
          }
          cursor = Math.max(cursor, safeEnd ?? safeStart);
          continue;
        }

        if (lane === "agent") {
          const matched = (item.payload?.subagentId && subagentById.get(item.payload.subagentId))
            || (item.payload?.childThreadId && subagentByChild.get(item.payload.childThreadId))
            || (subagentsByRun.get(run.runId) ?? []).find((sub) => !matchedSubagents.has(sub.subagentId)
              && ((item.nodeId && sub.parentNodeId === item.nodeId) || (item.payload?.providerThreadId && sub.providerThreadId === item.payload.providerThreadId)))
            || null;
          if (matched) matchedSubagents.add(matched.subagentId);
          const subRunning = matched ? RUNNING_STATUSES.has(matched.status) : itemRunning;
          const subFailed = failed || (matched ? FAILED_STATUSES.has(matched.status) : false);
          const start = Math.max(turnStart, matched?.startedAt ?? item.startedAt ?? cursor);
          const end = subRunning ? null : Math.max(start, matched?.completedAt ?? item.completedAt ?? item.updatedAt ?? start);
          const provider = matched?.provider ?? item.payload?.driver ?? item.payload?.providerInstanceId ?? null;
          const childThreadId = matched?.childThreadId ?? item.payload?.childThreadId ?? null;
          turn.segments.push({
            kind: "tool",
            lane: "agent",
            start,
            end,
            label: matched?.title ? `子代理 · ${matched.title}` : label,
            failed: subFailed,
            ...(childThreadId ? { childThreadId } : {}),
            ...(provider ? { provider } : {})
          });
          cursor = Math.max(cursor, end ?? start);
          continue;
        }

        if (lane === "you" && (WAITING_ITEM_STATUSES.has(item.status) || itemRunning || (item.type === "secret_request" && item.payload?.secretStatus === "pending"))) {
          turn.asking = true;
        }
        const start = Math.max(turnStart, item.startedAt ?? cursor);
        const end = itemRunning ? null : Math.max(start, item.completedAt ?? item.updatedAt ?? start);
        turn.segments.push({ kind: "tool", lane, start, end, label, failed });
        cursor = Math.max(cursor, end ?? start);
      }

      // 补齐仅出现在 subagents 投影表、未在 turn_items 中出现的子代理记录。
      for (const sub of subagentsByRun.get(run.runId) ?? []) {
        if (matchedSubagents.has(sub.subagentId)) continue;
        const subRunning = RUNNING_STATUSES.has(sub.status);
        const start = Math.max(turnStart, sub.startedAt ?? cursor);
        const end = subRunning ? null : Math.max(start, sub.completedAt ?? sub.updatedAt ?? start);
        turn.segments.push({
          kind: "tool",
          lane: "agent",
          start,
          end,
          label: sub.title ? `子代理 · ${sub.title}` : "子代理任务",
          failed: FAILED_STATUSES.has(sub.status),
          ...(sub.childThreadId ? { childThreadId: sub.childThreadId } : {}),
          ...(sub.provider ? { provider: sub.provider } : {})
        });
        cursor = Math.max(cursor, end ?? start);
      }

      if (turn.end === null) {
        const lastUpdated = Math.max(
          ...[turnStart, thread.updatedAt, ...turn.segments.map((segment) => segment.end ?? segment.start)].filter(Number.isFinite)
        );
        if (this.now() - lastUpdated > STALLED_AFTER_MS) {
          turn.end = lastUpdated;
          turn.status = "stalled";
          for (const segment of turn.segments) segment.end ??= lastUpdated;
        } else if (!turn.segments.some((segment) => segment.end === null)) {
          turn.segments.push({ kind: "think", lane: "model", start: cursor, end: null, label: "思考中" });
        }
      } else {
        for (const segment of turn.segments) segment.end ??= Math.max(segment.start, turn.end);
        turn.end = Math.max(turn.start, turn.end, ...turn.segments.map((segment) => segment.end ?? segment.start));
      }

      turns.push(turn);
    }

    const updatedAt = Math.max(
      ...[thread.updatedAt, ...turns.map((turn) => turn.end ?? turn.start)].filter(Number.isFinite)
    );
    return {
      model,
      contextWindow: null,
      turns,
      updatedAt: Number.isFinite(updatedAt) ? updatedAt : null
    };
  }

  async stamp(id) {
    if (!this.isValidId(id)) return "-";
    return this.fingerprint([id]);
  }

  async fingerprint(ids = []) {
    const dbStamp = await this.dbStamp();
    if (dbStamp.startsWith("-|")) return dbStamp;
    const validIds = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => this.isValidId(id)))].sort();
    if (!validIds.length) return "empty";

    const idsKey = validIds.join("\u0000");
    const cached = this.fingerprintCache.get(idsKey);
    if (cached && cached.dbStamp === dbStamp) return cached.value;

    const inList = validIds.map(sqlQuote).join(",");
    const fullSql = `SELECT src, thread_id, sig FROM (
      SELECT 't' AS src, thread_id,
        COALESCE(updated_at, '') || '|' || COALESCE(title, '') || '|' || COALESCE(archived_at, '') || '|' || COALESCE(deleted_at, '') AS sig
      FROM orchestration_v2_projection_threads
      WHERE thread_id IN (${inList})
      UNION ALL
      SELECT 'r' AS src, thread_id,
        CAST(COUNT(*) AS TEXT) || '|' || COALESCE(MAX(ordinal), 0) || '|' || COALESCE(MAX(completed_at), '') || '|' || COALESCE(MAX(requested_at), '') || '|' || COALESCE(GROUP_CONCAT(status, ','), '') AS sig
      FROM orchestration_v2_projection_runs
      WHERE thread_id IN (${inList})
      GROUP BY thread_id
      UNION ALL
      SELECT 'i' AS src, thread_id,
        CAST(COUNT(*) AS TEXT) || '|' || COALESCE(MAX(ordinal), 0) || '|' || COALESCE(MAX(updated_at), '') || '|' ||
        CAST(SUM(CASE WHEN status = 'waiting' THEN 1 ELSE 0 END) AS TEXT) || '|' ||
        CAST(SUM(CASE WHEN status IN ('running','in_progress','queued','pending','active','starting','preparing') THEN 1 ELSE 0 END) AS TEXT) AS sig
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id IN (${inList})
      GROUP BY thread_id
      UNION ALL
      SELECT 'p' AS src, thread_id,
        CAST(rowid AS TEXT) || '|' || COALESCE(status, '') || '|' || COALESCE(payload_json, '') AS sig
      FROM orchestration_v2_projection_plans
      WHERE thread_id IN (${inList})
      UNION ALL
      SELECT 's' AS src, thread_id,
        CAST(COUNT(*) AS TEXT) || '|' || COALESCE(MAX(updated_at), '') || '|' || COALESCE(GROUP_CONCAT(status, ','), '') AS sig
      FROM orchestration_v2_projection_subagents
      WHERE thread_id IN (${inList})
      GROUP BY thread_id
    ) ORDER BY src, thread_id, sig`;

    let rows;
    try {
      const raw = await this.query(this.dbPath, fullSql);
      rows = Array.isArray(raw) ? raw : [];
    } catch (error) {
      if (isMissingSchemaError(error)) {
        // 最小库仅含基础表时退回 threads/runs/turn_items 轻查询；空库安全返回空数组。
        rows = await this.safeQuery(
          `SELECT src, thread_id, sig FROM (
            SELECT 't' AS src, thread_id,
              COALESCE(updated_at, '') || '|' || COALESCE(title, '') || '|' || COALESCE(archived_at, '') || '|' || COALESCE(deleted_at, '') AS sig
            FROM orchestration_v2_projection_threads
            WHERE thread_id IN (${inList})
            UNION ALL
            SELECT 'r' AS src, thread_id,
              CAST(COUNT(*) AS TEXT) || '|' || COALESCE(MAX(ordinal), 0) || '|' || COALESCE(MAX(completed_at), '') || '|' || COALESCE(MAX(requested_at), '') || '|' || COALESCE(GROUP_CONCAT(status, ','), '') AS sig
            FROM orchestration_v2_projection_runs
            WHERE thread_id IN (${inList})
            GROUP BY thread_id
            UNION ALL
            SELECT 'i' AS src, thread_id,
              CAST(COUNT(*) AS TEXT) || '|' || COALESCE(MAX(ordinal), 0) || '|' || COALESCE(MAX(updated_at), '') AS sig
            FROM orchestration_v2_projection_turn_items
            WHERE thread_id IN (${inList})
            GROUP BY thread_id
          ) ORDER BY src, thread_id`,
          dbStamp
        );
      } else if (error?.code === "ENOENT") {
        rows = [];
      } else {
        throw error;
      }
    }

    // 对规范化后的实际内容计算摘要（计划逐行带完整内容），等长的计划内容修改也会改变指纹。
    const value = createHash("sha256").update(rows.map((row) => `${row.src}:${row.thread_id}:${row.sig}`).join("\n")).digest("hex").slice(0, 32);
    if (this.fingerprintCache.size >= MAX_FINGERPRINT_CACHE) {
      const oldest = this.fingerprintCache.keys().next().value;
      if (oldest !== undefined) this.fingerprintCache.delete(oldest);
    }
    this.fingerprintCache.set(idsKey, { dbStamp, value });
    return value;
  }
}
