import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listHosts, registerHost, requireHost, unregisterHost } from "../src/adapters/index.mjs";
import { listBoardHosts, validateBoardHost } from "../src/adapters/board-hosts.mjs";
import { listRendererHosts, registerRendererHost, unregisterRendererHost } from "../src/adapters/renderer.mjs";
import { AgentCompanionService } from "../src/agent-companion-service.mjs";
import { CARD_MANIFESTS } from "../src/card-registry.mjs";
import { NODE_CAPABILITY_IMPLEMENTATIONS, SESSION_SOURCE_CAPABILITY_METHODS, satisfiesRequires } from "../src/core/capabilities.mjs";
import { sessionSourceFactory, validateHostDescriptor } from "../src/core/host-contract.mjs";
import { CardCatalog } from "../src/platform/cards/catalog.mjs";
import { CARD_API_VERSION, SERVICE_CAPABILITIES, effectiveCardCapabilities, matchesHost, validateManifest } from "../src/platform/registry/manifest.mjs";
import { createCardApi, createHostApi } from "../src/platform/services/card-api.mjs";
import { ServiceRegistry, rpcPermission } from "../src/platform/services/registry.mjs";
import { createTaskBoardController } from "../src/core/board/controller.mjs";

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

// ---- P0-3：能力声明与实际实现严格一致，目录过滤 / 运行时授权 / CLI 查询共用同一份有效矩阵 ----

const SERVICE_API_NAME = { sessions: "sessions", board: "board", planHint: "planHint", quota: "quota", hostControl: "app", mediaIntercept: "media" };

test("页面额度与后台额度分开：Antigravity 只有 rendererQuota，要求后台 quota 的 v2 卡片在目录里就被过滤，不会在构造 API 时才失败", () => {
  const agy = requireHost("antigravity");
  assert.deepEqual([agy.capabilities.quota, agy.capabilities.rendererQuota, agy.capabilities.backendQuota], [true, true, false]);
  const codex = requireHost("codex");
  assert.deepEqual([codex.capabilities.backendQuota, codex.capabilities.rendererQuota], [true, false]);
  // hybrid：页面优先、读不到时交给后台，两项派生能力都有。
  const t3 = requireHost("t3-code");
  assert.equal(t3.quota.source, "hybrid");
  assert.deepEqual([t3.capabilities.backendQuota, t3.capabilities.rendererQuota], [true, true]);
  const hybrid = validateHostDescriptor({ id: "conf-hybrid", displayName: "x", capabilities: { quota: true }, quota: { source: "hybrid" } });
  assert.deepEqual([hybrid.capabilities.backendQuota, hybrid.capabilities.rendererQuota], [true, true]);
  const noQuota = validateHostDescriptor({ id: "conf-hybrid-off", displayName: "x", capabilities: {}, quota: { source: "hybrid" } });
  assert.deepEqual([noQuota.capabilities.backendQuota, noQuota.capabilities.rendererQuota], [false, false], "没声明 quota 时 hybrid 也不派生任何额度能力");
  const needsBackendQuota = validateManifest(base("backend-quota", { apiVersion: 2, serviceCapabilities: ["quota"] }));
  assert.equal(matchesHost(needsBackendQuota, agy), false, "目录过滤：页面额度的宿主不提供后台 quota");
  assert.deepEqual(effectiveCardCapabilities(needsBackendQuota, agy.capabilities).missing, ["service:quota"]);
  const api = createCardApi({ manifest: needsBackendQuota, hostApi: createHostApi({ host: "codex" }), logger: quiet });
  assert.equal(typeof api.quota.create, "function", "后台额度宿主上真正拿到实现");
  // 可选的后台 quota：页面额度宿主上不授予，也不报错。
  const optional = validateManifest(base("optional-quota", { apiVersion: 2, optionalServiceCapabilities: ["quota"] }));
  assert.equal(effectiveCardCapabilities(optional, agy.capabilities).service.includes("quota"), false);
  assert.equal(createCardApi({ manifest: optional, hostApi: createHostApi({ host: "antigravity" }), logger: quiet }).quota, undefined);
  // 派生能力只能由 quota.source 推出，描述符里直接写 backendQuota / rendererQuota 会被忽略。
  const forged = validateHostDescriptor({ id: "conf-forged", displayName: "x", capabilities: { backendQuota: true, rendererQuota: true } });
  assert.deepEqual([forged.capabilities.backendQuota, forged.capabilities.rendererQuota], [false, false]);
  const aliasSource = validateHostDescriptor({ id: "conf-alias", displayName: "x", capabilities: { quota: true }, quota: { source: "renderer" } });
  assert.deepEqual([aliasSource.quota.source, aliasSource.capabilities.rendererQuota], ["host", true]);
});

