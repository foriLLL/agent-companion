import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { resolveFfmpegPath } from "../src/platform/media/ffmpeg-path.mjs";
import {
  DEFAULT_HLS_SEGMENT_SECONDS,
  LocalHlsSession,
  buildLocalHlsArguments,
  buildVodPlaylist,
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
  await new Promise((resolve) => setTimeout(resolve, 40));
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
