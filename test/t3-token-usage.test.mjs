import assert from "node:assert/strict";
import { appendFile, mkdir, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { parseTrace } from "../src/adapters/codex/sessions.mjs";
import { claudeProjectDirName, findClaudeSessionLog, parseClaudeUsageLine } from "../src/adapters/shared/providers/claude-logs.mjs";
import { findCodexRollout, parseCodexTokenCount } from "../src/adapters/shared/providers/codex-rollouts.mjs";
import { createJsonlTailCache, lineTimestamp } from "../src/adapters/shared/sessions/jsonl-tail.mjs";
import { T3CodeSessions } from "../src/adapters/t3-code/sessions.mjs";
import { claudeProviderHome, configuredProviderHome, driverFamily } from "../src/adapters/t3-code/settings.mjs";
import {
  MIN_SPEED_WINDOW_MS, T3TokenUsage, applyClaudeUsageLine, applyCodexUsageLine, applyTraceTokens, mapUsageRows, tokensPerSecond
} from "../src/adapters/t3-code/token-usage.mjs";
import { tempDir } from "./helpers/board.mjs";
import { codexEvent, codexThreadId, writeCodexRollout } from "./helpers/session-fixtures.mjs";
import { createT3FixtureDb } from "./helpers/t3-fixture.mjs";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const iso = (offsetMs) => new Date(NOW + offsetMs).toISOString();

const tokenCount = (offsetMs, { input = 1000, output, reasoning = 0, total }) => codexEvent(iso(offsetMs), "token_count", {
  info: {
    total_token_usage: { total_tokens: total },
    last_token_usage: { input_tokens: input, output_tokens: output, reasoning_output_tokens: reasoning },
    model_context_window: 200_000
  }
});

const claudeLine = (offsetMs, { id, output, thinking = 0, input = 10, cacheRead = 0, sidechain = false, text = "" }) => JSON.stringify({
  type: "assistant", isSidechain: sidechain, timestamp: iso(offsetMs),
  message: { id, role: "assistant", content: [{ type: "text", text }], usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 0, output_tokens: output, output_tokens_details: { thinking_tokens: thinking } } }
});

const usageCache = (options = {}) => createJsonlTailCache({
  createState: () => ({ records: [], trimmedBefore: -Infinity, lastTotal: null }),
  applyLine: applyClaudeUsageLine, markers: ["\"usage\""], ...options
});

// ---------- 增量 JSONL 缓存 ----------

test("JSONL 尾部缓存：身份不变零读取，追加只读新增字节，半行留到下次", async (t) => {
  const dir = await tempDir(t, "jsonl-tail-");
  const path = join(dir, "s.jsonl");
  await writeFile(path, `${claudeLine(-9000, { id: "m1", output: 10 })}\n${claudeLine(-8000, { id: "m2", output: 20 })}\n`);
  const cache = usageCache();
  const first = await cache.read(path);
  assert.deepEqual(first.state.records.map((record) => record.output), [10, 20]);
  assert.equal(first.coverageFrom, 0, "从文件开头读起，覆盖完整");
  assert.equal(cache.stats.rebuilds, 1);

  const bytes = cache.stats.bytesRead;
  await cache.read(path);
  assert.equal(cache.stats.hits, 1);
  assert.equal(cache.stats.bytesRead, bytes, "身份不变：零读取");

  const line3 = claudeLine(-7000, { id: "m3", output: 30 });
  const line4 = claudeLine(-6000, { id: "m4", output: 40 });
  await appendFile(path, `${line3}\n${line4.slice(0, 40)}`);
  const second = await cache.read(path);
  assert.deepEqual(second.state.records.map((record) => record.output), [10, 20, 30], "没写完的半行不计入");
  assert.equal(cache.stats.appends, 1);
  assert.ok(cache.stats.bytesRead - bytes < line3.length * 2 + 200, "追加只读新增部分（加 64 字节锚点）");

  await appendFile(path, `${line4.slice(40)}\n`);
  const third = await cache.read(path);
  assert.deepEqual(third.state.records.map((record) => record.output), [10, 20, 30, 40], "半行写完后按完整的一行计入");
  assert.equal(cache.stats.rebuilds, 1, "全程没有重建");
});

