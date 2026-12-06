// Paseo Agent timeline → 原版任务看板 Trace（cards/tasks/trace.mjs）的数据：
//   { model, contextWindow, turns: [{ start, end, status, ttftMs, asking, segments, notes, tokens }], plan, updatedAt }
// 所有时间都是毫秒时间戳。纯逻辑，不碰 DOM、不依赖 React 与 SDK 运行时，所有 provider（Claude / Codex / Antigravity …）共用。
//
// 两种来源喂同一个记录器（TraceRecorder）：
// - 历史：timeline.refetch() 的投影条目（按 seq 排）。Paseo 把一次工具调用的 running → completed 合成一条，
//   条目的 timestamp 是最后一个源事件（完成）的时刻，起点不在条目里：取 seq 上紧挨着它之前的那个事件的时刻
//   （seqNeighborStarts），有 detail.durationMs / 输出里的「Duration: 26s」时按真实用时倒推；
//   模型段（思考 / 回复）同样以前一个事件为起点、条目时刻为终点。
// - 实时：timeline.subscribe() 的事件按到达顺序追加，工具第一次出现（running）就是真实起点，完成事件就是真实终点；
//   思考 / 回复的流式分片并进同一段；turn_started / turn_completed / usage_updated 给出回合边界与 token。
// 输出 token 与速度：回合的 usage（实时事件；历史只有最后一个已结束回合的 agent.lastUsage）÷ 模型泳道用时。

export type TraceLane = "model" | "shell" | "read" | "edit" | "search" | "web" | "agent" | "you" | "other";
export type TraceKind = "think" | "reply" | "call" | "tool";
export type TraceTurnStatus = "running" | "done" | "interrupted" | "stopped";

export interface TraceTokens {
  readonly output: number;
  readonly reasoning: number;
  readonly perSecond: number | null;
}

export interface TraceSegment {
  readonly kind: TraceKind;
  readonly lane: TraceLane;
  readonly start: number;
  readonly end: number | null;
  readonly label: string;
  readonly failed?: boolean;
  readonly tokens?: TraceTokens;
}

export interface TraceTurn {
  readonly start: number;
  readonly end: number | null;
  readonly status: TraceTurnStatus;
  readonly ttftMs: number | null;
  readonly asking: boolean;
  readonly segments: readonly TraceSegment[];
  readonly notes: readonly { readonly at: number; readonly text: string }[];
  /** output 为 null：provider 没有上报输出 token（如经 ACP 接入的 Antigravity 只报上下文用量），卡片显示「—」。 */
  readonly tokens: { readonly input: number; readonly output: number | null; readonly reasoning: number };
}

export interface TracePlanStep {
  readonly text: string;
  readonly status: "pending" | "in_progress" | "completed";
  readonly start: number | null;
  readonly end: number | null;
  readonly inferred?: boolean;
}

export interface TracePlan {
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly explanation: string | null;
  readonly steps: readonly TracePlanStep[];
}

export interface TraceData {
  readonly model: string | null;
  readonly contextWindow: number | null;
  readonly turns: readonly TraceTurn[];
  readonly plan: TracePlan | null;
  readonly updatedAt: number | null;
}

/** 只用到的那部分 timeline item（AgentTimelineItem）。 */
export interface TimelineItemLike {
  readonly type: string;
  readonly text?: unknown;
  readonly message?: unknown;
  readonly callId?: unknown;
  readonly name?: unknown;
  readonly status?: unknown;
  readonly detail?: unknown;
  readonly error?: unknown;
  readonly items?: unknown;
}

/** timeline.refetch() 的投影条目。 */
export interface TimelineEntryLike {
  readonly item: TimelineItemLike;
  readonly turnId?: string | null;
  readonly timestamp: string;
  readonly seqStart: number;
  readonly seqEnd: number;
}

export interface UsageLike {
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly outputTokens?: number;
  readonly contextWindowMaxTokens?: number;
}

/** 实时流事件（agent_stream 的 event）里用到的字段。 */
export interface StreamEventLike {
  readonly type: string;
  readonly turnId?: string;
  readonly item?: TimelineItemLike;
  readonly usage?: UsageLike;
  readonly request?: { readonly id?: unknown; readonly name?: unknown; readonly title?: unknown; readonly kind?: unknown };
  readonly requestId?: unknown;
  readonly runtimeInfo?: { readonly model?: unknown };
}

