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
// 一次响应的用量覆盖「结束时间不晚于这次记录 + 1.5 秒」的模型段。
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
  return { records: [], trimmedBefore: -Infinity, lastTotal: null };
}

function pushRecord(state, record) {
  state.records.push(record);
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

const CLAUDE_MERGE_LOOKBACK = 4;

export function applyClaudeUsageLine(state, line) {
  const usage = parseClaudeUsageLine(line);
  // 子 Agent（sidechain）的消息不计入主会话（与 T3 的 usageScope: main_agent 一致）。
  if (!usage || usage.sidechain) return;
  if (usage.id) {
    // 同一条消息按内容块分多行写入、每行带同一份用量：合并成一次响应，时间取最后一行。
    for (let index = state.records.length - 1; index >= Math.max(0, state.records.length - CLAUDE_MERGE_LOOKBACK); index -= 1) {
      const record = state.records[index];
      if (record.id !== usage.id) continue;
      record.at = Math.max(record.at, usage.at);
      record.input = usage.input;
      record.output = Math.max(record.output, usage.output);
      record.reasoning = Math.max(record.reasoning, usage.reasoning);
      return;
    }
  }
  pushRecord(state, { id: usage.id, at: usage.at, input: usage.input, output: usage.output, reasoning: usage.reasoning });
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

/**
 * provider_turns 行（按 run、attempt、turn 排序）→ Map<runId, { usage, source }>。
 * - usage：这个 run 所有 Provider 回合都带完整的 turnTokenUsage 时才给 `{ output, reasoning }`（缺任何一个即 null，不拼凑）；
 * - source：最后一个 Provider 回合所在的 Provider 会话 `{ family, instanceId, nativeId, cwd }`（没有可用 id 时为 null）。
 */
export function mapUsageRows(rows) {
  const byRun = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const runId = typeof row?.run_id === "string" ? row.run_id : null;
    if (!runId) continue;
    let entry = byRun.get(runId);
    if (!entry) { entry = { output: 0, reasoning: 0, complete: true, source: null }; byRun.set(runId, entry); }
    const status = typeof row.usage_status === "string" ? row.usage_status.toLowerCase() : null;
    const output = finiteCount(row.usage_output);
    if (output === null || (status !== null && status !== "complete")) entry.complete = false;
    else { entry.output += output; entry.reasoning += finiteCount(row.usage_reasoning) ?? 0; }
    const family = driverFamily(row.native_driver) ?? driverFamily(row.driver);
    const nativeId = typeof row.native_thread_id === "string" && NATIVE_ID.test(row.native_thread_id) ? row.native_thread_id : null;
    entry.source = family && nativeId
      ? { family, instanceId: typeof row.instance_id === "string" && row.instance_id ? row.instance_id : null, nativeId, cwd: typeof row.cwd === "string" && row.cwd ? row.cwd : null }
      : null;
  }
  const result = new Map();
  for (const [runId, entry] of byRun) {
    result.set(runId, { usage: entry.complete ? { output: entry.output, reasoning: entry.reasoning } : null, source: entry.source });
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

/**
 * 一次响应的用量挂到它覆盖的最后一个模型段上（与 Codex 的口径相同），只处理已结束的段。
 * 只发起工具调用、没有思考或回复条目的响应（T3 不为它记模型段）：与 Codex 的「准备…」段一样，补一段
 * kind: "call" 的模型段，从上一个事件到这次响应写入，用量挂在它上面，模型用时与速度因此不会漏掉这段生成时间。
 */
function attachSegmentTokens(turn, records) {
  const model = turn.segments.filter((segment) => segment.lane === "model" && ended(segment)).sort((a, b) => a.end - b.end);
  const ends = turn.segments.filter(ended).map((segment) => segment.end).sort((a, b) => a - b);
  const tools = turn.segments.filter((segment) => segment.kind === "tool").sort((a, b) => a.start - b.start);
  const toolEnds = tools.filter(ended).map((segment) => segment.end).sort((a, b) => a - b);
  const openModel = turn.segments.find((segment) => segment.lane === "model" && segment.end === null) ?? null;
  const calls = [];
  let next = 0;
  let endIndex = 0;
  let lastEvent = turn.start;
  let previousAt = turn.start;
  for (const record of records) {
    const group = [];
    while (next < model.length && model[next].end <= record.at + SEGMENT_SLACK_MS) group.push(model[next++]);
    while (endIndex < ends.length && ends[endIndex] <= record.at) lastEvent = Math.max(lastEvent, ends[endIndex++]);
    if (group.length) {
      const busy = group.reduce((sum, segment) => sum + Math.max(0, segment.end - segment.start), 0);
      // 这次响应自己的生成窗口：上一次响应或这组模型段开始前最后一个工具结束，到这次写入。T3 的条目顺序偶尔让
      // 回复段只剩几毫秒（工具条目排在回复之前），按两者中较长的算，速度只会偏保守、不会虚高。
      const firstStart = Math.min(...group.map((segment) => segment.start));
      const toolBefore = toolEnds.findLast((end) => end <= firstStart) ?? turn.start;
      const window = record.at - Math.max(previousAt, toolBefore);
      group.at(-1).tokens = { output: record.output, reasoning: record.reasoning, perSecond: tokensPerSecond(record.output, Math.max(busy, window)) };
    } else if (!(openModel && openModel.start <= record.at) && record.at - lastEvent >= MIN_SPEED_WINDOW_MS) {
      const tool = tools.find((segment) => segment.start >= record.at - SEGMENT_SLACK_MS);
      calls.push({
        kind: "call", lane: "model", start: lastEvent, end: record.at,
        label: tool?.label ? `准备${tool.label}` : "组织调用",
        tokens: { output: record.output, reasoning: record.reasoning, perSecond: tokensPerSecond(record.output, record.at - lastEvent) }
      });
    }
    lastEvent = Math.max(lastEvent, record.at);
    previousAt = Math.max(previousAt, record.at);
  }
  if (calls.length) {
    turn.segments.push(...calls);
    turn.segments.sort((a, b) => a.start - b.start);
  }
}

/**
 * turns：buildTraceBase 的回合（还没按当前时间收尾，进行中回合 end 为 null）；plans[i]：
 * `{ running, usage, logKey }`；logs：Map<logKey, { records, coverage }>。就地写入 turn.tokens 与模型段 tokens。
 */
export function applyTraceTokens(turns, plans, logs) {
  for (const [index, turn] of turns.entries()) {
    const plan = plans[index] ?? {};
    const log = plan.logKey ? logs.get(plan.logKey) ?? null : null;
    let records = [];
    let complete = false;
    if (log) {
      const from = turn.start - START_SLACK_MS;
      let to = turn.end === null ? Infinity : turn.end + END_SLACK_MS;
      // 同一个 Provider 会话的下一回合开始后的记录属于下一回合。
      const following = turns.slice(index + 1).find((candidate, offset) => plans[index + 1 + offset]?.logKey === plan.logKey);
      if (following) to = Math.min(to, following.start - START_SLACK_MS);
      records = log.records.slice(upperBound(log.records, from), upperBound(log.records, to));
      complete = log.coverage <= from;
      attachSegmentTokens(turn, records);
    }
    const input = records.length ? records.at(-1).input ?? null : null;
    if (!plan.running && plan.usage) {
      turn.tokens = { input, output: plan.usage.output, reasoning: plan.usage.reasoning };
    } else if (log && complete) {
      turn.tokens = {
        input,
        output: records.reduce((sum, record) => sum + record.output, 0),
        reasoning: records.reduce((sum, record) => sum + record.reasoning, 0)
      };
    } else {
      // 没有任何可信来源（Antigravity 进行中的回合、日志找不到或只读到回合后半段）：如实给 null。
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
    this.providers = { at: -Infinity, list: [] };
    // `${family}:${instanceId}:${nativeId}` → { path } | { path: null, retryAt }：LRU，找不到的 60 秒内不再找。
    this.locations = new Map();
    this.caches = Object.fromEntries(Object.entries(LOG_FORMATS).map(([family, format]) => [family, createJsonlTailCache({
      createState: createUsageState, applyLine: format.applyLine, markers: format.markers, maxLineBytes: format.maxLineBytes, statImpl, ...cacheOptions
    })]));
  }

  async providerList() {
    if (this.now() - this.providers.at < SETTINGS_TTL_MS) return this.providers.list;
    const { providers } = await this.readProviders({ dataDir: this.dataDir, home: this.home, env: this.env }).catch(() => ({ providers: [] }));
    this.providers = { at: this.now(), list: providers };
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
    const key = `${source.family}:${source.instanceId ?? ""}:${source.nativeId}`;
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
      return { path, records: entry.state.records, coverage: Math.max(entry.coverageFrom, entry.state.trimmedBefore) };
    } catch {
      return null;
    }
  }

  /**
   * 给（已复制的）Trace 回合写入 token。runs[i] 与 turns[i] 一一对应：`{ running, usage, source }`。
   * 返回进行中回合所读的日志路径（Trace 戳据此感知 Provider 日志的追加）。
   */
  async apply(turns, runs) {
    const sources = new Map();
    const plans = runs.map((run) => {
      const source = run?.source ?? null;
      // 已结束且有 T3 权威用量的回合，日志只用来补每次响应的速度；进行中或缺用量的回合靠日志给总量。
      const logKey = source && this.caches[source.family] ? `${source.family}:${source.instanceId ?? ""}:${source.nativeId}` : null;
      if (logKey && !sources.has(logKey)) sources.set(logKey, source);
      return { running: run?.running === true, usage: run?.usage ?? null, logKey };
    });
    const logs = new Map();
    await Promise.all([...sources].map(async ([key, source]) => {
      const log = await this.read(source);
      if (log) logs.set(key, log);
    }));
    applyTraceTokens(turns, plans, logs);
    return [...new Set(plans.filter((plan) => plan.running && logs.has(plan.logKey)).map((plan) => logs.get(plan.logKey).path))];
  }
}
