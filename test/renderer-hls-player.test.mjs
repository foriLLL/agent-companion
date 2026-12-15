import assert from "node:assert/strict";
import test from "node:test";
import {
  createHlsPlayer,
  localHlsSyntheticUrl,
  probeMediaCapabilities,
  requireInterceptMediaUrl,
  requireLoopbackMediaUrl
} from "../src/renderer/media/hls-player.mjs";

function makeFakeUi() {
  return {
    rpcError: (code, message, retryable = false) => ({ code, message, retryable }),
    toRpcError: (error) => ({
      code: error?.code || "RPC_ERROR",
      message: error?.message || String(error),
      retryable: Boolean(error?.retryable)
    }),
    responseBytes: (result) => {
      if (result?.encoding === "base64") return new Uint8Array(Buffer.from(result.data, "base64"));
      if (result?.data instanceof ArrayBuffer) return new Uint8Array(result.data);
      return new TextEncoder().encode(String(result?.data ?? ""));
    }
  };
}

function makeFakeScope(rpcHandler) {
  const cancelled = [];
  const listeners = new Map();
  let reqId = 0;
  return {
    cancelled,
    listeners,
    requestRpc(method, params, options) {
      const id = `req-${++reqId}`;
      const promise = Promise.resolve().then(() => rpcHandler(method, params, options));
      return { id, promise };
    },
    cancelRpc(id) { cancelled.push(id); },
    listen(target, event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(handler);
      target._listeners?.get(event)?.add(handler);
    },
    unlisten(target, event, handler) {
      listeners.get(event)?.delete(handler);
      target._listeners?.get(event)?.delete(handler);
    },
    createObjectURL: () => "blob:mock",
    revokeObjectURL: () => {},
    isDisposed: () => false
  };
}

function makeFakeVideo() {
  const _listeners = new Map([["error", new Set()]]);
  return {
    _listeners,
    currentTime: 0,
    readyState: 0,
    emit(event) {
      for (const fn of [...(_listeners.get(event) ?? [])]) fn({ type: event });
    }
  };
}

function makeFakeHlsClass() {
  const instances = [];
  class FakeHls {
    static isSupported() { return true; }
    static Events = { MANIFEST_PARSED: "manifestParsed", ERROR: "error" };
    static ErrorTypes = { NETWORK_ERROR: "networkError", MEDIA_ERROR: "mediaError" };
    static ErrorDetails = { BUFFER_FULL_ERROR: "bufferFullError" };
    constructor(config) {
      this.config = { ...config };
      this.handlers = new Map();
      this.levels = [{ height: 480 }, { height: 720 }, { height: 1080 }];
      this.autoLevelCapping = -1;
      this.attached = null;
      this.loadedSource = null;
      this.startLoadCalls = 0;
      this.recoverMediaErrorCalls = 0;
      this.destroyed = false;
      instances.push(this);
    }
    on(event, handler) {
      if (!this.handlers.has(event)) this.handlers.set(event, []);
      this.handlers.get(event).push(handler);
    }
    emit(event, payload) {
      for (const fn of this.handlers.get(event) ?? []) fn(event, payload);
    }
    attachMedia(video) { this.attached = video; }
    loadSource(url) { this.loadedSource = url; }
    startLoad() { this.startLoadCalls += 1; }
    recoverMediaError() { this.recoverMediaErrorCalls += 1; }
    destroy() { this.destroyed = true; }
  }
  return { FakeHls, instances };
}

