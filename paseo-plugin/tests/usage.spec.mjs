// 伴侣侧栏「额度」：Paseo 额度（providers.listUsage）与本机 Codex（cards/usage，经共享核心）合并、兜底、
// 单飞读取、生命周期与脱敏。每条 CR 回归都能在修复前复现原问题。
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCodexUsageService } from "@agent-companion/companion-core/server";
import contribute from "../index.server.ts";
import { createCoreLoader } from "../server/core-loader.ts";
import { AUTO_REFRESH_COOLDOWN_MS, fromCodexSnapshot, fromPaseoProvider, fromPaseoProviders, LOCAL_CODEX_KEY, mergeUsage, UsageHub, windowLabel } from "../server/usage.ts";
import { countNotFetched, createCliUsageRefresher, execTarget, paseoCliCommand, UsageCliError } from "../server/usage-cli.ts";
import { usageCardData } from "../client/usage-card-data.ts";
import { DEFAULT_SETTINGS, usageRpc } from "../shared/contracts.ts";
import {
  compactWindowLabel,
  duplicateNames,
  formatBalanceText,
  formatDuration,
  formatShortDuration,
  isDisplayableProvider,
  remainingPct,
  resetInMs,
  shortenAccount,
  splitAccountName,
  usageLevel,
} from "../client/usage-format.ts";

const NOW = Date.parse("2026-12-04T08:00:00.000Z");
const SECRET = "Authorization: Bearer SYNTHETIC_TEST_VALUE";

const paseoCodex = {
  providerId: "codex",
  displayName: "Codex",
  status: "available",
  planLabel: "Pro",
  windows: [{ id: "5h", label: "5h", usedPct: 40, resetsAt: "2026-12-04T10:00:00.000Z" }],
};
const paseoClaude = {
  providerId: "claude",
  displayName: "Claude",
  status: "available",
  planLabel: "Max",
  windows: [{ id: "week", label: "Weekly", remainingPct: 70, resetsAt: null, tone: "ok" }],
  balances: [{ id: "extra", label: "Extra usage", remaining: 12.5, limit: 50, unit: "usd" }],
};
const codexSnapshot = {
  ok: true,
  fetchedAt: NOW,
  plan: "Plus",
  limits: [
    { id: "codex:primary", scope: null, windowMinutes: 300, usedPercent: 20, resetsAt: NOW / 1000 + 3600 },
    { id: "codex:secondary", scope: null, windowMinutes: 10080, usedPercent: 55, resetsAt: NOW / 1000 + 86400 },
  ],
  credits: null,
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function fakeCodexService(impl) {
  const calls = [];
  const service = {
    disposed: 0,
    methods: {
      status: async (params, context) => {
        calls.push({ params, signal: context.signal });
        return impl(params, context);
      },
    },
    dispose() {
      service.disposed += 1;
    },
  };
  return { calls, service };
}

/** 假的命令行刷新器：probe 返回 not_fetched 个数；refresh 可挂起（gate）或失败。 */
function fakeRefresher({ missing = 1, gate = null, fail = null, onRefresh = null } = {}) {
  const calls = { probe: 0, refresh: 0, signals: [] };
  return {
    calls,
    probe: async (signal) => {
      calls.probe += 1;
      calls.signals.push(signal);
      if (fail === "probe") throw new Error(`boom ${SECRET}`);
      return typeof missing === "function" ? missing() : missing;
    },
    refresh: async (signal) => {
      calls.refresh += 1;
      calls.signals.push(signal);
      if (gate) await gate.promise;
      if (fail === "refresh") throw new UsageCliError("CLI_FAILED");
      onRefresh?.();
    },
  };
}

/** 真实的 cards/usage 服务（经共享核心），readImpl 换成脚本：不会启动真的 codex。 */
function realService({ read, now }) {
  const reads = [];
  const service = createCodexUsageService({
    resolveCliImpl: () => "/fake/codex",
    readImpl: (options) => {
      reads.push(options);
      return read(reads.length, options);
    },
    now,
  });
  return { service, reads };
}

const rateLimits = (usedPercent, extra = {}) => ({
  rateLimits: { limitId: "codex", primary: { usedPercent, windowDurationMins: 300, resetsAt: NOW / 1000 + 600 }, planType: "pro" },
  ...extra,
});

function fakeServer(values = { ...DEFAULT_SETTINGS }) {
  const handlers = new Map();
  const context = {
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "1", values }),
      subscribe: () => () => {},
    }),
    addHook: () => () => {},
    handle: (contract, handler) => handlers.set(contract.name, handler),
    notifications: { send: async () => ({ status: "sent" }) },
  };
  return { handlers, context };
}

// ── 基本合并 ────────────────────────────────────────────────────────────────

test("额度合并：Paseo 已有 Codex 额度时不启动本机读取，按 Paseo 顺序显示", async () => {
  let loaded = 0;
  const hub = new UsageHub({ loadCodex: async () => (loaded++, fakeCodexService(() => codexSnapshot).service), now: () => NOW });
  const result = await hub.read({}, async () => ({ providers: [paseoClaude, paseoCodex] }));
  assert.equal(loaded, 0, "不加载共享核心，不启动 codex app-server");
  assert.equal(result.paseo, "ok");
  assert.equal(result.codex, "skipped");
  assert.deepEqual(result.providers.map((provider) => [provider.key, provider.source]), [["paseo:claude:0", "paseo"], ["paseo:codex:0", "paseo"]]);
  const claude = result.providers[0];
  assert.deepEqual(claude.windows[0], { id: "week", label: "Weekly", usedPct: 30, resetsAt: null, tone: "ok" }, "只有 remainingPct 时换算出已用");
  assert.deepEqual(claude.balances, [{ id: "extra", label: "Extra usage", text: "$12.50 / $50.00", tone: null }]);
  assert.doesNotThrow(() => usageRpc.output.parse(result));
});

