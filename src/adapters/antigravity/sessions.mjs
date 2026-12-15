import { open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { applyPlanEvents, createPlanState, currentPlan, planFromMessage } from "../../codex-plan.mjs";
import { createStatCache, fileIdentity, walIdentity, watchFiles } from "../shared/sessions/file-watch.mjs";
import { STALLED_AFTER_MS, endsWithQuestion, firstLine } from "../shared/sessions/text.mjs";
import { querySqlite } from "../../sqlite.mjs";

export { querySqlite };

// 只读 Antigravity 本机会话数据，接口与 CodexSessions 一致，任务看板换个数据源就能用：
// - conversation_summaries.db：Hub 侧栏用的会话摘要（标题、运行状态、等你处理的步骤、任务进度），
//   raw_summary 列是 exa.jetski_cortex_pb.CascadeTrajectorySummary（protobuf），这里按字段号容错解码。
//   索引查询分页、不带 raw_summary；只有本次要读的会话才在同一条查询里带上并解码（库没变时零 SQL）；
// - brain/<id>/.system_generated/logs/transcript.jsonl：会话步骤记录，Trace、回复摘要与 companion-plan 计划用，
//   按文件身份缓存解析结果（没变时零读取）；brain/<id>/task.md：Antigravity 的任务清单（真实结构化步骤）。
// 不连语言服务器（要 CSRF token），不写任何文件。

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRANSCRIPT_TAIL = [512 * 1024, 4 * 1024 * 1024];
// 摘要（回复、活动、companion-plan）冷启动时至少带上的尾部上下文；回合开头更早时一直回溯到回合开头（没有上限）。
const DIGEST_CONTEXT_BYTES = 512 * 1024;
// 摘要按块读取（冷启动回溯与增量推进都是），内存占用与 transcript 大小无关。
const DIGEST_CHUNK_BYTES = 4 * 1024 * 1024;
// 行首（正文字段之前）：step_index / source / type / status / created_at 都在这里。
const STEP_HEAD_BYTES = 1024;
// 超过这个长度的工具结果行（GENERIC）不整行解析：摘要只用得到它的类型。
const LARGE_LINE_BYTES = 64 * 1024;
const TURN_MARKERS = [Buffer.from('"type":"USER_INPUT"'), Buffer.from('"type": "USER_INPUT"')];
// 冷启动回溯的回合数：当前回合 + 上一回合（没做完的计划延续一个回合）。
const PLAN_TURNS = 2;
// 摘要里保留的最近步骤数（只留看板用得到的小字段）。
const DIGEST_RECENT_STEPS = 40;
const ANCHOR_BYTES = 64;
const MAX_TRACE_TURNS = 6;
const DAY_MS = 86_400_000;
// CascadeRunStatus：IDLE 1 / RUNNING 2 / CANCELING 3 / BUSY 4。
const RUNNING_STATUS = new Set([2, 3, 4]);
const RUN_STATUS_NAMES = { CASCADE_RUN_STATUS_IDLE: 1, CASCADE_RUN_STATUS_RUNNING: 2, CASCADE_RUN_STATUS_CANCELING: 3, CASCADE_RUN_STATUS_BUSY: 4 };
// 回复没有结束时间：旧回合的最后一段回复按输出 token 估一个时长（只用于画 Trace）。
const ESTIMATED_TOKENS_PER_SECOND = 60;
// 子会话创建时间与发起它的工具段开始时间之间允许的误差（步骤时间只有秒级）。
const CHILD_MATCH_SLACK_MS = 2000;

export function defaultAntigravityDataDir({ env = process.env, home = homedir() } = {}) {
  const custom = env.AGENT_COMPANION_ANTIGRAVITY_DATA_DIR;
  return custom && isAbsolute(custom) ? custom : join(home, ".gemini", "antigravity");
}

// ---------- protobuf ----------

// 只认 varint / 64 位 / 长度前缀 / 32 位四种 wire type；任何越界或未知类型都当作这段数据坏了，返回已读出的部分。
function readVarint(buffer, offset) {
  let value = 0;
  let scale = 1;
  for (let index = offset; index < buffer.length && index < offset + 10; index += 1) {
    const byte = buffer[index];
    value += (byte & 0x7f) * scale;
    scale *= 128;
    if (byte < 0x80) return [value, index + 1];
  }
  return [null, buffer.length];
}

export function decodeMessage(buffer) {
  const fields = new Map();
  let offset = 0;
  while (offset < buffer.length) {
    const [key, next] = readVarint(buffer, offset);
    if (key === null) break;
    const field = Math.floor(key / 8);
    const wire = key % 8;
    let value;
    offset = next;
    if (wire === 0) {
      [value, offset] = readVarint(buffer, offset);
      if (value === null) break;
    } else if (wire === 2) {
      const [length, start] = readVarint(buffer, offset);
      if (length === null || start + length > buffer.length) break;
      value = buffer.subarray(start, start + length);
      offset = start + length;
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      if (offset + size > buffer.length) break;
      value = buffer.subarray(offset, offset + size);
      offset += size;
    } else break;
    if (!fields.has(field)) fields.set(field, []);
    fields.get(field).push(value);
  }
  return message(fields);
}

const EMPTY = message(new Map());
function message(fields) {
  const last = (field) => fields.get(field)?.at(-1);
  return {
    has: (field) => fields.has(field),
    int: (field) => (typeof last(field) === "number" ? last(field) : null),
    bool: (field) => last(field) === 1,
    str: (field) => (Buffer.isBuffer(last(field)) ? last(field).toString("utf8") : null),
    msg: (field) => (Buffer.isBuffer(last(field)) ? decodeMessage(last(field)) : EMPTY),
    msgs: (field) => (fields.get(field) ?? []).filter(Buffer.isBuffer).map(decodeMessage),
    // google.protobuf.Timestamp { 1 seconds, 2 nanos } → 毫秒
    time: (field) => {
      const value = last(field);
      if (!Buffer.isBuffer(value)) return null;
      const stamp = decodeMessage(value);
      const seconds = stamp.int(1);
      return seconds ? seconds * 1000 + Math.floor((stamp.int(2) ?? 0) / 1e6) : null;
    }
  };
}

const clip = (text, limit = 120) => firstLine(typeof text === "string" ? text : "", limit);
const pathName = (value) => {
  if (typeof value !== "string" || !value) return null;
  try {
    const raw = value.startsWith("file:") ? decodeURIComponent(new URL(value).pathname) : value;
    return basename(raw.replace(/\\/g, "/")) || null;
  } catch { return basename(value.replace(/\\/g, "/")) || null; }
};

// 等你处理的那一步在等什么：RequestedInteraction 是 oneof，按字段号认几种常见的，其余给笼统说法。
function describeWaiting(step) {
  const interaction = step.msg(56);
  const call = step.msg(5).msg(4);
  let args = {};
  try { args = JSON.parse(call.str(3) ?? "{}") ?? {}; } catch {}
  if (interaction.has(22)) {
    const question = interaction.msg(22).msgs(1).map((entry) => entry.str(1)).find(Boolean);
    return clip(question) ?? "有问题要问你";
  }
  if (interaction.has(21)) {
    const spec = interaction.msg(21);
    return clip(spec.str(5) ?? spec.str(4)) ?? "需要你授权";
  }
  if (interaction.has(19)) return `要访问 ${pathName(interaction.msg(19).str(1)) ?? "文件"}，等你允许`;
  if (interaction.has(3)) return clip(args.CommandLine ?? args.command) ? `要运行 ${clip(args.CommandLine ?? args.command)}` : "要运行命令，等你确认";
  if (interaction.has(20)) return clip(interaction.msg(20).str(3)) ?? "MCP 需要你确认";
  if (interaction.has(18)) return "要调用 MCP 工具，等你确认";
  if ([4, 7, 8, 9, 13, 14, 15, 17].some((field) => interaction.has(field))) return "要操作浏览器，等你确认";
  const notify = step.msg(94);
  if (step.has(94)) return clip(notify.str(2)) ?? "在等你回复";
  return "在等你处理";
}

/** raw_summary（CascadeTrajectorySummary）里看板用得到的部分；解不出来的字段为 null。 */
export function decodeSummary(buffer) {
  const summary = decodeMessage(buffer);
  const stepOf = (entry) => entry.msg(1);
  const waiting = summary.msgs(8).map((entry) => {
    const step = stepOf(entry);
    return { index: entry.int(2), at: step.msg(5).time(1), text: describeWaiting(step) };
  });
  const boundaryStep = stepOf(summary.msg(14));
  const boundary = boundaryStep.msg(93);
  const notifyStep = stepOf(summary.msg(12));
  const notify = notifyStep.msg(94);
  const annotations = summary.msg(15);
  return {
    title: summary.str(1),
    steps: summary.int(2),
    modifiedAt: summary.time(3),
    status: summary.int(5),
    createdAt: summary.time(7),
    waiting,
    userInputAt: summary.time(10),
    notify: summary.has(12) ? { text: notify.str(2), blocking: notify.bool(3), askForFeedback: notify.bool(7), at: notifyStep.msg(5).time(1) } : null,
    task: summary.has(14) ? { name: boundary.str(1), status: boundary.str(2), summary: boundary.str(3), at: boundaryStep.msg(5).time(1) } : null,
    annotations: { title: annotations.str(1), archived: annotations.bool(4), unread: annotations.bool(8) },
    notFullyIdle: summary.bool(21),
    killed: summary.bool(23),
    interrupted: summary.bool(25),
    runningSubagents: summary.bool(30)
  };
}

// ---------- transcript ----------

function unquote(value) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}

