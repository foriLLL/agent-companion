import assert from "node:assert/strict";
import test from "node:test";
import { createQuotaCache } from "../src/core/quota.mjs";
import { createT3CodeQuotaService, resolveT3QuotaIdentity } from "../src/adapters/t3-code/quota.mjs";
import { join, resolve } from "node:path";
import { readT3ProviderSettings } from "../src/adapters/t3-code/settings.mjs";

const LIMITS = { rateLimits: { planType: "pro", primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_800_000_000 } } };

function settingsOf(providerInstances) {
  return async () => {
    const result = await readT3ProviderSettings({ dataDir: "/nope", readFileImpl: async () => JSON.stringify({ providerInstances }) });
    return result;
  };
}

// Stage 2 CR P0-07：未知授权、无效 Home 都不能启动 CLI，也不能退回默认账号。
test("T3 额度：usageAccess 不是明确的 allowed（缺省 / unknown / 拼错）时 unavailable，且绝不启动 Codex CLI", async (t) => {
  const reads = [];
  const service = createT3CodeQuotaService({
    home: "/home/tester", env: { CODEX_HOME: "/home/tester/.codex-default" },
    readSettingsImpl: settingsOf({
      unknown: { driver: "codex", usageAccess: "unknown", config: { homePath: "/srv/codex-a" } },
      absent: { driver: "codex", config: { homePath: "/srv/codex-b" } },
      typo: { driver: "codex", usageAccess: "Allowd" },
      numeric: { driver: "codex", usageAccess: 1 }
    }),
    resolveCliImpl: () => "/usr/local/bin/codex",
    readImpl: async ({ env }) => { reads.push(env.CODEX_HOME); return LIMITS; }
  });
  t.after(() => service.dispose());
  const result = await service.methods.status({}, {});
  assert.deepEqual(result.providers.map(({ id, state }) => [id, state]), [["unknown", "unavailable"], ["absent", "unavailable"], ["typo", "unavailable"], ["numeric", "unavailable"]]);
  assert.ok(result.providers.every((provider) => /没有确认允许/.test(provider.message)));
  assert.deepEqual(reads, [], "没有明确授权：一次 CLI 都不启动");
});

test("T3 额度：显式配置的 Home 无效（相对路径、空白、非字符串）时 unavailable，绝不继承进程环境里的默认 CODEX_HOME", async (t) => {
  const reads = [];
  const service = createT3CodeQuotaService({
    home: "/home/tester", env: { CODEX_HOME: "/home/tester/.codex-default", PATH: "/usr/bin" },
    readSettingsImpl: settingsOf({
      relative: { driver: "codex", usageAccess: "allowed", homePath: "relative/path" },
      dotted: { driver: "codex", usageAccess: "allowed", config: { homePath: "./codex" } },
      objectHome: { driver: "codex", usageAccess: "allowed", config: { homePath: { path: "/srv" } } },
      tilde: { driver: "codex", usageAccess: "allowed", config: { homePath: "~/codex-tilde" } }
    }),
    resolveCliImpl: () => "/usr/local/bin/codex",
    readImpl: async ({ env }) => { reads.push(env.CODEX_HOME); return LIMITS; }
  });
  t.after(() => service.dispose());
  const result = await service.methods.status({}, {});
  const states = Object.fromEntries(result.providers.map(({ id, state }) => [id, state]));
  assert.deepEqual(states, { relative: "unavailable", dotted: "unavailable", objectHome: "unavailable", tilde: "ok" });
  assert.deepEqual(reads, [resolve("/home/tester/codex-tilde")], "只有能确认的 Home 才读取，且子进程里显式写 CODEX_HOME");
  assert.equal(resolveT3QuotaIdentity({ driver: "codex", usageAccess: "allowed" }, { env: {}, home: "/h" }).codexHome, join("/h", ".codex"));
});

test("T3 额度：读取失败只沿用同一身份（实例、Home、授权）上一次成功的窗口，换了实例 / Home 不会顶替", async (t) => {
  let clock = 1_000_000;
  let instances = { work: { driver: "codex", usageAccess: "allowed", config: { homePath: "/srv/work" } } };
  let fail = false;
  const service = createT3CodeQuotaService({
    home: "/home/tester", env: {}, now: () => clock, cacheMs: 10, minRefreshMs: 1,
    readSettingsImpl: async () => readT3ProviderSettings({ dataDir: "/nope", readFileImpl: async () => JSON.stringify({ providerInstances: instances }) }),
    resolveCliImpl: () => "/usr/local/bin/codex",
    readImpl: async () => { if (fail) throw new Error("network down"); return LIMITS; }
  });
  t.after(() => service.dispose());
  const first = await service.methods.status({}, {});
  assert.equal(first.providers[0].state, "ok");
  // 同一身份失败：沿用窗口并标 stale。
  fail = true;
  clock += 100;
  const same = await service.methods.status({}, {});
  assert.equal(same.stale, true);
  assert.equal(same.providers[0].state, "ok");
  assert.equal(same.providers[0].windows.length, 1);
  // 同一个实例 id 换了 Home：不能拿旧 Home 的窗口顶替。
  instances = { work: { driver: "codex", usageAccess: "allowed", config: { homePath: "/srv/other" } } };
  clock += 100;
  const moved = await service.methods.status({}, {});
  assert.equal(moved.stale, undefined);
  assert.equal(moved.providers[0].state, "error");
  assert.deepEqual(moved.providers[0].windows, []);
  // 换成另一个实例：同样不顶替。
  fail = false;
  instances = { work: { driver: "codex", usageAccess: "allowed", config: { homePath: "/srv/work" } } };
  clock += 100;
  await service.methods.status({}, {});
  fail = true;
  instances = { personal: { driver: "codex", usageAccess: "allowed", config: { homePath: "/srv/work-2" } } };
  clock += 100;
  const other = await service.methods.status({}, {});
  assert.deepEqual(other.providers.map(({ id, state }) => [id, state]), [["personal", "error"]]);
});

// Stage 2 CR P1-09（后台部分）：失败同样进入冷却；刷新进行中的并发读取等待同一次读取，不先拿旧快照。
test("额度缓存：失败也进入冷却、并发读取共享进行中的读取", async () => {
  let clock = 0;
  let calls = 0;
  let release;
  let gate = null;
  const cache = createQuotaCache({
    now: () => clock, cacheMs: 1000, minRefreshMs: 100,
    fetch: async () => { calls += 1; if (gate) await gate; throw new Error("boom"); }
  });
  await Promise.all([cache.read(), cache.read({ force: true }), cache.read()]);
  assert.equal(calls, 1, "同一时刻的多次读取共用一次");
  clock = 50;
  await cache.read({ force: true });
  await cache.read();
  assert.equal(calls, 1, "失败后的冷却期内不再读取");
  clock = 200;
  gate = new Promise((resolve) => { release = resolve; });
  const forced = cache.read({ force: true });
  const concurrent = cache.read();
  release();
  const [a, b] = await Promise.all([forced, concurrent]);
  assert.equal(calls, 2);
  assert.equal(a.fetchedAt, b.fetchedAt, "刷新进行中的并发读取拿到的是同一次读取的结果");
});
