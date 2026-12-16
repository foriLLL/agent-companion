import { stat as fsStat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultClaudeHome, findClaudeSessionLog, parseClaudeUsageLine } from "../shared/providers/claude-logs.mjs";
import { defaultCodexHome, findCodexRollout, isZstdPath, parseCodexTokenCount, threadCreatedAt } from "../shared/providers/codex-rollouts.mjs";
import { createJsonlTailCache } from "../shared/sessions/jsonl-tail.mjs";
import { defaultT3CodeDataDir } from "./paths.mjs";
import { claudeProviderHome, configuredProviderHome, driverFamily, readT3ProviderSettings } from "./settings.mjs";

/**
 * T3 Code 的 Trace Token 与输出速度（与 Codex / Antigravity 同一契约）：
 * - 回合 `tokens = { input, output, reasoning }`：output 是本回合模型输出 token 之和（含推理），reasoning 是其中的推理部分，
 *   input 是本回合最后一次请求的上下文规模（含缓存读写）；不知道的一律 null（界面显示「—」，不冒充 0）。
 * - 模型段 `tokens = { output, reasoning, perSecond }`：一次模型响应的用量挂在这次响应覆盖的最后一个模型段上，
 *   perSecond = 输出 token ÷ 这次响应覆盖的模型段时长之和（与 Codex 相同；时长过短不给速度）。
 *
 * 数据来源（只读）：
 * 1. T3 自己的投影：run → run_attempts → provider_turns.turnTokenUsage（回合结束后写入，三家 Provider 都有，零额外 I/O），
 *    是已结束回合 output / reasoning 的权威值；provider_threads.nativeThreadRef 给出 Provider 自己的会话 id。
 * 2. Provider 原生日志（进行中回合的实时用量、每次响应的用量与速度）：Codex 的 rollout JSONL（token_count 事件）、
 *    Claude 的项目日志（assistant 消息的 usage）。按 path + 文件身份 + offset 增量读取（shared/sessions/jsonl-tail.mjs）。
 *    Antigravity 的步骤记录在 Provider 私有的 protobuf 库里、结构未公开：不读，只用第 1 项（进行中回合为 null）。
 */

const MAX_RECORDS = 2048;
const TRIM_SLACK = 256;
// 回合时间窗：Provider 日志与 T3 的回合时间来自同一台机器，但写入时机不同（token 记录在响应结束后写）。
const START_SLACK_MS = 1000;
const END_SLACK_MS = 5000;
// 记录写入时还没收尾的模型段：结束不晚于这次记录 + 1.5 秒、开始早于记录且早于下一条记录时才算这次响应（见 attachSegmentTokens）。
const SEGMENT_SLACK_MS = 1500;
// 模型段总时长短于这个值时不给速度（时间戳精度不够，算出来是噪声）。
export const MIN_SPEED_WINDOW_MS = 100;
const LOCATE_MISS_MS = 60_000;
const MAX_LOCATIONS = 256;
const SETTINGS_TTL_MS = 30_000;
const NATIVE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

/** 输出速度（token/s）：没有输出、时长不足 MIN_SPEED_WINDOW_MS 或数据不合法时为 null。 */
export function tokensPerSecond(output, busyMs) {
  if (!Number.isFinite(output) || output <= 0 || !Number.isFinite(busyMs) || busyMs < MIN_SPEED_WINDOW_MS) return null;
  return Math.round((output * 1000) / busyMs);
}

// ---- 日志归约：只留每次响应的紧凑用量记录（条数封顶） ----

function createUsageState() {
  return { records: [], trimmedBefore: -Infinity, lastTotal: null, byId: new Map() };
}

// 记录按时间升序（upperBound 二分依赖它）：日志行偶尔乱序、Claude 合并会把时间往后挪，都就地挪到该在的位置。
function settleBackward(records, index) {
  const record = records[index];
  while (index > 0 && records[index - 1].at > record.at) { records[index] = records[index - 1]; index -= 1; }
  records[index] = record;
}