/** transcript 里 tool_calls 的参数值本身是 JSON 字符串；解开后取看板要的那一项。 */
export function describeAntigravityTool(name, rawArgs = {}) {
  const args = Object.fromEntries(Object.entries(rawArgs ?? {}).map(([key, value]) => [key, unquote(value)]));
  const file = pathName(args.AbsolutePath ?? args.TargetFile ?? args.Path ?? args.File ?? args.path);
  if (/^(run_command|send_command_input)$/.test(name)) return clip(args.CommandLine ?? args.command, 80) ? `运行 ${clip(args.CommandLine ?? args.command, 80)}` : "运行命令";
  if (/^(read_file|view_file|view_code_item|view_file_outline)$/.test(name)) return file ? `读取 ${file}` : "读取文件";
  if (/(edit|write|replace).*file|file.*(edit|write)/.test(name)) return file ? `修改 ${file}` : "修改文件";
  if (/^(grep_search|find_by_name|codebase_search|list_dir)$/.test(name)) return clip(args.Query ?? args.Pattern ?? args.SearchPath ?? args.DirectoryPath, 60) ? `搜索 ${clip(args.Query ?? args.Pattern ?? args.SearchPath ?? args.DirectoryPath, 60)}` : "搜索代码";
  if (/browser/.test(name)) return "操作浏览器";
  if (/^(search_web|read_url_content)$/.test(name)) return "查网页";
  if (/^(ask_question|notify_user)$/.test(name)) return "在等你回答";
  return `调用 ${name}`;
}

export function antigravityToolLane(name) {
  if (/^(run_command|send_command_input|command_status)$/.test(name)) return "shell";
  if (/(edit|write|replace).*file|file.*(edit|write)/.test(name)) return "edit";
  if (/subagent|agent/.test(name)) return "agent";
  if (/^(ask_question|notify_user)$/.test(name)) return "you";
  return "other";
}

const stepTime = (step) => Date.parse(step?.created_at);
// 工具结果（GENERIC）开头是本地时区的 Created At / Completed At，比步骤的 created_at 更准。
function toolTimes(step) {
  const head = String(step?.content ?? "").slice(0, 200);
  const created = Date.parse(head.match(/^Created At: (\S+)/m)?.[1]);
  const completed = Date.parse(head.match(/^Completed At: (\S+)/m)?.[1]);
  return { start: Number.isFinite(created) ? created : stepTime(step), end: Number.isFinite(completed) ? completed : null };
}
const userRequest = (content) => {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content ?? "");
  return (match ? match[1] : content ?? "").trim();
};

const asCallId = (id) => (typeof id === "string" && id ? id.slice(0, 128) : null);
// 模型步骤里的工具调用：调用对象自己的 id。
const callIdOf = (call) => asCallId(call?.id) ?? asCallId(call?.call_id) ?? asCallId(call?.tool_call_id);
// 工具结果（GENERIC 步骤）对应的调用：只认 tool_call_id / call_id；步骤自己的 id 是步骤编号，不是调用 id，不能拿来配对。
const resultCallIdOf = (step) => asCallId(step?.tool_call_id) ?? asCallId(step?.call_id);

/**
 * 把 transcript 切成回合：用户输入开始一个回合；模型步骤带工具调用时，之后的 GENERIC 步骤是这些调用的结果。
 * 同一回合里仍在执行的调用记在跨步骤的调用表里：结果带调用 id（tool_call_id / call_id）时只配对同 id 的调用
 * （未知 id 不会拿走别的调用）；结果没有调用 id 时才按顺序估算（优先没有 id 的调用），并标记 estimated。
 * 步骤时间只有秒级，模型步骤只有开始时间：模型段的结束取同回合下一段的开始；回合最后一段回复没有下一段，
 * 最新回合用会话的最后修改时间，旧回合按输出 token 估一个时长（只用于画图）。
 * children：本会话的子会话 `[{ id, createdAt }]`，按时间关联到子 Agent 工具段（childThreadId）。
 * 返回与 Codex 版 parseTrace 一样的结构。live：该会话当前状态 { running, waiting, activity, status, updatedAt }。
 */
