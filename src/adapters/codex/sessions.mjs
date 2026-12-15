import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { querySqlite } from "../../sqlite.mjs";
import { applyPlanEvents, createPlanState, currentPlan, parsePlanEvents, planFromMessage } from "../../codex-plan.mjs";
import { createStatCache, fileIdentity, walIdentity, watchFiles } from "../shared/sessions/file-watch.mjs";
import { STALLED_AFTER_MS, endsWithQuestion, firstLine } from "../shared/sessions/text.mjs";

// 测试与 Codex 专用代码从这里取这几个共享辅助（实现都在 shared/sessions/text.mjs）。
export { STALLED_AFTER_MS, endsWithQuestion, firstLine };

const zstdDecompressAsync = typeof zlib.zstdDecompress === "function" ? promisify(zlib.zstdDecompress) : null;
const ZSTD_FILE_LIMIT = 16 * 1024 * 1024;
const ZSTD_OUTPUT_LIMIT = 32 * 1024 * 1024;
const isZstdPath = (filePath) => typeof filePath === "string" && filePath.endsWith(".jsonl.zst");
const isRolloutName = (name) => name.startsWith("rollout-") && (name.endsWith(".jsonl") || name.endsWith(".jsonl.zst"));

// 只读 Codex 本机会话数据：session_index.jsonl 里的会话名，以及 rollout 尾部的回合事件。
// 为了在看板上显示「正在做什么」，会返回一行截短的进度：工具与命令首行、修改的文件名、
// Codex 的进度说明或最后一句回复。只经 loopback 交给本机 Codex 页面里的看板，不落盘。

export const THREAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/;
const TAIL_BYTES = [128 * 1024, 2 * 1024 * 1024];
const INDEX_FILE_LIMIT = 16 * 1024 * 1024;
const STATE_FILE_LIMIT = 32 * 1024 * 1024;
const CLIENT_PREFIX = "client-new-thread:";
// 回合开始后长时间没有任何写入（进程退出、崩溃），不再当作进行中。
const MISS_CACHE_MS = 60_000;
const LIFECYCLE = { task_started: "running", task_complete: "idle", turn_aborted: "interrupted" };
// turn_aborted 的 reason：interrupted 是用户自己点停止 / 按 Esc，replaced 是发了新消息顶掉正在跑的回合，
// 都是用户主动的，记为 stopped（已停止，不算需要处理）；没有 reason 或其它原因仍按异常中断。
const USER_STOP_REASONS = new Set(["interrupted", "replaced"]);
export const abortStatus = (payload) => (USER_STOP_REASONS.has(payload?.reason) ? "stopped" : "interrupted");
// 计划快照可能远在尾部窗口之前（一步就能写出几 MB 输出）：首次按 2MB → 16MB 往前找到回合开头，之后只读新增部分。
const PLAN_WINDOWS = [2 * 1024 * 1024, 16 * 1024 * 1024];
const MAX_TURN_NOTES = 20;
// session_meta 第一行带完整的 base_instructions，一般几十 KB；超过这个长度仍没有换行就当作读不出来。
const META_LINE_LIMIT = 4 * 1024 * 1024;
const DAY_MS = 86_400_000;

export function defaultCodexHome({ env = process.env, home = homedir() } = {}) {
  return env.CODEX_HOME && isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : join(home, ".codex");
}

// UUIDv7 前 48 位是毫秒时间戳，对应 sessions/YYYY/MM/DD 的本地日期目录。
export function threadCreatedAt(id) {
  const hex = String(id).replaceAll("-", "").slice(0, 12);
  if (!/^[0-9a-f]{12}$/i.test(hex)) return null;
  const ms = Number.parseInt(hex, 16);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

const pad = (value) => String(value).padStart(2, "0");
const dayDir = (root, ms) => {
  const date = new Date(ms);
  return join(root, String(date.getFullYear()), pad(date.getMonth() + 1), pad(date.getDate()));
};

/**
 * 新会话自动加入看板用：session_meta 是否是用户在 Codex 桌面端自己新开的会话。
 * - thread_source 缺省或为 user（自动化、子代理等其它来源不算）；
 * - source 是字符串且不是 exec / mcp（子代理的 source 是对象）；桌面端的 source 本身就是 "vscode"；
 * - 不是侧边对话（attached_thread 为 true 的分叉会话挂在原会话旁边）；
 * - originator 不是终端或其它客户端（桌面端为 "Codex Desktop"，终端为 "codex-tui"）。
 */
export function isDesktopUserSession(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (payload.thread_source !== undefined && payload.thread_source !== null && payload.thread_source !== "user") return false;
  if (typeof payload.source !== "string" || payload.source === "exec" || payload.source === "mcp") return false;
  if (payload.attached_thread === true) return false;
  return !/tui|exec|cli|vscode/i.test(String(payload.originator ?? ""));
}

async function findIn(directory, id) {
  try {
    const names = await readdir(directory);
    const plain = `-${id}.jsonl`;
    const compressed = `-${id}.jsonl.zst`;
    const name = names.find((entry) => entry.startsWith("rollout-") && entry.endsWith(plain))
      ?? names.find((entry) => entry.startsWith("rollout-") && entry.endsWith(compressed));
    return name ? join(directory, name) : null;
  } catch { return null; }
}

async function walk(directory, id, depth) {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); } catch { return null; }
  const plain = `-${id}.jsonl`;
  const compressed = `-${id}.jsonl.zst`;
  let compressedMatch = null;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith("rollout-")) continue;
    if (entry.name.endsWith(plain)) return join(directory, entry.name);
    if (!compressedMatch && entry.name.endsWith(compressed)) compressedMatch = join(directory, entry.name);
  }
  if (compressedMatch) return compressedMatch;
  if (depth === 0) return null;
  for (const entry of entries.filter((item) => item.isDirectory()).sort((a, b) => b.name.localeCompare(a.name))) {
    const found = await walk(join(directory, entry.name), id, depth - 1);
    if (found) return found;
  }
  return null;
}


// request_user_input 参数里的第一个问题标题。
function questionTitle(args) {
  try {
    const input = typeof args === "string" ? JSON.parse(args) : args;
    const question = input?.questions?.[0];
    return firstLine(question?.title ?? question?.question ?? question?.header ?? null);
  } catch {
    return null;
  }
}

// 问句收尾时取最后一个非空行作为问题，否则取第一行作为回复摘要。
function replySummary(text, asking) {
  if (typeof text !== "string") return null;
  return asking ? firstLine(text.trimEnd().split("\n").at(-1)) : firstLine(text);
}

const fileName = (path) => path.trim().split(/[\\/]/).filter(Boolean).at(-1) ?? path.trim();
const unescape = (value) => { try { return JSON.parse(`"${value}"`); } catch { return value; } };

