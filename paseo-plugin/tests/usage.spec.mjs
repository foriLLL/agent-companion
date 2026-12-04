// 伴侣侧栏「额度」：Paseo 额度（providers.listUsage）与本机 Codex（cards/usage，经共享核心）合并、兜底、强制刷新与脱敏。
import assert from "node:assert/strict";
import { test } from "node:test";
import { createCodexUsageService } from "@agent-companion/companion-core/server";
import contribute from "../index.server.ts";
import { fromCodexSnapshot, fromPaseoProvider, mergeUsage, sanitizeText, UsageHub, windowLabel } from "../server/usage.ts";
import { DEFAULT_SETTINGS, usageRpc } from "../shared/contracts.ts";
import { formatDuration, remainingPct, resetInMs, usageLevel } from "../client/usage-format.ts";

const NOW = Date.parse("2026-12-04T08:00:00.000Z");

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

function fakeCodexService(impl) {
  const calls = [];
  return {
    calls,
    service: {
      methods: {
        status: async (params, context) => {
          calls.push(params);
          return impl(params, context);
        },
      },
    },
  };
}

test("额度合并：Paseo 已有 Codex 额度时不启动本机读取，按 Paseo 顺序显示", async () => {
  let loaded = 0;
  const hub = new UsageHub({ loadCodex: async () => (loaded++, fakeCodexService(() => codexSnapshot).service), now: () => NOW });
  const result = await hub.read({}, async () => ({ providers: [paseoClaude, paseoCodex] }));
  assert.equal(loaded, 0, "不加载共享核心，不启动 codex app-server");
  assert.equal(result.paseo, "ok");
  assert.equal(result.codex, "skipped");
  assert.deepEqual(result.providers.map((provider) => [provider.id, provider.source]), [["claude", "paseo"], ["codex", "paseo"]]);
  const claude = result.providers[0];
  assert.deepEqual(claude.windows[0], { id: "week", label: "Weekly", usedPct: 30, resetsAt: null, tone: "ok" }, "只有 remainingPct 时换算出已用");
  assert.deepEqual(claude.balances, [{ id: "extra", label: "Extra usage", text: "$12.50 / $50.00", tone: null }]);
});

test("额度兜底：Paseo 没开额度（抛错）或没有 Codex 时用本机 Codex；替换 Paseo 里没数据的 Codex 行，不重复", async () => {
  const logs = [];
  const codex = fakeCodexService(() => codexSnapshot);
  const hub = new UsageHub({ loadCodex: async () => codex.service, now: () => NOW, log: (line) => logs.push(line) });

  const disabled = await hub.read({}, async () => {
    throw new Error("usage is disabled in /Users/someone/.paseo/config.json");
  });
  assert.equal(disabled.paseo, "unavailable");
  assert.equal(disabled.codex, "ok");
  assert.deepEqual(disabled.providers.map((provider) => [provider.id, provider.source, provider.plan]), [["codex", "codex", "Plus"]]);
  assert.deepEqual(disabled.providers[0].windows.map((item) => [item.label, item.usedPct, item.resetsAt]), [
    ["5h", 20, new Date(NOW + 3600_000).toISOString()],
    ["7d", 55, new Date(NOW + 86400_000).toISOString()],
  ]);
  assert.equal(logs.some((line) => line.includes("/Users/someone")), false, "日志里不带本机路径");

  // Paseo 的 Codex 行是 unavailable 且没数据（被过滤）、Claude 正常：本机 Codex 追加在最后。
  const noCodex = await hub.read({}, async () => ({ providers: [paseoClaude, { ...paseoCodex, status: "unavailable", windows: [] }] }));
  assert.deepEqual(noCodex.providers.map((provider) => [provider.id, provider.source]), [["claude", "paseo"], ["codex", "codex"]]);

  // Paseo 的 Codex 行出错（没数据）：本机成功时原位替换，不会出现两行 Codex。
  const failed = await hub.read({}, async () => ({ providers: [{ ...paseoCodex, status: "error", windows: [], error: "401" }, paseoClaude] }));
  assert.deepEqual(failed.providers.map((provider) => [provider.id, provider.source]), [["codex", "codex"], ["claude", "paseo"]]);

  // Paseo 没有 listUsage（旧宿主）：直接用本机。
  const legacy = await hub.read({}, null);
  assert.equal(legacy.paseo, "unavailable");
  assert.equal(legacy.providers.length, 1);
});

test("额度兜底：force 透传给本机服务；读取超过等待时间回 pending，读取在后台继续并进缓存", async () => {
  let release;
  const slow = new Promise((resolve) => {
    release = resolve;
  });
  const codex = fakeCodexService(() => slow);
  const hub = new UsageHub({ loadCodex: async () => codex.service, codexWaitMs: 20, now: () => NOW });
  const pending = await hub.read({ force: true }, async () => ({ providers: [] }));
  assert.equal(pending.codex, "pending");
  assert.equal(pending.paseo, "empty");
  assert.deepEqual(pending.providers, []);
  assert.deepEqual(codex.calls, [{ force: true }]);
  release(codexSnapshot);
  const done = await hub.read({}, async () => ({ providers: [] }));
  assert.equal(done.codex, "ok");
  assert.deepEqual(codex.calls, [{ force: true }, { force: false }]);
});

