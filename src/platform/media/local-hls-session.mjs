import { spawn, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { MediaError } from "./errors.mjs";
import { resolveFfmpegPath } from "./ffmpeg-path.mjs";
import { RangeProxy } from "./range-proxy.mjs";
import { SDR_TONE_MAP_FILTER, videoColorInfo } from "./video-color.mjs";

export const DEFAULT_HLS_SEGMENT_SECONDS = 3;
export const DEFAULT_TRANSCODE_MAX_HEIGHT = 1080;
export const DIRECT_VIDEO_BITRATE_LIMIT = 40_000_000;
export const FFMPEG_VIDEO_COPY_BITRATE_LIMIT = 40_000_000;

const START_TIMEOUT_MS = 40_000;
const SEGMENT_WAIT_TIMEOUT_MS = 40_000;
const POLL_INTERVAL_MS = 60;
const MAX_STDERR_BYTES = 8 * 1024;
const SEEK_FORWARD_WINDOW_SEGMENTS = 3;
const MAX_AHEAD_SEGMENTS = 6;
const KEEP_BACK_SEGMENTS = 4;
const MIN_TRAILING_SEGMENT_SECONDS = 0.25;

const execFileAsync = promisify(execFile);
const colorSupport = new Map();
const hardwareSupport = new Map();

export const HARDWARE_VIDEO_PROFILES = Object.freeze({
  videotoolbox: Object.freeze({ name: "videotoolbox", hwaccel: "videotoolbox", encoder: "h264_videotoolbox" }),
  nvenc: Object.freeze({ name: "nvenc", hwaccel: "d3d11va", encoder: "h264_nvenc" }),
  amf: Object.freeze({ name: "amf", hwaccel: "d3d11va", encoder: "h264_amf" }),
  qsv: Object.freeze({ name: "qsv", hwaccel: "d3d11va", encoder: "h264_qsv" }),
  mf: Object.freeze({ name: "mf", hwaccel: "d3d11va", encoder: "h264_mf" })
});

// Windows 硬件编码探测顺序：独立/核显原厂 SDK 优先，MediaFoundation 硬件 MFT 兜底。
const WINDOWS_HARDWARE_CANDIDATES = Object.freeze([
  { profile: HARDWARE_VIDEO_PROFILES.nvenc, probeArgs: ["-c:v", "h264_nvenc", "-preset", "p4", "-rc", "vbr"] },
  { profile: HARDWARE_VIDEO_PROFILES.amf, probeArgs: ["-c:v", "h264_amf", "-usage", "transcoding", "-quality", "speed", "-rc", "vbr_peak"] },
  { profile: HARDWARE_VIDEO_PROFILES.qsv, probeArgs: ["-c:v", "h264_qsv", "-preset", "veryfast"] },
  { profile: HARDWARE_VIDEO_PROFILES.mf, probeArgs: ["-c:v", "h264_mf", "-hw_encoding", "true"] }
]);

function resolveHardwareProfile(hardwareVideo) {
  if (!hardwareVideo) return null;
  if (hardwareVideo === true) return HARDWARE_VIDEO_PROFILES.videotoolbox;
  if (typeof hardwareVideo === "string") return HARDWARE_VIDEO_PROFILES[hardwareVideo] ?? null;
  if (typeof hardwareVideo === "object" && typeof hardwareVideo.encoder === "string" && hardwareVideo.encoder) {
    return hardwareVideo;
  }
  return null;
}

export async function detectHardwareVideoProfile(ffmpegPath, {
  platform = process.platform,
  execFileImpl = execFileAsync
} = {}) {
  if (!ffmpegPath) return null;
  if (platform === "darwin") return HARDWARE_VIDEO_PROFILES.videotoolbox;
  if (platform !== "win32") return null;

  const useCache = execFileImpl === execFileAsync;
  const cacheKey = `${platform}:${ffmpegPath}`;
  if (useCache && hardwareSupport.has(cacheKey)) return hardwareSupport.get(cacheKey);

  const probe = (async () => {
    let encoderList = "";
    try {
      const { stdout } = await execFileImpl(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-encoders"], {
        timeout: 5_000,
        maxBuffer: 512 * 1024,
        windowsHide: true
      });
      encoderList = String(stdout ?? "");
    } catch {
      return null;
    }

    for (const candidate of WINDOWS_HARDWARE_CANDIDATES) {
      const encoderPattern = new RegExp(`\\b${candidate.profile.encoder}\\b`);
      if (!encoderPattern.test(encoderList)) continue;
      try {
        await execFileImpl(ffmpegPath, [
          "-hide_banner", "-loglevel", "error", "-nostdin",
          "-f", "lavfi", "-i", "color=size=128x128:rate=24:duration=0.1",
          "-frames:v", "2", "-pix_fmt", "yuv420p",
          ...candidate.probeArgs,
          "-f", "null", "-"
        ], {
          timeout: 8_000,
          maxBuffer: 64 * 1024,
          windowsHide: true
        });
        return candidate.profile;
      } catch {
        // 该 GPU/驱动不可用，继续尝试下一个候选硬件编码器。
      }
    }
    return null;
  })();

  if (useCache) hardwareSupport.set(cacheKey, probe);
  return probe;
}

export async function requireToneMappingSupport(ffmpegPath, { execFileImpl = execFileAsync, platform = process.platform } = {}) {
  if (!colorSupport.has(ffmpegPath)) {
    const probe = execFileImpl(ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-f", "lavfi", "-i", "color=size=16x16:duration=0.04",
      "-vf", SDR_TONE_MAP_FILTER, "-frames:v", "1", "-f", "null", "-"
    ], { timeout: 15_000, maxBuffer: 32 * 1024, windowsHide: true }).then(() => true).catch(() => {
      colorSupport.delete(ffmpegPath);
      const installHint = platform === "darwin"
        ? "请安装 brew install ffmpeg-full molten-vk（含 libplacebo 与 macOS Vulkan 驱动）"
        : platform === "win32"
          ? "请安装包含 libplacebo 的 FFmpeg full 版本（如 winget install Gyan.FFmpeg）"
          : "请安装包含 libplacebo 的 FFmpeg 版本";
      throw new MediaError("HDR_TONEMAPPING_UNAVAILABLE", `当前 FFmpeg 无法处理杜比视界/HDR 色彩；${installHint}，或通过 AGENT_COMPANION_FFMPEG 指定支持该滤镜的 FFmpeg`);
    });
    colorSupport.set(ffmpegPath, probe);
  }
  return colorSupport.get(ffmpegPath);
}

function cancelled(cause) {
  return new MediaError("CANCELLED", "FFmpeg 媒体处理已取消", { cause });
}