// 工具调用 → 一行人话。exec 是 Codex 的 JS 编排工具，参数里的 tools.xxx(...) 才是真正的动作。
export function describeTool(name, input) {
  const text = typeof input === "string" ? input : JSON.stringify(input ?? "");
  const patch = text.match(/\*\*\* (Update|Add|Delete) File: ([^\n\\]+)/);
  if (patch) return `${{ Update: "修改", Add: "新建", Delete: "删除" }[patch[1]]} ${fileName(patch[2])}`;
  const calls = [...text.matchAll(/tools\.(\w+)\(/g)].map((match) => match[1]);
  const action = calls[0] ?? name;
  if (action === "exec_command" || action === "shell" || action === "local_shell") {
    const commands = [...text.matchAll(/\bcmd\\?"?\s*:\s*\\?"((?:[^"\\]|\\.)*)\\?"/g)].map((match) => unescape(match[1]));
    const command = firstLine(commands[0] ?? (Array.isArray(input?.command) ? input.command.join(" ") : ""), 60);
    if (calls.length > 1 || commands.length > 1) return `运行 ${Math.max(calls.length, commands.length)} 条命令${command ? ` · ${command}` : ""}`;
    return command ? `运行 ${command}` : "运行命令";
  }
  const labels = {
    update_plan: "更新计划", apply_patch: "修改文件", view_image: "查看图片", spawn_agent: "派出子代理",
    wait_agent: "等待子代理", wait: "等待子代理", send_message: "给子代理发消息", followup_task: "给子代理追加任务",
    list_agents: "查看子代理", interrupt_agent: "打断子代理", sleep: "等待中", js: "运行脚本", web_search: "搜索网页"
  };
  if (/request_user_input/.test(action)) return "在等你回答";
  return labels[action] ?? `调用 ${action}`;
}

/**
 * 回合生命周期的增量归约器（status 用）：createLifecycleState() → applyLifecycleText(state, 新增的完整行)…
 * → finishLifecycle(state, { inTurn })。同一份状态可以随文件追加不断喂入新行，结果与一次读完整段尾部完全一致，
 * 数据源因此只需按文件 identity + offset 读新增字节。首行可能被截断，解析失败的行直接跳过。
 *
 * 回合以问句结束，或回合中有尚未得到回答的 request_user_input 调用时，状态为 asking。
 * 异步提问不阻塞回合：Codex 问完可能再补一句再结束回合，问题卡仍挂着等回答，所以回合结束后照样算 asking。
 * activity：进行中时最近的动作；summary：回合结束时的回复摘要（提问时是问题本身）。
 */
export function createLifecycleState() {
  return {
    last: null,
    sawItem: false,
    activity: null,
    // 本回合 Codex 最近一次的进度说明；思考间隙显示它，比「思考中」更能看出做到哪了。
    note: null,
    pending: new Set(),
    // 还在执行的工具调用（call_id → 描述）：并发工具里一个先返回时，活动仍显示其它还没返回的工具，而不是「思考中」。
    calls: new Map(),
    // 异步提问（request_user_input_async）的工具输出立即返回 accepted，
    // 要等用户回答（send_user_message_question_reply 消息里带着 call_id）才算答完。call_id → 问题标题，用作摘要。
    asking: new Map(),
    // 还没回答的提问各自是什么时候问的（call_id → 毫秒）。回合中途提问时，「这次结果」的时间是提问时间，
    // 不是回合开始时间，否则加入看板或看过会话之后的新提问永远算不上未读。
    askedAt: new Map()
  };
}

export function applyLifecycleText(state, text) {
  for (const line of text.split("\n")) {
    if (line.includes("\"response_item\"")) {
      state.sawItem = true;
      if (state.asking.size && line.includes("send_user_message_question_reply")) {
        for (const callId of state.asking.keys()) if (line.includes(callId)) { state.asking.delete(callId); state.askedAt.delete(callId); }
      }
      // 工具输出可能很大，只抠 call_id，不整行解析。
      if (line.includes("_call_output\"")) {
        const callId = line.match(/"call_id":"([^"]+)"/)?.[1];
        if (callId && state.pending.delete(callId)) state.askedAt.delete(callId);
        if (callId) state.calls.delete(callId);
        state.activity = state.calls.size ? [...state.calls.values()].at(-1) : "思考中";
        continue;
      }
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      const payload = record.payload ?? {};
      if (payload.type === "reasoning") state.activity = "思考中";
      else if (payload.type === "message" && payload.role === "assistant") {
        const plan = planFromMessage(payload);
        const progress = plan && (plan.steps.find(step => step.status === "in_progress")?.text
          || `计划 ${plan.steps.filter(step => step.status === "completed").length}/${plan.steps.length} 步`);
        state.note = (plan ? progress : firstLine((payload.content ?? []).map((part) => part?.text ?? "").join("\n"))) ?? state.note;
        state.activity = state.note ?? state.activity;
      } else if (payload.type === "function_call" || payload.type === "custom_tool_call") {
        const asked = /request_user_input_async/.test(payload.name ?? "") ? "async" : /request_user_input/.test(payload.name ?? "") ? "sync" : null;
        if (asked === "async") state.asking.set(payload.call_id, questionTitle(payload.arguments));
        else if (asked === "sync") state.pending.add(payload.call_id);
        if (asked) state.askedAt.set(payload.call_id, Date.parse(record.timestamp));
        state.activity = describeTool(payload.name, payload.arguments ?? payload.input);
        if (typeof payload.call_id === "string" && payload.call_id) state.calls.set(payload.call_id, state.activity);
      }
      continue;
    }
    if (!line.includes("\"event_msg\"")) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    const payload = record?.payload;
    let status = record?.type === "event_msg" ? LIFECYCLE[payload?.type] : undefined;
    if (!status) continue;
    if (payload.type === "turn_aborted") status = abortStatus(payload);
    if (status === "running") { state.pending.clear(); state.asking.clear(); state.askedAt.clear(); state.calls.clear(); state.activity = "思考中"; state.note = null; }
    else state.calls.clear();
    if (status === "idle" && endsWithQuestion(payload.last_agent_message)) status = "asking";
    const at = Date.parse(record.timestamp);
    state.last = { status, at: Number.isFinite(at) ? at : null, summary: replySummary(payload.last_agent_message, status === "asking") };
  }
  return state;
}

/**
 * 归约状态 → 最后一个回合生命周期（不修改 state，之后还能继续喂新行）。
 * inTurn：调用方确认喂入的只是文件尾部窗口。窗口里有回合内条目却没有任何回合事件，
 * 说明回合开始在窗口之前且尚未结束（长回合的 task_started 可能在几 MB 之前）。
 */
export function finishLifecycle(state, { inTurn = false } = {}) {
  let last = state.last ? { ...state.last } : null;
  if (!last && inTurn && state.sawItem) last = { status: "running", at: null, summary: null };
  if (last && !["running", "interrupted", "stopped"].includes(last.status) && state.asking.size) {
    last.status = "asking";
    last.summary = [...state.asking.values()].findLast(Boolean) ?? last.summary;
  }
  if (last?.status === "running") {
    const waiting = state.pending.size + state.asking.size > 0;
    if (waiting) last.status = "asking";
    last.activity = waiting ? "在等你回答" : state.activity === "思考中" && state.note ? state.note : state.activity;
  }
  // 回合中途提问：结果时间取最近一次还没回答的提问（回合结束后才算 asking 的，回合结束时间本来就更晚）。
  if (last?.status === "asking") {
    const latest = Math.max(...[...state.askedAt.values()].filter(Number.isFinite));
    if (Number.isFinite(latest) && !(last.at >= latest)) last.at = latest;
  }
  return last;
}

/** 一次性解析一段 rollout 尾部文本（兼容旧调用方与测试）。 */
export function lastLifecycle(text, { inTurn = false } = {}) {
  return finishLifecycle(applyLifecycleText(createLifecycleState(), text), { inTurn });
}

// 工具归到哪条泳道：命令、改文件、子代理、等你回答，其余归「其它」。
export function toolLane(name, input) {
  const text = typeof input === "string" ? input : JSON.stringify(input ?? "");
  if (/request_user_input/.test(name ?? "") || /request_user_input/.test(text)) return "you";
  if (/\*\*\* (Update|Add|Delete) File:/.test(text) || name === "apply_patch") return "edit";
  const action = text.match(/tools\.(\w+)\(/)?.[1] ?? name;
  if (/^(exec_command|shell|local_shell|js|write_stdin)$/.test(action)) return "shell";
  if (/agent|send_message|followup_task|^wait$/.test(action)) return "agent";
  return "other";
}

const stampOf = (line) => Date.parse(line.match(/"timestamp":"([^"]+)"/)?.[1]);
const MAX_TRACE_TURNS = 6;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const EXACT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 子 Agent 工具协议里指向子会话的结构化字段（send_message / followup_task / wait / interrupt_agent 等的目标，spawn_agent 的返回）。
const TARGET_FIELDS = ["id", "agent_id", "agentId", "target", "thread_id", "threadId", "child_thread_id", "new_thread_id"];
const TARGET_PATTERN = new RegExp(`(?:^|[^A-Za-z0-9_])(?:${TARGET_FIELDS.join("|")}|ids)\\\\?["']?\\s*[:=]\\s*\\[?\\s*\\\\?["'](${UUID.source})`, "i");

function structuredTarget(value) {
  if (!value || typeof value !== "object") return null;
  for (const field of TARGET_FIELDS) {
    if (typeof value[field] === "string" && EXACT_UUID.test(value[field])) return value[field].toLowerCase();
  }
  if (Array.isArray(value.ids)) {
    const first = value.ids.find((item) => typeof item === "string" && EXACT_UUID.test(item));
    if (first) return first.toLowerCase();
  }
  return null;
}

/**
 * 子 Agent 工具调用指向的已有子会话：只认工具协议里的结构化目标字段（JSON 参数，或 exec 编排代码里 `tools.xxx({ id: "…" })`
 * 的字面量），不从消息正文里随便抓第一个 UUID。spawn_agent 新建子会话，参数里没有目标，子会话 id 以它的返回为准。
 */
export function agentCallTarget(name, input) {
  const text = typeof input === "string" ? input : JSON.stringify(input ?? "");
  const action = text.match(/tools\.(\w+)\(/)?.[1] ?? name;
  if (action === "spawn_agent") return null;
  let parsed = input;
  if (typeof input === "string") { try { parsed = JSON.parse(input); } catch { parsed = null; } }
  return structuredTarget(parsed) ?? text.match(TARGET_PATTERN)?.[1]?.toLowerCase() ?? null;
}

/** spawn_agent 等工具输出里的子会话 id：先认结构化字段（agent_id / thread_id …），没有时才取输出开头的 UUID。 */
export function agentOutputTarget(head) {
  return head.match(TARGET_PATTERN)?.[1]?.toLowerCase() ?? head.match(UUID)?.[0]?.toLowerCase() ?? null;
}

/** 工具输出开头 → 失败细分：exit（命令非零退出）/ error（脚本报错）/ timeout / rejected（被拒绝执行）；成功为 null。 */
export function toolFailure(head) {
  if (/Process exited with code [1-9]|"exit_code":\s*[1-9]/.test(head)) return "exit";
  if (/timed? ?out|deadline exceeded/i.test(head)) return "timeout";
  if (/rejected|denied by (?:the )?user|not approved/i.test(head)) return "rejected";
  if (/Script (failed|error)/.test(head)) return "error";
  return null;
}

/**
 * 单个会话的 Trace：把最近几个回合切成首尾相接的段。
 * 模型段（think 思考 / reply 回复 / call 组织工具调用）以上一个事件为起点、条目写入时刻为终点；
 * 工具段以调用与输出配对（call_id），一次响应结束（token_count）前工具不会真正开始。
 * token 只在一次模型响应结束后写入，挂在这次响应的最后一段上。进行中的回合最后一段 end 为 null。
 */
export function parseTrace(text) {
  const turns = [];
  let model = null;
  let contextWindow = null;
  let turn = null;
  let cursor = 0;
  let group = [];
  const pending = new Map();
  const push = (segment) => { turn.segments.push(segment); return segment; };
  const modelSegment = (kind, at, label) => {
    if (at - cursor < 1) { cursor = Math.max(cursor, at); return null; }
    // 连续几段思考（多条推理摘要）合成一段。
    const previous = turn.segments.at(-1);
    if (kind === "think" && previous?.kind === "think" && previous.end === cursor && group.includes(previous)) {
      previous.end = at;
      cursor = at;
      return previous;
    }
    const segment = push({ kind, lane: "model", start: cursor, end: at, label });
    group.push(segment);
    cursor = at;
    return segment;
  };
  for (const line of text.split("\n")) {
    if (line.includes("\"turn_context\"")) { model = line.match(/"model":"([^"]+)"/)?.[1] ?? model; continue; }
    const at = stampOf(line);
    if (!Number.isFinite(at)) continue;
    const event = line.includes("\"event_msg\"") && line.match(/"payload":\{"type":"(\w+)"/)?.[1];
    if (event === "task_started") {
      if (turn && turn.end === null) { turn.end = at; turn.status = "interrupted"; }
      turn = { start: at, end: null, status: "running", ttftMs: null, asking: false, segments: [], notes: [], tokens: { input: 0, output: 0, reasoning: 0 } };
      turns.push(turn);
      cursor = at;
      group = [];
      pending.clear();
      continue;
    }
    if (!turn || turn.end !== null) continue;
    if (event === "task_complete" || event === "turn_aborted") {
      let record;
      try { record = JSON.parse(line); } catch { record = null; }
      turn.end = at;
      turn.status = event === "turn_aborted" ? abortStatus(record?.payload) : "done";
      turn.ttftMs = Number.isFinite(record?.payload?.time_to_first_token_ms) ? record.payload.time_to_first_token_ms : null;
      turn.asking = event === "task_complete" && endsWithQuestion(record?.payload?.last_agent_message);
      for (const segment of pending.values()) segment.end = at;
      pending.clear();
      continue;
    }
    if (event === "token_count") {
      let usage;
      try { usage = JSON.parse(line).payload?.info; } catch { continue; }
      contextWindow = usage?.model_context_window ?? contextWindow;
      const last = usage?.last_token_usage;
      if (!last) continue;
      turn.tokens.input = last.input_tokens ?? turn.tokens.input;
      turn.tokens.output += last.output_tokens ?? 0;
      turn.tokens.reasoning += last.reasoning_output_tokens ?? 0;
      const tail = group.at(-1);
      if (tail) {
        const busy = group.reduce((sum, segment) => sum + (segment.end - segment.start), 0);
        tail.tokens = { output: last.output_tokens ?? 0, reasoning: last.reasoning_output_tokens ?? 0, perSecond: busy > 0 ? Math.round(((last.output_tokens ?? 0) * 1000) / busy) : null };
      }
      group = [];
      // 工具在整次响应结束后才执行。
      for (const segment of pending.values()) segment.start = Math.max(segment.start, at);
      cursor = Math.max(cursor, at);
      continue;
    }
    if (!line.includes("\"response_item\"")) continue;
    if (line.includes("_call_output\"")) {
      const callId = line.match(/"call_id":"([^"]+)"/)?.[1];
      const segment = pending.get(callId);
      if (!segment) continue;
      pending.delete(callId);
      segment.end = at;
      const head = line.slice(line.indexOf("\"output\""), line.indexOf("\"output\"") + 400);
      const failure = toolFailure(head);
      segment.failed = failure !== null;
      if (failure) segment.failure = failure;
      // 子代理工具的输出带着子会话（线程）id：Trace 据此关联子 Agent（结构化字段优先）。
      if (segment.lane === "agent" && !segment.childThreadId) {
        const child = agentOutputTarget(head);
        if (child) segment.childThreadId = child;
      }
      if (!pending.size) cursor = Math.max(cursor, at);
      continue;
    }
    let payload;
    try { payload = JSON.parse(line).payload ?? {}; } catch { continue; }
    if (payload.type === "reasoning") modelSegment("think", at, "思考");
    else if (payload.type === "message" && payload.role === "assistant") {
      const plan = planFromMessage(payload);
      const text = plan ? "更新计划" : firstLine((payload.content ?? []).map((part) => part?.text ?? "").join("\n"));
      modelSegment("reply", at, text ?? "回复");
      // Codex 干活途中的进度说明（commentary）；没列计划时，Trace 用它们推断做过哪些阶段。
      if (text && !plan && payload.phase !== "final_answer") turn.notes = [...turn.notes, { at, text }].slice(-MAX_TURN_NOTES);
    } else if (payload.type === "function_call" || payload.type === "custom_tool_call") {
      const input = payload.arguments ?? payload.input;
      const label = describeTool(payload.name, input);
      modelSegment("call", at, `准备${label}`);
      const lane = toolLane(payload.name, input);
      // 并发工具按调用 id（call_id）各自配对：结束一个不影响其它仍在执行的调用。
      const segment = push({ kind: "tool", lane, start: at, end: null, label, failed: false, ...(payload.call_id ? { invocationId: String(payload.call_id) } : {}) });
      // 给已有子代理发消息 / 等它：参数里的结构化目标字段就是子会话 id（spawn_agent 的子会话以返回为准）。
      if (lane === "agent") {
        const child = agentCallTarget(payload.name, input);
        if (child) segment.childThreadId = child;
      }
      if (payload.call_id) pending.set(payload.call_id, segment);
    }
  }
  if (turn && turn.end === null) {
    // 最后一段还在进行：等工具，或模型正在思考/输出。
    if ([...pending.values()].some((segment) => segment.lane === "you")) turn.asking = true;
    if (!pending.size) push({ kind: "think", lane: "model", start: cursor, end: null, label: "思考中" });
  }
  return { model, contextWindow, turns: turns.slice(-MAX_TRACE_TURNS) };
}

async function readRange(path, start, end) {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(Math.max(0, end - start));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

// 只取完整的行：窗口中途开始时丢掉第一段残行，末尾没写完的半行留到下次。used 为消费到的字节数。
function completeLines(buffer, skipFirst) {
  const from = skipFirst ? buffer.indexOf(10) + 1 : 0;
  if (skipFirst && from === 0) return { text: "", used: 0 };
  const last = buffer.lastIndexOf(10);
  if (last < from) return { text: "", used: from };
  return { text: buffer.subarray(from, last + 1).toString("utf8"), used: last + 1 };
}

async function readZstdBuffer(path, size) {
  if (!zstdDecompressAsync) return null;
  const fileSize = size ?? (await stat(path)).size;
  if (fileSize > ZSTD_FILE_LIMIT) return null;
  try {
    return await zstdDecompressAsync(await readFile(path), { maxOutputLength: ZSTD_OUTPUT_LIMIT });
  } catch {
    return null;
  }
}

async function readTail(path, size, bytes) {
  if (isZstdPath(path)) {
    const decompressed = await readZstdBuffer(path, size);
    if (!decompressed) return "";
    return decompressed.subarray(Math.max(0, decompressed.length - bytes)).toString("utf8");
  }
  const handle = await open(path, "r");
  try {
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally { await handle.close(); }
}

const LOCAL_CLIENT_KEY = "thread-client-id-v1:local%3A";
const BINDINGS_SQL = `SELECT key, value FROM settings
  WHERE key IN ('client-thread-bindings-v1', 'thread-project-assignments')
     OR key GLOB '${LOCAL_CLIENT_KEY}*'`;

function parseBindings(scopes) {
  const real = new Map();
  const client = new Map();
  const projects = new Map();
  const entries = (value) => value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : [];
  const bind = (key, id) => {
    if (typeof key !== "string" || !key.startsWith(CLIENT_PREFIX)) return;
    const temp = key.slice(CLIENT_PREFIX.length);
    if (!THREAD_ID_PATTERN.test(temp) || typeof id !== "string" || !THREAD_ID_PATTERN.test(id)) return;
    if (real.has(temp) || client.has(id)) return;
    real.set(temp, id);
    client.set(id, temp);
  };
  for (const scope of scopes) {
    for (const [key, id] of entries(scope?.["client-thread-bindings-v1"])) bind(key, id);
    for (const [key, value] of entries(scope?.["thread-project-assignments"])) {
      const projectId = value?.projectId;
      if (!THREAD_ID_PATTERN.test(key) || typeof projectId !== "string" || !projectId || projectId.length > 1024) continue;
      projects.set(key, projectId);
    }
  }
  // 正向表会淘汰较早的会话，只用本地反向记录补缺，不覆盖现有绑定。
  for (const scope of scopes) {
    for (const [key, value] of entries(scope)) {
      if (key.startsWith(LOCAL_CLIENT_KEY)) bind(value, key.slice(LOCAL_CLIENT_KEY.length));
    }
  }
  return { real, client, projects };
}

async function readSqliteBindings(path) {
  const rows = await querySqlite(path, BINDINGS_SQL, { useNodeSqlite: true });
  const scopes = [];
  for (const { key, value } of rows) {
    try { scopes.push({ [key]: JSON.parse(value) }); } catch { /* 单条坏数据不影响其他窗口。 */ }
  }
  if (!scopes.length) throw new Error("没有可读的 Codex 会话设置");
  return parseBindings(scopes);
}

async function readJsonBindings(path) {
  if ((await stat(path)).size > STATE_FILE_LIMIT) throw new Error("Codex 全局设置过大");
  const root = JSON.parse(await readFile(path, "utf8"));
  return parseBindings([root, ...Object.values(root ?? {})]);
}

// 每个会话文件的增量摘要缓存：覆盖全部活跃任务（看板上限 100），只按条数兜底淘汰最久未用的。
const SUMMARY_CACHE_LIMIT = 512;
// 最近这么久写过的会话按「温」档轮询（每秒），更久没动的轮流低速检查。
const RECENT_MS = 15 * 60_000;
// Trace 结果缓存（文件身份不变时直接返回）：按字节预算淘汰，避免大回合长期占内存。
const TRACE_CACHE_BYTES = 4 * 1024 * 1024;
// 一次读多个会话时的并发上限（禁止对 100 条任务同时发起尾读）。
const READ_CONCURRENCY = 4;
const LIST_LIMIT_MAX = 500;
// 会话列表资格（session_meta 是否是桌面端用户会话）的缓存上限：session_meta 写定后不变，按 id 缓存结论。
const ELIGIBILITY_CACHE_LIMIT = 4096;
const ARCHIVED_ROLLOUT = /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i;

async function mapLimit(items, limit, run) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index], index);
    }
  }));
  return results;
}