test("额度兜底：Paseo 没开额度（抛错）、旧宿主没有 listUsage 时用本机 Codex", async () => {
  const codex = fakeCodexService(() => codexSnapshot);
  const hub = new UsageHub({ loadCodex: async () => codex.service, now: () => NOW });
  const disabled = await hub.read({}, async () => {
    throw new Error("usage is disabled");
  });
  assert.equal(disabled.paseo, "unavailable");
  assert.equal(disabled.codex, "ok");
  assert.deepEqual(disabled.providers.map((provider) => [provider.key, provider.plan]), [[LOCAL_CODEX_KEY, "Plus"]]);
  assert.deepEqual(disabled.providers[0].windows.map((item) => [item.label, item.usedPct, item.resetsAt]), [
    ["5h", 20, new Date(NOW + 3600_000).toISOString()],
    ["7d", 55, new Date(NOW + 86400_000).toISOString()],
  ]);
  const legacy = await hub.read({}, null);
  assert.equal(legacy.paseo, "unavailable");
  assert.equal(legacy.providers.length, 1);
});

// ── P1-01 凭证与上游原文 ────────────────────────────────────────────────────

test("P1-01 回归：上游错误里的凭证不进 RPC 输出，也不进插件日志", async () => {
  const logs = [];
  const log = (line) => logs.push(line);
  const clean = (value) => {
    const text = JSON.stringify(value);
    assert.equal(text.includes("SYNTHETIC_TEST_VALUE"), false, text);
    assert.equal(text.includes("Bearer"), false, text);
  };

  // Paseo 某个账号报错，error 里带着 Authorization 头。
  const fromPaseo = await new UsageHub({ loadCodex: async () => fakeCodexService(() => codexSnapshot).service, log }).read({}, async () => ({
    providers: [{ providerId: "grok", displayName: "Grok", status: "error", planLabel: null, windows: [], error: `401 ${SECRET}` }],
  }));
  clean(fromPaseo);
  assert.equal(fromPaseo.providers[0].error, "账号未登录或授权已过期", "只给固定文案的错误类别");

  // listUsage 直接抛出带凭证的错误。
  await new UsageHub({ loadCodex: async () => fakeCodexService(() => codexSnapshot).service, log }).read({}, async () => {
    throw new Error(`request failed: ${SECRET}`);
  });

  // 本机读取抛出带凭证的错误、或快照里带着它。
  const thrown = await new UsageHub({
    loadCodex: async () =>
      fakeCodexService(() => {
        throw new Error(`codex app-server 提前退出：${SECRET}`);
      }).service,
    log,
  }).read({}, null);
  clean(thrown);
  const snapshot = await new UsageHub({
    loadCodex: async () => fakeCodexService(() => ({ ok: false, fetchedAt: NOW, code: "X", error: `stderr ${SECRET} /Users/me/.codex/auth.json` })).service,
    log,
  }).read({}, null);
  clean(snapshot);
  assert.equal(JSON.stringify(snapshot).includes("auth.json"), false);
  assert.equal(snapshot.providers[0].error, "读取本机 Codex 额度失败");

  assert.ok(logs.length >= 2, "确实写了日志");
  for (const line of logs) {
    assert.equal(line.includes("SYNTHETIC_TEST_VALUE"), false, line);
    assert.equal(line.includes("Bearer"), false, line);
  }
});

// ── P1-02 刷新失败仍显示「刚刚更新」 ────────────────────────────────────────

test("P1-02 回归：真实服务先成功、再刷新失败时，标明过期、给出原因，dataAt 仍是上次成功的时间", async () => {
  let now = NOW;
  const { service } = realService({
    now: () => now,
    read: (count) => (count === 1 ? Promise.resolve(rateLimits(10)) : Promise.reject(Object.assign(new Error(`boom ${SECRET}`), { code: "X" }))),
  });
  const hub = new UsageHub({ loadCodex: async () => service, now: () => now });
  const first = await hub.read({}, null);
  assert.equal(first.providers[0].stale, false);
  assert.equal(first.dataAt, new Date(NOW).toISOString());

  now += 6 * 60_000; // 过了 5 分钟缓存，下一次真正去读，这次失败。
  const failed = await hub.read({}, null);
  const codex = failed.providers[0];
  assert.equal(codex.status, "available", "保留上次的数据");
  assert.equal(codex.windows[0].usedPct, 10);
  assert.equal(codex.stale, true, "标明是旧数据");
  assert.equal(codex.error, "读取本机 Codex 额度失败");
  assert.equal(codex.fetchedAt, new Date(NOW).toISOString(), "采样时间是上次成功的时间");
  assert.equal(failed.dataAt, new Date(NOW).toISOString(), "卡片标题按 dataAt 显示 6 分钟前，而不是「刚刚」");
  assert.equal(failed.fetchedAt, new Date(now).toISOString());
  assert.equal(JSON.stringify(failed).includes("SYNTHETIC_TEST_VALUE"), false);
});

// ── P1-03 慢速手动刷新被普通续查提前「完成」 ────────────────────────────────

