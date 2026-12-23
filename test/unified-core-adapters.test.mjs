import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createService as createTasksService } from "../cards/tasks/service.mjs";
import { createTaskBoardController } from "../src/core/board/controller.mjs";
import { mount as mountUsageCard } from "../cards/usage/renderer.mjs";
import { getHost, registerHost, unregisterHost } from "../src/adapters/index.mjs";
import { registerRendererHost, requireRendererHost, unregisterRendererHost } from "../src/adapters/renderer.mjs";
import { createHostSupervisor } from "../src/adapters/shared/desktop/host-supervisor.mjs";
import { isSafeSessionId, validateHostDescriptor } from "../src/core/host-contract.mjs";
import { CardCatalog } from "../src/platform/cards/catalog.mjs";
import { matchesHost, validateManifest } from "../src/platform/registry/manifest.mjs";
import { createCardApi, createHostApi } from "../src/platform/services/card-api.mjs";
import { createCardRuntime } from "../src/renderer/runtime/card-runtime.mjs";
import { createCardShell } from "../src/renderer/shell/card-shell.mjs";
import { createFloatingDrawerAdapter } from "../src/renderer/shell/floating-drawer.mjs";
import { createSettingsPanel } from "../src/renderer/shell/settings-panel.mjs";
import { createRpcClient } from "../src/renderer/platform/rpc-client.mjs";
import { createEffects } from "../src/renderer/platform/effects.mjs";
import { app, clock, flush, nativeBridge, snapshot } from "./helpers/agent.mjs";

const turn = () => new Promise((resolve) => setImmediate(resolve));

class FakeElement extends EventTarget {
  constructor(tag, doc) {
    super();
    this.tagName = tag;
    this.ownerDocument = doc;
    this.children = [];
    this.dataset = {};
    this.style = {
      _map: new Map(),
      setProperty(name, value) { this._map.set(name, String(value)); },
      getPropertyValue(name) { return this._map.get(name) ?? ""; },
      getPropertyPriority() { return ""; },
      removeProperty(name) { this._map.delete(name); }
    };
    this.attributes = new Map();
    this.classList = { contains: () => false };
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = "";
    this.text = "";
    this._html = "";
  }
  set textContent(value) { this.text = String(value); this.replaceChildren(); }
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(""); }
  set innerHTML(value) { this._html = String(value); }
  get innerHTML() { return this._html; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  hasAttribute(name) { return this.attributes.has(name); }
  append(...children) { for (const child of children) this.insertBefore(child, null); }
  insertBefore(child, anchor) {
    if (child.parentNode) child.remove();
    const index = anchor ? this.children.indexOf(anchor) : this.children.length;
    this.children.splice(index < 0 ? this.children.length : index, 0, child);
    child.parentNode = this;
    return child;
  }
  replaceChildren(...children) {
    for (const child of [...this.children]) child.remove();
    this.append(...children);
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  get parentElement() { return this.parentNode; }
  get nextSibling() { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1] ?? null; }
  get isConnected() {
    return this === this.ownerDocument.documentElement
      || this === this.ownerDocument.body
      || Boolean(this.parentNode?.isConnected || this.host?.isConnected);
  }
  contains(other) { return this === other || this.children.some((c) => c.contains(other)); }
  getRootNode() { return this.ownerDocument; }
  focus() { if (!this.disabled) this.ownerDocument.activeElement = this; }
  querySelector(selector) {
    if (selector === "button") {
      const btn = new FakeElement("button", this.ownerDocument);
      this.append(btn);
      return btn;
    }
    const all = (node) => [node, ...node.children.flatMap(all)];
    if (selector.startsWith(".")) {
      const cls = selector.slice(1);
      return all(this).find((node) => String(node.className || "").split(/\s+/).includes(cls)) ?? null;
    }
    return all(this).find((node) => node.tagName === selector) ?? null;
  }
  querySelectorAll() { return []; }
  attachShadow() {
    this.shadowRoot = new FakeElement("#shadow-root", this.ownerDocument);
    this.shadowRoot.host = this;
    return this.shadowRoot;
  }
}