test("每个内置宿主 × 每个后台接口：目录过滤（matchesHost）与运行时授权（createCardApi）结论一致，授予的接口真实可用", () => {
  for (const host of listHosts()) {
    const hostApi = createHostApi({ host: host.id, logger: quiet });
    try {
      for (const name of SERVICE_CAPABILITIES) {
        const manifest = validateManifest(base(`svc-${name.toLowerCase()}`, { apiVersion: 2, serviceCapabilities: [name] }));
        const listed = matchesHost(manifest, host);
        if (!listed) {
          assert.ok(effectiveCardCapabilities(manifest, host.capabilities).missing.length > 0, `${host.id}/${name}`);
          continue;
        }
        const api = createCardApi({ manifest, hostApi, logger: quiet });
        const member = api[SERVICE_API_NAME[name]];
        assert.ok(member, `${host.id} 授予了 ${name}，api 上必须真的有实现`);
        if (name === "quota" || name === "planHint") assert.equal(typeof member.create, "function", `${host.id}/${name}`);
        if (name === "board") assert.equal(typeof member.list, "function");
        if (name === "sessions") assert.equal(typeof member.source.status, "function");
      }
    } finally { hostApi.dispose(); }
  }
});

test("内置宿主声明的每项能力都在注册表与数据源上有实测可用的实现（含 trace / plan / 新会话发现）", async (t) => {
  for (const host of listHosts()) {
    for (const [capability, members] of Object.entries(NODE_CAPABILITY_IMPLEMENTATIONS)) {
      if (!host.capabilities[capability]) continue;
      for (const member of members) assert.equal(typeof host[member], "function", `${host.id}.${member}（${capability}）`);
    }
  }
  const dir = await mkdtemp(join(tmpdir(), "capability-sources-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = { codex: { codexHome: dir }, antigravity: { dataDir: dir }, "t3-code": { dataDir: dir, home: dir, env: {} } };
  const id = "01a18216-3b02-7db0-b394-9543cce4d535";
  for (const boardHost of listBoardHosts()) {
    const source = boardHost.createSessions(options[boardHost.id]);
    const capabilities = boardHost.descriptor.capabilities;
    // 实际调用：数据目录为空时也要正常返回，而不是「不是函数」或抛错。
    if (capabilities.sessionTrace) assert.ok(Array.isArray((await source.trace(id)).turns), `${boardHost.id}.trace`);
    if (capabilities.sessionPlan) assert.equal(await source.plan(id), null, `${boardHost.id}.plan`);
    if (capabilities.sessionDiscovery) assert.ok(Array.isArray(await source.listRecentUserSessions({ baselineOnly: true })), `${boardHost.id}.listRecentUserSessions`);
    const board = createTaskBoardController({ hostInfo: boardHost.descriptor, source, dataDir: dir, isValidId: boardHost.descriptor.isValidSessionId, logger: quiet });
    assert.deepEqual(
      { plan: board.supports.plan, trace: board.supports.trace, discovery: board.supports.discovery },
      { plan: capabilities.sessionPlan, trace: capabilities.sessionTrace, discovery: capabilities.sessionDiscovery },
      `${boardHost.id}：控制面的能力与注册表声明一致`
    );
    board.dispose();
  }
});

test("声明了 sessionTrace / sessionPlan / sessionDiscovery 的宿主，数据源缺方法时注册直接失败（完整适配器与控制面宿主同一规则）", () => {
  const declared = { sessions: true, sessionTrace: true, sessionPlan: true, sessionDiscovery: true };
  const descriptor = validateHostDescriptor({ id: "conf-source", displayName: "x", capabilities: declared });
  const partial = { canonicalId() {}, aliases() {}, status() {}, fingerprint() {}, stamp() {}, trace() {} };
  assert.throws(() => registerHost({ ...descriptor, descriptor, createSessions: () => partial }), (error) => {
    assert.equal(error.code, "CAPABILITY_NOT_IMPLEMENTED");
    assert.deepEqual(error.missing, ["sessionPlan.plan", "sessionDiscovery.listRecentUserSessions"]);
    return true;
  });
  class TraceOnly { trace() {} }
  assert.throws(() => registerHost({ ...descriptor, descriptor, sessionSource: TraceOnly, createSessions: () => new TraceOnly() }), { code: "CAPABILITY_NOT_IMPLEMENTED" });
  assert.throws(() => validateBoardHost({ descriptor, createSessions: () => partial, resolveSkillTargets() {} }), { code: "CAPABILITY_NOT_IMPLEMENTED" });
  // 建立在 sessions 之上的能力不能单独声明。
  const orphan = validateHostDescriptor({ id: "conf-orphan", displayName: "x", capabilities: { sessionTrace: true } });
  assert.throws(() => registerHost({ ...orphan, descriptor: orphan }), { code: "CAPABILITY_NOT_IMPLEMENTED", missing: ["sessionTrace.sessions", "sessionTrace.trace"] });
  assert.equal(listHosts().some((adapter) => adapter.id.startsWith("conf-")), false, "失败的注册不留痕迹");
  // 完整实现时注册成功；控制面按声明 ∧ 实现提供能力。
  class Complete { canonicalId() {} aliases() {} status() {} fingerprint() {} stamp() {} trace() {} plan() {} listRecentUserSessions() {} }
  registerHost({ ...descriptor, descriptor, sessionSource: Complete, createSessions: () => new Complete() });
  unregisterHost("conf-source");
  for (const [capability, methods] of Object.entries(SESSION_SOURCE_CAPABILITY_METHODS)) assert.ok(methods.length > 0, capability);
});

test("控制面只按「声明 ∧ 实现」提供 Trace：缺少能力信息时不把「不知道」当成「具备」", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "capability-board-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = { canonicalId: async (id) => id, aliases: async () => [], status: async () => ({ status: "idle" }), fingerprint: async () => "", stamp: async () => "", trace: async () => ({ turns: [] }) };
  const unknown = createTaskBoardController({ hostInfo: { id: "conf-board" }, source, dataDir: dir, isValidId: () => true, logger: quiet });
  t.after(() => unknown.dispose());
  assert.equal(unknown.supports.trace, false);
  await assert.rejects(unknown.trace("conf-thread-0001"), { code: "UNSUPPORTED" });
});

// ---- P1-02：后台 RPC 按登记时保存的 rpc 权限授权 ----

test("后台 RPC 严格校验 rpc 授权：v2 卡片 capabilities: [] 不能调用业务方法（含清理方法），只剩平台的 lifecycle.dispose", async () => {
  const manifests = [
    validateManifest(base("no-rpc", { apiVersion: 2, capabilities: [] })),
    validateManifest(base("with-rpc", { apiVersion: 2, capabilities: ["rpc"] })),
    validateManifest(base("v1-no-rpc", { capabilities: ["storage"] })),
    { id: "legacy-stub", defaultEnabled: true }
  ];
  assert.deepEqual(manifests.map(rpcPermission), ["denied", "granted", "denied", "legacy"]);
  assert.equal(rpcPermission({ id: "x", apiVersion: 2 }), "denied", "v2 缺能力信息不授权");
  const calls = [];
  const service = () => ({ methods: { ping: () => { calls.push("ping"); return "pong"; }, stop: () => { calls.push("stop"); return "stopped"; } }, cleanupMethods: ["stop"], aliases: {} });
  const registry = new ServiceRegistry({
    manifests,
    modules: Object.fromEntries(manifests.map((manifest) => [manifest.id, { createService: service }])),
    loadConfig: async () => ({ enabled: true, cards: {} }), logger: quiet
  });
  const ctx = (cardId, generation = 1) => ({ cardId, generation, targetId: "t", executionContextId: 1 });
  await assert.rejects(registry.handleRpc("no-rpc.ping", {}, ctx("no-rpc")), { code: "RPC_FORBIDDEN" });
  await assert.rejects(registry.handleRpc("no-rpc.stop", {}, ctx("no-rpc")), { code: "RPC_FORBIDDEN" }, "清理方法同样要求 rpc");
  await assert.rejects(registry.handleRpc("no-rpc.ping", {}, { targetId: "old-page" }), { code: "RPC_FORBIDDEN" }, "旧版页面入口也不能绕过");
  assert.deepEqual(await registry.handleRpc("no-rpc.lifecycle.dispose", {}, ctx("no-rpc")), { disposed: true });
  await assert.rejects(registry.handleRpc("v1-no-rpc.ping", {}, { targetId: "old-page" }), { code: "RPC_FORBIDDEN" }, "v1 卡片同样按声明授权");
  assert.equal(await registry.handleRpc("with-rpc.ping", {}, ctx("with-rpc")), "pong");
  assert.equal(await registry.handleRpc("legacy-stub.ping", {}, { targetId: "old-page" }), "pong", "没有能力信息的旧式登记显式按 legacy 兼容");
  assert.deepEqual(calls, ["ping", "ping"], "被拒绝的调用一次也没有进入卡片代码");
  await registry.dispose();
});

test("经卡片目录加载的 v2 卡片：没声明 rpc 时服务照常登记，页面调用被拒绝；声明后可调用", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "capability-rpc-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [id, capabilities] of [["silent", []], ["talker", ["rpc"]]]) {
    await mkdir(join(dir, id));
    await writeFile(join(dir, id, "manifest.json"), JSON.stringify(base(id, { apiVersion: 2, capabilities })));
    await writeFile(join(dir, id, "renderer.js"), "__companionDefine({ mount() {} });");
    await writeFile(join(dir, id, "service.mjs"), "export function createService() { return { methods: { ping: () => 'pong' } }; }");
  }
  const catalog = new CardCatalog({ roots: [{ dir, source: "builtin" }], logger: quiet });
  await catalog.load();
  const config = { enabled: true, cards: {} };
  const service = new AgentCompanionService({ host: "codex", cards: catalog, configStore: { loadV2: async () => config }, logger: quiet });
  t.after(() => service.dispose());
  await service.applyConfig(config);
  assert.equal(service.registry.has("silent"), true);
  await assert.rejects(service.handleRpc("silent.ping", {}, { cardId: "silent", generation: 1, targetId: "t", executionContextId: 1 }), { code: "RPC_FORBIDDEN" });
  assert.equal(await service.handleRpc("talker.ping", {}, { cardId: "talker", generation: 1, targetId: "t", executionContextId: 1 }), "pong");
});