test("JSONL 尾部缓存：轮转、截断、等长改写与追加时的原地改写都重建，不重复计入", async (t) => {
  const dir = await tempDir(t, "jsonl-tail-");
  const path = join(dir, "s.jsonl");
  const a = claudeLine(-9000, { id: "aa", output: 11 });
  await writeFile(path, `${a}\n`);
  const cache = usageCache();
  await cache.read(path);

  // 轮转：新 inode。
  await writeFile(join(dir, "next.jsonl"), `${claudeLine(-5000, { id: "bb", output: 22 })}\n`);
  await rename(join(dir, "next.jsonl"), path);
  assert.deepEqual((await cache.read(path)).state.records.map((record) => record.output), [22]);
  assert.equal(cache.stats.rebuilds, 2);

  // 截断后写回更短的内容。
  await writeFile(path, `${claudeLine(-4000, { id: "c", output: 3 })}\n`);
  assert.deepEqual((await cache.read(path)).state.records.map((record) => record.output), [3]);

  // 等长改写（大小不变、修改时间变了）：一律重建。
  const same = claudeLine(-4000, { id: "d", output: 4 });
  await writeFile(path, `${same}\n`);
  const info = await stat(path);
  assert.equal(info.size, Buffer.byteLength(`${claudeLine(-4000, { id: "c", output: 3 })}\n`));
  assert.deepEqual((await cache.read(path)).state.records.map((record) => record.output), [4]);

  // 原地改写同时变长：锚点对不上，按重建处理。
  const rewritten = claudeLine(-4000, { id: "e", output: 5 });
  await writeFile(path, `${rewritten}\n${claudeLine(-3000, { id: "f", output: 6 })}\n`);
  assert.deepEqual((await cache.read(path)).state.records.map((record) => record.output), [5, 6]);
  assert.equal(cache.stats.appends, 0);
});

test("JSONL 尾部缓存：大文件只读尾部窗口并给出覆盖起点；超长行与畸形行跳过；文件不存在为 null", async (t) => {
  const dir = await tempDir(t, "jsonl-tail-");
  const path = join(dir, "big.jsonl");
  const lines = [];
  for (let index = 0; index < 200; index += 1) lines.push(claudeLine(-200_000 + index * 1000, { id: `m${index}`, output: 1, text: "x".repeat(200) }));
  lines.splice(150, 0, "{not json \"usage\"", claudeLine(-49_500, { id: "huge", output: 999, text: "y".repeat(8192) }));
  await writeFile(path, `${lines.join("\n")}\n`);
  const cache = usageCache({ initialBytes: 64 * 1024, maxLineBytes: 4096, chunkBytes: 1024 });
  const entry = await cache.read(path);
  assert.ok(cache.stats.bytesRead <= 64 * 1024 + 4096, `只读尾部窗口，实际 ${cache.stats.bytesRead}`);
  assert.ok(Number.isFinite(entry.coverageFrom) && entry.coverageFrom > NOW - 200_000, "窗口中途开始：覆盖起点是窗口第一行的时间");
  assert.equal(entry.state.records.at(0).at >= entry.coverageFrom, true);
  assert.ok(!entry.state.records.some((record) => record.output === 999), "超过 maxLineBytes 的行整行跳过");
  assert.ok(cache.stats.linesSkipped >= 1);
  assert.equal(entry.state.records.at(-1).id, "m199");
  assert.equal(await cache.read(join(dir, "missing.jsonl")), null);
});

test("JSONL 尾部缓存：条目数按 LRU 封顶；并发读取同一路径串行、不重复计入", async (t) => {
  const dir = await tempDir(t, "jsonl-tail-");
  const cache = usageCache({ maxFiles: 2 });
  const paths = [];
  for (const name of ["a", "b", "c"]) {
    const path = join(dir, `${name}.jsonl`);
    await writeFile(path, `${claudeLine(-1000, { id: name, output: 1 })}\n`);
    paths.push(path);
  }
  for (const path of paths) await cache.read(path);
  assert.equal(cache.size, 2);
  assert.equal(cache.has(paths[0]), false, "最久没用的先淘汰");

  await appendFile(paths[2], `${claudeLine(-500, { id: "c2", output: 2 })}\n`);
  const results = await Promise.all([cache.read(paths[2]), cache.read(paths[2]), cache.read(paths[2])]);
  assert.equal(results[0].state.records.length, 2);
  assert.equal(results[0].state, results[2].state);
});