export function parseAntigravityTrace(steps, { live = null, children = [] } = {}) {
  const turns = [];
  let model = null;
  let turn = null;
  // 本回合仍在等结果的调用（按发起顺序）；带 id 的另有 id → 段 的索引，跨模型步骤保留。
  let pending = [];
  let byId = new Map();
  for (const step of steps) {
    const at = stepTime(step);
    if (!Number.isFinite(at)) continue;
    if (step.type === "USER_INPUT") {
      turn = { start: at, end: null, status: "running", ttftMs: null, asking: false, segments: [], notes: [], tokens: { input: 0, output: 0, reasoning: 0 } };
      turns.push(turn);
      pending = [];
      byId = new Map();
      continue;
    }
    if (!turn) continue;
    if (step.type === "GENERIC" && pending.length) {
      const callId = resultCallIdOf(step);
      let segment = null;
      if (callId) {
        // 显式调用 id：只配对同 id 的调用；对不上（例如调用在窗口之外）就不配，绝不拿走别的调用。
        segment = byId.get(callId) ?? null;
      } else {
        // 没有调用 id 才估算：先配没有 id 的调用，都有 id 时退回最早的一个。
        segment = pending.find((entry) => !entry.invocationId) ?? pending[0];
        if (segment) segment.estimated = true;
      }
      if (!segment) continue;
      pending = pending.filter((entry) => entry !== segment);
      if (segment.invocationId) byId.delete(segment.invocationId);
      const { start, end } = toolTimes(step);
      segment.start = Math.max(segment.start, start);
      segment.end = Math.max(segment.start, end ?? start);
      segment.failed = /exit code[: ]+[1-9]/i.test(String(step.content ?? "").slice(0, 400));
      continue;
    }
    if (step.type !== "PLANNER_RESPONSE") continue;
    model = step.model ?? model;
    const output = Number(step.output_tokens) || 0;
    const input = (Number(step.input_tokens) || 0) + (Number(step.cache_read_tokens) || 0);
    if (input) turn.tokens.input = input;
    turn.tokens.output += output;
    const start = Math.max(at, turn.segments.at(-1)?.start ?? turn.start);
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls.filter((call) => typeof call?.name === "string") : [];
    if (calls.length) {
      const labels = calls.map((call) => describeAntigravityTool(call.name, call.args));
      turn.segments.push({ kind: "call", lane: "model", start, end: null, label: `准备${labels[0]}`, tokens: { output, reasoning: 0, perSecond: null } });
      for (const [index, call] of calls.entries()) {
        const invocationId = callIdOf(call);
        const segment = { kind: "tool", lane: antigravityToolLane(call.name), start, end: null, label: labels[index], failed: false, calledAt: start, ...(invocationId ? { invocationId } : {}) };
        turn.segments.push(segment);
        pending.push(segment);
        if (invocationId) byId.set(invocationId, segment);
      }
    } else {
      const text = clip(step.content, 80);
      turn.segments.push({ kind: text ? "reply" : "think", lane: "model", start, end: null, label: text ?? "思考", tokens: { output, reasoning: 0, perSecond: null }, output });
      // 模型的进度说明：最后一句回复之外的中途说明，Trace 没有计划时用它推断阶段。
      if (text) turn.notes = [...turn.notes, { at, text }].slice(-20);
    }
  }

  const last = turns.at(-1);
  const running = Boolean(live?.running);
  for (const item of turns) {
    const latest = item === last;
    const segments = item.segments;
    segments.forEach((segment, index) => {
      // 工具段只由自己的结果结束（下面单独推算），不能被同一批里并发的另一个工具顶掉。
      if (segment.end !== null || segment.kind === "tool") return;
      // 工具调用段：到这批第一个工具开始为止；其余模型段：到下一段开始为止。
      const next = segment.kind === "call"
        ? segments.slice(index + 1).find((other) => other.kind === "tool" && other.end !== null)
        : segments.slice(index + 1).find((other) => other.start >= segment.start);
      if (next) segment.end = Math.max(segment.start, next.start);
    });
    // 没配上结果的工具：后面还有段就在那一段开始时结束（推算），否则（最新回合进行中）仍在运行。
    // 进行中的最新回合里，带明确调用 id、仍在等结果的工具（例如 A、B 分两次模型步骤发起、只有 B 返回）只能由自己的
    // 结果结束：后面有别的段不代表它已经返回，推算结束会把 A 提前收尾并补出虚假的「思考中」段。
    const inProgress = latest && running;
    segments.forEach((segment, index) => {
      if (segment.end !== null || segment.kind !== "tool") return;
      if (inProgress && segment.invocationId) return;
      const next = segments.slice(index + 1).find((other) => other.kind !== "tool");
      if (next) { segment.end = Math.max(segment.start, next.start); segment.estimated = true; }
    });
    if (!(latest && running)) {
      const fallbackEnd = (segment) => {
        const estimate = segment.start + Math.max(1000, ((segment.output ?? 0) / ESTIMATED_TOKENS_PER_SECOND) * 1000);
        const updatedAt = latest ? live?.updatedAt : null;
        return Number.isFinite(updatedAt) && updatedAt >= segment.start && updatedAt <= estimate * 2 - segment.start ? updatedAt : estimate;
      };
      for (const segment of segments) segment.end ??= fallbackEnd(segment);
      item.end = Math.max(item.start, ...segments.map((segment) => segment.end));
      // 最新回合按会话当前状态收尾：stalled（长时间没有进展）不是成功，保留原样，由契约映射成 stalled。
      item.status = latest && ["stopped", "interrupted", "stalled"].includes(live?.status) ? live.status : "done";
      item.asking = latest && live?.status === "asking";
    } else {
      item.asking = Boolean(live?.waiting);
      if (!item.asking && !segments.some((segment) => segment.end === null)) {
        const cursor = Math.max(item.start, ...segments.map((segment) => segment.end ?? segment.start));
        segments.push({ kind: "think", lane: "model", start: cursor, end: null, label: live?.activity ?? "思考中" });
      }
    }
    for (const segment of segments) {
      if (segment.tokens && segment.end > segment.start) segment.tokens.perSecond = Math.round((segment.tokens.output * 1000) / (segment.end - segment.start));
      delete segment.output;
    }
  }
  // 子 Agent 关联：子会话按创建时间依次对上时间窗口内的子 Agent 工具段——不早于发起调用（留秒级误差），
  // 也不晚于这次调用结束（进行中的调用以下一次调用 / 回合结束为上界），晚得多的子会话不会被挂到更早的调用上。
  const unassigned = [...children].filter((child) => Number.isFinite(child.createdAt)).sort((a, b) => a.createdAt - b.createdAt);
  // 以发起调用的时刻为准（工具结果回来时 start 会被改成结果里的开始时间）。
  for (const [turnIndex, turn] of turns.entries()) {
    const agentCalls = turn.segments.filter((segment) => segment.lane === "agent" && segment.kind === "tool");
    const turnEnd = turn.end ?? turns[turnIndex + 1]?.start ?? Number.POSITIVE_INFINITY;
    for (const segment of turn.segments) {
      const calledAt = segment.calledAt;
      delete segment.calledAt;
      if (segment.lane !== "agent" || segment.kind !== "tool" || !unassigned.length) continue;
      const nextCall = agentCalls[agentCalls.indexOf(segment) + 1];
      const upper = Math.min(segment.end ?? turnEnd, nextCall?.calledAt ?? nextCall?.start ?? turnEnd, turnEnd) + CHILD_MATCH_SLACK_MS;
      const index = unassigned.findIndex((child) => child.createdAt >= calledAt - CHILD_MATCH_SLACK_MS && child.createdAt <= upper);
      if (index >= 0) segment.childThreadId = unassigned.splice(index, 1)[0].id;
    }
  }
  return { model, contextWindow: null, turns: turns.slice(-MAX_TRACE_TURNS) };
}

