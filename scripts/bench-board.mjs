#!/usr/bin/env node
// 看板后台基准：三个宿主各 100 条空闲会话（每份约 4 KiB），全部在临时目录里合成，不碰真实用户数据。
//
// 统计真实代码调用：fs.promises 的 stat / lstat（只算会话数据目录里的）、内容读取（open / readFile）、
// SQL 查询次数、子进程启动次数（child_process）。度量：
// - 冷启动首轮：第一次长轮询（建立订阅、记下指纹基线）的开销，单独报告；
// - 无变化续订（稳态）：controller.watch({ since: 当前签名 }) 一直等到超时，期间的 stat / 内容读取 / SQL / 子进程；
// - 活动变化至视图返回的 P95；缓存命中 Hover Trace 的 P95。
//
// 用法：node scripts/bench-board.mjs [--root <仓库目录>] [--sessions 100] [--renew-ms 3000] [--json] [--no-assert]
// --root 指向另一个检出（例如基线提交的 worktree）即可得到前后对比；--no-assert 只报告、不按预算判定退出码。
import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdtemp, mkdir, rm, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const ROOT = resolve(option("--root", dirname(dirname(fileURLToPath(import.meta.url)))));
const SESSIONS = Number(option("--sessions", 100));
const RENEW_MS = Number(option("--renew-ms", 3000));
const RENEWALS = Number(option("--renewals", 3));
const ACTIVITY_RUNS = Number(option("--activity-runs", 12));
const JSON_OUTPUT = args.includes("--json");
const HOSTS = option("--hosts", "codex,antigravity,t3-code").split(",");
const ASSERT = !args.includes("--no-assert");

// 预算（设计文档 8.5）。
export const BOARD_BUDGET = Object.freeze({ renewalReads: 0, renewalSql: 0, renewalSpawns: 0, statPerSecond: 20, activityP95Ms: 500, traceP95Ms: 100 });

// ---------- 调用计数探针（在加载被测代码之前装好） ----------

const counters = { stat: 0, read: 0, sql: 0, spawn: 0 };
let scope = null;
const inScope = (path) => scope !== null && typeof path === "string" && path.startsWith(scope);
const fsp = require("node:fs/promises");
for (const name of ["stat", "lstat"]) {
  const original = fsp[name];
  fsp[name] = function counted(path, ...rest) { if (inScope(path)) counters.stat += 1; return original.call(this, path, ...rest); };
}
for (const name of ["open", "readFile"]) {
  const original = fsp[name];
  fsp[name] = function counted(path, ...rest) { if (inScope(path)) counters.read += 1; return original.call(this, path, ...rest); };
}
const childProcess = require("node:child_process");
const { promisify } = require("node:util");
for (const name of ["execFile", "spawn", "exec", "fork"]) {
  const original = childProcess[name];
  const counted = function counted(...rest) { counters.spawn += 1; return original.apply(this, rest); };
  if (original[promisify.custom]) counted[promisify.custom] = (...rest) => { counters.spawn += 1; return original[promisify.custom](...rest); };
  childProcess[name] = counted;
}
syncBuiltinESMExports();

const load = (path) => import(pathToFileURL(join(ROOT, path)).href);
const fixtures = await import(new URL("../test/helpers/session-fixtures.mjs", import.meta.url).href);
const { createT3FixtureDb } = await import(new URL("../test/helpers/t3-fixture.mjs", import.meta.url).href);
const { querySqlite } = await load("src/sqlite.mjs");
const { createTaskBoardController } = await load("src/core/board/controller.mjs");
const { BoardStore, boardPaths } = await load("src/core/board/store.mjs");
const { requireBoardHost } = await load("src/adapters/board-hosts.mjs");

const NOW = Date.now();
const iso = (offset) => new Date(NOW + offset).toISOString();
const quiet = { info() {}, warn() {} };
const countedQuery = (path, sql) => { counters.sql += 1; return querySqlite(path, sql); };
const filler = (bytes) => "x".repeat(bytes);

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

// ---------- 三个宿主的合成数据 ----------

