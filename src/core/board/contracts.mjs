import { createHash } from "node:crypto";

/**
 * 任务看板的向下数据契约（纯逻辑，不读写文件、不认识具体宿主）：
 * SessionSource（宿主会话数据源接口）、SessionSnapshot（会话状态 + 结构化活动）、TaskPlan（计划步骤）、
 * SessionTrace（泳道 Trace）以及统一的错误码。三端数据源可以返回各自的历史形状，这里统一归一。
 */

export const SESSION_STATUSES = Object.freeze(["running", "asking", "idle", "stopped", "interrupted", "stalled", "archived", "missing"]);
export const ACTIVITY_KINDS = Object.freeze(["thinking", "replying", "tool", "command", "waitingApproval", "waitingInput", "idle", "stopped"]);
export const PLAN_STEP_STATUSES = Object.freeze(["pending", "in_progress", "completed"]);
export const PLAN_SOURCES = Object.freeze(["native", "tool", "message"]);
export const TRACE_LANES = Object.freeze(["model", "shell", "read", "edit", "search", "web", "agent", "you", "other"]);
export const SEGMENT_KINDS = Object.freeze(["think", "reply", "call", "tool"]);
// 工具失败细分：命令非零退出、脚本报错、超时、被拒绝执行。
export const SEGMENT_FAILURES = Object.freeze(["exit", "error", "timeout", "rejected"]);
// 回合状态：成功（completed）、失败（failed）、中断（interrupted，非用户主动）、停止（stopped，用户主动）、
// 长时间没有进展（stalled）与进行中（running）。数据源的历史取值经 TURN_STATUS_ALIASES 显式映射。
export const TURN_STATUSES = Object.freeze(["running", "completed", "failed", "interrupted", "stopped", "stalled"]);
const TURN_STATUS_ALIASES = Object.freeze({
  running: "running", in_progress: "running",
  completed: "completed", complete: "completed", done: "completed", success: "completed", succeeded: "completed",
  failed: "failed", failure: "failed", error: "failed",
  interrupted: "interrupted", aborted: "interrupted",
  stopped: "stopped", cancelled: "stopped", canceled: "stopped",
  stalled: "stalled"
});

// 进行中的回合这么久没有任何写入就算「长时间没有进展」（stalled）；三端数据源与控制面的唤醒时间共用这一个值。
export const STALLED_AFTER_MS = 15 * 60_000;
export const MAX_PLAN_STEPS = 50;
export const MAX_PLAN_STEP_TEXT = 200;
export const DEFAULT_TRACE_TURNS = 6;
export const MAX_TRACE_SEGMENTS = 2000;
export const MAX_TRACE_BYTES = 512 * 1024;
export const MAX_LABEL = 200;
export const MAX_SUMMARY = 2000;

/** 控制面统一错误码（CLI / RPC / Skill 共用）。 */
export const BOARD_ERROR_CODES = Object.freeze([
  "UNKNOWN_HOST", "INVALID_ID", "NOT_FOUND", "AMBIGUOUS_TASK", "REVISION_CONFLICT", "BOARD_CORRUPT", "FILE_LOCKED", "UNSUPPORTED",
  "INVALID_ARGUMENT", "TASK_BOARD_FULL", "ARCHIVE_FULL", "BOARD_TOO_LARGE"
]);

export function boardError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

/** 稳定 JSON：对象键排序，便于对实际内容计算摘要（不能用长度、行数或无序拼接充当内容版本）。 */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function contentDigest(value, length = 16) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex").slice(0, length);
}

const finiteTime = (value) => (Number.isFinite(value) && value > 0 ? Math.round(value) : null);
const text = (value, limit) => (typeof value === "string" && value.trim() ? value.replace(/\s+/g, " ").trim().slice(0, limit) : null);

/**
 * 计划步骤归一为 TaskPlan：最多 50 步、每步最多 200 字、同时最多一个进行中；进度由步骤状态计算。
 * 没有真实步骤时返回 null（只有当前阶段时交给 activity 表达）。没有时间锚点的步骤不虚构耗时。
 */