test("P1-03 回归：手动刷新超过等待时间回 pending 后，普通续查与并发刷新都等同一次读取，不拿旧缓存冒充结果", async () => {
  let now = NOW;
  const slow = deferred();
  const { service, reads } = realService({ now: () => now, read: (count) => (count === 1 ? Promise.resolve(rateLimits(10)) : slow.promise) });
  const hub = new UsageHub({ loadCodex: async () => service, codexWaitMs: 20, now: () => now });
  assert.equal((await hub.read({}, null)).providers[0].windows[0].usedPct, 10);

  now += 70_000; // 缓存 70 秒：手动刷新可以重读，普通读取仍在 5 分钟有效期内。
  const forced = await hub.read({ force: true }, null);
  assert.equal(forced.codex, "pending");
  assert.equal(reads.length, 2, "手动刷新启动了新的读取");

  // 客户端 4 秒后以 force: false 续查：修复前直接返回 70 秒前的旧缓存（codex: "ok"、10%）。
  now += 4_000;
  const poll = await hub.read({}, null);
  assert.equal(poll.codex, "pending", "仍在等同一次刷新");
  const concurrent = await hub.read({ force: true }, null);
  assert.equal(concurrent.codex, "pending");
  assert.equal(reads.length, 2, "并发的手动刷新没有再启动一次 app-server");

  slow.resolve(rateLimits(80));
  await settle();
  const done = await hub.read({}, null);
  assert.equal(done.codex, "ok");
  assert.equal(done.providers[0].windows[0].usedPct, 80, "拿到的是这次刷新的结果");
});

// ── P1-04 红果运行时拖住额度 RPC ────────────────────────────────────────────

test("P1-04 回归：加载共享核心不等红果运行时；红果运行时只在红果路径上准备", async () => {
  let ensureCalls = 0;
  const never = new Promise(() => {});
  const fakeCore = {
    ensureHongguoRuntime: () => (ensureCalls++, never),
    setHongguoRuntimeDir() {},
    createCodexUsageService: () => fakeCodexService(() => codexSnapshot).service,
  };
  const loader = createCoreLoader({ importCore: async () => fakeCore });
  const loaded = await loader.loadCore();
  assert.equal(loaded, fakeCore);
  assert.equal(ensureCalls, 0, "修复前 loadCore 会先等运行时（跨进程锁最长 60 秒）");

  // 额度兜底用 loadCore：立即拿到结果。
  const hub = new UsageHub({ loadCodex: async () => (await loader.loadCore()).createCodexUsageService(), now: () => NOW });
  const result = await hub.read({}, null);
  assert.equal(result.codex, "ok");

  // 红果路径才准备运行时（这里永远不完成）。
  void loader.prepareHongguo();
  await settle();
  assert.equal(ensureCalls, 1);
});

test("P1-04 回归：额度的等待预算覆盖共享核心加载，慢加载也在预算内回 pending", async () => {
  const hub = new UsageHub({ loadCodex: () => new Promise(() => {}), codexWaitMs: 30, now: () => NOW });
  const started = Date.now();
  const result = await hub.read({}, null);
  assert.equal(result.codex, "pending");
  assert.ok(Date.now() - started < 1_000, "没有等加载完成");
});

// ── P1-05 插件停止后仍启动 app-server ───────────────────────────────────────

test("P1-05 回归：插件停止后，已受理请求不再启动本机读取；之后的请求直接拒绝", async () => {
  const list = deferred();
  const codex = fakeCodexService(() => codexSnapshot);
  let loads = 0;
  const hub = new UsageHub({ loadCodex: async () => (loads++, codex.service), now: () => NOW });
  const reading = hub.read({}, () => list.promise);
  await settle();
  hub.dispose();
  list.resolve({ providers: [] });
  await assert.rejects(reading, { code: "RPC_UNAVAILABLE" });
  assert.equal(loads, 0, "停止后不再加载服务");
  assert.equal(codex.calls.length, 0, "不会启动 codex app-server");
  await assert.rejects(hub.read({}, null), { code: "RPC_UNAVAILABLE" });
});

test("P1-05 回归：停止时正在运行的读取收到生命周期信号，真实服务结束子进程且不再启动新的", async () => {
  const signals = [];
  const { service } = realService({
    now: () => NOW,
    read: (_count, options) => {
      signals.push(options.signal);
      return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    },
  });
  const hub = new UsageHub({ loadCodex: async () => service, codexWaitMs: 20, now: () => NOW });
  assert.equal((await hub.read({}, null)).codex, "pending");
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, false);
  hub.dispose();
  assert.equal(signals[0].aborted, true, "生命周期信号传到了实际的读取（子进程）");
  // 服务本身也已结束：直接调它不会再启动读取。
  await service.methods.status({ force: true }, {});
  assert.equal(signals.length, 1);
});

test("P1-05 回归：插件入口停止后 companion.usage 拒绝请求", async () => {
  const { handlers, context } = fakeServer();
  const stop = contribute(context);
  await stop();
  await assert.rejects(handlers.get("companion.usage")({}, { paseo: { providers: { listUsage: async () => ({ providers: [paseoCodex] }) } } }), { code: "RPC_UNAVAILABLE" });
});

// ── P1-06 多账号 ────────────────────────────────────────────────────────────

test("P1-06 回归：同一 provider 的多个账号各有独立 key；本机兜底单列，从不删掉 Paseo 的账号行", async () => {
  const twoOk = await new UsageHub({ loadCodex: async () => fakeCodexService(() => codexSnapshot).service }).read({}, async () => ({
    providers: [paseoCodex, { ...paseoCodex, planLabel: "Plus" }],
  }));
  const keys = twoOk.providers.map((provider) => provider.key);
  assert.deepEqual(keys, ["paseo:codex:0", "paseo:codex:1"]);
  assert.equal(new Set(keys).size, keys.length);

  const twoFailed = await new UsageHub({ loadCodex: async () => fakeCodexService(() => codexSnapshot).service }).read({}, async () => ({
    providers: [
      { ...paseoCodex, status: "error", windows: [], error: "401" },
      { ...paseoCodex, status: "error", windows: [], error: "timeout" },
    ],
  }));
  assert.deepEqual(
    twoFailed.providers.map((provider) => [provider.key, provider.status, provider.error]),
    [
      ["paseo:codex:0", "error", "账号未登录或授权已过期"],
      ["paseo:codex:1", "error", "读取超时"],
      [LOCAL_CODEX_KEY, "available", null],
    ],
    "修复前两行 Paseo 账号被本机结果替换成一行",
  );
});