test("lineTimestamp 只看行首的 timestamp 字段", () => {
  assert.equal(lineTimestamp(Buffer.from(`{"timestamp":"${iso(0)}","x":1}`)), NOW);
  assert.equal(lineTimestamp(Buffer.from("{\"x\":1}")), null);
  assert.equal(lineTimestamp(Buffer.from("{\"timestamp\":\"garbage\"}")), null);
});

// ---------- Provider 日志解析 ----------

test("Codex token_count：重复写入的同一次响应只计一次；Codex 宿主的 Trace 同样去重", () => {
  const state = { records: [], trimmedBefore: -Infinity, lastTotal: null };
  applyCodexUsageLine(state, tokenCount(-3000, { output: 100, reasoning: 20, total: 1100 }));
  applyCodexUsageLine(state, tokenCount(-2999, { output: 100, reasoning: 20, total: 1100 }));
  applyCodexUsageLine(state, codexEvent(iso(-2000), "token_count", { info: null, rate_limits: {} }));
  applyCodexUsageLine(state, "{broken token_count");
  applyCodexUsageLine(state, tokenCount(-1000, { input: 2000, output: 50, total: 3150 }));
  assert.deepEqual(state.records, [
    { at: NOW - 3000, input: 1000, output: 100, reasoning: 20 },
    { at: NOW - 1000, input: 2000, output: 50, reasoning: 0 }
  ]);
  assert.equal(parseCodexTokenCount(codexEvent(iso(0), "task_started")), null);

  const trace = parseTrace([
    codexEvent(iso(-5000), "task_started"),
    tokenCount(-3000, { output: 100, total: 1100 }),
    tokenCount(-2999, { output: 100, total: 1100 }),
    codexEvent(iso(-1000), "task_complete", { last_agent_message: "ok" })
  ].join("\n"));
  assert.equal(trace.turns[0].tokens.output, 100);
});

test("Claude 日志：同一条消息的多行合并取最大用量，子 Agent 的消息不计入，input 含缓存", () => {
  const state = { records: [], trimmedBefore: -Infinity, lastTotal: null };
  applyClaudeUsageLine(state, claudeLine(-3000, { id: "m1", output: 40, thinking: 30, input: 5, cacheRead: 995 }));
  applyClaudeUsageLine(state, claudeLine(-2500, { id: "m1", output: 120, thinking: 30, input: 5, cacheRead: 995 }));
  applyClaudeUsageLine(state, claudeLine(-2400, { id: "side", output: 999, sidechain: true }));
  applyClaudeUsageLine(state, JSON.stringify({ type: "user", timestamp: iso(-2300), message: { usage: {} } }));
  applyClaudeUsageLine(state, claudeLine(-2000, { id: "m2", output: 7 }));
  assert.deepEqual(state.records, [
    { id: "m1", at: NOW - 2500, input: 1000, output: 120, reasoning: 30 },
    { id: "m2", at: NOW - 2000, input: 10, output: 7, reasoning: 0 }
  ]);
  assert.equal(parseClaudeUsageLine("not json \"usage\""), null);
});

// ---------- 投影行与回合挂载 ----------

