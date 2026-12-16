import assert from "node:assert/strict";
import { appendFile, mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { AntigravitySessions, parseAntigravityTrace } from "../src/adapters/antigravity/sessions.mjs";
import { CodexSessions } from "../src/adapters/codex/sessions.mjs";
import { createStatCache, watchFiles } from "../src/adapters/shared/sessions/file-watch.mjs";
import { createT3CodeQuotaService, resolveT3QuotaIdentity } from "../src/adapters/t3-code/quota.mjs";
import { createT3CodeThreads } from "../src/adapters/t3-code/renderer-threads.mjs";
import { T3CodeSessions } from "../src/adapters/t3-code/sessions.mjs";
import { readT3ProviderSettings } from "../src/adapters/t3-code/settings.mjs";
import { resolveT3CodeSkillTargets } from "../src/adapters/t3-code/skills.mjs";
import { containsSensitive, errorPayload, redactMessage } from "../src/commands/cli-errors.mjs";
import { querySqliteBatch } from "../src/sqlite.mjs";
import { generateCardRegistry } from "../scripts/generate-card-registry.mjs";
import { createTestBoard, tempDir } from "./helpers/board.mjs";
import { codexEvent, codexThreadId, createAntigravityDb, writeAntigravityTranscript, writeCodexIndex, writeCodexRollout } from "./helpers/session-fixtures.mjs";
import { createT3FixtureDb } from "./helpers/t3-fixture.mjs";

// Stage 2 终审剩余问题的回归测试（P0-01 / 02 / 05 / 06 / 07，P1-04 / 06 / 07 / 16 / 17 与卡片清单生成）。
// P1-11（注入器补扫）在 injector-rpc.test.mjs，P1-12（按需加载确认登记）在 rpc-bridge / settings-panel，
// P1-16（CLI 入口删不掉）在 skill-installer.test.mjs，与各自的测试夹具放在一起。

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const iso = (offset) => new Date(NOW + offset).toISOString();
const MiB = 1024 * 1024;
const companionPlan = (steps) => "```companion-plan\n" + JSON.stringify({ plan: steps }) + "\n```";
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const waitFor = async (check, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("等待条件超时");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

// ---- P0-02 T3：索引加载按库版本共享，指纹只在版本一致时写缓存 ----

test("P0-02 T3：旧版本的索引读取还没结束时改了标题，新版本另起读取；指纹不会把旧内容记在新版本名下", async (t) => {
  const dir = await tempDir(t, "s2f-t3-race-");
  const dbPath = join(dir, "statev2.sqlite");
  const ids = createT3FixtureDb(dbPath, { nowMs: NOW });
  let gate = null;
  let held = false;
  const source = new T3CodeSessions({
    dbPath, now: () => NOW,
    queryBatch: async (path, statements) => {
      // 读取当时的快照，然后（只有第一次）卡住不返回：模拟旧版本的读取还没完成。
      const rows = await querySqliteBatch(path, statements);
      if (gate && !held) { held = true; await gate.promise; }
      return rows;
    }
  });
  gate = deferred();
  const first = source.fingerprint([ids.mainId]);
  await waitFor(() => held);
  const db = new DatabaseSync(dbPath);
  try { db.prepare("UPDATE orchestration_v2_projection_threads SET title = ? WHERE thread_id = ?").run("改过的标题", ids.mainId); }
  finally { db.close(); }
  for (const path of [dbPath, `${dbPath}-wal`]) source.statCache.invalidate(path);
  const second = source.fingerprint([ids.mainId]);
  // 新版本不等旧读取：另起一次读取就能完成。
  const secondValue = await Promise.race([second, new Promise((resolve) => setTimeout(() => resolve("timeout"), 2000))]);
  gate.resolve();
  const firstValue = await first;
  assert.notEqual(secondValue, "timeout", "新库版本没有共享旧版本还在进行的读取");
  assert.notEqual(secondValue, firstValue, "标题变了，指纹跟着变");
  const truth = await new T3CodeSessions({ dbPath, now: () => NOW }).fingerprint([ids.mainId]);
  assert.equal(secondValue, truth, "新版本的指纹与全新实例一致");
  assert.equal(await source.fingerprint([ids.mainId]), truth, "缓存里没有旧内容冒充新版本");
  assert.equal((await source.thread(ids.mainId)).title, "改过的标题", "较晚完成的旧读取没有覆盖较新的索引缓存");
});

// ---- P0-06 Antigravity：分块增量、冷启动回溯到真实回合边界，没有 16 MiB 上限 ----

async function appendGeneric(path, { lines, bytesPerLine, callId = "c1", text = "y" }) {
  const handle = await open(path, "a");
  try {
    for (let index = 0; index < lines; index += 1) {
      const step = { step_index: 100 + index, source: "MODEL", type: "GENERIC", status: "DONE", created_at: iso(-30_000), tool_call_id: callId, content: `Created At: x\n${text.repeat(Math.ceil(bytesPerLine / text.length)).slice(0, bytesPerLine)}` };
      await handle.write(`${JSON.stringify(step)}\n`);
    }
  } finally { await handle.close(); }
}

test("P0-06 Antigravity：同一回合追加超过 16 MiB 的工具输出（含单行超过一块的巨行）后，已有实例与新实例都保留回合开头的 companion-plan", { timeout: 60_000 }, async (t) => {
  const dataDir = await tempDir(t, "s2f-agy-big-");
  const id = "6f6f6f6f-6f6f-4f6f-8f6f-6f6f6f6f6f6f";
  const store = createAntigravityDb(dataDir);
  t.after(() => store.close());
  store.put({ id, title: "超大回合", modifiedAt: NOW - 1000, status: 2 });
  const plan = companionPlan([{ step: "读代码", status: "completed" }, { step: "写实现", status: "in_progress" }]);
  const path = await writeAntigravityTranscript(dataDir, id, [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: iso(-60_000), content: "开始" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(-50_000), content: plan },
    { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(-40_000), tool_calls: [{ name: "run_command", id: "c1", args: {} }] }
  ]);
  const source = new AntigravitySessions({ dataDir, now: () => NOW });
  assert.equal((await source.plan(id))?.steps.length, 2);

  // 工具输出正文里出现 `"type":"USER_INPUT"` 字样（例如读到了别的 transcript）：不是回合边界。
  await appendGeneric(path, { lines: 9, bytesPerLine: 2 * MiB, text: "{\"type\":\"USER_INPUT\"} " });
  // 一行 5 MiB（比 4 MiB 的读取块还大）的工具输出。
  await appendGeneric(path, { lines: 1, bytesPerLine: 5 * MiB });
  assert.ok((await stat(path)).size > 16 * MiB + 5 * MiB);
  source.statCache.invalidate(path);
  assert.equal((await source.plan(id))?.steps.length, 2, "已有实例：从 offset 起分块增量推进，没有 16 MiB 上限");
  const fresh = new AntigravitySessions({ dataDir, now: () => NOW });
  const freshPlan = await fresh.plan(id);
  assert.equal(freshPlan?.steps.length, 2, "新实例：冷启动回溯到真实回合开头（> 16 MiB 之前），计划不丢");

  // 没做完的计划延续一个回合：下一个用户输入之后两个实例都还显示它（冷启动回溯到上一回合的开头，> 16 MiB 之前）。
  const userInput = (index, offset) => `${JSON.stringify({ step_index: index, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: iso(offset), content: "下一个问题" })}\n`;
  await appendFile(path, userInput(200, -20_000));
  source.statCache.invalidate(path);
  assert.equal((await source.plan(id))?.steps.length, 2, "已有实例：没做完的计划延续一个回合");
  assert.equal((await new AntigravitySessions({ dataDir, now: () => NOW }).plan(id))?.steps.length, 2, "新实例与已有实例一致");
  // 再一个回合之后过期；两个实例都一样。
  await appendFile(path, userInput(201, -10_000));
  source.statCache.invalidate(path);
  assert.equal(await source.plan(id), null, "已有实例：两个回合以前的计划不再显示");
  assert.equal(await new AntigravitySessions({ dataDir, now: () => NOW }).plan(id), null, "新实例：同样不再显示");
});

test("P0-06 Antigravity：最后一个用户输入还没写完整（末尾半行）时不算回合边界，上一回合的计划照常保留", async (t) => {
  const dataDir = await tempDir(t, "s2f-agy-partial-");
  const id = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
  const store = createAntigravityDb(dataDir);
  t.after(() => store.close());
  store.put({ id, title: "半行", modifiedAt: NOW - 1000, status: 2 });
  const path = await writeAntigravityTranscript(dataDir, id, [
    { type: "USER_INPUT", created_at: iso(-60_000), content: "开始" },
    { type: "PLANNER_RESPONSE", created_at: iso(-50_000), content: companionPlan([{ step: "一", status: "in_progress" }]) }
  ]);
  await appendGeneric(path, { lines: 1, bytesPerLine: 700 * 1024 });
  await appendFile(path, JSON.stringify({ type: "USER_INPUT", created_at: iso(-1000), content: "还没写完" }).slice(0, 40));
  const source = new AntigravitySessions({ dataDir, now: () => NOW });
  assert.equal((await source.plan(id))?.steps.length, 1);
});

// ---- P1-04 Antigravity：带调用 id、仍待返回的工具不被推算结束 ----

test("P1-04 Antigravity Trace：A、B 分两次模型步骤发起、只有 B 返回时，进行中的回合里 A 仍在运行，不补虚假的思考段", () => {
  const steps = [
    { type: "USER_INPUT", created_at: iso(-60_000), content: "开始" },
    { type: "PLANNER_RESPONSE", created_at: iso(-50_000), tool_calls: [{ name: "run_command", id: "call-a", args: {} }] },
    { type: "PLANNER_RESPONSE", created_at: iso(-45_000), tool_calls: [{ name: "run_command", id: "call-b", args: {} }] },
    { type: "GENERIC", created_at: iso(-40_000), tool_call_id: "call-b", content: "Created At: x\n" }
  ];
  const live = parseAntigravityTrace(steps, { live: { running: true, waiting: false, status: "running", updatedAt: NOW } });
  const turn = live.turns[0];
  const a = turn.segments.find((segment) => segment.invocationId === "call-a");
  const b = turn.segments.find((segment) => segment.invocationId === "call-b");
  assert.equal(a.end, null, "A 还没返回：不因为后面有 B 的模型段就推算结束");
  assert.equal(a.estimated, undefined);
  assert.ok(Number.isFinite(b.end), "B 按 tool_call_id 结束");
  assert.ok(!turn.segments.some((segment) => segment.kind === "think"), "有工具在运行时不补「思考中」段");
  // 回合已经结束（不在进行中）时照常收尾，A 不会永远挂着。
  const done = parseAntigravityTrace(steps, { live: { running: false, status: "idle", updatedAt: NOW } });
  assert.ok(done.turns[0].segments.every((segment) => Number.isFinite(segment.end)));
});

// ---- P0-07 T3：homePath 字段缺失与字段值无效严格区分 ----

test("P0-07 T3：显式配置 config.homePath 为 \"\" / null 时立即判无效（不看旧字段、不退回默认 Home、不启动 CLI）", async (t) => {
  const settings = await readT3ProviderSettings({ dataDir: "/nope", readFileImpl: async () => JSON.stringify({ providerInstances: {
    empty: { driver: "codex", usageAccess: "allowed", config: { homePath: "" }, homePath: "/srv/legacy" },
    nulled: { driver: "codex", usageAccess: "allowed", config: { homePath: null } },
    blank: { driver: "codex", usageAccess: "allowed", homePath: "   " },
    legacy: { driver: "codex", usageAccess: "allowed", config: {}, homePath: "/srv/legacy" },
    missing: { driver: "codex", usageAccess: "allowed" },
    claudeEmpty: { driver: "claudeAgent", config: { homePath: "" } }
  } }) });
  const homes = Object.fromEntries(settings.providers.map((provider) => [provider.id, provider.home]));
  assert.deepEqual(homes.empty, { kind: "invalid" }, "config.homePath 是空串：不去看旧的顶层 homePath");
  assert.deepEqual(homes.nulled, { kind: "invalid" });
  assert.deepEqual(homes.blank, { kind: "invalid" });
  assert.deepEqual(homes.legacy, { kind: "configured", value: "/srv/legacy" }, "config 里没有这个字段才看旧字段");
  assert.deepEqual(homes.missing, { kind: "default" });
  // 直接传 homePath（旧调用方）同样严格。
  assert.equal(resolveT3QuotaIdentity({ driver: "codex", usageAccess: "allowed", homePath: "" }, { env: {}, home: "/h" }).state, "unavailable");
  assert.equal(resolveT3QuotaIdentity({ driver: "codex", usageAccess: "allowed", homePath: null }, { env: {}, home: "/h" }).state, "unavailable");
  assert.equal(resolveT3QuotaIdentity({ driver: "codex", usageAccess: "allowed", home: { kind: "bogus" } }, { env: {}, home: "/h" }).state, "unavailable");

  const reads = [];
  const service = createT3CodeQuotaService({
    home: "/home/tester", env: { CODEX_HOME: "/home/tester/.codex-default" },
    readSettingsImpl: async () => settings,
    resolveCliImpl: () => "/usr/local/bin/codex",
    readImpl: async ({ env }) => { reads.push(env.CODEX_HOME); return { rateLimits: { primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: 1_800_000_000 } } }; }
  });
  t.after(() => service.dispose());
  const result = await service.methods.status({}, {});
  const states = Object.fromEntries(result.providers.flatMap(({ id, state }) => id.split("+").map((part) => [part, state])));
  assert.equal(states.empty, "unavailable");
  assert.equal(states.nulled, "unavailable");
  assert.equal(states.blank, "unavailable");
  assert.deepEqual(reads.sort(), [resolve("/home/tester/.codex-default"), resolve("/srv/legacy")].sort(), "只有能确认的 Home 才启动 CLI");

  // Skill 安装：Claude 实例的 Home 无效时跳过，不退回 ~/.claude。
  const targets = await resolveT3CodeSkillTargets({ home: "/h", env: {}, readProviders: async () => settings.providers.filter((provider) => provider.id === "claudeEmpty") });
  assert.equal(targets.length, 0);
  assert.match(targets.skipped[0].reason, /Home 无效/);
});