// ── P1-07 已达限额 ──────────────────────────────────────────────────────────

test("P1-07 回归：Codex 已禁止继续使用时 limitReached 带进 RPC，窗口百分比保留", async () => {
  const { service } = realService({ now: () => NOW, read: () => Promise.resolve(rateLimits(5, { ordinaryUsageAllowed: false })) });
  const result = await new UsageHub({ loadCodex: async () => service, now: () => NOW }).read({}, null);
  assert.equal(result.providers[0].limitReached, true);
  assert.equal(result.providers[0].windows[0].usedPct, 5);
  assert.doesNotThrow(() => usageRpc.output.parse(result));
  assert.equal(fromCodexSnapshot(codexSnapshot).limitReached, false);
});

// ── P2 ─────────────────────────────────────────────────────────────────────

test("P2-01 回归：Paseo 读取慢时多个面板共用一次请求；超时后迟到的成功结果供下一次使用", async () => {
  const first = deferred();
  const second = deferred();
  const calls = [];
  const list = () => {
    calls.push(1);
    return calls.length === 1 ? first.promise : second.promise;
  };
  const hub = new UsageHub({ loadCodex: async () => fakeCodexService(() => ({ ok: false, code: "CODEX_CLI_NOT_FOUND" })).service, paseoTimeoutMs: 20, now: () => NOW });
  const [a, b] = await Promise.all([hub.read({}, list), hub.read({}, list)]);
  assert.equal(calls.length, 1, "两个面板只请求一次");
  assert.equal(a.paseo, "unavailable");
  assert.equal(b.paseo, "unavailable");

  first.resolve({ providers: [paseoClaude] }); // 超时之后才到。
  await settle();
  const next = await hub.read({}, list); // 新的请求又超时了：用刚才迟到的结果。
  assert.equal(calls.length, 2);
  assert.equal(next.paseo, "ok");
  assert.deepEqual(next.providers.map((provider) => provider.id), ["claude"]);
  second.resolve({ providers: [] });
});

test("P2-03 回归：Paseo 的 Codex 只有窗口名称、没有百分比时仍用本机兜底；0% 与零余额算有效值", async () => {
  const run = async (provider) => {
    const codex = fakeCodexService(() => codexSnapshot);
    const result = await new UsageHub({ loadCodex: async () => codex.service, now: () => NOW }).read({}, async () => ({ providers: [provider] }));
    return { result, localReads: codex.calls.length };
  };
  const namesOnly = await run({ ...paseoCodex, windows: [{ id: "5h", label: "5h" }] });
  assert.equal(namesOnly.localReads, 1, "修复前只有名称也会挡住兜底");
  assert.ok(namesOnly.result.providers.some((provider) => provider.key === LOCAL_CODEX_KEY));
  assert.equal((await run({ ...paseoCodex, windows: [{ id: "5h", label: "5h", usedPct: 0 }] })).localReads, 0, "0% 是有效值");
  assert.equal((await run({ ...paseoCodex, windows: [], balances: [{ id: "c", label: "Credits", remaining: 0, unit: "credits" }] })).localReads, 0, "零余额是有效值");
});

test("P2-04 回归：越界的重置 / 采样时间只置空该字段，不让整张卡读取失败", () => {
  const provider = fromCodexSnapshot({ ...codexSnapshot, fetchedAt: 1e20, limits: [{ id: "x", scope: null, windowMinutes: 300, usedPercent: 10, resetsAt: 1e15 }] });
  assert.equal(provider.windows[0].resetsAt, null);
  assert.equal(provider.windows[0].usedPct, 10);
  assert.equal(provider.fetchedAt, null);
  const merged = mergeUsage({ status: "unavailable" }, { status: "ok", snapshot: { ...codexSnapshot, limits: [{ id: "x", scope: null, windowMinutes: 300, usedPercent: 10, resetsAt: 1e15 }] } }, () => NOW);
  assert.doesNotThrow(() => usageRpc.output.parse(merged));
});

// ── 其它 ───────────────────────────────────────────────────────────────────

test("额度兜底复用 cards/usage 的真实服务：5 分钟缓存、force 至少间隔 1 分钟才重读", async () => {
  let now = NOW;
  const { service, reads } = realService({ now: () => now, read: (count) => Promise.resolve(rateLimits(10 * count)) });
  const hub = new UsageHub({ loadCodex: async () => service, now: () => now });
  const first = await hub.read({}, null);
  assert.equal(first.providers[0].windows[0].usedPct, 10);
  assert.equal(first.providers[0].plan, "Pro");
  now += 30_000;
  await hub.read({ force: true }, null);
  assert.equal(reads.length, 1, "1 分钟内的手动刷新用缓存");
  now += 40_000;
  assert.equal((await hub.read({ force: true }, null)).providers[0].windows[0].usedPct, 20);
  now += 4 * 60_000;
  await hub.read({}, null);
  assert.equal(reads.length, 2, "5 分钟内不重读");
  now += 2 * 60_000;
  await hub.read({}, null);
  assert.equal(reads.length, 3);
});