function settleForward(records, index) {
  const record = records[index];
  while (index + 1 < records.length && records[index + 1].at < record.at) { records[index] = records[index + 1]; index += 1; }
  records[index] = record;
}

function pushRecord(state, record) {
  state.records.push(record);
  settleBackward(state.records, state.records.length - 1);
  // 超出上限一段后再成批裁掉最早的记录（避免每条都搬移数组），并记下裁到哪个时间：更早的回合不再完整。
  if (state.records.length > MAX_RECORDS + TRIM_SLACK) {
    const drop = state.records.length - MAX_RECORDS;
    state.trimmedBefore = Math.max(state.trimmedBefore, state.records[drop - 1].at);
    state.records.splice(0, drop);
  }
}

export function applyCodexUsageLine(state, line) {
  const usage = parseCodexTokenCount(line);
  if (!usage?.last || usage.at === null) return;
  // 同一次响应重复写入的 token_count（累计值不变）只计一次。
  if (usage.total !== null && usage.total === state.lastTotal) return;
  state.lastTotal = usage.total;
  pushRecord(state, { at: usage.at, input: usage.last.input, output: usage.last.output, reasoning: usage.last.reasoning });
}

// 最近这么多条消息 id → 记录（有界）：同一条消息分多行写入时据此合并，不受中间夹着别的行影响。
const CLAUDE_ID_LIMIT = 256;

export function applyClaudeUsageLine(state, line) {
  const usage = parseClaudeUsageLine(line);
  // 子 Agent（sidechain）的消息不计入主会话（与 T3 的 usageScope: main_agent 一致）。
  if (!usage || usage.sidechain) return;
  state.byId ??= new Map();
  const known = usage.id ? state.byId.get(usage.id) : undefined;
  if (known) {
    // 同一条消息按内容块分多行写入、每行带同一份用量：合并成一次响应，时间取最后一行，并保持数组按时间升序。
    const moved = usage.at > known.at;
    known.at = Math.max(known.at, usage.at);
    known.input = usage.input;
    known.output = Math.max(known.output, usage.output);
    known.reasoning = Math.max(known.reasoning, usage.reasoning);
    if (moved) {
      // 同一条消息的各行相隔很近，从尾部找通常几步就到；已被裁掉的记录不在数组里，只更新内容。
      const index = state.records.lastIndexOf(known);
      if (index >= 0) settleForward(state.records, index);
    }
    return;
  }
  const record = { id: usage.id, at: usage.at, input: usage.input, output: usage.output, reasoning: usage.reasoning };
  pushRecord(state, record);
  if (usage.id) {
    state.byId.set(usage.id, record);
    while (state.byId.size > CLAUDE_ID_LIMIT) state.byId.delete(state.byId.keys().next().value);
  }
}

const LOG_FORMATS = {
  codex: { markers: ["\"token_count\""], applyLine: applyCodexUsageLine, maxLineBytes: 1024 * 1024 },
  // assistant 消息整行带着回复与工具参数，单行可能上 MB；同一条消息的思考块那一行通常更短、带着同一份用量。
  claude: { markers: ["\"usage\""], applyLine: applyClaudeUsageLine, maxLineBytes: 2 * 1024 * 1024 }
};

// ---- 投影行 → 每个 run 的用量与 Provider 会话 ----

const finiteCount = (value) => {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : null;
};

const timeMs = (value) => {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = /^\d+$/.test(value.trim()) ? Number(value) : Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
};

export const sourceKey = (source) => `${source.family}:${source.instanceId ?? ""}:${source.nativeId}`;