/** 收尾时用到的 Agent 快照字段（paseo.agents.list / refetch 的 agent）。 */
export interface TraceAgentLike {
  readonly status?: string;
  readonly model?: string | null;
  readonly requiresAttention?: boolean;
  readonly attentionReason?: string | null;
  readonly attentionTimestamp?: string | null;
  readonly pendingPermissions?: readonly { readonly title?: string; readonly name?: string }[] | null;
  readonly activeTurn?: { readonly turnId?: string; readonly startedAt?: string | null } | null;
  readonly lastUsage?: UsageLike | null;
  readonly runtimeInfo?: { readonly model?: string | null } | null;
}

export const MAX_TRACE_TURNS = 6;
const MAX_TURN_NOTES = 12;
const LABEL_LIMIT = 60;

type Locale = "zh-CN" | "en";

interface SegmentRec {
  kind: TraceKind;
  lane: TraceLane;
  start: number;
  end: number | null;
  label: string;
  failed: boolean;
  text: string;
  tokens?: TraceTokens;
}

interface TurnRec {
  id: string | null;
  start: number;
  end: number | null;
  status: TraceTurnStatus | null;
  closed: boolean;
  errored: boolean;
  /** 最近一个事件的时刻（模型段的默认起点，也是没有回合结束事件时的回合终点）。 */
  cursor: number;
  segments: SegmentRec[];
  /** 还能接着往里并流式分片的模型段（中间没有别的事件）。 */
  openModel: SegmentRec | null;
  tools: Map<string, SegmentRec>;
  permissions: Map<string, SegmentRec>;
  compaction: SegmentRec | null;
  notes: { at: number; text: string; segment: SegmentRec }[];
  usage: UsageLike | null;
  /** 实时看到了 turn_started：首字时间可信。 */
  liveStart: boolean;
  firstOutputAt: number | null;
}

/** live：实时事件（工具第一次出现就是起点）；history：投影条目（起点按 seq 邻居估计）；exact：投影条目但起点实时看到过。 */
type ItemMode = "live" | "history" | "exact";

interface PlanRec {
  turn: TurnRec;
  createdAt: number;
  updatedAt: number;
  steps: { text: string; status: TracePlanStep["status"]; start: number | null; end: number | null; inferred: boolean }[];
}