test("额度脱敏：没有 Codex 命令行时不显示 Codex 行；共享核心加载失败给友好说明；没开启也没数据的 provider 不显示", async () => {
  const missing = await new UsageHub({ loadCodex: async () => fakeCodexService(() => ({ ok: false, fetchedAt: NOW, code: "CODEX_CLI_NOT_FOUND" })).service }).read({}, null);
  assert.equal(missing.codex, "unavailable");
  assert.deepEqual(missing.providers, []);
  const coreBroken = await new UsageHub({
    loadCodex: async () => {
      throw new Error("Cannot find module /tmp/x");
    },
  }).read({}, null);
  assert.equal(coreBroken.codex, "error");
  assert.equal(coreBroken.providers[0].error, "共享核心加载失败，无法读取本机 Codex 额度");
  assert.equal(fromPaseoProvider({ providerId: "kimi", displayName: "Kimi", status: "unavailable", planLabel: null, windows: [] }), null);
  assert.equal(fromPaseoProviders([{ providerId: "kimi", displayName: "Kimi", status: "unavailable", planLabel: null, windows: [] }]).length, 0);
  assert.equal(windowLabel(300), "5h");
  assert.equal(windowLabel(10080), "7d");
  assert.equal(windowLabel(90), "90m");
});

test("companion.usage 后台入口：用 handler 上下文里的 paseo.providers.listUsage；额度关闭时拒绝", async () => {
  const on = fakeServer();
  const refresher = fakeRefresher({ missing: 0 });
  const stop = contribute(on.context, { usageRefresher: refresher });
  let listed = 0;
  const result = await on.handlers.get("companion.usage")({}, { paseo: { providers: { listUsage: async () => (listed++, { providers: [paseoCodex] }) } } });
  assert.equal(listed, 1);
  assert.equal(refresher.calls.probe, 1, "入口接上了刷新器：首次读取检查一次有没有没拉取过的手动额度源");
  assert.equal(result.codex, "skipped", "Paseo 已有 Codex：不加载共享核心");
  await stop();

  const off = fakeServer({ ...DEFAULT_SETTINGS, usage: false });
  const stopOff = contribute(off.context, { usageRefresher: null });
  await assert.rejects(off.handlers.get("companion.usage")({}, { paseo: { providers: { listUsage: async () => ({ providers: [] }) } } }), /额度卡片已在/);
  await stopOff();
});

test("额度显示：剩余百分比、颜色档位、倒计时文案", () => {
  assert.equal(remainingPct({ usedPct: 72.4 }), 28);
  assert.equal(remainingPct({ usedPct: null }), null);
  assert.equal(usageLevel({ usedPct: 95, tone: null }), "danger");
  assert.equal(usageLevel({ usedPct: 75, tone: null }), "warning");
  assert.equal(usageLevel({ usedPct: 10, tone: null }), "ok");
  assert.equal(usageLevel({ usedPct: 10, tone: "danger" }), "danger", "provider 给的 tone 优先");
  assert.equal(usageLevel({ usedPct: null, tone: null }), "unknown");
  assert.equal(formatDuration(90 * 60_000, "zh-CN"), "1 小时 30 分");
  assert.equal(formatDuration(2 * 86400_000 + 3 * 3600_000 + 5 * 60_000, "zh-CN"), "2 天 3 小时");
  assert.equal(formatDuration(20_000, "en"), "1m");
  assert.equal(resetInMs({ resetsAt: new Date(NOW + 1000).toISOString() }, NOW), 1000);
  assert.equal(resetInMs({ resetsAt: new Date(NOW - 1000).toISOString() }, NOW), null);
  assert.equal(resetInMs({ resetsAt: null }, NOW), null);
});

test("额度显示：紧凑倒计时、窗口名精简", () => {
  assert.equal(formatShortDuration(3 * 86400_000 + 20 * 3600_000, "zh-CN"), "3天20h");
  assert.equal(formatShortDuration(4 * 3600_000 + 12 * 60_000, "zh-CN"), "4h12m");
  assert.equal(formatShortDuration(20_000, "zh-CN"), "1m");
  assert.equal(formatShortDuration(3 * 86400_000 + 20 * 3600_000, "en"), "3d 20h");
  assert.equal(compactWindowLabel("Gemini · Weekly", "zh-CN"), "Gemini · 周");
  assert.equal(compactWindowLabel("Gemini 5-hour", "zh-CN"), "Gemini 5h");
  assert.equal(compactWindowLabel("7d", "zh-CN"), "周");
  assert.equal(compactWindowLabel("Gemini · Weekly", "en"), "Gemini · Weekly", "英文界面原样");
});

test("额度显示：只有名字、没有任何数据的 provider 不占行", () => {
  const empty = { windows: [], balances: [], error: null, limitReached: false };
  assert.equal(isDisplayableProvider(empty), false, "空的 Kimi 不显示");
  assert.equal(isDisplayableProvider({ ...empty, windows: [{ id: "5h", label: "5h", usedPct: null, resetsAt: null, tone: null }] }), false, "只有窗口名称也不算");
  assert.equal(isDisplayableProvider({ ...empty, windows: [{ id: "5h", label: "5h", usedPct: 0, resetsAt: null, tone: null }] }), true, "0% 是有效值");
  assert.equal(isDisplayableProvider({ ...empty, balances: [{ id: "c", label: "Credits", text: "0", tone: null }] }), true);
  assert.equal(isDisplayableProvider({ ...empty, error: "账号未登录或授权已过期" }), true, "错误要让用户看到");
  assert.equal(isDisplayableProvider({ ...empty, limitReached: true }), true);
});