/**
 * provider_turns 行（按 run、attempt、turn 排序）→ Map<runId, { usage, source, sources }>。
 * - usage：这个 run 所有 Provider 回合都带完整的 turnTokenUsage 时才给 `{ output, reasoning }`（缺任何一个即 null，不拼凑）；
 * - source：最后一个 Provider 回合所在的 Provider 会话 `{ family, instanceId, nativeId, cwd }`（没有可用 id 时为 null）；
 * - sources：按 Provider 会话分组（同一 run 的多次 attempt 可能换了 Provider）：每组 `{ source, usage, from, to }`，
 *   usage 是这组 Provider 回合的 T3 用量（不完整为 null），from / to 是这组回合的真实起止（任何一个回合缺开始时间则
 *   from 为 null，任何一个回合还没结束则 to 为 null）。没有可用会话 id 的回合按 attempt 单独成组（source 为 null）。
 */
export function mapUsageRows(rows) {
  const byRun = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const runId = typeof row?.run_id === "string" ? row.run_id : null;
    if (!runId) continue;
    let entry = byRun.get(runId);
    if (!entry) { entry = { output: 0, reasoning: 0, complete: true, source: null, groups: new Map() }; byRun.set(runId, entry); }
    const status = typeof row.usage_status === "string" ? row.usage_status.toLowerCase() : null;
    const output = finiteCount(row.usage_output);
    const reasoning = finiteCount(row.usage_reasoning) ?? 0;
    const complete = output !== null && (status === null || status === "complete");
    if (!complete) entry.complete = false;
    else { entry.output += output; entry.reasoning += reasoning; }
    const family = driverFamily(row.native_driver) ?? driverFamily(row.driver);
    const nativeId = typeof row.native_thread_id === "string" && NATIVE_ID.test(row.native_thread_id) ? row.native_thread_id : null;
    const source = family && nativeId
      ? { family, instanceId: typeof row.instance_id === "string" && row.instance_id ? row.instance_id : null, nativeId, cwd: typeof row.cwd === "string" && row.cwd ? row.cwd : null }
      : null;
    entry.source = source;
    const key = source ? sourceKey(source) : `?:${row.attempt_id ?? ""}:${row.native_driver ?? row.driver ?? ""}`;
    let group = entry.groups.get(key);
    if (!group) {
      group = { source, output: 0, reasoning: 0, complete: true, from: Infinity, to: -Infinity, fromKnown: true, toKnown: true };
      entry.groups.set(key, group);
    }
    if (!complete) group.complete = false;
    else { group.output += output; group.reasoning += reasoning; }
    const started = timeMs(row.turn_started_at);
    const completed = timeMs(row.turn_completed_at);
    if (started === null) group.fromKnown = false; else group.from = Math.min(group.from, started);
    if (completed === null) group.toKnown = false; else group.to = Math.max(group.to, completed);
  }
  const result = new Map();
  for (const [runId, entry] of byRun) {
    result.set(runId, {
      usage: entry.complete ? { output: entry.output, reasoning: entry.reasoning } : null,
      source: entry.source,
      sources: [...entry.groups.values()].map((group) => ({
        source: group.source,
        usage: group.complete ? { output: group.output, reasoning: group.reasoning } : null,
        from: group.fromKnown && Number.isFinite(group.from) ? group.from : null,
        to: group.toKnown && Number.isFinite(group.to) ? group.to : null
      }))
    });
  }
  return result;
}

// ---- 把用量挂到 Trace 回合上（纯函数，便于测试） ----