async function codexHost(root) {
  const codexHome = join(root, "codex");
  await mkdir(codexHome, { recursive: true });
  const ids = [];
  const paths = new Map();
  for (let index = 0; index < SESSIONS; index += 1) {
    const created = NOW - (index % 10) * 86_400_000 - 3_600_000;
    const id = fixtures.codexThreadId(created, index + 1);
    ids.push(id);
    paths.set(id, await fixtures.writeCodexRollout(codexHome, id, [
      JSON.stringify({ timestamp: iso(-3_000_000), type: "session_meta", payload: { id, source: "vscode", originator: "Codex Desktop" } }),
      fixtures.codexEvent(iso(-120_000), "task_started"),
      fixtures.codexItem(iso(-110_000), { type: "reasoning", summary: [{ type: "summary_text", text: filler(800) }] }),
      fixtures.codexItem(iso(-100_000), { type: "function_call", name: "exec_command", call_id: `c${index}`, arguments: JSON.stringify({ cmd: "npm test" }) }),
      fixtures.codexItem(iso(-90_000), { type: "function_call_output", call_id: `c${index}`, output: filler(1600) }),
      fixtures.codexItem(iso(-80_000), { type: "message", role: "assistant", content: [{ type: "output_text", text: filler(600) }] }),
      fixtures.codexEvent(iso(-60_000), "task_complete", { last_agent_message: "完成了" })
    ], { createdAt: created }));
  }
  await fixtures.writeCodexIndex(codexHome, ids.map((id, index) => ({ id, title: `任务 ${index}` })));
  const { CodexSessions } = await load("src/adapters/codex/sessions.mjs");
  return {
    id: "codex", ids, scope: codexHome,
    source: new CodexSessions({ codexHome }),
    async change(round) {
      await appendFile(paths.get(ids[0]), `${fixtures.codexEvent(iso(round), "task_started")}\n${fixtures.codexItem(iso(round + 1), { type: "function_call", name: "exec_command", call_id: `r${round}`, arguments: JSON.stringify({ cmd: `step ${round}` }) })}\n`);
    }
  };
}

async function antigravityHost(root) {
  const dataDir = join(root, "antigravity");
  await mkdir(dataDir, { recursive: true });
  const store = fixtures.createAntigravityDb(dataDir);
  const ids = [];
  for (let index = 0; index < SESSIONS; index += 1) {
    const id = `${String(index).padStart(8, "0")}-0000-4000-8000-000000000000`;
    ids.push(id);
    store.put({ id, title: `任务 ${index}`, modifiedAt: NOW - 60_000 - index * 1000, status: 1 });
    await fixtures.writeAntigravityTranscript(dataDir, id, [
      { type: "USER_INPUT", created_at: iso(-120_000), content: `<USER_REQUEST>${filler(400)}</USER_REQUEST>` },
      { type: "PLANNER_RESPONSE", created_at: iso(-110_000), output_tokens: "100", tool_calls: [{ name: "run_command", args: { CommandLine: "\"npm test\"" } }] },
      { type: "GENERIC", created_at: iso(-100_000), content: `Created At: x\n${filler(2400)}` },
      { type: "PLANNER_RESPONSE", created_at: iso(-90_000), output_tokens: "50", content: `完成了 ${filler(600)}` }
    ]);
  }
  const { AntigravitySessions } = await load("src/adapters/antigravity/sessions.mjs");
  return {
    id: "antigravity", ids, scope: dataDir,
    source: new AntigravitySessions({ dataDir, query: countedQuery }),
    async change(round) { store.put({ id: ids[0], title: `任务 0 · ${round}`, modifiedAt: NOW + round, status: 2 }); },
    close() { store.close(); }
  };
}

