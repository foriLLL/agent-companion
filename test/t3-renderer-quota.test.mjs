import assert from "node:assert/strict";
import test from "node:test";
import { readQuota, quotaView } from "../cards/usage/renderer.mjs";
import { QUOTA_CACHE_MS, QUOTA_MIN_REFRESH_MS } from "../src/core/quota.mjs";
import { STALE_MAX_MS, createT3CodeHostApi, findT3ServerConfig, isT3ServerConfig, normalizeT3Quota, windowFamily } from "../src/adapters/t3-code/renderer-quota.mjs";

// T3 Code serverConfig 的真实形状（字段取自 T3 Code Nightly 的 providers[].usageLimits 与 settings.providerInstances）。
function serverConfig({ providers, instances } = {}) {
  return {
    environment: { environmentId: "env-local" },
    settings: {
      providerInstances: instances ?? {
        codex: { driver: "codex", usageAccess: "allowed" },
        antigravity: { driver: "antigravity", enabled: true, usageAccess: "allowed" },
        claudeAgent: { driver: "claudeAgent", enabled: true, usageAccess: "denied", config: { homePath: "/secret/should-not-leak" } }
      }
    },
    providers: providers ?? [
      {
        instanceId: "codex", driver: "codex", enabled: true, status: "ready",
        auth: { status: "authenticated", email: "someone@example.com" },
        usageLimits: {
          checkedAt: "2026-12-16T07:28:22.829Z",
          windows: [
            { id: "primary", kind: "session", label: "Session", usedPercent: 100, resetsAt: "2026-12-16T08:23:11.000Z", windowDurationMins: 300 },
            { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 31, resetsAt: "2026-12-22T20:23:37.000Z", windowDurationMins: 10080 }
          ],
          credentialFingerprint: "fp-should-not-leak"
        }
      },
      { instanceId: "claudeAgent", driver: "claudeAgent", enabled: true, status: "ready", usageLimits: { checkedAt: "2026-12-16T07:27:34.646Z", windows: [], unavailable: { reason: "unsupported" } } },
      { instanceId: "cursor", driver: "cursor", enabled: false, status: "disabled" },
      { instanceId: "opencode", driver: "opencode", enabled: false, status: "disabled", usageLimits: { checkedAt: "2026-12-16T03:23:58.156Z", windows: [], needsUsageAccess: true } },
      {
        instanceId: "antigravity", driver: "antigravity", enabled: true, status: "ready",
        usageLimits: {
          checkedAt: "2026-12-16T07:27:29.693Z",
          windows: [
            { id: "gemini-5h", kind: "session", label: "Session", usedPercent: 7.98, resetsAt: "2026-12-16T11:21:02.000Z", windowDurationMins: 300 },
            { id: "gemini-weekly", kind: "weekly", label: "Weekly", usedPercent: 8.9, resetsAt: "2026-12-21T02:52:04.000Z", windowDurationMins: 10080 },
            { id: "3p-5h", kind: "session", label: "Claude and GPT session", usedPercent: 0, windowDurationMins: 300 },
            { id: "3p-weekly", kind: "weekly", label: "Claude and GPT weekly", usedPercent: 0, windowDurationMins: 10080 }
          ]
        }
      }
    ]
  };
}

// 最小 React 树：#root 上挂 __reactContainer$，HostRoot 的 stateNode.current 指向已提交的树；
// serverConfig 放在某个函数组件的 Hook 链表里（与真实 T3 Code 一致）。
function fakeDocument(config, { staleRoot = false } = {}) {
  const hooks = (values) => values.reduceRight((next, memoizedState) => ({ memoizedState, next, queue: null }), null);
  const filler = Array.from({ length: 30 }, (_, index) => ({ tag: 5, memoizedProps: { className: `n${index}` } }));
  filler.forEach((fiber, index) => { fiber.sibling = filler[index + 1] ?? null; });
  const holder = { tag: 0, memoizedProps: { children: null }, memoizedState: hooks([[1, []], { current: null }, config ?? { unrelated: true }, "x"]) };
  filler.at(-1).child = holder;
  const committed = { tag: 3, child: filler[0] };
  const workInProgress = { tag: 3, child: { tag: 0, memoizedState: hooks([serverConfig({ providers: [{ instanceId: "old", driver: "codex", enabled: true }] })]) } };
  const hostRoot = staleRoot ? workInProgress : committed;
  hostRoot.stateNode = { current: committed };
  const root = { ["__reactContainer$abc"]: hostRoot };
  return { getElementById: (id) => (id === "root" ? root : null), body: null };
}

