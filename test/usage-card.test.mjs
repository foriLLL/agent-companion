import test from "node:test";
import { buildCodexLaunchEnvironment } from "../src/launcher.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { codexCliCandidates, normalizeCodexRateLimits, readCodexRateLimits, resolveCodexCli } from "../src/adapters/shared/providers/codex-usage.mjs";
import { createService } from "../cards/usage/service.mjs";
import { createCodexQuotaService, resolveCodexQuotaProxyPort as resolveProxyPort } from "../src/adapters/codex/index.mjs";
import { barResetText, failedUsageData, quotaView, remainingColor, remainingTone, resetText, shortResetText, shouldUseCompactGrid, shouldUseRings, usageSections, windowLabel } from "../cards/usage/renderer.mjs";
import { antigravityGroupLabel, antigravityWindowLabel, antigravityWindowSeconds, createAntigravityHostApi, normalizeAntigravityQuota } from "../src/adapters/antigravity/renderer-quota.mjs";

// 假的 `codex app-server`：按行读 JSON-RPC 请求，按脚本回包，记录收到的方法。
function fakeAppServer({ result, error, exitEarly = false } = {}) {
  const calls = [];
  const spawnImpl = (bin, args, options) => {
    calls.push({ bin, args, env: options.env });
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => { child.killed = true; };
    let buffer = "";
    child.stdin.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        calls.push({ method: message.method, params: message.params });
        if (exitEarly) { setImmediate(() => child.emit("exit", 1)); return; }
        if (message.method === "initialize") child.stdout.write(`${JSON.stringify({ id: message.id, result: {} })}\n`);
        if (message.method === "account/rateLimits/read") {
          child.stdout.write(`${JSON.stringify({ method: "some/notification", params: {} })}\n`);
          child.stdout.write(`${JSON.stringify(error ? { id: message.id, error } : { id: message.id, result })}\n`);
        }
      }
    });
    calls.child = child;
    return child;
  };
  return { spawnImpl, calls };
}

const SAMPLE = {
  rateLimits: {
    limitId: "codex", planType: "pro",
    primary: { usedPercent: 28, windowDurationMins: 300, resetsAt: 1_800_000_000 },
    secondary: { usedPercent: 61.5, windowDurationMins: 10_080, resetsAt: 1_800_300_000 }
  }
};

test("app-server 只调 initialize 和 account/rateLimits/read，拿到结果就结束子进程", async () => {
  const { spawnImpl, calls } = fakeAppServer({ result: SAMPLE });
  const result = await readCodexRateLimits({ codexBin: "/x/codex", env: { HTTPS_PROXY: "http://127.0.0.1:7890" }, spawnImpl });
  assert.deepEqual(result, SAMPLE);
  assert.deepEqual(calls[0].args, ["app-server"]);
  assert.equal(calls[0].env.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.deepEqual(calls.slice(1).map((call) => call.method), ["initialize", "initialized", "account/rateLimits/read"]);
  assert.ok(!calls.some((call) => call.method === "account/read"), "不读取带邮箱的账号信息");
  assert.equal(calls.child.killed, true);
});

test("app-server 报错、提前退出或找不到命令行时给出可读的错误", async () => {
  await assert.rejects(readCodexRateLimits({ codexBin: "/x/codex", spawnImpl: fakeAppServer({ error: { message: "not logged in" } }).spawnImpl }),
    /account\/rateLimits\/read 失败：not logged in/);
  await assert.rejects(readCodexRateLimits({ codexBin: "/x/codex", spawnImpl: fakeAppServer({ exitEarly: true }).spawnImpl }), /提前退出/);
  await assert.rejects(readCodexRateLimits({ codexBin: null }), { code: "CODEX_CLI_NOT_FOUND" });
});

test("中止信号：读取中中止立即结束子进程；已中止时不启动；服务 dispose 后不再读取", async () => {
  // 只回 initialize、不回 rateLimits 的 app-server：读取一直挂着，直到被中止。
  const hang = fakeAppServer({ result: SAMPLE });
  const spawnImpl = (bin, args, options) => {
    const child = hang.spawnImpl(bin, args, options);
    child.stdin.removeAllListeners("data");
    return child;
  };
  const controller = new AbortController();
  const reading = readCodexRateLimits({ codexBin: "/x/codex", spawnImpl, signal: controller.signal });
  controller.abort();
  await assert.rejects(reading, { code: "CODEX_USAGE_ABORTED" });
  assert.equal(hang.calls.child.killed, true, "子进程被结束");

  let spawned = 0;
  await assert.rejects(readCodexRateLimits({ codexBin: "/x/codex", spawnImpl: () => { spawned += 1; }, signal: AbortSignal.abort() }), { code: "CODEX_USAGE_ABORTED" });
  assert.equal(spawned, 0, "已中止时不启动");

  const signals = [];
  const service = createCodexQuotaService({
    resolveCliImpl: () => "/x/codex",
    readImpl: ({ signal }) => { signals.push(signal); return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })); }
  });
  const pending = service.methods.status({}, {});
  await new Promise((resolve) => setImmediate(resolve));
  service.dispose();
  assert.equal(signals[0].aborted, true, "dispose 结束正在运行的读取");
  assert.equal((await pending).providers[0].state, "error");
  await service.methods.status({ force: true }, {});
  assert.equal(signals.length, 1, "dispose 后不再启动读取");
});