function videoStreamOf(mediaSource) {
  const streams = Array.isArray(mediaSource?.MediaStreams) ? mediaSource.MediaStreams : [];
  return streams.find((stream) => String(stream?.Type).toLowerCase() === "video") ?? null;
}

function audioStreamOf(mediaSource) {
  const streams = Array.isArray(mediaSource?.MediaStreams) ? mediaSource.MediaStreams : [];
  return streams.find((stream) => String(stream?.Type).toLowerCase() === "audio") ?? null;
}

export function mediaSourceExceedsDirectBitrate(mediaSource, limit = DIRECT_VIDEO_BITRATE_LIMIT) {
  const videoBitrate = Number(videoStreamOf(mediaSource)?.BitRate);
  const totalBitrate = Number(mediaSource?.Bitrate ?? mediaSource?.BitRate);
  const measured = [videoBitrate, totalBitrate]
    .filter((value) => Number.isFinite(value) && value > 0);
  return measured.length > 0 && Math.max(...measured) > limit;
}

// 按实际输出分辨率分档控码率：默认转码上限收口在 1080p / 10 Mbps，
// 显式选择 4K 时上限 20 Mbps（含 VBV maxrate/bufsize），既保证清晰度又避免单个 3s 分片膨胀。
const VIDEO_BITRATE_TIERS = [
  { maxHeight: 576,      floor: 1_500_000,  fallback: 2_500_000,  cap: 4_000_000,  maxrate: 5_000_000,  bufsize: 8_000_000 },
  { maxHeight: 720,      floor: 2_500_000,  fallback: 4_000_000,  cap: 6_000_000,  maxrate: 7_500_000,  bufsize: 12_000_000 },
  { maxHeight: 1080,     floor: 4_000_000,  fallback: 6_000_000,  cap: 10_000_000, maxrate: 12_000_000, bufsize: 20_000_000 },
  { maxHeight: 1440,     floor: 6_000_000,  fallback: 10_000_000, cap: 14_000_000, maxrate: 16_000_000, bufsize: 28_000_000 },
  { maxHeight: Infinity, floor: 10_000_000, fallback: 16_000_000, cap: 20_000_000, maxrate: 24_000_000, bufsize: 40_000_000 }
];

function bitrateTierFor(height) {
  const normalized = Number.isSafeInteger(height) && height > 0 ? height : 1080;
  return VIDEO_BITRATE_TIERS.find((tier) => normalized <= tier.maxHeight);
}

function effectiveOutputHeight(mediaSource, maxHeight = null) {
  const sourceHeight = Number(videoStreamOf(mediaSource)?.Height);
  const validSource = Number.isSafeInteger(sourceHeight) && sourceHeight > 0 ? sourceHeight : 1080;
  const limit = Number(maxHeight);
  if (Number.isSafeInteger(limit) && limit > 0 && validSource > limit) return limit;
  return validSource;
}

export function videoBitrateProfile(mediaSource, { maxHeight = null } = {}) {
  const video = videoStreamOf(mediaSource);
  const height = effectiveOutputHeight(mediaSource, maxHeight);
  const tier = bitrateTierFor(height);
  const source = Number(video?.BitRate);
  const bitrate = (!Number.isFinite(source) || source <= 0)
    ? tier.fallback
    : Math.min(tier.cap, Math.max(tier.floor, Math.round(source)));
  const maxrate = Math.max(bitrate, Math.min(tier.maxrate, Math.round(bitrate * 1.25)));
  const bufsize = Math.max(maxrate * 2, tier.bufsize);
  return {
    bitrate: String(bitrate),
    maxrate: String(maxrate),
    bufsize: String(bufsize),
    outputHeight: height
  };
}

export function videoBitrateFor(mediaSource, options = {}) {
  return videoBitrateProfile(mediaSource, options).bitrate;
}

// 本地动态 VOD HLS 需要固定 3s Closed GOP 才能保证虚拟清单零漂移与任意位置精准 seek；
// strategy 仍反映片源本身的编码特性，默认以标准 H.264 + AAC 输出。
export function ffmpegStrategy(mediaSource, subtitleTrack = null, { maxHeight = null, normalizeGop = true } = {}) {
  const video = videoStreamOf(mediaSource);
  const audio = audioStreamOf(mediaSource);
  const videoCodec = String(video?.Codec ?? "").toLowerCase();
  const audioCodec = String(audio?.Codec ?? "").toLowerCase();
  const sourceHeight = Number(video?.Height);
  const needsScale = Number.isSafeInteger(Number(maxHeight))
    && Number(maxHeight) > 0
    && Number.isSafeInteger(sourceHeight)
    && sourceHeight > Number(maxHeight);
  return {
    videoCodec,
    audioCodec,
    hasAudio: Boolean(audio),
    needsScale,
    outputHeight: effectiveOutputHeight(mediaSource, maxHeight),
    copyVideo: !normalizeGop
      && !needsScale
      && !subtitleTrack
      && !videoColorInfo(mediaSource).requiresToneMapping
      && !mediaSourceExceedsDirectBitrate(mediaSource, FFMPEG_VIDEO_COPY_BITRATE_LIMIT)
      && (videoCodec === "h264" || videoCodec === "avc"),
    copyAudio: !audio || audioCodec === "aac"
  };
}

function sourceFps(mediaSource) {
  const video = videoStreamOf(mediaSource);
  const raw = Number(video?.RealFrameRate ?? video?.AverageFrameRate);
  if (Number.isFinite(raw) && raw >= 10 && raw <= 120) return raw;
  return 24;
}

function subtitleExtension(codec) {
  const normalized = String(codec ?? "").toLowerCase();
  if (["ass", "ssa"].includes(normalized)) return "ass";
  if (["hdmv_pgs_subtitle", "pgs", "pgssub"].includes(normalized)) return "sup";
  if (["dvd_subtitle", "dvdsub", "vobsub"].includes(normalized)) return "sub";
  if (["dvb_subtitle", "dvbsub"].includes(normalized)) return "sub";
  return "sub";
}

