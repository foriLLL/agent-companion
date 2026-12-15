import test from "node:test";
import { buildCodexLaunchEnvironment } from "../src/launcher.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { codexCliCandidates, normalizeCodexRateLimits, readCodexRateLimits, resolveCodexCli } from "../cards/usage/codex-usage.mjs";
import { createService } from "../cards/usage/service.mjs";
import { createCodexQuotaService, resolveCodexQuotaProxyPort as resolveProxyPort } from "../src/adapters/codex/index.mjs";
import { barResetText, failedUsageData, remainingColor, remainingTone, resetText, shortResetText, shouldUseCompactGrid, shouldUseRings, usageSections, windowLabel } from "../cards/usage/renderer.mjs";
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
  assert.equal((await pending).ok, false);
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
  assert.equal(first.ok, true);
  assert.equal(first.plan, "Pro");
  assert.equal(first.proxyPort, 7890);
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
  assert.equal(failed.ok, false);
  assert.match(failed.error, /network down/);

  fail = false;
  clock += 61_000;
  assert.equal((await status({ force: true })).ok, true);
  fail = true;
  clock += 6 * 60_000;
  const stale = await status({});
  assert.equal(stale.ok, true);
  assert.equal(stale.stale, true);
  assert.match(stale.error, /network down/);
  assert.equal(stale.limits.length, 2);

  const missing = createCodexQuotaService({ resolveCliImpl: () => null, inspectProxy: async () => ({}) });
  assert.equal((await missing.methods.status({}, { signal: new AbortController().signal })).code, "CODEX_CLI_NOT_FOUND");
});

test("额度卡片只经宿主额度服务读取：没有 api.quota 时返回不可用，绝不回退到别的宿主的 CLI", async () => {
  const signal = new AbortController().signal;
  const unavailable = createService({});
  assert.deepEqual(await unavailable.methods.status({}, { signal }),
    { ok: false, code: "QUOTA_UNAVAILABLE", error: "当前宿主没有可从后台读取的额度来源", limits: [] });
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
  const fresh = { ok: true, fetchedAt: 1, limits: [{ id: "a" }] };
  const once = failedUsageData(fresh, "bridge down");
  assert.deepEqual([once.ok, once.stale, once.error, once.limits.length], [false, true, "bridge down", 1]);
  const twice = failedUsageData(once, "still down");
  assert.deepEqual([twice.ok, twice.stale, twice.error, twice.limits.length], [false, true, "still down", 1]);
  // 从没成功过：没有旧数据可显示，不标记 stale。
  const never = failedUsageData(failedUsageData(null, ""), "again");
  assert.deepEqual([never.ok, never.stale, never.limits], [false, false, []]);
  assert.equal(failedUsageData(null, "").error, "读取失败，请稍后重试");
  assert.equal(failedUsageData({ ok: false, code: "CODEX_CLI_NOT_FOUND", limits: [] }, "x").stale, false);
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
  const api = createAntigravityHostApi({ document: fakeHubDocument(service) });
  assert.equal(api.id, "antigravity");
  const quota = await api.quota({ force: true });
  assert.deepEqual(calls, [true]);
  assert.equal(quota.ok, true);
  assert.deepEqual(quota.providers, [{
    id: "antigravity",
    icon: "antigravity",
    title: "Gemini 模型",
    plan: "",
    items: [
      { label: "5 小时", hint: "5 hour", remaining: 95, resetsAt: 1_800_000_000, disabled: false },
      { label: "每周", hint: "", remaining: null, resetsAt: null, disabled: false }
    ]
  }]);
  assert.deepEqual(quota.groups[0].buckets, [
    { id: "gemini-5h", window: "5h", name: "5 hour", remaining: 0.95, resetsAt: 1_800_000_000, description: "", disabled: false },
    { id: "gemini-weekly", window: "weekly", name: "", remaining: null, resetsAt: null, description: "", disabled: false }
  ]);
  JSON.stringify(quota);
  await api.quota();
  assert.deepEqual(calls, [true, false]);
});