test("命令行按环境变量、桌面端自带、PATH、Homebrew 的顺序查找", () => {
  const candidates = codexCliCandidates({ env: { AGENT_COMPANION_CODEX_CLI: "/custom/codex", PATH: "/a:/b" }, platform: "darwin" });
  assert.equal(candidates[0], "/custom/codex");
  assert.equal(candidates[1], "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex");
  assert.ok(candidates.indexOf("/a/codex") < candidates.indexOf("/opt/homebrew/bin/codex"));
  assert.equal(resolveCodexCli({ env: { PATH: "/a:/b" }, platform: "darwin", exists: (file) => file === "/b/codex" }), "/b/codex");
  assert.equal(resolveCodexCli({ env: {}, platform: "linux", exists: () => false }), null);
});

test("额度整理：主额度在前、窗口从短到长，附带套餐、积分与是否用完", () => {
  const normalized = normalizeCodexRateLimits({
    rateLimitsByLimitId: {
      spark: { limitId: "spark", limitName: "Spark", primary: { usedPercent: 120, windowDurationMins: 300, resetsAt: 5 } },
      codex: { ...SAMPLE.rateLimits, credits: { hasCredits: true, unlimited: false, balance: "12.5" }, rateLimitReachedType: null }
    }
  });
  assert.equal(normalized.plan, "Pro");
  assert.equal(normalized.credits, 12.5);
  assert.equal(normalized.limitReached, false);
  assert.deepEqual(normalized.limits.map((limit) => [limit.id, limit.scope, limit.windowMinutes, limit.usedPercent]), [
    ["codex:primary", null, 300, 28],
    ["codex:secondary", null, 10_080, 61.5],
    ["spark:primary", "Spark", 300, 100]
  ]);
  assert.equal(normalizeCodexRateLimits({ rateLimits: { primary: null }, ordinaryUsageAllowed: false }).limitReached, true);
  assert.deepEqual(normalizeCodexRateLimits(null).limits, []);
});

test("代理跟随运行中的 Codex，其次是设置里开着的启动代理，都没有就不设", async () => {
  assert.equal(await resolveProxyPort({ inspectProxy: async () => ({ proxyPort: 7891 }), loadConfig: async () => ({ launch: { proxy: { enabled: true, port: 7890 } } }) }), 7891);
  assert.equal(await resolveProxyPort({ inspectProxy: async () => ({ proxyPort: null }), loadConfig: async () => ({ launch: { proxy: { enabled: true, port: 7890 } } }) }), 7890);
  assert.equal(await resolveProxyPort({ inspectProxy: async () => { throw new Error("ps"); }, loadConfig: async () => ({ launch: { proxy: { enabled: false, port: 7890 } } }) }), null);
});

test("服务缓存 5 分钟、手动刷新至少隔 1 分钟，并发请求只起一个 app-server", async () => {
  let clock = 1_000_000;
  let reads = 0;
  const envs = [];
  const service = createCodexQuotaService({
    inspectProxy: async () => ({ proxyPort: null }),
    loadConfig: async () => ({ launch: { proxy: { enabled: true, port: 7890 } } }),
    // 平台经 api.app.launchEnvironment 提供带代理的子进程环境。
    launchEnvironment: buildCodexLaunchEnvironment,
    resolveCliImpl: () => "/x/codex",
    readImpl: async ({ env }) => { reads += 1; envs.push(env); return SAMPLE; },
    env: { PATH: "/usr/bin" },
    now: () => clock
  });
  const status = (params) => service.methods.status(params, { signal: new AbortController().signal });

  const [first, second] = await Promise.all([status({}), status({})]);
  assert.equal(reads, 1);
  assert.deepEqual(first, second);
  assert.deepEqual(first.providers.map(({ id, state, plan, windows }) => [id, state, plan, windows.length]), [["codex", "ok", "Pro", 2]]);
  assert.deepEqual(first.providers[0].windows[0], { label: "", remainingPercent: 72, resetsAtMs: 1_800_000_000_000, windowSeconds: 18_000 });
  assert.equal(first.nextRefreshAt, 1_000_000 + 60_000);
  assert.equal(envs[0].HTTPS_PROXY, "http://127.0.0.1:7890");

  clock += 30_000;
  await status({ force: true });
  assert.equal(reads, 1, "1 分钟内的手动刷新直接用缓存");
  clock += 31_000;
  await status({ force: true });
  assert.equal(reads, 2);
  clock += 4 * 60_000;
  await status({});
  assert.equal(reads, 2, "5 分钟缓存内的自动轮询不发请求");
  clock += 61_000;
  await status({});
  assert.equal(reads, 3);
  await assert.rejects(status([]), TypeError);
});

