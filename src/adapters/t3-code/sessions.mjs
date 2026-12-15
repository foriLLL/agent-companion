import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { isSafeSessionId } from "../../core/host-contract.mjs";
import { querySqlite } from "../../sqlite.mjs";
import { STALLED_AFTER_MS, endsWithQuestion, firstLine } from "../codex/sessions.mjs";

export { querySqlite };

// 只读 T3 Code 本机 SQLite（~/.t3/userdata/statev2.sqlite），实现统一 SessionSource 契约。
// 绝不读取 ~/.t3/userdata/secrets/，绝不写入数据库。

const MAX_TRACE_TURNS = 6;
const MAX_TURN_NOTES = 20;
const DAY_MS = 86_400_000;
const RUNNING_STATUSES = new Set(["running", "in_progress", "queued", "pending", "active", "starting"]);
const STOPPED_STATUSES = new Set(["cancelled", "canceled", "stopped", "aborted"]);
const FAILED_STATUSES = new Set(["failed", "error", "interrupted"]);
const WAITING_ITEM_TYPES = new Set(["secret_request", "approval_request", "user_input_request", "question"]);

export function defaultT3CodeDataDir({ env = process.env, home = homedir() } = {}) {
  const custom = env.AGENT_COMPANION_T3_DATA_DIR;
  return custom && isAbsolute(custom) ? custom : join(home, ".t3", "userdata");
}