function redactFfmpegDetail(line) {
  if (!line) return line;
  return line
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, "<url>")
    .replace(/(^|[\s'"(])\/[^\s'"():]+/g, "$1<path>")
    .slice(0, 300);
}

// FFmpeg 的 hls 封装器与字幕滤镜内部按 "/" 拆分目录：在 Windows 上必须把反斜杠转为正斜杠，
// 否则 -hls_fmp4_init_filename init.mp4 会被写到进程当前工作目录而非 outputDir。
function toFfmpegPath(filePath) {
  return String(filePath).replace(/\\/g, "/");
}

// 滤镜参数要过 FFmpeg 的两层解析：先按选项值转义（\ ' :），再按滤镜图转义（\ ' [ ] , ;）。
function filterValue(value) {
  const text = String(value);
  if (/[\0\r\n]/.test(text)) throw new MediaError("SUBTITLE_SOURCE_INVALID", "字幕路径包含不支持的字符");
  return text.replace(/[\\':]/g, "\\$&").replace(/[\\'[\],;]/g, "\\$&");
}

export function parseLocalHlsResource(name) {
  const raw = String(name ?? "").replace(/^\/+/, "");
  if (raw === "index.m3u8") return { kind: "playlist", name: "index.m3u8" };
  if (raw === "init.mp4") return { kind: "init", name: "init.mp4" };
  const match = /^seg_(\d{1,7})\.m4s$/.exec(raw);
  if (match) {
    const index = Number(match[1]);
    if (Number.isSafeInteger(index) && index >= 0) return { kind: "segment", index, name: `seg_${index}.m4s` };
  }
  return null;
}

export function vodSegmentCount(durationSeconds, segmentSeconds = DEFAULT_HLS_SEGMENT_SECONDS) {
  const duration = Number(durationSeconds);
  if (!Number.isFinite(duration) || duration <= 0) return null;
  let count = Math.max(1, Math.ceil(duration / segmentSeconds));
  // 末尾不足 0.25s 的极短残段并入前一段，避免 FFmpeg 提前收尾不生成该编号分片。
  if (count > 1 && duration - (count - 1) * segmentSeconds < MIN_TRAILING_SEGMENT_SECONDS) {
    count -= 1;
  }
  return count;
}

export function buildVodPlaylist(durationSeconds, segmentSeconds = DEFAULT_HLS_SEGMENT_SECONDS) {
  const count = vodSegmentCount(durationSeconds, segmentSeconds);
  if (!count) return null;
  const duration = Number(durationSeconds);
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    `#EXT-X-TARGETDURATION:${Math.ceil(segmentSeconds + 0.5)}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXT-X-INDEPENDENT-SEGMENTS",
    '#EXT-X-MAP:URI="init.mp4"'
  ];
  for (let index = 0; index < count; index += 1) {
    const segDuration = index < count - 1
      ? segmentSeconds
      : Math.max(0.1, duration - index * segmentSeconds);
    lines.push(`#EXTINF:${segDuration.toFixed(6)},`, `seg_${index}.m4s`);
  }
  lines.push("#EXT-X-ENDLIST", "");
  return lines.join("\n");
}

export function buildLocalHlsArguments({
  inputUrl,
  mediaSource,
  strategy,
  subtitleTrack = null,
  subtitleFile = null,
  startTimeSeconds = 0,
  startSegmentIndex = 0,
  segmentSeconds = DEFAULT_HLS_SEGMENT_SECONDS,
  outputDir = ".",
  maxHeight = null,
  hardwareVideo = false,
  decryptionKey = null
}) {
  const args = ["-hide_banner", "-loglevel", "error", "-nostdin"];
  // 无烧录字幕时收紧远程 HTTP 探测窗口加快首帧；有图形/烧录字幕时保留 FFmpeg 默认探测窗口，
  // 避免高码率 MKV 前 1 秒内没有字幕包导致字幕流参数识别失败。
  if (!subtitleTrack) {
    args.push("-probesize", "1048576", "-analyzeduration", "1000000");
  }
  const hwProfile = strategy.copyVideo ? null : resolveHardwareProfile(hardwareVideo);
  const hardwareEncode = Boolean(hwProfile);
  const color = videoColorInfo(mediaSource);
  const colorFilter = color.requiresToneMapping ? `${SDR_TONE_MAP_FILTER},` : "";
  const sourceHeight = Number(videoStreamOf(mediaSource)?.Height);
  const scaleHeight = Number.isSafeInteger(Number(maxHeight))
    && Number(maxHeight) > 0
    && Number.isSafeInteger(sourceHeight)
    && sourceHeight > Number(maxHeight)
    ? Number(maxHeight)
    : null;
  const scaleFilter = scaleHeight ? `scale=-2:${scaleHeight}` : "";
  const subtitleCodec = String(subtitleTrack?.codec ?? "").toLowerCase();
  const styledText = ["ass", "ssa"].includes(subtitleCodec);
  const needsDurationFix = ["dvb_subtitle", "dvbsub"].includes(subtitleCodec);
  const subtitleFromFile = Boolean(subtitleTrack && subtitleFile);
  const externalGraphicSubtitle = subtitleFromFile && !styledText;

  if (hardwareEncode && hwProfile.hwaccel) args.push("-hwaccel", hwProfile.hwaccel);
  if (decryptionKey) args.push("-decryption_key", decryptionKey);
  if (startTimeSeconds > 0) args.push("-ss", startTimeSeconds.toFixed(3));
  if (subtitleTrack && !subtitleTrack.isExternal && needsDurationFix) args.push("-fix_sub_duration");
  args.push("-i", inputUrl);
  if (externalGraphicSubtitle) {
    if (startTimeSeconds > 0) args.push("-ss", startTimeSeconds.toFixed(3));
    if (needsDurationFix) args.push("-fix_sub_duration");
    args.push("-i", subtitleFile);
  }

  if (subtitleTrack) {
    if (styledText) {
      const subtitleInput = subtitleFromFile ? toFfmpegPath(subtitleFile) : inputUrl;
      if (!subtitleInput) {
        throw new MediaError("SUBTITLE_SOURCE_MISSING", "外挂字幕缺少可供 FFmpeg 使用的数据");
      }
      const subtitleStreams = (mediaSource?.MediaStreams ?? [])
        .filter((stream) => String(stream?.Type ?? "").toLowerCase() === "subtitle");
      const subtitleOrdinal = Math.max(
        0,
        subtitleStreams.findIndex((stream) => Number(stream?.Index) === subtitleTrack.index)
      );
      const streamOption = subtitleFromFile ? "" : `:si=${subtitleOrdinal}`;
      const shift = startTimeSeconds > 0 ? `setpts=PTS+${startTimeSeconds.toFixed(3)}/TB,` : "";
      const unshift = startTimeSeconds > 0 ? `,setpts=PTS-${startTimeSeconds.toFixed(3)}/TB` : "";
      const postScale = scaleFilter ? `,${scaleFilter}` : "";
      args.push(
        "-filter_complex",
        `[0:v:0]${colorFilter}${shift}subtitles=filename=${filterValue(subtitleInput)}${streamOption}${unshift}${postScale}[v]`,
        "-map", "[v]"
      );
    } else {
      const subtitleInput = externalGraphicSubtitle ? "1:s:0" : `0:${subtitleTrack.index}`;
      const baseChain = color.requiresToneMapping
        ? `[0:v:0]${SDR_TONE_MAP_FILTER}[base];[base][${subtitleInput}]overlay=eof_action=pass:shortest=0`
        : `[0:v:0][${subtitleInput}]overlay=eof_action=pass:shortest=0`;
      const graph = scaleFilter ? `${baseChain}[ov];[ov]${scaleFilter}[v]` : `${baseChain}[v]`;
      args.push("-filter_complex", graph, "-map", "[v]");
    }
  } else {
    args.push("-map", "0:v:0");
    const filters = [];
    if (color.requiresToneMapping) filters.push(SDR_TONE_MAP_FILTER);
    if (scaleFilter) filters.push(scaleFilter);
    if (filters.length > 0) args.push("-vf", filters.join(","));
  }
  if (strategy.hasAudio) args.push("-map", "0:a:0");
  args.push("-sn", "-dn", "-map_chapters", "-1");

  const gopFrames = Math.max(24, Math.min(180, Math.round(sourceFps(mediaSource) * segmentSeconds)));
  const keyframeExpr = `expr:gte(t,n_forced*${segmentSeconds})`;
  const profile = videoBitrateProfile(mediaSource, { maxHeight: scaleHeight });

  if (strategy.copyVideo) {
    args.push("-c:v", "copy");
  } else if (hardwareEncode) {
    if (hwProfile.encoder === "h264_videotoolbox") {
      args.push(
        "-c:v", "h264_videotoolbox",
        "-b:v", profile.bitrate,
        "-maxrate", profile.maxrate,
        "-bufsize", profile.bufsize,
        "-realtime", "true",
        "-allow_sw", "true",
        "-pix_fmt", "yuv420p",
        "-g", String(gopFrames),
        "-force_key_frames", keyframeExpr
      );
    } else if (hwProfile.encoder === "h264_nvenc") {
      args.push(
        "-c:v", "h264_nvenc",
        "-preset", "p4",
        "-rc", "vbr",
        "-b:v", profile.bitrate,
        "-maxrate", profile.maxrate,
        "-bufsize", profile.bufsize,
        "-pix_fmt", "yuv420p",
        "-g", String(gopFrames),
        "-forced-idr", "1",
        "-force_key_frames", keyframeExpr
      );
    } else if (hwProfile.encoder === "h264_amf") {
      args.push(
        "-c:v", "h264_amf",
        "-usage", "transcoding",
        "-quality", "speed",
        "-rc", "vbr_peak",
        "-b:v", profile.bitrate,
        "-maxrate", profile.maxrate,
        "-bufsize", profile.bufsize,
        "-pix_fmt", "yuv420p",
        "-g", String(gopFrames),
        "-forced_idr", "true",
        "-force_key_frames", keyframeExpr
      );
    } else if (hwProfile.encoder === "h264_qsv") {
      args.push(
        "-c:v", "h264_qsv",
        "-preset", "veryfast",
        "-b:v", profile.bitrate,
        "-maxrate", profile.maxrate,
        "-bufsize", profile.bufsize,
        "-pix_fmt", "yuv420p",
        "-g", String(gopFrames),
        "-forced_idr", "1",
        "-force_key_frames", keyframeExpr
      );
    } else if (hwProfile.encoder === "h264_mf") {
      args.push(
        "-c:v", "h264_mf",
        "-hw_encoding", "true",
        "-b:v", profile.bitrate,
        "-maxrate", profile.maxrate,
        "-bufsize", profile.bufsize,
        "-pix_fmt", "yuv420p",
        "-g", String(gopFrames),
        "-force_key_frames", keyframeExpr
      );
    } else {
      args.push(
        "-c:v", hwProfile.encoder,
        "-b:v", profile.bitrate,
        "-maxrate", profile.maxrate,
        "-bufsize", profile.bufsize,
        "-pix_fmt", "yuv420p",
        "-g", String(gopFrames),
        "-force_key_frames", keyframeExpr
      );
    }
  } else {
    args.push(
      "-c:v", "libx264",
      "-preset", "veryfast",
      "-tune", "zerolatency",
      "-crf", "23",
      "-maxrate", profile.maxrate,
      "-bufsize", profile.bufsize,
      "-pix_fmt", "yuv420p",
      "-g", String(gopFrames),
      "-sc_threshold", "0",
      "-force_key_frames", keyframeExpr
    );
  }

  if (color.requiresToneMapping) {
    args.push("-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv");
  }
  if (!strategy.hasAudio) args.push("-an");
  else if (strategy.copyAudio) args.push("-c:a", "copy");
  else args.push("-c:a", "aac", "-b:a", "128k", "-ac", "2");

  if (startTimeSeconds > 0) {
    args.push("-output_ts_offset", startTimeSeconds.toFixed(3));
  }
  args.push(
    "-f", "hls",
    "-hls_time", String(segmentSeconds),
    "-hls_segment_type", "fmp4",
    "-hls_fmp4_init_filename", "init.mp4",
    "-hls_segment_filename", toFfmpegPath(join(outputDir, "seg_%d.m4s")),
    "-hls_flags", "independent_segments+temp_file",
    "-start_number", String(Math.max(0, startSegmentIndex)),
    "-hls_list_size", "0",
    toFfmpegPath(join(outputDir, "live.m3u8"))
  );
  return args;
}

function parseProducedSegments(playlistText) {
  const indices = [];
  for (const line of String(playlistText).split(/\r?\n/)) {
    const match = /^seg_(\d+)\.m4s$/.exec(line.trim());
    if (match) indices.push(Number(match[1]));
  }
  return indices;
}

// 只改变取流子进程的网络出口。FFmpeg 的 HTTP 和 HTTPS 都读取小写 http_proxy。
// undefined 保持原有继承行为，null 显式直连，端口只允许本机 HTTP 代理。
function inputEnvironment(env, port) {
  if (port === undefined) return undefined;
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) {
    if (/^(?:https?|all|no)_proxy$/i.test(key)) delete childEnv[key];
  }
  if (port !== null) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError("代理端口无效");
    childEnv.http_proxy = `http://127.0.0.1:${port}`;
  }
  return childEnv;
}