function makeFakeDocument() {
  const listeners = new Map();
  const win = {
    navigator: { platform: "MacIntel" },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    getComputedStyle: () => ({ getPropertyValue: () => "", colorScheme: "light", fontFamily: "sans-serif" })
  };
  const doc = {
    defaultView: win,
    visibilityState: "visible",
    createElement(tag) { return new FakeElement(tag, this); },
    addEventListener() {},
    removeEventListener() {}
  };
  doc.documentElement = doc.createElement("html");
  doc.body = doc.createElement("body");
  doc.documentElement.append(doc.body);
  doc.activeElement = doc.body;
  return doc;
}

function baseManifest(id, overrides = {}) {
  return {
    id,
    title: id.toUpperCase(),
    version: 1,
    defaultEnabled: true,
    defaultOrder: 10,
    layout: { height: "content", minHeight: 0, scroll: "outer" },
    lifecycle: { hidden: "retain", start: "immediate" },
    state: { scope: "target", version: 1 },
    capabilities: [],
    ...overrides
  };
}

test("manifest.requires 校验、任意合法 hosts ID 与按宿主能力过滤", async (t) => {
  const valid = validateManifest(baseManifest("t3-card", {
    hosts: ["t3-code", "cursor-desktop"],
    requires: ["sessions", "quota"]
  }));
  assert.deepEqual(valid.hosts, ["t3-code", "cursor-desktop"]);
  assert.deepEqual(valid.requires, ["sessions", "quota"]);

  assert.throws(() => validateManifest(baseManifest("bad-req", { requires: "sessions" })), { code: "INVALID_TYPE", field: "requires" });
  assert.throws(() => validateManifest(baseManifest("bad-req", { requires: ["unknownCap"] })), { code: "INVALID_VALUE", field: "requires[0]" });
  assert.throws(() => validateManifest(baseManifest("bad-req", { requires: ["sessions", "sessions"] })), { code: "DUPLICATE_REQUIREMENT", field: "requires[1]" });
  assert.throws(() => validateManifest(baseManifest("bad-host", { hosts: ["Invalid_Host"] })), { code: "INVALID_VALUE", field: "hosts[0]" });

  const t3Host = { id: "t3-code", capabilities: { sessions: true, quota: false, proxyLaunch: false } };
  assert.equal(matchesHost(validateManifest(baseManifest("a", { requires: ["sessions"] })), t3Host), true);
  assert.equal(matchesHost(validateManifest(baseManifest("b", { requires: ["quota"] })), t3Host), false);
  assert.equal(matchesHost(validateManifest(baseManifest("c", { requires: ["proxyLaunch"] })), t3Host), false);
  assert.equal(matchesHost(validateManifest(baseManifest("d", { hosts: ["t3-code"], requires: ["sessions"] })), t3Host), true);
  assert.equal(matchesHost(validateManifest(baseManifest("e", { hosts: ["codex"] })), t3Host), false);

  // CardCatalog.manifests 按注册宿主能力过滤 requires。
  const dir = await mkdtemp(join(tmpdir(), "companion-requires-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const writeCard = async (id, extra) => {
    const cardDir = join(dir, id);
    await mkdir(cardDir, { recursive: true });
    await writeFile(join(cardDir, "manifest.json"), JSON.stringify(baseManifest(id, extra)));
    await writeFile(join(cardDir, "renderer.js"), "__companionDefine({ mount() { return {}; } });");
  };
  await writeCard("sessions-only", { requires: ["sessions"] });
  await writeCard("quota-only", { requires: ["quota"] });
  await writeCard("universal", {});

  const t3Descriptor = validateHostDescriptor({
    id: "t3-code-test",
    displayName: "T3 Code",
    capabilities: { sessions: true, quota: false, proxyLaunch: false },
    isAppTarget: () => true,
    filterMainTargets: (list) => list
  });
  registerHost({ ...t3Descriptor, descriptor: t3Descriptor, createSessions: () => ({}) });
  t.after(() => unregisterHost("t3-code-test"));

  const catalog = new CardCatalog({ roots: [{ dir, source: "builtin" }], logger: { warn() {} } });
  await catalog.load();
  assert.deepEqual(catalog.manifests("t3-code-test").map((m) => m.id), ["sessions-only", "universal"]);
  assert.deepEqual(catalog.manifests("codex").map((m) => m.id), ["quota-only", "sessions-only", "universal"]);
});

test("card-runtime 严格按 capabilities 门控 ctx.rpc / ctx.storage，并在未知宿主时抛出 UNKNOWN_HOST", async (t) => {
  const document = makeFakeDocument();
  const backend = { getItem: () => null, setItem() {} };
  const client = createRpcClient({ binding: null });
  const stubAdapter = ({ host }) => {
    document.body.append(host);
    return { setPlacement() {}, setHasCards() {}, setOpen() {}, isPlaced: () => true, dispose() {}, getDiagnostics: () => ({ mode: "stub" }) };
  };

  assert.throws(
    () => createCardRuntime({ manifests: [], host: "nonexistent-host", shellFactory: () => createCardShell({ document }), adapterFactory: stubAdapter, rpcClient: client, localStorage: backend, sessionStorage: backend }),
    (error) => error.code === "UNKNOWN_HOST"
  );
  assert.throws(() => createHostApi({ host: "nonexistent-host" }), (error) => error.code === "UNKNOWN_HOST");

  const captured = new Map();
  const manifests = [
    validateManifest(baseManifest("bare", { capabilities: [] })),
    validateManifest(baseManifest("rpc-only", { capabilities: ["rpc"] })),
    validateManifest(baseManifest("storage-only", { capabilities: ["storage"] })),
    validateManifest(baseManifest("both", { capabilities: ["rpc", "storage"] }))
  ];
  const renderers = Object.fromEntries(manifests.map((m) => [m.id, {
    mount(ctx) {
      captured.set(m.id, { hasRpc: ctx.rpc !== undefined, hasStorage: ctx.storage !== undefined });
      return {};
    }
  }]));
  const runtime = createCardRuntime({ host: requireRendererHost("codex"),
    manifests,
    renderers,
    config: { enabled: true, cards: Object.fromEntries(manifests.map((m) => [m.id, { enabled: true, settings: {} }])) },
    shellFactory: () => createCardShell({ document }),
    adapterFactory: stubAdapter,
    rpcClient: client,
    localStorage: backend,
    sessionStorage: backend
  });
  await turn();
  assert.deepEqual(captured.get("bare"), { hasRpc: false, hasStorage: false });
  assert.deepEqual(captured.get("rpc-only"), { hasRpc: true, hasStorage: false });
  assert.deepEqual(captured.get("storage-only"), { hasRpc: false, hasStorage: true });
  assert.deepEqual(captured.get("both"), { hasRpc: true, hasStorage: true });
  await runtime.dispose();

  // 注册新渲染宿主后，createCardRuntime 自动从注册表解析并按 requires 过滤卡片。
  const customDescriptor = validateHostDescriptor({
    id: "t3-code-ui",
    displayName: "T3 Code",
    capabilities: { sessions: true, quota: false, proxyLaunch: false },
    isAppTarget: () => true,
    filterMainTargets: (list) => list
  });
  registerRendererHost({ descriptor: customDescriptor, adapterFactory: stubAdapter });
  t.after(() => unregisterRendererHost("t3-code-ui"));

  const mountedIds = [];
  const customManifests = [
    validateManifest(baseManifest("needs-sessions", { requires: ["sessions"] })),
    validateManifest(baseManifest("needs-proxy", { requires: ["proxyLaunch"] }))
  ];
  const runtime2 = createCardRuntime({
    host: requireRendererHost("t3-code-ui"),
    manifests: customManifests,
    renderers: {
      "needs-sessions": { mount() { mountedIds.push("needs-sessions"); return {}; } },
      "needs-proxy": { mount() { mountedIds.push("needs-proxy"); return {}; } }
    },
    config: { enabled: true, cards: { "needs-sessions": { enabled: true }, "needs-proxy": { enabled: true } } },
    shellFactory: () => createCardShell({ document: makeFakeDocument() }),
    rpcClient: createRpcClient({ binding: null }),
    localStorage: backend,
    sessionStorage: backend
  });
  await turn();
  assert.deepEqual(mountedIds, ["needs-sessions"]);
  await runtime2.dispose();
});

test("tasks 卡片经看板控制面（api.board）支持长 `:`/`%` 子代理线程 ID 与 listRecentUserSessions 自动加入", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "companion-t3-tasks-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const longT3SubagentId = "thread:019c8e12-3456-7890-abcd-ef0123456789:subagent%3Aworker-alpha:child%2Fstep-001:session_long_identifier_exceeding_128_characters_0123456789abcdef";
  assert.ok(longT3SubagentId.length > 128);
  assert.equal(isSafeSessionId(longT3SubagentId), true);
  assert.equal(isSafeSessionId("../escape/path"), false);
  assert.equal(isSafeSessionId("bad id with space"), false);

  const t3Sessions = [
    { key: "existing:1", id: "thread:existing-00000001", createdAt: 1000, ready: true }
  ];
  const source = {
    async canonicalId(id) { return id; },
    async aliases() { return []; },
    async projectOf() { return "proj:t3-main"; },
    async titles() { return new Map([[longT3SubagentId, "T3 子代理任务"]]); },
    async status() { return { status: "running", updatedAt: 2000, turnAt: 2000, activity: "处理中", summary: null }; },
    async trace() { return { turns: [], updatedAt: 2000 }; },
    async stamp() { return "1"; },
    async fingerprint() { return "1"; },
    async listRecentUserSessions({ skipKeys, baselineOnly } = {}) {
      if (baselineOnly) return t3Sessions.map((s) => ({ key: s.key, known: true, ready: true, id: null, createdAt: null }));
      return t3Sessions.map((s) => (skipKeys?.has(s.key) ? { key: s.key, known: true, ready: true, id: null, createdAt: null } : s));
    }
  };
  const hostInfo = { id: "t3-code", displayName: "T3 Code", capabilities: { sessions: true, sessionTrace: true, sessionDiscovery: true, planHint: false }, storageSuffix: "-t3-code" };
  const board = createTaskBoardController({ hostInfo, source, dataDir: dir, isValidId: isSafeSessionId, logger: { info() {}, warn() {} } });
  t.after(() => board.dispose());
  const api = createCardApi({
    manifest: validateManifest(baseManifest("tasks", { capabilities: ["rpc"], requires: ["sessions"], apiVersion: 2, serviceCapabilities: ["board"] })),
    hostApi: { host: "t3-code", hostInfo, board, media: { interceptor: { register() {}, toUrl: (u) => u } } }
  });
  assert.equal(api.board, board);

  const service = createTasksService(api);
  t.after(() => service.dispose());

  // 手动 add / rename / recolor / seen / visit / trace / remove / restore 全部支持长 `:`/`%` ID。
  const added = await service.methods.add({ threadId: longT3SubagentId, title: "子代理" }, {});
  assert.equal(added.tasks.length, 1);
  assert.equal(added.tasks[0].threadId, longT3SubagentId);
  assert.equal(added.tasks[0].name, "T3 子代理任务");

  const visited = await service.methods.visit({ threadId: longT3SubagentId }, {});
  assert.deepEqual(visited.recent, [longT3SubagentId]);

  const trace = await service.methods.trace({ threadId: longT3SubagentId }, {});
  assert.equal(trace.threadId, longT3SubagentId);

  const removed = await service.methods.remove({ threadId: longT3SubagentId }, {});
  assert.equal(removed.tasks.length, 0);
  const restored = await service.methods.restore({ token: removed.removed.token }, {});
  assert.equal(restored.tasks[0].threadId, longT3SubagentId);

  // 自动加入通过 api.sessions.listRecentUserSessions() 发现新的长 ID 会话（不依赖 recentRollouts / sessionMeta）。
  const autoId = "thread:019c8e12:subagent%3Aauto-added-002";
  await service.applyConfig({ enabled: true, cards: { tasks: { enabled: true, settings: { autoAdd: true } } } });
  await board.discovery.start();
  t3Sessions.push({ key: "new:2", id: autoId, createdAt: Date.now(), ready: true });
  await board.discovery.scanOnce();
  const listed = await service.methods.list({}, {});
  assert.ok(listed.tasks.some((task) => task.threadId === autoId), "应通过 listRecentUserSessions 自动加入新会话");

  // 仍拒绝路径穿越与非法字符。
  await assert.rejects(service.methods.add({ threadId: "../etc/passwd" }, {}), { code: "RPC_INVALID_PARAMS" });
  await assert.rejects(service.methods.visit({ threadId: "bad id" }, {}), { code: "RPC_INVALID_PARAMS" });
});

