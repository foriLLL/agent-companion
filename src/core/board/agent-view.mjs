import { ACTIVITY_KINDS, PLAN_SOURCES, PLAN_STEP_STATUSES, SEGMENT_KINDS, TRACE_LANES, TURN_STATUSES, SESSION_STATUSES } from "./contracts.mjs";

/**
 * Agent 控制面出口的严格白名单（`agent-companion board …`、`agent-companion action tasks …` 的读写返回）。
 *
 * 页面（任务卡片）展示的是用户自己的界面，可以带宿主给出的活动说明、进度说明与 Trace 段落文字；
 * 交给 Agent 的结果只保留结构化的安全字段，逐字段复制，从不展开（`...`）任何来源对象：
 * - 活动只给类别（kind / category）、可识别的工具类型与通用说明，不含命令参数、路径、token 或推理文本；
 * - Trace 只给泳道、段落类型、通用类别说明、时间、failed / estimated、子 Agent 关联与 provider，
 *   不含原始参数、推理文本与自由文本的进度说明（notes）；
 * - 任务不含回复摘要（summary）与项目路径（projectId）。
 * 未知字段一律丢弃；新增对外字段必须在这里显式加入。
 */

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:%-]{0,511}$/;
const SAFE_IDENTIFIER = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const SAFE_PROVIDER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9 _.:/@+-]{0,127}$/;
const SAFE_TOKEN = /^[A-Za-z0-9_-]{6,64}$/;
const SAFE_DIGEST = /^[0-9a-f]{8,64}$/;
const LANES = new Set(TRACE_LANES);
const KINDS = new Set(SEGMENT_KINDS);
const TURNS = new Set(TURN_STATUSES);
const STATUSES = new Set(SESSION_STATUSES);

const time = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);
const count = (value) => (Number.isFinite(value) && value >= 0 ? Math.round(value) : null);
const bool = (value) => value === true;
const safeId = (value) => (typeof value === "string" && SAFE_ID.test(value) && !value.includes("..") ? value : null);
const pick = (value, pattern) => (typeof value === "string" && pattern.test(value) ? value : null);
const plainText = (value, limit) => (typeof value === "string" && value.trim() ? value.replace(/\s+/g, " ").trim().slice(0, limit) : null);

// 活动类别（与 Trace 泳道同一套词汇）→ 通用说明。
const CATEGORY_LABELS = Object.freeze({
  model: "模型输出", shell: "运行命令", read: "读取文件", edit: "修改文件", search: "搜索",
  web: "查网页", agent: "子代理", you: "等你处理", other: "调用工具"
});
const KIND_LABELS = Object.freeze({
  thinking: "思考中", replying: "回复中", command: "运行命令", waitingApproval: "等待审批", waitingInput: "等待回复",
  idle: "空闲", stopped: "已停止"
});
const KIND_CATEGORY = Object.freeze({
  thinking: "model", replying: "model", command: "shell", waitingApproval: "you", waitingInput: "you"
});
// 只从宿主说明的开头动词推断类别；说明本身不外传。
const CATEGORY_PATTERNS = Object.freeze([
  ["shell", /^(?:运行|执行|run\b|exec)/i],
  ["read", /^(?:读取|查看文件|查看图片|read\b|view\b)/i],
  ["edit", /^(?:修改|新建|删除|编辑|写入|创建|edit\b|write\b|patch\b)/i],
  ["web", /^(?:查网页|搜索网页|操作浏览器|web\b|browse)/i],
  ["search", /^(?:搜索|查找|search\b|grep\b|find\b)/i],
  ["agent", /^(?:派出子代理|等待子代理|给子代理|查看子代理|打断子代理|子代理|agent\b|subagent)/i]
]);

function categoryOf(activity) {
  const fixed = KIND_CATEGORY[activity.kind];
  if (fixed) return fixed;
  if (activity.kind !== "tool") return null;
  const label = typeof activity.label === "string" ? activity.label : "";
  return CATEGORY_PATTERNS.find(([, pattern]) => pattern.test(label))?.[0] ?? "other";
}