test("T3 页面额度：只认 serverConfig 的形状", () => {
  assert.equal(isT3ServerConfig(serverConfig()), true);
  assert.equal(isT3ServerConfig({ providers: [], settings: {} }), false, "没有 Provider 实例快照");
  assert.equal(isT3ServerConfig({ providers: [{ instanceId: "codex", driver: "codex" }] }), false, "缺 settings");
  assert.equal(isT3ServerConfig({ providers: [{ id: "codex" }], settings: {} }), false);
  assert.equal(isT3ServerConfig(null), false);
});

test("T3 页面额度：从已提交的树（FiberRoot.current）里的 Hook 状态找到 serverConfig，不读 work-in-progress 树", () => {
  const config = serverConfig();
  assert.equal(findT3ServerConfig(fakeDocument(config)).config, config);
  assert.equal(findT3ServerConfig(fakeDocument(config, { staleRoot: true })).config, config, "容器上的 HostRoot 过期时仍从 stateNode.current 开始");
  assert.equal(findT3ServerConfig(fakeDocument(null)).config, null);
  assert.equal(findT3ServerConfig(fakeDocument(config), { maxFibers: 5 }).config, null, "扫描有上限");
  assert.equal(findT3ServerConfig({ getElementById: () => null, body: null }).config, null);
});

test("T3 页面额度：归一化为 QuotaSnapshot——只读已启用且 usageAccess 为 allowed 的 Provider，denied 只给简短原因", () => {
  const snapshot = normalizeT3Quota(serverConfig(), { now: () => 1 });
  assert.deepEqual(snapshot.providers.map((provider) => [provider.id, provider.state]), [
    ["codex", "ok"], ["claudeAgent", "denied"], ["antigravity", "ok"], ["antigravity:1", "ok"]
  ], "停用的 Provider（cursor / opencode）不出现；Antigravity 两族窗口各成一组");
  const [codex, claude, antigravity, thirdParty] = snapshot.providers;
  assert.equal(codex.iconKey, "codex");
  assert.equal(codex.limitReached, true, "5 小时窗口用完");
  assert.deepEqual(codex.windows, [
    { label: "", remainingPercent: 0, resetsAtMs: Date.parse("2026-12-16T08:23:11.000Z"), windowSeconds: 18_000 },
    { label: "", remainingPercent: 69, resetsAtMs: Date.parse("2026-12-22T20:23:37.000Z"), windowSeconds: 604_800 }
  ], "Session / Weekly 只是复述窗口种类，不再作为补充说明");
  assert.equal(claude.message, "已在 T3 Code 里关闭这个 Provider 的额度读取");
  assert.deepEqual(claude.windows, []);
  assert.deepEqual([antigravity.title, antigravity.iconKey, thirdParty.title, thirdParty.iconKey],
    ["antigravity", "antigravity", "antigravity · Claude and GPT", "antigravity"]);
  assert.deepEqual(antigravity.windows.map((window) => [window.label, window.remainingPercent, window.windowSeconds]), [["", 92, 18_000], ["", 91, 604_800]]);
  assert.deepEqual(thirdParty.windows.map((window) => [window.label, window.remainingPercent, window.windowSeconds, window.resetsAtMs]),
    [["", 100, 18_000, null], ["", 100, 604_800, null]], "族名已在组标题里，窗口名不再重复");
  assert.equal(snapshot.fetchedAt, Date.parse("2026-12-16T07:27:29.693Z"), "取最早的 checkedAt，如实反映数据有多旧");
  const serialized = JSON.stringify(snapshot);
  for (const secret of ["someone@example.com", "fp-should-not-leak", "/secret/should-not-leak"]) assert.equal(serialized.includes(secret), false, secret);

  const view = quotaView(snapshot, { hostId: "t3-code" });
  assert.deepEqual(view.sections.map((section) => section.title), ["codex", "antigravity", "antigravity · Claude and GPT"]);
  assert.equal(view.limitReached, false, "Codex 用完、Antigravity 还有余量：不是全局不可用");
  assert.deepEqual(view.notes.map((note) => [note.text, note.tone]), [
    ["codex：额度已用完，重置前不可用", "bad"],
    ["claudeAgent：已在 T3 Code 里关闭这个 Provider 的额度读取", ""]
  ], "用完的提示只点名用完的 Provider");
});