export function normalizeTaskPlan(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.steps)) return null;
  const steps = [];
  let inProgress = false;
  for (const [index, step] of raw.steps.entries()) {
    if (steps.length >= MAX_PLAN_STEPS) break;
    const label = text(step?.text ?? step?.step, MAX_PLAN_STEP_TEXT);
    if (!label) continue;
    let status = PLAN_STEP_STATUSES.includes(step.status) ? step.status : "pending";
    if (status === "in_progress") {
      if (inProgress) status = "pending";
      inProgress = true;
    }
    // 数据源历史上用 start / end / inferred 表达步骤时间；推算出来的时间标记为 estimated，不当成实测耗时。
    const startedAt = finiteTime(step.startedAt ?? step.start);
    const endedAt = finiteTime(step.endedAt ?? step.end);
    const estimated = step.estimated === true || step.inferred === true;
    steps.push({
      id: typeof step.id === "string" && step.id ? step.id.slice(0, 64) : `step-${index}`,
      text: label,
      status,
      ...(startedAt ? { startedAt } : {}),
      ...(endedAt ? { endedAt } : {}),
      ...(startedAt && endedAt && endedAt >= startedAt ? { durationMs: endedAt - startedAt } : {}),
      ...(estimated ? { estimated: true } : {})
    });
  }
  if (steps.length === 0) return null;
  const active = steps.findIndex((step) => step.status === "in_progress");
  const source = PLAN_SOURCES.includes(raw.source) ? raw.source : "tool";
  const updatedAt = finiteTime(raw.updatedAt);
  const startedAt = finiteTime(raw.startedAt ?? raw.createdAt);
  const explanation = text(raw.explanation, 500);
  return {
    source,
    revision: contentDigest(steps.map(({ text: label, status }) => [label, status])),
    updatedAt,
    ...(startedAt ? { startedAt } : {}),
    ...(explanation ? { explanation } : {}),
    steps,
    active: active >= 0 ? active : null,
    completed: steps.filter((step) => step.status === "completed").length,
    total: steps.length
  };
}

// 数据源历史上用中文短语描述活动；这里只识别等待态与思考态，其余视为工具调用。
const WAITING_INPUT = /在等你|等你回答|waiting for (?:your )?(?:input|answer)/i;
const WAITING_APPROVAL = /审批|批准|approval/i;
const THINKING = /^(?:思考|thinking)/i;
const REPLYING = /^(?:回复中|replying|writing)/i;

/**
 * 活动归一为结构化 activity `{ kind, label, tool?, startedAt?, activeCount? }`：
 * 审批等待与用户输入优先于运行态；非运行状态由会话状态决定（不展示陈旧的工具名）。
 */
export function normalizeActivity(raw, status) {
  if (status === "asking") {
    const label = text(typeof raw === "string" ? raw : raw?.label, MAX_LABEL) ?? "在等你回答";
    return { kind: WAITING_APPROVAL.test(label) ? "waitingApproval" : "waitingInput", label };
  }
  if (status !== "running") {
    if (status === "idle") return { kind: "idle", label: "空闲" };
    if (status === "stopped" || status === "interrupted" || status === "stalled") return { kind: "stopped", label: status === "stalled" ? "长时间没有进展" : "已停止" };
    return null;
  }
  if (raw && typeof raw === "object") {
    const label = text(raw.label, MAX_LABEL);
    if (!label) return null;
    const kind = ACTIVITY_KINDS.includes(raw.kind) ? raw.kind : "tool";
    const startedAt = finiteTime(raw.startedAt);
    return {
      kind, label,
      ...(typeof raw.tool === "string" && raw.tool ? { tool: raw.tool.slice(0, 64) } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(Number.isSafeInteger(raw.activeCount) && raw.activeCount > 1 ? { activeCount: raw.activeCount } : {})
    };
  }
  const label = text(raw, MAX_LABEL);
  if (!label) return { kind: "thinking", label: "思考中" };
  const kind = WAITING_INPUT.test(label) ? "waitingInput" : WAITING_APPROVAL.test(label) ? "waitingApproval"
    : THINKING.test(label) ? "thinking" : REPLYING.test(label) ? "replying" : "tool";
  return { kind, label };
}

const DEGRADED_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const ENVIRONMENT_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * 降级原因 `{ code, retryable, environmentId? }`（读不到、远端环境不可用、计划读取失败等）：只留白名单字段。
 * 远端环境不可用（REMOTE_ENVIRONMENT_UNAVAILABLE）带上环境 id，界面与 CLI 能如实说明是哪一个环境读不到。
 */
export function normalizeDegraded(raw) {
  if (!raw || typeof raw !== "object") return null;
  const code = typeof raw.code === "string" && DEGRADED_CODE.test(raw.code) ? raw.code : "SOURCE_UNAVAILABLE";
  const environmentId = typeof raw.environmentId === "string" && ENVIRONMENT_TOKEN.test(raw.environmentId) ? raw.environmentId : null;
  return { code, retryable: raw.retryable !== false, ...(environmentId ? { environmentId } : {}) };
}

/** 数据源 status() 的结果 + 计划 → SessionSnapshot。读不到时给 missing 并标记 degraded（数据源在 status 上给出的原因同样保留）。 */
export function normalizeSessionSnapshot({ threadId, aliases = [], title = null, project = null, raw = null, plan = null, degraded = null }) {
  const status = SESSION_STATUSES.includes(raw?.status) ? raw.status : "missing";
  const reason = normalizeDegraded(degraded ?? raw?.degraded ?? null);
  return {
    threadId,
    aliases: [...new Set(aliases.filter((alias) => typeof alias === "string" && alias))],
    title: text(title, MAX_LABEL),
    project: project && typeof project.id === "string" ? { id: project.id, label: text(project.label, MAX_LABEL) ?? project.id } : null,
    status,
    activity: normalizeActivity(raw?.activity ?? null, status),
    plan: normalizeTaskPlan(plan),
    summary: text(raw?.summary, MAX_SUMMARY),
    updatedAt: finiteTime(raw?.updatedAt),
    turnAt: finiteTime(raw?.turnAt),
    ...(reason ? { degraded: reason } : {})
  };
}

const LANE_SET = new Set(TRACE_LANES);
const KIND_SET = new Set(SEGMENT_KINDS);
const MAX_NOTE_TEXT = 500;
const MAX_TURN_NOTES = 20;
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:%/@+-]{0,511}$/;
const count = (value) => (Number.isFinite(value) && value >= 0 ? Math.round(value) : null);
const safeToken = (value, limit = 512) => (typeof value === "string" && value.length <= limit && SAFE_TOKEN.test(value) && !value.includes("..") ? value : null);