test("通用 HostSupervisor 支持自定义宿主（watch/poll/attach/detach/inspectProxy/status）", async (t) => {
  const timer = clock();
  const bridge = nativeBridge(snapshot([]));
  const sessions = [];
  const handled = [];
  const customHost = validateHostDescriptor({
    id: "t3-code",
    displayName: "T3 Code",
    capabilities: { sessions: true, proxyLaunch: true, autoRelaunch: true },
    isAppTarget: () => true,
    filterMainTargets: (list) => list
  });
  const hostAdapter = {
    ...customHost,
    descriptor: customHost,
    buildLaunchArgs: (port, proxyPort) => [`--remote-debugging-port=${port}`, ...(proxyPort ? [`--proxy-server=http://127.0.0.1:${proxyPort}`] : [])],
    buildLaunchEnv: () => ({}),
    parseDebugArgs: (args = []) => {
      const portArg = (args ?? []).find((a) => a.startsWith("--remote-debugging-port="));
      const proxyArg = (args ?? []).find((a) => a.startsWith("--proxy-server=http://127.0.0.1:"));
      return {
        known: true,
        debugPort: portArg ? Number(portArg.split("=")[1]) : null,
        debugAddress: "127.0.0.1",
        proxyPort: proxyArg ? Number(proxyArg.split(":").at(-1)) : null
      };
    },
    isDebugInstance: (parsed) => parsed.known && Number.isInteger(parsed.debugPort)
  };
  const supervisor = createHostSupervisor({
    hostAdapter,
    nativeBridge: bridge,
    hostPlatform: "darwin",
    initialConfig: { agent: { autoRelaunch: true }, launch: { proxy: { enabled: false, port: 7890 } } },
    waitForTargets: async () => [{ id: "main" }],
    sessionFactory: (opts) => {
      const s = { opts, stopped: false, configs: [], async start() {}, async stop() { s.stopped = true; }, async applyConfig(c) { s.configs.push(c); }, isMediaPlaying: async () => true };
      sessions.push(s);
      return s;
    },
    onHandledKey: (key) => handled.push(key),
    now: timer.now,
    setTimer: timer.setTimeoutImpl,
    clearTimer: timer.clearTimeoutImpl,
    sleepImpl: async () => {},
    notifyImpl: async () => {},
    logger: { info() {}, warn() {} }
  });
  t.after(() => supervisor.stop());

  await supervisor.start();
  const runningApp = app(501, 900_000, ["--remote-debugging-port=9444", "--proxy-server=http://127.0.0.1:7899"]);
  bridge.value = snapshot([runningApp], timer.now() + 1);
  bridge.watches[0].onSnapshot(bridge.value);
  await flush();

  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].opts.host, "t3-code");
  assert.deepEqual(supervisor.attachment, { pid: 501, port: 9444, key: runningApp.key });
  assert.equal(await supervisor.isMediaPlaying(), true);
  assert.deepEqual(await supervisor.inspectProxy(), { supported: true, running: true, proxyPort: 7899 });
  assert.deepEqual(supervisor.getStatus({ available: true }), {
    id: "t3-code",
    displayName: "T3 Code",
    running: true,
    pid: 501,
    attached: true,
    port: 9444,
    proxyPort: 7899,
    lastEvent: null
  });

  // watch 退出后自动降级轮询并按退避重试 watch。
  bridge.watches[0].onExit(new Error("boom"));
  await timer.advance(1000);
  assert.equal(bridge.watches.length, 2);

  // 宿主退出后 detach。
  bridge.value = snapshot([], timer.now() + 2);
  bridge.watches[1].onSnapshot(bridge.value);
  await flush();
  assert.equal(sessions[0].stopped, true);
  assert.equal(supervisor.attachment, null);
});

