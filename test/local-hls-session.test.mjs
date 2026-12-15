import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { resolveFfmpegPath } from "../src/platform/media/ffmpeg-path.mjs";
import {
  DEFAULT_HLS_SEGMENT_SECONDS,
  HARDWARE_VIDEO_PROFILES,
  LocalHlsSession,
  buildLocalHlsArguments,
  buildVodPlaylist,
  detectHardwareVideoProfile,
  ffmpegStrategy,
  parseLocalHlsResource,
  videoBitrateProfile,
  vodSegmentCount
} from "../src/platform/media/local-hls-session.mjs";
import { RangeProxy } from "../src/platform/media/range-proxy.mjs";

const execFileAsync = promisify(execFile);

test("parseLocalHlsResource 只允许清单、init 与合法分片名，拒绝路径穿越", () => {
  assert.deepEqual(parseLocalHlsResource("index.m3u8"), { kind: "playlist", name: "index.m3u8" });
  assert.deepEqual(parseLocalHlsResource("/init.mp4"), { kind: "init", name: "init.mp4" });
  assert.deepEqual(parseLocalHlsResource("seg_0.m4s"), { kind: "segment", index: 0, name: "seg_0.m4s" });
  assert.deepEqual(parseLocalHlsResource("seg_1234.m4s"), { kind: "segment", index: 1234, name: "seg_1234.m4s" });
  for (const bad of ["", "../init.mp4", "sub/seg_0.m4s", "seg_-1.m4s", "seg_abc.m4s", "live.m3u8", "seg_12345678.m4s"]) {
    assert.equal(parseLocalHlsResource(bad), null, `应拒绝非法资源名：${bad}`);
  }
});