export function firstLine(text: unknown, limit = LABEL_LIMIT): string | null {
  if (typeof text !== "string") return null;
  const line = text
    .split("\n")
    .map((item) => item.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[`*_#>]+/g, "").replace(/^\s*[-•]\s*/, "").trim())
    .find(Boolean);
  if (!line) return null;
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

/** 回复以问句收尾：回合结束时在等你回答。 */
export function endsWithQuestion(text: unknown): boolean {
  if (typeof text !== "string") return false;
  const line = (text.trimEnd().split("\n").at(-1) ?? "").replace(/[\s*_`'"’”」』)）\]】~～。.!！:：]+$/u, "");
  return /[?？]$/u.test(line);
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function hostOf(url: string): string {
  const match = /^[a-z]+:\/\/([^/?#]+)/i.exec(url);
  return match ? match[1] : url;
}

const SHELL_NAMES = /^(bash|shell|sh|zsh|exec|exec_command|local_shell|run_command|run_terminal_cmd|terminal|command|write_stdin)$/i;

/** 工具按 detail.type（Paseo 统一后的类型）分泳道；unknown / plain_text 再按名字猜。 */
export function toolLane(name: string, detail: Record<string, unknown>): TraceLane {
  switch (detail.type) {
    case "shell":
    case "worktree_setup":
      return "shell";
    case "read":
      return "read";
    case "edit":
    case "write":
      return "edit";
    case "search":
      return detail.toolName === "web_search" ? "web" : "search";
    case "fetch":
      return "web";
    case "sub_agent":
      return "agent";
    default:
      break;
  }
  const lower = name.toLowerCase();
  if (/request_user_input|ask_?user|askuserquestion|question/.test(lower)) return "you";
  if (SHELL_NAMES.test(name) || /(^|[._])(run_command|exec_command|bash|shell)$/.test(lower)) return "shell";
  if (/web_?search|web_?fetch|fetch|browser|url|http/.test(lower)) return "web";
  if (/(^|[._])(read|view|cat|open)(_?file)?$|read_file|view_file/.test(lower)) return "read";
  if (/edit|write|patch|replace|create_file|multiedit|notebook/.test(lower)) return "edit";
  if (/grep|glob|search|find|list_dir|ls$/.test(lower)) return "search";
  if (/(^|[._])(agent|subagent|spawn_agent|task|delegate)$/.test(lower)) return "agent";
  return "other";
}

/** 工具段的文字说明（与 Codex 版 describeTool 同一种写法：动作 + 对象）。 */
export function toolLabel(name: string, detail: Record<string, unknown>, locale: Locale = "zh-CN"): string {
  const en = locale === "en";
  const pick = (zh: string, english: string) => (en ? english : zh);
  const tail = (value: string | null) => (value ? ` ${value}` : "");
  switch (detail.type) {
    case "shell": {
      const command = firstLine(str(detail.command));
      return command ? `${pick("运行", "Run")}${tail(command)}` : pick("运行命令", "Run command");
    }
    case "worktree_setup":
      return pick("准备工作区", "Set up worktree");
    case "read":
      return `${pick("读取", "Read")}${tail(baseName(str(detail.filePath)) || null)}`;
    case "edit":
      return `${pick("修改", "Edit")}${tail(baseName(str(detail.filePath)) || null)}`;
    case "write":
      return `${pick("写入", "Write")}${tail(baseName(str(detail.filePath)) || null)}`;
    case "search": {
      const query = firstLine(str(detail.query), 48);
      return detail.toolName === "web_search" ? `${pick("搜索网页", "Web search")}${tail(query)}` : `${pick("搜索", "Search")}${tail(query)}`;
    }
    case "fetch":
      return `${pick("打开", "Fetch")}${tail(hostOf(str(detail.url)) || null)}`;
    case "sub_agent": {
      const what = firstLine(str(detail.description), 48) ?? (str(detail.subAgentType) || null);
      return `${pick("子代理", "Sub-agent")}${what ? ` · ${what}` : ""}`;
    }
    case "plan":
      return pick("提出计划", "Propose plan");
    case "plain_text":
      return firstLine(str(detail.label), 48) ?? (name || pick("工具", "Tool"));
    default:
      break;
  }
  if (planInput(name, detail)) return pick("更新计划", "Update plan");
  const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
  if (mcp) return `MCP · ${mcp[1]}.${mcp[2]}`;
  return name || pick("工具", "Tool");
}

/** 工具自己报告的用时：detail.durationMs / durationSeconds，或输出开头的「Duration: 26s」。 */
export function reportedDurationMs(detail: Record<string, unknown>): number | null {
  if (typeof detail.durationMs === "number" && Number.isFinite(detail.durationMs) && detail.durationMs >= 0) return detail.durationMs;
  if (typeof detail.durationSeconds === "number" && Number.isFinite(detail.durationSeconds) && detail.durationSeconds >= 0) return detail.durationSeconds * 1000;
  const match = /^\s*Duration:\s*(\d+(?:\.\d+)?)\s*(ms|s|m)\b/i.exec(str(detail.output));
  if (!match) return null;
  const value = Number(match[1]);
  const unit = match[2].toLowerCase();
  return unit === "ms" ? value : unit === "m" ? value * 60_000 : value * 1000;
}

const STEP_STATUS: Record<string, TracePlanStep["status"]> = {
  completed: "completed",
  complete: "completed",
  done: "completed",
  in_progress: "in_progress",
  active: "in_progress",
  running: "in_progress",
};

/** todo 条目或「更新计划」类工具（update_plan / TodoWrite / update_steps）里的步骤；不是计划时返回 null。 */
export function planSteps(value: unknown): { text: string; status: TracePlanStep["status"] }[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const steps: { text: string; status: TracePlanStep["status"] }[] = [];
  for (const raw of value) {
    const step = record(raw);
    const text = firstLine(str(step.text) || str(step.content) || str(step.title) || str(step.step) || str(step.activeForm), 120);
    if (!text) continue;
    const status = step.completed === true ? "completed" : (STEP_STATUS[str(step.status).toLowerCase()] ?? "pending");
    steps.push({ text, status });
  }
  return steps.length ? steps : null;
}

function planInput(name: string, detail: Record<string, unknown>): { text: string; status: TracePlanStep["status"] }[] | null {
  if (detail.type !== "unknown" && detail.type !== undefined) return null;
  if (!/plan|todo|steps/i.test(name)) return null;
  const input = record(detail.input);
  return planSteps(input.steps ?? input.todos ?? input.plan ?? input.items);
}

function isTerminal(status: unknown): boolean {
  return status === "completed" || status === "failed" || status === "canceled";
}

export interface RecorderOptions {
  locale?: Locale;
}

/** 增量记录一个 Agent 的回合与段；history() / stream() 喂事件，build() 按 Agent 快照收尾出 Trace。 */
export class TraceRecorder {
  readonly #locale: Locale;
  readonly #turns: TurnRec[] = [];
  #plan: PlanRec | null = null;
  #model: string | null = null;
  #updatedAt: number | null = null;

  constructor(options: RecorderOptions = {}) {
    this.#locale = options.locale ?? "zh-CN";
  }

  get turnCount(): number {
    return this.#turns.length;
  }

  #text(zh: string, en: string): string {
    return this.#locale === "en" ? en : zh;
  }

  #touch(at: number): void {
    if (!Number.isFinite(at)) return;
    this.#updatedAt = this.#updatedAt === null ? at : Math.max(this.#updatedAt, at);
  }

  /** 事件归属的回合：同一个 turnId 沿用；换了 turnId（或上一回合已结束又来了不带 id 的事件）开新回合。 */
  #turnFor(turnId: string | null, at: number): TurnRec {
    const current = this.#turns.at(-1);
    if (current) {
      if (turnId && current.id === turnId) return current;
      if (!turnId && !current.closed) return current;
      if (turnId && current.id === null && !current.closed) {
        current.id = turnId;
        return current;
      }
      if (turnId) {
        const earlier = this.#turns.findLast((turn) => turn.id === turnId);
        if (earlier) return earlier;
      }
      this.#finish(current, current.cursor, null);
    }
    const turn: TurnRec = {
      id: turnId,
      start: at,
      end: null,
      status: null,
      closed: false,
      errored: false,
      cursor: at,
      segments: [],
      openModel: null,
      tools: new Map(),
      permissions: new Map(),
      compaction: null,
      notes: [],
      usage: null,
      liveStart: false,
      firstOutputAt: null,
    };
    this.#turns.push(turn);
    // 只保留最近几回合（多留一个，收尾时可能补出一个新回合）。
    while (this.#turns.length > MAX_TRACE_TURNS + 1) this.#turns.shift();
    return turn;
  }

  /** 结束一个回合：没结束的工具、等你确认的段止于结束时刻。status 为 null 时按有没有出错推断。 */
  #finish(turn: TurnRec, at: number, status: TraceTurnStatus | null): void {
    if (turn.closed) return;
    const end = Math.max(turn.start, Number.isFinite(at) ? at : turn.cursor);
    turn.end = end;
    turn.closed = true;
    turn.status = status ?? (turn.errored ? "interrupted" : "done");
    for (const segment of turn.segments) if (segment.end === null) segment.end = Math.max(segment.start, end);
    turn.openModel = null;
  }

  #modelSegment(turn: TurnRec, kind: "think" | "reply", at: number, text: string, startAt?: number | null): void {
    const open = turn.openModel;
    if (open && open.kind === kind && turn.segments.at(-1) === open) {
      open.end = Math.max(open.end ?? at, at);
      open.text += text;
      if (kind === "reply") {
        open.label = firstLine(open.text) ?? open.label;
        const note = turn.notes.find((item) => item.segment === open);
        if (note) note.text = open.label;
        else if (firstLine(open.text)) this.#note(turn, open);
      }
      turn.cursor = Math.max(turn.cursor, at);
      return;
    }
    const start = Math.max(turn.start, Math.min(startAt ?? turn.cursor, at));
    // 和上一个事件同一时刻的思考没有可画的长度（历史里常见），只推进游标；回复保留，作为进度说明。
    if (kind === "think" && at - start < 1) {
      turn.cursor = Math.max(turn.cursor, at);
      turn.firstOutputAt ??= at;
      return;
    }
    const label = kind === "reply" ? (firstLine(text) ?? this.#text("回复", "Reply")) : (firstLine(text) ?? this.#text("思考", "Thinking"));
    const segment: SegmentRec = { kind, lane: "model", start, end: at, label, failed: false, text };
    turn.segments.push(segment);
    turn.openModel = segment;
    turn.cursor = Math.max(turn.cursor, at);
    turn.firstOutputAt ??= at;
    if (kind === "reply" && firstLine(text)) this.#note(turn, segment);
  }

  #note(turn: TurnRec, segment: SegmentRec): void {
    turn.notes.push({ at: segment.start, text: segment.label, segment });
    if (turn.notes.length > MAX_TURN_NOTES) turn.notes.shift();
  }

  #tool(turn: TurnRec, item: TimelineItemLike, at: number, startAt: number | null | undefined, mode: ItemMode): void {
    const live = mode === "live";
    const name = str(item.name);
    const detail = record(item.detail);
    const callId = str(item.callId) || `${name}@${at}`;
    const terminal = isTerminal(item.status);
    const steps = planInput(name, detail);
    if (steps) this.#planUpdate(turn, steps, at);
    let segment = turn.tools.get(callId);
    if (!segment) {
      let start = Math.max(turn.start, Math.min(startAt ?? at, at));
      if (mode === "history" && terminal) {
        const reported = reportedDurationMs(detail);
        if (reported !== null) start = Math.max(turn.start, Math.min(at, at - reported));
      }
      // 实时看到工具第一次出现：之前这段是模型在组织这次调用。
      if (live && item.status === "running" && start - turn.cursor >= 1 && !this.#pendingTools(turn)) {
        const call: SegmentRec = {
          kind: "call",
          lane: "model",
          start: turn.cursor,
          end: start,
          label: `${this.#text("准备", "Prepare ")}${toolLabel(name, detail, this.#locale)}`,
          failed: false,
          text: "",
        };
        turn.segments.push(call);
        turn.firstOutputAt ??= start;
      }
      segment = {
        kind: "tool",
        lane: toolLane(name, detail),
        start,
        end: terminal ? Math.max(start, at) : null,
        label: toolLabel(name, detail, this.#locale),
        failed: item.status === "failed",
        text: "",
      };
      turn.tools.set(callId, segment);
      turn.segments.push(segment);
      turn.openModel = null;
      turn.firstOutputAt ??= start;
      turn.cursor = Math.max(turn.cursor, terminal ? at : start);
      return;
    }
    // 同一次调用的后续事件：参数补全（标签更具体）、完成或失败。
    const label = toolLabel(name, detail, this.#locale);
    if (label) segment.label = label;
    segment.lane = toolLane(name, detail);
    if (terminal && segment.end === null) {
      segment.end = Math.max(segment.start, at);
      segment.failed = item.status === "failed";
    }
    turn.openModel = null;
    if (!this.#pendingTools(turn)) turn.cursor = Math.max(turn.cursor, at);
  }

  #pendingTools(turn: TurnRec): boolean {
    for (const segment of turn.tools.values()) if (segment.end === null) return true;
    return false;
  }

  #planUpdate(turn: TurnRec, steps: { text: string; status: TracePlanStep["status"] }[], at: number): void {
    const previous = this.#plan;
    const known = new Map((previous?.steps ?? []).map((step) => [step.text, step]));
    let lastEnd: number | null = null;
    const next = steps.map((step) => {
      const old = known.get(step.text);
      let start = old?.start ?? null;
      let end = old?.end ?? null;
      let inferred = old?.inferred ?? false;
      if (step.status === "in_progress" && start === null) start = at;
      if (step.status === "completed" && end === null) {
        end = at;
        if (start === null) {
          // 没单独标过开始：从上一步完成（或计划创建）时刻算起，标为推断。
          start = lastEnd ?? previous?.createdAt ?? at;
          inferred = true;
        }
      }
      if (step.status !== "completed") end = null;
      if (end !== null) lastEnd = Math.max(lastEnd ?? end, end);
      return { text: step.text, status: step.status, start, end, inferred };
    });
    // 换了一份完全不同的计划：重新计时。
    const same = previous && next.some((step) => known.has(step.text));
    this.#plan = { turn, createdAt: same && previous ? previous.createdAt : at, updatedAt: at, steps: next };
  }

  /** 历史条目（timeline.refetch 的投影条目），按 seq 顺序。 */
  history(entries: readonly TimelineEntryLike[], options: { precise?: ReadonlyMap<number, number> } = {}): void {
    const sorted = [...entries].filter((entry) => entry?.item && Number.isFinite(Date.parse(entry.timestamp))).sort((a, b) => a.seqStart - b.seqStart);
    const starts = seqNeighborStarts(sorted);
    sorted.forEach((entry, index) => {
      const at = Date.parse(entry.timestamp);
      const precise = options.precise?.get(entry.seqStart);
      this.#item(entry.item, at, entry.turnId ?? null, precise ?? starts[index], precise !== undefined ? "exact" : "history");
    });
  }

  /** 一条实时事件（agent_stream 的 event 与 payload.timestamp）。 */
  stream(event: StreamEventLike, timestamp: string | number): void {
    const at = typeof timestamp === "number" ? timestamp : Date.parse(timestamp);
    if (!Number.isFinite(at) || !event || typeof event.type !== "string") return;
    const turnId = typeof event.turnId === "string" && event.turnId ? event.turnId : null;
    switch (event.type) {
      case "timeline":
        if (event.item) this.#item(event.item, at, turnId, undefined, "live");
        return;
      case "turn_started": {
        const current = this.#turns.at(-1);
        const fresh = !current || current.closed || (turnId !== null && current.id !== null && current.id !== turnId);
        const turn = this.#turnFor(turnId, at);
        if (fresh || turn.segments.length === 0) {
          turn.start = at;
          turn.cursor = Math.max(turn.cursor, at);
          turn.liveStart = true;
        }
        this.#touch(at);
        return;
      }
      case "turn_completed":
      case "turn_failed":
      case "turn_canceled": {
        const turn = this.#turnFor(turnId, at);
        if (event.usage) turn.usage = event.usage;
        this.#finish(turn, at, event.type === "turn_completed" ? (turn.errored ? "interrupted" : "done") : event.type === "turn_failed" ? "interrupted" : "stopped");
        this.#touch(at);
        return;
      }
      case "usage_updated": {
        const turn = this.#turnFor(turnId, at);
        if (event.usage) turn.usage = event.usage;
        return;
      }
      case "permission_requested": {
        const turn = this.#turnFor(turnId, at);
        const id = str(event.request?.id) || `permission@${at}`;
        if (turn.permissions.has(id)) return;
        const segment: SegmentRec = {
          kind: "tool",
          lane: "you",
          start: at,
          end: null,
          label: firstLine(str(event.request?.title)) ?? (str(event.request?.name) || this.#text("等你确认", "Waiting for you")),
          failed: false,
          text: "",
        };
        turn.permissions.set(id, segment);
        turn.segments.push(segment);
        turn.openModel = null;
        turn.cursor = Math.max(turn.cursor, at);
        this.#touch(at);
        return;
      }
      case "permission_resolved": {
        const id = str(event.requestId);
        for (const turn of this.#turns) {
          const segment = turn.permissions.get(id);
          if (segment && segment.end === null) {
            segment.end = Math.max(segment.start, at);
            turn.cursor = Math.max(turn.cursor, at);
          }
        }
        this.#touch(at);
        return;
      }
      case "model_changed": {
        const model = event.runtimeInfo?.model;
        if (typeof model === "string" && model) this.#model = model;
        return;
      }
      default:
        return;
    }
  }

  #item(item: TimelineItemLike, at: number, turnId: string | null, startAt: number | null | undefined, mode: ItemMode): void {
    if (!Number.isFinite(at)) return;
    switch (item.type) {
      case "user_message": {
        const current = this.#turns.at(-1);
        // 用户消息开启一个新回合（历史里每回合以它开头）；带同一 turnId 的中途补充消息不切段。
        // 没有 turnId 的 provider：上一回合已经有内容时，新的用户消息就是新回合。
        if (!turnId && current && !current.closed && current.segments.length > 0) this.#finish(current, current.cursor, null);
        const turn = this.#turnFor(turnId, at);
        if (turn !== current && turn.segments.length === 0) turn.start = at;
        else if (turn.segments.length === 0) turn.start = Math.min(turn.start, at);
        turn.cursor = Math.max(turn.cursor, at);
        turn.openModel = null;
        break;
      }
      case "reasoning":
        this.#modelSegment(this.#turnFor(turnId, at), "think", at, str(item.text), startAt);
        break;
      case "assistant_message":
        this.#modelSegment(this.#turnFor(turnId, at), "reply", at, str(item.text), startAt);
        break;
      case "tool_call":
        this.#tool(this.#turnFor(turnId, at), item, at, startAt, mode);
        break;
      case "todo": {
        const steps = planSteps(item.items);
        const turn = this.#turnFor(turnId, at);
        if (steps) this.#planUpdate(turn, steps, at);
        turn.cursor = Math.max(turn.cursor, at);
        break;
      }
      case "compaction": {
        const turn = this.#turnFor(turnId, at);
        const loading = item.status === "loading";
        if (turn.compaction && turn.compaction.end === null) {
          if (!loading) turn.compaction.end = Math.max(turn.compaction.start, at);
        } else {
          const start = Math.max(turn.start, Math.min(startAt ?? turn.cursor, at));
          const segment: SegmentRec = {
            kind: "tool",
            lane: "other",
            start: loading ? at : start,
            end: loading ? null : at,
            label: this.#text("压缩上下文", "Compact context"),
            failed: false,
            text: "",
          };
          turn.compaction = segment;
          turn.segments.push(segment);
        }
        turn.openModel = null;
        turn.cursor = Math.max(turn.cursor, at);
        break;
      }
      case "error": {
        const turn = this.#turnFor(turnId, at);
        turn.errored = true;
        turn.cursor = Math.max(turn.cursor, at);
        break;
      }
      default:
        return;
    }
    this.#touch(at);
  }

  /** 按 Agent 快照收尾：最后一回合是否还在进行、是否在等你、token 与速度。now 用来补出刚开始还没有事件的回合。 */
  build(agent: TraceAgentLike | null | undefined, now: number): TraceData {
    const running = agent?.status === "running" || agent?.status === "initializing";
    const waiting = (agent?.requiresAttention === true && agent.attentionReason === "permission") || (agent?.pendingPermissions?.length ?? 0) > 0;
    const activeStart = Date.parse(agent?.activeTurn?.startedAt ?? "");
    const activeId = agent?.activeTurn?.turnId ?? null;
    const turns = this.#turns.slice(-MAX_TRACE_TURNS);
    const out: TraceTurn[] = [];
    const last = turns.at(-1) ?? null;
    // 进行中的回合还没有任何事件（刚发出消息）：按 activeTurn 补一个回合。
    const synthetic =
      running && (!last || last.closed || (activeId !== null && last.id !== null && last.id !== activeId && Number.isFinite(activeStart) && activeStart > last.cursor))
        ? { start: Number.isFinite(activeStart) ? activeStart : (last?.cursor ?? now) }
        : null;
    turns.forEach((turn, index) => {
      const isLast = index === turns.length - 1 && !synthetic;
      out.push(this.#emit(turn, isLast, running, waiting, agent, now));
    });
    if (synthetic) {
      out.push({
        start: Math.min(synthetic.start, now),
        end: null,
        status: "running",
        ttftMs: null,
        asking: waiting,
        segments: waiting ? [] : [{ kind: "think", lane: "model", start: Math.min(synthetic.start, now), end: null, label: this.#text("思考中", "Thinking") }],
        notes: [],
        tokens: { input: 0, output: null, reasoning: 0 },
      });
    }
    const plan = this.#plan && this.#planVisible(this.#plan) ? this.#planOut(this.#plan) : null;
    const usage = agent?.lastUsage ?? null;
    return {
      model: (typeof agent?.model === "string" && agent.model) || (typeof agent?.runtimeInfo?.model === "string" && agent.runtimeInfo.model) || this.#model,
      contextWindow: typeof usage?.contextWindowMaxTokens === "number" ? usage.contextWindowMaxTokens : null,
      turns: out.slice(-MAX_TRACE_TURNS),
      plan,
      updatedAt: this.#updatedAt,
    };
  }

  #planVisible(plan: PlanRec): boolean {
    const last = this.#turns.at(-1);
    if (plan.turn === last) return true;
    // 上一回合列的计划还没做完（例如回合被打断后继续）：照常显示。
    return plan.steps.some((step) => step.status !== "completed") && this.#turns.indexOf(plan.turn) === this.#turns.length - 2;
  }

  #planOut(plan: PlanRec): TracePlan {
    return {
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
      explanation: null,
      steps: plan.steps.map((step) => ({ text: step.text, status: step.status, start: step.start, end: step.end, ...(step.inferred ? { inferred: true } : {}) })),
    };
  }

  #emit(turn: TurnRec, isLast: boolean, running: boolean, waiting: boolean, agent: TraceAgentLike | null | undefined, now: number): TraceTurn {
    const live = isLast && running && !turn.closed;
    let end: number | null = turn.end;
    let status: TraceTurnStatus = turn.status ?? "done";
    if (live) {
      end = null;
      status = "running";
    } else if (!turn.closed) {
      end = Math.max(turn.start, turn.cursor);
      status = isLast && agent?.status === "error" ? "interrupted" : turn.errored ? "interrupted" : "done";
    }
    const stop = end ?? null;
    const segments: TraceSegment[] = [];
    const open = live && !this.#pendingTools(turn) && ![...turn.permissions.values()].some((segment) => segment.end === null);
    const trailing = turn.segments.at(-1);
    for (const segment of turn.segments) {
      const start = Math.max(turn.start, stop === null ? segment.start : Math.min(segment.start, stop));
      let segEnd = segment.end;
      if (segEnd === null && stop !== null) segEnd = stop;
      if (segEnd !== null) segEnd = Math.max(start, stop === null ? segEnd : Math.min(segEnd, stop));
      // 进行中的回合最后一段是还在流式输出的思考 / 回复：画成还在生长。
      if (open && segment === trailing && segment === turn.openModel) segEnd = null;
      segments.push({
        kind: segment.kind,
        lane: segment.lane,
        start,
        end: segEnd,
        label: segment.label,
        ...(segment.failed ? { failed: true } : {}),
      });
    }
    // 在等你审批 / 回答，但没看到 permission_requested（历史里读到的）：补一段「等你」。
    if (live && waiting && ![...turn.permissions.values()].some((segment) => segment.end === null)) {
      const asked = Date.parse(agent?.attentionTimestamp ?? "");
      const request = agent?.pendingPermissions?.[0];
      segments.push({
        kind: "tool",
        lane: "you",
        start: Math.max(turn.start, Math.min(Number.isFinite(asked) ? asked : turn.cursor, now)),
        end: null,
        label: firstLine(request?.title ?? "") ?? (request?.name || this.#text("等你确认", "Waiting for you")),
      });
    }
    if (open && !(trailing && trailing === turn.openModel) && !waiting) {
      segments.push({ kind: "think", lane: "model", start: Math.max(turn.start, Math.min(turn.cursor, now)), end: null, label: this.#text("思考中", "Thinking") });
    }
    // token：实时事件给的回合 usage；历史只有最后一个已结束回合可以用 agent.lastUsage。
    const usage = turn.usage ?? (isLast && !live && agent?.lastUsage ? agent.lastUsage : null);
    const reported = typeof usage?.outputTokens === "number" && Number.isFinite(usage.outputTokens);
    const output = reported ? Math.max(0, Math.round(usage!.outputTokens as number)) : null;
    const input = Math.max(0, Math.round((usage?.inputTokens ?? 0) + (usage?.cachedInputTokens ?? 0)));
    if (output !== null && output > 0) {
      const busy = segments.filter((segment) => segment.lane === "model" && segment.end !== null).reduce((sum, segment) => sum + ((segment.end as number) - segment.start), 0);
      const tail = segments.findLastIndex((segment) => segment.lane === "model" && segment.end !== null);
      if (tail >= 0) segments[tail] = { ...segments[tail], tokens: { output, reasoning: 0, perSecond: busy > 0 ? Math.round((output * 1000) / busy) : null } };
    }
    const lastReply = turn.segments.findLast((segment) => segment.kind === "reply");
    const asking = isLast && (waiting || (!live && endsWithQuestion(lastReply?.text)));
    // 回合已结束时，最后一条回复是最终答复，不算进度说明。
    const notes = turn.notes
      .filter((note) => live || note.segment !== lastReply)
      .map((note) => ({ at: note.at, text: note.text }));
    const ttftMs = turn.liveStart && turn.firstOutputAt !== null ? Math.max(0, turn.firstOutputAt - turn.start) : null;
    return { start: turn.start, end, status, ttftMs, asking, segments, notes, tokens: { input, output, reasoning: 0 } };
  }
}

/**
 * 历史条目的起点估计：seq 上紧挨着这条之前的那些事件（seqEnd 小于本条 seqStart）里最晚的时刻。
 * 合并后的工具条目时间戳是完成时刻，中间夹着并行的其它条目，所以不能简单取「上一条」的时间。
 */
export function seqNeighborStarts(entries: readonly TimelineEntryLike[]): (number | null)[] {
  const byEnd = entries.map((entry, index) => ({ end: entry.seqEnd, at: Date.parse(entry.timestamp), index })).sort((a, b) => a.end - b.end);
  const result: (number | null)[] = new Array(entries.length).fill(null);
  const order = entries.map((entry, index) => ({ start: entry.seqStart, index })).sort((a, b) => a.start - b.start);
  let pointer = 0;
  let latest: number | null = null;
  for (const { start, index } of order) {
    while (pointer < byEnd.length && byEnd[pointer].end < start) {
      const at = byEnd[pointer].at;
      if (Number.isFinite(at)) latest = latest === null ? at : Math.max(latest, at);
      pointer += 1;
    }
    result[index] = latest;
  }
  return result;
}

/**
 * Trace 内容的签名：内容不变签名就不变，长轮询据此判断有没有新东西。
 * 不含 now / updatedAt（流式输出每个分片都会推进 updatedAt，浮层上却看不出变化，不必为它重画）。
 */
export function traceSignature(data: TraceData): string {
  const { updatedAt: _updatedAt, now: _now, sig: _sig, ...content } = data as TraceData & { now?: unknown; sig?: unknown };
  const text = JSON.stringify(content);
  // FNV-1a 的两路 32 位哈希拼成 16 个十六进制字符，与 Codex 版 sha1 截断的长度一致。
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ text.length;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x5bd1e995) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}