// 按需动态 VOD fMP4-HLS 会话（Jellyfin / Stremio 范式）：
// - 已知片长时立刻生成完整虚拟 VOD .m3u8（原生进度条秒出总时长，字幕时间戳天然对齐）；
// - FFmpeg 强制 3s Closed GOP 输出独立 fMP4 分片（init.mp4 + seg_N.m4s），temp_file 原子落盘；
// - 用户拖到窗口外时自动停旧进程、以 -ss + -start_number + -output_ts_offset 重启；
// - 滑动清理旧分片、超前过多时 POSIX SIGSTOP 背压暂停，暂停再久也不膨胀内存/磁盘。
export class LocalHlsSession {
  constructor({
    readRange = null,
    openRangeStream = null,
    inputUrl = null,
    inputProxyPort = undefined,
    decryptionKey = null,
    mediaSource,
    durationSeconds = null,
    initialStartTimeSeconds = 0,
    maxHeight = null,
    segmentSeconds = DEFAULT_HLS_SEGMENT_SECONDS,
    subtitleTrack = null,
    subtitleData = null,
    ffmpegPathImpl = resolveFfmpegPath({ preferFull: videoColorInfo(mediaSource).requiresToneMapping }),
    toneMappingSupportImpl = requireToneMappingSupport,
    hardwareProbeImpl = undefined,
    spawnImpl = spawn,
    randomUUIDImpl = randomUUID,
    platform = process.platform,
    env = process.env
  } = {}) {
    if (!inputUrl && typeof readRange !== "function" && typeof openRangeStream !== "function") {
      throw new TypeError("inputUrl 或 readRange/openRangeStream 必须至少提供一个");
    }
    if (!ffmpegPathImpl) {
      const hint = platform === "win32"
        ? "请运行 winget install Gyan.FFmpeg"
        : platform === "linux"
          ? "请运行 sudo apt install ffmpeg"
          : "请运行 brew install ffmpeg";
      throw new MediaError(
        "FFMPEG_UNAVAILABLE",
        `未找到系统 FFmpeg；${hint}，或设置 AGENT_COMPANION_FFMPEG`
      );
    }
    this.ffmpegPath = ffmpegPathImpl;
    this.color = videoColorInfo(mediaSource);
    this.toneMappingSupportImpl = toneMappingSupportImpl;
    this.spawnImpl = spawnImpl;
    this.mediaSource = mediaSource;
    this.subtitleTrack = subtitleTrack;
    this.subtitleData = subtitleData;
    this.directInputUrl = inputUrl;
    this.inputEnv = inputUrl ? inputEnvironment(env, inputProxyPort) : undefined;
    this.decryptionKey = decryptionKey || null;
    this.maxHeight = maxHeight;
    this.segmentSeconds = Number.isFinite(Number(segmentSeconds)) && Number(segmentSeconds) > 0
      ? Number(segmentSeconds)
      : DEFAULT_HLS_SEGMENT_SECONDS;
    this.durationSeconds = Number.isFinite(Number(durationSeconds)) && Number(durationSeconds) > 0
      ? Number(durationSeconds)
      : null;
    this.segmentCount = vodSegmentCount(this.durationSeconds, this.segmentSeconds);
    this.vodPlaylist = buildVodPlaylist(this.durationSeconds, this.segmentSeconds);
    const startSec = Math.max(0, Number(initialStartTimeSeconds) || 0);
    this.initialSegmentIndex = this.segmentCount
      ? Math.min(this.segmentCount - 1, Math.floor(startSec / this.segmentSeconds))
      : 0;
    this.strategy = ffmpegStrategy(mediaSource, subtitleTrack, { maxHeight, normalizeGop: true });
    const forceSoftware = ["1", "true", "yes", "on"]
      .includes(String(env?.AGENT_COMPANION_FORCE_SW_ENCODE ?? "").trim().toLowerCase());
    this.platform = platform;
    this.forceSoftware = forceSoftware;
    this.hardwareFallbackToSw = false;
    this.hardwareProfile = !forceSoftware && platform === "darwin"
      ? HARDWARE_VIDEO_PROFILES.videotoolbox
      : null;
    this.hardwareVideo = Boolean(this.hardwareProfile);
    this.hardwareProbeImpl = hardwareProbeImpl !== undefined
      ? hardwareProbeImpl
      : (spawnImpl === spawn ? detectHardwareVideoProfile : null);
    this.hardwareProbeDone = forceSoftware || platform !== "win32" || typeof this.hardwareProbeImpl !== "function";
    this.proxy = inputUrl ? null : new RangeProxy({
      readRange,
      openRangeStream,
      randomUUIDImpl,
      onError: (error) => {
        if (this.destroyed) return;
        this.#failActiveRun(error);
      }
    });

    this.workDir = null;
    this.workDirPromise = null;
    this.subtitleFile = null;
    this.generation = 0;
    this.activeRun = null;
    this.initBytes = null;
    this.initWaiters = new Set();
    this.livePlaylistWaiters = new Set();
    this.lastRequestedIndex = this.initialSegmentIndex;
    this.restartPromise = null;
    this.destroyed = false;
  }

