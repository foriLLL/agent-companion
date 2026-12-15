import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listHosts, registerHost, requireHost, unregisterHost } from "../src/adapters/index.mjs";
import { listRendererHosts, registerRendererHost, unregisterRendererHost } from "../src/adapters/renderer.mjs";
import { AgentCompanionService } from "../src/agent-companion-service.mjs";
import { CARD_MANIFESTS } from "../src/card-registry.mjs";
import { satisfiesRequires } from "../src/core/capabilities.mjs";
import { validateHostDescriptor } from "../src/core/host-contract.mjs";
import { CardCatalog } from "../src/platform/cards/catalog.mjs";
import { CARD_API_VERSION, effectiveCardCapabilities, matchesHost, validateManifest } from "../src/platform/registry/manifest.mjs";
import { createCardApi, createHostApi } from "../src/platform/services/card-api.mjs";
import { ServiceRegistry } from "../src/platform/services/registry.mjs";

const base = (id, extra = {}) => ({
  id, title: id, version: 1, defaultEnabled: true, defaultOrder: 1,
  layout: { height: "content", minHeight: 0, scroll: "outer" },
  lifecycle: { hidden: "retain", start: "immediate" },
  state: { scope: "global", version: 1 },
  capabilities: ["rpc"],
  ...extra
});
const quiet = { info() {}, warn() {}, error() {} };

test("manifest 拒绝错误的能力声明：未知值、重复、v1 写 v2 字段、必需与可选重叠", () => {
  assert.throws(() => validateManifest(base("a", { capabilities: ["rpc", "camera"] })), { code: "INVALID_VALUE" });
  assert.throws(() => validateManifest(base("a", { capabilities: ["rpc", "rpc"] })), { code: "DUPLICATE_CAPABILITY" });
  assert.throws(() => validateManifest(base("a", { requires: ["teleport"] })), { code: "INVALID_VALUE" });
  assert.throws(() => validateManifest(base("a", { serviceCapabilities: ["board"] })), { code: "REQUIRES_API_V2" });
  assert.throws(() => validateManifest(base("a", { apiVersion: 2, serviceCapabilities: ["filesystem"] })), { code: "INVALID_VALUE" });
  assert.throws(() => validateManifest(base("a", { apiVersion: 2, serviceCapabilities: ["board"], optionalServiceCapabilities: ["board"] })), { code: "DUPLICATE_CAPABILITY" });
  assert.throws(() => validateManifest(base("a", { apiVersion: 2, optionalCapabilities: ["rpc"] })), { code: "DUPLICATE_CAPABILITY" });
  const ok = validateManifest(base("a", { apiVersion: 2, optionalCapabilities: ["threads"], serviceCapabilities: ["board"], optionalServiceCapabilities: ["planHint"] }));
  assert.deepEqual(ok.serviceCapabilities, ["board"]);
  assert.equal(CARD_API_VERSION, 2);
});