test("T3 页面额度：授权缺省 / 拼错、需要授权、不支持、读取失败、还没读到时各自如实降级", () => {
  const config = serverConfig({
    instances: {
      a: { usageAccess: "Allowd" }, b: { usageAccess: "allowed" }, c: { usageAccess: "allowed" }, d: { usageAccess: "allowed" }, e: { usageAccess: "allowed" }, f: { usageAccess: "allowed" }
    },
    providers: [
      { instanceId: "a", driver: "codex", enabled: true, usageLimits: { windows: [{ usedPercent: 1, windowDurationMins: 300 }] } },
      { instanceId: "b", driver: "opencode", enabled: true, usageLimits: { windows: [], needsUsageAccess: true } },
      { instanceId: "c", driver: "claudeAgent", enabled: true, usageLimits: { windows: [], unavailable: { reason: "unsupported" } } },
      { instanceId: "d", driver: "codex", enabled: true, usageLimits: { windows: [], unavailable: { reason: "probeFailed", message: "Could not check Codex right now." } } },
      { instanceId: "e", driver: "antigravity", enabled: true },
      { instanceId: "f", driver: "kiro", enabled: true, usageLimits: { windows: [] } },
      { instanceId: "g", driver: "pi", enabled: true, usageLimits: { windows: [{ usedPercent: 1 }] } }
    ]
  });
  const states = normalizeT3Quota(config, { locale: "en" }).providers.map((provider) => [provider.id, provider.state, provider.message]);
  assert.deepEqual(states, [
    ["a", "unavailable", "T3 Code hasn't confirmed usage access for this provider"],
    ["b", "unavailable", "Allow usage access for this provider in T3 Code first"],
    ["c", "unavailable", "This provider doesn't report usage limits"],
    ["d", "error", "Could not check Codex right now."],
    ["e", "unavailable", "T3 Code hasn't loaded usage for this provider yet"],
    ["f", "unavailable", "No usage windows reported yet"],
    ["g", "unavailable", "T3 Code hasn't confirmed usage access for this provider"]
  ]);
  const none = normalizeT3Quota(serverConfig({ providers: [{ instanceId: "x", driver: "codex", enabled: false }] }), { now: () => 7 });
  assert.deepEqual([none.fetchedAt, none.providers[0].state, none.providers[0].message], [7, "unavailable", "T3 Code 没有已启用的 Provider"]);
});