test("mapUsageRows：多 Provider 映射，用量缺任何一段即 null，非法会话 id 不定位", () => {
  const rows = [
    { run_id: "r1", driver: "codex", instance_id: "codex", native_thread_id: "019c8e12-aaaa-7000-8000-000000000001", usage_output: 100, usage_reasoning: 10, usage_status: "complete" },
    { run_id: "r1", driver: "codex", instance_id: "codex", native_thread_id: "019c8e12-aaaa-7000-8000-000000000001", usage_output: "50", usage_reasoning: null, usage_status: null },
    { run_id: "r2", driver: "claudeAgent", instance_id: "claude-work", native_thread_id: "41f98772-2224-49ea-ac8d-51393c21194b", cwd: "/w", usage_output: null },
    { run_id: "r3", driver: "antigravity", native_thread_id: "../../etc/passwd", usage_output: 7, usage_status: "partial" },
    { run_id: "r4", driver: "mystery", native_thread_id: "abcdefgh1234", usage_output: 1 }
  ];
  const map = mapUsageRows(rows);
  assert.deepEqual(map.get("r1"), { usage: { output: 150, reasoning: 10 }, source: { family: "codex", instanceId: "codex", nativeId: "019c8e12-aaaa-7000-8000-000000000001", cwd: null } });
  assert.deepEqual(map.get("r2"), { usage: null, source: { family: "claude", instanceId: "claude-work", nativeId: "41f98772-2224-49ea-ac8d-51393c21194b", cwd: "/w" } });
  assert.deepEqual(map.get("r3"), { usage: null, source: null }, "usageStatus 不是 complete 不采用；路径式 id 不定位");
  assert.deepEqual(map.get("r4"), { usage: { output: 1, reasoning: 0 }, source: null }, "不认识的 Driver 只用 T3 的用量");
  assert.equal(mapUsageRows(null).size, 0);
});

test("tokensPerSecond：0 输出、时长过短、非法值都不给速度", () => {
  assert.equal(tokensPerSecond(500, 1000), 500);
  assert.equal(tokensPerSecond(0, 1000), null);
  assert.equal(tokensPerSecond(500, MIN_SPEED_WINDOW_MS - 1), null);
  assert.equal(tokensPerSecond(500, 0), null);
  assert.equal(tokensPerSecond(500, -5), null);
  assert.equal(tokensPerSecond(Number.NaN, 1000), null);
  assert.equal(tokensPerSecond(1, MIN_SPEED_WINDOW_MS), 10);
});

function turn(start, end, segments) {
  return { start, end, segments: segments.map(([kind, lane, s, e, label = kind]) => ({ kind, lane, start: s, end: e, label })), tokens: { input: null, output: null, reasoning: null } };
}

test("applyTraceTokens：已结束回合用 T3 的权威用量，进行中回合用日志累计，只读到后半段时不冒充", () => {
  const turns = [
    turn(0, 10_000, [["think", "model", 0, 2000], ["tool", "shell", 2000, 4000], ["reply", "model", 4000, 9000]]),
    turn(20_000, null, [["think", "model", 20_000, 22_000], ["tool", "edit", 22_500, 23_000, "修改 a.js"]]),
    turn(40_000, null, [["think", "model", 40_000, null]])
  ];
  const plans = [
    { running: false, usage: { output: 900, reasoning: 90 }, logKey: "a" },
    { running: true, usage: null, logKey: "a" },
    { running: true, usage: null, logKey: "b" }
  ];
  const logs = new Map([
    ["a", { coverage: 0, records: [
      { at: 2100, input: 100, output: 200, reasoning: 50 },
      { at: 9100, input: 300, output: 500, reasoning: 0 },
      { at: 22_100, input: 400, output: 80, reasoning: 8 },
      { at: 22_400, input: 410, output: 20, reasoning: 0 }
    ] }],
    ["b", { coverage: 41_000, records: [{ at: 42_000, input: 5, output: 5, reasoning: 0 }] }]
  ]);
  applyTraceTokens(turns, plans, logs);
  assert.deepEqual(turns[0].tokens, { input: 300, output: 900, reasoning: 90 }, "output / reasoning 取 T3，input 取最后一次请求");
  assert.deepEqual(turns[0].segments[0].tokens, { output: 200, reasoning: 50, perSecond: 95 }, "2100ms 窗口里 200 token");
  assert.deepEqual(turns[0].segments[2].tokens, { output: 500, reasoning: 0, perSecond: 98 }, "按响应自己的窗口（工具结束 4000 → 9100）与段时长中较长的算");
  assert.deepEqual(turns[1].tokens, { input: 410, output: 100, reasoning: 8 }, "进行中：日志累计");
  assert.deepEqual(turns[1].segments.map((segment) => segment.kind), ["think", "call", "tool"], "只调用工具的响应补一段「准备」模型段");
  assert.equal(turns[1].segments[1].label, "准备修改 a.js", "标签取紧随其后的工具");
  assert.deepEqual(turns[1].segments[1].tokens, { output: 20, reasoning: 0, perSecond: 67 });
  assert.deepEqual(turns[2].tokens, { input: 5, output: null, reasoning: null }, "覆盖起点晚于回合开始：总量未知");
});