/** 回合状态显式映射：未知取值按是否已结束退回 completed / running。 */
export function normalizeTurnStatus(status, end) {
  const mapped = typeof status === "string" ? TURN_STATUS_ALIASES[status.toLowerCase()] : undefined;
  return mapped ?? (end ? "completed" : "running");
}

function normalizeTokens(raw, keys) {
  if (!raw || typeof raw !== "object") return null;
  const tokens = {};
  for (const key of keys) tokens[key] = count(raw[key]);
  return tokens;
}

// 段落字段白名单：只保留渲染端用到的结构化字段，数据源的其它原始字段（命令参数、原始输出等）一律不透传。
function normalizeSegment(segment, index, start) {
  const tokens = normalizeTokens(segment?.tokens, ["output", "reasoning", "perSecond"]);
  const childThreadId = safeToken(segment?.childThreadId);
  const invocationId = safeToken(segment?.invocationId, 128);
  const provider = safeToken(segment?.provider, 64);
  return {
    id: typeof segment?.id === "string" && segment.id && segment.id.length <= 128 ? segment.id : `${start}:${index}`,
    kind: KIND_SET.has(segment?.kind) ? segment.kind : "tool",
    lane: LANE_SET.has(segment?.lane) ? segment.lane : "other",
    label: text(segment?.label, MAX_LABEL) ?? "",
    start: finiteTime(segment?.start) ?? start,
    end: finiteTime(segment?.end),
    failed: segment?.failed === true,
    ...(segment?.failed === true && SEGMENT_FAILURES.includes(segment?.failure) ? { failure: segment.failure } : {}),
    ...(segment?.estimated === true ? { estimated: true } : {}),
    ...(tokens ? { tokens } : {}),
    ...(childThreadId ? { childThreadId } : {}),
    ...(invocationId ? { invocationId } : {}),
    ...(provider ? { provider } : {})
  };
}

function normalizeTurn(turn, turnIndex) {
  const start = finiteTime(turn?.start) ?? 0;
  const end = finiteTime(turn?.end);
  const tokens = normalizeTokens(turn?.tokens, ["input", "output", "reasoning"]);
  const notes = (Array.isArray(turn?.notes) ? turn.notes : []).slice(-MAX_TURN_NOTES).flatMap((note) => {
    const body = text(note?.text, MAX_NOTE_TEXT);
    return body ? [{ at: finiteTime(note?.at) ?? start, text: body }] : [];
  });
  return {
    id: typeof turn?.id === "string" && turn.id && turn.id.length <= 128 ? turn.id : `turn-${start}-${turnIndex}`,
    start,
    end,
    status: normalizeTurnStatus(turn?.status, end),
    asking: turn?.asking === true,
    ttftMs: count(turn?.ttftMs),
    ...(tokens ? { tokens } : {}),
    notes,
    segments: (Array.isArray(turn?.segments) ? turn.segments : []).map((segment, index) => normalizeSegment(segment, index, start))
  };
}

const bytesOf = (value) => Buffer.byteLength(JSON.stringify(value));

/**
 * 单个回合超出字节预算时，从最早的段落（再到最早的进度说明）开始裁剪，直到整份响应落进预算。
 * 返回裁剪后的回合；budget 是留给回合数组的字节数。
 */