test("读取失败时保留上次成功的数据并标记 stale；从没成功过时返回错误", async () => {
  let clock = 0;
  let fail = true;
  const service = createCodexQuotaService({
    inspectProxy: async () => ({ proxyPort: null }),
    resolveCliImpl: () => "/x/codex",
    readImpl: async () => { if (fail) throw new Error("network down"); return SAMPLE; },
    now: () => clock
  });
  const status = (params) => service.methods.status(params, { signal: new AbortController().signal });
  const failed = await status({});
  assert.equal(failed.providers[0].state, "error");
  assert.match(failed.providers[0].message, /network down/);

  fail = false;
  clock += 61_000;
  assert.equal((await status({ force: true })).providers[0].state, "ok");
  fail = true;
  clock += 6 * 60_000;
  const stale = await status({});
  assert.equal(stale.stale, true, "失败时保留上次成功的窗口并标记 stale");
  assert.equal(stale.providers[0].state, "ok");
  assert.match(stale.providers[0].message, /network down/);
  assert.equal(stale.providers[0].windows.length, 2);

  const missing = createCodexQuotaService({ resolveCliImpl: () => null, inspectProxy: async () => ({}) });
  const unavailable = (await missing.methods.status({}, { signal: new AbortController().signal })).providers[0];
  assert.deepEqual([unavailable.state, unavailable.windows], ["unavailable", []]);
  assert.match(unavailable.message, /没有找到 Codex 命令行/);
});

test("额度卡片只经宿主额度服务读取：没有 api.quota 时返回不可用，绝不回退到别的宿主的 CLI", async () => {
  const signal = new AbortController().signal;
  const unavailable = createService({});
  const snapshot = await unavailable.methods.status({}, { signal });
  assert.deepEqual(snapshot.providers, [{ id: "quota", title: "", state: "unavailable", message: "当前宿主没有可从后台读取的额度来源", windows: [] }]);
  assert.equal(quotaView(snapshot).sections.length, 0, "不伪造任何窗口");
  await assert.rejects(unavailable.methods.status([], { signal }), TypeError);
  const received = [];
  const delegated = createService({
    quota: { create: (options) => { received.push(options); return { methods: { status: async () => ({ ok: true }) } }; } },
    app: { inspectProxy: async () => ({ proxyPort: 7895 }), launchEnvironment: () => ({}) },
    config: { load: async () => null },
    readImpl: async () => SAMPLE
  });
  assert.deepEqual(await delegated.methods.status({}, { signal }), { ok: true });
  assert.equal((await received[0].inspectProxy()).proxyPort, 7895);
  assert.equal(typeof received[0].readImpl, "function");
});

test("界面连续读取失败时一直标记 stale，旧额度条不会看起来像是最新的", () => {
  const fresh = { ok: true, fetchedAt: 1, sections: [{ title: "", items: [{ id: "a" }] }] };
  const once = failedUsageData(fresh, "bridge down");
  assert.deepEqual([once.ok, once.stale, once.error, once.sections.length], [false, true, "bridge down", 1]);
  const twice = failedUsageData(once, "still down");
  assert.deepEqual([twice.ok, twice.stale, twice.error, twice.sections.length], [false, true, "still down", 1]);
  // 从没成功过：没有旧数据可显示，不标记 stale。
  const never = failedUsageData(failedUsageData(null, ""), "again");
  assert.deepEqual([never.ok, never.stale, never.sections], [false, false, []]);
  assert.equal(failedUsageData(null, "").error, "读取失败，请稍后重试");
  assert.equal(failedUsageData({ ok: false, sections: [] }, "x").stale, false);
});