test("probeMediaCapabilities 探测浏览器原生编解码支持并生成安全 URL 校验", () => {
  const fakeDoc = {
    createElement: () => ({
      canPlayType: (mime) => {
        if (mime.includes("avc1") || mime.includes("hvc1") || mime.includes("mp4a.40.2")) return "probably";
        return "";
      }
    })
  };
  const caps = probeMediaCapabilities(fakeDoc);
  assert.equal(caps.h264Mp4, true);
  assert.equal(caps.hevcMp4, true);
  assert.equal(caps.aac, true);
  assert.equal(caps.vp9Webm, false);
  assert.equal(caps.ac3, false);

  assert.equal(
    requireLoopbackMediaUrl("http://127.0.0.1:4321/hls/11111111-1111-4111-8111-111111111111/local/index.m3u8"),
    "http://127.0.0.1:4321/hls/11111111-1111-4111-8111-111111111111/local/index.m3u8"
  );
  assert.equal(requireLoopbackMediaUrl("http://example.com:4321/hls/11111111-1111-4111-8111-111111111111/a"), null);
  assert.equal(
    requireInterceptMediaUrl("https://agent-companion.invalid/4321/hls/11111111-1111-4111-8111-111111111111/stream.mp4"),
    "https://agent-companion.invalid/4321/hls/11111111-1111-4111-8111-111111111111/stream.mp4"
  );
  assert.equal(requireInterceptMediaUrl("https://evil.example/4321/hls/11111111-1111-4111-8111-111111111111/stream.mp4"), null);
  assert.equal(localHlsSyntheticUrl("pb-1"), "https://agent-companion.local/hls/pb-1/index.m3u8");
});

test("attachHlsPlayer 优先 loopback 直连，清单网络失败时无缝降级一次到 RPC Loader", () => {
  const prevLocation = globalThis.location;
  // 页面协议不再参与判断：即使是 app://，宿主声明 direct 就直连 loopback（反之 http 页面不声明也不直连，见下面两例）。
  globalThis.location = { protocol: "app:" };
  try {
    const scope = makeFakeScope(() => ({ data: "#EXTM3U\n", encoding: "utf8" }));
    const { attachHlsPlayer } = createHlsPlayer(scope, makeFakeUi(), { transport: "direct" });
    const { FakeHls, instances } = makeFakeHlsClass();
    const video = makeFakeVideo();
    video.currentTime = 12;
    const failures = [];
    let manifestCount = 0;

    const player = attachHlsPlayer(video, {
      HlsClass: FakeHls,
      proxyUrl: "http://127.0.0.1:5000/hls/11111111-1111-4111-8111-111111111111/local/index.m3u8",
      sourceUrl: "https://agent-companion.local/hls/pb-1/index.m3u8",
      isLocalFmp4: true,
      rpcMethod: "playback.hls.fetch",
      playbackId: "pb-1",
      onManifestParsed: () => { manifestCount += 1; },
      onFailure: (error) => failures.push(error)
    });

    assert.equal(instances.length, 1);
    assert.equal(instances[0].config.enableWorker, false, "本地 fMP4-HLS 禁用 Worker");
    assert.equal(instances[0].config.renderTextTracksNatively, false, "禁止 hls.js 接管或禁用 DOM 字幕轨");
    assert.equal(instances[0].config.subtitleTrackController, null, "彻底关闭 hls.js 字幕轨控制器");
    assert.equal(instances[0].config.subtitleStreamController, null, "彻底关闭 hls.js 字幕流控制器");
    assert.equal(instances[0].config.timelineController, null, "彻底关闭 hls.js 时间轴控制器");
    assert.equal(instances[0].config.loader, undefined, "loopback 模式下不挂 RPC Loader");
    assert.equal(player.getDiagnostics().transport, "loopback");

    // 触发清单阶段网络失败：自动销毁 loopback 实例并重建为 RPC Loader，且保留 currentTime。
    instances[0].emit("error", { type: "networkError", fatal: true });
    assert.equal(instances[0].destroyed, true);
    assert.equal(instances.length, 2);
    assert.equal(typeof instances[1].config.loader, "function");
    assert.equal(instances[1].loadedSource, "https://agent-companion.local/hls/pb-1/index.m3u8");
    assert.equal(instances[1].config.startPosition, 12);
    assert.equal(player.getDiagnostics().transport, "rpc");
    assert.equal(player.getDiagnostics().proxyFallback, true);
    assert.equal(failures.length, 0);

    instances[1].emit("manifestParsed");
    assert.equal(manifestCount, 1);
    player.destroy();
    assert.equal(instances[1].destroyed, true);
  } finally {
    globalThis.location = prevLocation;
  }
});