function safeJsonParse(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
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
  if (kind === "reasoning") return clip(payload?.text, 80) || "思考";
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
    return clip(payload?.title ?? payload?.question ?? payload?.reason, 60) || "等你处理";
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

function extractPlanSteps(payload) {
  const rawSteps = Array.isArray(payload?.steps)
    ? payload.steps
    : Array.isArray(payload?.items)
      ? payload.items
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

const THREADS_SQL = `SELECT thread_id, project_id, title, default_provider, created_at, updated_at, archived_at, deleted_at, payload_json
  FROM orchestration_v2_projection_threads`;

const PROJECTS_SQL = `SELECT project_id, title, workspace_root, deleted_at
  FROM projection_projects`;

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
    this.loading = null;
  }

  isValidId(id) {
    return isSafeSessionId(id);
  }

  async dbStamp() {
    return `${await fileStamp(this.dbPath)}|${await fileStamp(`${this.dbPath}-wal`)}`;
  }

  async safeQuery(sql) {
    const stamp = await this.dbStamp();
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
          this.safeQuery(THREADS_SQL),
          this.safeQuery(PROJECTS_SQL)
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
          const payload = safeJsonParse(row.payload_json) ?? {};
          const lineage = payload.lineage && typeof payload.lineage === "object" ? payload.lineage : {};
          const relationshipToParent = lineage.relationshipToParent ?? payload.relationshipToParent ?? null;
          const sideChat = lineage.sideChat === true || payload.sideChat === true;
          const workflowStep = lineage.workflowStep === true;
          const delegatedFrom = Boolean(payload.delegatedFrom && typeof payload.delegatedFrom === "object");
          const departed = payload.handoff?.state === "departed";
          const title = (typeof row.title === "string" && row.title.trim())
            || (typeof payload.title === "string" && payload.title.trim())
            || null;
          threads.set(id, {
            id,
            projectId: typeof row.project_id === "string" && row.project_id ? row.project_id : (payload.projectId ?? null),
            title: title ? title.slice(0, 200) : null,
            defaultProvider: typeof row.default_provider === "string" ? row.default_provider : null,
            model: typeof payload.modelSelection?.model === "string" ? payload.modelSelection.model : null,
            createdAt: parseTime(row.created_at) ?? parseTime(payload.createdAt),
            updatedAt: parseTime(row.updated_at) ?? parseTime(payload.updatedAt),
            archived: Boolean(row.archived_at || payload.archivedAt),
            deleted: Boolean(row.deleted_at || payload.deletedAt),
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

  async loadRuns(id) {
    const quoted = sqlQuote(id);
    const rows = await this.safeQuery(
      `SELECT run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json
       FROM orchestration_v2_projection_runs
       WHERE thread_id = ${quoted}
       ORDER BY ordinal ASC, requested_at ASC`
    );
    return rows.map((row) => {
      const payload = safeJsonParse(row.payload_json) ?? {};
      return {
        runId: String(row.run_id ?? ""),
        ordinal: Number(row.ordinal) || 0,
        provider: typeof row.provider === "string" ? row.provider : null,
        status: String(row.status ?? "").toLowerCase(),
        requestedAt: parseTime(row.requested_at) ?? parseTime(payload.requestedAt),
        startedAt: parseTime(payload.workStartedAt) ?? parseTime(payload.startedAt) ?? parseTime(row.requested_at),
        completedAt: parseTime(row.completed_at) ?? parseTime(payload.completedAt),
        model: typeof payload.modelSelection?.model === "string" ? payload.modelSelection.model : null,
        payload
      };
    });
  }

  async loadTurnItems(id, runIds = null) {
    const quoted = sqlQuote(id);
    const runClause = Array.isArray(runIds) && runIds.length > 0
      ? ` AND (run_id IN (${runIds.map(sqlQuote).join(",")}) OR run_id IS NULL)`
      : "";
    const rows = await this.safeQuery(
      `SELECT turn_item_id, thread_id, run_id, node_id, parent_item_id, ordinal, type, status, updated_at, payload_json
       FROM orchestration_v2_projection_turn_items
       WHERE thread_id = ${quoted}${runClause}
       ORDER BY ordinal ASC, updated_at ASC`
    );
    return rows.map((row) => {
      const payload = safeJsonParse(row.payload_json) ?? {};
      return {
        itemId: String(row.turn_item_id ?? ""),
        runId: typeof row.run_id === "string" ? row.run_id : null,
        nodeId: typeof row.node_id === "string" ? row.node_id : null,
        parentItemId: typeof row.parent_item_id === "string" ? row.parent_item_id : null,
        ordinal: Number(row.ordinal) || 0,
        type: String(row.type ?? "").toLowerCase(),
        status: String(row.status ?? "").toLowerCase(),
        startedAt: parseTime(payload.startedAt),
        completedAt: parseTime(payload.completedAt),
        updatedAt: parseTime(row.updated_at) ?? parseTime(payload.updatedAt),
        payload
      };
    });
  }

  async loadSubagents(id) {
    const quoted = sqlQuote(id);
    const rows = await this.safeQuery(
      `SELECT subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id, child_thread_id, origin, status, started_at, completed_at, updated_at, payload_json, driver
       FROM orchestration_v2_projection_subagents
       WHERE thread_id = ${quoted}
       ORDER BY started_at ASC, subagent_id ASC`
    );
    return rows.map((row) => {
      const payload = safeJsonParse(row.payload_json) ?? {};
      return {
        subagentId: String(row.subagent_id ?? ""),
        runId: typeof row.run_id === "string" ? row.run_id : null,
        parentNodeId: typeof row.parent_node_id === "string" ? row.parent_node_id : null,
        provider: (typeof row.provider === "string" && row.provider) || (typeof row.driver === "string" && row.driver) || (typeof payload.driver === "string" && payload.driver) || null,
        childThreadId: (typeof row.child_thread_id === "string" && row.child_thread_id) || (typeof payload.childThreadId === "string" && payload.childThreadId) || null,
        status: String(row.status ?? "").toLowerCase(),
        startedAt: parseTime(row.started_at) ?? parseTime(payload.startedAt),
        completedAt: parseTime(row.completed_at) ?? parseTime(payload.completedAt),
        updatedAt: parseTime(row.updated_at) ?? parseTime(payload.updatedAt),
        title: clip(payload.title ?? payload.prompt, 60),
        payload
      };
    });
  }

  async plan(id) {
    if (!this.isValidId(id)) return null;
    const thread = await this.thread(id);
    if (!thread || thread.deleted) return null;
    const quoted = sqlQuote(id);
    const rows = await this.safeQuery(
      `SELECT plan_id, run_id, kind, status, payload_json
       FROM orchestration_v2_projection_plans
       WHERE thread_id = ${quoted}
       ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, rowid DESC
       LIMIT 1`
    );
    const row = rows[0];
    if (!row) return null;
    const payload = safeJsonParse(row.payload_json);
    const steps = extractPlanSteps(payload);
    if (!steps.length) return null;
    return {
      planId: String(row.plan_id ?? ""),
      kind: typeof row.kind === "string" ? row.kind : "todo_list",
      status: typeof row.status === "string" ? row.status : "active",
      steps
    };
  }

  async status(id) {
    const thread = await this.thread(id);
    if (!thread || thread.deleted) {
      return { status: "missing", updatedAt: null, turnAt: null, activity: null, summary: null };
    }
    const baseUpdatedAt = thread.updatedAt ?? thread.createdAt ?? null;
    if (thread.archived) {
      return { status: "archived", updatedAt: baseUpdatedAt, turnAt: baseUpdatedAt, activity: null, summary: null };
    }

    const runs = await this.loadRuns(thread.id);
    const latestRun = runs.at(-1) ?? null;
    const recentRunIds = latestRun ? [latestRun.runId] : null;
    const items = await this.loadTurnItems(thread.id, recentRunIds);

    const lastItem = items.at(-1) ?? null;
    const latestTimestamp = Math.max(
      ...[baseUpdatedAt, latestRun?.completedAt, latestRun?.startedAt, lastItem?.updatedAt].filter(Number.isFinite)
    );
    const updatedAt = Number.isFinite(latestTimestamp) ? latestTimestamp : baseUpdatedAt;

    // 正在等待用户操作（密钥、审批、提问）的未完成条目
    const waitingItem = items.findLast((item) => {
      if (t3ToolLane(item.type, item.payload) !== "you") return false;
      if (RUNNING_STATUSES.has(item.status)) return true;
      if (item.type === "secret_request" && item.payload?.secretStatus === "pending") return true;
      return false;
    });
    if (waitingItem) {
      const waitAt = waitingItem.updatedAt ?? waitingItem.startedAt ?? updatedAt;
      return {
        status: "asking",
        updatedAt,
        turnAt: waitAt,
        activity: "在等你处理",
        summary: describeT3TurnItem(waitingItem.type, waitingItem.payload)
      };
    }

    if (latestRun && RUNNING_STATUSES.has(latestRun.status)) {
      const stalled = Number.isFinite(updatedAt) && this.now() - updatedAt > STALLED_AFTER_MS;
      const activeItem = items.findLast((item) => RUNNING_STATUSES.has(item.status) && item.type !== "user_message")
        ?? items.findLast((item) => item.type !== "user_message");
      const activity = activeItem ? describeT3TurnItem(activeItem.type, activeItem.payload) : "思考中";
      return {
        status: stalled ? "stalled" : "running",
        updatedAt,
        turnAt: updatedAt,
        activity,
        summary: null
      };
    }

    const lastAssistant = items.findLast((item) => item.type === "assistant_message" && typeof item.payload?.text === "string" && item.payload.text.trim());
    const assistantText = lastAssistant?.payload?.text ?? "";
    const lastError = items.findLast((item) => item.type === "error" || FAILED_STATUSES.has(item.status));
    const turnAt = latestRun?.completedAt ?? lastAssistant?.completedAt ?? lastAssistant?.updatedAt ?? updatedAt;

    if (latestRun && STOPPED_STATUSES.has(latestRun.status)) {
      return { status: "stopped", updatedAt, turnAt, activity: null, summary: clip(assistantText) };
    }
    if (latestRun && FAILED_STATUSES.has(latestRun.status)) {
      const errSummary = lastError ? describeT3TurnItem(lastError.type, lastError.payload) : null;
      return { status: "interrupted", updatedAt, turnAt, activity: null, summary: errSummary ?? clip(assistantText) };
    }

    if (endsWithQuestion(assistantText)) {
      const questionLine = clip(assistantText.trimEnd().split("\n").at(-1));
      return { status: "asking", updatedAt, turnAt, activity: null, summary: questionLine };
    }
    return { status: "idle", updatedAt, turnAt, activity: null, summary: clip(assistantText) };
  }

  async trace(id) {
    const thread = await this.thread(id);
    if (!thread || thread.deleted) {
      return { model: null, contextWindow: null, turns: [], updatedAt: null };
    }
    const allRuns = await this.loadRuns(thread.id);
    const selectedRuns = allRuns.slice(-MAX_TRACE_TURNS);
    const runIds = selectedRuns.map((run) => run.runId);
    const [items, subagents] = await Promise.all([
      this.loadTurnItems(thread.id, runIds),
      this.loadSubagents(thread.id)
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
              ? "interrupted"
              : "done",
        ttftMs: null,
        asking: false,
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
              && ((item.nodeId && sub.parentNodeId === item.nodeId) || (item.payload?.providerThreadId && sub.payload?.providerThreadId === item.payload.providerThreadId)))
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

        if (lane === "you" && itemRunning) turn.asking = true;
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
    return this.dbStamp();
  }

  async fingerprint() {
    return this.dbStamp();
  }
}