test("T3 页面额度：读取节奏——缓存 5 分钟、手动至少间隔 60 秒、页面读不到时带 fallback 并按冷却重找", async () => {
  let clock = 1_000_000;
  let current = null;
  let scans = 0;
  const document = {
    getElementById(id) {
      if (id !== "root") return null;
      scans += 1;
      return fakeDocument(current).getElementById("root");
    },
    body: null
  };
  const api = createT3CodeHostApi({ document, now: () => clock });
  assert.equal(api.id, "t3-code");
  assert.equal(typeof api.quota, "function");

  const missing = await api.quota();
  assert.equal(missing.fallback, "backend", "页面读不到：交给后台");
  assert.equal(missing.providers[0].state, "unavailable");
  assert.equal(scans, 1);
  current = serverConfig();
  clock += 1_000;
  assert.equal((await api.quota({ force: true })).fallback, "backend", "60 秒内不重找");
  assert.equal(scans, 1);
  clock += QUOTA_MIN_REFRESH_MS;
  const first = await api.quota();
  assert.equal(scans, 2);
  assert.equal(first.fallback, undefined);
  assert.deepEqual(first.providers.map((provider) => provider.id), ["codex", "claudeAgent", "antigravity", "antigravity:1"]);
  assert.equal(first.nextRefreshAt, clock + QUOTA_MIN_REFRESH_MS);

  // 缓存期内不重扫；手动刷新满 60 秒才重扫；满 5 分钟自动重扫。
  current = serverConfig({ providers: [{ instanceId: "codex", driver: "codex", enabled: true, usageLimits: { checkedAt: "2026-12-16T09:00:00.000Z", windows: [{ usedPercent: 50, windowDurationMins: 300 }] } }] });
  clock += 10_000;
  assert.equal((await api.quota()).providers.length, 4);
  assert.equal((await api.quota({ force: true })).providers.length, 4);
  assert.equal(scans, 2);
  clock += QUOTA_MIN_REFRESH_MS;
  assert.equal((await api.quota({ force: true })).providers.length, 1);
  assert.equal(scans, 3);
  clock += QUOTA_CACHE_MS - 1;
  await api.quota();
  assert.equal(scans, 3);
  clock += 1;
  await api.quota();
  assert.equal(scans, 4);

  // 之前读到过、这次页面里找不到（例如页面重载中）：沿用上一份并标记 stale，不切去后台。
  current = null;
  clock += QUOTA_CACHE_MS;
  const stale = await api.quota();
  assert.equal(stale.stale, true);
  assert.equal(stale.fallback, undefined);
  assert.equal(stale.providers[0].id, "codex");

  // 并发调用共享同一次读取。
  current = serverConfig();
  clock += QUOTA_CACHE_MS;
  const before = scans;
  await Promise.all([api.quota(), api.quota({ force: true }), api.quota()]);
  assert.equal(scans, before + 1);
});

test("额度卡片 readQuota：页面优先；页面快照声明 fallback: backend 时改问后台，后台失败时退回页面的原因", async () => {
  const calls = [];
  const rpc = async (method, params) => { calls.push([method, params]); return { fetchedAt: 1, providers: [{ id: "codex", title: "Codex", state: "ok", windows: [] }] }; };
  const pageOk = { fetchedAt: 2, providers: [{ id: "antigravity", state: "ok", windows: [] }] };
  assert.equal(await readQuota({ host: { quota: async () => pageOk }, rpc }), pageOk);
  assert.deepEqual(calls, [], "页面读到了就不打后台");

  const pageMissing = { fetchedAt: 3, providers: [{ id: "t3-code", state: "unavailable", message: "页面读不到" }], fallback: "backend" };
  const viaBackend = await readQuota({ host: { quota: async () => pageMissing }, rpc, force: true });
  assert.equal(viaBackend.providers[0].id, "codex");
  assert.deepEqual(calls, [["status", { force: true }]]);

  const failing = async () => { throw new Error("backend down"); };
  const fallbackFailed = await readQuota({ host: { quota: async () => pageMissing }, rpc: failing });
  assert.equal(fallbackFailed.providers[0].message, "页面读不到");
  assert.equal("fallback" in fallbackFailed, false);

  const aborted = async () => { throw Object.assign(new Error("aborted"), { code: "ABORTED" }); };
  await assert.rejects(readQuota({ host: { quota: async () => pageMissing }, rpc: aborted }), { code: "ABORTED" }, "取消类错误照常向上抛");

  calls.length = 0;
  await readQuota({ host: null, rpc });
  assert.deepEqual(calls, [["status", {}]], "宿主不提供页面额度：直接问后台");
});

test("T3 页面额度：额度族只去掉种类词，不认识具体 Provider", () => {
  assert.deepEqual(["Session", "Weekly", "Claude and GPT session", "Claude and GPT weekly", "Pro monthly", "", undefined, "Fast tier"].map(windowFamily),
    ["", "", "Claude and GPT", "Claude and GPT", "Pro", "", "", "Fast tier"]);
  // 只有一族（含窗口名各不相同但都只是种类词）时不拆组。
  const single = normalizeT3Quota(serverConfig({
    instances: { x: { usageAccess: "allowed" } },
    providers: [{ instanceId: "x", driver: "codex", displayName: "Codex", enabled: true, usageLimits: { windows: [
      { label: "Session", usedPercent: 1, windowDurationMins: 300 }, { label: "Weekly", usedPercent: 2, windowDurationMins: 10080 }] } }]
  }));
  assert.deepEqual(single.providers.map((provider) => [provider.id, provider.title, provider.windows.length]), [["x", "Codex", 2]]);
});