// ---- Stage 1 CR 第 2 轮回归 ----

test("会话数据源校验与实际工厂同源：类生成的工厂按类校验；手写工厂校验实际产出的实例，类与实例脱节直接拒绝", () => {
  const declared = { sessions: true, sessionTrace: true, sessionPlan: true, sessionDiscovery: true };
  const descriptor = validateHostDescriptor({ id: "conf-factory", displayName: "x", capabilities: declared });
  class Complete { canonicalId() {} aliases() {} status() {} fingerprint() {} stamp() {} trace() {} plan() {} listRecentUserSessions() {} }
  class Other extends Complete {}
  const partial = { canonicalId() {}, aliases() {}, status() {}, fingerprint() {}, stamp() {} };
  // 原型齐全、工厂产出的却是缺方法的另一套实现：旧实现只看原型会放行。
  assert.throws(() => registerHost({ ...descriptor, descriptor, sessionSource: Complete, createSessions: () => partial }), { code: "CAPABILITY_NOT_IMPLEMENTED" });
  assert.throws(() => validateBoardHost({ descriptor, sessionSource: Complete, createSessions: () => partial, resolveSkillTargets() {} }), { code: "CAPABILITY_NOT_IMPLEMENTED" });
  // 生成工厂的类与声明的 sessionSource 不一致。
  assert.throws(() => registerHost({ ...descriptor, descriptor, sessionSource: Other, createSessions: sessionSourceFactory(Complete) }), { code: "CAPABILITY_NOT_IMPLEMENTED", missing: ["sessions.sessionSource"] });
  // 手写工厂按参数返回不同实现：注册后每次产出的实例同样校验。
  const registered = registerHost({ ...descriptor, descriptor, createSessions: (options) => (options?.degraded ? partial : new Complete()) });
  try {
    assert.ok(registered.createSessions() instanceof Complete);
    assert.throws(() => registered.createSessions({ degraded: true }), { code: "CAPABILITY_NOT_IMPLEMENTED" });
  } finally { unregisterHost("conf-factory"); }
  // 只给类：工厂由类生成，产出的就是被校验的那个类的实例。
  const fromClass = registerHost({ ...descriptor, descriptor, sessionSource: Complete });
  try { assert.ok(fromClass.createSessions() instanceof Complete); } finally { unregisterHost("conf-factory"); }
  // 生成工厂：原型齐全，但构造函数把原型方法遮成 null（Stage 2 CR P0-09）——产出的实例当场被拒绝。
  class Shadowed extends Complete { constructor() { super(); this.trace = null; } }
  for (const adapter of [{ sessionSource: Shadowed }, { createSessions: sessionSourceFactory(Shadowed) }, { sessionSource: Shadowed, createSessions: sessionSourceFactory(Shadowed) }]) {
    const shadowed = registerHost({ ...descriptor, descriptor, ...adapter });
    try {
      assert.throws(() => shadowed.createSessions(), { code: "CAPABILITY_NOT_IMPLEMENTED", missing: ["sessionTrace.trace"] });
    } finally { unregisterHost("conf-factory"); }
    assert.throws(() => validateBoardHost({ descriptor, ...adapter, resolveSkillTargets() {} }).createSessions(), { code: "CAPABILITY_NOT_IMPLEMENTED" });
  }
  // 真实宿主：完整适配器与控制面宿主的工厂都产出声明的数据源类实例。
  for (const host of [...listBoardHosts(), ...listHosts().filter((adapter) => adapter.sessionSource)]) {
    assert.ok(host.createSessions() instanceof host.sessionSource, host.id);
  }
});