// ---------- 计划 ----------

/**
 * brain/<id>/task.md 的任务清单（Antigravity 自己维护的结构化步骤）：`- [ ]` 待做、`- [/]` 进行中、`- [x]` 完成。
 * 没有清单项时返回 null（不虚构步骤）。
 */
export function parseTaskChecklist(text, { updatedAt = null } = {}) {
  const steps = [];
  for (const line of String(text ?? "").split("\n")) {
    const match = /^\s*[-*+]\s+\[([ xX/~-])\]\s+(\S.*?)\s*$/.exec(line);
    if (!match) continue;
    const mark = match[1];
    const label = clip(match[2].replace(/<!--.*?-->/g, ""), 200);
    if (!label) continue;
    steps.push({ text: label, status: mark === "x" || mark === "X" ? "completed" : mark === " " ? "pending" : "in_progress" });
    if (steps.length >= MAX_PLAN_STEPS) break;
  }
  return steps.length ? { source: "native", updatedAt, steps } : null;
}

/** transcript 里模型明确写出的 companion-plan 计划快照（与 Codex 同一格式）；用户输入开始新回合。 */
export function antigravityPlanEvents(steps) {
  const events = [];
  for (const step of steps) {
    const at = stepTime(step);
    if (!Number.isFinite(at)) continue;
    if (step.type === "USER_INPUT") { events.push({ type: "turn", at }); continue; }
    if (step.type !== "PLANNER_RESPONSE" || typeof step.content !== "string" || !step.content.includes("companion-plan")) continue;
    const plan = planFromMessage({ type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: step.content }] });
    if (plan) events.push({ type: "plan", at, ...plan, source: "message" });
  }
  return events;
}

// ---------- 数据源 ----------

async function readTailLines(path, bytes, size) {
  let handle;
  try {
    const length = Math.min(size, bytes);
    handle = await open(path, "r");
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n");
    if (length < size) lines.shift();
    return { lines: lines.filter(Boolean), complete: length >= size };
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return { lines: [], complete: true };
    throw error;
  } finally { await handle?.close(); }
}

const parseLines = (lines) => lines.flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });

async function readRange(path, start, end) {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(Math.max(0, end - start));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

const sameFile = (entry, info) => Boolean(entry && info && entry.ino === info.ino && entry.dev === info.dev);

/** 行首（content / thinking / tool_calls 等正文字段之前）里的步骤类型与时间；认不出时为 null。 */
function stepFromHead(head) {
  const text = head.toString("utf8");
  const body = text.search(/"(?:content|thinking|tool_calls|args|truncated_fields)"\s*:/);
  const prefix = body < 0 ? text : text.slice(0, body);
  const type = /"type"\s*:\s*"([A-Z_]{1,64})"/.exec(prefix)?.[1];
  if (!type) return null;
  const createdAt = /"created_at"\s*:\s*"([^"\\]{1,64})"/.exec(prefix)?.[1];
  return { type, ...(createdAt ? { created_at: createdAt } : {}) };
}

/** 一段完整行 → 步骤。很长的工具结果行（GENERIC）只取行首的类型与时间，不整行解析（摘要用不到它的正文）。 */
function parseStepLines(buffer) {
  const steps = [];
  let start = 0;
  while (start < buffer.length) {
    let end = buffer.indexOf(10, start);
    if (end < 0) end = buffer.length;
    if (end > start) {
      const line = buffer.subarray(start, end);
      const head = line.length > LARGE_LINE_BYTES ? stepFromHead(line.subarray(0, STEP_HEAD_BYTES)) : null;
      if (head?.type === "GENERIC") steps.push(head);
      else { try { steps.push(JSON.parse(line.toString("utf8"))); } catch {} }
    }
    start = end + 1;
  }
  return steps;
}

/**
 * 从 start 起按块读到 end，把完整的行解析成步骤交给 onSteps；返回消费到的位置（最后一个完整行之后）。
 * skipFirst：start 不在行首时丢掉第一段残行。单行比一块还长时不整行载入：找到行尾后只按行首识别类型与时间；
 * 末尾没写完的半行留到下次。
 */
async function scanSteps(path, start, end, onSteps, { skipFirst = false, chunk = DIGEST_CHUNK_BYTES } = {}) {
  let position = start;
  let skipping = skipFirst && start > 0;
  while (position < end) {
    const buffer = await readRange(path, position, Math.min(end, position + chunk));
    if (!buffer.length) break;
    let from = 0;
    if (skipping) {
      const newline = buffer.indexOf(10);
      if (newline < 0) {
        if (position + buffer.length >= end) break;
        position += buffer.length;
        continue;
      }
      from = newline + 1;
      skipping = false;
    }
    const last = buffer.lastIndexOf(10);
    if (last >= from) {
      onSteps(parseStepLines(buffer.subarray(from, last + 1)));
      position += last + 1;
      continue;
    }
    const lineStart = position + from;
    // 末尾没写完的半行：留到下次。
    if (position + buffer.length >= end) { position = lineStart; break; }
    // 比一块还长的一行：往后找行尾。
    let cursor = position + buffer.length;
    let lineEnd = -1;
    while (cursor < end) {
      const next = await readRange(path, cursor, Math.min(end, cursor + chunk));
      if (!next.length) break;
      const newline = next.indexOf(10);
      if (newline >= 0) { lineEnd = cursor + newline; break; }
      cursor += next.length;
    }
    if (lineEnd < 0) { position = lineStart; break; }
    const step = stepFromHead(await readRange(path, lineStart, Math.min(lineEnd, lineStart + STEP_HEAD_BYTES)));
    if (step) onSteps([step]);
    position = lineEnd + 1;
  }
  return position;
}

/** end 之前最后一个换行之后的位置（完整行的末尾）；没有换行时为 0。 */
async function lastLineEnd(path, end, chunk = DIGEST_CHUNK_BYTES) {
  for (let high = end; high > 0;) {
    const low = Math.max(0, high - chunk);
    const buffer = await readRange(path, low, high);
    const newline = buffer.lastIndexOf(10);
    if (newline >= 0) return low + newline + 1;
    high = low;
  }
  return 0;
}