test("CR：额度百分比为 null / 缺省时是未知，不当作剩余 100%；全部用完才是全局不可用", () => {
  const config = serverConfig({
    instances: { codex: { usageAccess: "allowed" }, claudeAgent: { usageAccess: "allowed" } },
    providers: [
      { instanceId: "codex", driver: "codex", enabled: true, usageLimits: { windows: [
        { usedPercent: null, windowDurationMins: 300 }, { windowDurationMins: 10080 }, { usedPercent: "", windowDurationMins: 60 }, { usedPercent: "40", windowDurationMins: null }
      ] } },
      { instanceId: "claudeAgent", driver: "claudeAgent", enabled: true, usageLimits: { windows: [{ usedPercent: 100, windowDurationMins: 300 }] } }
    ]
  });
  const snapshot = normalizeT3Quota(config, { now: () => 1 });
  const codex = snapshot.providers.find((provider) => provider.id === "codex");
  assert.deepEqual(codex.windows.map((window) => window.remainingPercent), [null, null, null, 60]);
  assert.equal(codex.limitReached, undefined, "未知不算用完");
  const view = quotaView(snapshot, { hostId: "t3-code" });
  assert.equal(view.limitReached, false);
  assert.ok(view.sections[0].items.every((item) => item.remaining !== 100), "不会误显示剩余 100%");

  const allOut = quotaView({ fetchedAt: 1, providers: snapshot.providers.filter((provider) => provider.id === "claudeAgent") }, { hostId: "t3-code" });
  assert.equal(allOut.limitReached, true, "能读到的都用完了：全局提示");
  assert.deepEqual(allOut.notes, []);
});

test("CR：Provider 在设置里停用、全部停用（空配置）或撤销授权时立即清掉旧窗口；找不到配置时旧快照有寿命", async () => {
  // settings.providerInstances[id].enabled === false：快照还没刷新也不显示。
  const disabled = serverConfig({ instances: { codex: { usageAccess: "allowed", enabled: false }, antigravity: { usageAccess: "allowed" } } });
  assert.deepEqual(normalizeT3Quota(disabled, { now: () => 1 }).providers.map((provider) => provider.id), ["claudeAgent", "antigravity", "antigravity:1"], "codex 在设置里停用：不出现");

  // 空配置是真实配置：认得出，且不被当成「没找到」。
  const empty = { providers: [], settings: { providerInstances: {} } };
  assert.equal(isT3ServerConfig(empty), true);
  assert.equal(isT3ServerConfig({ providers: [], settings: { providerInstances: [] } }), false);

  let clock = 5_000_000;
  let current = serverConfig();
  const document = { getElementById: (id) => (id === "root" ? fakeDocument(current).getElementById("root") : null), body: null };
  const api = createT3CodeHostApi({ document, now: () => clock });
  assert.equal((await api.quota()).providers[0].state, "ok");

  current = empty;
  clock += QUOTA_MIN_REFRESH_MS;
  const cleared = await api.quota({ force: true });
  assert.equal(cleared.stale, undefined, "读到空配置：按新配置显示，不沿用旧窗口");
  assert.deepEqual(cleared.providers.map((provider) => provider.state), ["unavailable"]);

  current = serverConfig({ instances: { codex: { usageAccess: "denied" }, antigravity: { usageAccess: "allowed" }, claudeAgent: { usageAccess: "denied" } } });
  clock += QUOTA_MIN_REFRESH_MS;
  const revoked = await api.quota({ force: true });
  assert.equal(revoked.providers.find((provider) => provider.id === "codex").state, "denied", "撤销授权立即生效");

  // 页面里找不到配置：短时间内沿用（stale），超过 STALE_MAX_MS 后丢弃并改问后台。
  current = null;
  clock += QUOTA_MIN_REFRESH_MS;
  const stale = await api.quota({ force: true });
  assert.equal(stale.stale, true);
  assert.equal(stale.fallback, undefined);
  clock += STALE_MAX_MS;
  const expired = await api.quota();
  assert.equal(expired.fallback, "backend", "旧快照过期：改问后台");
  assert.equal(expired.stale, undefined);
  assert.equal(expired.providers[0].state, "unavailable");
});