test("settings-panel 消费统一 hostInfo 与 agent.hostStatus，零宿主名硬编码", async () => {
  const doc = makeFakeDocument();
  const customHost = {
    id: "t3-code",
    displayName: "T3 Code",
    capabilities: { sessions: true, quota: false, proxyLaunch: false, placement: false, planHint: false, autoRelaunch: false }
  };
  const call = async (method) => {
    if (method === "companion.settings.get") {
      return {
        config: { version: 2, revision: 1, enabled: true, placement: "standalone-button", locale: "zh-CN", order: [], cards: {}, launch: { proxy: { enabled: false, port: 7890 } }, agent: { autoRelaunch: true }, updates: { auto: true } },
        catalog: [],
        host: "t3-code",
        hostInfo: customHost
      };
    }
    if (method === "companion.agent.status") {
      return {
        available: true,
        version: "0.8.0",
        hostStatus: { id: "t3-code", displayName: "T3 Code", running: true, attached: true, port: 9555, proxyPort: null, lastEvent: null }
      };
    }
    if (method === "companion.update.status") return { supported: false };
    throw new Error(`unexpected ${method}`);
  };
  const panel = createSettingsPanel({ document: doc, call, host: customHost });
  doc.body.append(panel.element);
  await panel.open();
  const walk = (node) => [node, ...node.children.flatMap(walk)];
  const fieldset = (title) => walk(panel.element).find((el) => el.tagName === "legend" && el.textContent === title)?.parentNode;
  assert.equal(fieldset("显示方式").hidden, true);
  assert.equal(fieldset("启动").hidden, true);
  assert.equal(fieldset("自动加载").hidden, true);
  assert.ok(panel.element.textContent.includes("T3 Code"));
  assert.ok(panel.element.textContent.includes("已连接"));
  assert.ok(panel.element.textContent.includes("9555"));
  panel.destroy();
});