test("Antigravity 宿主接口：找不到客户端时报 HOST_API_MISSING", async () => {
  const api = createAntigravityHostApi({ document: { getElementById: () => ({}), body: null } });
  await assert.rejects(api.quota(), (error) => error.code === "HOST_API_MISSING");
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

test("额度分组：Codex / Antigravity 原有数据形状不变；可选的 providers（多 provider 宿主）各成一组并排在前面", () => {
  // Codex 单 provider：没有 providers 字段时与改动前完全一致（一组无标题，剩余 = 100 - 已用）。
  const codex = { ok: true, limits: [{ windowMinutes: 300, usedPercent: 25, resetsAt: 1_800_000_000, scope: "primary" }, { windowMinutes: 10_080, usedPercent: null, resetsAt: null }] };
  assert.deepEqual(usageSections(codex), [{ title: "", items: [
    { label: "5 小时", hint: "primary", remaining: 75, resetsAt: 1_800_000_000, disabled: false },
    { label: "每周", hint: "", remaining: null, resetsAt: null, disabled: false }
  ] }]);
  assert.deepEqual(usageSections({ ...codex, providers: [] }), usageSections(codex), "空 providers 不影响原有分组");
  assert.deepEqual(usageSections(null), []);

  const multi = usageSections({
    ...codex,
    providers: [
      { title: "Claude · Max", items: [{ label: "5h", hint: "5-hour", remaining: 120.4, resetsAt: 1_800_000_100 }, { label: "周", remaining: -3, resetsAt: "bad" }] },
      { title: "Kimi", items: [] },
      null,
      { title: "Codex · Pro", items: [{ label: "5h", remaining: 33.6, resetsAt: null, disabled: 1 }] }
    ]
  });
  assert.deepEqual(multi.map((section) => section.title), ["Claude · Max", "Codex · Pro", ""], "空 provider 与坏数据跳过，原有 limits 接在后面");
  assert.deepEqual(multi[0].items, [
    { label: "5h", hint: "5-hour", remaining: 100, resetsAt: 1_800_000_100, disabled: false },
    { label: "周", hint: "", remaining: 0, resetsAt: null, disabled: false }
  ], "剩余百分比钳到 0..100，非数字重置时间置空");
  assert.deepEqual(multi[1].items[0], { label: "5h", hint: "", remaining: 34, resetsAt: null, disabled: true });
  assert.equal(shouldUseCompactGrid(multi), true, "多分组用紧凑两列");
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
  const [section] = usageSections({ providers: [{ title: "Claude (work)", plan: " Pro ", items: [{ label: "周", remaining: 80 }] }] });
  assert.equal(section.title, "Claude (work)");
  assert.equal(section.plan, "Pro");
  const [bare] = usageSections({ providers: [{ title: "Codex", items: [{ label: "30天", remaining: 100 }] }] });
  assert.equal(bare.plan, "");
});

test("分组标题的品牌图标：显式 icon 优先，否则按来源 id 推断；Antigravity 适配器输出归一化 providers 并固定 antigravity 图标", () => {
  const normalizedAgy = normalizeAntigravityQuota({
    groups: [{ displayName: "Gemini Models", buckets: [{ bucketId: "w", displayName: "Weekly", window: "weekly", remaining: { case: "remainingFraction", value: 0.5 }, resetTime: null }] }]
  });
  const sections = usageSections({ providers: [
    { id: "codex-work", title: "Codex", items: [{ label: "30天", remaining: 100 }] },
    { id: "claude-work", title: "Claude (work)", items: [{ label: "周", remaining: 80 }] },
    { id: "antigravity", title: "Antigravity", items: [{ label: "周", remaining: 99 }] },
    { id: "kimi", title: "Kimi", items: [{ label: "周", remaining: 50 }] },
    { id: "kimi", icon: "claude", title: "X", items: [{ label: "周", remaining: 50 }] },
    { id: "codex", icon: "<svg onload=alert(1)>", title: "Y", items: [{ label: "周", remaining: 50 }] },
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
  const [codex] = usageSections({ limits: [
    { id: "s", scope: null, windowMinutes: 10080, usedPercent: 40, resetsAt: null },
    { id: "p", scope: null, windowMinutes: 300, usedPercent: 3, resetsAt: null }
  ] });
  assert.deepEqual(codex.items.map((item) => item.remaining), [97, 60]);
});