test("界面文案：窗口名称、重置时间与剩余额度配色", () => {
  assert.equal(windowLabel(300), "5 小时");
  assert.equal(windowLabel(10_080), "每周");
  assert.equal(windowLabel(43_200), "每月");
  assert.equal(windowLabel(2880), "2 天");
  assert.equal(windowLabel(120), "2 小时");
  assert.equal(windowLabel(null), "额度");

  const now = Date.UTC(2026, 10, 24, 8, 0) ;
  assert.equal(resetText(now / 1000 + 20, now), "即将重置");
  assert.equal(resetText(now / 1000 + 45 * 60, now), "45 分钟后重置");
  assert.equal(resetText(now / 1000 + 3 * 3600 + 12 * 60, now), "3 小时 12 分后重置");
  assert.equal(resetText(now / 1000 + 2 * 3600, now), "2 小时后重置");
  assert.match(resetText(now / 1000 + 3 * 86400, now), /^11\/27 周[日一二三四五六] \d\d:\d\d 重置$/);
  assert.equal(resetText(null, now), "");

  assert.deepEqual([80, 51, 50, 21, 20, 0, null].map(remainingTone), ["ok", "ok", "warn", "warn", "bad", "bad", "off"]);
});

test("Antigravity 额度：窗口与分组名称", () => {
  assert.equal(antigravityWindowLabel("5h"), "5 小时");
  assert.equal(antigravityWindowLabel("weekly"), "每周");
  assert.equal(antigravityWindowLabel("daily"), "每天");
  assert.equal(antigravityWindowLabel("30m"), "30 分钟");
  assert.equal(antigravityWindowLabel("monthly", "每月额度"), "每月额度");
  assert.equal(antigravityGroupLabel({ name: "Gemini Models", buckets: [{ id: "gemini-weekly" }] }), "Gemini 模型");
  assert.equal(antigravityGroupLabel({ name: "Claude and GPT models", buckets: [{ id: "3p-5h" }] }), "Claude / GPT 模型");
  assert.equal(antigravityGroupLabel({ name: "Other", buckets: [{ id: "x" }] }), "Other");
});

function fakeHubDocument(service) {
  // React 根节点 → 子 fiber 的 props 里带着 Hub 的客户端
  const fiber = { memoizedProps: {}, child: { memoizedProps: { children: null }, sibling: { memoizedProps: { agentService: service } } } };
  const root = { __reactContainer$abc: fiber };
  return { getElementById: (id) => (id === "root" ? root : null), body: null };
}

test("Antigravity 宿主接口：经 Hub 自己的客户端读额度并整理成普通 JSON", async () => {
  const calls = [];
  const service = {
    async retrieveUserQuotaSummary(force) {
      calls.push(force);
      return { response: { description: "", groups: [{ displayName: "Gemini Models", buckets: [
        { bucketId: "gemini-5h", window: "5h", displayName: "5 hour", remaining: { case: "remainingFraction", value: 0.95 }, resetTime: { seconds: 1_800_000_000n, nanos: 0 }, disabled: false },
        { bucketId: "gemini-weekly", window: "weekly", remaining: { case: undefined }, resetTime: undefined }
      ] }] } };
    }
  };
  let clock = 1_000_000;
  const api = createAntigravityHostApi({ document: fakeHubDocument(service), now: () => clock });
  assert.equal(api.id, "antigravity");
  const quota = await api.quota({ force: true });
  assert.deepEqual(calls, [false], "第一次读取不强制 Hub 重新拉取");
  assert.deepEqual(quota.providers, [{
    id: "antigravity:gemini", iconKey: "antigravity", title: "Gemini 模型", state: "ok",
    windows: [
      { label: "5 小时", remainingPercent: 95, resetsAtMs: 1_800_000_000_000 },
      { label: "每周", remainingPercent: null, resetsAtMs: null }
    ]
  }]);
  assert.equal(quota.fetchedAt, 1_000_000);
  JSON.stringify(quota);
  // 统一读取节奏：5 分钟内复用缓存；手动刷新至少间隔 60 秒。
  clock += 30_000;
  await api.quota({ force: true });
  assert.deepEqual(calls, [false], "60 秒内的手动刷新直接用缓存");
  clock += 31_000;
  await api.quota({ force: true });
  assert.deepEqual(calls, [false, true]);
  clock += 4 * 60_000;
  await api.quota();
  assert.deepEqual(calls, [false, true], "5 分钟内不主动读取");
});