function fitTurn(turn, budget) {
  let segments = turn.segments;
  let notes = turn.notes;
  const size = () => bytesOf({ ...turn, segments, notes });
  if (size() <= budget) return turn;
  // 先按每段的大小一次算出要丢掉多少段，避免逐段重算 JSON。
  let excess = size() - budget;
  let drop = 0;
  while (drop < segments.length && excess > 0) { excess -= bytesOf(segments[drop]) + 1; drop += 1; }
  segments = segments.slice(drop);
  while (notes.length > 0 && size() > budget) notes = notes.slice(1);
  while (segments.length > 0 && size() > budget) segments = segments.slice(1);
  return { ...turn, segments, notes };
}

/**
 * Trace 归一：只保留白名单里的泳道布局字段（渲染端沿用），补齐 turn / segment 的稳定 id，回合状态显式映射，
 * 最多 maxTurns 轮、2,000 段、整份响应 512 KiB；超出时从最早的回合开始截掉，单个回合仍超出时从最早的段落裁剪，
 * 并标记 truncated。
 */
export function normalizeSessionTrace(raw, { threadId, plan = null, maxTurns = DEFAULT_TRACE_TURNS } = {}) {
  const sourceTurns = Array.isArray(raw?.turns) ? raw.turns : [];
  let truncated = sourceTurns.length > maxTurns;
  let turns = sourceTurns.slice(-maxTurns).map(normalizeTurn);
  const base = {
    threadId,
    model: text(raw?.model, 128),
    contextWindow: count(raw?.contextWindow),
    plan: normalizeTaskPlan(plan),
    truncated: true,
    updatedAt: finiteTime(raw?.updatedAt),
    sig: "0".repeat(16),
    now: Number.MAX_SAFE_INTEGER
  };
  // 回合数组之外（模型、计划、签名、now 等）的固定开销也算进整份响应的预算。
  const budget = MAX_TRACE_BYTES - bytesOf({ ...base, turns: [] });
  const segmentCount = () => turns.reduce((total, turn) => total + turn.segments.length, 0);
  while (turns.length > 1 && (segmentCount() > MAX_TRACE_SEGMENTS || bytesOf(turns) > budget)) {
    turns = turns.slice(1);
    truncated = true;
  }
  if (turns.length === 1) {
    let [turn] = turns;
    if (turn.segments.length > MAX_TRACE_SEGMENTS) {
      turn = { ...turn, segments: turn.segments.slice(-MAX_TRACE_SEGMENTS) };
      truncated = true;
    }
    const fitted = fitTurn(turn, budget - 2);
    if (fitted !== turn) truncated = true;
    turns = [fitted];
  }
  // 数据源明确说明读不到（例如远端环境不可用）时保留原因：空 Trace 不能被当成「没有任何回合」。
  const unavailable = normalizeDegraded(raw?.unavailable ?? null);
  const trace = {
    threadId, model: base.model, contextWindow: base.contextWindow, turns, plan: base.plan, truncated, updatedAt: base.updatedAt,
    ...(unavailable ? { unavailable } : {})
  };
  return { ...trace, sig: traceSignature(trace) };
}

/**
 * Trace 签名：覆盖回合、计划、模型、上下文窗口与子 Agent 关联（segment.childThreadId / invocationId），
 * 排除动态的 now 与只随写盘变化的 updatedAt。等长的计划内容修改也会改变签名。
 */
export function traceSignature(trace) {
  return contentDigest({
    model: trace.model ?? null,
    contextWindow: trace.contextWindow ?? null,
    turns: trace.turns ?? [],
    plan: trace.plan ? trace.plan.steps.map(({ text: label, status, startedAt, endedAt, estimated }) => [label, status, startedAt ?? null, endedAt ?? null, estimated === true]) : null,
    truncated: trace.truncated === true,
    unavailable: trace.unavailable ?? null
  });
}

export const REQUIRED_SOURCE_METHODS = Object.freeze(["canonicalId", "aliases", "status", "fingerprint", "stamp"]);

/**
 * SessionSource 接口校验：宿主数据源至少要能规范化 id、给出别名、读状态与变化指纹；
 * 计划、Trace、标题、项目、新会话发现是可选能力，缺失时控制面按能力降级（不虚构数据）。
 */
export function assertSessionSource(source, { hostId = null } = {}) {
  const missing = REQUIRED_SOURCE_METHODS.filter((name) => typeof source?.[name] !== "function");
  if (missing.length > 0) {
    throw boardError("UNSUPPORTED", `宿主 ${hostId ?? "?"} 的会话数据源缺少 ${missing.join(", ")}`, { hostId, missing });
  }
  return source;
}

/** 会话身份 `{ hostId, environmentId?, threadId }` 的稳定键，防止远端环境或多个 Provider 同 id 串读。 */
export function sessionKey({ hostId, environmentId = null, threadId }) {
  return environmentId ? `${hostId}/${environmentId}/${threadId}` : `${hostId}/${threadId}`;
}
