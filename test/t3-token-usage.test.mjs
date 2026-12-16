import assert from "node:assert/strict";
import { appendFile, mkdir, rename, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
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
  const codexSource = { family: "codex", instanceId: "codex", nativeId: "019c8e12-aaaa-7000-8000-000000000001", cwd: null };
  const claudeSource = { family: "claude", instanceId: "claude-work", nativeId: "41f98772-2224-49ea-ac8d-51393c21194b", cwd: "/w" };
  const pick = ({ usage, source }) => ({ usage, source });
  assert.deepEqual(pick(map.get("r1")), { usage: { output: 150, reasoning: 10 }, source: codexSource });
  assert.deepEqual(map.get("r1").sources, [{ source: codexSource, usage: { output: 150, reasoning: 10 }, from: null, to: null }], "同一会话的回合合成一组");
  assert.deepEqual(pick(map.get("r2")), { usage: null, source: claudeSource });
  assert.deepEqual(pick(map.get("r3")), { usage: null, source: null }, "usageStatus 不是 complete 不采用；路径式 id 不定位");
  assert.deepEqual(pick(map.get("r4")), { usage: { output: 1, reasoning: 0 }, source: null }, "不认识的 Driver 只用 T3 的用量");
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
  const home = resolve("/Users/demo");
  assert.equal(configuredProviderHome({ home: { kind: "configured", value: "~/.claude-magpie" }, homePath: "~/.claude-magpie" }, { home }), join(home, ".claude-magpie"));
  assert.equal(configuredProviderHome({ home: { kind: "default" } }, { home }), null);
  assert.equal(configuredProviderHome({ home: { kind: "invalid" } }, { home }), undefined);
  assert.equal(claudeProviderHome({ home: { kind: "invalid" } }, { home, env: {} }), null);
  const configDir = resolve("/opt/claude");
  assert.equal(claudeProviderHome({ home: { kind: "default" } }, { home, env: { CLAUDE_CONFIG_DIR: configDir } }), configDir);
  assert.equal(claudeProviderHome({ home: { kind: "default" } }, { home, env: { CLAUDE_CONFIG_DIR: "relative" } }), join(home, ".claude"));
  // 相对 homePath 无效（不按当前工作目录 resolve），绝不悄悄退回默认目录。
  for (const relative of ["relative/home", "./x", "~user/x", ".."]) {
    assert.equal(configuredProviderHome({ home: { kind: "configured", value: relative }, homePath: relative }, { home }), undefined, relative);
  }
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
  const archived = join(codexHome, "archived_sessions", basename(live));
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

// ---------- 发版前 CR 回归 ----------

test("CR：同源相邻回合按真实起止划分，上一回合结束后的输出不会被截给下一回合，两边不重叠", () => {
  // 上一回合 0–10s 结束，最后一次响应 10.4s 才写入（结束后写）；下一回合 10.5s 就开始了。
  const turns = [turn(0, 10_000, [["reply", "model", 1000, 10_000]]), turn(10_500, null, [["think", "model", 10_500, 12_000]])];
  const plans = [{ running: true, usage: null, logKey: "a" }, { running: true, usage: null, logKey: "a" }];
  const logs = new Map([["a", { coverage: -Infinity, records: [
    { at: 9_000, input: 1, output: 100, reasoning: 0 },
    { at: 10_400, input: 2, output: 50, reasoning: 0 },
    { at: 12_100, input: 3, output: 7, reasoning: 0 }
  ] }]]);
  applyTraceTokens(turns, plans, logs);
  assert.equal(turns[0].tokens.output, 150, "上一回合真实结束前后的记录都归上一回合");
  assert.equal(turns[1].tokens.output, 7, "下一回合不拿上一回合的尾巴");

  // 空隙足够大时容差只分配空隙：结束后 5 秒内归上一回合，下一回合开始前 1 秒内归下一回合。
  const wide = [turn(0, 10_000, []), turn(30_000, null, [])];
  applyTraceTokens(wide, plans, new Map([["a", { coverage: -Infinity, records: [
    { at: 14_000, input: 1, output: 10, reasoning: 0 },
    { at: 20_000, input: 1, output: 999, reasoning: 0 },
    { at: 29_500, input: 1, output: 3, reasoning: 0 }
  ] }]]));
  assert.equal(wide[0].tokens.output, 10);
  assert.equal(wide[1].tokens.output, 3, "无归属的中间记录两边都不算");
});

test("CR：1.5 秒容差不提前消费下一次响应的模型段，每次响应的用量挂在自己的段上", () => {
  // 响应 A 在 1000ms 写入（发起工具），工具 1000–1200，响应 B 的回复段 1200–2400、2450ms 写入。
  const item = turn(0, 3000, [["think", "model", 0, 950], ["tool", "shell", 1000, 1200], ["reply", "model", 1200, 2400]]);
  applyTraceTokens([item], [{ running: false, usage: { output: 300, reasoning: 0 }, logKey: "a" }], new Map([["a", { coverage: 0, records: [
    { at: 1000, input: 1, output: 100, reasoning: 0 },
    { at: 2450, input: 2, output: 200, reasoning: 0 }
  ] }]]));
  assert.equal(item.segments[0].tokens.output, 100);
  assert.equal(item.segments[2].tokens.output, 200, "第二次响应的用量没有丢");
  assert.ok(!item.segments.some((segment) => segment.kind === "call"), "没有因为段被提前消费而补出多余的「准备」段");

  // 记录写入时段还没收尾（结束晚于写入 300ms）：仍按这次响应算。
  const late = turn(0, 3000, [["reply", "model", 0, 1300]]);
  applyTraceTokens([late], [{ running: false, usage: { output: 5, reasoning: 0 }, logKey: "a" }], new Map([["a", { coverage: 0, records: [{ at: 1000, input: 1, output: 5, reasoning: 0 }] }]]));
  assert.equal(late.segments[0].tokens.output, 5);
});

test("CR：补出的「准备」段只填未覆盖空隙、不越过回合终点，并推进进行中回合的游标；模型用时按并集算", async () => {
  // 记录 2400 写入时，工具 2300 已开始：准备段只能到 2300。
  const item = turn(0, 2350, [["think", "model", 0, 1000], ["tool", "edit", 2300, 2350, "修改 a.js"]]);
  applyTraceTokens([item], [{ running: false, usage: { output: 30, reasoning: 0 }, logKey: "a" }], new Map([["a", { coverage: 0, records: [
    { at: 1000, input: 1, output: 10, reasoning: 0 },
    { at: 2400, input: 1, output: 20, reasoning: 0 }
  ] }]]));
  const call = item.segments.find((segment) => segment.kind === "call");
  assert.deepEqual([call.start, call.end], [1000, 2300], "不与工具段重叠");
  assert.equal(call.label, "准备修改 a.js");

  // 记录晚于回合终点（结束后 5 秒容差内）：准备段截在回合终点。
  const capped = turn(0, 2000, [["think", "model", 0, 500]]);
  applyTraceTokens([capped], [{ running: false, usage: { output: 2, reasoning: 0 }, logKey: "a" }], new Map([["a", { coverage: 0, records: [
    { at: 500, input: 1, output: 1, reasoning: 0 }, { at: 3000, input: 1, output: 1, reasoning: 0 }
  ] }]]));
  assert.equal(capped.segments.find((segment) => segment.kind === "call").end, 2000);

  const running = { ...turn(0, null, [["think", "model", 0, 500]]), cursor: 500 };
  applyTraceTokens([running], [{ running: true, usage: null, logKey: "a" }], new Map([["a", { coverage: 0, records: [
    { at: 500, input: 1, output: 1, reasoning: 0 }, { at: 1500, input: 1, output: 9, reasoning: 0 }
  ] }]]));
  assert.equal(running.cursor, 1500, "「思考中」段从准备段之后开始");

  const { unionMs } = await import("../cards/tasks/trace.mjs");
  assert.equal(unionMs([{ start: 0, end: 1000 }, { start: 500, end: 1500 }, { start: 2000, end: 2100 }, { start: 3000, end: null }]), 1600);
});

test("CR：Claude 合并后数组仍按时间升序（中间夹着别的消息、乱序行也一样）", () => {
  const state = { records: [], trimmedBefore: -Infinity, lastTotal: null };
  applyClaudeUsageLine(state, claudeLine(-5000, { id: "m1", output: 10 }));
  for (let index = 0; index < 6; index += 1) applyClaudeUsageLine(state, claudeLine(-4900 + index * 100, { id: `x${index}`, output: 1 }));
  applyClaudeUsageLine(state, claudeLine(-3000, { id: "m1", output: 40 }));
  applyClaudeUsageLine(state, claudeLine(-4950, { id: "late", output: 2 }));
  const times = state.records.map((record) => record.at);
  assert.deepEqual(times, [...times].sort((a, b) => a - b), "严格按时间升序");
  assert.equal(state.records.filter((record) => record.id === "m1").length, 1, "隔了多条也合并，不重复计入");
  assert.equal(state.records.find((record) => record.id === "m1").output, 40);
});

test("CR：覆盖起点未知时追加可恢复；跳过可能带用量的超长行记缺口，受影响回合总量为 null", async (t) => {
  const dir = await tempDir(t, "jsonl-gap-");
  const path = join(dir, "s.jsonl");
  // 尾部窗口里只有没有时间的行：覆盖起点暂时未知。
  await writeFile(path, `${"{\"padding\":\"" + "p".repeat(300) + "\"}\n".repeat(1)}`.repeat(20));
  const cache = usageCache({ initialBytes: 1024, maxLineBytes: 4096, chunkBytes: 512 });
  assert.equal((await cache.read(path)).coverageFrom, Infinity);
  await appendFile(path, `${claudeLine(-9000, { id: "a", output: 1 })}\n`);
  assert.equal((await cache.read(path)).coverageFrom, NOW - 9000, "追加读出时间后覆盖起点恢复");

  await appendFile(path, `${claudeLine(-8000, { id: "huge", output: 999, text: "z".repeat(6000) })}\n`);
  let entry = await cache.read(path);
  assert.deepEqual(entry.gaps, [{ from: NOW - 9000, to: Infinity }], "下一行还没出现：缺口暂时开放");
  await appendFile(path, `${claudeLine(-7000, { id: "b", output: 2 })}\n${JSON.stringify({ type: "user", timestamp: iso(-6000), text: "q".repeat(6000) })}\n${claudeLine(-5000, { id: "c", output: 3 })}\n`);
  entry = await cache.read(path);
  assert.deepEqual(entry.gaps, [{ from: NOW - 9000, to: NOW - 7000 }], "不含 marker 的超长行不算缺口");

  const records = entry.state.records;
  const turns = [turn(NOW - 9500, NOW - 7500, []), turn(NOW - 5500, null, [])];
  const plans = [{ running: true, usage: null, logKey: "s" }, { running: true, usage: null, logKey: "s" }];
  applyTraceTokens(turns, plans, new Map([["s", { coverage: entry.coverageFrom, gaps: entry.gaps, records }]]));
  assert.equal(turns[0].tokens.output, null, "缺口落在回合里：不给残缺总量");
  assert.equal(turns[1].tokens.output, 3, "缺口之后的回合不受影响");
});

test("CR：追加前核对文件开头与旧 offset 前的双锚点，开头被改写也会重建", async (t) => {
  const dir = await tempDir(t, "jsonl-anchor-");
  const path = join(dir, "s.jsonl");
  const first = claudeLine(-9000, { id: "aa", output: 1, text: "a".repeat(200) });
  await writeFile(path, `${first}\n`);
  const cache = usageCache();
  await cache.read(path);
  // 原地把开头改写（同 inode，尾部 64 字节不变），再追加一行。
  const handle = await (await import("node:fs/promises")).open(path, "r+");
  await handle.write(Buffer.from("{\"type\":\"bogus\""), 0, 15, 0);
  await handle.close();
  await appendFile(path, `${claudeLine(-8000, { id: "bb", output: 2 })}\n`);
  const entry = await cache.read(path);
  assert.equal(cache.stats.appends, 0, "开头锚点对不上：不走追加");
  assert.equal(cache.stats.rebuilds, 2);
  assert.deepEqual(entry.state.records.map((record) => record.id), ["bb"], "改坏的首行不再计入");
});

test("CR：同一 run 换 Provider 时按会话与回合起止分别取用量，任何一组不可信即 null", () => {
  const rows = [
    { run_id: "r", attempt_id: "a1", driver: "codex", instance_id: "codex", native_thread_id: "019c8e12-aaaa-7000-8000-000000000001", usage_output: 100, usage_reasoning: 5, usage_status: "complete", turn_started_at: new Date(1000).toISOString(), turn_completed_at: new Date(5000).toISOString() },
    { run_id: "r", attempt_id: "a2", driver: "claudeAgent", instance_id: "claude", native_thread_id: "41f98772-2224-49ea-ac8d-51393c21194b", usage_output: null, turn_started_at: new Date(6000).toISOString(), turn_completed_at: null }
  ];
  const { sources } = mapUsageRows(rows).get("r");
  assert.deepEqual(sources.map(({ usage, from, to }) => ({ usage, from, to })), [
    { usage: { output: 100, reasoning: 5 }, from: 1000, to: 5000 },
    { usage: null, from: 6000, to: null }
  ]);
  const parts = [{ logKey: "codex", usage: sources[0].usage, from: 1000, to: 5000 }, { logKey: "claude", usage: null, from: 6000, to: null }];
  const live = [turn(500, null, [])];
  applyTraceTokens(live, [{ running: true, usage: null, parts }], new Map([
    ["codex", { coverage: 0, records: [{ at: 4000, input: 1, output: 100, reasoning: 5 }] }],
    ["claude", { coverage: 0, records: [{ at: 4000, input: 9, output: 999, reasoning: 0 }, { at: 7000, input: 2, output: 30, reasoning: 0 }] }]
  ]));
  assert.deepEqual(live[0].tokens, { input: 2, output: 130, reasoning: 5 }, "第一段用 T3，第二段用 Claude 日志（只取它自己的时间窗）");

  const unknown = [turn(500, null, [])];
  applyTraceTokens(unknown, [{ running: true, usage: null, parts: [...parts, { logKey: null, usage: null, from: null, to: null }] }], new Map([
    ["codex", { coverage: 0, records: [] }], ["claude", { coverage: 0, records: [] }]
  ]));
  assert.equal(unknown[0].tokens.output, null, "有一组 Provider 回合既没 T3 用量也读不到日志：不拼凑");
});

test("CR：settings 的 Provider 配置变化时作废已定位的日志路径；超长 cwd 回退到目录扫描", async (t) => {
  const dir = await tempDir(t, "t3-locate-");
  let providers = [{ id: "claude", driver: "claudeAgent", home: { kind: "configured", value: join(dir, "a") }, homePath: join(dir, "a") }];
  let now = NOW;
  const finds = [];
  const usage = new T3TokenUsage({
    home: dir, env: {}, dataDir: dir, now: () => now,
    readProviders: async () => ({ providers }),
    findClaude: async (homes) => { finds.push(homes[0]); return join(homes[0], "x.jsonl"); }
  });
  const source = { family: "claude", instanceId: "claude", nativeId: "41f98772-2224-49ea-ac8d-51393c21194b", cwd: null };
  await usage.locate(source);
  await usage.locate(source);
  assert.equal(finds.length, 1, "路径缓存命中");
  providers = [{ ...providers[0], home: { kind: "configured", value: join(dir, "b") }, homePath: join(dir, "b") }];
  now += 31_000;
  assert.equal(await usage.locate(source), join(dir, "b", "x.jsonl"), "Home 改了：重新定位到新目录");

  const sid = "41f98772-2224-49ea-ac8d-51393c21194b";
  const found = await findClaudeSessionLog([dir], { sessionId: sid, cwd: `/${"x".repeat(300)}` }, {
    statImpl: async (path) => {
      if (path.includes("x".repeat(300))) throw Object.assign(new Error("too long"), { code: "ENAMETOOLONG" });
      if (path.endsWith(join("short", `${sid}.jsonl`))) return { isFile: () => true };
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
    readdirImpl: async () => ["short"]
  });
  assert.equal(found, join(dir, "projects", "short", `${sid}.jsonl`));
});

test("CR：Trace 戳核对日志身份不进共享 stat 缓存", async (t) => {
  const dir = await tempDir(t, "t3-stamp-");
  const dbPath = join(dir, "statev2.sqlite");
  const ids = createT3FixtureDb(dbPath, { nowMs: NOW });
  const logStats = [];
  const source = new T3CodeSessions({ dbPath, home: dir, env: {}, now: () => NOW, logStatImpl: async (path) => { logStats.push(path); return stat(dbPath); } });
  source.traceLogs.set(ids.runningId, [join(dir, "provider.jsonl")]);
  assert.match(await source.stamp(ids.runningId), /#/);
  assert.deepEqual(logStats, [join(dir, "provider.jsonl")]);
  assert.equal(source.statCache.peek(join(dir, "provider.jsonl")), undefined, "日志路径不留在共享缓存里");
  const after = source.statCache.size;
  source.traceLogs.set(ids.runningId, [join(dir, "other.jsonl")]);
  await source.stamp(ids.runningId);
  assert.equal(source.statCache.size, after, "换了日志路径再取戳，共享缓存不增长");
});