const sameFile = (entry, info) => entry && info && entry.ino === info.ino && entry.dev === info.dev;
// 会话记录文件的身份：摘要、Trace 缓存、Trace 戳与指纹共用（设备 + inode + 大小 + 修改时间）。
const rolloutIdentity = (info) => fileIdentity(info);
// offset 之前最后 64 字节：追加读取时核对，识别同一 inode 上的原地改写。
const ANCHOR_BYTES = 64;
const anchorOf = (previous, consumed) => {
  const joined = previous ? Buffer.concat([previous, consumed]) : consumed;
  return Buffer.from(joined.subarray(Math.max(0, joined.length - ANCHOR_BYTES)));
};

export class CodexSessions {
  constructor({ codexHome = defaultCodexHome(), now = Date.now, statCache = createStatCache({ ttlMs: 0, now }), watchImpl, watchTiers } = {}) {
    this.codexHome = codexHome;
    this.now = now;
    this.statCache = statCache;
    // watchTiers：分级轮询参数（tickMs / hotMs / warmMs / coldRate …），只供测试与基准调整。
    this.watchOptions = { ...(watchImpl ? { watchImpl } : {}), ...watchTiers };
    this.paths = new Map();
    this.misses = new Map();
    // 订阅里的发现任务对还没找到会话记录的 id 定期重找：按日期目录找很便宜，整树遍历每个 id 每 MISS_CACHE_MS 最多一次。
    this.walks = new Map();
    this.indexPath = join(codexHome, "session_index.jsonl");
    this.index = { identity: null, titles: new Map(), order: [] };
    this.stateDb = join(codexHome, ".codex-global-state.sqlite");
    this.stateJson = join(codexHome, ".codex-global-state.json");
    this.statePaths = [this.stateDb, this.stateDb + "-wal", this.stateJson];
    this.state = parseBindings([]);
    // rollout 路径 → 增量摘要 { dev, ino, size, mtimeMs, offset, lifecycle, partial, plan? }：status 与 plan 共用一次读取，
    // 文件身份不变时零读取，追加时只读新增的完整行；同一路径的推进串行，避免重复计入事件。
    this.summaries = new Map();
    this.advancing = new Map();
    this.traces = new Map();
    this.traceBytes = 0;
    this.eligibility = new Map();
  }