  get targetBitrate() {
    return Number(videoBitrateProfile(this.mediaSource, { maxHeight: this.maxHeight }).bitrate);
  }

  // 预热：确认 FFmpeg（含 HDR 滤镜与字幕文件）可正常产出首批 init.mp4 + 目标分片。
  // 用于烧录字幕切换等需要事务性验证“新流可用后再停旧流”的场景。
  async warm({ startTimeSeconds = null, signal } = {}) {
    this.#assertAlive();
    const targetSeconds = startTimeSeconds === null
      ? this.initialSegmentIndex * this.segmentSeconds
      : Math.max(0, Number(startTimeSeconds) || 0);
    const targetIndex = this.segmentCount
      ? Math.min(this.segmentCount - 1, Math.floor(targetSeconds / this.segmentSeconds))
      : 0;
    this.initialSegmentIndex = targetIndex;
    this.lastRequestedIndex = targetIndex;
    await this.#ensureRunFor(targetIndex, signal);
    await Promise.all([
      this.#waitForInit(signal),
      this.#waitForSegment(targetIndex, signal)
    ]);
    return { startSegmentIndex: targetIndex, startTimeSeconds: targetIndex * this.segmentSeconds };
  }

  async readResource(name, { signal } = {}) {
    this.#assertAlive();
    const parsed = parseLocalHlsResource(name);
    if (!parsed) {
      throw new MediaError("INVALID_HLS_RESOURCE", `无效的本地 HLS 资源：${name}`, { status: 404 });
    }
    if (parsed.kind === "playlist") {
      if (this.vodPlaylist) {
        // 立刻返回虚拟 VOD 清单，同时后台预热起始分片，省掉一次串行等待。
        if (!this.activeRun && !this.restartPromise) {
          void this.#ensureRunFor(this.initialSegmentIndex).catch(() => {});
        }
        return {
          contentType: "application/vnd.apple.mpegurl",
          encoding: "utf8",
          text: this.vodPlaylist
        };
      }
      // 未知总时长的短片：等待 FFmpeg 产出首批真实播放列表。
      await this.#ensureRunFor(0, signal);
      const text = await this.#waitForLivePlaylist(signal);
      return {
        contentType: "application/vnd.apple.mpegurl",
        encoding: "utf8",
        text
      };
    }

    if (parsed.kind === "init") {
      if (this.initBytes) {
        return { contentType: "video/mp4", encoding: "base64", bytes: this.initBytes };
      }
      if (!this.activeRun && !this.restartPromise) {
        await this.#ensureRunFor(this.initialSegmentIndex, signal);
      }
      const bytes = await this.#waitForInit(signal);
      return { contentType: "video/mp4", encoding: "base64", bytes };
    }

    const index = parsed.index;
    if (this.segmentCount !== null && index >= this.segmentCount) {
      throw new MediaError("HLS_SEGMENT_OUT_OF_RANGE", "请求的分片超出媒体时长", { status: 404 });
    }
    this.lastRequestedIndex = index;

    // 命中当前运行窗口内已落盘的分片直接读取。
    const cachedPath = this.activeRun?.segments.get(index);
    if (cachedPath) {
      this.#maybeResumeRun(this.activeRun);
      this.#pruneOldSegments(this.activeRun);
      const bytes = await readFile(cachedPath);
      return { contentType: "video/mp4", encoding: "base64", bytes };
    }

    await this.#ensureRunFor(index, signal);
    const bytes = await this.#waitForSegment(index, signal);
    return { contentType: "video/mp4", encoding: "base64", bytes };
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.generation += 1;
    const endedError = new MediaError("PLAYBACK_NOT_FOUND", "本地 HLS 播放会话已经结束");
    this.#stopActiveRun(endedError);
    this.#rejectWaiterSet(this.initWaiters, endedError);
    this.#rejectWaiterSet(this.livePlaylistWaiters, endedError);
    void this.proxy?.close();
    const dir = this.workDir;
    this.workDir = null;
    this.subtitleFile = null;
    if (dir) void rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  }