/** 活动：只给类别、可识别的工具类型与通用说明。 */
export function agentActivity(activity) {
  if (!activity || typeof activity !== "object" || !ACTIVITY_KINDS.includes(activity.kind)) return null;
  const category = categoryOf(activity);
  const tool = pick(activity.tool, SAFE_IDENTIFIER);
  const startedAt = time(activity.startedAt);
  return {
    kind: activity.kind,
    label: KIND_LABELS[activity.kind] ?? CATEGORY_LABELS[category] ?? CATEGORY_LABELS.other,
    ...(category ? { category } : {}),
    ...(tool ? { tool } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(Number.isSafeInteger(activity.activeCount) && activity.activeCount > 1 ? { activeCount: activity.activeCount } : {})
  };
}

/** 计划：步骤本身就是宿主给出的进度（每步不超过 200 字），不含解释说明（explanation）。 */
export function agentPlan(plan) {
  if (!plan || typeof plan !== "object" || !Array.isArray(plan.steps)) return null;
  const steps = plan.steps.flatMap((step) => {
    const text = plainText(step?.text, 200);
    if (!text) return [];
    const startedAt = time(step.startedAt);
    const endedAt = time(step.endedAt);
    const durationMs = count(step.durationMs);
    return [{
      id: plainText(step.id, 64) ?? "",
      text,
      status: PLAN_STEP_STATUSES.includes(step.status) ? step.status : "pending",
      ...(startedAt ? { startedAt } : {}),
      ...(endedAt ? { endedAt } : {}),
      ...(durationMs !== null ? { durationMs } : {}),
      ...(step.estimated === true ? { estimated: true } : {})
    }];
  });
  const startedAt = time(plan.startedAt);
  return {
    source: PLAN_SOURCES.includes(plan.source) ? plan.source : "tool",
    revision: pick(plan.revision, SAFE_DIGEST),
    updatedAt: time(plan.updatedAt),
    ...(startedAt ? { startedAt } : {}),
    steps,
    active: Number.isSafeInteger(plan.active) && plan.active >= 0 && plan.active < steps.length ? plan.active : null,
    completed: steps.filter((step) => step.status === "completed").length,
    total: steps.length
  };
}

function agentDegraded(degraded) {
  if (!degraded || typeof degraded !== "object") return null;
  const environmentId = pick(degraded.environmentId, /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
  return {
    code: pick(degraded.code, /^[A-Z][A-Z0-9_]{0,63}$/) ?? "SOURCE_UNAVAILABLE", retryable: degraded.retryable === true,
    ...(environmentId ? { environmentId } : {})
  };
}

/** 看板记录（撤销移除时返回的原记录等）：只含看板自己的字段。 */
export function agentRecord(record) {
  if (!record || typeof record !== "object") return null;
  return {
    threadId: safeId(record.threadId),
    customName: plainText(record.customName, 200),
    suggestedName: plainText(record.suggestedName, 200),
    group: plainText(record.group, 200),
    color: Number.isInteger(record.color) ? record.color : 0,
    pinned: bool(record.pinned),
    addedAt: time(record.addedAt),
    seenAt: time(record.seenAt),
    archivedAt: time(record.archivedAt),
    ...(record.keepArchived === true ? { keepArchived: true } : {})
  };
}

/** 任务视图。 */
export function agentTask(task) {
  if (!task || typeof task !== "object") return null;
  const status = STATUSES.has(task.status) ? task.status : "missing";
  const degraded = agentDegraded(task.degraded);
  return {
    threadId: safeId(task.threadId),
    aliases: (Array.isArray(task.aliases) ? task.aliases : []).map(safeId).filter(Boolean),
    name: plainText(task.name, 200) ?? "",
    customName: plainText(task.customName, 200),
    suggestedName: plainText(task.suggestedName, 200),
    group: plainText(task.group, 200),
    color: Number.isInteger(task.color) ? task.color : 0,
    pinned: bool(task.pinned),
    addedAt: time(task.addedAt),
    seenAt: time(task.seenAt),
    archivedAt: time(task.archivedAt),
    archived: bool(task.archived),
    ...(task.keepArchived === true ? { keepArchived: true } : {}),
    status,
    hostStatus: STATUSES.has(task.hostStatus) ? task.hostStatus : status,
    activity: agentActivity(task.activity),
    plan: agentPlan(task.plan),
    updatedAt: time(task.updatedAt),
    turnAt: time(task.turnAt),
    unread: bool(task.unread),
    archivePending: bool(task.archivePending),
    ...(degraded ? { degraded } : {})
  };
}

/** list 的看板视图。 */
export function agentBoardView(view) {
  return {
    hostId: plainText(view?.hostId, 64),
    revision: Number.isSafeInteger(view?.revision) ? view.revision : 0,
    epoch: plainText(view?.epoch, 64),
    ...(time(view?.epochAt) ? { epochAt: view.epochAt } : {}),
    viewSeq: Number.isSafeInteger(view?.viewSeq) ? view.viewSeq : 0,
    archived: bool(view?.archived),
    tasks: (Array.isArray(view?.tasks) ? view.tasks : []).map(agentTask),
    activeCount: count(view?.activeCount) ?? 0,
    archivedCount: count(view?.archivedCount) ?? 0,
    ...(view?.reconcilePending === true ? { reconcilePending: true } : {}),
    sig: pick(view?.sig, SAFE_DIGEST)
  };
}

function agentSegment(segment) {
  const lane = LANES.has(segment?.lane) ? segment.lane : "other";
  const kind = KINDS.has(segment?.kind) ? segment.kind : "tool";
  const childThreadId = safeId(segment?.childThreadId);
  const provider = pick(segment?.provider, SAFE_PROVIDER);
  return {
    id: plainText(segment?.id, 128) ?? "",
    kind,
    lane,
    // 通用类别说明：思考 / 回复看段落类型，工具看泳道；宿主原始说明（命令、路径、推理文本）不外传。
    label: kind === "think" ? "思考" : kind === "reply" ? "回复" : kind === "call" ? "组织调用" : CATEGORY_LABELS[lane],
    start: time(segment?.start),
    end: time(segment?.end),
    failed: bool(segment?.failed),
    ...(segment?.estimated === true ? { estimated: true } : {}),
    ...(childThreadId ? { childThreadId } : {}),
    ...(provider ? { provider } : {})
  };
}

function agentTurn(turn) {
  const tokens = turn?.tokens && typeof turn.tokens === "object"
    ? { input: count(turn.tokens.input), output: count(turn.tokens.output), reasoning: count(turn.tokens.reasoning) }
    : null;
  return {
    id: plainText(turn?.id, 128) ?? "",
    start: time(turn?.start),
    end: time(turn?.end),
    status: TURNS.has(turn?.status) ? turn.status : (turn?.end ? "completed" : "running"),
    asking: bool(turn?.asking),
    ttftMs: count(turn?.ttftMs),
    ...(tokens ? { tokens } : {}),
    segments: (Array.isArray(turn?.segments) ? turn.segments : []).map(agentSegment)
  };
}

/** 泳道 Trace。 */
export function agentTrace(trace) {
  if (!trace || typeof trace !== "object") return null;
  return {
    threadId: safeId(trace.threadId),
    model: pick(trace.model, SAFE_MODEL),
    contextWindow: count(trace.contextWindow),
    turns: (Array.isArray(trace.turns) ? trace.turns : []).map(agentTurn),
    plan: agentPlan(trace.plan),
    truncated: bool(trace.truncated),
    updatedAt: time(trace.updatedAt),
    sig: pick(trace.sig, SAFE_DIGEST),
    ...(trace.unavailable ? { unavailable: agentDegraded(trace.unavailable) } : {}),
    ...(time(trace.now) ? { now: trace.now } : {})
  };
}

/** get 的结果。 */
export function agentTaskDetail(result) {
  return {
    hostId: plainText(result?.hostId, 64),
    revision: Number.isSafeInteger(result?.revision) ? result.revision : 0,
    task: agentTask(result?.task),
    ...(result && Object.hasOwn(result, "trace") ? { trace: agentTrace(result.trace) } : {})
  };
}

/** sessions 的结果。 */
export function agentSessions(result) {
  return {
    hostId: plainText(result?.hostId, 64),
    total: count(result?.total) ?? 0,
    sessions: (Array.isArray(result?.sessions) ? result.sessions : []).map((entry) => ({
      threadId: safeId(entry?.threadId),
      title: plainText(entry?.title, 200),
      onBoard: bool(entry?.onBoard),
      archived: bool(entry?.archived)
    }))
  };
}

/** 写操作的结果：revision、是否改动、操作细节，以及修改后的任务摘要。 */
export function agentMutation(result) {
  const out = {
    hostId: plainText(result?.hostId, 64),
    revision: Number.isSafeInteger(result?.revision) ? result.revision : 0,
    changed: bool(result?.changed)
  };
  const threadId = safeId(result?.threadId);
  if (threadId) out.threadId = threadId;
  for (const flag of ["added", "unarchived", "restored"]) if (typeof result?.[flag] === "boolean") out[flag] = result[flag];
  if (result?.skipped === "suppressed") out.skipped = "suppressed";
  if (time(result?.seenAt)) out.seenAt = result.seenAt;
  if (Array.isArray(result?.archived)) out.archived = result.archived.map(safeId).filter(Boolean);
  if (Array.isArray(result?.removed)) out.removed = result.removed.map(safeId).filter(Boolean);
  else if (result?.removed && typeof result.removed === "object") {
    out.removed = {
      token: pick(result.removed.token, SAFE_TOKEN),
      index: Number.isSafeInteger(result.removed.index) ? result.removed.index : 0,
      task: agentRecord(result.removed.task)
    };
  }
  if (result?.task) out.task = agentTask(result.task);
  return out;
}
