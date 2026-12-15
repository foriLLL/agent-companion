import test from "node:test";
import assert from "node:assert/strict";
import { createHostSession, createInjectionRuntime } from "../src/agent/session.mjs";
import { waitForHostTargets } from "../src/transports/cdp/targets.mjs";
import { deferred, flush, logger } from "./helpers/agent.mjs";

test("session 把 platform/config/宿主交给运行时，配置先服务后 renderer，stop 幂等", async () => {
  const calls = [];
  const platform = { getAgentStatus: () => ({ available: true }) };
  const configStore = {};
  let received;
  const session = createHostSession({ port: 51234, configStore, host: "codex", platform, logger,
    runtimeFactory: async (port, options) => {
      received = { port, ...options };
      return { service: { applyConfig: async config => calls.push(["service", config]), dispose: async () => calls.push("dispose") },
        injector: { start: async () => calls.push("start"), setConfig: options => calls.push(["injector", options.config]), stop: () => calls.push("stop") } };
    }
  });
  await session.applyConfig({ revision: 1 });
  await session.start();
  assert.equal(received.platform, platform);
  assert.equal(received.configStore, configStore);
  assert.equal(received.host, "codex");
  assert.equal(received.port, 51234);
  assert.deepEqual(await received.loadConfig(), { revision: 1 });
  await session.applyConfig({ revision: 2 });
  await Promise.all([session.stop(), session.stop()]);
  assert.deepEqual(calls, [["service", { revision: 1 }], ["injector", { revision: 1 }], "start",
    ["service", { revision: 2 }], ["injector", { revision: 2 }], "dispose", "stop"]);
  await session.applyConfig({ revision: 3 });
  assert.equal(calls.length, 7);
});

test("session 取消正在启动的 injector，关闭媒体资源，不遗留迟到的启动", async () => {
  const calls = [];
  const waiting = deferred();
  let signal;
  const session = createHostSession({ port: 51234, logger, runtimeFactory: async () => ({
    service: { dispose: async () => calls.push("dispose") },
    injector: {
      start: ({ signal: value }) => { signal = value; signal.addEventListener("abort", () => waiting.reject(signal.reason), { once: true }); return waiting.promise; },
      stop: () => calls.push("stop")
    }
  }) });
  const starting = session.start();
  const rejected = assert.rejects(starting, { name: "AbortError" });
  await flush();
  await session.stop();
  await rejected;
  assert.equal(signal.aborted, true);
  assert.equal(calls.filter(call => call === "dispose").length, 1);
  assert.equal(calls.at(-1), "stop");
});

test("session 在配置读取中停止，不会继续启动 injector", async () => {
  const loading = deferred();
  let starts = 0, disposes = 0;
  const session = createHostSession({ port: 51234, logger, runtimeFactory: () => loading.promise });
  const rejected = assert.rejects(session.start(), { name: "AbortError" });
  const stopping = session.stop();
  loading.resolve({ service: { dispose: async () => { disposes += 1; } }, injector: { start: async () => { starts += 1; }, stop() {} } });
  await stopping;
  await rejected;
  assert.equal(starts, 0);
  assert.equal(disposes, 1);
});

test("createInjectionRuntime 生产服务接收到 platform", async () => {
  const platform = { getAgentStatus: () => ({ available: true, pid: 8 }) };
  const runtime = await createInjectionRuntime(51234, {
    host: "codex", platform, configStore: { loadV2: async () => ({ version: 2, cards: {}, order: [] }) },
    InjectorClass: class {}, logger
  });
  assert.deepEqual(await runtime.service.handleRpc("companion.agent.status"), { available: true, pid: 8 });
  await runtime.service.dispose();
});

test("waitForHostTargets 取消后不会再查询 CDP，等待定时器也能取消", async () => {
  for (const whileQuerying of [false, true]) {
    const abort = new AbortController();
    let calls = 0;
    const waiting = deferred();
    const promise = waitForHostTargets(51234, { host: "codex", signal: abort.signal, intervalMs: 60_000,
      listTargets: async (_port, { signal }) => {
        calls += 1;
        assert.equal(signal, abort.signal);
        if (whileQuerying) await waiting.promise;
        return [];
      }
    });
    const rejected = assert.rejects(promise, { name: "AbortError" });
    await flush();
    abort.abort();
    waiting.resolve();
    await rejected;
    assert.equal(calls, 1);
  }
});

test("createInjectionRuntime 把会话事件回调交给 injector", async () => {
  let received;
  const onEvent = () => {};
  const runtime = await createInjectionRuntime(51234, {
    host: "codex", configStore: { loadV2: async () => ({ version: 2, cards: {}, order: [] }) },
    InjectorClass: class { constructor(_port, options) { received = options; } }, logger, onEvent
  });
  assert.equal(received.onEvent, onEvent);
  await runtime.service.dispose();
});

test("卡片目录热更新：同步服务后把当前配置交给新登记的服务，再换注入产物", async (t) => {
  const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { CardCatalog } = await import("../src/platform/cards/catalog.mjs");
  const dir = await mkdtemp(join(tmpdir(), "session-hot-cards-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manifest = (id) => ({ id, title: id, version: 1, defaultEnabled: true, defaultOrder: 1, apiVersion: 2,
    layout: { height: "content", minHeight: 0, scroll: "outer" }, lifecycle: { hidden: "retain", start: "immediate" },
    state: { scope: "global", version: 1 }, capabilities: ["rpc"] });
  const writeCard = async (id) => {
    await mkdir(join(dir, id), { recursive: true });
    await writeFile(join(dir, id, "manifest.json"), JSON.stringify(manifest(id)));
    await writeFile(join(dir, id, "renderer.js"), "__companionDefine({ mount() {} });");
    await writeFile(join(dir, id, "service.mjs"), `export function createService() {
      return { methods: { ping: () => "pong" }, applyConfig(config) { (globalThis.__hotConfigs ??= []).push([${JSON.stringify(id)}, config.revision]); } };
    }`);
  };
  await writeCard("first");
  globalThis.__hotConfigs = [];
  t.after(() => { delete globalThis.__hotConfigs; });
  const catalog = new CardCatalog({ roots: [{ dir, source: "builtin" }], logger });
  await catalog.load();
  const config = { version: 2, revision: 7, enabled: true, cards: {}, order: [] };
  const artifacts = [];
  const runtime = await createInjectionRuntime(51234, {
    host: "codex", cards: catalog, configStore: { loadV2: async () => config }, logger,
    InjectorClass: class { constructor() {} setArtifact(artifact) { artifacts.push(artifact); } stop() {} }
  });
  t.after(async () => { runtime.unsubscribeCards(); await runtime.service.dispose(); });
  // 插件安装：目录刷新后新卡片的服务登记，并立即拿到当前配置（不必等下一次配置变化）。
  await writeCard("second");
  await catalog.refresh();
  for (let index = 0; index < 50 && !globalThis.__hotConfigs.some(([id]) => id === "second"); index += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(globalThis.__hotConfigs.filter(([id]) => id === "second"), [["second", 7]]);
  assert.equal(await runtime.service.handleRpc("second.ping", {}, { cardId: "second", generation: 1, targetId: "t", executionContextId: 1 }), "pong");
  assert.ok(artifacts.length >= 1, "随后换上新的注入产物");
});