test("Antigravity 宿主接口：找不到任何额度来源时降级为 unavailable 提示而不报错；Fiber 扫描有上限，找不到时一段时间内不重扫", async () => {
  const api = createAntigravityHostApi({ document: { getElementById: () => ({}), body: null } });
  const missing = await api.quota();
  assert.deepEqual(missing.providers.map((provider) => [provider.id, provider.state]), [["antigravity", "unavailable"]]);
  assert.match(missing.providers[0].message, /没找到可读的额度来源/);
  const view = quotaView(missing, { hostId: "antigravity" });
  assert.equal(view.ok, true, "降级提示不是错误");
  assert.equal(view.error, null);
  assert.deepEqual(view.notes.map((note) => note.tone), [""]);
  assert.match((await createAntigravityHostApi({ document: { getElementById: () => ({}), body: null } }).quota({ locale: "en" })).providers[0].message, /No readable quota source/);
  // 一棵很长的 Fiber 链：最多走 8000 个节点；找不到后 60 秒内再次读取不重新遍历。
  let visited = 0;
  const chain = (depth) => {
    let head = null;
    for (let index = 0; index < depth; index += 1) head = { get memoizedProps() { visited += 1; return {}; }, child: head };
    return head;
  };
  let clock = 0;
  const big = createAntigravityHostApi({ document: { getElementById: () => ({ __reactContainer$x: chain(20_000) }), body: null }, now: () => clock });
  assert.equal((await big.quota()).providers[0].state, "unavailable");
  assert.ok(visited <= 8_000, `扫描节点数 ${visited}`);
  const first = visited;
  clock += 61_000;
  await big.quota();
  assert.equal(visited, first * 2, "缓存期满后才重试");
  clock += 10_000;
  const cooled = await big.quota({ force: true });
  assert.equal(visited, first * 2, "60 秒内不重新遍历");
  assert.equal(cooled.nextRefreshAt, 61_000 + 60_000);
});

const quotaGroups = (value) => [{ displayName: "Gemini Models", buckets: [
  { bucketId: "gemini-5h", window: "5h", displayName: "5 hour", remaining: { case: "remainingFraction", value }, resetTime: { seconds: 1_800_000_000n, nanos: 0 }, disabled: false }
] }];

// 2.41 起：Hub 的服务只在 AgentManagerServicesContext 的值里（value.core.cloudCodeService），不再是组件 props 的直接成员；
// 额度结果另外缓存在 react-redux Provider 的 store 里（RTK Query 的 modelQuotaApi）。
function fakeHub241({ cloudCodeService, store, depth = 3 } = {}) {
  const leaf = { memoizedProps: { className: "x" } };
  let inner = leaf;
  for (let index = 0; index < depth; index += 1) inner = { memoizedProps: { children: null }, child: inner };
  const servicesProvider = { memoizedProps: { value: { core: { cloudCodeService, analyticsService: {} }, toolkit: {} }, children: {} }, child: inner };
  const reduxProvider = { memoizedProps: { value: store ? { store, subscription: {} } : null, children: {} }, child: servicesProvider };
  const root = { __reactContainer$abc: { memoizedProps: {}, child: reduxProvider } };
  return { getElementById: (id) => (id === "root" ? root : null), body: null };
}

function fakeQuotaStore(queries) {
  return { getState: () => ({ modelQuotaApi: { queries, mutations: {} }, other: {} }), subscribe: () => () => {}, dispatch() { throw new Error("只读，不应派发"); } };
}

test("Antigravity 宿主接口：2.41 结构下从服务 Context 的 core.cloudCodeService 读额度（新旧两种结构同一套探测）", async () => {
  const calls = [];
  const cloudCodeService = {
    async retrieveUserQuotaSummary(force) { calls.push(force); return { response: { groups: quotaGroups(0.4) }, overageInfo: { enabled: false } }; }
  };
  const store = fakeQuotaStore({ all: { status: "fulfilled", endpointName: "getModelQuota", data: { groups: quotaGroups(0.9), isInitialized: true } } });
  const api = createAntigravityHostApi({ document: fakeHub241({ cloudCodeService, store }), now: () => 5_000 });
  const quota = await api.quota();
  assert.deepEqual(calls, [false]);
  assert.equal(quota.providers[0].windows[0].remainingPercent, 40, "有客户端时优先用客户端（能强制刷新）");
  assert.equal(quota.stale, undefined);
});

test("Antigravity 宿主接口：没有客户端时退到 Hub 的额度缓存（只读 store，不派发），优先不分范围的那一份", async () => {
  const store = fakeQuotaStore({
    "scope:agent": { status: "fulfilled", endpointName: "getModelQuota", fulfilledTimeStamp: 3_000, data: { groups: quotaGroups(0.1), isInitialized: true } },
    all: { status: "fulfilled", endpointName: "getModelQuota", fulfilledTimeStamp: 4_000, data: { groups: quotaGroups(0.75), description: "", isInitialized: true } },
    "getMcpServerStates(undefined)": { status: "fulfilled", data: { states: [] } }
  });
  const api = createAntigravityHostApi({ document: fakeHub241({ store }), now: () => 9_000 });
  const quota = await api.quota({ force: true });
  assert.equal(quota.providers[0].state, "ok");
  assert.equal(quota.providers[0].windows[0].remainingPercent, 75);
  assert.equal(quota.fetchedAt, 4_000, "取 Hub 读到这份额度的时间");
});