test("缺少宿主能力信息时 requires 与 v2 必需能力一律不匹配；未知宿主报 UNKNOWN_HOST", async (t) => {
  assert.equal(satisfiesRequires(undefined, ["sessions"]), false);
  assert.equal(satisfiesRequires({ sessions: "yes" }, ["sessions"]), false, "只认 true");
  const needsSessions = validateManifest(base("a", { requires: ["sessions"] }));
  assert.equal(matchesHost(needsSessions, "codex"), false, "只有宿主 id、没有能力信息");
  assert.equal(matchesHost(needsSessions, requireHost("codex")), true);
  const needsBoard = validateManifest(base("b", { apiVersion: 2, serviceCapabilities: ["board"] }));
  assert.equal(matchesHost(needsBoard, { id: "x", capabilities: {} }), false);
  assert.equal(matchesHost(needsBoard, { id: "x", capabilities: { sessions: true } }), true);

  const dir = await mkdtemp(join(tmpdir(), "capability-conformance-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "solo"));
  await writeFile(join(dir, "solo", "manifest.json"), JSON.stringify(base("solo")));
  await writeFile(join(dir, "solo", "renderer.js"), "__companionDefine({ mount() {} });");
  const catalog = new CardCatalog({ roots: [{ dir, source: "builtin" }], logger: quiet });
  await catalog.load();
  assert.throws(() => catalog.manifests("vscode"), { code: "UNKNOWN_HOST" });
});

test("声明了能力却缺少实现时注册直接失败（Node 与渲染端）", () => {
  const descriptor = (id, capabilities, extra = {}) => validateHostDescriptor({ id, displayName: id, capabilities, ...extra });
  const sessionsOnly = descriptor("conf-sessions", { sessions: true });
  assert.throws(() => registerHost({ ...sessionsOnly, descriptor: sessionsOnly }), { code: "CAPABILITY_NOT_IMPLEMENTED", missing: ["sessions.createSessions"] });
  const quotaRpc = descriptor("conf-quota", { quota: true }, { quota: { source: "rpc" } });
  assert.throws(() => registerHost({ ...quotaRpc, descriptor: quotaRpc }), { code: "CAPABILITY_NOT_IMPLEMENTED" });
  const relaunch = descriptor("conf-relaunch", { autoRelaunch: true });
  assert.throws(() => registerHost({ ...relaunch, descriptor: relaunch, buildLaunchArgs() {} }), (error) => error.code === "CAPABILITY_NOT_IMPLEMENTED" && error.missing.includes("autoRelaunch.createFallbackSnapshot"));
  assert.equal(listHosts().some((adapter) => adapter.id.startsWith("conf-")), false, "失败的注册不留痕迹");

  const sidebar = descriptor("conf-sidebar", { sidebarThreads: true });
  assert.throws(() => registerRendererHost({ descriptor: sidebar, adapterFactory() {} }), { code: "CAPABILITY_NOT_IMPLEMENTED" });
  const pageQuota = descriptor("conf-page-quota", { quota: true }, { quota: { source: "host" } });
  registerRendererHost({ descriptor: pageQuota, adapterFactory() {}, hostApiFactory: () => ({}) });
  unregisterRendererHost("conf-page-quota");
  assert.equal(listRendererHosts().some((entry) => entry.id.startsWith("conf-")), false);

  // 内置三宿主全部通过一致性校验（注册表加载即校验）。
  assert.deepEqual(listHosts().map((adapter) => adapter.id).sort(), ["antigravity", "codex", "t3-code"]);
});

test("内置卡片在每个出现的宿主上都拿得到全部必需能力；v2 后台接口只有声明过且宿主支持的", () => {
  for (const host of listHosts()) {
    for (const manifest of CARD_MANIFESTS.filter((entry) => matchesHost(entry, host))) {
      const effective = effectiveCardCapabilities(manifest, host.capabilities);
      assert.deepEqual(effective.missing, [], `${manifest.id}@${host.id}`);
      const declared = new Set([...(manifest.serviceCapabilities ?? []), ...(manifest.optionalServiceCapabilities ?? [])]);
      for (const name of effective.service) assert.ok(declared.has(name), `${manifest.id}@${host.id} 多拿了 ${name}`);
    }
  }
  const tasks = CARD_MANIFESTS.find((manifest) => manifest.id === "tasks");
  assert.deepEqual(effectiveCardCapabilities(tasks, requireHost("antigravity").capabilities).service.includes("planHint"), false, "宿主不支持时可选接口不授予");
  assert.deepEqual(effectiveCardCapabilities(tasks, { ...requireHost("codex").capabilities, sidebarThreads: false }).renderer.includes("threads"), false);
});

test("v2 卡片 api 按 manifest 裁剪，v1 卡片经兼容工厂拿到旧版完整接口", () => {
  const hostApi = createHostApi({ host: "codex" });
  const v1 = createCardApi({ manifest: validateManifest(base("legacy")), hostApi, logger: quiet });
  assert.equal(v1.apiVersion, 1);
  for (const key of ["sessions", "planHint", "quota", "codex", "app", "media"]) assert.ok(v1[key], `v1 保留 ${key}`);

  const v2 = createCardApi({ manifest: validateManifest(base("modern", { apiVersion: 2, serviceCapabilities: ["mediaIntercept"] })), hostApi, logger: quiet });
  assert.equal(v2.apiVersion, 2);
  assert.ok(v2.media?.interceptor);
  for (const key of ["sessions", "planHint", "quota", "codex", "app", "board"]) assert.equal(v2[key], undefined, `v2 不该有 ${key}`);
  assert.equal(v2.host, "codex");
  assert.equal(v2.hostInfo.id, "codex");

  const agy = createHostApi({ host: "antigravity" });
  const optional = createCardApi({ manifest: validateManifest(base("opt", { apiVersion: 2, optionalServiceCapabilities: ["planHint", "sessions"] })), hostApi: agy, logger: quiet });
  assert.equal(optional.planHint, undefined, "Antigravity 不支持 planHint");
  assert.ok(optional.sessions);

  // 宿主声明支持、却没有提供实现的必需接口：初始化即失败，调用返回 CARD_SERVICE_UNAVAILABLE。
  const broken = { ...hostApi, sessions: undefined };
  const manifest = validateManifest(base("needs-sessions", { apiVersion: 2, serviceCapabilities: ["sessions"] }));
  assert.throws(() => createCardApi({ manifest, hostApi: broken, logger: quiet }), { code: "CAPABILITY_NOT_IMPLEMENTED" });
  assert.throws(() => createCardApi({ manifest, logger: quiet }), /createHostApi/);
});

test("越权 RPC：命名空间不符、借别名伪造命名空间、停用卡片调用均被同一授权函数拒绝", async () => {
  let config = { enabled: true, cards: {} };
  const registry = new ServiceRegistry({
    manifests: [{ id: "alpha", defaultEnabled: true }, { id: "beta", defaultEnabled: true }],
    modules: {
      alpha: { createService: () => ({ methods: { ping: () => "alpha" }, aliases: { "legacy.ping": "ping" } }) },
      beta: { createService: () => ({ methods: { ping: () => "beta" } }) }
    },
    loadConfig: async () => config, logger: quiet
  });
  const ctx = (cardId) => ({ cardId, generation: 1, targetId: "t", executionContextId: 1 });
  assert.equal(await registry.handleRpc("alpha.ping", {}, ctx("alpha")), "alpha");
  await assert.rejects(registry.handleRpc("alpha.ping", {}, ctx("beta")), { code: "RPC_INVALID_REQUEST" });
  await assert.rejects(registry.handleRpc("legacy.ping", {}, ctx("alpha")), { code: "RPC_INVALID_REQUEST" }, "带命名空间的调用不能走别名");
  await assert.rejects(registry.handleRpc("legacy.ping", {}, ctx("beta")), { code: "RPC_INVALID_REQUEST" });
  assert.equal(await registry.handleRpc("legacy.ping", {}, { targetId: "old-page" }), "alpha", "旧版页面仍可用别名");
  config = { enabled: true, cards: { alpha: { enabled: false } } };
  await assert.rejects(registry.handleRpc("alpha.ping", {}, ctx("alpha")), { code: "CARD_DISABLED" });
  await assert.rejects(registry.handleRpc("legacy.ping", {}, { targetId: "another-old-page" }), { code: "CARD_DISABLED" });
  await registry.dispose();
  await assert.rejects(registry.handleRpc("beta.ping", {}, ctx("beta")), { code: "RPC_UNAVAILABLE" });
});

test("后台服务与有效启用集合对称：关闭的内置卡片先收到配置收尾再撤下并 dispose，重新启用后重新登记", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "capability-sync-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "gamma"));
  await writeFile(join(dir, "gamma", "manifest.json"), JSON.stringify(base("gamma")));
  await writeFile(join(dir, "gamma", "renderer.js"), "__companionDefine({ mount() {} });");
  await writeFile(join(dir, "gamma", "service.mjs"), `export function createService() {
    globalThis.__gammaEvents?.push("create");
    return { methods: { ping: () => "pong" }, applyConfig(config) { globalThis.__gammaEvents?.push(["config", config.cards?.gamma?.enabled ?? true]); }, dispose() { globalThis.__gammaEvents?.push("dispose"); } };
  }`);
  globalThis.__gammaEvents = [];
  t.after(() => { delete globalThis.__gammaEvents; });
  const catalog = new CardCatalog({ roots: [{ dir, source: "builtin" }], logger: quiet });
  await catalog.load();
  let config = { enabled: true, cards: {} };
  const service = new AgentCompanionService({ host: "codex", cards: catalog, configStore: { loadV2: async () => config }, logger: quiet });
  t.after(() => service.dispose());
  await service.applyConfig(config);
  const ctx = { cardId: "gamma", generation: 1, targetId: "t", executionContextId: 1 };
  assert.equal(await service.handleRpc("gamma.ping", {}, ctx), "pong");
  config = { enabled: true, cards: { gamma: { enabled: false } } };
  await service.applyConfig(config);
  assert.equal(service.registry.has("gamma"), false, "关闭后撤下服务");
  await assert.rejects(service.handleRpc("gamma.ping", {}, ctx), { code: "CARD_DISABLED" });
  config = { enabled: true, cards: { gamma: { enabled: true } } };
  await service.applyConfig(config);
  assert.equal(await service.handleRpc("gamma.ping", {}, { ...ctx, generation: 2 }), "pong");
  assert.deepEqual(globalThis.__gammaEvents, ["create", ["config", true], ["config", false], "dispose", "create", ["config", true]]);
  assert.throws(() => new AgentCompanionService({ cards: catalog, configStore: { loadV2: async () => config } }), { code: "UNKNOWN_HOST" });
});

test("测试注册的临时宿主不影响内置宿主注册表", () => {
  const descriptor = validateHostDescriptor({ id: "conf-temp", displayName: "Temp", capabilities: {} });
  registerHost({ ...descriptor, descriptor });
  assert.equal(requireHost("conf-temp").id, "conf-temp");
  unregisterHost("conf-temp");
  assert.throws(() => requireHost("conf-temp"), { code: "UNKNOWN_HOST" });
});