test("额度脱敏：本机读取失败只给固定文案；没有 Codex 命令行时不显示 Codex 行；共享核心加载失败给友好说明", async () => {
  const hub = (impl) => new UsageHub({ loadCodex: async () => fakeCodexService(impl).service, now: () => NOW });
  const failure = await hub(() => ({ ok: false, fetchedAt: NOW, code: "CODEX_USAGE_FAILED", error: "codex app-server 提前退出（code 1）：stderr /Users/x/.codex/auth.json token=abc" })).read({}, null);
  assert.equal(failure.codex, "error");
  assert.equal(failure.providers[0].error, "读取本机 Codex 额度失败");
  assert.equal(JSON.stringify(failure).includes("auth.json"), false);
  assert.equal(JSON.stringify(failure).includes("token"), false);

  const stale = await hub(() => ({ ...codexSnapshot, ok: false, stale: true, code: "X", error: "codex app-server 超时：…" })).read({}, null);
  assert.equal(stale.providers[0].status, "available");
  assert.equal(stale.providers[0].stale, true, "保留上一次的数据并标明");
  assert.equal(stale.providers[0].error, "读取本机 Codex 额度超时");

  const missing = await hub(() => ({ ok: false, fetchedAt: NOW, code: "CODEX_CLI_NOT_FOUND", error: "没有找到 Codex 命令行" })).read({}, null);
  assert.equal(missing.codex, "unavailable");
  assert.deepEqual(missing.providers, []);

  const thrown = await hub(() => {
    throw new Error("spawn /opt/secret/codex ENOENT");
  }).read({}, null);
  assert.equal(thrown.providers[0].error, "读取本机 Codex 额度失败");

  const coreBroken = await new UsageHub({ loadCodex: async () => { throw new Error("Cannot find module /tmp/x"); } }).read({}, null);
  assert.equal(coreBroken.codex, "error");
  assert.equal(coreBroken.providers[0].error, "共享核心加载失败，无法读取本机 Codex 额度");

  // Paseo provider 自己的错误：去掉换行与路径并截断。
  const paseoError = fromPaseoProvider({ providerId: "grok", displayName: "Grok", status: "error", planLabel: null, windows: [], error: `401\n at /Users/me/.paseo/plugins/x.js ${"x".repeat(400)}` });
  assert.equal(paseoError.status, "error");
  assert.equal(paseoError.error.includes("/Users/me"), false);
  assert.ok(paseoError.error.length <= 160);
  assert.equal(fromPaseoProvider({ providerId: "kimi", displayName: "Kimi", status: "unavailable", planLabel: null, windows: [] }), null, "没开启也没数据的 provider 不显示");
  assert.equal(sanitizeText("  \n "), null);
});

test("额度结果符合 companion.usage 的输出契约", () => {
  const result = mergeUsage({ status: "ok", providers: [paseoClaude] }, { status: "ok", snapshot: codexSnapshot }, () => NOW);
  assert.doesNotThrow(() => usageRpc.output.parse(result));
  assert.equal(windowLabel(300), "5h");
  assert.equal(windowLabel(10080), "7d");
  assert.equal(windowLabel(90), "90m");
  assert.equal(fromCodexSnapshot({ ok: true, fetchedAt: NOW, limits: [], credits: 7 }).balances[0].text, "7");
});

test("额度兜底复用 cards/usage 的真实服务（经共享核心）：5 分钟缓存、force 至少间隔 1 分钟才重读", async () => {
  let now = NOW;
  let reads = 0;
  const service = createCodexUsageService({
    resolveCliImpl: () => "/fake/codex",
    readImpl: async () => {
      reads += 1;
      return { rateLimits: { limitId: "codex", primary: { usedPercent: 10 * reads, windowDurationMins: 300, resetsAt: NOW / 1000 + 600 }, planType: "pro" } };
    },
    now: () => now,
  });
  const hub = new UsageHub({ loadCodex: async () => service, now: () => now });
  const first = await hub.read({}, null);
  assert.equal(first.providers[0].windows[0].usedPct, 10);
  assert.equal(first.providers[0].plan, "Pro");
  now += 30_000;
  await hub.read({ force: true }, null);
  assert.equal(reads, 1, "1 分钟内的手动刷新用缓存");
  now += 40_000;
  const forced = await hub.read({ force: true }, null);
  assert.equal(reads, 2);
  assert.equal(forced.providers[0].windows[0].usedPct, 20);
  now += 4 * 60_000;
  await hub.read({}, null);
  assert.equal(reads, 2, "5 分钟内不重读");
  now += 2 * 60_000;
  await hub.read({}, null);
  assert.equal(reads, 3);
});

test("companion.usage 后台入口：用 handler 上下文里的 paseo.providers.listUsage；额度关闭时拒绝", async () => {
  const handlers = new Map();
  let values = { ...DEFAULT_SETTINGS };
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "1", values }),
      subscribe: () => () => {},
    }),
    addHook: () => () => {},
    handle: (contract, handler) => handlers.set(contract.name, handler),
    notifications: { send: async () => ({ status: "sent" }) },
  });
  const handler = handlers.get("companion.usage");
  let listed = 0;
  const paseo = { providers: { listUsage: async () => (listed++, { providers: [paseoCodex] }) } };
  const result = await handler({}, { paseo });
  assert.equal(listed, 1);
  assert.equal(result.codex, "skipped", "Paseo 已有 Codex：不加载共享核心");
  assert.equal(result.providers[0].plan, "Pro");
  await stop();
});

test("companion.usage 后台入口：设置里关掉额度后拒绝请求", async () => {
  const handlers = new Map();
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "1", values: { ...DEFAULT_SETTINGS, usage: false } }),
      subscribe: () => () => {},
    }),
    addHook: () => () => {},
    handle: (contract, handler) => handlers.set(contract.name, handler),
    notifications: { send: async () => ({ status: "sent" }) },
  });
  await assert.rejects(handlers.get("companion.usage")({}, { paseo: { providers: { listUsage: async () => ({ providers: [] }) } } }), /额度卡片已在/);
  await stop();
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