  // 新会话自动加入看板用，与 AntigravitySessions 同一接口：是否是用户在桌面端自己新开的会话、创建时间。
  isUserSession(meta) { return isDesktopUserSession(meta); }
  createdAt(meta) { return threadCreatedAt(meta?.id); }
  isValidId(id) { return typeof id === "string" && THREAD_ID_PATTERN.test(id); }

  /**
   * 统一新会话发现接口：封装 rollout 目录扫描、session_meta 解析与 isDesktopUserSession 过滤。
   * - baselineOnly: true 时只返回已有文件键，不逐个读取文件首行；
   * - skipKeys: Set<string> 中已记录的键跳过重复读取；
   * - ready: false 表示首行暂未写完或解析失败，由调用方在超时前重试；
   * - ready: true 且 id 非空表示已确认是用户在桌面端新开的会话。
   */
  async listRecentUserSessions({ skipKeys = null, baselineOnly = false } = {}) {
    const paths = await this.recentRollouts();
    if (baselineOnly) {
      return paths.map((key) => ({ key, known: true, ready: true, id: null, createdAt: null }));
    }
    const entries = [];
    for (const key of paths) {
      if (skipKeys?.has(key)) {
        entries.push({ key, known: true, ready: true, id: null, createdAt: null });
        continue;
      }
      const meta = await this.sessionMeta(key).catch(() => null);
      if (!meta) {
        entries.push({ key, ready: false, id: null, createdAt: null });
        continue;
      }
      const id = typeof meta.id === "string" && isDesktopUserSession(meta) ? meta.id : null;
      entries.push({ key, ready: true, id, createdAt: id ? this.createdAt(meta) : null });
    }
    return entries;
  }