/**
 * [0, end) 里倒数第 turns 个「用户输入」行的起点（真实回合边界）；不够 turns 个时为 0（文件头）。end 须在行尾。
 * 从尾部按块往前找，每块向前多读 STEP_HEAD_BYTES，行首识别不受块边界影响；只认行首字段里的 type
 * （工具输出正文里出现的同样字样不算）。每处出现只由包含它的那一块计数一次。
 */
async function turnStartBefore(path, end, turns, chunk = DIGEST_CHUNK_BYTES) {
  let found = 0;
  for (let high = end; high > 0;) {
    const low = Math.max(0, high - chunk);
    const from = Math.max(0, low - STEP_HEAD_BYTES);
    const buffer = await readRange(path, from, high);
    const starts = new Set();
    for (const marker of TURN_MARKERS) {
      for (let index = buffer.lastIndexOf(marker); index >= 0; index = index > 0 ? buffer.lastIndexOf(marker, index - 1) : -1) {
        if (from > 0 && from + index < low) break;
        const newline = index > 0 ? buffer.lastIndexOf(10, index - 1) : -1;
        if (newline < 0 && from > 0) continue;
        const lineStart = newline + 1;
        if (index - lineStart > STEP_HEAD_BYTES) continue;
        if (stepFromHead(buffer.subarray(lineStart, lineStart + STEP_HEAD_BYTES))?.type !== "USER_INPUT") continue;
        starts.add(from + lineStart);
      }
    }
    for (const start of [...starts].sort((a, b) => b - a)) {
      found += 1;
      if (found >= turns) return start;
    }
    high = low;
  }
  return 0;
}

// 摘要只留看板用得到的小字段：步骤类型、截短的回复、最后一个工具调用的名字与参数。
function digestStep(step) {
  const calls = Array.isArray(step?.tool_calls) ? step.tool_calls.filter((call) => typeof call?.name === "string") : [];
  const lastCall = calls.at(-1);
  return {
    type: step?.type ?? null,
    reply: step?.type === "PLANNER_RESPONSE" ? clip(step.content) : null,
    call: lastCall ? { name: lastCall.name, args: lastCall.args ?? {} } : null
  };
}

/** 增量摘要状态：喂入新步骤，回复 / 活动 / 计划随之推进（计划只在用户输入开始新回合时才会过期）。 */
function feedDigest(state, steps) {
  applyPlanEvents(state.plan, antigravityPlanEvents(steps));
  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    state.recent.push(digestStep(step));
    if (state.recent.length > DIGEST_RECENT_STEPS) state.recent.splice(0, state.recent.length - DIGEST_RECENT_STEPS);
  }
  return state;
}

function digestView(state) {
  const lastCall = state.recent.slice(-8).findLast((step) => step.type === "PLANNER_RESPONSE")?.call;
  return {
    reply: state.recent.findLast((step) => step.type === "PLANNER_RESPONSE" && step.reply)?.reply ?? null,
    activity: lastCall?.name ? describeAntigravityTool(lastCall.name, lastCall.args) : null,
    plan: state.plan
  };
}

// 分页索引：不带 raw_summary；只有本次要读的会话（targets）在同一条查询里带上 raw_summary。
const INDEX_PAGE = 2000;
const indexSql = (targets, offset) => `SELECT conversation_id AS id, title, status, source, workspace_uris AS workspaces,
  last_modified_time AS modifiedAt, parent_conversation_id AS parent, nesting_depth AS depth,
  CASE WHEN conversation_id IN (${targets.length ? targets.map((id) => `'${id}'`).join(",") : "''"}) THEN hex(raw_summary) END AS raw
  FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT ${INDEX_PAGE} OFFSET ${offset}`;

const parseTime = (value) => {
  const ms = Date.parse(String(value ?? "").replace(" ", "T"));
  return Number.isFinite(ms) ? ms : null;
};

const DIGEST_CACHE_LIMIT = 512;
const CHECKLIST_CACHE_LIMIT = 512;
const TASK_FILE_LIMIT = 256 * 1024;
const TRACE_CACHE_LIMIT = 16;
const READ_CONCURRENCY = 4;
const MAX_PLAN_STEPS = 50;
const LIST_LIMIT_MAX = 500;

async function mapLimit(items, limit, run) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await run(items[index], index); }
  }));
  return results;
}

// 用户会话资格（list 分页、新会话自动发现共用）：Hub 里的顶层会话，不含 CLI 与子会话；归档由调用方按摘要另外判断。
const isTopLevelRow = (row) => Boolean(row) && !row.cli && !row.nested;

function remember(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value);
  return value;
}

export class AntigravitySessions {
  constructor({
    dataDir = defaultAntigravityDataDir(), now = Date.now, query = (path, sql) => querySqlite(path, sql),
    statCache = createStatCache({ ttlMs: 0, now }), watchImpl, watchTiers
  } = {}) {
    this.dataDir = dataDir;
    this.now = now;
    this.query = query;
    this.statCache = statCache;
    // watchTiers：分级轮询参数（tickMs / hotMs / warmMs / coldRate …），只供测试与基准调整。
    this.watchOptions = { ...(watchImpl ? { watchImpl } : {}), ...watchTiers };
    this.dbPath = join(dataDir, "conversation_summaries.db");
    // 索引（不含 raw_summary）与本库版本下已解码的摘要；库文件身份变化时一起作废。
    this.index = { stamp: null, rows: new Map() };
    this.decoded = new Map();
    this.loading = null;
    this.digests = new Map();
    this.advancing = new Map();
    // brain/<id>/task.md 的解析结果（含「没有清单」），按文件身份缓存：没变时零读取。
    this.checklists = new Map();
    this.traces = new Map();
  }

  isValidId(id) { return CONVERSATION_ID.test(id ?? ""); }

  transcriptPath(id) {
    return join(this.dataDir, "brain", id, ".system_generated", "logs", "transcript.jsonl");
  }

  taskPath(id) {
    return join(this.dataDir, "brain", id, "task.md");
  }