/** records（按时间升序）里第一个 at > bound 的下标。 */
function upperBound(records, bound) {
  let lo = 0;
  let hi = records.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (records[mid].at <= bound) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const ended = (segment) => segment.end !== null && Number.isFinite(segment.end);

/** 区间并集（按开始排序、相交或相接的合并）。 */
export function mergeIntervals(intervals) {
  const sorted = intervals.filter(([start, end]) => Number.isFinite(start) && end > start).sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [start, end] of sorted) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/** [from, to] 里最靠后的一段没被 covered（已合并的区间）覆盖的空隙；没有为 null。 */
function lastGap(covered, from, to) {
  let end = to;
  for (let index = covered.length - 1; index >= 0 && end > from; index -= 1) {
    const [start, stop] = covered[index];
    if (start >= end) continue;
    if (stop >= end) { end = start; continue; }
    return { start: Math.max(stop, from), end };
  }
  return end > from ? { start: from, end } : null;
}

/**
 * 一次响应的用量挂到它覆盖的最后一个模型段上（与 Codex 的口径相同），只处理已结束的段。分组规则：
 * 1. 真实结束时间不晚于这次记录的段，一定属于这次（或更早的）响应，优先按它分组；
 * 2. 记录写入时还没收尾的段（开始早于写入、结束不晚于写入 + 1.5 秒、且早于下一条记录）也算这次响应——开始晚于这次
 *    写入的段属于下一次响应（工具调用之后的新生成），绝不提前消费，否则下一次真实响应的用量会丢。
 * 只发起工具调用、没有思考或回复条目的响应（T3 不为它记模型段）：与 Codex 的「准备…」段一样补一段 kind: "call"
 * 的模型段，用量挂在它上面。它只填回合 [start, end] 内、上一条记录之后还没被任何段覆盖的最后一段空隙，不与已有段重叠；
 * 进行中回合的游标（turn.cursor）随之推进，「思考中」段不会再从它前面开始。
 */
function attachSegmentTokens(turn, records) {
  const model = turn.segments.filter((segment) => segment.lane === "model" && ended(segment)).sort((a, b) => a.end - b.end);
  const tools = turn.segments.filter((segment) => segment.kind === "tool").sort((a, b) => a.start - b.start);
  const toolEnds = tools.filter(ended).map((segment) => segment.end).sort((a, b) => a - b);
  const openModel = turn.segments.find((segment) => segment.lane === "model" && segment.end === null) ?? null;
  const turnEnd = turn.end === null ? Infinity : turn.end;
  let covered = mergeIntervals(turn.segments.map((segment) => [segment.start, ended(segment) ? segment.end : turnEnd]));
  const calls = [];
  let next = 0;
  let previousAt = turn.start;
  for (const [index, record] of records.entries()) {
    const following = records[index + 1] ?? null;
    const group = [];
    while (next < model.length && model[next].end <= record.at) group.push(model[next++]);
    while (next < model.length && model[next].start < record.at && model[next].end <= record.at + SEGMENT_SLACK_MS
      && (!following || model[next].end < following.at)) group.push(model[next++]);
    if (group.length) {
      const busy = group.reduce((sum, segment) => sum + Math.max(0, segment.end - segment.start), 0);
      // 这次响应自己的生成窗口：上一次响应或这组模型段开始前最后一个工具结束，到这次写入。T3 的条目顺序偶尔让
      // 回复段只剩几毫秒（工具条目排在回复之前），按两者中较长的算，速度只会偏保守、不会虚高。
      const firstStart = Math.min(...group.map((segment) => segment.start));
      const toolBefore = toolEnds.findLast((end) => end <= firstStart) ?? turn.start;
      const window = record.at - Math.max(previousAt, toolBefore);
      group.at(-1).tokens = { output: record.output, reasoning: record.reasoning, perSecond: tokensPerSecond(record.output, Math.max(busy, window)) };
    } else if (!(openModel && openModel.start <= record.at)) {
      const gap = lastGap(covered, Math.max(previousAt, turn.start), Math.min(record.at, turnEnd));
      if (gap && gap.end - gap.start >= MIN_SPEED_WINDOW_MS) {
        const tool = tools.find((segment) => segment.start >= gap.end - SEGMENT_SLACK_MS);
        calls.push({
          kind: "call", lane: "model", start: gap.start, end: gap.end,
          label: tool?.label ? `准备${tool.label}` : "组织调用",
          tokens: { output: record.output, reasoning: record.reasoning, perSecond: tokensPerSecond(record.output, gap.end - gap.start) }
        });
        covered = mergeIntervals([...covered, [gap.start, gap.end]]);
        if (Number.isFinite(turn.cursor)) turn.cursor = Math.max(turn.cursor, gap.end);
      }
    }
    previousAt = Math.max(previousAt, record.at);
  }
  if (calls.length) {
    turn.segments.push(...calls);
    turn.segments.sort((a, b) => a.start - b.start);
  }
}

/** 日志的覆盖缺口（跳过了可能带用量的超长行）是否落在 (from, to] 里。 */
const hasGap = (gaps, from, to) => Array.isArray(gaps) && gaps.some((gap) => gap.from <= to && gap.to > from);

/**
 * turns：buildTraceBase 的回合（还没按当前时间收尾，进行中回合 end 为 null）；plans[i]：
 * `{ running, usage, parts: [{ logKey, usage, from, to }] }`（兼容只有 logKey 的旧形状）；logs：Map<logKey, { records, coverage, gaps }>。
 * 就地写入 turn.tokens 与模型段 tokens。
 *
 * 时间窗：每个 Provider 会话在回合里的真实起止（provider_turns 的时间，没有时用回合起止）加容差（开始前 1 秒、结束后 5 秒）。
 * 同一个 Provider 会话的相邻回合按真实起止划分：上一回合真实结束之前的记录一定归上一回合；两回合之间的空隙里，
 * 下一回合真实开始之前写入的记录（上一次响应结束后才落盘的用量）在 5 秒容差内归上一回合，下一回合不会在自己开始之前
 * 产生响应，开始前 1 秒的容差只用于空隙里没被上一回合认领的部分。两边绝不重叠。
 * 总量：进行中（或缺 T3 用量）的回合按会话逐个取可信值——这组 Provider 回合 T3 已记全用量的用 T3，否则用日志
 * （日志要覆盖整个时间窗且没有缺口）；任何一组拿不到可信值，总量就是 null。
 */
export function applyTraceTokens(turns, plans, logs) {
  const partsOf = (plan) => (Array.isArray(plan?.parts) ? plan.parts : plan?.logKey ? [{ logKey: plan.logKey, usage: null, from: null, to: null }] : []);
  const slots = turns.map((turn, index) => partsOf(plans[index]).map((part) => {
    const realStart = Number.isFinite(part?.from) ? part.from : turn.start;
    const realEnd = Number.isFinite(part?.to) ? part.to : turn.end;
    return { part: part ?? {}, realStart, realEnd, lo: realStart - START_SLACK_MS, hi: realEnd === null ? Infinity : realEnd + END_SLACK_MS };
  }));
  const byKey = new Map();
  for (const list of slots) {
    for (const slot of list) {
      if (!slot.part.logKey) continue;
      if (!byKey.has(slot.part.logKey)) byKey.set(slot.part.logKey, []);
      byKey.get(slot.part.logKey).push(slot);
    }
  }
  for (const list of byKey.values()) {
    for (let index = 1; index < list.length; index += 1) {
      const previous = list[index - 1];
      const current = list[index];
      const boundary = previous.realEnd === null
        ? current.realStart - START_SLACK_MS
        : Math.max(previous.realEnd, Math.min(previous.realEnd + END_SLACK_MS, current.realStart));
      previous.hi = Math.min(previous.hi, boundary);
      current.lo = Math.max(current.lo, boundary);
    }
  }

  for (const [index, turn] of turns.entries()) {
    const plan = plans[index] ?? {};
    let records = [];
    let known = slots[index].length > 0;
    let output = 0;
    let reasoning = 0;
    for (const slot of slots[index]) {
      const log = slot.part.logKey ? logs.get(slot.part.logKey) ?? null : null;
      let own = [];
      let complete = false;
      if (log && slot.hi > slot.lo) {
        own = log.records.slice(upperBound(log.records, slot.lo), upperBound(log.records, slot.hi));
        complete = log.coverage <= slot.lo && !hasGap(log.gaps, slot.lo, slot.hi);
        records = records.length ? [...records, ...own] : own;
      }
      if (slot.part.usage) { output += slot.part.usage.output; reasoning += slot.part.usage.reasoning; }
      else if (complete) {
        for (const record of own) { output += record.output; reasoning += record.reasoning; }
      } else known = false;
    }
    if (slots[index].length > 1) records = [...records].sort((a, b) => a.at - b.at);
    if (records.length) attachSegmentTokens(turn, records);
    const input = records.length ? records.at(-1).input ?? null : null;
    if (!plan.running && plan.usage) {
      turn.tokens = { input, output: plan.usage.output, reasoning: plan.usage.reasoning };
    } else if (known) {
      turn.tokens = { input, output, reasoning };
    } else {
      // 没有任何可信来源（Antigravity 进行中的回合、日志找不到、只读到回合后半段或有缺口）：如实给 null。
      turn.tokens = { input, output: null, reasoning: null };
    }
  }
}

// ---- 数据源：定位 Provider 日志、增量读取 ----

export class T3TokenUsage {
  constructor({
    home = homedir(), env = process.env, dataDir, now = Date.now,
    readProviders = readT3ProviderSettings, statImpl = fsStat,
    findCodex = findCodexRollout, findClaude = findClaudeSessionLog, cacheOptions = {}
  } = {}) {
    this.home = home;
    this.env = env;
    this.dataDir = dataDir ?? defaultT3CodeDataDir({ env, home });
    this.now = now;
    this.readProviders = readProviders;
    this.findCodex = findCodex;
    this.findClaude = findClaude;
    this.providers = { at: -Infinity, list: [], signature: null };
    // `${family}:${instanceId}:${nativeId}` → { path } | { path: null, retryAt }：LRU，找不到的 60 秒内不再找。
    this.locations = new Map();
    this.caches = Object.fromEntries(Object.entries(LOG_FORMATS).map(([family, format]) => [family, createJsonlTailCache({
      createState: createUsageState, applyLine: format.applyLine, markers: format.markers, maxLineBytes: format.maxLineBytes, statImpl, ...cacheOptions
    })]));
  }

  async providerList() {
    if (this.now() - this.providers.at < SETTINGS_TTL_MS) return this.providers.list;
    const { providers = [] } = await this.readProviders({ dataDir: this.dataDir, home: this.home, env: this.env }).catch(() => ({ providers: [] }));
    // Provider 配置（实例、Driver、Home）变了：之前定位到的日志路径可能属于旧的 Home，整体作废重新定位。
    const signature = JSON.stringify(providers.map((entry) => [entry?.id ?? null, entry?.driver ?? null, entry?.home?.kind ?? null, entry?.homePath ?? null]));
    if (this.providers.signature !== null && signature !== this.providers.signature) this.locations.clear();
    this.providers = { at: this.now(), list: providers, signature };
    return providers;
  }

  /** Codex Driver 实例的 CODEX_HOME：实例配置的 homePath → CODEX_HOME → ~/.codex；配置无效为 null。 */
  async codexHome(instanceId) {
    const providers = await this.providerList();
    const provider = providers.find((entry) => entry.id === instanceId) ?? providers.find((entry) => driverFamily(entry.driver) === "codex");
    const configured = configuredProviderHome(provider, { home: this.home });
    if (configured === undefined) return null;
    return configured ?? defaultCodexHome({ env: this.env, home: this.home });
  }

  /** Claude 日志的候选配置目录：本实例的 Home 在前，其次其它 Claude 实例、CLAUDE_CONFIG_DIR、~/.claude（去重）。 */
  async claudeHomes(instanceId) {
    const providers = await this.providerList();
    const claude = providers.filter((entry) => driverFamily(entry.driver) === "claude");
    const own = claude.find((entry) => entry.id === instanceId);
    const homes = [own, ...claude.filter((entry) => entry !== own)].filter(Boolean)
      .map((provider) => claudeProviderHome(provider, { home: this.home, env: this.env }));
    return [...new Set([...homes, defaultClaudeHome({ env: this.env, home: this.home }), join(this.home, ".claude")].filter(Boolean))];
  }

  async locate(source, { retry = false } = {}) {
    // 先按 TTL 刷新 Provider 配置（30 秒内零读取）：配置变了会作废下面的路径缓存。
    await this.providerList();
    const key = sourceKey(source);
    const cached = this.locations.get(key);
    if (cached && !retry && (cached.path || cached.retryAt > this.now())) {
      this.locations.delete(key);
      this.locations.set(key, cached);
      return cached.path;
    }
    let path = null;
    if (source.family === "codex") {
      const home = await this.codexHome(source.instanceId);
      // 带时间的 UUIDv7 按日期目录与归档目录找即可；旧式 id 才逐层遍历（找不到时 60 秒内不再遍历）。
      path = home ? await this.findCodex(home, source.nativeId, { walk: threadCreatedAt(source.nativeId) === null }) : null;
      if (isZstdPath(path)) path = null;
    } else if (source.family === "claude") {
      path = await this.findClaude(await this.claudeHomes(source.instanceId), { sessionId: source.nativeId, cwd: source.cwd });
    }
    this.locations.delete(key);
    this.locations.set(key, path ? { path } : { path: null, retryAt: this.now() + LOCATE_MISS_MS });
    while (this.locations.size > MAX_LOCATIONS) this.locations.delete(this.locations.keys().next().value);
    return path;
  }

  /** Provider 会话的用量记录 `{ path, records, coverage }`；不支持、找不到或读不了时为 null（不抛出）。 */
  async read(source) {
    const cache = this.caches[source?.family];
    if (!cache) return null;
    try {
      let path = await this.locate(source);
      let entry = path ? await cache.read(path) : null;
      // 缓存的路径不见了（例如 Codex 把会话移进 archived_sessions）：重新定位一次。
      if (path && !entry) {
        path = await this.locate(source, { retry: true });
        entry = path ? await cache.read(path) : null;
      }
      if (!entry) return null;
      return { path, records: entry.state.records, coverage: Math.max(entry.coverageFrom, entry.state.trimmedBefore), gaps: entry.gaps ?? [] };
    } catch {
      return null;
    }
  }

  /**
   * 给（已复制的）Trace 回合写入 token。runs[i] 与 turns[i] 一一对应：`{ running, usage, sources }`（见 mapUsageRows；
   * 兼容只有 source 的旧形状）。返回进行中回合所读的日志路径（Trace 戳据此感知 Provider 日志的追加）。
   */
  async apply(turns, runs) {
    const sources = new Map();
    const plans = runs.map((run) => {
      const entries = Array.isArray(run?.sources) ? run.sources : run?.source ? [{ source: run.source, usage: null, from: null, to: null }] : [];
      // 已结束且有 T3 权威用量的回合，日志只用来补每次响应的速度；进行中或缺用量的回合按会话合并 T3 与日志的可信值。
      const parts = entries.map((entry) => {
        const source = entry?.source ?? null;
        const logKey = source && this.caches[source.family] ? sourceKey(source) : null;
        if (logKey && !sources.has(logKey)) sources.set(logKey, source);
        return { logKey, usage: entry?.usage ?? null, from: entry?.from ?? null, to: entry?.to ?? null };
      });
      return { running: run?.running === true, usage: run?.usage ?? null, parts };
    });
    const logs = new Map();
    await Promise.all([...sources].map(async ([key, source]) => {
      const log = await this.read(source);
      if (log) logs.set(key, log);
    }));
    applyTraceTokens(turns, plans, logs);
    const watched = plans.filter((plan) => plan.running).flatMap((plan) => plan.parts.map((part) => logs.get(part.logKey)?.path)).filter(Boolean);
    return [...new Set(watched)];
  }
}
