import assert from "node:assert/strict";
import vm from "node:vm";
import test from "node:test";
import {
  ARTIFACT_HASH, INJECTION_VERSION, PLATFORM_ARTIFACT, buildConfigUpdateSource, buildInjectionSource, buildStaticSource, createInjectionArtifact,
  immediateRenderers, platformSource, resolveLoadCode
} from "../src/injection.mjs";
import { CARD_MANIFESTS } from "../src/card-registry.mjs";
import { RENDERER_ADAPTERS, RENDERER_ARTIFACT_HASH, RENDERER_CORE } from "../src/renderer-embedded.generated.mjs";
import { RENDERER_ASSETS } from "../src/renderer-assets.generated.mjs";

// 布局/播放/生命周期在真实 Chromium smoke 中验证；这里验证注入传输边界。
const suffixOf = (source, options = {}) => source.slice(buildStaticSource("mount", { artifact: PLATFORM_ARTIFACT, ...options }).length);

test("构建产物内容决定注入身份，配置不改变 artifact；Core、Adapter 与共享资源分开构建", () => {
  assert.ok(INJECTION_VERSION.endsWith(RENDERER_ARTIFACT_HASH.slice(0, 16)));
  assert.equal(ARTIFACT_HASH, PLATFORM_ARTIFACT.hash);
  assert.deepEqual(Object.keys(RENDERER_ADAPTERS).sort(), ["antigravity", "codex", "t3-code"]);
  assert.deepEqual(Object.keys(RENDERER_ASSETS), ["media-hls"]);
  for (const action of ["mount", "unmount"]) assert.doesNotThrow(() => new vm.Script(buildInjectionSource(action)));
  assert.throws(() => buildInjectionSource("replace"), /不支持的注入动作/);
  // 产物身份覆盖 Core、Adapter、共享资源与卡片：任一变化都换身份。
  const base = createInjectionArtifact({ host: "codex" });
  assert.notEqual(createInjectionArtifact({ host: "codex", core: { ...RENDERER_CORE, hash: "x" } }).hash, base.hash);
  assert.notEqual(createInjectionArtifact({ host: "codex", adapters: { ...RENDERER_ADAPTERS, codex: { ...RENDERER_ADAPTERS.codex, hash: "x" } } }).hash, base.hash);
  assert.notEqual(createInjectionArtifact({ host: "codex", assets: { "media-hls": { ...RENDERER_ASSETS["media-hls"], hash: "x" } } }).hash, base.hash);
  assert.notEqual(createInjectionArtifact({ host: "antigravity" }).hash, base.hash);
});

test("每个页面只加载 Core + 当前宿主这一个 Adapter；共享 HLS 不随整页注入", () => {
  for (const host of Object.keys(RENDERER_ADAPTERS)) {
    const source = buildInjectionSource("mount", { host, config: {} });
    assert.ok(source.startsWith(RENDERER_CORE.source));
    for (const [other, adapter] of Object.entries(RENDERER_ADAPTERS)) assert.equal(source.includes(adapter.source), other === host, `${host} 页面${other === host ? "带" : "不带"} ${other} Adapter`);
    assert.equal(source.includes(RENDERER_ASSETS["media-hls"].source), false);
  }
  assert.equal(platformSource(PLATFORM_ARTIFACT, null), RENDERER_CORE.source, "卸载只需要 Core");
});

