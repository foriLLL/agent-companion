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
export const TURN_STATUSES = Object.freeze(["running", "completed", "failed", "stopped", "stalled"]);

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
const THINKING = /^(?:思考中|thinking)/i;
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

/** 数据源 status() 的结果 + 计划 → SessionSnapshot。读不到时给 missing 并标记 degraded。 */
export function normalizeSessionSnapshot({ threadId, aliases = [], title = null, project = null, raw = null, plan = null, degraded = null }) {
  const status = SESSION_STATUSES.includes(raw?.status) ? raw.status : "missing";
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
    ...(degraded ? { degraded } : {})
  };
}

const LANE_SET = new Set(TRACE_LANES);

/**
 * Trace 归一：保留数据源给出的泳道布局字段（渲染端沿用），补齐 turn / segment 的稳定 id，
 * 最多 maxTurns 轮、2,000 段、512 KiB；超出时从最早的回合开始截掉并标记 truncated。
 */
export function normalizeSessionTrace(raw, { threadId, plan = null, maxTurns = DEFAULT_TRACE_TURNS } = {}) {
  const sourceTurns = Array.isArray(raw?.turns) ? raw.turns : [];
  let truncated = sourceTurns.length > maxTurns;
  let turns = sourceTurns.slice(-maxTurns).map((turn, turnIndex) => {
    const start = finiteTime(turn?.start) ?? 0;
    const segments = (Array.isArray(turn?.segments) ? turn.segments : []).map((segment, index) => ({
      ...segment,
      id: typeof segment?.id === "string" && segment.id ? segment.id : `${start}:${index}`,
      lane: LANE_SET.has(segment?.lane) ? segment.lane : "other",
      label: text(segment?.label, MAX_LABEL) ?? "",
      start: finiteTime(segment?.start) ?? start,
      end: finiteTime(segment?.end),
      failed: segment?.failed === true
    }));
    return {
      ...turn,
      id: typeof turn?.id === "string" && turn.id ? turn.id : `turn-${start}-${turnIndex}`,
      start,
      end: finiteTime(turn?.end),
      status: TURN_STATUSES.includes(turn?.status) ? turn.status : (turn?.end ? "completed" : "running"),
      segments
    };
  });
  const segmentCount = () => turns.reduce((total, turn) => total + turn.segments.length, 0);
  while (turns.length > 1 && (segmentCount() > MAX_TRACE_SEGMENTS || Buffer.byteLength(JSON.stringify(turns)) > MAX_TRACE_BYTES)) {
    turns = turns.slice(1);
    truncated = true;
  }
  if (turns.length === 1 && turns[0].segments.length > MAX_TRACE_SEGMENTS) {
    turns = [{ ...turns[0], segments: turns[0].segments.slice(-MAX_TRACE_SEGMENTS) }];
    truncated = true;
  }
  const trace = {
    threadId,
    model: typeof raw?.model === "string" ? raw.model : null,
    contextWindow: Number.isFinite(raw?.contextWindow) ? raw.contextWindow : null,
    turns,
    plan: normalizeTaskPlan(plan),
    truncated,
    updatedAt: finiteTime(raw?.updatedAt)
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
    truncated: trace.truncated === true
  });
}

const REQUIRED_SOURCE_METHODS = Object.freeze(["canonicalId", "aliases", "status", "fingerprint", "stamp"]);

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