test("Antigravity 宿主接口：只有额度缓存但 Hub 还没读过额度时提示先打开额度面板", async () => {
  let clock = 0;
  let queries = {};
  const store = { getState: () => ({ modelQuotaApi: { queries } }), subscribe: () => () => {} };
  const api = createAntigravityHostApi({ document: fakeHub241({ store }), now: () => clock });
  const pending = await api.quota();
  assert.equal(pending.providers[0].state, "unavailable");
  assert.match(pending.providers[0].message, /还没加载模型额度/);
  queries = { all: { status: "fulfilled", data: { groups: quotaGroups(0.5), isInitialized: true } } };
  clock += 61_000;
  assert.equal((await api.quota()).providers[0].windows[0].remainingPercent, 50, "Hub 读过之后冷却期满即可显示");
});

test("Antigravity 宿主接口：客户端调用失败且重找不到时退到额度缓存", async () => {
  let calls = 0;
  const cloudCodeService = { async retrieveUserQuotaSummary() { calls += 1; throw new Error("UNAVAILABLE"); } };
  const store = fakeQuotaStore({ all: { status: "fulfilled", fulfilledTimeStamp: 1_000, data: { groups: quotaGroups(0.3), isInitialized: true } } });
  const api = createAntigravityHostApi({ document: fakeHub241({ cloudCodeService, store }), now: () => 2_000 });
  // 重找时同一个客户端仍在：再试一次仍失败，才抛出；客户端彻底消失时用缓存。
  await assert.rejects(api.quota(), /UNAVAILABLE/);
  assert.equal(calls, 2);
  const gone = createAntigravityHostApi({ document: fakeHub241({ store }), now: () => 2_000 });
  assert.equal((await gone.quota()).providers[0].windows[0].remainingPercent, 30);
});

test("圆环下的重置时间用短写法", () => {
  const now = new Date(2026, 10, 24, 10, 0).getTime();
  const at = (minutes) => (now + minutes * 60_000) / 1000;
  assert.equal(shortResetText(at(0.2), now), "即将重置");
  assert.equal(shortResetText(at(45), now), "45m 后");
  assert.equal(shortResetText(at(108), now), "1h48m 后");
  assert.equal(shortResetText(at(120), now), "2h 后");
  assert.equal(shortResetText(new Date(2026, 11, 1, 4, 8).getTime() / 1000, now), "12/1 04:08");
  assert.equal(shortResetText(undefined, now), "");
});

test("0% 用完时仍优先显示重置时间，缺少重置时间才兜底「已用完」", () => {
  const now = new Date(2026, 10, 24, 10, 0).getTime();
  const resetsAt = (now + 110 * 60_000) / 1000;
  assert.equal(barResetText({ remaining: 0, resetsAt }, now, { compact: true }), "1h50m 后");
  assert.equal(barResetText({ remaining: 0, resetsAt }, now, { compact: false }), "1 小时 50 分后重置");
  assert.equal(barResetText({ remaining: 0, resetsAt }, now, { compact: true, locale: "en" }), "in 1h50m");
  assert.equal(barResetText({ remaining: 0, resetsAt: null }, now, { compact: true }), "已用完");
  assert.equal(barResetText({ remaining: 0, resetsAt: null }, now, { compact: true, locale: "en" }), "Depleted");
  assert.equal(barResetText({ remaining: 100, resetsAt }, now, { compact: true }), "未使用");
  assert.equal(barResetText({ remaining: 0, resetsAt, disabled: true }, now, { compact: true }), "不可用");
});

test("额度展示方式：无分组且不超过两个窗口用全宽细条，多分组或多窗口用紧凑两列", () => {
  assert.equal(shouldUseCompactGrid([{ title: "", items: [{}] }]), false);
  assert.equal(shouldUseCompactGrid([{ title: "", items: [{}, {}] }]), false);
  assert.equal(shouldUseCompactGrid([{ title: "", items: [{}, {}, {}] }]), true);
  assert.equal(shouldUseCompactGrid([{ title: "Gemini 模型", items: [{}, {}] }, { title: "Claude / GPT 模型", items: [{}, {}] }]), true);
  assert.equal(shouldUseRings, shouldUseCompactGrid);
  // 长自定义窗口名回退时返回完整字符串，由样式里的 text-overflow:ellipsis 截断不撑破两列。
  assert.equal(antigravityWindowLabel("custom", "Claude Opus Extended Context Window"), "Claude Opus Extended Context Window");
});