test("首屏只带启用的 immediate 卡片；first-visible 卡片与共享资源由页面按需拉取，只认登记过的代码与哈希", () => {
  const renderers = CARD_MANIFESTS.map(({ id }) => ({ id, hash: `hash-${id}`, code: `/* ${id} */` }));
  const artifact = createInjectionArtifact({ manifests: CARD_MANIFESTS, renderers, host: "codex" });
  const defaults = Object.fromEntries(CARD_MANIFESTS.map((manifest) => [manifest.id, manifest.defaultEnabled]));
  const immediate = immediateRenderers(artifact, {}).map(({ id }) => id);
  assert.deepEqual(immediate, CARD_MANIFESTS.filter((manifest) => defaults[manifest.id] && manifest.lifecycle.start !== "first-visible").map(({ id }) => id));
  const mount = buildInjectionSource("mount", { artifact, config: {} });
  for (const manifest of CARD_MANIFESTS) assert.equal(mount.includes(`/* ${manifest.id} */`), immediate.includes(manifest.id), manifest.id);
  const eager = buildInjectionSource("mount", { artifact, config: {}, deferCards: false });
  assert.ok(eager.includes("/* emby */"), "一次性注入（没有常驻 bridge）送全部已启用卡片");
  const card = (id, extra = {}) => ({ kind: "card", id, hash: `hash-${id}`, artifact: artifact.hash, ...extra });
  assert.match(resolveLoadCode(artifact, card("emby")), /\.defineCard\("emby", "hash-emby"/);
  assert.equal(resolveLoadCode(artifact, card("unknown")), null);
  // Stage 2 CR P1-12：请求必须带着当前产物版本与卡片哈希；旧运行时按 id 拉不到新产物里的同名卡片，关闭的卡片不送。
  assert.equal(resolveLoadCode(artifact, { kind: "card", id: "emby" }), null, "没带哈希与产物版本一律拒绝");
  assert.equal(resolveLoadCode(artifact, card("emby", { hash: "hash-emby-old" })), null, "卡片哈希对不上");
  assert.equal(resolveLoadCode(artifact, card("emby", { artifact: "0".repeat(64) })), null, "产物版本对不上（旧运行时）");
  assert.equal(resolveLoadCode(artifact, card("emby"), { config: { cards: { emby: { enabled: false } } } }), null, "当前配置里关闭的卡片不送");
  assert.match(resolveLoadCode(artifact, card("emby"), { config: { cards: { emby: { enabled: true } } } }), /defineCard/);
  const hls = RENDERER_ASSETS["media-hls"];
  assert.match(resolveLoadCode(artifact, { kind: "asset", id: "media-hls", hash: hls.hash }), /\.defineAsset\("media-hls"/);
  assert.equal(resolveLoadCode(artifact, { kind: "asset", id: "media-hls", hash: "0".repeat(64) }), null, "哈希不一致一律拒绝");
  assert.equal(resolveLoadCode(artifact, { kind: "script", id: "media-hls", hash: hls.hash }), null);
  // 共享资源代码执行后把 Hls 交给平台登记（按哈希）。
  let defined = null;
  const result = vm.runInNewContext(resolveLoadCode(artifact, { kind: "asset", id: "media-hls", hash: hls.hash }), {
    __AGENT_COMPANION_RENDERER__: { defineAsset(id, hash, value) { defined = { id, hash, value }; return { status: "defined", id }; } },
    self: {}, window: {}, document: undefined, navigator: { userAgent: "node" }
  });
  assert.equal(result.status, "defined");
  assert.deepEqual([defined.id, defined.hash, typeof defined.value], ["media-hls", hls.hash, "function"]);
});

test("任意卡片的配置与字符串完整传输，不拼入可执行代码", () => {
  const config = { revision: 9, order: ["new-card"], cards: { "new-card": { enabled: true, settings: { text: '\"); throw Error("injected");//\n</script>' } } } };
  const source = buildInjectionSource("mount", { config });
  let received;
  vm.runInNewContext(suffixOf(source, { config }), { __AGENT_COMPANION_RENDERER__: { bootstrap(value) { received = value; } } });
  assert.deepEqual(JSON.parse(JSON.stringify(received.config)), config);
  assert.equal(received.artifactHash, ARTIFACT_HASH);
  assert.deepEqual(JSON.parse(JSON.stringify(received.assets)), { "media-hls": RENDERER_ASSETS["media-hls"].hash });
});

test("配置更新只调用现有 runtime，返回异步结果且不重载 bundle", async () => {
  const config = { revision: 3, cards: { emby: { enabled: false, settings: {} } } };
  const source = buildConfigUpdateSource(config);
  assert.ok(source.length < 500);
  let calls = 0;
  const result = await vm.runInNewContext(source, { __AGENT_COMPANION__: { runtime: { async applyConfig(value) {
    calls += 1;
    assert.deepEqual(JSON.parse(JSON.stringify(value)), config);
    return true;
  } } } });
  assert.equal(result, true);
  assert.equal(calls, 1);
  assert.equal(vm.runInNewContext(source, {}), undefined);
});

test("构建后的真实 unmount 释放现有 bridge 并移除旧入口", () => {
  let disposed = 0;
  const removed = [];
  const context = vm.createContext({
    __AGENT_COMPANION__: { unmount() { disposed += 1; } },
    document: { getElementById(id) { return { remove() { removed.push(id); } }; } }
  });
  const result = vm.runInContext(buildInjectionSource("unmount"), context);
  assert.equal(result.status, "unmounted");
  assert.equal(disposed, 1);
  assert.equal(context.__AGENT_COMPANION__, undefined);
  assert.ok(removed.includes("codex-hg-root"));
});

test("重复注入的 DOMContentLoaded 等待只保留最新配置，卸载可取消", () => {
  const listeners = new Set();
  const context = vm.createContext({ document: {
    body: null, getElementById() { return null; },
    addEventListener(type, fn) { assert.equal(type, "DOMContentLoaded"); listeners.add(fn); },
    removeEventListener(type, fn) { listeners.delete(fn); }
  } });
  assert.equal(vm.runInContext(buildInjectionSource("mount"), context).status, "scheduled");
  assert.equal(vm.runInContext(buildInjectionSource("mount", { revision: 2 }), context).status, "scheduled");
  assert.equal(listeners.size, 1);
  vm.runInContext(buildInjectionSource("unmount"), context);
  assert.equal(listeners.size, 0);
});

test("每个宿主都把 host 原样带给页面入口，没有宿主特判", () => {
  const run = (options) => {
    let received;
    const suffix = suffixOf(buildInjectionSource("mount", options), { host: options.host });
    vm.runInNewContext(suffix, { __AGENT_COMPANION_RENDERER__: { bootstrap(value) { received = value; } } });
    return received;
  };
  assert.equal(run({ config: {} }).host, undefined);
  assert.equal(run({ config: {}, host: "codex" }).host, "codex");
  assert.equal(run({ config: {}, host: "antigravity" }).host, "antigravity");
});