// ---- P0-01 残留 T3：侧栏折叠 / 目标行没渲染时用后台确认的复合键别名跳转 ----

test("P0-01 T3 reveal：裸线程 id 在侧栏里找不到时，用看板条目里后台确认的本机复合键别名直接导航，不退化为 missing", async () => {
  const pushed = [];
  const win = {
    location: { pathname: "/" },
    history: { state: { __TSR_index: 3 }, pushState(state, _title, url) { this.state = state; win.location.pathname = url; pushed.push(url); } },
    PopStateEvent: class extends Event { constructor(type, init = {}) { super(type); this.state = init.state; } },
    dispatchEvent() {}, addEventListener() {}, removeEventListener() {}, setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {}
  };
  // 侧栏折叠：一行都没有渲染。
  const document = {
    defaultView: win, title: "T3 Code", head: { append() {} }, documentElement: { append() {} },
    getElementById: () => null, createElement: () => ({}), querySelector: () => null, querySelectorAll: () => []
  };
  const threads = createT3CodeThreads({ document });
  const threadId = "thread-abc";
  assert.equal(threads.has(threadId), false);
  assert.equal(threads.has(`local-env:${threadId}`), false);
  assert.deepEqual(await threads.reveal(threadId), { ok: false, reason: "missing" }, "没有别名时仍不猜环境");
  assert.deepEqual(await threads.reveal(threadId, { aliases: ["remote-x:other-thread", `local-env:${threadId}`] }), { ok: true });
  assert.deepEqual(pushed, [`/threads/local-env/${threadId}`], "只用同一线程的别名，不拿别的线程的环境");
  assert.equal(threads.current().id, `local-env:${threadId}`);
  assert.equal(win.history.state.__TSR_index, 4, "走 Router 的 history 导航（无刷新）");
  threads.dispose();

  // 任务卡片把条目的全部别名交给宿主 reveal。
  const renderer = await readFile(new URL("../cards/tasks/renderer.mjs", import.meta.url), "utf8");
  assert.match(renderer, /threads\.reveal\(id, \{[\s\S]*?aliases: ids\.filter\(\(alias\) => alias !== id\)/);
});

// ---- P0-05 分级轮询：stat 失败也记调度时间并退避 ----

test("P0-05 分级轮询：持续 EACCES 的文件按指数退避检查，不霸占保底名额；最后一次成功的身份单独保留，恢复后据此判断变化", async () => {
  let clock = 0;
  const timers = new Set();
  const setTimer = (fn, ms) => { const timer = { fn, at: clock + ms }; timers.add(timer); return timer; };
  const clearTimer = (timer) => { timers.delete(timer); };
  const hot = ["/s/hot-1", "/s/hot-2", "/s/hot-3", "/s/hot-4", "/s/hot-5"];
  const warm = ["/s/warm-1", "/s/warm-2"];
  const cold = ["/s/cold-1", "/s/cold-2", "/s/cold-3"];
  const broken = "/s/cold-broken";
  const checks = new Map();
  let brokenMode = "ok";
  let brokenMtime = 1;
  const statCache = createStatCache({
    now: () => clock,
    statImpl: async (path) => {
      checks.set(path, (checks.get(path) ?? 0) + 1);
      if (path === broken && brokenMode === "fail") throw Object.assign(new Error("denied"), { code: "EACCES" });
      return { dev: 1, ino: 1, mtimeMs: hot.includes(path) ? clock : path === broken ? brokenMtime : 1, size: 1 };
    }
  });
  const dirty = [];
  const watcher = watchFiles({
    paths: [...hot, ...warm, ...cold, broken], statCache, now: () => clock, setTimer, clearTimer,
    classify: (path) => (hot.includes(path) ? "hot" : warm.includes(path) ? "warm" : "cold"),
    watchImpl: () => { throw new Error("no fs.watch"); }, onDirty: (paths) => dirty.push(...paths)
  });
  const runUntil = async (end) => {
    while (clock < end) {
      const next = [...timers].sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      timers.delete(next);
      clock = Math.max(clock, next.at);
      next.fn();
      for (let index = 0; index < 20; index += 1) await Promise.resolve();
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  // cold 文件在 hot 占满额度时靠保底名额（最长等待 20 秒）检查。
  await runUntil(30_000);
  assert.ok((checks.get(broken) ?? 0) >= 1, "先成功检查过，记下身份");
  brokenMode = "fail";
  const before = new Map(checks);
  await runUntil(90_000);
  const brokenChecks = (checks.get(broken) ?? 0) - (before.get(broken) ?? 0);
  assert.ok(brokenChecks <= 8, `持续失败的文件按退避检查（60 秒 ${brokenChecks} 次）`);
  assert.ok(brokenChecks >= 2, "退避期满还会再试");
  for (const path of warm) assert.ok((checks.get(path) ?? 0) - (before.get(path) ?? 0) >= 10, `${path} 没有被饿死`);
  for (const path of cold) assert.ok((checks.get(path) ?? 0) - (before.get(path) ?? 0) >= 2, `${path} 没有被饿死`);
  // 恢复：身份与最后一次成功的一样 → 不算变化；之后真的变了 → 报告变化。
  brokenMode = "ok";
  await runUntil(150_000);
  assert.ok(!dirty.includes(broken), "恢复后身份没变，不误报变化");
  brokenMtime = 2;
  await runUntil(210_000);
  assert.ok(dirty.includes(broken), "恢复后真正的变化照常报告");
  watcher.dispose();
});

// ---- P1-06 只有确认不存在才是空结果 ----

test("P1-06 Codex：会话记录 stat 遇到 EBUSY 时报读取失败（不是 missing），控制面沿用上一次可信快照与计划并标记 degraded", async (t) => {
  const codexHome = await tempDir(t, "s2f-codex-ebusy-");
  const created = NOW - 3_600_000;
  const id = codexThreadId(created, 7);
  const planText = companionPlan([{ step: "一", status: "completed" }, { step: "二", status: "in_progress" }]);
  const rollout = await writeCodexRollout(codexHome, id, [
    codexEvent(iso(-60_000), "task_started"),
    JSON.stringify({ timestamp: iso(-50_000), type: "response_item", payload: { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: planText }] } })
  ], { createdAt: created });
  await writeCodexIndex(codexHome, [{ id, title: "忙" }]);
  let busy = false;
  const statCache = createStatCache({ now: () => NOW, statImpl: async (path) => {
    if (busy && String(path) === rollout) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return stat(path);
  } });
  const source = new CodexSessions({ codexHome, now: () => NOW, statCache });
  const { controller } = createTestBoard(t, { dataDir: codexHome, source, hostId: "codex", capabilities: { sessionPlan: true } });
  await controller.mutate({ type: "add", threadId: id });
  const [before] = (await controller.list()).tasks;
  assert.equal(before.status, "running");
  assert.equal(before.plan?.steps.length, 2);
  busy = true;
  const entry = (await source.readMany([id])).get(id);
  assert.equal(entry.error?.code, "EBUSY", "EBUSY 不是「会话不存在」");
  assert.notEqual(entry.status?.status, "missing");
  const [during] = (await controller.list()).tasks;
  assert.equal(during.status, "running", "沿用上一次可信状态");
  assert.equal(during.plan?.steps.length, 2, "沿用上一次可信计划");
  assert.equal(during.degraded?.code, "EBUSY");
  assert.equal(await source.stamp(id), "x", "Trace 戳也不把读失败当成没有会话");
});

test("P1-06 Antigravity：transcript stat 遇到 EBUSY 时报读取失败，不把它当成「没有 transcript」清空计划", async (t) => {
  const dataDir = await tempDir(t, "s2f-agy-ebusy-");
  const id = "5b5b5b5b-5b5b-4b5b-8b5b-5b5b5b5b5b5b";
  const store = createAntigravityDb(dataDir);
  t.after(() => store.close());
  store.put({ id, title: "忙", modifiedAt: NOW - 1000, status: 2 });
  const transcript = await writeAntigravityTranscript(dataDir, id, [
    { type: "USER_INPUT", created_at: iso(-60_000), content: "开始" },
    { type: "PLANNER_RESPONSE", created_at: iso(-50_000), content: companionPlan([{ step: "一", status: "in_progress" }]) }
  ]);
  let busy = false;
  const statCache = createStatCache({ now: () => NOW, statImpl: async (path) => {
    if (busy && String(path) === transcript) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return stat(path);
  } });
  const source = new AntigravitySessions({ dataDir, now: () => NOW, statCache });
  assert.equal((await source.readMany([id])).get(id).plan?.steps.length, 1);
  busy = true;
  const entry = (await source.readMany([id])).get(id);
  const code = entry.error?.code ?? entry.planError?.code;
  assert.equal(code, "EBUSY", "读失败如实上报（error / planError）");
  assert.ok(entry.error || entry.plan === null);
  busy = false;
  assert.equal((await source.readMany([id])).get(id).plan?.steps.length, 1, "失败没有把「没有 transcript」记进缓存");
});

test("P1-06 T3：计划表缺列（结构不兼容）报 planError，控制面沿用上一次计划；整张计划表不存在才是确认没有计划", async (t) => {
  const dir = await tempDir(t, "s2f-t3-plans-");
  const dbPath = join(dir, "statev2.sqlite");
  const ids = createT3FixtureDb(dbPath, { nowMs: NOW });
  const source = new T3CodeSessions({ dbPath, now: () => NOW });
  const { controller } = createTestBoard(t, { dataDir: dir, source, hostId: "t3-code", capabilities: { sessionPlan: true } });
  await controller.mutate({ type: "add", threadId: ids.mainId });
  const [before] = (await controller.list()).tasks;
  assert.equal(before.plan?.steps.length, 3);

  const db = new DatabaseSync(dbPath);
  db.exec(`ALTER TABLE orchestration_v2_projection_plans RENAME TO plans_old;
    CREATE TABLE orchestration_v2_projection_plans (plan_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, kind TEXT, status TEXT);
    INSERT INTO orchestration_v2_projection_plans SELECT plan_id, thread_id, run_id, kind, status FROM plans_old;
    DROP TABLE plans_old;`);
  db.close();
  for (const path of [dbPath, `${dbPath}-wal`]) source.statCache.invalidate(path);
  const entry = (await source.readMany([ids.mainId])).get(ids.mainId);
  assert.equal(entry.plan, null);
  assert.deepEqual(entry.planError, { code: "PLAN_SCHEMA_INCOMPATIBLE", retryable: false });
  assert.ok(entry.status.status !== "missing", "状态照常读出");
  const [during] = (await controller.list()).tasks;
  assert.equal(during.plan?.steps.length, 3, "沿用上一次可信计划");
  assert.equal(during.degraded?.code, "PLAN_UNAVAILABLE");

  const again = new DatabaseSync(dbPath);
  again.exec("DROP TABLE orchestration_v2_projection_plans");
  again.close();
  for (const path of [dbPath, `${dbPath}-wal`]) source.statCache.invalidate(path);
  const absent = (await source.readMany([ids.mainId])).get(ids.mainId);
  assert.equal(absent.plan, null);
  assert.equal(absent.planError, undefined, "没有计划表的 T3 版本：确认没有计划");
});

// ---- P1-07 Codex：分页前排除已归档，统一用户会话资格 ----

test("P1-07 Codex list：已归档会话不出现在正常列表；终端 / 子代理会话按与自动发现同一资格排除；控制面 sessions 没有重复", async (t) => {
  const codexHome = await tempDir(t, "s2f-codex-list-");
  const created = NOW - 3_600_000;
  const meta = (id, payload) => JSON.stringify({ timestamp: iso(-70_000), type: "session_meta", payload: { id, ...payload } });
  const desktop = { source: "vscode", originator: "Codex Desktop", thread_source: "user" };
  const live = codexThreadId(created, 1);
  const archived = codexThreadId(created, 2);
  const terminal = codexThreadId(created, 3);
  const live2 = codexThreadId(created, 4);
  for (const [id, payload] of [[live, desktop], [terminal, { source: "cli", originator: "codex-tui", thread_source: "user" }], [live2, desktop]]) {
    await writeCodexRollout(codexHome, id, [meta(id, payload), codexEvent(iso(-60_000), "task_started")], { createdAt: created });
  }
  const archiveDir = join(codexHome, "archived_sessions");
  await mkdir(archiveDir, { recursive: true });
  await writeFile(join(archiveDir, `rollout-2026-12-15T10-00-00-${archived}.jsonl`), `${meta(archived, desktop)}\n`);
  await writeCodexIndex(codexHome, [{ id: live, title: "进行中" }, { id: archived, title: "已归档" }, { id: terminal, title: "终端里的" }, { id: live2, title: "另一个" }]);
  const source = new CodexSessions({ codexHome, now: () => NOW });
  const collect = async (archivedFlag) => {
    const ids = [];
    let cursor = null;
    do {
      const page = await source.list({ cursor, limit: 1, archived: archivedFlag });
      ids.push(...page.sessions.map((session) => session.threadId));
      cursor = page.nextCursor;
    } while (cursor !== null);
    return ids;
  };
  const normal = await collect(false);
  const archivedList = await collect(true);
  assert.deepEqual(normal.sort(), [live, live2].sort(), "正常列表不含已归档与终端会话");
  assert.deepEqual(archivedList, [archived]);
  assert.equal(normal.filter((id) => archivedList.includes(id)).length, 0, "同一 id 不会同时出现在两个列表里");
  const { controller } = createTestBoard(t, { dataDir: codexHome, source, hostId: "codex" });
  const listed = await controller.sessions({ limit: 50 });
  assert.deepEqual(listed.sessions.map((session) => session.threadId).sort(), [live, live2].sort());
  assert.equal(new Set(listed.sessions.map((session) => session.threadId)).size, listed.sessions.length);
});

// ---- P1-17 CLI 错误输出 ----

test("P1-17 CLI 错误：外部异常一律用固定安全模板；中文紧挨、方括号与引号里的 Windows 路径都识别；候选项名字有路径时整个字段隐藏", () => {
  const leaks = ["Foo", "Bar", "Program", "Files", "secret", "name.txt"];
  const messages = [
    "看/Users/Foo Bar/secret/name.txt的问题",
    "读取 [C:\\Program Files\\Foo Bar\\name.txt] 失败",
    "打开（C:\\Users\\Foo Bar\\secret\\name.txt）失败",
    "读取 C:\\Users\\Foo Bar\\secret\\name.txt 失败"
  ];
  for (const message of messages) {
    assert.equal(containsSensitive(message), true, message);
    const payload = errorPayload(Object.assign(new Error(message), { code: "NOT_FOUND" }));
    for (const word of leaks) assert.ok(!payload.message.includes(word), `${payload.message} 泄露 ${word}`);
    const redacted = redactMessage(message);
    for (const word of leaks) assert.ok(!redacted.includes(word), `redactMessage：${redacted} 泄露 ${word}`);
  }
  // 外部异常（包着底层原因、带系统调用 / 路径字段）：即使消息看起来无害也不原样输出。
  const external = Object.assign(new Error("看起来无害的底层消息"), { code: "FILE_LOCKED", cause: new Error("x") });
  assert.equal(errorPayload(external).message, "文件正被其他进程写入，请稍后重试");
  const system = Object.assign(new Error("open failed"), { code: "BOARD_CORRUPT", syscall: "open", errno: -13 });
  assert.match(errorPayload(system).message, /^看板文件已损坏/);
  // 我们自己写的、无路径的消息照常输出。
  assert.equal(errorPayload(Object.assign(new Error("颜色必须是 0–7，进度 1/2"), { code: "INVALID_ARGUMENT" })).message, "颜色必须是 0–7，进度 1/2");
  assert.equal(containsSensitive("and/or 选项"), false);
  const ambiguous = errorPayload(Object.assign(new Error("匹配到 3 个任务"), { code: "AMBIGUOUS_TASK", candidates: [
    { threadId: "t1", name: "看/Users/Foo Bar/secret 的问题" },
    { threadId: "t2", name: "[C:\\Program Files\\x y] 问题" },
    { threadId: "t3", name: "  普通   名字 " }
  ] }));
  assert.deepEqual(ambiguous.candidates, [{ threadId: "t1", name: "<redacted>" }, { threadId: "t2", name: "<redacted>" }, { threadId: "t3", name: "普通 名字" }]);
});

// ---- 卡片清单生成：titles / hasSettings 与运行时 manifest 一致 ----

test("卡片清单生成：manifest 的 titles 与 hasSettings 透传进生成的 card-registry", async (t) => {
  const root = await tempDir(t, "s2f-registry-");
  const cardsDir = join(root, "cards");
  const outDir = join(root, "out");
  await mkdir(join(cardsDir, "alpha"), { recursive: true });
  await mkdir(outDir, { recursive: true });
  await writeFile(join(cardsDir, "alpha", "manifest.json"), JSON.stringify({
    id: "alpha", title: "阿尔法", titles: { en: "Alpha" }, hasSettings: true, version: 1, defaultEnabled: false, defaultOrder: 10,
    layout: { height: "content", minHeight: 0, scroll: "inner" }, lifecycle: { hidden: "retain", start: "first-visible" },
    state: { scope: "target", version: 1 }, capabilities: []
  }));
  await writeFile(join(cardsDir, "alpha", "renderer.mjs"), "export function mount() { return {}; }\n");
  await generateCardRegistry({ cardsDir, outDir });
  const generated = await readFile(join(outDir, "card-registry.mjs"), "utf8");
  assert.match(generated, /"titles": \{\s*"en": "Alpha"\s*\}/);
  assert.match(generated, /"hasSettings": true/);
});

test("P0-02 T3：作为 watch 基线的指纹（reuse）在库已变化时返回一个不会与真实指纹相等的标记，不拿新内容冒充旧视图", async (t) => {
  const dir = await tempDir(t, "s2f-t3-reuse-");
  const dbPath = join(dir, "statev2.sqlite");
  const ids = createT3FixtureDb(dbPath, { nowMs: NOW });
  const source = new T3CodeSessions({ dbPath, now: () => NOW });
  const baseline = await new T3CodeSessions({ dbPath, now: () => NOW }).fingerprint([ids.mainId]);
  await source.readMany([ids.mainId]);
  // 指纹缓存还没有这一版（缓存命中时返回的就是这一版对应的值，本来就正确）。
  // readMany 之后库变了（stat 缓存里还是读取前的身份）。
  const db = new DatabaseSync(dbPath);
  try { db.prepare("UPDATE orchestration_v2_projection_threads SET title = ? WHERE thread_id = ?").run("读完之后改的", ids.mainId); }
  finally { db.close(); }
  // reuse 复用的是读取前缓存里的身份（旧版本），索引按当前库读到的是新版本：两者对不上。
  const stale = await source.fingerprint([ids.mainId], { reuse: true });
  const current = await source.fingerprint([ids.mainId]);
  assert.match(stale, /^stale:/, "基线标记为过期");
  assert.notEqual(stale, current, "基线不会等于新内容的指纹，watch 复核时立即发现变化");
  assert.notEqual(current, baseline);
});