test("QuotaSnapshot → 分组：宿主自己的 provider 不显示组标题；多 provider 各成一组；读不到的 provider 给出原因，不伪造窗口", () => {
  const codex = { fetchedAt: 1, providers: [{ id: "codex", title: "Codex", iconKey: "openai", plan: "Pro", state: "ok", limitReached: false, windows: [
    { label: "primary", remainingPercent: 75, resetsAtMs: 1_800_000_000_000, windowSeconds: 18_000 },
    { label: "", remainingPercent: null, resetsAtMs: null, windowSeconds: 604_800 }
  ] }] };
  const view = quotaView(codex, { hostId: "codex" });
  assert.deepEqual(view.sections, [{ title: "", plan: "", icon: "openai", items: [
    { label: "5 小时", hint: "primary", remaining: 75, resetsAt: 1_800_000_000, disabled: false },
    { label: "每周", hint: "", remaining: null, resetsAt: null, disabled: false }
  ] }]);
  assert.deepEqual([view.ok, view.plan, view.limitReached], [true, "Pro", false]);
  assert.deepEqual(usageSections(null), []);

  const multi = quotaView({ fetchedAt: 1, providers: [
    { id: "claude", title: "Claude", plan: " Max ", state: "ok", windows: [{ label: "5h", remainingPercent: 120.4, resetsAtMs: 1_800_000_100_000 }, { label: "周", remainingPercent: -3, resetsAtMs: "bad" }] },
    { id: "kimi", title: "Kimi", state: "unavailable", message: "这个 Provider 的额度来源还没有接入", windows: [] },
    { id: "codex-work", title: "Codex", state: "denied", windows: [] },
    { id: "gemini", title: "Gemini", state: "error", message: "网络错误", windows: [] }
  ] }, { hostId: "t3-code" });
  assert.deepEqual(multi.sections.map((section) => [section.title, section.plan]), [["Claude", "Max"]]);
  assert.deepEqual(multi.sections[0].items, [
    { label: "5h", hint: "", remaining: 100, resetsAt: 1_800_000_100, disabled: false },
    { label: "周", hint: "", remaining: 0, resetsAt: null, disabled: false }
  ], "剩余百分比钳到 0..100，非数字重置时间置空");
  assert.deepEqual(multi.notes, [
    { text: "Kimi：这个 Provider 的额度来源还没有接入", tone: "" },
    { text: "Gemini：网络错误", tone: "warn" },
    { text: "已关闭额度读取：Codex", tone: "" }
  ]);
  const none = quotaView({ providers: [{ id: "t3-code", title: "T3 Code", state: "error", message: "读取 T3 Code 的 Provider 设置失败", windows: [] }] }, { hostId: "t3-code" });
  assert.deepEqual([none.ok, none.error, none.sections], [false, "读取 T3 Code 的 Provider 设置失败", []]);
});

test("关闭额度读取按状态合并并保留名称，其他错误独立展示，连续失败不会沿用过期原因", () => {
  const providers = [
    { title: "Codex (AIRouter)", state: "denied", message: "权限已关闭" },
    { title: "Other", state: "error", message: "读取失败 · 请稍后再试" },
    { id: "Claude", state: "denied" }
  ];
  const view = quotaView({ providers });
  assert.equal(view.ok, false);
  assert.deepEqual(view.notes, [
    { text: "Other：读取失败 · 请稍后再试", tone: "warn" },
    { text: "已关闭额度读取：Codex (AIRouter)、Claude", tone: "" }
  ]);
  assert.deepEqual(failedUsageData(view, "offline").notes, []);
  const en = quotaView({ providers: providers.filter((provider) => provider.state === "denied") }, { locale: "en" });
  assert.equal(en.ok, true);
  assert.deepEqual(en.notes, [{ text: "Usage access off: Codex (AIRouter), Claude", tone: "" }]);
});

test("remainingColor 从绿经橙到红连续过渡，端点就是宿主的语义色", () => {
  assert.equal(remainingColor(100), "color-mix(in oklch, var(--bar-good) 100%, var(--bar-mid))");
  assert.equal(remainingColor(75), "color-mix(in oklch, var(--bar-good) 50%, var(--bar-mid))");
  assert.equal(remainingColor(50), "color-mix(in oklch, var(--bar-good) 0%, var(--bar-mid))");
  assert.equal(remainingColor(25), "color-mix(in oklch, var(--bar-mid) 50%, var(--bar-low))");
  assert.equal(remainingColor(0), "color-mix(in oklch, var(--bar-mid) 0%, var(--bar-low))");
  assert.equal(remainingColor(33.33), "color-mix(in oklch, var(--bar-mid) 66.7%, var(--bar-low))");
  assert.equal(remainingColor(150), remainingColor(100));
  assert.equal(remainingColor(-5), remainingColor(0));
  assert.equal(remainingColor(null), null);
  assert.equal(remainingColor(Number.NaN), null);
});