test("attachHlsPlayer 在 BUFFER_FULL_ERROR 时主动折半缓冲并自愈，不直接崩溃", () => {
  const prevLocation = globalThis.location;
  globalThis.location = { protocol: "http:" };
  try {
    const scope = makeFakeScope(() => ({ data: "#EXTM3U\n", encoding: "utf8" }));
    const { attachHlsPlayer } = createHlsPlayer(scope, makeFakeUi());
    const { FakeHls, instances } = makeFakeHlsClass();
    const video = makeFakeVideo();
    const failures = [];

    const player = attachHlsPlayer(video, {
      HlsClass: FakeHls,
      proxyUrl: "http://127.0.0.1:5000/hls/11111111-1111-4111-8111-111111111111/master.m3u8",
      sourceUrl: "https://emby.example/master.m3u8",
      isLocalFmp4: false,
      maxLevelHeight: 720,
      onFailure: (error) => failures.push(error)
    });

    assert.equal(instances.length, 1);
    assert.equal(player.getDiagnostics().transport, "rpc", "app:// 直接走 RPC Loader");

    instances[0].emit("manifestParsed");
    assert.equal(instances[0].autoLevelCapping, 1, "远端 HLS 按 maxLevelHeight=720 封顶");

    const beforeMaxBuffer = instances[0].config.maxBufferLength;
    instances[0].emit("error", {
      type: "mediaError",
      details: "bufferFullError",
      fatal: true,
      error: Object.assign(new Error("The SourceBuffer is full"), { name: "QuotaExceededError" })
    });
    assert.equal(failures.length, 0, "BUFFER_FULL_ERROR 自动缩容自愈，不触发 onFailure");
    assert.ok(instances[0].config.maxBufferLength < beforeMaxBuffer);
    assert.equal(instances[0].recoverMediaErrorCalls, 1);
    assert.equal(player.getDiagnostics().bufferFullRecoveries, 1);

    // 连续触发 3 次 video error 自愈，第 4 次耗尽预算才通知 onFailure。
    for (let i = 0; i < 3; i += 1) video.emit("error");
    assert.equal(failures.length, 0);
    assert.equal(player.getDiagnostics().mediaRecoveries, 3);
    video.emit("error");
    assert.equal(failures.length, 1);
    assert.equal(failures[0].code, "MEDIA_DECODE_ERROR");
    player.destroy();
  } finally {
    globalThis.location = prevLocation;
  }
});