  // 同一轮看板刷新会并发查多个任务，共用一次读取。SQLite 的 WAL 提交也要唤醒长轮询。
  async bindings() {
    if (!this.loadingBindings) {
      this.loadingBindings = this.loadBindings().finally(() => { this.loadingBindings = null; });
    }
    return this.loadingBindings;
  }

  async loadBindings() {
    const [db, wal, json] = await Promise.all(this.statePaths.map(async (path, index) => (index === 1 ? walIdentity : fileIdentity)(await this.statCache.stat(path))));
    const stamp = [db, wal, json].join("|");
    if (stamp === this.state.stamp) return this.state;
    if (db !== "-") {
      try {
        this.state = { ...await readSqliteBindings(this.stateDb), stamp, sqlite: true };
        return this.state;
      } catch {
        // 库被占用时沿用最近的成功结果，下次重试，不让迁移前的 JSON 覆盖新绑定。
        if (this.state.sqlite) return this.state;
      }
    }
    if (json !== "-") {
      try {
        this.state = { ...await readJsonBindings(this.stateJson), stamp: db === "-" ? stamp : null };
      } catch { /* 旧版写入过程中保留上次快照。 */ }
    }
    return this.state;
  }

  /** 客户端临时 id 换成真实会话 id；没有绑定时原样返回。 */
  async canonicalId(id) {
    return (await this.bindings()).real.get(id) ?? id;
  }

  /** 同一会话的另一个 id（真实 id ↔ 客户端临时 id），侧栏可能用任一个。 */
  async aliases(id) {
    const { real, client } = await this.bindings();
    return [real.get(id), client.get(id)].filter(Boolean);
  }

  /** 会话在 Codex 侧栏里所属的项目 id（真实 id 与客户端临时 id 都查）；没有分配时为 null。 */
  async projectOf(id) {
    const { real, client, projects } = await this.bindings();
    return projects.get(id) ?? projects.get(real.get(id)) ?? projects.get(client.get(id)) ?? null;
  }

  /**
   * 今天和昨天两个日期目录里的会话记录文件（跨零点时昨天新建的也在内），目录不存在时为空。
   * 目录在但一时读不出来（如句柄用尽）时抛出：调用方靠「列表里没有」判断文件已不在，不能把读失败当成空目录。
   */
  async recentRollouts() {
    const sessions = join(this.codexHome, "sessions");
    const now = this.now();
    const paths = [];
    for (const directory of new Set([dayDir(sessions, now - DAY_MS), dayDir(sessions, now)])) {
      let names;
      try { names = await readdir(directory); }
      catch (error) {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") continue;
        throw error;
      }
      for (const name of names) if (isRolloutName(name)) paths.push(join(directory, name));
    }
    return paths;
  }

  /**
   * 会话记录第一行的 session_meta.payload。第一行还没写完或解析失败时为 null（调用方稍后再读）；
   * 第一行完整但不是 session_meta 时为空对象。
   */
  async sessionMeta(path) {
    if (isZstdPath(path)) {
      const decompressed = await readZstdBuffer(path);
      if (!decompressed) return null;
      const end = decompressed.indexOf(10);
      const slice = end < 0 ? decompressed : decompressed.subarray(0, end);
      if (slice.length > META_LINE_LIMIT) return null;
      try {
        const line = JSON.parse(slice.toString("utf8"));
        return line?.type === "session_meta" && line.payload && typeof line.payload === "object" && !Array.isArray(line.payload) ? line.payload : {};
      } catch { return null; }
    }
    const handle = await open(path, "r");
    try {
      const chunks = [];
      let total = 0;
      for (;;) {
        const buffer = Buffer.alloc(Math.min(64 * 1024, META_LINE_LIMIT - total));
        if (!buffer.length) return null;
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
        if (!bytesRead) return null;
        const chunk = buffer.subarray(0, bytesRead);
        const end = chunk.indexOf(10);
        chunks.push(end < 0 ? chunk : chunk.subarray(0, end));
        total += bytesRead;
        if (end >= 0) break;
      }
      const line = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      return line?.type === "session_meta" && line.payload && typeof line.payload === "object" && !Array.isArray(line.payload) ? line.payload : {};
    } catch { return null; } finally { await handle.close(); }
  }

  async locate(rawId) {
    return (await this.#locateInfo(await this.canonicalId(rawId))).path;
  }

  // 规范 id → `{ path, info }`：缓存的路径只 stat 一次，这次的身份同时用于读取与指纹。
  // 只有确认不存在（ENOENT / ENOTDIR，stat 缓存记为 null）才当作找不到；EBUSY、EACCES 等照常抛出，
  // 由调用方按读取失败处理（控制面沿用上一次可信快照并标记 degraded），不把读失败当成「会话没了」。
  async #locateInfo(id) {
    const cached = this.paths.get(id);
    if (cached) {
      const info = await this.statCache.stat(cached);
      if (info) return { path: cached, info };
      this.paths.delete(id);
    }
    const path = await this.#search(id);
    const info = path ? await this.statCache.stat(path) : null;
    return info ? { path, info } : { path: null, info: null };
  }