test("applyTraceTokens：没有日志也没有 T3 用量时全部为 null，进行中模型段不挂用量", () => {
  const turns = [turn(0, null, [["think", "model", 0, null]]), turn(5000, 9000, [["reply", "model", 5000, 9000]])];
  applyTraceTokens(turns, [{ running: true, usage: null, logKey: null }, { running: false, usage: null, logKey: "x" }], new Map());
  assert.deepEqual(turns.map((item) => item.tokens), [{ input: null, output: null, reasoning: null }, { input: null, output: null, reasoning: null }]);
  assert.equal(turns[1].segments[0].tokens, undefined);
});

// ---------- 定位与 Provider Home ----------

test("Provider Home：配置的 homePath（含 ~）优先，无效配置跳过，Claude 回退 CLAUDE_CONFIG_DIR / ~/.claude", () => {
  const home = "/Users/demo";
  assert.equal(configuredProviderHome({ home: { kind: "configured", value: "~/.claude-magpie" }, homePath: "~/.claude-magpie" }, { home }), "/Users/demo/.claude-magpie");
  assert.equal(configuredProviderHome({ home: { kind: "default" } }, { home }), null);
  assert.equal(configuredProviderHome({ home: { kind: "invalid" } }, { home }), undefined);
  assert.equal(claudeProviderHome({ home: { kind: "invalid" } }, { home, env: {} }), null);
  assert.equal(claudeProviderHome({ home: { kind: "default" } }, { home, env: { CLAUDE_CONFIG_DIR: "/opt/claude" } }), "/opt/claude");
  assert.equal(claudeProviderHome({ home: { kind: "default" } }, { home, env: { CLAUDE_CONFIG_DIR: "relative" } }), "/Users/demo/.claude");
  assert.deepEqual(["codex", "openai-x", "claudeAgent", "antigravity", "cursor"].map(driverFamily), ["codex", "codex", "claude", "antigravity", null]);
  assert.equal(claudeProjectDirName("/Users/demo/.t3/caches"), "-Users-demo--t3-caches");
});

test("findClaudeSessionLog：按工作目录直接命中，目录名对不上时在有限个项目目录里找", async (t) => {
  const dir = await tempDir(t, "claude-home-");
  const sid = "41f98772-2224-49ea-ac8d-51393c21194b";
  await mkdir(join(dir, "projects", "renamed-long-dir"), { recursive: true });
  await writeFile(join(dir, "projects", "renamed-long-dir", `${sid}.jsonl`), "");
  assert.equal(await findClaudeSessionLog([dir], { sessionId: sid, cwd: "/no/such" }), join(dir, "projects", "renamed-long-dir", `${sid}.jsonl`));
  assert.equal(await findClaudeSessionLog([dir], { sessionId: sid, cwd: "/no/such" }, { maxProjectDirs: 0 }), null, "扫描有上限");
  assert.equal(await findClaudeSessionLog([dir], { sessionId: "../x" }), null, "非法会话 id 不拼路径");
  assert.equal(await findClaudeSessionLog(["relative/home"], { sessionId: sid }), null);
});