  async #prepareWorkspace(signal) {
    if (this.workDir) return this.workDir;
    if (!this.workDirPromise) {
      this.workDirPromise = (async () => {
        if (this.color.requiresToneMapping) {
          await this.toneMappingSupportImpl(this.ffmpegPath);
        }
        if (!this.hardwareProbeDone && !this.hardwareFallbackToSw && !this.strategy.copyVideo) {
          this.hardwareProbeDone = true;
          try {
            this.hardwareProfile = await this.hardwareProbeImpl(this.ffmpegPath, { platform: this.platform });
          } catch {
            this.hardwareProfile = null;
          }
          this.hardwareVideo = Boolean(this.hardwareProfile);
        }
        this.#assertAlive();
        const dir = await mkdtemp(join(tmpdir(), "agent-companion-hls-"));
        if (this.destroyed) {
          await rm(dir, { recursive: true, force: true }).catch(() => {});
          throw new MediaError("PLAYBACK_NOT_FOUND", "本地 HLS 播放会话已经结束");
        }
        if (this.subtitleTrack && this.subtitleData) {
          const bytes = this.subtitleData instanceof Uint8Array
            ? this.subtitleData
            : new Uint8Array(this.subtitleData);
          const subtitlePath = join(dir, `subtitle.${subtitleExtension(this.subtitleTrack.codec)}`);
          await writeFile(subtitlePath, bytes, { mode: 0o600 });
          this.subtitleFile = subtitlePath;
        }
        this.workDir = dir;
        return dir;
      })().finally(() => {
        this.workDirPromise = null;
      });
    }
    await this.#raceSignal(this.workDirPromise, signal);
    this.#assertAlive();
    return this.workDir;
  }

  #coversIndex(run, index) {
    if (!run || run.failed) return false;
    if (run.segments.has(index)) return true;
    if (run.ended) return false;
    const frontier = Math.max(run.startIndex, run.highestProduced + 1);
    return index >= run.startIndex && index <= frontier + SEEK_FORWARD_WINDOW_SEGMENTS;
  }

  async #ensureRunFor(targetIndex, signal) {
    this.#assertAlive();
    if (this.#coversIndex(this.activeRun, targetIndex)) {
      this.#maybeResumeRun(this.activeRun);
      return this.activeRun;
    }
    // 若已有重启正在进行且目标一致，直接复用。
    if (this.restartPromise && this.restartTargetIndex === targetIndex) {
      await this.#raceSignal(this.restartPromise, signal);
      this.#assertAlive();
      return this.activeRun;
    }
    return this.#restartSerially(targetIndex, signal);
  }

  async #restartSerially(targetIndex, signal) {
    while (this.restartPromise) {
      const pending = this.restartPromise;
      await pending.catch(() => {});
      if (this.restartPromise === pending) {
        this.restartPromise = null;
        this.restartTargetIndex = null;
      }
      this.#assertAlive();
      if (signal?.aborted) throw signal.reason ?? cancelled();
      if (this.#coversIndex(this.activeRun, targetIndex)) {
        this.#maybeResumeRun(this.activeRun);
        return this.activeRun;
      }
    }
    this.restartTargetIndex = targetIndex;
    const restart = this.#startRun(targetIndex, signal);
    this.restartPromise = restart;
    try {
      return await restart;
    } finally {
      if (this.restartPromise === restart) {
        this.restartPromise = null;
        this.restartTargetIndex = null;
      }
    }
  }

  async #startRun(startSegmentIndex, signal) {
    const workDir = await this.#prepareWorkspace(signal);
    const inputUrl = this.directInputUrl ?? await this.proxy.start();
    this.#assertAlive();
    if (signal?.aborted) throw signal.reason ?? cancelled();

    const previousDir = this.activeRun?.dir ?? null;
    this.#stopActiveRun(cancelled());
    if (previousDir) void rm(previousDir, { recursive: true, force: true }).catch(() => {});

    const hardwareProfile = this.hardwareFallbackToSw ? null : this.hardwareProfile;
    return this.#launchRun(startSegmentIndex, { workDir, inputUrl, hardwareProfile });
  }

  async #launchRun(startSegmentIndex, { workDir, inputUrl, hardwareProfile, replacingRun = null }) {
    this.proxy?.resume();
    this.generation += 1;
    const generation = this.generation;

    const runDir = join(workDir, `run-${generation}`);
    await mkdir(runDir, { recursive: true });
    if (this.destroyed || generation !== this.generation) {
      void rm(runDir, { recursive: true, force: true }).catch(() => {});
      throw cancelled();
    }

    const startTimeSeconds = Math.max(0, startSegmentIndex * this.segmentSeconds);
    const args = buildLocalHlsArguments({
      inputUrl,
      mediaSource: this.mediaSource,
      strategy: this.strategy,
      subtitleTrack: this.subtitleTrack,
      subtitleFile: this.subtitleFile,
      startTimeSeconds,
      startSegmentIndex,
      segmentSeconds: this.segmentSeconds,
      outputDir: runDir,
      maxHeight: this.maxHeight,
      hardwareVideo: hardwareProfile ?? false,
      decryptionKey: this.decryptionKey
    });

    const child = this.spawnImpl(this.ffmpegPath, args, {
      cwd: runDir,
      ...(this.inputEnv && { env: this.inputEnv }),
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true
    });

    const waiters = new Map();
    if (replacingRun) {
      for (const [index, set] of replacingRun.waiters) waiters.set(index, set);
      replacingRun.waiters.clear();
    }

    const run = {
      generation,
      dir: runDir,
      inputUrl,
      playlistPath: join(runDir, "live.m3u8"),
      initPath: join(runDir, "init.mp4"),
      startIndex: startSegmentIndex,
      highestProduced: startSegmentIndex - 1,
      hardwareAttempt: Boolean(hardwareProfile && !this.strategy.copyVideo),
      segments: new Map(),
      waiters,
      child,
      stderr: "",
      paused: false,
      ended: false,
      failed: null,
      livePlaylistText: null,
      pollTimer: null,
      scanPromise: null,
      rescanNeeded: false
    };
    this.activeRun = run;

    child.stderr?.on("data", (chunk) => {
      if (run.generation !== this.generation || this.destroyed) return;
      run.stderr = `${run.stderr}${String(chunk)}`.slice(-MAX_STDERR_BYTES);
    });

    child.once("error", (cause) => {
      if (run.generation !== this.generation || this.destroyed) return;
      this.#failRun(run, new MediaError("FFMPEG_START_FAILED", "无法启动 FFmpeg", { cause }));
    });

    child.once("close", (code, exitSignal) => {
      if (run.generation !== this.generation || this.destroyed) return;
      run.child = null;
      run.paused = false;
      this.#stopPoll(run);
      void this.#scanRun(run).finally(() => {
        if (run.generation !== this.generation || this.destroyed) return;
        if (code === 0) {
          run.ended = true;
          this.#settleEndedRunWaiters(run);
          return;
        }
        // 硬件编解码在极少数特殊片源/驱动限制下首片前即退出时，自动无感降级到 libx264 软编重试一次，
        // 保留在途 init/segment 等待者，绝不直接向用户甩错。
        if (
          run.hardwareAttempt
          && run.highestProduced < run.startIndex
          && !this.hardwareFallbackToSw
          && !run.failed
        ) {
          this.hardwareFallbackToSw = true;
          this.hardwareProfile = null;
          this.hardwareVideo = false;
          void this.#fallbackToSoftwareRun(run);
          return;
        }
        const detail = redactFfmpegDetail(run.stderr.trim().split(/\r?\n/).slice(-1)[0]);
        const suffix = detail ? `：${detail}` : "";
        const error = run.failed ?? new MediaError(
          "FFMPEG_FAILED",
          `FFmpeg 处理媒体失败${suffix}`,
          { retryable: false, cause: exitSignal ? new Error(exitSignal) : undefined }
        );
        this.#failRun(run, error);
      });
    });

    run.pollTimer = setInterval(() => {
      void this.#scanRun(run);
    }, POLL_INTERVAL_MS);

    return run;
  }

  async #fallbackToSoftwareRun(failedRun) {
    if (this.destroyed || failedRun.generation !== this.generation || !this.workDir) return;
    const failedDir = failedRun.dir;
    try {
      await this.#launchRun(failedRun.startIndex, {
        workDir: this.workDir,
        inputUrl: failedRun.inputUrl,
        hardwareProfile: null,
        replacingRun: failedRun
      });
      if (failedDir) void rm(failedDir, { recursive: true, force: true }).catch(() => {});
    } catch (error) {
      if (this.destroyed || error?.code === "CANCELLED") return;
      if (this.activeRun === failedRun) this.#failRun(failedRun, error);
    }
  }

  // 串行扫描清单：如果轮询扫描仍在进行时进程退出（close）触发补扫，
  // 必须等当前扫描完成并再完整重扫一次最终的 live.m3u8，避免把已落盘的最后一片误判为 HLS_SEGMENT_EOF。
  #scanRun(run) {
    if (run.generation !== this.generation || this.destroyed) return Promise.resolve();
    if (run.scanPromise) {
      run.rescanNeeded = true;
      return run.scanPromise.then(() => (run.rescanNeeded ? this.#scanRun(run) : undefined));
    }
    const loop = (async () => {
      do {
        run.rescanNeeded = false;
        await this.#scanRunOnce(run);
      } while (run.rescanNeeded && run.generation === this.generation && !this.destroyed);
    })().finally(() => {
      if (run.scanPromise === loop) run.scanPromise = null;
    });
    run.scanPromise = loop;
    return loop;
  }

  async #scanRunOnce(run) {
    if (run.generation !== this.generation || this.destroyed) return;
    let playlistText = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        playlistText = await readFile(run.playlistPath, "utf8");
        break;
      } catch (error) {
        if (attempt < 3 && ["EPERM", "EBUSY", "EACCES"].includes(error?.code)) {
          await new Promise((resolve) => setTimeout(resolve, 15));
          if (run.generation !== this.generation || this.destroyed) return;
          continue;
        }
        return;
      }
    }
    if (playlistText === null) return;
    if (run.generation !== this.generation || this.destroyed) return;

    const produced = parseProducedSegments(playlistText);
    if (produced.length === 0) return;

    run.livePlaylistText = playlistText;
    if (!this.initBytes) {
      try {
        const bytes = await readFile(run.initPath);
        if (bytes.byteLength > 0 && !this.initBytes) {
          this.initBytes = bytes;
          this.#resolveWaiterSet(this.initWaiters, bytes);
        }
      } catch {}
    }

    for (const index of produced) {
      if (!run.segments.has(index) && index >= this.lastRequestedIndex - KEEP_BACK_SEGMENTS) {
        run.segments.set(index, join(run.dir, `seg_${index}.m4s`));
      }
      if (index > run.highestProduced) run.highestProduced = index;
      const waiters = run.waiters.get(index);
      if (waiters && waiters.size > 0 && run.segments.has(index)) {
        run.waiters.delete(index);
        const filePath = run.segments.get(index);
        void readFile(filePath).then(
          (bytes) => this.#resolveWaiterSet(waiters, bytes),
          (error) => this.#rejectWaiterSet(waiters, error)
        );
      }
    }

    if (this.livePlaylistWaiters.size > 0) {
      this.#resolveWaiterSet(this.livePlaylistWaiters, playlistText);
    }

    this.#pruneOldSegments(run);
    this.#maybePauseRun(run);
  }

  #pruneOldSegments(run) {
    const keepFrom = Math.max(run.startIndex, this.lastRequestedIndex - KEEP_BACK_SEGMENTS);
    for (const [index, filePath] of run.segments) {
      if (index < keepFrom) {
        run.segments.delete(index);
        void unlink(filePath).catch(() => {});
      }
    }
  }

  #maybePauseRun(run) {
    if (!run.child || run.paused || run.ended || !this.initBytes) return;
    if (run.highestProduced >= this.lastRequestedIndex + MAX_AHEAD_SEGMENTS) {
      if (this.platform === "win32") {
        // Windows 无 POSIX SIGSTOP：改为暂停本机 RangeProxy 供流，FFmpeg 消费完缓冲后自然阻塞在 recv()，
        // CPU / GPU / 网络占用立刻归零，等播放器消耗缓冲后再恢复供流。
        if (!this.proxy) return;
        this.proxy.pause();
        run.paused = true;
        return;
      }
      try {
        run.child.kill("SIGSTOP");
        run.paused = true;
      } catch {}
    }
  }

  #resumeRun(run) {
    if (!run?.paused || run.ended) return;
    if (this.platform === "win32") {
      this.proxy?.resume();
      run.paused = false;
      return;
    }
    if (!run.child) return;
    try {
      run.child.kill("SIGCONT");
      run.paused = false;
    } catch {}
  }

  #maybeResumeRun(run) {
    if (!run?.paused || run.ended) return;
    if (run.highestProduced < this.lastRequestedIndex + MAX_AHEAD_SEGMENTS) {
      this.#resumeRun(run);
    }
  }

  #waitForInit(signal) {
    if (this.initBytes) return Promise.resolve(this.initBytes);
    if (this.activeRun?.failed) return Promise.reject(this.activeRun.failed);
    return this.#createTimedWaiter(this.initWaiters, START_TIMEOUT_MS, "FFMPEG_START_TIMEOUT", "FFmpeg 启动超时", signal);
  }

  #waitForLivePlaylist(signal) {
    if (this.activeRun?.livePlaylistText) return Promise.resolve(this.activeRun.livePlaylistText);
    if (this.activeRun?.failed) return Promise.reject(this.activeRun.failed);
    return this.#createTimedWaiter(this.livePlaylistWaiters, START_TIMEOUT_MS, "FFMPEG_START_TIMEOUT", "FFmpeg 启动超时", signal);
  }

  #waitForSegment(index, signal) {
    const run = this.activeRun;
    if (!run) return Promise.reject(cancelled());
    if (run.segments.has(index)) return readFile(run.segments.get(index));
    if (run.paused) this.#resumeRun(run);
    if (run.failed) return Promise.reject(run.failed);
    if (run.ended) {
      return Promise.reject(new MediaError("HLS_SEGMENT_EOF", "已到达媒体末尾", { status: 404 }));
    }
    let set = run.waiters.get(index);
    if (!set) {
      set = new Set();
      run.waiters.set(index, set);
    }
    return this.#createTimedWaiter(set, SEGMENT_WAIT_TIMEOUT_MS, "HLS_SEGMENT_TIMEOUT", "媒体分片生成超时", signal);
  }

  #createTimedWaiter(set, timeoutMs, timeoutCode, timeoutMessage, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? cancelled());
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        set.delete(waiter);
        signal?.removeEventListener("abort", onAbort);
      };
      const waiter = {
        resolve: (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        }
      };
      const onAbort = () => waiter.reject(signal.reason ?? cancelled());
      const timer = setTimeout(() => {
        waiter.reject(new MediaError(timeoutCode, timeoutMessage, { retryable: true }));
      }, timeoutMs);
      timer.unref?.();
      set.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  #settleEndedRunWaiters(run) {
    if (!this.initBytes && this.initWaiters.size > 0) {
      this.#rejectWaiterSet(
        this.initWaiters,
        new MediaError("FFMPEG_OUTPUT_INVALID", "FFmpeg 已退出但未产生可播放的视频")
      );
    }
    if (!run.livePlaylistText && this.livePlaylistWaiters.size > 0) {
      this.#rejectWaiterSet(
        this.livePlaylistWaiters,
        new MediaError("FFMPEG_OUTPUT_INVALID", "FFmpeg 已退出但未产生可播放的视频")
      );
    }
    const eof = new MediaError("HLS_SEGMENT_EOF", "已到达媒体末尾", { status: 404 });
    for (const waiters of run.waiters.values()) {
      this.#rejectWaiterSet(waiters, eof);
    }
    run.waiters.clear();
  }

  #failActiveRun(error) {
    if (this.activeRun) this.#failRun(this.activeRun, error);
    else {
      this.#rejectWaiterSet(this.initWaiters, error);
      this.#rejectWaiterSet(this.livePlaylistWaiters, error);
    }
  }

  #failRun(run, error) {
    if (run.failed) return;
    run.failed = error;
    run.ended = true;
    this.#stopPoll(run);
    this.#killChild(run);
    for (const waiters of run.waiters.values()) {
      this.#rejectWaiterSet(waiters, error);
    }
    run.waiters.clear();
    if (!this.initBytes) this.#rejectWaiterSet(this.initWaiters, error);
    if (!run.livePlaylistText) this.#rejectWaiterSet(this.livePlaylistWaiters, error);
  }

  #stopActiveRun(reason) {
    this.proxy?.resume();
    const run = this.activeRun;
    this.activeRun = null;
    if (!run) return;
    this.#stopPoll(run);
    this.#killChild(run);
    for (const waiters of run.waiters.values()) {
      this.#rejectWaiterSet(waiters, reason);
    }
    run.waiters.clear();
  }

  #stopPoll(run) {
    if (run.pollTimer) clearInterval(run.pollTimer);
    run.pollTimer = null;
  }

  #killChild(run) {
    const child = run.child;
    run.child = null;
    if (run.paused && this.platform === "win32") {
      this.proxy?.resume();
      run.paused = false;
    }
    if (!child) return;
    child.stderr?.destroy?.();
    if (child.exitCode === null && child.signalCode === null) {
      if (run.paused) {
        try { child.kill("SIGCONT"); } catch {}
        run.paused = false;
      }
      try { child.kill("SIGKILL"); } catch {}
    }
  }

  #resolveWaiterSet(set, value) {
    for (const waiter of [...set]) waiter.resolve(value);
    set.clear();
  }

  #rejectWaiterSet(set, error) {
    for (const waiter of [...set]) waiter.reject(error);
    set.clear();
  }

  #raceSignal(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(signal.reason ?? cancelled());
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? cancelled());
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
        (error) => { signal.removeEventListener("abort", onAbort); reject(error); }
      );
    });
  }

  #assertAlive() {
    if (this.destroyed) throw new MediaError("PLAYBACK_NOT_FOUND", "本地 HLS 播放会话已经结束");
  }
}