  async #search(id, { retry = false } = {}) {
    const now = this.now();
    if (!retry && (this.misses.get(id) ?? 0) > now) return null;
    const sessions = join(this.codexHome, "sessions");
    const created = threadCreatedAt(id);
    let found = null;
    if (created) {
      for (const offset of [0, -86_400_000, 86_400_000]) {
        found = await findIn(dayDir(sessions, created + offset), id);
        if (found) break;
      }
    }
    if (!found && (!retry || (this.walks.get(id) ?? 0) <= now)) {
      found = await walk(sessions, id, 3);
      if (!found) this.walks.set(id, now + MISS_CACHE_MS);
    }
    if (found) { this.paths.set(id, found); this.misses.delete(id); this.walks.delete(id); }
    else this.misses.set(id, now + MISS_CACHE_MS);
    return found;
  }

  /** 订阅用：规范 id 当前的会话记录路径（缓存的路径先确认还在；不在了或从没找到时重找，不受负缓存限制）。 */
  async #relocate(id) {
    const cached = this.paths.get(id);
    if (cached) {
      // 一时 stat 不了（EBUSY 等）不等于文件没了：保留原路径，下一轮再确认。
      const info = await this.statCache.stat(cached).catch(() => undefined);
      if (info !== null) return cached;
      this.paths.delete(id);
    }
    return this.#search(id, { retry: true });
  }

  async isArchived(rawId) {
    const id = await this.canonicalId(rawId);
    try {
      return (await readdir(join(this.codexHome, "archived_sessions"))).some((name) => name.includes(`-${id}.jsonl`));
    } catch { return false; }
  }

  // ---- 增量摘要（status 与 plan 共用） ----

  /** 取路径的增量摘要并推进到文件当前末尾；同一路径串行（并发的看板刷新不会重复计入事件）。info 是本轮 stat 的结果。 */
  #summary(path, info, { plan = false } = {}) {
    const run = (this.advancing.get(path) ?? Promise.resolve()).then(async () => {
      const entry = await this.#advance(path, info);
      if (plan && !entry.plan) await this.#ensurePlan(path, entry);
      return entry;
    });
    const settled = run.catch(() => {});
    this.advancing.set(path, settled);
    void settled.then(() => { if (this.advancing.get(path) === settled) this.advancing.delete(path); });
    return run;
  }

  async #advance(path, info) {
    let entry = this.summaries.get(path);
    if (entry && sameFile(entry, info) && entry.size === info.size && entry.mtimeMs === info.mtimeMs) {
      this.summaries.delete(path);
      this.summaries.set(path, entry);
      return entry;
    }
    if (isZstdPath(path)) {
      // 压缩归档整体不可追加：身份变化时整份解压重建。
      entry = { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, zstd: true, ...await this.#zstdSummary(path, info.size) };
    } else {
      // 只有同一个文件真正变长了才走追加：连同 offset 之前的一小段锚点一起读，锚点对不上说明文件被原地改写，按重建处理。
      // 身份变了但没有变长（等长改写、截断后写回同样长度、touch）一律重建，绝不把它当成「追加了 0 字节」沿用旧摘要。
      const grown = entry && sameFile(entry, info) && info.size > entry.size && info.size >= entry.offset;
      const appended = grown && info.size - entry.offset <= TAIL_BYTES.at(-1)
        ? await this.#readAppended(path, entry, info.size) : null;
      if (!appended) {
        // 首次、轮转（inode 变了）、截断、原地改写或新增内容超过最大窗口：从尾部窗口重建。
        entry = { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, ...await this.#tailSummary(path, info.size) };
      } else {
        const { text, used } = completeLines(appended, false);
        applyLifecycleText(entry.lifecycle, text);
        if (entry.plan) applyPlanEvents(entry.plan, parsePlanEvents(text));
        const offset = entry.offset + used;
        entry = { ...entry, offset, anchor: anchorOf(entry.anchor, appended.subarray(0, used)), size: info.size, mtimeMs: info.mtimeMs };
      }
    }
    this.summaries.delete(path);
    this.summaries.set(path, entry);
    while (this.summaries.size > SUMMARY_CACHE_LIMIT) this.summaries.delete(this.summaries.keys().next().value);
    return entry;
  }

  // 读 [offset, size) 的新增字节；先核对 offset 之前的锚点（原地改写时对不上，返回 null 由调用方重建）。
  async #readAppended(path, entry, size) {
    const anchor = entry.anchor ?? Buffer.alloc(0);
    const bytes = await readRange(path, entry.offset - anchor.length, size);
    if (!bytes.subarray(0, anchor.length).equals(anchor)) return null;
    return bytes.subarray(anchor.length);
  }

  // 尾部窗口按 128KB → 2MB 逐步加大，直到看到回合事件；之后的追加从 offset 接着读。
  async #tailSummary(path, size) {
    let lifecycle = createLifecycleState();
    let start = 0;
    let used = 0;
    let buffer = Buffer.alloc(0);
    for (const bytes of TAIL_BYTES) {
      start = Math.max(0, size - bytes);
      buffer = await readRange(path, start, size);
      const lines = completeLines(buffer, start > 0);
      used = lines.used;
      lifecycle = applyLifecycleText(createLifecycleState(), lines.text);
      if (lifecycle.last || start === 0) break;
    }
    return { lifecycle, offset: start + used, anchor: anchorOf(null, buffer.subarray(0, used)), partial: start > 0, plan: null };
  }

  async #zstdSummary(path, size) {
    const decompressed = await readZstdBuffer(path, size);
    if (!decompressed) return { lifecycle: createLifecycleState(), offset: size, partial: false, plan: null, decompressedSize: 0 };
    let lifecycle = createLifecycleState();
    let partial = false;
    for (const bytes of TAIL_BYTES) {
      const start = Math.max(0, decompressed.length - bytes);
      lifecycle = applyLifecycleText(createLifecycleState(), decompressed.subarray(start).toString("utf8"));
      partial = start > 0;
      if (lifecycle.last || start === 0) break;
    }
    return { lifecycle, offset: size, partial, plan: null };
  }

  /** 计划需要更大的窗口找回合开头（2MB → 16MB），只在第一次要计划时补读一次，之后随追加增量更新。 */
  async #ensurePlan(path, entry) {
    if (entry.zstd) {
      const decompressed = await readZstdBuffer(path, entry.size);
      let state = createPlanState();
      if (decompressed) {
        for (const window of PLAN_WINDOWS) {
          const start = Math.max(0, decompressed.length - window);
          const { text } = completeLines(decompressed.subarray(start), start > 0);
          const events = parsePlanEvents(text);
          if (start === 0 || window === PLAN_WINDOWS.at(-1) || events.some((event) => event.type === "turn")) {
            state = applyPlanEvents(createPlanState(), events);
            break;
          }
        }
      }
      entry.plan = state;
      return state;
    }
    let state = createPlanState();
    for (const window of PLAN_WINDOWS) {
      const start = Math.max(0, entry.offset - window);
      const { text } = completeLines(await readRange(path, start, entry.offset), start > 0);
      const events = parsePlanEvents(text);
      if (start === 0 || window === PLAN_WINDOWS.at(-1) || events.some((event) => event.type === "turn")) {
        state = applyPlanEvents(createPlanState(), events);
        break;
      }
    }
    entry.plan = state;
    return state;
  }

  async #resolve(id, canonical = null) {
    return this.#locateInfo(canonical ?? await this.canonicalId(id));
  }

  /**
   * 会话当前状态：running / asking / idle / stopped / interrupted / stalled / archived / missing。
   * turnAt 为最后一个回合事件的时间，用来判断用户是否已经看过这次结果。文件身份不变时零读取。
   */
  async status(id) {
    return this.#statusAt(id, await this.#resolve(id));
  }

  async #statusAt(id, { path, info }) {
    if (!path) return { status: (await this.isArchived(id)) ? "archived" : "missing", updatedAt: null, turnAt: null, activity: null, summary: null };
    const entry = await this.#summary(path, info);
    const last = finishLifecycle(entry.lifecycle, { inTurn: entry.partial });
    const updatedAt = Math.round(info.mtimeMs);
    const base = { updatedAt, activity: last?.activity ?? null, summary: last?.summary ?? null };
    if (!last) return { ...base, status: "idle", turnAt: updatedAt };
    if (last.status === "running" && this.now() - updatedAt > STALLED_AFTER_MS) return { ...base, status: "stalled", turnAt: updatedAt };
    return { ...base, status: last.status, turnAt: last.at ?? updatedAt };
  }

  /** 会话当前的计划（Codex 自带 update_plan 的最新快照，带每步起止时间）；没有或已过期时为 null。 */
  async plan(id) {
    return this.#planAt(await this.#resolve(id));
  }

  async #planAt({ path, info }) {
    if (!path) return null;
    const entry = await this.#summary(path, info, { plan: true });
    return currentPlan(entry.plan);
  }

  /** 单个会话最近几个回合的 Trace；长回合开头可能早于尾部窗口，按 2MB → 8MB 逐步加大。文件身份不变时命中缓存。 */
  async trace(id) {
    const { path, info } = await this.#resolve(id);
    if (!path) return { model: null, contextWindow: null, turns: [], updatedAt: null };
    const key = rolloutIdentity(info);
    const cached = this.traces.get(path);
    // 「进行中」回合超时转 stalled 取决于当前时间：缓存的是解析结果，收尾按本次时间重新判断。
    const parsed = cached?.key === key ? cached.trace : await this.#parseTrace(path, info);
    if (cached?.key !== key) this.#cacheTrace(path, key, parsed);
    const trace = structuredClone(parsed);
    const updatedAt = Math.round(info.mtimeMs);
    const last = trace.turns.at(-1);
    // 很久没有写入的「进行中」回合当作已中断，和看板的 stalled 判断一致。
    if (last?.end === null && this.now() - updatedAt > STALLED_AFTER_MS) {
      last.end = updatedAt;
      last.status = "stalled";
      for (const segment of last.segments) segment.end ??= updatedAt;
    }
    return { ...trace, updatedAt };
  }

  async #parseTrace(path, info) {
    let trace = null;
    if (isZstdPath(path)) {
      const decompressed = await readZstdBuffer(path, info.size);
      if (!decompressed) return { model: null, contextWindow: null, turns: [] };
      for (const bytes of [2 * 1024 * 1024, 8 * 1024 * 1024]) {
        trace = parseTrace(decompressed.subarray(Math.max(0, decompressed.length - bytes)).toString("utf8"));
        if (trace.turns.length >= MAX_TRACE_TURNS || bytes >= decompressed.length) break;
      }
      return trace;
    }
    for (const bytes of [2 * 1024 * 1024, 8 * 1024 * 1024]) {
      trace = parseTrace(await readTail(path, info.size, bytes));
      if (trace.turns.length >= MAX_TRACE_TURNS || bytes >= info.size) break;
    }
    return trace;
  }

  #cacheTrace(path, key, trace) {
    const bytes = Buffer.byteLength(JSON.stringify(trace));
    const previous = this.traces.get(path);
    if (previous) { this.traceBytes -= previous.bytes; this.traces.delete(path); }
    if (bytes > TRACE_CACHE_BYTES) return;
    this.traces.set(path, { key, trace, bytes });
    this.traceBytes += bytes;
    while (this.traceBytes > TRACE_CACHE_BYTES) {
      const [oldest, value] = this.traces.entries().next().value;
      this.traces.delete(oldest);
      this.traceBytes -= value.bytes;
    }
  }

  /**
   * 一次读多个会话（SessionSource v2）：共享同一次绑定读取，并发上限 4。fresh（缺省）时重新 stat 涉及的文件。返回 Map<id, 条目>；
   * 条目为 `{ canonical, aliases, status, plan, projectId, title }`，单个会话读不到时为 `{ error }`（不影响其它会话）。
   */
  async readMany(ids, { includePlan = true, signal, fresh = true } = {}) {
    // 显式读取（列表、CLI）重新 stat，不用订阅维护的身份（它可能晚一个轮询周期）；长轮询续订传 fresh: false 复用。
    if (fresh) {
      for (const path of [this.indexPath, ...this.statePaths]) this.statCache.invalidate(path);
      for (const id of ids) { const path = this.paths.get(this.state.real.get(id) ?? id); if (path) this.statCache.invalidate(path); }
    }
    // 绑定、会话名只读一次；每个会话只 stat 一次，状态与计划共用这次的身份。
    const [titles, { real, client, projects }] = await Promise.all([this.titles(), this.bindings()]);
    const results = await mapLimit(ids, READ_CONCURRENCY, async (id) => {
      signal?.throwIfAborted();
      try {
        const canonical = real.get(id) ?? id;
        const located = await this.#resolve(id, canonical);
        const status = await this.#statusAt(id, located);
        // 计划读失败（不是「确认没有计划」）时给出 planError，控制面沿用上一次的计划。
        let planError = null;
        const plan = includePlan ? await this.#planAt(located).catch((error) => {
          planError = { code: typeof error?.code === "string" ? error.code : "PLAN_UNAVAILABLE", retryable: error?.retryable !== false };
          return null;
        }) : null;
        const aliases = [real.get(id), client.get(id)].filter(Boolean);
        const projectId = projects.get(id) ?? projects.get(real.get(id)) ?? projects.get(client.get(id)) ?? null;
        return [id, { canonical, aliases, status, plan, ...(planError ? { planError } : {}), projectId, title: titles.get(canonical) ?? titles.get(id) ?? null }];
      } catch (error) {
        return [id, { error: { code: typeof error?.code === "string" ? error.code : "SOURCE_UNAVAILABLE", retryable: error?.retryable !== false } }];
      }
    });
    return new Map(results);
  }

  /**
   * 会话分页（SessionSource v2）：session_index.jsonl 里有名字的会话按最近在前；archived 时列 archived_sessions。
   * 分页前先排除已归档的会话 id，同一个 id 不会同时出现在正常列表与归档列表里；每页再按与新会话自动发现同一套资格
   * （isDesktopUserSession）过滤掉终端、子代理、自动化等会话。cursor 是上一页给出的不透明字符串。
   * 返回 `{ sessions: [{ threadId, title, archived }], nextCursor }`。
   */
  async list({ cursor = null, limit = 50, archived = false, signal } = {}) {
    const size = Math.min(Math.max(1, Number(limit) || 50), LIST_LIMIT_MAX);
    const offset = cursor === null ? 0 : Number.parseInt(String(cursor), 10);
    if (!Number.isSafeInteger(offset) || offset < 0) throw Object.assign(new Error("cursor 无效"), { code: "INVALID_ARGUMENT" });
    const [titles, archivedRollouts] = await Promise.all([this.titles(), this.#archivedRollouts()]);
    const candidates = archived
      ? [...archivedRollouts.keys()]
      : [...this.index.order].reverse().filter((threadId) => !archivedRollouts.has(threadId));
    signal?.throwIfAborted();
    const directories = new Map();
    const page = candidates.slice(offset, offset + size);
    const listable = await mapLimit(page, READ_CONCURRENCY, (threadId) => {
      signal?.throwIfAborted();
      return this.#listable(threadId, archivedRollouts.get(threadId) ?? null, directories);
    });
    signal?.throwIfAborted();
    const sessions = page.filter((_, index) => listable[index])
      .map((threadId) => ({ threadId, title: titles.get(threadId) ?? null, archived }));
    return { sessions, nextCursor: offset + size < candidates.length ? String(offset + size) : null };
  }

  /** archived_sessions 里的会话 id → 会话记录路径（最近在前，同一 id 只取最新一份）。目录不存在时为空；读不出来时抛出。 */
  async #archivedRollouts() {
    const directory = join(this.codexHome, "archived_sessions");
    let names;
    try { names = await readdir(directory); }
    catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return new Map();
      throw error;
    }
    const byId = new Map();
    for (const name of names.filter(isRolloutName).sort().reverse()) {
      const threadId = name.match(ARCHIVED_ROLLOUT)?.[1];
      if (threadId && !byId.has(threadId)) byId.set(threadId, join(directory, name));
    }
    return byId;
  }

  /**
   * 列表资格：与新会话自动发现同一判断（isDesktopUserSession 读会话记录第一行的 session_meta）。会话记录只按日期目录找
   * （同一次列表共用目录读取，不整树遍历）；找不到或第一行暂时读不出时不排除（照常列出，状态由看板显示），
   * 确认是终端、子代理、自动化等会话时才排除。读出的结论按 id 缓存。
   */
  async #listable(id, knownPath, directories) {
    const cached = this.eligibility.get(id);
    if (cached !== undefined) return cached;
    const path = knownPath ?? this.paths.get(id) ?? await this.#findByDay(id, directories);
    if (!path) return true;
    const meta = await this.sessionMeta(path).catch(() => null);
    if (meta === null) return true;
    // 第一行不是 session_meta（sessionMeta 给空对象）：认不出来源，不当成确认的非用户会话。
    const eligible = Object.keys(meta).length === 0 || isDesktopUserSession(meta);
    if (this.eligibility.size >= ELIGIBILITY_CACHE_LIMIT) this.eligibility.delete(this.eligibility.keys().next().value);
    this.eligibility.set(id, eligible);
    return eligible;
  }

  async #findByDay(id, directories) {
    const created = threadCreatedAt(id);
    if (!created) return null;
    const sessions = join(this.codexHome, "sessions");
    const plain = `-${id}.jsonl`;
    const compressed = `-${id}.jsonl.zst`;
    for (const offset of [0, -DAY_MS, DAY_MS]) {
      const directory = dayDir(sessions, created + offset);
      if (!directories.has(directory)) directories.set(directory, readdir(directory).catch(() => []));
      const names = await directories.get(directory);
      const name = names.find((entry) => entry.startsWith("rollout-") && entry.endsWith(plain))
        ?? names.find((entry) => entry.startsWith("rollout-") && entry.endsWith(compressed));
      if (name) return join(directory, name);
    }
    return null;
  }

  /** 单个会话记录文件的指纹，Trace 长轮询用：与摘要、Trace 缓存同一个文件身份（含设备与 inode，轮转、等长改写都会变）。 */
  async stamp(id) {
    try {
      const { path, info } = await this.#locateInfo(await this.canonicalId(id));
      return path && info ? `${path}#${rolloutIdentity(info)}` : "-";
    } catch { return "x"; }
  }

  /**
   * 看板涉及文件的身份指纹；长轮询据此判断是否需要重新计算。被订阅时只用轮询与事件维护的身份，零 stat。
   * reuse：刚 readMany 过同一组会话时直接复用那次读取前取得的身份（与读到的内容一一对应），不再 stat。
   */
  async fingerprint(ids, { reuse = false } = {}) {
    const watched = await this.#watchedPaths(ids, reuse);
    return (await Promise.all(watched.map(async (path) => {
      const known = reuse ? this.statCache.peek(path) : undefined;
      if (known !== undefined) return fileIdentity(known);
      try { return fileIdentity(await this.statCache.stat(path)); } catch { return "x"; }
    }))).join("|");
  }

  async #watchedPaths(ids, reuse = false) {
    const real = reuse ? this.state.real : null;
    const located = await Promise.all(ids.map((id) => {
      const cached = real ? this.paths.get(real.get(id) ?? id) : null;
      return cached ?? this.locate(id).catch(() => null);
    }));
    return [this.indexPath, ...this.statePaths, ...located.filter(Boolean)];
  }

  /**
   * 订阅会话变化（SessionSource v2）：按所在目录 fs.watch 会话记录、会话名索引与全局状态库，
   * 另有分级 stat 轮询兜底；回调 onDirty({ ids })（ids 为受影响的会话，索引 / 绑定变化时为 null 表示全部）。
   * 返回 `{ ready, update(ids), dispose() }`。订阅期间空闲零读取（只有 stat 轮询）。
   *
   * 路径映射会跟着变：全局绑定 / 会话名索引变化（客户端临时 id 绑上真实 id）、订阅的会话记录消失或轮转时
   * 主动重建「真实路径 ↔ 会话 id」；还没找到会话记录的 id 由发现任务每 discoveryMs 重找一次（每轮最多
   * DISCOVERY_BATCH 个，整树遍历每个 id 每分钟最多一次），找到后立即重建映射并通知。异步的重建带版本号，
   * 旧的重建结果不会覆盖新的映射。
   */
  subscribe(ids, onDirty, { discoveryMs = this.watchOptions.discoveryMs ?? 2000 } = {}) {
    let disposed = false;
    let current = [...ids];
    let byPath = new Map();
    let unresolved = [];
    let version = 0;
    let discoveryTimer = null;
    let discovering = false;
    const shared = new Set([this.indexPath, ...this.statePaths]);
    const DISCOVERY_BATCH = 8;

    const rebuild = async (next, { verify = false } = {}) => {
      const mine = ++version;
      current = [...next];
      // 绑定可能刚变（临时 id → 真实 id）：先按当前绑定取规范 id。
      const { real } = verify ? await this.bindings().catch(() => this.state) : this.state;
      const located = await Promise.all(current.map(async (id) => {
        const canonical = real.get(id) ?? id;
        const path = verify ? await this.#relocate(canonical).catch(() => null)
          : this.paths.get(canonical) ?? await this.locate(id).catch(() => null);
        return [id, path];
      }));
      if (disposed || mine !== version) return false;
      const previous = new Set(byPath.keys());
      byPath = new Map();
      unresolved = [];
      for (const [id, path] of located) {
        if (!path) { unresolved.push(id); continue; }
        if (!byPath.has(path)) byPath.set(path, []);
        byPath.get(path).push(id);
      }
      watcher.update([...shared, ...byPath.keys()]);
      scheduleDiscovery();
      return [...byPath.keys()].some((path) => !previous.has(path));
    };

    const watcher = watchFiles({
      paths: [...shared],
      statCache: this.statCache,
      // 进行中 / 等你处理的会话高频检查；会话名索引、全局状态（绑定、项目归属）与最近活跃过的会话每秒检查；
      // 久未活动（含已经长时间没有进展的）会话用剩下的额度轮流检查。
      classify: (path) => (this.#active(path) ? "hot" : shared.has(path) || this.#recent(path) ? "warm" : "cold"),
      ...this.watchOptions,
      onDirty: (paths) => {
        if (disposed) return;
        const affected = new Set();
        let all = false;
        let remap = false;
        for (const path of paths) {
          if (shared.has(path)) { all = true; remap = true; }
          for (const id of byPath.get(path) ?? []) { affected.add(id); remap = true; }
        }
        onDirty({ ids: all ? null : [...affected] });
        // 绑定 / 索引变了，或者订阅的会话记录变了（可能已消失、被轮转成压缩归档）：重新确认路径映射。
        if (remap) void rebuild(current, { verify: true }).then((moved) => { if (moved && !disposed) onDirty({ ids: all ? null : [...affected] }); }, () => {});
      }
    });

    function scheduleDiscovery() {
      if (disposed || discoveryTimer || !unresolved.length) return;
      discoveryTimer = setTimeout(discover, discoveryMs);
      discoveryTimer.unref?.();
    }

    const discover = async () => {
      discoveryTimer = null;
      if (disposed || discovering || !unresolved.length) return;
      discovering = true;
      try {
        const { real } = await this.bindings().catch(() => this.state);
        const batch = unresolved.slice(0, DISCOVERY_BATCH);
        // 轮转：下一轮从后面的 id 开始，保证每个未解析 id 都会轮到。
        unresolved = [...unresolved.slice(DISCOVERY_BATCH), ...batch];
        const found = [];
        for (const id of batch) {
          if (disposed) return;
          if (await this.#relocate(real.get(id) ?? id).catch(() => null)) found.push(id);
        }
        if (found.length && !disposed && await rebuild(current)) onDirty({ ids: found });
      } finally {
        discovering = false;
        scheduleDiscovery();
      }
    };

    const ready = rebuild(ids);
    return {
      ready,
      update: (next) => rebuild(next),
      get unresolved() { return [...unresolved]; },
      dispose() { disposed = true; clearTimeout(discoveryTimer); discoveryTimer = null; watcher.dispose(); }
    };
  }

  // 最近 RECENT_MS 内写过的会话：用户最可能接着在这些会话里发起新回合（Codex 写 rollout 时一直开着文件，
  // macOS 上收不到写入事件，只能靠轮询发现）。
  #recent(path) {
    const mtime = this.summaries.get(path)?.mtimeMs;
    return Number.isFinite(mtime) && this.now() - mtime < RECENT_MS;
  }

  // 最近一次读到的回合状态：进行中、有未答复的提问都算活跃（Codex 写 rollout 时一直开着文件，macOS 上收不到写入事件）。
  // 已经长时间没有写入的「进行中」会话（看板显示 stalled）不再占用 hot 额度，降到 warm / cold。
  #active(path) {
    const entry = this.summaries.get(path);
    const lifecycle = entry?.lifecycle;
    if (!lifecycle || !(lifecycle.last?.status === "running" || lifecycle.pending.size || lifecycle.asking.size)) return false;
    return Number.isFinite(entry.mtimeMs) && this.now() - entry.mtimeMs <= STALLED_AFTER_MS;
  }

  /** session_index.jsonl 中每个会话最新的名字（Codex 智能起名或用户 rename）。 */
  async titles() {
    let info;
    try { info = await this.statCache.stat(this.indexPath); } catch { info = null; }
    if (!info) return new Map();
    const identity = fileIdentity(info);
    if (identity === this.index.identity) return this.index.titles;
    if (info.size > INDEX_FILE_LIMIT) return this.index.titles;
    const titles = new Map();
    const order = [];
    for (const line of (await readFile(this.indexPath, "utf8")).split("\n")) {
      if (!line) continue;
      try {
        const { id, thread_name: name } = JSON.parse(line);
        if (typeof id === "string" && typeof name === "string" && name.trim()) {
          if (titles.has(id)) order.splice(order.indexOf(id), 1);
          titles.set(id, name.trim().slice(0, 200));
          order.push(id);
        }
      } catch {}
    }
    this.index = { identity, titles, order };
    return titles;
  }
}