test("v2 卡片把 rpc 写在 optionalCapabilities：页面与后台用同一个有效能力集合，后台不再误报 RPC_FORBIDDEN", async () => {
  const manifest = validateManifest({
    id: "opt-rpc", title: "x", version: 1, defaultEnabled: true, defaultOrder: 1, apiVersion: 2,
    layout: { height: "content", minHeight: 0, scroll: "outer" }, lifecycle: { hidden: "retain", start: "immediate" },
    state: { scope: "global", version: 1 }, capabilities: [], optionalCapabilities: ["rpc"]
  });
  const host = validateHostDescriptor({ id: "opt-host", displayName: "x", capabilities: {} });
  assert.ok(effectiveCardCapabilities(manifest, host.capabilities).renderer.includes("rpc"), "页面侧授予 rpc");
  assert.equal(rpcPermission(manifest), "granted", "后台侧同样授予");
  const registry = new ServiceRegistry({ manifests: [manifest], modules: { "opt-rpc": { createService: () => ({ methods: { ping: async () => "pong" } }) } }, loadConfig: async () => ({ enabled: true, cards: {} }), logger: quiet });
  assert.equal(await registry.handleRpc("opt-rpc.ping", {}, { cardId: "opt-rpc", generation: 1, targetId: "t", executionContextId: 1 }), "pong");
  await registry.dispose();
  const { optionalCapabilities, ...rest } = manifest;
  const without = validateManifest(rest);
  assert.deepEqual(optionalCapabilities, ["rpc"]);
  assert.equal(rpcPermission(without), "denied");
});