test("findCodexRollout：日期目录 → archived_sessions；T3TokenUsage 负缓存与移动后重新定位", async (t) => {
  const dir = await tempDir(t, "codex-home-");
  const codexHome = join(dir, "codex");
  const created = NOW - 3_600_000;
  const id = codexThreadId(created, 7);
  const live = await writeCodexRollout(codexHome, id, [tokenCount(-1000, { output: 10, total: 10 })], { createdAt: created });
  assert.equal(await findCodexRollout(codexHome, id), live);

  let now = NOW;
  let lookups = 0;
  const usage = new T3TokenUsage({
    home: dir, env: {}, dataDir: dir, now: () => now,
    readProviders: async () => ({ providers: [{ id: "codex", driver: "codex", home: { kind: "configured", value: codexHome }, homePath: codexHome }] }),
    findCodex: (...args) => { lookups += 1; return findCodexRollout(...args); }
  });
  const source = { family: "codex", instanceId: "codex", nativeId: id, cwd: null };
  assert.equal((await usage.read(source)).records.length, 1);

  // Codex 把会话移进 archived_sessions：缓存路径失效，重新定位一次。
  await mkdir(join(codexHome, "archived_sessions"), { recursive: true });
  const archived = join(codexHome, "archived_sessions", live.split("/").at(-1));
  await rename(live, archived);
  const moved = await usage.read(source);
  assert.equal(moved.path, archived);

  // 找不到的会话 60 秒内不再找。
  const missing = { family: "codex", instanceId: "codex", nativeId: codexThreadId(created, 8), cwd: null };
  const before = lookups;
  assert.equal(await usage.read(missing), null);
  assert.equal(await usage.read(missing), null);
  assert.equal(lookups, before + 1, "负缓存期间零查找");
  now += 61_000;
  await usage.read(missing);
  assert.equal(lookups, before + 2);
  assert.equal(await usage.read({ family: "antigravity", instanceId: null, nativeId: "abcdefgh1234" }), null, "Antigravity 不读私有库，降级为 null");
});

// ---------- 与 T3CodeSessions 联调 ----------