async function t3Host(root) {
  const dir = join(root, "t3");
  await mkdir(dir, { recursive: true });
  const dbPath = join(dir, "statev2.sqlite");
  createT3FixtureDb(dbPath, { nowMs: NOW });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  const ids = [];
  const thread = db.prepare(`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
    VALUES (?, 'proj-1', ?, 'codex', 'full-access', 'default', ?, ?, '{}')`);
  const run = db.prepare(`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json) VALUES (?, ?, 1, 'codex', 'completed', ?, ?, '{}')`);
  const item = db.prepare(`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, 'completed', ?, ?)`);
  for (let index = 0; index < SESSIONS; index += 1) {
    const id = `019c8e12-0000-7000-8000-${String(index).padStart(12, "0")}`;
    ids.push(id);
    thread.run(id, `任务 ${index}`, iso(-200_000), iso(-60_000 - index));
    run.run(`bench-run-${index}`, id, iso(-120_000), iso(-60_000));
    item.run(`i-${index}-1`, id, `bench-run-${index}`, 1, "command_execution", iso(-100_000), JSON.stringify({ input: "npm test", output: filler(2000) }));
    item.run(`i-${index}-2`, id, `bench-run-${index}`, 2, "assistant_message", iso(-60_000), JSON.stringify({ text: `完成了 ${filler(1200)}` }));
  }
  const update = db.prepare("UPDATE orchestration_v2_projection_runs SET status = ?, completed_at = ? WHERE run_id = 'bench-run-0'");
  const { T3CodeSessions } = await load("src/adapters/t3-code/sessions.mjs");
  return {
    id: "t3-code", ids, scope: dir,
    source: new T3CodeSessions({ dbPath, query: countedQuery }),
    // 交替进入运行 / 完成：每一轮都是看板上可见的状态变化。
    async change(round) { const running = (round / 1000) % 2 === 1; update.run(running ? "running" : "completed", running ? null : iso(round)); },
    close() { db.close(); }
  };
}

// ---------- 度量 ----------

const snapshot = () => ({ ...counters });
const delta = (before) => Object.fromEntries(Object.keys(counters).map((key) => [key, counters[key] - before[key]]));

async function benchHost(make, root) {
  const host = await make(root);
  const dataDir = join(root, `board-${host.id}`);
  const boardHost = requireBoardHost(host.id);
  const store = new BoardStore({ paths: boardPaths({ dataDir, storageSuffix: boardHost.descriptor.storageSuffix }), isValidId: () => true });
  await store.transact((draft) => {
    host.ids.forEach((threadId, index) => draft.tasks.push({ threadId, customName: null, suggestedName: null, projectId: null, group: null, color: index % 8, pinned: false, addedAt: NOW - index, seenAt: NOW, archivedAt: null }));
    return { changed: true };
  });
  const controller = createTaskBoardController({
    hostInfo: { id: host.id, displayName: host.id, capabilities: boardHost.descriptor.capabilities, storageSuffix: boardHost.descriptor.storageSuffix },
    source: host.source, dataDir, isValidId: () => true, logger: quiet
  });
  scope = host.scope;
  try {
    // 预热：缓存就绪。冷启动首轮（第一次长轮询：建立订阅、记下指纹基线）单独计数，之后才是页面持续续订的稳态。
    await controller.list();
    let view = await controller.list();
    const coldBefore = snapshot();
    const coldStarted = performance.now();
    view = await controller.watch({ since: view.sig, waitMs: RENEW_MS });
    const cold = { ...delta(coldBefore), ms: Math.round(performance.now() - coldStarted) };
    const renewals = [];
    for (let round = 0; round < RENEWALS; round += 1) {
      const before = snapshot();
      const started = performance.now();
      view = await controller.watch({ since: view.sig, waitMs: RENEW_MS });
      const elapsed = performance.now() - started;
      const used = delta(before);
      renewals.push({ ...used, ms: Math.round(elapsed), statPerSecond: Number((used.stat / (elapsed / 1000)).toFixed(1)) });
    }
    // 活动变化 → watch 返回的延迟。
    const latencies = [];
    const changeCost = [];
    for (let round = 1; round <= ACTIVITY_RUNS; round += 1) {
      const current = await controller.list();
      const waiting = controller.watch({ since: current.sig, waitMs: 5000 });
      await new Promise((done) => setTimeout(done, 150 + (round % 3) * 50));
      const before = snapshot();
      const changedAt = performance.now();
      await host.change(round * 1000);
      const result = await waiting;
      latencies.push(result.sig === current.sig ? 5000 : performance.now() - changedAt);
      changeCost.push(delta(before));
    }
    // 缓存命中的 Hover Trace。
    const traceTimes = [];
    if (controller.supports.trace) {
      await controller.trace(host.ids[1]);
      for (let round = 0; round < 30; round += 1) {
        const started = performance.now();
        await controller.trace(host.ids[1]);
        traceTimes.push(performance.now() - started);
      }
    }
    const worst = (field) => Math.max(...renewals.map((entry) => entry[field]));
    return {
      host: host.id,
      sessions: host.ids.length,
      cold,
      renewals,
      renewal: {
        reads: worst("read"), sql: worst("sql"), spawns: worst("spawn"),
        stat: worst("stat"), statPerSecond: Math.max(...renewals.map((entry) => entry.statPerSecond))
      },
      activityP95Ms: Math.round(percentile(latencies, 95)),
      perChange: {
        sql: Number((changeCost.reduce((sum, entry) => sum + entry.sql, 0) / changeCost.length).toFixed(2)),
        spawns: Number((changeCost.reduce((sum, entry) => sum + entry.spawn, 0) / changeCost.length).toFixed(2))
      },
      traceP95Ms: traceTimes.length ? Number(percentile(traceTimes, 95).toFixed(2)) : null
    };
  } finally {
    scope = null;
    controller.dispose();
    host.close?.();
  }
}