test("buildVodPlaylist 生成标准 fMP4-HLS v7 虚拟点播清单并合并极短尾段", () => {
  assert.equal(vodSegmentCount(0), null);
  assert.equal(vodSegmentCount(9.0, 3), 3);
  assert.equal(vodSegmentCount(9.1, 3), 3, "不足 0.25s 的极短残段并入上一段");
  assert.equal(vodSegmentCount(9.5, 3), 4);
  const playlist = buildVodPlaylist(10, 3);
  assert.match(playlist, /#EXT-X-VERSION:7/);
  assert.match(playlist, /#EXT-X-PLAYLIST-TYPE:VOD/);
  assert.match(playlist, /#EXT-X-INDEPENDENT-SEGMENTS/);
  assert.match(playlist, /#EXT-X-MAP:URI="init\.mp4"/);
  assert.match(playlist, /seg_0\.m4s/);
  assert.match(playlist, /seg_3\.m4s/);
  assert.match(playlist, /#EXT-X-ENDLIST/);
});

test("videoBitrateProfile 与 buildLocalHlsArguments 按分辨率档位设置 VBV 上限、Closed GOP 与缩放顺序", () => {
  const source4k = {
    Container: "mkv",
    MediaStreams: [
      { Type: "Video", Codec: "hevc", Width: 3840, Height: 2160, BitRate: 45_000_000, RealFrameRate: 24 },
      { Type: "Audio", Codec: "ac3" }
    ]
  };
  const capped1080 = videoBitrateProfile(source4k, { maxHeight: 1080 });
  assert.equal(capped1080.outputHeight, 1080);
  assert.equal(Number(capped1080.bitrate), 10_000_000);
  assert.ok(Number(capped1080.maxrate) >= Number(capped1080.bitrate));

  const full4k = videoBitrateProfile(source4k, { maxHeight: null });
  assert.equal(full4k.outputHeight, 2160);
  assert.equal(Number(full4k.bitrate), 20_000_000);

  const strategy = ffmpegStrategy(source4k, null, { maxHeight: 1080 });
  assert.equal(strategy.copyVideo, false);
  assert.equal(strategy.copyAudio, false);
  assert.equal(strategy.needsScale, true);

  const args = buildLocalHlsArguments({
    inputUrl: "http://127.0.0.1:9999/media",
    mediaSource: source4k,
    strategy,
    startTimeSeconds: 12,
    startSegmentIndex: 4,
    segmentSeconds: DEFAULT_HLS_SEGMENT_SECONDS,
    outputDir: "/tmp/hls-run",
    maxHeight: 1080,
    hardwareVideo: true,
    decryptionKey: "00112233445566778899aabbccddeeff"
  });
  assert.equal(args[args.indexOf("-probesize") + 1], "1048576");
  assert.equal(args[args.indexOf("-analyzeduration") + 1], "1000000");
  assert.equal(args[args.indexOf("-decryption_key") + 1], "00112233445566778899aabbccddeeff");
  assert.equal(args[args.indexOf("-ss") + 1], "12.000");
  assert.equal(args[args.indexOf("-vf") + 1], "scale=-2:1080");
  assert.equal(args[args.indexOf("-c:v") + 1], "h264_videotoolbox");
  assert.equal(args[args.indexOf("-maxrate") + 1], capped1080.maxrate);
  assert.equal(args[args.indexOf("-bufsize") + 1], capped1080.bufsize);
  assert.equal(args[args.indexOf("-g") + 1], "72");
  assert.equal(args[args.indexOf("-force_key_frames") + 1], "expr:gte(t,n_forced*3)");
  assert.equal(args[args.indexOf("-output_ts_offset") + 1], "12.000");
  assert.equal(args[args.indexOf("-hls_segment_type") + 1], "fmp4");
  assert.equal(args[args.indexOf("-hls_flags") + 1], "independent_segments+temp_file");
  assert.equal(args[args.indexOf("-start_number") + 1], "4");

  const pgsArgs = buildLocalHlsArguments({
    inputUrl: "http://127.0.0.1:9999/media",
    mediaSource: source4k,
    strategy,
    subtitleTrack: { codec: "hdmv_pgs_subtitle", index: 2, mode: "burn-in" },
    outputDir: "/tmp/hls-run",
    maxHeight: 1080,
    hardwareVideo: true
  });
  assert.equal(pgsArgs.includes("-probesize"), false, "带烧录字幕时不收紧探测窗口，避免漏检 PGS 字幕流");
  assert.equal(pgsArgs.includes("-analyzeduration"), false);
});

test("RangeProxy 响应 HEAD/GET Range 请求并正确返回 206 与 416", async () => {
  const payload = Buffer.from("0123456789abcdef");
  const proxy = new RangeProxy({
    async readRange({ start, end }) {
      const clampedEnd = Math.min(payload.length - 1, end);
      return {
        bytes: payload.subarray(start, clampedEnd + 1),
        start,
        end: clampedEnd,
        total: payload.length,
        contentType: "video/mp4"
      };
    }
  });
  try {
    const url = await proxy.start();
    const head = await fetch(url, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(payload.length));

    const partial = await fetch(url, { headers: { Range: "bytes=4-9" } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get("content-range"), "bytes 4-9/16");
    assert.equal(await partial.text(), "456789");

    const invalid = await fetch(url, { headers: { Range: "bytes=99-120" } });
    assert.equal(invalid.status, 416);
  } finally {
    await proxy.close();
  }
});

test("直连清除继承的代理，切换到本机代理仅作用于取流子进程", async () => {
  const env = { PATH: "/tmp", http_proxy: "http://old", HTTPS_PROXY: "http://old", All_Proxy: "socks://old", no_proxy: "*" };
  for (const inputProxyPort of [null, 8123, undefined]) {
    const launched = Promise.withResolvers();
    const session = new LocalHlsSession({
      inputUrl: "https://cdn.invalid/video.mp4", inputProxyPort, env, durationSeconds: 90, initialStartTimeSeconds: 39.12,
      mediaSource: { MediaStreams: [{ Type: "Video", Codec: "h264" }] },
      ffmpegPathImpl: "/mock/ffmpeg",
      spawnImpl(file, args, options) {
        launched.resolve({ args, options });
        return Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill() {} });
      }
    });
    try {
      await session.readResource("index.m3u8");
      const { args, options } = await launched.promise;
      assert.equal(args[args.indexOf("-ss") + 1], "39.000");
      assert.equal(args[args.indexOf("-start_number") + 1], "13");
      assert.equal(args[args.indexOf("-output_ts_offset") + 1], "39.000");
      assert.deepEqual(options.env, inputProxyPort === undefined ? undefined
        : { PATH: "/tmp", ...(inputProxyPort && { http_proxy: "http://127.0.0.1:8123" }) });
      assert.equal(env.http_proxy, "http://old");
      assert.equal(env.no_proxy, "*");
    } finally {
      session.destroy();
    }
  }
});

test("LocalHlsSession mock spawn：虚拟清单预热、seek 重启、越界 404 与销毁清理", async () => {
  const spawned = [];
  const spawnImpl = (_cmd, args) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.kill = (sig) => {
      if (sig === "SIGSTOP" || sig === "SIGCONT") return true;
      child.killed = true;
      child.signalCode = sig || "SIGTERM";
      queueMicrotask(() => child.emit("close", null, child.signalCode));
      return true;
    };
    const startNumber = Number(args[args.indexOf("-start_number") + 1] || 0);
    const playlistPath = args.at(-1);
    const runDir = dirname(playlistPath);
    spawned.push({ startNumber, runDir, child });
    queueMicrotask(async () => {
      await writeFile(join(runDir, "init.mp4"), Buffer.from(`init-${startNumber}`));
      await writeFile(join(runDir, `seg_${startNumber}.m4s`), Buffer.from(`seg-${startNumber}`));
      await writeFile(join(runDir, `seg_${startNumber + 1}.m4s`), Buffer.from(`seg-${startNumber + 1}`));
      await writeFile(playlistPath, [
        "#EXTM3U",
        "#EXT-X-VERSION:7",
        "#EXT-X-MAP:URI=\"init.mp4\"",
        "#EXTINF:3.000000,",
        `seg_${startNumber}.m4s`,
        "#EXTINF:3.000000,",
        `seg_${startNumber + 1}.m4s`,
        ""
      ].join("\n"));
    });
    return child;
  };

  const session = new LocalHlsSession({
    inputUrl: "https://cdn.example/video.mp4",
    mediaSource: {
      Container: "mp4",
      MediaStreams: [{ Type: "Video", Codec: "h264", Height: 1080 }, { Type: "Audio", Codec: "aac" }]
    },
    durationSeconds: 30,
    ffmpegPathImpl: "/mock/ffmpeg",
    spawnImpl
  });
  let workDir = null;
  try {
    const playlist = await session.readResource("index.m3u8");
    assert.equal(playlist.encoding, "utf8");
    assert.match(playlist.text, /seg_9\.m4s/);

    const init = await session.readResource("init.mp4");
    assert.equal(Buffer.from(init.bytes).toString("utf8"), "init-0");

    const seg0 = await session.readResource("seg_0.m4s");
    assert.equal(Buffer.from(seg0.bytes).toString("utf8"), "seg-0");
    assert.equal(spawned.length, 1);

    // 跳播到远端分片 seg_7.m4s：重启 FFmpeg 并复用会话级 initBytes。
    const seg7 = await session.readResource("seg_7.m4s");
    assert.equal(Buffer.from(seg7.bytes).toString("utf8"), "seg-7");
    assert.equal(spawned.length, 2);
    assert.equal(spawned[1].startNumber, 7);
    assert.equal(spawned[0].child.killed, true);

    // 越界请求直接 404。
    await assert.rejects(session.readResource("seg_10.m4s"), { code: "HLS_SEGMENT_OUT_OF_RANGE" });
    await assert.rejects(session.readResource("../etc/passwd"), { code: "INVALID_HLS_RESOURCE" });
    workDir = session.workDir;
    assert.ok(workDir);
  } finally {
    session.destroy();
  }
  for (let attempt = 0; attempt < 25; attempt += 1) {
    if (await stat(workDir).then(() => false, () => true)) break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  await assert.rejects(stat(workDir));
  await assert.rejects(session.readResource("index.m3u8"), { code: "PLAYBACK_NOT_FOUND" });
});

test("LocalHlsSession：FFmpeg 退出与在途轮询扫描并发时，必须补扫最终清单而不误报 HLS_SEGMENT_EOF", async () => {
  let childRef = null;
  let runDirRef = null;
  let playlistPathRef = null;
  const spawnImpl = (_cmd, args) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.kill = () => true;
    playlistPathRef = args.at(-1);
    runDirRef = dirname(playlistPathRef);
    childRef = child;
    queueMicrotask(async () => {
      await writeFile(join(runDirRef, "init.mp4"), Buffer.from("init-race"));
      await writeFile(join(runDirRef, "seg_0.m4s"), Buffer.from("seg-0-race"));
      await writeFile(playlistPathRef, "#EXTM3U\n#EXT-X-VERSION:7\n#EXTINF:3.0,\nseg_0.m4s\n");
    });
    return child;
  };

  const session = new LocalHlsSession({
    inputUrl: "https://cdn.example/race.mp4",
    mediaSource: {
      Container: "mp4",
      MediaStreams: [{ Type: "Video", Codec: "h264", Height: 720 }, { Type: "Audio", Codec: "aac" }]
    },
    durationSeconds: 6,
    ffmpegPathImpl: "/mock/ffmpeg",
    spawnImpl
  });

  try {
    await session.warm({ startTimeSeconds: 0 });
    const pendingSeg1 = session.readResource("seg_1.m4s");
    // 模拟轮询扫描正在进行（scanPromise 未结束）的同时，FFmpeg 写完最后一片 seg_1.m4s 并立即以 0 退出。
    let releaseInFlightScan;
    const inFlightScan = new Promise((resolve) => { releaseInFlightScan = resolve; });
    session.activeRun.scanPromise = inFlightScan;

    await writeFile(join(runDirRef, "seg_1.m4s"), Buffer.from("seg-1-final"));
    await writeFile(playlistPathRef, "#EXTM3U\n#EXT-X-VERSION:7\n#EXTINF:3.0,\nseg_0.m4s\n#EXTINF:3.0,\nseg_1.m4s\n#EXT-X-ENDLIST\n");
    childRef.emit("close", 0, null);
    // 释放假装在途的旧扫描，close 必须补扫最终清单并返回 seg_1.m4s，而不是误报 HLS_SEGMENT_EOF。
    await Promise.resolve();
    session.activeRun.scanPromise = null;
    releaseInFlightScan();

    const seg1 = await pendingSeg1;
    assert.equal(Buffer.from(seg1.bytes).toString("utf8"), "seg-1-final");
  } finally {
    session.destroy();
  }
});

test("LocalHlsSession 真实 FFmpeg 端到端：生成 fMP4-HLS、warm 与前后 seek", { skip: !resolveFfmpegPath() }, async () => {
  const ffmpeg = resolveFfmpegPath();
  const temp = await mkdtemp(join(tmpdir(), "local-hls-test-"));
  const clipPath = join(temp, "sample.mp4");
  await execFileAsync(ffmpeg, [
    "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-t", "12",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-movflags", "+faststart",
    clipPath
  ]);
  const bytes = await readFile(clipPath);
  const session = new LocalHlsSession({
    readRange: async ({ start, end }) => {
      const clampedEnd = Math.min(bytes.length - 1, end);
      return {
        bytes: bytes.subarray(start, clampedEnd + 1),
        start,
        end: clampedEnd,
        total: bytes.length,
        contentType: "video/mp4"
      };
    },
    mediaSource: {
      Container: "mp4",
      MediaStreams: [
        { Type: "Video", Codec: "h264", Width: 320, Height: 180, RealFrameRate: 24 },
        { Type: "Audio", Codec: "aac" }
      ]
    },
    durationSeconds: 12,
    env: { AGENT_COMPANION_FORCE_SW_ENCODE: "1" }
  });
  try {
    const warmed = await session.warm({ startTimeSeconds: 0 });
    assert.equal(warmed.startSegmentIndex, 0);
    const playlist = await session.readResource("index.m3u8");
    assert.match(playlist.text, /seg_3\.m4s/);
    const init = await session.readResource("init.mp4");
    const seg0 = await session.readResource("seg_0.m4s");
    assert.ok(Buffer.from(init.bytes).includes(Buffer.from("ftyp")));
    assert.ok(Buffer.from(seg0.bytes).includes(Buffer.from("moof")));

    // 跳播到第 3 段（9s），再回跳到第 0 段。
    const seg3 = await session.readResource("seg_3.m4s");
    assert.ok(Buffer.from(seg3.bytes).includes(Buffer.from("moof")));
    const back0 = await session.readResource("seg_0.m4s");
    assert.ok(Buffer.from(back0.bytes).includes(Buffer.from("moof")));
  } finally {
    session.destroy();
    await rm(temp, { recursive: true, force: true });
  }
});

// 红果的播放链路：FFmpeg 直接读带签名的远端地址（inputUrl），用 -decryption_key 解 CENC 加密，
// 转码成 fMP4-HLS。Windows 上不强制软编，顺带走一遍硬件编码器探测与失败回退。
test("LocalHlsSession 真实 FFmpeg 端到端：直连 HTTP 地址并解密 CENC 加密片源（红果链路）", { skip: !resolveFfmpegPath() }, async (t) => {
  const ffmpeg = resolveFfmpegPath();
  const temp = await mkdtemp(join(tmpdir(), "local-hls-cenc-"));
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const key = "00112233445566778899aabbccddeeff";
  const clipPath = join(temp, "encrypted.mp4");
  // 红果的片源是 bytevc1（HEVC）；FFmpeg 没编进 libx265 时退回 H.264。
  const { stdout: encoders } = await execFileAsync(ffmpeg, ["-hide_banner", "-encoders"], { windowsHide: true, maxBuffer: 1024 * 1024 });
  const hevc = /\blibx265\b/.test(encoders);
  await execFileAsync(ffmpeg, [
    "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-t", "9",
    ...(hevc
      ? ["-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "log-level=error", "-tag:v", "hvc1"]
      : ["-c:v", "libx264", "-preset", "ultrafast"]),
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-encryption_scheme", "cenc-aes-ctr", "-encryption_key", key, "-encryption_kid", "0123456789abcdef0123456789abcdef",
    "-movflags", "+faststart",
    clipPath
  ], { windowsHide: true });
  const bytes = await readFile(clipPath);

  const server = createServer((request, response) => {
    const match = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
    const start = match ? Number(match[1]) : 0;
    const end = match && match[2] ? Math.min(Number(match[2]), bytes.length - 1) : bytes.length - 1;
    response.writeHead(match ? 206 : 200, {
      "Content-Type": "video/mp4",
      "Accept-Ranges": "bytes",
      "Content-Length": String(end - start + 1),
      ...(match ? { "Content-Range": `bytes ${start}-${end}/${bytes.length}` } : {})
    });
    response.end(request.method === "HEAD" ? undefined : bytes.subarray(start, end + 1));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  server.unref();

  const session = new LocalHlsSession({
    inputUrl: `http://127.0.0.1:${server.address().port}/episode.mp4`,
    decryptionKey: key,
    mediaSource: {
      MediaStreams: [
        { Type: "Video", Codec: hevc ? "hevc" : "h264", Width: 320, Height: 180 },
        { Type: "Audio", Codec: "aac" }
      ]
    },
    durationSeconds: 9,
    env: process.platform === "win32" ? {} : { AGENT_COMPANION_FORCE_SW_ENCODE: "1" }
  });
  try {
    await session.warm({ startTimeSeconds: 0 });
    const playlist = await session.readResource("index.m3u8");
    assert.match(playlist.text, /seg_2\.m4s/);
    const init = Buffer.from((await session.readResource("init.mp4")).bytes);
    const seg0 = Buffer.from((await session.readResource("seg_0.m4s")).bytes);
    const seg2 = Buffer.from((await session.readResource("seg_2.m4s")).bytes);
    assert.ok(init.includes(Buffer.from("ftyp")));
    assert.ok(seg0.includes(Buffer.from("moof")));
    assert.ok(seg2.includes(Buffer.from("moof")));

    // 解密正确时 init + 分片能被干净地解码；密钥错了会解出一堆码流错误。
    const joined = join(temp, "joined.mp4");
    await writeFile(joined, Buffer.concat([init, seg0]));
    const { stderr } = await execFileAsync(ffmpeg, [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-i", joined, "-f", "null", "-"
    ], { windowsHide: true });
    assert.equal(String(stderr).trim(), "");
  } finally {
    session.destroy();
  }
});

test("detectHardwareVideoProfile 与 buildLocalHlsArguments 覆盖 Windows 硬件编码器优先级与参数", async () => {
  assert.deepEqual(
    await detectHardwareVideoProfile("/usr/local/bin/ffmpeg", { platform: "darwin", execFileImpl: async () => { throw new Error("不应在 macOS 探测"); } }),
    HARDWARE_VIDEO_PROFILES.videotoolbox
  );
  assert.equal(
    await detectHardwareVideoProfile("/usr/bin/ffmpeg", { platform: "linux", execFileImpl: async () => { throw new Error("不应在 Linux 探测"); } }),
    null
  );

  const probedEncoders = [];
  const winProfile = await detectHardwareVideoProfile("C:\\ffmpeg\\ffmpeg.exe", {
    platform: "win32",
    execFileImpl: async (_file, args) => {
      if (args.includes("-encoders")) {
        return { stdout: " V....D h264_nvenc\n V....D h264_amf\n V....D h264_mf\n" };
      }
      const enc = args[args.indexOf("-c:v") + 1];
      probedEncoders.push(enc);
      if (enc === "h264_nvenc") throw new Error("no nvidia gpu");
      return { stdout: "" };
    }
  });
  assert.deepEqual(probedEncoders, ["h264_nvenc", "h264_amf"]);
  assert.deepEqual(winProfile, HARDWARE_VIDEO_PROFILES.amf);

  const mediaSource = {
    Container: "mkv",
    MediaStreams: [
      { Type: "Video", Codec: "hevc", Width: 1920, Height: 1080, BitRate: 12_000_000, RealFrameRate: 24 },
      { Type: "Audio", Codec: "aac" }
    ]
  };
  const strategy = ffmpegStrategy(mediaSource, null, { maxHeight: 1080 });
  for (const [key, expectedCodec, expectedFlag] of [
    ["nvenc", "h264_nvenc", "-forced-idr"],
    ["amf", "h264_amf", "-forced_idr"],
    ["qsv", "h264_qsv", "-forced_idr"],
    ["mf", "h264_mf", "-hw_encoding"]
  ]) {
    const args = buildLocalHlsArguments({
      inputUrl: "http://127.0.0.1:9999/media",
      mediaSource,
      strategy,
      outputDir: "C:\\temp\\run",
      hardwareVideo: HARDWARE_VIDEO_PROFILES[key]
    });
    assert.equal(args[args.indexOf("-hwaccel") + 1], "d3d11va");
    assert.ok(args.indexOf("-hwaccel") < args.indexOf("-i"));
    assert.equal(args[args.indexOf("-c:v") + 1], expectedCodec);
    assert.equal(args.includes(expectedFlag), true, `${expectedCodec} 应携带 ${expectedFlag}`);
  }
});

test("LocalHlsSession：硬件编码首片前失败时自动无感降级到 libx264 并保留在途等待者", async () => {
  const attempts = [];
  const spawnImpl = (_cmd, args) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => {
      child.exitCode = 0;
      return true;
    };
    const encoder = args[args.indexOf("-c:v") + 1];
    const playlistPath = args.at(-1);
    const runDir = dirname(playlistPath);
    attempts.push({ encoder, hasHwaccel: args.includes("-hwaccel") });
    queueMicrotask(async () => {
      if (attempts.length === 1) {
        child.stderr.emit("data", Buffer.from("amf driver init failed"));
        child.exitCode = 1;
        child.emit("close", 1, null);
        return;
      }
      await writeFile(join(runDir, "init.mp4"), Buffer.from("init-sw-fallback"));
      await writeFile(join(runDir, "seg_0.m4s"), Buffer.from("seg-0-sw-fallback"));
      await writeFile(playlistPath, "#EXTM3U\n#EXT-X-VERSION:7\n#EXTINF:3.0,\nseg_0.m4s\n");
    });
    return child;
  };

  const session = new LocalHlsSession({
    inputUrl: "https://cdn.example/video.mkv",
    mediaSource: {
      Container: "mkv",
      MediaStreams: [{ Type: "Video", Codec: "hevc", Height: 1080 }, { Type: "Audio", Codec: "aac" }]
    },
    durationSeconds: 30,
    platform: "win32",
    ffmpegPathImpl: "C:\\mock\\ffmpeg.exe",
    hardwareProbeImpl: async () => HARDWARE_VIDEO_PROFILES.amf,
    spawnImpl
  });
  try {
    const [init, seg0] = await Promise.all([
      session.readResource("init.mp4"),
      session.readResource("seg_0.m4s")
    ]);
    assert.equal(Buffer.from(init.bytes).toString("utf8"), "init-sw-fallback");
    assert.equal(Buffer.from(seg0.bytes).toString("utf8"), "seg-0-sw-fallback");
    assert.deepEqual(attempts, [
      { encoder: "h264_amf", hasHwaccel: true },
      { encoder: "libx264", hasHwaccel: false }
    ]);
    assert.equal(session.hardwareVideo, false);
  } finally {
    session.destroy();
  }
});

test("RangeProxy：分块流按 1MB 首块 → 2MB 顺序双缓冲预取，pause/resume 精准控制持续流背压", async () => {
  // 1) 分块 Range 路径：5 MB 数据，验证首块 1 MB、后续 2 MB 且内容逐字节一致。
  const totalBytes = 5 * 1024 * 1024;
  const source = Buffer.alloc(totalBytes);
  for (let i = 0; i < totalBytes; i += 4096) source[i] = (i / 4096) & 0xff;
  const requestedSizes = [];
  const chunkedProxy = new RangeProxy({
    async readRange({ start, end }) {
      const clampedEnd = Math.min(totalBytes - 1, end);
      requestedSizes.push(clampedEnd - start + 1);
      return {
        bytes: source.subarray(start, clampedEnd + 1),
        start,
        end: clampedEnd,
        total: totalBytes,
        contentType: "video/mp4"
      };
    }
  });
  try {
    const url = await chunkedProxy.start();
    const res = await fetch(url, { headers: { Range: "bytes=0-" } });
    assert.equal(res.status, 206);
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(body.byteLength, totalBytes);
    assert.equal(body.equals(source), true);
    assert.deepEqual(requestedSizes, [1024 * 1024, 2 * 1024 * 1024, 2 * 1024 * 1024]);
  } finally {
    await chunkedProxy.close();
  }

  // 2) 持续流路径：pause 后必须停止拉取上游下一块，resume 后无缝继续。
  let pulls = 0;
  const streamProxy = new RangeProxy({
    async openRangeStream({ start }) {
      const chunks = [Buffer.from("AAAA"), Buffer.from("BBBB"), Buffer.from("CCCC")];
      let index = 0;
      const body = {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              if (index >= chunks.length) return { done: true, value: undefined };
              pulls += 1;
              return { done: false, value: chunks[index++] };
            }
          };
        }
      };
      return {
        body,
        start,
        end: 11,
        total: 12,
        contentType: "video/mp4",
        cancel: async () => {}
      };
    }
  });
  try {
    const url = await streamProxy.start();
    streamProxy.pause();
    const pendingFetch = fetch(url, { headers: { Range: "bytes=0-11" } });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(pulls, 0, "pause 期间不应拉取任何上游数据");
    streamProxy.resume();
    const res = await pendingFetch;
    assert.equal(await res.text(), "AAAABBBBCCCC");
    assert.equal(pulls, 3);
  } finally {
    await streamProxy.close();
  }
});

test("LocalHlsSession Windows 背压：超前 6 片自动暂停 RangeProxy，消费后恢复且不发 SIGSTOP", async () => {
  const signals = [];
  const spawnImpl = (_cmd, args) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = (sig) => {
      signals.push(sig);
      if (sig === "SIGKILL" || sig === "SIGTERM") {
        child.signalCode = sig;
        queueMicrotask(() => child.emit("close", null, sig));
      }
      return true;
    };
    const playlistPath = args.at(-1);
    const runDir = dirname(playlistPath);
    queueMicrotask(async () => {
      await writeFile(join(runDir, "init.mp4"), Buffer.from("init-win-bp"));
      const lines = ["#EXTM3U", "#EXT-X-VERSION:7", '#EXT-X-MAP:URI="init.mp4"'];
      for (let i = 0; i <= 6; i += 1) {
        await writeFile(join(runDir, `seg_${i}.m4s`), Buffer.from(`seg-${i}`));
        lines.push("#EXTINF:3.000000,", `seg_${i}.m4s`);
      }
      await writeFile(playlistPath, `${lines.join("\n")}\n`);
    });
    return child;
  };

  const session = new LocalHlsSession({
    readRange: async ({ start, end }) => ({
      bytes: Buffer.alloc(Math.max(1, end - start + 1)),
      start,
      end,
      total: 10 * 1024 * 1024,
      contentType: "video/mp4"
    }),
    mediaSource: {
      Container: "mkv",
      MediaStreams: [{ Type: "Video", Codec: "hevc", Height: 1080 }, { Type: "Audio", Codec: "aac" }]
    },
    durationSeconds: 60,
    platform: "win32",
    ffmpegPathImpl: "C:\\mock\\ffmpeg.exe",
    hardwareProbeImpl: async () => null,
    spawnImpl
  });
  try {
    await session.warm({ startTimeSeconds: 0 });
    assert.equal(session.activeRun.paused, true);
    assert.equal(session.proxy.paused, true);
    assert.equal(signals.includes("SIGSTOP"), false);

    // 消费下一片后超前量 < 6，应自动恢复 RangeProxy 供流。
    const seg1 = await session.readResource("seg_1.m4s");
    assert.equal(Buffer.from(seg1.bytes).toString("utf8"), "seg-1");
    assert.equal(session.activeRun.paused, false);
    assert.equal(session.proxy.paused, false);
  } finally {
    session.destroy();
  }
});

test("LocalHlsSession Windows 真实 FFmpeg 硬件编码端到端：自动探测硬编、产出 fMP4-HLS 并支持 seek", {
  skip: process.platform !== "win32" || !resolveFfmpegPath()
}, async () => {
  const ffmpeg = resolveFfmpegPath();
  const detected = await detectHardwareVideoProfile(ffmpeg, { platform: "win32" });
  const temp = await mkdtemp(join(tmpdir(), "local-hls-win-hw-"));
  const clipPath = join(temp, "sample-hevc.mkv");
  await execFileAsync(ffmpeg, [
    "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-t", "9",
    "-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    clipPath
  ], { windowsHide: true });
  const bytes = await readFile(clipPath);
  const session = new LocalHlsSession({
    readRange: async ({ start, end }) => {
      const clampedEnd = Math.min(bytes.length - 1, end);
      return {
        bytes: bytes.subarray(start, clampedEnd + 1),
        start,
        end: clampedEnd,
        total: bytes.length,
        contentType: "video/x-matroska"
      };
    },
    mediaSource: {
      Container: "mkv",
      MediaStreams: [
        { Type: "Video", Codec: "hevc", Width: 640, Height: 360, RealFrameRate: 24 },
        { Type: "Audio", Codec: "aac" }
      ]
    },
    durationSeconds: 9,
    platform: "win32",
    env: {}
  });
  try {
    await session.warm({ startTimeSeconds: 0 });
    assert.equal(session.hardwareVideo, Boolean(detected));
    const init = await session.readResource("init.mp4");
    const seg0 = await session.readResource("seg_0.m4s");
    const seg2 = await session.readResource("seg_2.m4s");
    assert.ok(Buffer.from(init.bytes).includes(Buffer.from("ftyp")));
    assert.ok(Buffer.from(seg0.bytes).includes(Buffer.from("moof")));
    assert.ok(Buffer.from(seg2.bytes).includes(Buffer.from("moof")));
  } finally {
    session.destroy();
    await rm(temp, { recursive: true, force: true });
  }
});