test("usage 卡片不依赖 host.id === 'antigravity'，直接消费任意宿主的 ctx.host.quota() QuotaSnapshot", async () => {
  const doc = makeFakeDocument();
  const root = doc.createElement("div").attachShadow();
  const wrap = doc.createElement("div");
  const head = doc.createElement("div");
  const plan = doc.createElement("span");
  plan.className = "plan";
  const ago = doc.createElement("span");
  ago.className = "ago";
  const btn = doc.createElement("button");
  const sections = doc.createElement("div");
  sections.className = "sections";
  const notes = doc.createElement("div");
  notes.className = "notes";
  head.append(plan, ago, btn);
  wrap.append(head, sections, notes);
  root.append(wrap);

  const headers = [];
  const controller = new AbortController();
  const effects = createEffects({ signal: controller.signal });
  const handle = mountUsageCard({
    root,
    rpc: () => { throw new Error("不应调用 RPC"); },
    effects,
    signal: controller.signal,
    host: {
      id: "custom-multi-host",
      displayName: "Custom Host",
      quotaTitle: { zh: "自定义额度", en: "Custom Quota" },
      async quota() {
        return {
          fetchedAt: Date.now(),
          providers: [
            { id: "claude", title: "Claude", plan: "Max", state: "ok", windows: [{ label: "5h", remainingPercent: 82, resetsAtMs: null }] },
            { id: "a", title: "A", state: "denied" },
            { id: "b", title: "B", state: "error", message: "网络错误" },
            { id: "c", title: "C", state: "denied" }
          ]
        };
      }
    },
    setHeader: (h) => headers.push(h),
    isVisible: () => true,
    locale: "zh-CN"
  });
  try {
    await turn();
    assert.equal(headers[0].title, "自定义额度");
    assert.ok(sections.textContent.includes("Claude"));
    assert.ok(sections.textContent.includes("82%"));
    assert.deepEqual(notes.children.map((row) => [row.textContent, row.dataset.tone]), [
      ["B：网络错误", "warn"],
      ["已关闭额度读取：A、C", ""]
    ]);
  } finally {
    controller.abort();
    await effects.dispose();
    handle.dispose();
  }
});

test("通用浮动抽屉底座（floating-drawer.mjs）支持开关、可见性回调、诊断与清理", () => {
  const doc = makeFakeDocument();
  const host = doc.createElement("div");
  host.attachShadow({ mode: "open" });
  const events = [];
  const adapter = createFloatingDrawerAdapter({
    host,
    hasCards: true,
    onVisibilityChange: (event) => events.push(event)
  });
  assert.equal(adapter.isPlaced(), true);
  assert.equal(adapter.isOpen(), false);
  assert.deepEqual(events.at(-1), { visible: false, reason: "initial", placement: "standalone-button" });
  adapter.setOpen(true);
  assert.equal(adapter.isOpen(), true);
  assert.deepEqual(events.at(-1), { visible: true, reason: "popover", placement: "standalone-button" });
  assert.equal(adapter.getDiagnostics().entry, "floating");
  adapter.dispose();
  assert.equal(adapter.isPlaced(), false);
});