const root = await mkdtemp(join(tmpdir(), "bench-board-"));
const results = [];
try {
  const makers = { codex: codexHost, antigravity: antigravityHost, "t3-code": t3Host };
  for (const make of HOSTS.map((id) => makers[id]).filter(Boolean)) {
    results.push(await benchHost(make, root));
    if (!JSON_OUTPUT) process.stderr.write(`  ${results.at(-1).host} 完成\n`);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}

const failures = [];
for (const result of results) {
  const { renewal } = result;
  if (renewal.reads > BOARD_BUDGET.renewalReads) failures.push(`${result.host}：无变化续订读取会话内容 ${renewal.reads} 次`);
  if (renewal.sql > BOARD_BUDGET.renewalSql) failures.push(`${result.host}：无变化续订 SQL ${renewal.sql} 次`);
  if (renewal.spawns > BOARD_BUDGET.renewalSpawns) failures.push(`${result.host}：无变化续订子进程 ${renewal.spawns} 个`);
  if (renewal.statPerSecond > BOARD_BUDGET.statPerSecond) failures.push(`${result.host}：stat ${renewal.statPerSecond}/s > ${BOARD_BUDGET.statPerSecond}/s`);
  if (result.activityP95Ms > BOARD_BUDGET.activityP95Ms) failures.push(`${result.host}：活动更新 P95 ${result.activityP95Ms}ms > ${BOARD_BUDGET.activityP95Ms}ms`);
  if (result.traceP95Ms !== null && result.traceP95Ms > BOARD_BUDGET.traceP95Ms) failures.push(`${result.host}：Trace P95 ${result.traceP95Ms}ms > ${BOARD_BUDGET.traceP95Ms}ms`);
}

if (JSON_OUTPUT) {
  console.log(JSON.stringify({ root: ROOT, sessions: SESSIONS, renewMs: RENEW_MS, budget: BOARD_BUDGET, results, failures }, null, 2));
} else {
  console.log(`bench-board · ${SESSIONS} 条空闲会话 · 续订等待 ${RENEW_MS}ms × ${RENEWALS} · ${ROOT}`);
  console.log("宿主         首轮stat/读/SQL/子进程   续订stat  stat/s  内容读取  SQL  子进程  活动P95  变更SQL/子进程  TraceP95");
  for (const result of results) {
    const { renewal, cold } = result;
    console.log([
      result.host.padEnd(12), `${cold.stat}/${cold.read}/${cold.sql}/${cold.spawn}`.padStart(22),
      String(renewal.stat).padStart(9), String(renewal.statPerSecond).padStart(7),
      String(renewal.reads).padStart(9), String(renewal.sql).padStart(4), String(renewal.spawns).padStart(7),
      `${result.activityP95Ms}ms`.padStart(8), `${result.perChange.sql}/${result.perChange.spawns}`.padStart(15), `${result.traceP95Ms ?? "-"}ms`.padStart(9)
    ].join(" "));
  }
  console.log(failures.length ? `未达标：\n  ${failures.join("\n  ")}` : "全部达标");
}
if (ASSERT && failures.length) process.exitCode = 1;