test("额度显示：账号名拆成主名称与邮箱，同名多账号才需要副标题", () => {
  assert.deepEqual(splitAccountName("Codex (b2c7y7wsys@privaterelay.appleid.com)"), { name: "Codex", account: "b2c7y7wsys@privaterelay.appleid.com" });
  assert.deepEqual(splitAccountName("Claude（me@example.com）"), { name: "Claude", account: "me@example.com" });
  assert.deepEqual(splitAccountName("Claude - me@example.com"), { name: "Claude", account: "me@example.com" });
  assert.deepEqual(splitAccountName("Claude (Max)"), { name: "Claude (Max)", account: null }, "括号里不是账号时原样保留");
  assert.deepEqual(splitAccountName("Kimi"), { name: "Kimi", account: null });
  assert.equal(shortenAccount("b2c7y7wsys@privaterelay.appleid.com"), "b2c7y7w…@privaterelay…");
  assert.equal(shortenAccount("me@example.com"), "me@example.com");
  assert.equal(shortenAccount("x".repeat(30)), `${"x".repeat(23)}…`);
  assert.deepEqual([...duplicateNames([{ name: "Codex (a@x.com)" }, { name: "codex (b@x.com)" }, { name: "Claude" }])], ["codex"]);
});

test("额度显示：余额数字加千分位、去掉无意义的长小数", () => {
  assert.equal(formatBalanceText("57004.36 credits"), "57,004 credits");
  assert.equal(formatBalanceText("57004.36"), "57,004");
  assert.equal(formatBalanceText("12.5 credits"), "12.5 credits", "小数字原样");
  assert.equal(formatBalanceText("$12.50 / $50.00"), "$12.50 / $50.00");
  assert.equal(formatBalanceText("$1234.5 / $5000"), "$1,234.50 / $5,000.00");
  assert.equal(formatBalanceText("1200 / 5000 credits"), "1,200 / 5,000 credits");
});

// ── 实机问题 #3：Antigravity 这类手动额度源要经命令行刷新 ──────────────────────

const agyNotFetchedYet = { providers: [paseoCodex] };
const antigravity = {
  providerId: "antigravity",
  displayName: "Antigravity",
  status: "available",
  planLabel: null,
  windows: [
    { id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 1.2, resetsAt: "2026-12-12T21:51:29Z", tone: "ok" },
    { id: "gemini-5h", label: "Gemini · 5h", usedPct: 1.0, resetsAt: "2026-12-06T12:51:29Z", tone: "ok" },
    { id: "3p-weekly", label: "Claude and GPT · Weekly", usedPct: 55.9, resetsAt: "2026-12-10T12:09:30Z", tone: "ok" },
    { id: "3p-5h", label: "Claude and GPT · 5h", usedPct: 0, resetsAt: null, tone: "ok" },
  ],
};
const codex30d = {
  providerId: "codex",
  displayName: "Codex (someone@example.com)",
  status: "available",
  planLabel: "free",
  windows: [{ id: "30d", label: "30-day", usedPct: 0, resetsAt: "2026-12-30T00:00:00Z" }],
  balances: [{ id: "credits", label: "Credits", remaining: 57004.356958, unit: "credits" }],
};

/** daemon 缓存：旧版 listUsage 在手动源刷新前不含 Antigravity（not_fetched 被整条丢掉），刷新后才有。 */
function daemonCache() {
  const state = { refreshed: false, lists: 0 };
  return {
    state,
    listUsage: async () => {
      state.lists += 1;
      return state.refreshed ? { providers: [codex30d, antigravity] } : { providers: [codex30d] };
    },
  };
}

test("实机回归 #3：首次读取发现手动额度源 not_fetched → 经命令行刷新 → 重新读缓存，Antigravity 4 个窗口与 Codex 一起返回", async () => {
  const cache = daemonCache();
  const refresher = fakeRefresher({ missing: 1, onRefresh: () => (cache.state.refreshed = true) });
  const hub = new UsageHub({ loadCodex: async () => assert.fail("Paseo 已有 Codex，不该加载本机兜底"), refresher, now: () => NOW });
  const result = await hub.read({}, cache.listUsage);
  assert.equal(refresher.calls.probe, 1);
  assert.equal(refresher.calls.refresh, 1);
  assert.equal(result.refresh, "done");
  assert.deepEqual(result.providers.map((provider) => [provider.id, provider.windows.length]), [["codex", 1], ["antigravity", 4]]);
  assert.doesNotThrow(() => usageRpc.output.parse(result));
  const card = usageCardData(result, "zh-CN");
  assert.deepEqual(card.providers.map((provider) => provider.items.map((item) => item.label)), [["30天"], ["Gemini · 周", "Gemini · 5h", "Claude & GPT · 周", "Claude & GPT · 5h"]]);
  assert.deepEqual(card.notes.map((note) => note.text), ["Codex 57,004 credits"], "余额单位不重复（没有「Credits 57,004 credits」）");
  assert.equal(card.providers[1].items[2].hint, "Claude and GPT · Weekly", "完整名称留在悬停提示");
  hub.dispose();
});

test("实机回归 #3：自动检查有 5 分钟冷却（没有 not_fetched 时不刷新，也不每次都起子进程）；冷却过后再查一次", async () => {
  let now = NOW;
  const refresher = fakeRefresher({ missing: 0 });
  const hub = new UsageHub({ loadCodex: async () => fakeCodexService(() => codexSnapshot).service, refresher, now: () => now });
  const list = async () => ({ providers: [paseoCodex] });
  const first = await hub.read({}, list);
  assert.equal(first.refresh, undefined, "检查过、不需要刷新：不标 refresh");
  await hub.read({}, list);
  now += AUTO_REFRESH_COOLDOWN_MS - 1;
  await hub.read({}, list);
  assert.deepEqual([refresher.calls.probe, refresher.calls.refresh], [1, 0]);
  now += 2;
  await hub.read({}, list);
  assert.deepEqual([refresher.calls.probe, refresher.calls.refresh], [2, 0]);
  hub.dispose();
});