test("RPC Loader 正确解码 utf8 清单与 base64 分片，并在 404/abort 时映射状态", async () => {
  const prevLocation = globalThis.location;
  globalThis.location = { protocol: "http:" };
  try {
    const rpcCalls = [];
    const scope = makeFakeScope((method, params) => {
      rpcCalls.push({ method, params });
      if (params.resource === "index.m3u8") {
        return { data: "#EXTM3U\nseg_0.m4s\n", encoding: "utf8", contentType: "application/vnd.apple.mpegurl" };
      }
      if (params.resource === "seg_0.m4s") {
        return { data: Buffer.from([1, 2, 3, 4]).toString("base64"), encoding: "base64", contentType: "video/mp4" };
      }
      throw Object.assign(new Error("out of range"), { code: "HLS_SEGMENT_OUT_OF_RANGE" });
    });
    const { attachHlsPlayer } = createHlsPlayer(scope, makeFakeUi());
    const { FakeHls, instances } = makeFakeHlsClass();
    const player = attachHlsPlayer(makeFakeVideo(), {
      HlsClass: FakeHls,
      sourceUrl: "https://agent-companion.local/hls/pb-9/index.m3u8",
      isLocalFmp4: true,
      rpcMethod: "playback.hls.fetch",
      playbackId: "pb-9"
    });
    const Loader = instances[0].config.loader;

    // 1. 拉取 utf8 清单
    const textResult = await new Promise((resolve, reject) => {
      const loader = new Loader();
      loader.load(
        { url: "https://agent-companion.local/hls/pb-9/index.m3u8", responseType: "text" },
        {},
        { onSuccess: (res) => resolve(res), onError: (err) => reject(err) }
      );
    });
    assert.equal(textResult.data, "#EXTM3U\nseg_0.m4s\n");

    // 2. 拉取 base64 分片 → ArrayBuffer
    const binResult = await new Promise((resolve, reject) => {
      const loader = new Loader();
      loader.load(
        { url: "https://agent-companion.local/hls/pb-9/seg_0.m4s", responseType: "arraybuffer" },
        {},
        { onSuccess: (res) => resolve(res), onError: (err) => reject(err) }
      );
    });
    assert.ok(binResult.data instanceof ArrayBuffer);
    assert.deepEqual([...new Uint8Array(binResult.data)], [1, 2, 3, 4]);

    // 3. 越界分片映射为 HTTP 404
    const errResult = await new Promise((resolve) => {
      const loader = new Loader();
      loader.load(
        { url: "https://agent-companion.local/hls/pb-9/seg_999.m4s", responseType: "arraybuffer" },
        {},
        { onError: (err) => resolve(err) }
      );
    });
    assert.equal(errResult.code, 404);
    assert.equal(rpcCalls[0].method, "playback.hls.fetch");
    assert.deepEqual(rpcCalls[0].params, { playbackId: "pb-9", resource: "index.m3u8" });
    player.destroy();
  } finally {
    globalThis.location = prevLocation;
  }
});

