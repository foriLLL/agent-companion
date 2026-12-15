import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { createInjectionArtifact, resolveLoadCode } from "../src/injection.mjs";
import { RENDERER_ASSETS } from "../src/renderer-assets.generated.mjs";

// 共享且延迟加载的 HLS：两张媒体卡不再各自打包 hls.js；页面第一次需要 HLS 播放时才经 rpc.load 拉取，
// 后台只送预构建、哈希一致的资源；每个页面同一哈希只加载一次（并发与整页重建都共享）。

const HLS = RENDERER_ASSETS["media-hls"];
// hls.js 源码里稳定存在的标识（压缩后仍保留的字符串常量）。
const HLS_SIGNATURE = "Failed to find demuxer";

test("媒体卡的 renderer.js 不再内含 hls.js；共享资源 media-hls 单独压缩构建，体积在预算内", async () => {
  assert.ok(HLS.source.includes(HLS_SIGNATURE), "共享资源就是 hls.js");
  assert.ok(Buffer.byteLength(HLS.source) <= 550 * 1024, `media-hls ${Buffer.byteLength(HLS.source)} B`);
  for (const id of ["emby", "hongguo"]) {
    const code = await readFile(new URL(`../cards/${id}/renderer.js`, import.meta.url), "utf8");
    assert.equal(code.includes(HLS_SIGNATURE), false, `${id} 不再打包 hls.js`);
    assert.ok(code.includes("loadHls"), `${id} 经 ctx.media.loadHls 使用共享 HLS`);
  }
  const hlsPlayer = await readFile(new URL("../src/renderer/media/hls-player.mjs", import.meta.url), "utf8");
  assert.equal(/from "hls\.js"/.test(hlsPlayer), false, "通用播放器不静态引入 hls.js");
});

test("每个页面同一哈希只加载一次：并发调用共享同一个 Promise，加载失败后可以重试；整页重建仍复用已加载的资源", async () => {
  const sandbox = {};
  sandbox.globalThis = sandbox;
  const { defineAsset, loadAsset } = await import("../src/renderer/entry.mjs");
  const value = class FakeHls {};
  let loads = 0;
  let fail = true;
  const load = async (id, hash) => {
    loads += 1;
    if (fail) throw Object.assign(new Error("bridge down"), { code: "BRIDGE_UNAVAILABLE" });
    defineAsset(id, hash, value);
  };
  const hash = "f".repeat(64);
  await assert.rejects(loadAsset("media-hls", hash, load), { code: "BRIDGE_UNAVAILABLE" });
  fail = false;
  const [first, second] = await Promise.all([loadAsset("media-hls", hash, load), loadAsset("media-hls", hash, load)]);
  assert.equal(first, value);
  assert.equal(second, value);
  assert.equal(loads, 2, "失败一次、成功一次：并发的两个调用只触发一次加载");
  assert.equal(await loadAsset("media-hls", hash, load), value);
  assert.equal(loads, 2, "之后直接复用");
  // 资源缓存挂在页面全局上：整页重新注入（新运行时、新入口模块）也能取到。
  assert.equal(globalThis.__AGENT_COMPANION_ASSETS__.values.get(hash), value);
  await assert.rejects(loadAsset("media-hls", "e".repeat(64), async () => {}), { code: "ASSET_UNAVAILABLE" }, "送达后没有登记值时明确报错");
});

test("后台只送产物里登记过、哈希一致的预构建 HLS；资源代码执行后按哈希登记 Hls", () => {
  const artifact = createInjectionArtifact({ host: "codex" });
  assert.equal(resolveLoadCode(artifact, { kind: "asset", id: "media-hls", hash: "0".repeat(64) }), null);
  assert.equal(resolveLoadCode(artifact, { kind: "asset", id: "other", hash: HLS.hash }), null);
  const code = resolveLoadCode(artifact, { kind: "asset", id: "media-hls", hash: HLS.hash });
  const registered = [];
  vm.runInNewContext(code, {
    __AGENT_COMPANION_RENDERER__: { defineAsset: (id, hash, value) => { registered.push([id, hash, typeof value.isSupported]); return { status: "defined", id }; } },
    self: {}, window: {}, navigator: { userAgent: "node" }
  });
  assert.deepEqual(registered, [["media-hls", HLS.hash, "function"]]);
});