test("实机回归 #3：手动刷新一定走命令行刷新（不先 probe）；20 秒内再点沿用；之后的自动检查也进入冷却", async () => {
  let now = NOW;
  const cache = daemonCache();
  const refresher = fakeRefresher({ missing: 1, onRefresh: () => (cache.state.refreshed = true) });
  const hub = new UsageHub({ loadCodex: async () => fakeCodexService(() => codexSnapshot).service, refresher, now: () => now });
  const result = await hub.read({ force: true }, cache.listUsage);
  assert.deepEqual([refresher.calls.probe, refresher.calls.refresh], [0, 1]);
  assert.equal(result.refresh, "done");
  assert.ok(result.providers.some((provider) => provider.id === "antigravity"));
  now += 5_000;
  assert.equal((await hub.read({ force: true }, cache.listUsage)).refresh, "done");
  await hub.read({}, cache.listUsage);
  assert.deepEqual([refresher.calls.probe, refresher.calls.refresh], [0, 1]);
  now += 30_000;
  await hub.read({ force: true }, cache.listUsage);
  assert.equal(refresher.calls.refresh, 2);
  hub.dispose();
});

test("实机回归 #3：刷新超过等待时间回 refresh: pending（先给缓存数据）；续查与并发请求都等同一次刷新，不起第二个子进程", async () => {
  const cache = daemonCache();
  const gate = deferred();
  const refresher = fakeRefresher({ missing: 1, gate, onRefresh: () => (cache.state.refreshed = true) });
  const hub = new UsageHub({ loadCodex: async () => fakeCodexService(() => codexSnapshot).service, refresher, refreshWaitMs: 20, now: () => NOW });
  const first = await hub.read({ force: true }, cache.listUsage);
  assert.equal(first.refresh, "pending");
  assert.deepEqual(first.providers.map((provider) => provider.id), ["codex"], "先给缓存里已有的");
  assert.ok(usageCardData(first, "zh-CN").notes.some((note) => note.text === "正在刷新额度（含 Antigravity 等手动刷新的来源）…"));
  const again = hub.read({ force: true }, cache.listUsage);
  const follow = hub.read({}, cache.listUsage);
  gate.resolve();
  const [forced, followed] = await Promise.all([again, follow]);
  assert.equal(refresher.calls.refresh, 1, "单飞");
  assert.equal(forced.refresh, "done");
  assert.equal(followed.refresh, "done");
  assert.ok(followed.providers.some((provider) => provider.id === "antigravity"));
  hub.dispose();
});

test("实机回归 #3：命令行失败——自动检查静默、手动刷新标 failed；日志只有固定文案，不带上游原文", async () => {
  const logs = [];
  const probeFails = fakeRefresher({ fail: "probe" });
  const hub = new UsageHub({ loadCodex: async () => fakeCodexService(() => codexSnapshot).service, refresher: probeFails, log: (line) => logs.push(line), now: () => NOW });
  const auto = await hub.read({}, async () => agyNotFetchedYet);
  assert.equal(auto.refresh, undefined);
  const refreshFails = fakeRefresher({ fail: "refresh" });
  const hub2 = new UsageHub({ loadCodex: async () => fakeCodexService(() => codexSnapshot).service, refresher: refreshFails, log: (line) => logs.push(line), now: () => NOW });
  const forced = await hub2.read({ force: true }, async () => agyNotFetchedYet);
  assert.equal(forced.refresh, "failed");
  assert.equal(usageCardData(forced, "zh-CN").notes[0].text, "刷新额度失败，显示的是缓存数据");
  assert.equal(JSON.stringify([auto, forced, logs]).includes("SYNTHETIC_TEST_VALUE"), false);
  assert.ok(logs.every((line) => line.startsWith("[agent-companion] 经命令行刷新 Paseo 额度未完成（")));
  hub.dispose();
  hub2.dispose();
});

test("实机回归 #3：插件停止时正在跑的刷新收到中止信号（结束子进程），之后不再启动", async () => {
  const gate = deferred();
  const refresher = fakeRefresher({ missing: 1, gate });
  const hub = new UsageHub({ loadCodex: async () => fakeCodexService(() => codexSnapshot).service, refresher, refreshWaitMs: 10, now: () => NOW });
  await hub.read({ force: true }, async () => agyNotFetchedYet);
  const signal = refresher.calls.signals.at(-1);
  assert.equal(signal.aborted, false);
  hub.dispose();
  assert.equal(signal.aborted, true);
  gate.resolve();
  await assert.rejects(hub.read({ force: true }, async () => agyNotFetchedYet), (error) => error.code === "RPC_UNAVAILABLE");
  assert.equal(refresher.calls.refresh, 1);
});