test("共享 HLS 懒加载：没有显式 HlsClass 时经 ctx.media.loadHls 首次播放才加载；加载期间 destroy 取消挂载；加载失败给出可重试错误", async () => {
  const scope = makeFakeScope(() => ({ data: "#EXTM3U\n", encoding: "utf8" }));
  const { FakeHls, instances } = makeFakeHlsClass();
  let loads = 0;
  let release;
  const media = { transport: "intercept", loadHls: ({ signal }) => { loads += 1; return new Promise((resolve) => { release = () => resolve(FakeHls); signal?.addEventListener("abort", () => {}); }); } };
  const { attachHlsPlayer } = createHlsPlayer(scope, makeFakeUi(), media);
  assert.equal(loads, 0, "创建播放器不加载 HLS");
  const options = { proxyUrl: "http://127.0.0.1:5000/hls/11111111-1111-4111-8111-111111111111/x/index.m3u8", sourceUrl: "https://agent-companion.local/hls/pb-1/index.m3u8", isLocalFmp4: true, rpcMethod: "playback.hls.fetch", playbackId: "pb-1" };
  const player = attachHlsPlayer(makeFakeVideo(), options);
  assert.equal(loads, 1);
  assert.equal(player.getDiagnostics().transport, "loading");
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(instances.length, 1);
  assert.equal(typeof instances[0].config.loader, "function", "intercept 宿主不直连 loopback，走 RPC Loader");
  assert.equal(player.getDiagnostics().transport, "rpc");
  player.destroy();

  const cancelled = attachHlsPlayer(makeFakeVideo(), options);
  cancelled.destroy();
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(instances.length, 1, "加载期间 destroy：不再挂载");

  const failures = [];
  const broken = createHlsPlayer(scope, makeFakeUi(), { transport: "rpc", loadHls: () => Promise.reject(Object.assign(new Error("x"), { code: "RPC_LOAD_UNAVAILABLE" })) });
  broken.attachHlsPlayer(makeFakeVideo(), { ...options, onFailure: (error) => failures.push(error) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(failures[0].code, "HLS_UNAVAILABLE");
  assert.equal(failures[0].retryable, true);
  assert.throws(() => createHlsPlayer(scope, makeFakeUi()).attachHlsPlayer(makeFakeVideo(), options), { code: "HLS_UNAVAILABLE" }, "既没有显式 HlsClass 也没有 ctx.media 时明确报错");
});

// Stage 2 CR P1-13：attachMedia() 初始化或降级重挂载抛错时，视频监听与 hls 实例全部释放。
test("attachHlsPlayer：attachMedia 抛错时同步释放视频监听与 hls 实例，外层销毁后不留任何东西", () => {
  const scope = makeFakeScope(() => ({ data: "#EXTM3U\n", encoding: "utf8" }));
  const { attachHlsPlayer } = createHlsPlayer(scope, makeFakeUi());
  const { FakeHls, instances } = makeFakeHlsClass();
  class Broken extends FakeHls { attachMedia() { throw new Error("attach failed"); } }
  const video = makeFakeVideo();
  assert.throws(() => attachHlsPlayer(video, { HlsClass: Broken, sourceUrl: "https://example.invalid/index.m3u8" }), /attach failed/);
  assert.equal(video._listeners.get("error").size, 0, "视频 error 监听已移除");
  assert.equal(instances.length, 1);
  assert.equal(instances[0].destroyed, true, "建好的 hls 实例已销毁");
});

test("attachHlsPlayer：共享 hls.js 异步加载后初始化抛错，外层句柄销毁后不留监听与实例", async () => {
  const scope = makeFakeScope(() => ({ data: "#EXTM3U\n", encoding: "utf8" }));
  const { FakeHls, instances } = makeFakeHlsClass();
  class Broken extends FakeHls { attachMedia() { throw new Error("attach failed"); } }
  const { attachHlsPlayer } = createHlsPlayer(scope, makeFakeUi(), { loadHls: async () => Broken });
  const video = makeFakeVideo();
  const failures = [];
  const handle = attachHlsPlayer(video, { sourceUrl: "https://example.invalid/index.m3u8", onFailure: (error) => failures.push(error.message) });
  await new Promise((resolve) => setImmediate(resolve));
  handle.destroy();
  assert.deepEqual(failures, ["attach failed"]);
  assert.equal(video._listeners.get("error").size, 0);
  assert.equal(instances[0].destroyed, true);
});

test("attachHlsPlayer：loopback 降级重挂载时 attachMedia 抛错，释放全部资源并报错", () => {
  const prevLocation = globalThis.location;
  globalThis.location = { protocol: "app:" };
  try {
    const scope = makeFakeScope(() => ({ data: "#EXTM3U\n", encoding: "utf8" }));
    const { attachHlsPlayer } = createHlsPlayer(scope, makeFakeUi(), { transport: "direct" });
    const { FakeHls, instances } = makeFakeHlsClass();
    class SecondBroken extends FakeHls { attachMedia(video) { if (instances.length > 1) throw new Error("remount failed"); super.attachMedia(video); } }
    const video = makeFakeVideo();
    const failures = [];
    attachHlsPlayer(video, {
      HlsClass: SecondBroken, proxyUrl: "http://127.0.0.1:4321/hls/11111111-1111-4111-8111-111111111111/local/index.m3u8",
      sourceUrl: "https://example.invalid/index.m3u8", onFailure: (error) => failures.push(error.message)
    });
    instances[0].emit("error", { type: "networkError", fatal: true, details: "manifestLoadError" });
    assert.deepEqual(failures, ["remount failed"]);
    assert.equal(video._listeners.get("error").size, 0);
    assert.ok(instances.every((instance) => instance.destroyed), "两个实例都已销毁");
  } finally { globalThis.location = prevLocation; }
});