function addUsageTables(dbPath, { codexId, claudeId, cwd }) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_run_attempts (attempt_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT NOT NULL, attempt_ordinal INTEGER NOT NULL, root_node_id TEXT NOT NULL, provider TEXT NOT NULL, provider_thread_id TEXT NOT NULL, provider_turn_id TEXT, status TEXT NOT NULL, payload_json TEXT NOT NULL, provider_instance_id TEXT);
    CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider_thread_id TEXT NOT NULL, node_id TEXT NOT NULL, run_attempt_id TEXT, ordinal INTEGER NOT NULL, status TEXT NOT NULL, started_at TEXT, completed_at TEXT, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, owner_node_id TEXT, provider TEXT NOT NULL, provider_session_id TEXT, status TEXT NOT NULL, first_run_ordinal INTEGER, last_run_ordinal INTEGER, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, driver TEXT, provider_instance_id TEXT);
    CREATE TABLE orchestration_v2_projection_provider_sessions (provider_session_id TEXT PRIMARY KEY, thread_id TEXT, provider TEXT NOT NULL, status TEXT NOT NULL, model TEXT, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, driver TEXT, provider_instance_id TEXT);
  `);
  const threads = db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, NULL, NULL, ?, ?, 'idle', 1, 1, ?, ?, ?, ?)");
  threads.run("pt-codex", "codex", "ps-codex", iso(0), JSON.stringify({ nativeThreadRef: { driver: "codex", nativeId: codexId } }), "codex", "codex");
  threads.run("pt-claude", "claudeAgent", "ps-claude", iso(0), JSON.stringify({ nativeThreadRef: { driver: "claudeAgent", nativeId: claudeId } }), "claudeAgent", "claudeAgent");
  db.prepare("INSERT INTO orchestration_v2_projection_provider_sessions VALUES ('ps-claude', NULL, 'claudeAgent', 'running', NULL, ?, ?, 'claudeAgent', 'claudeAgent')").run(iso(0), JSON.stringify({ cwd }));
  const attempts = db.prepare("INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, ?, 1, 'n', ?, ?, NULL, 'completed', '{}', ?)");
  const turns = db.prepare("INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, 'n', ?, 1, 'completed', NULL, NULL, ?)");
  return { db, attempts, turns };
}

test("T3CodeSessions.trace：Codex 已结束回合用 T3 用量、Claude 进行中回合读日志并随追加刷新戳", async (t) => {
  const dir = await tempDir(t, "t3-tokens-");
  const dbPath = join(dir, "statev2.sqlite");
  const ids = createT3FixtureDb(dbPath, { nowMs: NOW });
  const codexHome = join(dir, "codex-home");
  const claudeHome = join(dir, "claude-home");
  const cwd = "/workspace/codex-companion";
  const codexId = codexThreadId(NOW - 120_000, 1);
  const claudeId = "41f98772-2224-49ea-ac8d-51393c21194b";
  await writeFile(join(dir, "settings.json"), JSON.stringify({ providerInstances: {
    codex: { driver: "codex", config: { homePath: codexHome } },
    claudeAgent: { driver: "claudeAgent", config: { homePath: claudeHome } }
  } }));
  const { db, attempts, turns } = addUsageTables(dbPath, { codexId, claudeId, cwd });
  attempts.run("att-1", ids.mainId, "run-1", "codex", "pt-codex", "codex");
  turns.run("ptu-1", ids.mainId, "pt-codex", "att-1", JSON.stringify({ turnTokenUsage: { outputTokens: 900, reasoningTokens: 90, usageStatus: "complete", inputTokens: 999_999 } }));
  attempts.run("att-2", ids.runningId, "run-2", "claudeAgent", "pt-claude", "claudeAgent");
  turns.run("ptu-2", ids.runningId, "pt-claude", "att-2", "{}");
  db.close();

  await writeCodexRollout(codexHome, codexId, [
    tokenCount(-91_000, { input: 5000, output: 300, reasoning: 30, total: 5300 }),
    tokenCount(-12_000, { input: 7000, output: 600, reasoning: 60, total: 12_900 })
  ], { createdAt: NOW - 120_000 });
  const claudeLog = join(claudeHome, "projects", claudeProjectDirName(cwd), `${claudeId}.jsonl`);
  await mkdir(join(claudeHome, "projects", claudeProjectDirName(cwd)), { recursive: true });
  await writeFile(claudeLog, `${claudeLine(-8000, { id: "a", output: 50 })}\n${claudeLine(-7900, { id: "a", output: 80, thinking: 20 })}\n`);

  const source = new T3CodeSessions({ dbPath, home: dir, env: {}, now: () => NOW });
  const main = await source.trace(ids.mainId);
  assert.deepEqual(main.turns[0].tokens, { input: 7000, output: 900, reasoning: 90 }, "T3 用量为准（不用累计的 inputTokens），input 取最后一次请求");
  assert.ok(main.turns[0].segments.some((segment) => segment.tokens?.perSecond > 0), "模型段带每次响应的速度");

  const running = await source.trace(ids.runningId);
  assert.deepEqual(running.turns[0].tokens, { input: 10, output: 80, reasoning: 20 });
  const stamp = await source.stamp(ids.runningId);
  assert.match(stamp, /#/, "进行中回合的日志身份进入 Trace 戳");
  assert.equal(await source.stamp(ids.runningId), stamp, "日志没变：戳不变");

  await appendFile(claudeLog, `${claudeLine(-6000, { id: "b", output: 40 })}\n`);
  assert.notEqual(await source.stamp(ids.runningId), stamp, "日志追加：戳变化");
  const updated = await source.trace(ids.runningId);
  assert.equal(updated.turns[0].tokens.output, 120);
  assert.equal(source.tokens.caches.claude.stats.appends, 1, "追加只读新增部分");
  assert.equal(source.tokens.caches.claude.stats.rebuilds, 1);
});

test("T3CodeSessions.trace：较早的 T3 没有用量相关表时降级为 null，且一段时间内不再整批重试", async (t) => {
  const dir = await tempDir(t, "t3-tokens-legacy-");
  const dbPath = join(dir, "statev2.sqlite");
  const ids = createT3FixtureDb(dbPath, { nowMs: NOW });
  const statements = [];
  const source = new T3CodeSessions({
    dbPath, home: dir, env: {}, now: () => NOW,
    query: async (path, sql) => { statements.push(sql); const { querySqlite } = await import("../src/sqlite.mjs"); return querySqlite(path, sql); }
  });
  const trace = await source.trace(ids.mainId);
  assert.deepEqual(trace.turns[0].tokens, { input: null, output: null, reasoning: null });
  assert.ok(statements.some((sql) => sql.includes("orchestration_v2_projection_run_attempts")));

  // 换一个线程（新的一批投影）：用量语句在重试时间之前不再带上。
  statements.length = 0;
  await source.trace(ids.runningId);
  assert.ok(!statements.some((sql) => sql.includes("orchestration_v2_projection_run_attempts")), "缺表后不再每批都带上用量语句");
});
