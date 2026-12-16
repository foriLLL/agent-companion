import assert from "node:assert/strict";
import test from "node:test";
import { CdpInjector } from "../src/transports/cdp/injector.mjs";
import { RPC_BINDING_NAME } from "../src/rpc-bridge.mjs";
import { createInjectionArtifact } from "../src/injection.mjs";
import { CARD_MANIFESTS } from "../src/card-registry.mjs";
import { normalizeRuntimeConfig } from "../src/platform/config/runtime-config.mjs";

// 内置卡片组成的注入产物；界面代码用占位，页面行为由 FakeSocket 模拟。
const BUILTIN_ARTIFACT = createInjectionArtifact({
  manifests: CARD_MANIFESTS, renderers: CARD_MANIFESTS.map(({ id }) => ({ id, hash: `hash-${id}`, code: `/* ${id} */` }))
});
const ARTIFACT_HASH = BUILTIN_ARTIFACT.hash;

const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;

class AutoReplyWebSocket {
  static OPEN = 1;
  static instances = [];
  static onSend = null;

  readyState = 0;
  calls = [];
  health = null;
  probe = { ok: true };
  hang = false;
  scripts = new Map();
  nextScriptId = 0;
  #listeners = new Map();

  constructor() {
    AutoReplyWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = AutoReplyWebSocket.OPEN;
      this.#emit("open", {});
    });
  }

  addEventListener(type, listener) {
    let listeners = this.#listeners.get(type);
    if (!listeners) {
      listeners = new Set();
      this.#listeners.set(type, listeners);
    }
    listeners.add(listener);
  }

  send(serialized) {
    const message = JSON.parse(serialized);
    this.calls.push(message);
    AutoReplyWebSocket.onSend?.(message);
    // 半开连接：套接字仍是 OPEN，但再也收不到任何回复。
    if (this.hang) return;
    let result = {};
    if (message.method === "Page.addScriptToEvaluateOnNewDocument") {
      const identifier = `script-${++this.nextScriptId}`;
      this.scripts.set(identifier, message.params.source);
      result = { identifier };
    } else if (message.method === "Page.removeScriptToEvaluateOnNewDocument") {
      this.scripts.delete(message.params.identifier);
    } else if (message.method === "Runtime.callFunctionOn") {
      result = { result: { value: true } };
    } else if (message.method === "Runtime.evaluate") {
      const source = message.params.expression;
      if (source.includes("bootstrap(")) {
        const payload = JSON.parse(source.slice(source.lastIndexOf("bootstrap(") + "bootstrap(".length, -1));
        this.health = payload.action === "unmount" ? null : {
          artifactHash: payload.artifactHash,
          mounted: true,
          config: normalizeRuntimeConfig(payload.config, CARD_MANIFESTS),
          // 整页注入时随平台送来的卡片界面（register 调用）。
          cards: Object.fromEntries([...source.matchAll(/\.register\("([a-z0-9-]+)", "([^"]+)"/g)].map(([, id, hash]) => [id, hash])),
        };
        result = { result: { value: { status: payload.action === "unmount" ? "unmounted" : "mounted" } } };
      } else if (source.includes(".defineCard(")) {
        const [, id, hash] = source.match(/\.defineCard\("([a-z0-9-]+)", "([^"]+)"/);
        this.health.cards[id] = hash;
        result = { result: { value: { status: "defined", id } } };
      } else if (source.includes("probeRpc(")) {
        result = { result: { value: this.probe } };
      } else if (source.includes("window.top")) {
        result = { result: { value: true } };
      } else if (message.params.returnByValue === false) {
        result = { result: { objectId: "sink-1" } };
      } else if (source.startsWith('globalThis["__AGENT_COMPANION__"]?.runtime?.applyConfig(')) {
        this.health.config = JSON.parse(source.slice(source.indexOf("applyConfig(") + "applyConfig(".length, -1));
        result = { result: { value: true } };
      } else {
        result = { result: { value: this.health } };
      }
    }
    queueMicrotask(() => this.#emit("message", {
      data: JSON.stringify({ id: message.id, result })
    }));
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.#emit("close", {});
  }

  emitMessage(payload) {
    this.#emit("message", { data: JSON.stringify(payload) });
  }

  #emit(type, event) {
    for (const listener of [...(this.#listeners.get(type) ?? [])]) listener(event);
  }
}

const mainTarget = {
  id: "main",
  type: "page",
  title: "Codex",
  url: "app://-/index.html",
  webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/main"
};
const auxiliaryTarget = {
  id: "pet",
  type: "page",
  title: "Pet",
  url: "app://-/avatar-overlay-composition-surface.html?surfaceId=mascot-badge",
  webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/pet"
};
let cdpTargets = [mainTarget];

test.before(() => {
  AutoReplyWebSocket.instances = [];
  globalThis.WebSocket = AutoReplyWebSocket;
  globalThis.fetch = async () => ({
    ok: true,
    async json() {
      return cdpTargets;
    }
  });
});

test.after(() => {
  globalThis.fetch = originalFetch;
  if (originalWebSocket === undefined) delete globalThis.WebSocket;
  else globalThis.WebSocket = originalWebSocket;
});

test("mount 只在主 renderer 注入 Runtime binding", async () => {
  cdpTargets = [mainTarget];
  AutoReplyWebSocket.instances = [];
  const injector = new CdpInjector(9222, { host: "codex",
    rpcHandler: async () => ({ ok: true })
  });

  const result = await injector.injectOnce("mount");
  assert.equal(result.length, 1);
  const calls = AutoReplyWebSocket.instances[0].calls;
  const methods = calls.map(({ method }) => method);
  assert.deepEqual(methods, [
    "Page.enable",
    "Runtime.enable",
    "Runtime.addBinding",
    "Runtime.evaluate"
  ]);
  assert.deepEqual(
    calls.filter(({ method }) => method === "Runtime.addBinding").map(({ params }) => params.name),
    [RPC_BINDING_NAME]
  );
});

test("常驻 mount 在当前文档和新文档中都先加载本地 runtime prelude", async () => {
  cdpTargets = [mainTarget];
  AutoReplyWebSocket.instances = [];
  const prelude = "globalThis.__localHlsLoaded = true;";
  const injector = new CdpInjector(9222, { host: "codex",
    rpcHandler: async () => ({ ok: true }),
    runtimePrelude: prelude,
    logger: { info() {}, warn() {} }
  });

  await injector.start();
  injector.stop();

  const calls = AutoReplyWebSocket.instances[0].calls;
  const newDocument = calls.find(({ method }) => method === "Page.addScriptToEvaluateOnNewDocument");
  const evaluate = calls.find(({ method }) => method === "Runtime.evaluate");
  assert.ok(newDocument.params.source.startsWith(prelude));
  assert.ok(evaluate.params.expression.startsWith(prelude));
  assert.match(newDocument.params.source, /agent-companion-root/);
  assert.match(evaluate.params.expression, /agent-companion-root/);
});

test("重叠扫描不会为同一 target 重复注入或泄漏连接", async () => {
  cdpTargets = [mainTarget];
  AutoReplyWebSocket.instances = [];
  const injector = new CdpInjector(9222, { host: "codex",
    rpcHandler: async () => ({ ok: true }),
    logger: { info() {}, warn() {} }
  });

  await injector.start();
  // start() 已完成首轮扫描并建立会话；再并发触发多轮扫描。
  // 串行化守卫应让并发调用复用同一进行中的扫描，对同一 target 只保留一个会话。
  await Promise.all([injector.scanNow(), injector.scanNow(), injector.scanNow()]);

  const addBindingCalls = AutoReplyWebSocket.instances
    .flatMap((socket) => socket.calls)
    .filter(({ method }) => method === "Runtime.addBinding");
  assert.equal(addBindingCalls.length, 1, "同一 target 只应注册一次 RPC binding");
  const openSockets = AutoReplyWebSocket.instances.filter((socket) => socket.readyState === AutoReplyWebSocket.OPEN);
  assert.equal(openSockets.length, 1, "重叠扫描不应泄漏额外的打开连接");
  injector.stop();
});

test("stop() 之后触发的扫描不会重新建立会话", async () => {
  cdpTargets = [mainTarget];
  AutoReplyWebSocket.instances = [];
  const injector = new CdpInjector(9222, { host: "codex",
    rpcHandler: async () => ({ ok: true }),
    logger: { info() {}, warn() {} }
  });

  await injector.start();
  injector.stop();
  const socketsAfterStop = AutoReplyWebSocket.instances.length;
  // stop() 后触发的扫描应因 #stopped 提前返回，不再新建连接。
  await injector.scanNow();
  assert.equal(AutoReplyWebSocket.instances.length, socketsAfterStop, "stop() 后不应再打开新连接");
});

test("辅助 renderer 只执行 unmount 清理，不注册 RPC binding", async () => {
  cdpTargets = [mainTarget, auxiliaryTarget];
  AutoReplyWebSocket.instances = [];
  const injector = new CdpInjector(9222, { host: "codex",
    rpcHandler: async () => ({ ok: true })
  });

  await injector.injectOnce("mount");
  assert.equal(AutoReplyWebSocket.instances.length, 2);
  const auxiliaryMethods = AutoReplyWebSocket.instances[0].calls.map(({ method }) => method);
  const mainMethods = AutoReplyWebSocket.instances[1].calls.map(({ method }) => method);
  assert.deepEqual(auxiliaryMethods, ["Runtime.evaluate"]);
  assert.equal(mainMethods.includes("Runtime.addBinding"), true);
});

test("unmount 不创建无接收方的 RPC binding", async () => {
  cdpTargets = [mainTarget];
  AutoReplyWebSocket.instances = [];
  const injector = new CdpInjector(9222, { host: "codex" });

  await injector.injectOnce("unmount");
  const methods = AutoReplyWebSocket.instances[0].calls.map(({ method }) => method);
  assert.deepEqual(methods, ["Page.enable", "Runtime.enable", "Runtime.evaluate"]);
});

test("enabled=false 时仍挂载新页面的设置入口，已有 runtime 通过配置停用和恢复", async (t) => {
  cdpTargets = [mainTarget];
  AutoReplyWebSocket.instances = [];

  // 总开关关闭启动：照常建立 RPC 与挂载入口，runtime 负责只移除业务卡片。
  const disabledInjector = new CdpInjector(9222, { host: "codex",
    rpcHandler: async () => ({ ok: true }),
    enabled: false,
    logger: { info() {}, warn() {} }
  });
  t.after(() => disabledInjector.stop());
  await disabledInjector.start();
  assert.equal(AutoReplyWebSocket.instances.length, 1, "总开关关闭仍应挂载平台入口");
  const disabledSocket = AutoReplyWebSocket.instances[0];
  assert.equal(disabledSocket.health.mounted, true);
  assert.equal(disabledSocket.health.config.enabled, false);
  assert.equal(disabledSocket.calls.filter(({ method }) => method === "Runtime.addBinding").length, 1);
  assert.equal(disabledSocket.scripts.size, 2, "禁用时导航也保留入口（代码段 + 配置段）");
  cdpTargets = [mainTarget, { ...mainTarget, id: "new-page" }];
  await disabledInjector.scanNow();
  assert.equal(AutoReplyWebSocket.instances.length, 2, "禁用期间新开的页面仍挂载");
  assert.equal(AutoReplyWebSocket.instances[1].health.config.enabled, false);
  disabledInjector.stop();
  cdpTargets = [mainTarget];

  // 已经建立的 runtime 保留，由 applyConfig 停用卡片。
  const injector = new CdpInjector(9222, { host: "codex",
    rpcHandler: async () => ({ ok: true }),
    logger: { info() {}, warn() {} }
  });
  t.after(() => injector.stop());
  await injector.start();
  const socket = AutoReplyWebSocket.instances.at(-1);

  injector.setConfig({ enabled: false });
  await injector.scanNow();
  assert.equal(socket.health.config.enabled, false);
  injector.setConfig({ enabled: true });
  await injector.scanNow();
  assert.equal(socket.health.config.enabled, true);
  const mounts = socket.calls.filter(({ method, params }) => method === "Runtime.evaluate" && params.expression.includes('"action":"mount"'));
  const updates = socket.calls.filter(({ method, params }) => method === "Runtime.evaluate" && params.expression.startsWith('globalThis["__AGENT_COMPANION__"]?.runtime?.applyConfig('));
  assert.equal(mounts.length, 1, "总开关不重跑 bundle");
  assert.equal(updates.length, 2);

});

test("unmount 和辅助 renderer 清理都不执行 HLS runtime prelude", async () => {
  cdpTargets = [mainTarget, auxiliaryTarget];
  AutoReplyWebSocket.instances = [];
  const prelude = "globalThis.__mustNotRunDuringUnmount = true;";
  const injector = new CdpInjector(9222, { host: "codex", runtimePrelude: prelude });

  await injector.injectOnce("unmount");

  for (const socket of AutoReplyWebSocket.instances) {
    const evaluation = socket.calls.find(({ method }) => method === "Runtime.evaluate");
    assert.ok(evaluation);
    assert.doesNotMatch(evaluation.params.expression, /__mustNotRunDuringUnmount/);
  }
});

test("Injector 拒绝无效的运行时前导与未知 / 缺省宿主", () => {
  assert.throws(() => new CdpInjector(9222, { host: "codex", runtimePrelude: null }), /必须是字符串/);
  assert.throws(() => new CdpInjector(9222, {}), { code: "UNKNOWN_HOST" });
  assert.throws(() => new CdpInjector(9222, { host: "vscode" }), { code: "UNKNOWN_HOST" });
});

const mountCalls = (socket) => socket.calls.filter(({ method, params }) => method === "Runtime.evaluate" && params.expression.includes('"action":"mount"'));
const configCalls = (socket) => socket.calls.filter(({ method, params }) => method === "Runtime.evaluate" && params.expression.startsWith('globalThis["__AGENT_COMPANION__"]?.runtime?.applyConfig('));
const quietLogger = { info() {}, warn() {}, debug() {} };

async function runningInjector(t, options = {}) {
  cdpTargets = [mainTarget];
  AutoReplyWebSocket.instances = [];
  const injector = new CdpInjector(9222, { host: "codex", logger: quietLogger, artifact: BUILTIN_ARTIFACT, ...options });
  t.after(() => injector.stop());
  await injector.start();
  return { injector, socket: AutoReplyWebSocket.instances.at(-1) };
}

test("v2 settings、未知卡片与顺序完整透传，配置变化不重跑 bundle", async (t) => {
  const initial = {
    version: 2, enabled: true, revision: 7, placement: "standalone-button",
    order: ["future-card", "emby"],
    cards: { emby: { enabled: true, settings: { subtitles: { language: "chi" } } }, "future-card": { enabled: true, settings: { title: "未来" } } },
  };
  const { injector, socket } = await runningInjector(t, { config: initial });
  assert.deepEqual(socket.health.config, normalizeRuntimeConfig(initial, CARD_MANIFESTS));
  assert.equal(socket.health.artifactHash, ARTIFACT_HASH);
  const next = structuredClone(initial);
  next.revision = 8;
  next.order = ["emby", "future-card", "games"];
  next.placement = "inline-in-summary";
  next.cards.emby.settings.subtitles.language = "eng";
  next.cards["future-card"].settings.title = "更新";
  injector.setConfig({ config: next });
  await injector.scanNow();
  assert.deepEqual(socket.health.config, normalizeRuntimeConfig(next, CARD_MANIFESTS));
  assert.equal(mountCalls(socket).length, 1);
  assert.equal(configCalls(socket).length, 1);
  assert.equal(socket.scripts.size, 2, "旧的配置段已移除，代码段保留（配置变化不重发平台源码）");
  const registered = [...socket.scripts.values()].find((source) => source.includes("bootstrap("));
  const payload = JSON.parse(registered.slice(registered.lastIndexOf("bootstrap(") + "bootstrap(".length, -1));
  assert.deepEqual(payload.config, socket.health.config);
  assert.equal(socket.calls.filter(({ method }) => method === "Runtime.addBinding").length, 1);
});

test("首屏只送启用的 immediate 卡片；其余由页面按需拉取（rpc.load），bridge 只执行产物里登记过的代码；卡片目录变化才整体重建", async (t) => {
  const initial = { revision: 1, cards: { emby: { enabled: false, settings: {} } } };
  const { injector, socket } = await runningInjector(t, { config: initial, rpcHandler: async () => ({ ok: true }) });
  const mount = mountCalls(socket)[0].params.expression;
  assert.ok(mount.includes('.register("tasks", "hash-tasks"'), "启用的 immediate 卡片随整页注入");
  assert.ok(!mount.includes('.register("emby"') && !mount.includes("/* emby */"), "关闭的卡片不送代码");
  assert.ok(!mount.includes('.register("hongguo"') && !mount.includes("/* hongguo */"), "first-visible 卡片不随首屏注入");
  assert.ok(!mount.includes("__companionAsset"), "共享 HLS 不随首屏注入");
  const defines = () => socket.calls.filter(({ method, params }) => method === "Runtime.evaluate" && params.expression.includes(".defineCard("));
  injector.setConfig({ config: { ...initial, revision: 2, cards: { emby: { enabled: true, settings: {} } } } });
  await injector.scanNow();
  assert.equal(defines().length, 0, "后台不再主动补送：卡片区可见时页面自己拉取");
  assert.equal(mountCalls(socket).length, 1, "启用卡片不重建页面");

  // 页面按需拉取：bridge 在请求方的执行上下文里执行预构建代码，执行完才回包。
  const load = (id, params) => new Promise((resolve) => {
    const responses = [];
    const sent = socket.calls.length;
    socket.emitMessage({ method: "Runtime.bindingCalled", params: { name: RPC_BINDING_NAME, executionContextId: 7, payload: JSON.stringify({ id, method: "rpc.load", params }) } });
    const check = () => {
      const reply = socket.calls.slice(sent).find(({ method, params: call }) => method === "Runtime.callFunctionOn" && JSON.stringify(call).includes(id));
      if (reply) resolve({ reply: JSON.stringify(reply.params), responses }); else setTimeout(check, 5);
    };
    check();
  });
  const current = injector.artifact;
  const stale = await load("page-load-0", { kind: "card", id: "emby" });
  assert.match(stale.reply, /RPC_LOAD_UNAVAILABLE/, "没带产物版本与卡片哈希（旧运行时）的请求一律拒绝");
  const loaded = await load("page-load-1", { kind: "card", id: "emby", hash: current.renderers.get("emby").hash, artifact: current.hash });
  assert.equal(defines().length, 1);
  assert.ok(defines()[0].params.expression.includes("/* emby */"));
  assert.equal(defines()[0].params.contextId, 7, "在请求方的执行上下文里执行");
  assert.match(loaded.reply, /"ok":true/);
  injector.setConfig({ config: { ...initial, revision: 3, cards: { emby: { enabled: false, settings: {} } } } });
  const disabled = await load("page-load-disabled", { kind: "card", id: "emby", hash: current.renderers.get("emby").hash, artifact: current.hash });
  assert.match(disabled.reply, /RPC_LOAD_UNAVAILABLE/, "已关闭的卡片不送代码");
  injector.setConfig({ config: { ...initial, revision: 4, cards: { emby: { enabled: true, settings: {} } } } });
  const rejected = await load("page-load-2", { kind: "card", id: "not-a-card" });
  assert.match(rejected.reply, /RPC_LOAD_UNAVAILABLE/, "产物里没有的卡片一律拒绝");
  const asset = BUILTIN_ARTIFACT.assets.get("media-hls");
  const wrongHash = await load("page-load-3", { kind: "asset", id: "media-hls", hash: "0".repeat(64) });
  assert.match(wrongHash.reply, /RPC_LOAD_UNAVAILABLE/, "共享资源哈希不一致一律拒绝");
  await load("page-load-4", { kind: "asset", id: "media-hls", hash: asset.hash });
  assert.ok(socket.calls.some(({ method, params }) => method === "Runtime.evaluate" && params.expression.includes(`.defineAsset("media-hls", "${asset.hash}"`)), "哈希一致的预构建 HLS 送进页面");

  injector.setArtifact(createInjectionArtifact({ manifests: CARD_MANIFESTS,
    renderers: CARD_MANIFESTS.map(({ id }) => ({ id, hash: id === "tasks" ? "hash-tasks-2" : `hash-${id}`, code: `/* ${id} */` })) }));
  await injector.scanNow();
  assert.equal(mountCalls(socket).length, 2, "卡片代码更新后整体重新注入");
  assert.equal(socket.health.cards.tasks, "hash-tasks-2");
});

test("健康配置一致时不重复更新、注入或注册导航脚本", async (t) => {
  const { injector, socket } = await runningInjector(t);
  await injector.scanNow();
  await injector.scanNow();
  assert.equal(mountCalls(socket).length, 1);
  assert.equal(configCalls(socket).length, 0);
  assert.equal(socket.calls.filter(({ method }) => method === "Page.addScriptToEvaluateOnNewDocument").length, 2, "代码段与配置段各登记一次");
});

test("页面重载执行旧配置时，即使 Node 已推送也重新 applyConfig", async (t) => {
  const { injector, socket } = await runningInjector(t);
  const oldConfig = structuredClone(socket.health.config);
  injector.setConfig({ cards: { emby: { settings: { audio: "eng" } } }, revision: 3 });
  await injector.scanNow();
  const desired = structuredClone(socket.health.config);
  socket.health = { artifactHash: ARTIFACT_HASH, mounted: true, config: oldConfig };
  await injector.scanNow();
  assert.deepEqual(socket.health.config, desired);
  assert.equal(configCalls(socket).length, 2, "当前页面真实配置是最终依据");
  assert.equal(mountCalls(socket).length, 1);
  const registrations = socket.calls.filter(({ method }) => method === "Page.addScriptToEvaluateOnNewDocument");
  assert.equal(registrations.length, 3, "配置变化只重登记配置段；重载修正不再次注册相同配置");
  assert.ok(registrations[2].params.source.length < 20_000, "配置段只是一行启动调用，不含平台源码");
});

test("artifact 不匹配或 runtime 丢失才重新运行 bundle", async (t) => {
  const { injector, socket } = await runningInjector(t, { runtimePrelude: "/* fixture prelude */" });
  socket.health.artifactHash = "previous-artifact";
  await injector.scanNow();
  assert.equal(mountCalls(socket).length, 2);
  assert.equal(socket.health.artifactHash, ARTIFACT_HASH);
  socket.health = null;
  await injector.scanNow();
  assert.equal(mountCalls(socket).length, 3);
  assert.equal(configCalls(socket).length, 0);
  assert.ok(mountCalls(socket).every(({ params }) => params.expression.startsWith("/* fixture prelude */")));
});

test("停用后导航脚本也携带 enabled=false，重载不会重新启用卡片", async (t) => {
  const { injector, socket } = await runningInjector(t);
  injector.setConfig({ enabled: false });
  await injector.scanNow();
  const script = [...socket.scripts.values()].find((source) => source.includes("bootstrap("));
  const payload = JSON.parse(script.slice(script.lastIndexOf("bootstrap(") + "bootstrap(".length, -1));
  assert.equal(payload.config.enabled, false);
  socket.health = { artifactHash: ARTIFACT_HASH, mounted: true, config: payload.config };
  await injector.scanNow();
  assert.equal(configCalls(socket).length, 1);
  assert.equal(mountCalls(socket).length, 1);
});

test("legacy getter/setter 兼容，配置与 getter 不共享可变 settings", () => {
  const settings = { nested: { value: 1 } };
  const injector = new CdpInjector(9222, { host: "codex", cards: { emby: false }, cardOrder: ["emby"], artifact: BUILTIN_ARTIFACT });
  assert.equal(injector.cards.emby, false);
  assert.deepEqual(injector.cardOrder, ["proxy", "usage", "tasks", "todo", "hongguo", "emby"]);
  injector.setConfig({ cards: { emby: { settings } } });
  settings.nested.value = 99;
  assert.equal(injector.cards.emby, false);
  assert.equal(injector.config.cards.emby.settings.nested.value, 1);
  const snapshot = injector.config;
  snapshot.cards.emby.settings.nested.value = 77;
  assert.equal(injector.config.cards.emby.settings.nested.value, 1);
  injector.setConfig({ cards: { emby: true }, placement: "inline-in-summary" });
  assert.equal(injector.cards.emby, true);
  assert.equal(injector.placement, "inline-in-summary");
  assert.equal(injector.config.cards.emby.settings.nested.value, 1);
});

test("共享配置归一化支持新 registry 默认值，并过滤损坏输入", () => {
  const manifests = [{ id: "brand-new", defaultEnabled: false }, { id: "other", defaultEnabled: true }];
  const value = normalizeRuntimeConfig({ cards: { "future-card": { enabled: true, settings: { x: [1, 2] } } }, order: ["future-card", "future-card", "constructor", 7, "other"] }, manifests);
  assert.deepEqual(value.order, ["future-card", "other", "brand-new"]);
  assert.deepEqual(value.cards, { "brand-new": { enabled: false, settings: {} }, other: { enabled: true, settings: {} }, "future-card": { enabled: true, settings: { x: [1, 2] } } });
  assert.doesNotThrow(() => normalizeRuntimeConfig(null, manifests));
  assert.doesNotThrow(() => normalizeRuntimeConfig({ order: {} }, manifests));
  assert.deepEqual(normalizeRuntimeConfig({ cards: [] }, manifests).cards.other, { enabled: true, settings: {} });
});

test("拒绝旧 revision，避免运行时无法接受的陈旧配置反复推送", () => {
  const injector = new CdpInjector(9222, { host: "codex", config: { revision: 4, cards: { emby: { enabled: false, settings: {} } } } });
  assert.equal(injector.setConfig({ config: { revision: 3, cards: { emby: true } } }), false);
  assert.equal(injector.config.revision, 4);
  assert.equal(injector.cards.emby, false);
});

test("CDP 重连重新登记导航脚本并撤销已知旧注册", async (t) => {
  const { injector, socket } = await runningInjector(t);
  const oldIdentifier = [...socket.scripts.keys()][0];
  socket.close();
  await injector.scanNow();
  const reconnected = AutoReplyWebSocket.instances.at(-1);
  assert.notEqual(reconnected, socket);
  assert.equal(reconnected.calls.find(({ method }) => method === "Page.removeScriptToEvaluateOnNewDocument")?.params.identifier, oldIdentifier);
  assert.equal(reconnected.scripts.size, 2);
  assert.equal(mountCalls(reconnected).length, 1);
});

test("stop 在首次异步注入期间发生时不会登记泄漏会话", async (t) => {
  cdpTargets = [mainTarget];
  AutoReplyWebSocket.instances = [];
  const injector = new CdpInjector(9222, { host: "codex", logger: quietLogger });
  t.after(() => { AutoReplyWebSocket.onSend = null; injector.stop(); });
  AutoReplyWebSocket.onSend = ({ method, params }) => {
    if (method === "Runtime.evaluate" && params.expression.includes('"action":"mount"')) injector.stop();
  };
  await injector.scanNow();
  assert.ok(AutoReplyWebSocket.instances.every((socket) => socket.readyState === 3));
});

test("start 在 CDP 就绪前取消，不会创建扫描定时器或连接", async t => {
  const abort = new AbortController();
  const previousFetch = globalThis.fetch;
  const previousInterval = globalThis.setInterval;
  let intervals = 0;
  globalThis.setInterval = () => { intervals += 1; return 1; };
  globalThis.fetch = async (_url, { signal }) => new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const injector = new CdpInjector(51234, { host: "codex", logger: quietLogger });
  t.after(() => { globalThis.fetch = previousFetch; globalThis.setInterval = previousInterval; injector.stop(); });
  const pending = assert.rejects(injector.start({ signal: abort.signal }), { name: "AbortError" });
  injector.stop();
  abort.abort();
  await pending;
  assert.equal(intervals, 0);
});

test("start 在首次扫描中 stop，不会复活定时器", async t => {
  const previousInterval = globalThis.setInterval;
  let intervals = 0;
  globalThis.setInterval = () => { intervals += 1; return 1; };
  cdpTargets = [mainTarget];
  AutoReplyWebSocket.instances = [];
  const injector = new CdpInjector(51234, { host: "codex", logger: quietLogger });
  t.after(() => { globalThis.setInterval = previousInterval; AutoReplyWebSocket.onSend = null; injector.stop(); });
  AutoReplyWebSocket.onSend = ({ method, params }) => {
    if (method === "Runtime.evaluate" && params.expression.includes('"action":"mount"')) injector.stop();
  };
  await injector.start();
  assert.equal(intervals, 0);
  assert.ok(AutoReplyWebSocket.instances.every(socket => socket.readyState === 3));
});

function probeCalls(socket) {
  return socket.calls.filter(({ method, params }) => method === "Runtime.evaluate" && params.expression.includes("probeRpc("));
}

function manualClock(start = 1_000) {
  let value = start;
  return { now: () => value, advance: (ms) => { value += ms; } };
}

// 不启动扫描定时器，每一轮都由测试显式驱动。
async function steppedInjector(t, options = {}) {
  cdpTargets = [mainTarget];
  AutoReplyWebSocket.instances = [];
  const clock = manualClock();
  const events = [];
  const injector = new CdpInjector(9222, { host: "codex", logger: quietLogger, now: clock.now,
    onEvent: (event, details) => events.push({ event, ...details }), ...options });
  t.after(() => injector.stop());
  await injector.scanNow();
  return { injector, clock, events, socket: AutoReplyWebSocket.instances.at(-1) };
}

test("探活按间隔执行，走页面 runtime 的 probeRpc，带独立超时", async (t) => {
  const { injector, clock, socket } = await steppedInjector(t);
  await injector.scanNow();
  assert.equal(probeCalls(socket).length, 0, "未到间隔不探活");
  clock.advance(5_000);
  await injector.scanNow();
  assert.equal(probeCalls(socket).length, 1);
  assert.match(probeCalls(socket)[0].params.expression, /probeRpc\(3000\)/);
  assert.equal(probeCalls(socket)[0].params.awaitPromise, true);
  await injector.scanNow();
  assert.equal(probeCalls(socket).length, 1, "成功后回到正常间隔");
});

test("RPC 不通连续两次才拆会话；中间恢复则清零，不误伤", async (t) => {
  const { injector, clock, events, socket } = await steppedInjector(t);
  socket.probe = { ok: false, reason: "RPC_TIMEOUT" };
  clock.advance(5_000);
  await injector.scanNow();
  assert.equal(socket.readyState, 1, "一次失败不断开");
  socket.probe = { ok: true };
  await injector.scanNow();
  assert.equal(probeCalls(socket).length, 2, "失败后下一轮立即复查");
  socket.probe = { ok: false, reason: "RPC_TIMEOUT" };
  clock.advance(5_000);
  await injector.scanNow();
  assert.equal(socket.readyState, 1, "复查成功已清零，这是新的第一次失败");
  assert.deepEqual(events, []);
  await injector.scanNow();
  assert.equal(socket.readyState, 3, "连续第二次失败断开会话");
  assert.equal(events.length, 1);
  assert.deepEqual({ ...events[0], reason: undefined }, { event: "session-reset", targetId: "main", attempts: 1, reason: undefined });
  assert.match(events[0].reason, /RPC_TIMEOUT/);
});

test("会话被拆后按退避重连：重新注册 binding、导航脚本并挂载；探活成功清零退避", async (t) => {
  const { injector, clock, events, socket } = await steppedInjector(t);
  socket.probe = { ok: false, reason: "BRIDGE_UNAVAILABLE" };
  clock.advance(5_000);
  await injector.scanNow();
  await injector.scanNow();
  assert.equal(socket.readyState, 3);
  await injector.scanNow();
  assert.equal(AutoReplyWebSocket.instances.length, 1, "退避期内不重连");
  clock.advance(1_000);
  await injector.scanNow();
  const second = AutoReplyWebSocket.instances.at(-1);
  assert.notEqual(second, socket);
  assert.equal(second.calls.filter(({ method }) => method === "Runtime.addBinding").length, 1);
  assert.equal(second.calls.filter(({ method }) => method === "Page.addScriptToEvaluateOnNewDocument").length, 2);
  assert.equal(mountCalls(second).length, 1);

  // 新会话仍然不通：退避翻倍。
  second.probe = { ok: false, reason: "RPC_TIMEOUT" };
  clock.advance(5_000);
  await injector.scanNow();
  await injector.scanNow();
  assert.equal(second.readyState, 3);
  assert.deepEqual(events.map(({ attempts }) => attempts), [1, 2]);
  clock.advance(1_000);
  await injector.scanNow();
  assert.equal(AutoReplyWebSocket.instances.length, 2);
  clock.advance(1_000);
  await injector.scanNow();
  const third = AutoReplyWebSocket.instances.at(-1);
  assert.notEqual(third, second);

  // 恢复后探活成功，退避清零：再次出问题从 1 秒开始。
  clock.advance(5_000);
  await injector.scanNow();
  assert.equal(probeCalls(third).length, 1);
  third.probe = { ok: false, reason: "RPC_TIMEOUT" };
  clock.advance(5_000);
  await injector.scanNow();
  await injector.scanNow();
  assert.deepEqual(events.map(({ attempts }) => attempts), [1, 2, 1]);
});

test("连接半开（OPEN 但不再回复）时，健康检查短超时失败两次即重连", async (t) => {
  // CDP 调用的超时定时器是 unref 的；Node 22 的测试运行器会在事件循环空闲时直接取消测试。
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const { injector, clock, events, socket } = await steppedInjector(t, { healthTimeoutMs: 10 });
  socket.hang = true;
  await injector.scanNow();
  assert.equal(socket.readyState, 1);
  await injector.scanNow();
  assert.equal(socket.readyState, 3);
  assert.equal(events[0].event, "session-reset");
  assert.match(events[0].reason, /CDP 调用超时/);
  clock.advance(1_000);
  await injector.scanNow();
  const reconnected = AutoReplyWebSocket.instances.at(-1);
  assert.notEqual(reconnected, socket);
  assert.equal(mountCalls(reconnected).length, 1);
});

test("页面重新挂载后推迟探活，给新 runtime 留出就绪时间", async (t) => {
  const { injector, clock, socket } = await steppedInjector(t);
  clock.advance(5_000);
  socket.health = null;
  await injector.scanNow();
  assert.equal(mountCalls(socket).length, 2);
  assert.equal(probeCalls(socket).length, 0);
  clock.advance(4_999);
  await injector.scanNow();
  assert.equal(probeCalls(socket).length, 0);
  clock.advance(1);
  await injector.scanNow();
  assert.equal(probeCalls(socket).length, 1);
});

test("onEvent 抛错或拒绝都不影响会话重建", async (t) => {
  for (const onEvent of [() => { throw new Error("boom"); }, async () => { throw new Error("boom"); }]) {
    const { injector, clock, socket } = await steppedInjector(t, { onEvent });
    socket.probe = { ok: false, reason: "RPC_TIMEOUT" };
    clock.advance(5_000);
    await injector.scanNow();
    await injector.scanNow();
    assert.equal(socket.readyState, 3);
    clock.advance(1_000);
    await injector.scanNow();
    assert.notEqual(AutoReplyWebSocket.instances.at(-1), socket);
    injector.stop();
  }
});

test("已有正常 RPC 回包时跳过探活，不因媒体流量触发冗余 rpc.ping", async (t) => {
  const { injector, clock, socket } = await steppedInjector(t);

  // 通过真实的 Runtime.bindingCalled 触发一次 RPC 回包，推进 bridge.deliveryCount。
  socket.emitMessage({
    method: "Runtime.bindingCalled",
    params: {
      name: RPC_BINDING_NAME,
      executionContextId: 1,
      payload: JSON.stringify({ id: "live-1", method: "rpc.ping", params: {} })
    }
  });
  for (let i = 0; i < 20 && !socket.calls.some(({ method }) => method === "Runtime.callFunctionOn"); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(socket.calls.some(({ method }) => method === "Runtime.callFunctionOn"), true);

  // 周期内已有真实 RPC 交付：跳过冗余的 probeRpc。
  clock.advance(5_000);
  await injector.scanNow();
  assert.equal(probeCalls(socket).length, 0, "周期内有 RPC 交付时跳过冗余 rpc.ping");

  // 下一周期没有新 RPC 交付时恢复常规探活。
  clock.advance(5_000);
  await injector.scanNow();
  assert.equal(probeCalls(socket).length, 1);
});

// ---- Stage 2 CR P1-11 ----

test("配置与产物变化立即唤醒扫描：健康状态下不必等常规的长间隔才把新配置推进页面", async (t) => {
  const { injector, socket } = await runningInjector(t, { idleScanMs: 60_000, activeScanMs: 60_000 });
  await injector.scanNow();
  const before = configCalls(socket).length;
  injector.setConfig({ cards: { emby: { settings: { audio: "eng" } } }, revision: 9 });
  const deadline = Date.now() + 2_000;
  while (configCalls(socket).length === before && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(configCalls(socket).length, before + 1, "配置变化后很快推进页面，而不是等 60 秒");
  const mounts = mountCalls(socket).length;
  injector.setArtifact(createInjectionArtifact({ manifests: CARD_MANIFESTS,
    renderers: CARD_MANIFESTS.map(({ id }) => ({ id, hash: `hash-${id}-v2`, code: `/* ${id} v2 */` })) }));
  const until = Date.now() + 2_000;
  while (mountCalls(socket).length === mounts && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(mountCalls(socket).length, mounts + 1, "产物变化后很快整体重新注入");
});

test("新文档代码段的更新键跟踪 immediate 卡片集合：启用 / 关闭 immediate 卡片时重新登记，新文档不再执行已关闭卡片的代码", async (t) => {
  const { injector, socket } = await runningInjector(t, { config: { revision: 1, cards: { tasks: { enabled: true, settings: {} } } } });
  const registrations = () => socket.calls.filter(({ method }) => method === "Page.addScriptToEvaluateOnNewDocument");
  const codeSegments = () => [...socket.scripts.values()].filter((source) => !source.startsWith("globalThis.__AGENT_COMPANION_RENDERER__.bootstrap("));
  assert.ok(codeSegments().some((source) => source.includes('.register("tasks"')), "启用的 immediate 卡片在代码段里");
  const before = registrations().length;
  injector.setConfig({ config: { revision: 2, cards: { tasks: { enabled: false, settings: {} } } } });
  await injector.scanNow();
  assert.ok(registrations().length > before + 1, "代码段与配置段都重新登记");
  assert.ok(codeSegments().every((source) => !source.includes('.register("tasks"')), "关闭的 immediate 卡片不再留在新文档代码段里");
  const after = registrations().length;
  injector.setConfig({ config: { revision: 3, cards: { tasks: { enabled: false, settings: { x: 1 } } } } });
  await injector.scanNow();
  assert.equal(registrations().length, after + 1, "只改设置（immediate 卡片集合不变）只换配置段");
});

// Stage 2 终审 P1-11：扫描已经读过旧配置之后 setConfig，这次变更不能被当前扫描吞掉。
test("扫描进行中配置变了：当前扫描结束后立即补扫一轮，同一次 scanNow 返回时页面已是新配置", async (t) => {
  const initial = { revision: 1, cards: { emby: { enabled: false, settings: {} } } };
  const { injector, socket } = await runningInjector(t, { config: initial });
  assert.equal(socket.health.config.revision, 1);
  let changed = false;
  AutoReplyWebSocket.onSend = (message) => {
    // 健康检查发出时，本轮扫描已经取走了当时的配置：这时改配置。
    if (changed || message.method !== "Runtime.evaluate" || !message.params.expression.includes("getConfig")) return;
    changed = true;
    injector.setConfig({ config: { ...initial, revision: 2, cards: { emby: { enabled: true, settings: {} } } } });
  };
  t.after(() => { AutoReplyWebSocket.onSend = null; });
  await injector.scanNow();
  assert.equal(changed, true);
  assert.equal(socket.health.config.revision, 2, "补扫已在同一次扫描里完成，不用等下一轮定时扫描");
  assert.equal(socket.health.config.cards.emby.enabled, true);
});