  async #identity(path, reuse = false, format = fileIdentity) {
    const known = reuse ? this.statCache.peek(path) : undefined;
    if (known !== undefined) return format(known);
    try { return format(await this.statCache.stat(path)); } catch { return "x"; }
  }

  async dbStamp({ reuse = false } = {}) {
    return `${await this.#identity(this.dbPath, reuse)}|${await this.#identity(`${this.dbPath}-wal`, reuse, walIdentity)}`;
  }

  /**
   * 载入索引，并保证 targets 里的会话在当前库版本下已解码摘要。库没变且都已解码时零 SQL；
   * 否则只发一条（分页）查询：全部会话的轻量索引 + targets 的 raw_summary。并发调用合并。
   */
  async #load(targets = []) {
    const wanted = [...new Set(targets.map((id) => String(id).toLowerCase()).filter((id) => CONVERSATION_ID.test(id)))];
    for (;;) {
      const stamp = await this.dbStamp();
      // 库文件还没建（没用过 Antigravity 的会话）：直接当作没有会话，不去起 sqlite3（它找不到文件时退出码是 1，不是 ENOENT）。
      if (stamp.startsWith("-|")) {
        this.index = { stamp, rows: new Map() };
        this.decoded = new Map();
        return this.index;
      }
      const fresh = this.index.stamp === stamp;
      const missing = fresh ? wanted.filter((id) => this.index.rows.has(id) && !this.decoded.has(id)) : wanted;
      if (fresh && missing.length === 0) return this.index;
      if (this.loading) { await this.loading.catch(() => {}); continue; }
      this.loading = this.#query(stamp, missing, fresh).finally(() => { this.loading = null; });
      await this.loading;
      return this.index;
    }
  }

  async #query(stamp, targets, keepDecoded) {
    const rows = new Map();
    const decoded = keepDecoded ? this.decoded : new Map();
    try {
      for (let offset = 0; ; offset += INDEX_PAGE) {
        const page = await this.query(this.dbPath, indexSql(targets, offset));
        for (const row of Array.isArray(page) ? page : []) {
          if (!CONVERSATION_ID.test(row?.id ?? "")) continue;
          const id = row.id.toLowerCase();
          let workspaces = [];
          try { workspaces = JSON.parse(row.workspaces ?? "[]").filter((value) => typeof value === "string"); } catch {}
          const parent = typeof row.parent === "string" && CONVERSATION_ID.test(row.parent) ? row.parent.toLowerCase() : null;
          rows.set(id, {
            id, title: row.title || null, statusName: row.status ?? null, cli: /CLI/.test(row.source ?? ""), workspaces,
            modifiedAt: parseTime(row.modifiedAt), parent, nested: Boolean(parent) || Number(row.depth) > 0
          });
          if (row.raw && targets.includes(id)) {
            let summary = null;
            try { summary = decodeSummary(Buffer.from(row.raw, "hex")); } catch {}
            decoded.set(id, summary);
          }
        }
        if (!Array.isArray(page) || page.length < INDEX_PAGE) break;
      }
      for (const id of targets) if (rows.has(id) && !decoded.has(id)) decoded.set(id, null);
      this.index = { stamp, rows };
      this.decoded = decoded;
    } catch (error) {
      if (error?.code === "ENOENT" && !this.index.stamp) return;
      throw error;
    }
  }

  /** 会话索引（id → 轻量行）；兼容旧调用方。 */
  async rows() {
    return (await this.#load()).rows;
  }

  // 行 + 已解码摘要（runStatus / modifiedAt 优先取摘要里的值）。
  #view(id) {
    const row = this.index.rows.get(id);
    if (!row) return null;
    const summary = this.decoded.get(id) ?? null;
    return { ...row, summary, runStatus: summary?.status ?? RUN_STATUS_NAMES[row.statusName] ?? null, modifiedAt: summary?.modifiedAt ?? row.modifiedAt };
  }

  async row(id) {
    const key = String(id).toLowerCase();
    await this.#load([key]);
    return this.#view(key);
  }

  async canonicalId(id) { return id; }
  async aliases() { return []; }

  /** 会话的工作区（第一个 workspace URI）当作项目 id，Antigravity 页面按它显示项目名。 */
  async projectOf(id) {
    const key = String(id).toLowerCase();
    return (await this.#load()).rows.get(key)?.workspaces[0] ?? null;
  }

  #titleOf(view) {
    const title = view?.summary?.annotations.title || view?.summary?.title || view?.title;
    return title?.trim() ? title.trim().slice(0, 200) : null;
  }

  async titles() {
    await this.#load();
    const titles = new Map();
    for (const id of this.index.rows.keys()) {
      const title = this.#titleOf(this.#view(id));
      if (title) titles.set(id, title);
    }
    return titles;
  }

  /**
   * transcript 的摘要（回复、最近一次工具调用、companion-plan 计划状态），按文件身份与 offset 增量维护：
   * - 文件身份不变：零读取；
   * - 同一个文件变长：从 offset 起按块只读新增的完整行（先核对 offset 之前的锚点，原地改写时对不上就重建），没有大小上限；
   *   计划在同一回合里一直保留，只有新的用户输入开始新回合才会过期——长回合里追加再多的工具输出也不会把计划挤掉；
   * - 首次、轮转、截断、等长改写：从尾部按块往前找到真实的回合边界（倒数第二个用户输入——没做完的计划会延续一个回合；
   *   不够时到文件头），再从那里（至少带上尾部 512 KiB 的上下文）按块推进——回合再大（> 16 MiB）也不会丢掉回合开头写下的计划。
   * stat 遇到 ENOENT 以外的错误（EBUSY、EACCES）时抛出，由调用方当作读取失败（不是「没有 transcript」）。
   * 同一会话的推进串行，并发的看板刷新不会重复计入步骤。
   */
  async #digest(id) {
    const run = (this.advancing.get(id) ?? Promise.resolve()).then(() => this.#advanceDigest(id)).catch((error) => {
      // stat 之后文件被删掉（会话被清理）：与文件不存在一样，不算读取失败。
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
      this.statCache.invalidate(this.transcriptPath(id));
      return this.#advanceDigest(id);
    });
    const settled = run.catch(() => {});
    this.advancing.set(id, settled);
    void settled.then(() => { if (this.advancing.get(id) === settled) this.advancing.delete(id); });
    return run;
  }

  async #advanceDigest(id) {
    const path = this.transcriptPath(id);
    // 只有确认不存在（ENOENT / ENOTDIR，stat 缓存记为 null）才当作没有 transcript；其它错误照常抛出。
    const info = await this.statCache.stat(path);
    const identity = fileIdentity(info);
    const cached = this.digests.get(id);
    if (cached?.identity === identity) return remember(this.digests, id, cached, DIGEST_CACHE_LIMIT);
    if (!info) return remember(this.digests, id, { identity, ...digestView(feedDigest({ plan: createPlanState(), recent: [] }, [])), state: null }, DIGEST_CACHE_LIMIT);

    let state = null;
    let offset = 0;
    const grown = cached?.state && sameFile(cached.state, info) && info.size > cached.state.size && info.size >= cached.state.offset;
    if (grown) {
      const previous = cached.state;
      const head = await readRange(path, previous.offset - previous.anchor.length, previous.offset);
      if (head.equals(previous.anchor)) {
        // 推进的是这次的副本：读到一半失败时缓存里的旧摘要原样保留。
        const draft = { plan: structuredClone(previous.plan), recent: [...previous.recent] };
        offset = await scanSteps(path, previous.offset, info.size, (steps) => feedDigest(draft, steps));
        state = draft;
      }
    }
    if (!state) {
      // 没做完的计划会延续到下一个回合（currentPlan），所以回溯到倒数第二个用户输入：与一路增量推进过来的实例看到的一致。
      const complete = await lastLineEnd(path, info.size);
      const turnStart = await turnStartBefore(path, complete, PLAN_TURNS);
      const contextStart = Math.max(0, info.size - DIGEST_CONTEXT_BYTES);
      const start = Math.min(turnStart, contextStart);
      const draft = { plan: createPlanState(), recent: [] };
      offset = await scanSteps(path, start, info.size, (steps) => feedDigest(draft, steps), { skipFirst: start !== turnStart });
      state = draft;
    }
    const anchor = await readRange(path, Math.max(0, offset - ANCHOR_BYTES), offset);
    const entry = {
      identity,
      ...digestView(state),
      state: { dev: info.dev, ino: info.ino, size: info.size, offset, anchor, plan: state.plan, recent: state.recent }
    };
    return remember(this.digests, id, entry, DIGEST_CACHE_LIMIT);
  }

  /**
   * brain/<id>/task.md 的任务清单，按文件身份缓存解析结果（包括「文件不存在」「没有清单项」）：没变时零读取。
   * 文件存在却读不出来（权限、占用）时抛出，由调用方当作读取失败（不是确认没有计划）。
   */
  async #checklist(id) {
    const path = this.taskPath(id);
    const info = await this.statCache.stat(path);
    const identity = fileIdentity(info);
    const cached = this.checklists.get(id);
    if (cached?.identity === identity) return remember(this.checklists, id, cached, CHECKLIST_CACHE_LIMIT).value;
    let value = null;
    if (info?.isFile() && info.size <= TASK_FILE_LIMIT) {
      value = parseTaskChecklist(await readFile(path, "utf8"), { updatedAt: Math.round(info.mtimeMs) });
    }
    remember(this.checklists, id, { identity, value }, CHECKLIST_CACHE_LIMIT);
    return value;
  }

  /** 与 CodexSessions.status 同一套状态：running / asking / idle / stopped / interrupted / stalled / archived / missing。 */
  async status(id) {
    const row = await this.row(id);
    return this.#status(row);
  }

  async #status(row) {
    if (!row) return { status: "missing", updatedAt: null, turnAt: null, activity: null, summary: null };
    const summary = row.summary;
    const updatedAt = row.modifiedAt;
    if (summary?.annotations.archived) return { status: "archived", updatedAt, turnAt: updatedAt, activity: null, summary: null };
    const waiting = summary?.waiting.at(-1);
    if (waiting) return { status: "asking", updatedAt, turnAt: waiting.at ?? updatedAt, activity: "在等你处理", summary: waiting.text };
    const task = summary?.task;
    const taskText = clip(task?.status) ?? clip(task?.name);
    if (RUNNING_STATUS.has(row.runStatus)) {
      const status = Number.isFinite(updatedAt) && this.now() - updatedAt > STALLED_AFTER_MS ? "stalled" : "running";
      const activity = taskText ?? (await this.#digest(row.id)).activity ?? "思考中";
      return { status, updatedAt, turnAt: updatedAt, activity, summary: null };
    }
    const reply = (await this.#digest(row.id)).reply;
    const notify = summary?.notify?.at && summary.notify.at >= (summary.userInputAt ?? 0) ? summary.notify : null;
    const text = clip(notify?.text) ?? reply ?? clip(task?.summary);
    const base = { updatedAt, turnAt: updatedAt, activity: null, summary: text };
    if (summary?.killed) return { ...base, status: "stopped" };
    if (summary?.interrupted) return { ...base, status: "interrupted" };
    if (notify?.askForFeedback || notify?.blocking || endsWithQuestion(text ?? "")) return { ...base, status: "asking" };
    return { ...base, status: "idle" };
  }

  /**
   * 计划：优先 brain/<id>/task.md 的任务清单（真实结构化步骤），其次 transcript 里明确的 companion-plan 消息；
   * 都没有时为 null。task_boundary 只是当前阶段，不当成计划。
   */
  async plan(id) {
    const key = String(id).toLowerCase();
    if (!CONVERSATION_ID.test(key)) return null;
    const checklist = await this.#checklist(key);
    if (checklist) return checklist;
    const planned = currentPlan((await this.#digest(key)).plan);
    return planned ? { ...planned, source: "message" } : null;
  }

  async #children(id) {
    const children = [...this.index.rows.values()].filter((row) => row.parent === id).map((row) => row.id);
    if (!children.length) return [];
    await this.#load(children);
    return children.map((child) => ({ id: child, createdAt: this.decoded.get(child)?.createdAt ?? null }));
  }

  async trace(id) {
    const row = await this.row(id);
    if (!row) return { model: null, contextWindow: null, turns: [], updatedAt: null };
    const path = this.transcriptPath(row.id);
    const state = await this.#status(row);
    const children = await this.#children(row.id);
    const key = `${this.index.stamp}#${await this.#identity(path)}#${state.status}`;
    const cached = this.traces.get(row.id);
    if (cached?.key === key) return structuredClone(cached.trace);
    let steps = [];
    let info = null;
    try { info = await this.statCache.stat(path); } catch {}
    for (const bytes of info ? TRANSCRIPT_TAIL : []) {
      const { lines, complete } = await readTailLines(path, bytes, info.size);
      steps = parseLines(lines);
      if (complete || steps.filter((step) => step.type === "USER_INPUT").length >= MAX_TRACE_TURNS) break;
    }
    const running = ["running", "stalled"].includes(state.status) || Boolean(row.summary?.waiting.length && RUNNING_STATUS.has(row.runStatus));
    const trace = { ...parseAntigravityTrace(steps, {
      children,
      live: { running: running && state.status !== "stalled", waiting: Boolean(row.summary?.waiting.length), activity: state.activity, status: state.status, updatedAt: row.modifiedAt }
    }), updatedAt: row.modifiedAt };
    remember(this.traces, row.id, { key, trace }, TRACE_CACHE_LIMIT);
    return structuredClone(trace);
  }

  async stamp(id) {
    const key = String(id ?? "").toLowerCase();
    if (!CONVERSATION_ID.test(key)) return `${await this.dbStamp()}#-`;
    return `${await this.dbStamp()}#${await this.#identity(this.transcriptPath(key))}#${await this.#identity(this.taskPath(key))}`;
  }

  /** 摘要库与各会话 transcript / task.md 的身份指纹；reuse 时复用刚 readMany 取得的身份（不再 stat）。 */
  async fingerprint(ids, { reuse = false } = {}) {
    const parts = await Promise.all(ids.map((id) => {
      const key = String(id ?? "").toLowerCase();
      return CONVERSATION_ID.test(key) ? Promise.all([this.#identity(this.transcriptPath(key), reuse), this.#identity(this.taskPath(key), reuse)]).then((pair) => pair.join("+")) : "-";
    }));
    return [await this.dbStamp({ reuse }), ...parts].join("|");
  }

  /**
   * 一次读多个会话（SessionSource v2）：一条查询带回这些会话的摘要，transcript 按文件身份缓存；并发上限 4。
   * 条目为 `{ canonical, aliases, status, plan, projectId, title }`，单个会话失败时为 `{ error }`。
   */
  async readMany(ids, { includePlan = true, signal, fresh = true } = {}) {
    // 显式读取重新 stat（订阅维护的身份可能晚一个轮询周期）；长轮询续订传 fresh: false 复用。
    if (fresh) {
      for (const path of [this.dbPath, `${this.dbPath}-wal`]) this.statCache.invalidate(path);
      for (const id of ids) {
        const key = String(id ?? "").toLowerCase();
        if (CONVERSATION_ID.test(key)) { this.statCache.invalidate(this.transcriptPath(key)); this.statCache.invalidate(this.taskPath(key)); }
      }
    }
    await this.#load(ids);
    const results = await mapLimit(ids, READ_CONCURRENCY, async (id) => {
      signal?.throwIfAborted();
      try {
        const view = this.#view(String(id).toLowerCase());
        // 计划读失败（不是「确认没有计划」）时给出 planError，控制面沿用上一次的计划。
        let planError = null;
        const [status, plan] = await Promise.all([this.#status(view), includePlan ? this.plan(id).catch((error) => {
          planError = { code: typeof error?.code === "string" ? error.code : "PLAN_UNAVAILABLE", retryable: error?.retryable !== false };
          return null;
        }) : null]);
        return [id, { canonical: id, aliases: [], status, plan, ...(planError ? { planError } : {}), projectId: view?.workspaces[0] ?? null, title: this.#titleOf(view) }];
      } catch (error) {
        return [id, { error: { code: typeof error?.code === "string" ? error.code : "SOURCE_UNAVAILABLE", retryable: error?.retryable !== false } }];
      }
    });
    return new Map(results);
  }

  /**
   * 会话分页（SessionSource v2）：Hub 里的顶层会话（不含 CLI、子会话），最近修改在前；archived 只列 Hub 已归档的。
   */
  async list({ cursor = null, limit = 50, archived = false, signal } = {}) {
    const size = Math.min(Math.max(1, Number(limit) || 50), LIST_LIMIT_MAX);
    const offset = cursor === null ? 0 : Number.parseInt(String(cursor), 10);
    if (!Number.isSafeInteger(offset) || offset < 0) throw Object.assign(new Error("cursor 无效"), { code: "INVALID_ARGUMENT" });
    await this.#load();
    const all = [...this.index.rows.values()].filter(isTopLevelRow);
    const page = all.slice(offset, offset + size).map((row) => row.id);
    await this.#load(page);
    signal?.throwIfAborted();
    const sessions = page.map((id) => this.#view(id))
      .filter((view) => Boolean(view?.summary?.annotations.archived) === archived)
      .map((view) => ({ threadId: view.id, title: this.#titleOf(view), archived: Boolean(view.summary?.annotations.archived) }));
    return { sessions, nextCursor: offset + size < all.length ? String(offset + size) : null };
  }

  /**
   * 订阅会话变化（SessionSource v2）：摘要库（含 -wal）与各会话的 transcript / task.md 按目录监听 + 低频兜底；
   * 回调 onDirty({ ids })，库变化时 ids 为 null（全部）。空闲零读取、零 SQL。
   */
  subscribe(ids, onDirty) {
    const shared = new Set([this.dbPath, `${this.dbPath}-wal`]);
    let byPath = new Map();
    let disposed = false;
    const watcher = watchFiles({
      paths: [...shared], statCache: this.statCache,
      // 摘要库随会话每一步更新（WAL 写入在 macOS 上没有事件）：库文件高频检查；transcript / task.md 只做低速兜底，
      // 库一变就让它们的身份失效，下一次读取重新 stat。
      classify: (path) => (shared.has(path) ? "hot" : "cold"), coldRate: 6,
      ...this.watchOptions,
      onDirty: (paths) => {
        if (disposed) return;
        let all = false;
        const affected = new Set();
        for (const path of paths) {
          if (shared.has(path)) all = true;
          const id = byPath.get(path);
          if (id) affected.add(id);
        }
        if (all) for (const path of byPath.keys()) this.statCache.invalidate(path);
        onDirty({ ids: all ? null : [...affected] });
      }
    });
    const update = (next) => {
      byPath = new Map();
      for (const id of next) {
        const key = String(id ?? "").toLowerCase();
        if (!CONVERSATION_ID.test(key)) continue;
        byPath.set(this.transcriptPath(key), id);
        byPath.set(this.taskPath(key), id);
      }
      watcher.update([...shared, ...byPath.keys()]);
    };
    update(ids);
    return { update, dispose() { disposed = true; watcher.dispose(); } };
  }

  // ---------- 新会话自动加入（createSessionWatcher 用） ----------

  async #recentRows() {
    const since = this.now() - 2 * DAY_MS;
    await this.#load();
    // 先按索引里的修改时间粗筛（新建的会话一定是最近修改的），再只解码这些会话的摘要取创建时间。
    // 资格与 list() 一致：顶层、非 CLI、Hub 没归档。
    const candidates = [...this.index.rows.values()].filter((row) => isTopLevelRow(row) && (row.modifiedAt ?? 0) >= since).map((row) => row.id);
    await this.#load(candidates);
    return candidates.map((id) => this.#view(id))
      .filter((view) => view && !view.summary?.annotations.archived && (view.summary?.createdAt ?? view.modifiedAt ?? 0) >= since);
  }

  /** 最近两天新建、在 Hub 里新开的顶层会话；返回会话 id（看板的 watcher 把它当作「路径」去重）。 */
  async recentRollouts() {
    return (await this.#recentRows()).map((row) => row.id);
  }

  async sessionMeta(id) {
    const row = await this.row(id);
    return row ? { id: row.id, createdAt: row.summary?.createdAt ?? null, cli: row.cli } : null;
  }

  isUserSession(meta) { return Boolean(meta?.id) && !meta.cli; }
  createdAt(meta) { return Number.isFinite(meta?.createdAt) ? meta.createdAt : null; }

  /**
   * 统一新会话发现接口：返回最近两天在 Hub 里新开的顶层用户会话（排除 CLI、子会话）。
   */
  async listRecentUserSessions({ skipKeys = null, baselineOnly = false } = {}) {
    const rows = await this.#recentRows();
    if (baselineOnly) {
      return rows.map((row) => ({ key: row.id, known: true, ready: true, id: row.id, createdAt: null }));
    }
    return rows.map((row) => {
      if (skipKeys?.has(row.id)) return { key: row.id, known: true, ready: true, id: row.id, createdAt: null };
      const createdAt = Number.isFinite(row.summary?.createdAt) ? row.summary.createdAt : null;
      return { key: row.id, ready: true, id: row.id, createdAt };
    });
  }
}