test("多 provider 分组带套餐：plan 单独成字段（显示为灰色标签），不拼进标题", () => {
  const [section] = usageSections({ providers: [{ id: "claude-work", title: "Claude (work)", plan: " Pro ", state: "ok", windows: [{ label: "周", remainingPercent: 80 }] }] });
  assert.equal(section.title, "Claude (work)");
  assert.equal(section.plan, "Pro");
  const [bare] = usageSections({ providers: [{ id: "codex-x", title: "Codex", state: "ok", windows: [{ label: "30天", remainingPercent: 100 }] }] });
  assert.equal(bare.plan, "");
});

test("分组标题的品牌图标：显式 icon 优先，否则按来源 id 推断；Antigravity 适配器输出归一化 providers 并固定 antigravity 图标", () => {
  const normalizedAgy = normalizeAntigravityQuota({
    groups: [{ displayName: "Gemini Models", buckets: [{ bucketId: "w", displayName: "Weekly", window: "weekly", remaining: { case: "remainingFraction", value: 0.5 }, resetTime: null }] }]
  });
  const window = [{ label: "周", remainingPercent: 50 }];
  const sections = usageSections({ providers: [
    { id: "codex-work", title: "Codex", state: "ok", windows: window },
    { id: "claude-work", title: "Claude (work)", state: "ok", windows: window },
    { id: "antigravity", title: "Antigravity", state: "ok", windows: window },
    { id: "kimi", title: "Kimi", state: "ok", windows: window },
    { id: "kimi", iconKey: "claude", title: "X", state: "ok", windows: window },
    { id: "codex", iconKey: "<svg onload=alert(1)>", title: "Y", state: "ok", windows: window },
    ...normalizedAgy.providers
  ] });
  assert.deepEqual(sections.map((s) => s.icon), ["openai", "claude", "antigravity", "", "claude", "openai", "antigravity"]);
});

test("宿主原生数据也是左 5h 右 周：Antigravity 适配器归一化桶、Codex limits 按窗口长度排", async () => {
  assert.deepEqual(["5h", "weekly", "daily", "30m", "junk"].map(antigravityWindowSeconds), [18000, 604800, 86400, 1800, null]);
  const normalizedAgy = normalizeAntigravityQuota({
    groups: [{ displayName: "Gemini Models", buckets: [
      { bucketId: "gemini-w", displayName: "Weekly", window: "weekly", remaining: { case: "remainingFraction", value: 0.99 }, resetTime: null },
      { bucketId: "gemini-5", displayName: "5h", window: "5h", remaining: { case: "remainingFraction", value: 0.98 }, resetTime: null }
    ] }]
  });
  const [agy] = usageSections(normalizedAgy);
  assert.deepEqual(agy.items.map((item) => item.remaining), [98, 99]);
  const [codex] = usageSections({ providers: [{ id: "codex", title: "Codex", state: "ok", windows: [
    { label: "", remainingPercent: 60, resetsAtMs: null, windowSeconds: 604_800 },
    { label: "", remainingPercent: 97, resetsAtMs: null, windowSeconds: 18_000 }
  ] }] });
  assert.deepEqual(codex.items.map((item) => item.remaining), [97, 60]);
});

// Stage 2 CR P1-09：初次读取失败后不绕过冷却；同一时刻的多次刷新共享一次读取。
test("Antigravity 宿主接口：读取失败同样进入冷却，同一时刻连续 3 次刷新只打一轮接口；冷却后才重试", async () => {
  let calls = 0;
  const service = { async retrieveUserQuotaSummary() { calls += 1; throw Object.assign(new Error("UNAVAILABLE"), { code: "UNAVAILABLE" }); } };
  let clock = 1_000_000;
  const api = createAntigravityHostApi({ document: fakeHubDocument(service), now: () => clock });
  const results = await Promise.allSettled([api.quota({ force: true }), api.quota({ force: true }), api.quota()]);
  assert.ok(results.every((result) => result.status === "rejected" && result.reason.code === "UNAVAILABLE"));
  assert.equal(calls, 2, "一次读取（含页面重载后的一次重找重试）");
  for (let index = 0; index < 3; index += 1) await assert.rejects(api.quota({ force: true }), { code: "UNAVAILABLE" });
  assert.equal(calls, 2, "冷却期内不再打接口，沿用上次的失败");
  clock += 61_000;
  await assert.rejects(api.quota(), { code: "UNAVAILABLE" });
  assert.equal(calls, 4, "冷却期满后才重试");
});