test("usage-cli：命令固定为 PASEO_CLI usage [--refresh] --json，继承 daemon 环境；数 not_fetched；输出异常报固定文案", async () => {
  const runs = [];
  const env = { PASEO_HOME: "/tmp/paseo-home", PASEO_CLI: "/Applications/Paseo.app/Contents/Resources/bin/paseo" };
  const refresher = createCliUsageRefresher({
    env,
    command: "/opt/paseo",
    timeoutMs: 1234,
    run: async (command, args, options) => {
      runs.push({ command, args, timeoutMs: options.timeoutMs, env: options.env });
      return JSON.stringify([{ report: { status: "available" } }, { report: { status: "not_fetched" } }, { report: { status: "not_fetched" } }]);
    },
  });
  const controller = new AbortController();
  assert.equal(await refresher.probe(controller.signal), 2);
  await refresher.refresh(controller.signal);
  assert.deepEqual(runs.map((run) => [run.command, run.args, run.timeoutMs]), [["/opt/paseo", ["usage", "--json"], 1234], ["/opt/paseo", ["usage", "--refresh", "--json"], 1234]]);
  assert.equal(runs[0].env, env);
  controller.abort();
  await assert.rejects(refresher.probe(controller.signal), (error) => error.code === "CLI_ABORTED");
  assert.throws(() => countNotFetched("not json"), (error) => error.code === "CLI_BAD_OUTPUT");
  assert.throws(() => countNotFetched("{}"), (error) => error.code === "CLI_BAD_OUTPUT");
  assert.equal(countNotFetched("[]"), 0);
  assert.equal(paseoCliCommand({ PASEO_CLI: "/abs/paseo" }, () => true), "/abs/paseo");
  assert.equal(paseoCliCommand({ PASEO_CLI: "/abs/paseo" }, () => false), "paseo", "PASEO_CLI 不存在时退回 PATH");
  assert.equal(paseoCliCommand({ PASEO_CLI: "relative/paseo" }, () => true), "paseo", "只接受绝对路径");
});

test("usage-cli：Windows 上 .cmd / .bat 与 PATH 上的裸命令经 cmd.exe 执行，带空格的路径加引号", () => {
  assert.deepEqual(execTarget("/usr/local/bin/paseo", "darwin"), { file: "/usr/local/bin/paseo", shell: false });
  assert.deepEqual(execTarget("paseo", "linux"), { file: "paseo", shell: false });
  assert.deepEqual(execTarget("paseo", "win32"), { file: "paseo", shell: true }, "按 PATHEXT 找到 paseo.cmd");
  assert.deepEqual(execTarget("C:\\Paseo\\paseo.exe", "win32"), { file: "C:\\Paseo\\paseo.exe", shell: false });
  assert.deepEqual(execTarget("C:\\Paseo\\paseo.CMD", "win32"), { file: "C:\\Paseo\\paseo.CMD", shell: true });
  assert.deepEqual(execTarget("C:\\Users\\Jane Doe\\paseo.cmd", "win32"), { file: '"C:\\Users\\Jane Doe\\paseo.cmd"', shell: true });
});

test("usage-cli：真实子进程——找不到命令、非零退出、超时、取消都报固定文案，不带原始输出", async () => {
  const { mkdtemp, writeFile, chmod, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "agent-companion-usage-cli-"));
  try {
    // Windows 不能直接执行 sh 脚本：同样的行为写成 .cmd（经 cmd.exe 执行，与生产里 paseo.cmd 走同一条路径）。
    const windows = process.platform === "win32";
    const script = async (name, sh, cmd) => {
      const path = join(dir, windows ? name.replace(/\.sh$/, ".cmd") : name);
      await writeFile(path, windows ? `@echo off\r\n${cmd}\r\n` : `#!/bin/sh\n${sh}\n`);
      if (!windows) await chmod(path, 0o755);
      return path;
    };
    // 子进程环境是空的（env: {}），Windows 上用绝对路径调 ping 当 sleep。
    const ping = `"${join(process.env.SystemRoot ?? "C:\\Windows", "System32", "ping.exe")}" -n 3 127.0.0.1 >nul 2>nul`;
    const missing = createCliUsageRefresher({ command: join(dir, "nope"), env: {} });
    await assert.rejects(missing.probe(new AbortController().signal), (error) => error.code === "CLI_NOT_FOUND" && !error.message.includes(dir));
    const failing = createCliUsageRefresher({ command: await script("fail.sh", `echo "${SECRET}" >&2; exit 3`, `echo ${SECRET} 1>&2\r\nexit /b 3`), env: {} });
    await assert.rejects(failing.refresh(new AbortController().signal), (error) => error.code === "CLI_FAILED" && !error.message.includes("SYNTHETIC"));
    const hanging = await script("hang.sh", "sleep 5", ping);
    const slow = createCliUsageRefresher({ command: hanging, env: {}, timeoutMs: 100 });
    await assert.rejects(slow.probe(new AbortController().signal), (error) => error.code === "CLI_TIMEOUT");
    const controller = new AbortController();
    const cancelled = createCliUsageRefresher({ command: hanging, env: {}, timeoutMs: 10_000 }).refresh(controller.signal);
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(cancelled, (error) => error.code === "CLI_ABORTED");
    const ok = createCliUsageRefresher({ command: await script("ok.sh", `[ "$1 $2" = "usage --json" ] && echo '[{"report":{"status":"not_fetched"}}]'`, `if "%1 %2"=="usage --json" echo [{"report":{"status":"not_fetched"}}]`), env: {} });
    assert.equal(await ok.probe(new AbortController().signal), 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("窗口长度透传给卡片：Paseo 的 durationSeconds、本机 Codex 的 windowMinutes", () => {
  const paseo = fromPaseoProvider({ providerId: "claude", displayName: "Claude", status: "available", planLabel: null, windows: [
    { id: "five_hour", label: "Session", usedPct: 10, durationSeconds: 18000 },
    { id: "weird", label: "Weird", usedPct: 10, durationSeconds: -5 },
    { id: "none", label: "None", usedPct: 10 },
  ] });
  assert.deepEqual(paseo.windows.map((window) => window.durationSeconds), [18000, undefined, undefined]);
  assert.equal("durationSeconds" in paseo.windows[2], false, "没有长度时不带这个字段");
  const local = fromCodexSnapshot({ ok: true, fetchedAt: Date.now(), limits: [{ id: "p", scope: null, windowMinutes: 300, usedPercent: 3, resetsAt: null }] });
  assert.equal(local.windows[0].durationSeconds, 18000);
});
