import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  DEFAULT_TRANSCODE_MAX_HEIGHT,
  HlsProxy,
  LocalHlsSession,
  MediaError,
  SUBTITLE_WINDOW_SECONDS,
  SubtitleLoader,
  assToWebVtt,
  extractSubtitleWindow,
  resolveFfmpegPath,
  videoBitrateFor,
  videoColorInfo
} from "../../sdk/media.mjs";
import {
  DEFAULT_RESOURCE_LIMIT,
  DEFAULT_SUBTITLE_LIMIT,
  EMBY_USER_AGENT,
  EmbyClient,
  EmbyError,
  assertLoginHostAllowed,
  canonicalResourceUrl,
  createStreamIdleGuard,
  embyAuthorizationHeader,
  normalizeServerUrl,
  redactSensitive,
  sanitizeDirectStreamUrl,
  validateExternalMediaUrl,
  validateSameOriginResource
} from "./emby-client.mjs";
import { EmbyStorage, embyServerKey } from "./emby-storage.mjs";

const DEFAULT_METADATA_TIMEOUT_MS = 12_000;
const DEFAULT_METADATA_ATTEMPTS = 2;
const DEFAULT_PLAYBACK_EVENT_TIMEOUT_MS = 3_000;
const HOME_CACHE_FRESH_MS = 5 * 60 * 1000;
const HOME_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BURN_IN_SUBTITLE_BYTES = 32 * 1024 * 1024;
const MAX_HLS_MANIFEST_BYTES = 1024 * 1024;

function asItems(response) {
  if (Array.isArray(response)) return response;
  return Array.isArray(response?.Items) ? response.Items : [];
}

function numberOrUndefined(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

export function secondsToTicks(seconds) {
  const number = Number(seconds);
  return Number.isFinite(number) && number >= 0 ? Math.round(number * 10_000_000) : 0;
}

export function mapEmbyItem(item, client) {
  const userData = item?.UserData ?? {};
  const imageOwnerId = item?.ImageTags?.Primary
    ? item.Id
    : (item?.SeriesPrimaryImageTag && item?.SeriesId ? item.SeriesId : null);
  const imageTag = item?.ImageTags?.Primary ?? item?.SeriesPrimaryImageTag;
  const backdropOwnerId = item?.BackdropImageTags?.length > 0
    ? item.Id
    : (item?.ParentBackdropImageTags?.length > 0 ? item.ParentBackdropItemId : null);
  const backdropTag = item?.BackdropImageTags?.[0] ?? item?.ParentBackdropImageTags?.[0];
  const runtimeTicks = numberOrUndefined(item?.RunTimeTicks);
  const positionTicks = numberOrUndefined(userData.PlaybackPositionTicks) ?? 0;
  const computedProgress = runtimeTicks > 0 ? (positionTicks / runtimeTicks) * 100 : 0;
  const reportedProgress = numberOrUndefined(userData.PlayedPercentage);

  const dto = {
    id: String(item?.Id ?? ""),
    name: String(item?.Name ?? "未命名"),
    type: String(item?.Type ?? "Video"),
    collectionType: item?.CollectionType ? String(item.CollectionType) : undefined,
    seriesId: item?.SeriesId ? String(item.SeriesId) : undefined,
    seriesName: item?.SeriesName ? String(item.SeriesName) : undefined,
    seasonId: item?.SeasonId ? String(item.SeasonId) : undefined,
    indexNumber: numberOrUndefined(item?.IndexNumber),
    parentIndexNumber: numberOrUndefined(item?.ParentIndexNumber),
    productionYear: numberOrUndefined(item?.ProductionYear),
    runtimeTicks,
    imageUrl: imageOwnerId
      ? client.imageUrl(imageOwnerId, { type: "Primary", maxWidth: 300, maxHeight: 450, tag: imageTag })
      : undefined,
    backdropUrl: backdropOwnerId
      ? client.imageUrl(backdropOwnerId, { type: "Backdrop", maxWidth: 600, maxHeight: 338, tag: backdropTag })
      : undefined,
    progressPercent: Math.max(0, Math.min(100, reportedProgress ?? computedProgress)),
    positionTicks,
    played: Boolean(userData.Played)
  };
  if (["CollectionFolder", "Folder", "UserView", "BoxSet", "Playlist"].includes(dto.type)) {
    dto.isFolder = true;
  }
  const childCount = numberOrUndefined(item?.ChildCount);
  if (childCount !== undefined) dto.childCount = childCount;
  return Object.fromEntries(Object.entries(dto).filter(([, value]) => value !== undefined));
}

function mapSeason(item, client) {
  const mapped = mapEmbyItem(item, client);
  return {
    id: mapped.id,
    name: mapped.name,
    indexNumber: mapped.indexNumber,
    imageUrl: mapped.imageUrl
  };
}

const STYLED_SUBTITLE_CODECS = new Set(["ass", "ssa"]);

function needsLocalSubtitleFile(subtitle) {
  return subtitle?.mode === "burn-in"
    && (subtitle.isExternal || STYLED_SUBTITLE_CODECS.has(subtitle.codec));
}

export function mapSubtitleStreams(mediaSource) {
  const streams = Array.isArray(mediaSource?.MediaStreams) ? mediaSource.MediaStreams : [];
  return streams
    .filter((stream) => String(stream?.Type ?? "").toLowerCase() === "subtitle")
    .map((stream) => {
      const index = Number(stream?.Index);
      if (!Number.isSafeInteger(index) || index < 0) return null;
      const codec = String(stream?.Codec ?? "").toLowerCase();
      const language = String(stream?.DisplayLanguage ?? stream?.Language ?? "").trim();
      const label = String(stream?.DisplayTitle ?? stream?.Title ?? language ?? "").trim()
        || `字幕 ${index}`;
      // 部分 Emby 版本会把内嵌 ASS 错标为非文字字幕。编码本身比该布尔字段可靠：
      // ASS/SSA 在 Node 侧转为 WebVTT，避免仅为字幕重编码整段 4K 视频。
      const isText = stream?.IsTextSubtitleStream === true || STYLED_SUBTITLE_CODECS.has(codec);
      return {
        index,
        label,
        language: language || "und",
        codec: codec || "unknown",
        isDefault: stream?.IsDefault === true,
        isForced: stream?.IsForced === true,
        isHearingImpaired: stream?.IsHearingImpaired === true,
        isExternal: stream?.IsExternal === true,
        mode: isText ? "external-vtt" : "burn-in"
      };
    })
    .filter(Boolean);
}

export function defaultSubtitleIndex(mediaSource, subtitles) {
  const rawConfigured = mediaSource?.DefaultSubtitleStreamIndex;
  if (rawConfigured !== null && rawConfigured !== undefined) {
    const configured = Number(rawConfigured);
    if (Number.isSafeInteger(configured) && subtitles.some((subtitle) => subtitle.index === configured)) {
      return configured;
    }
  }
  return subtitles.find((subtitle) => subtitle.isForced)?.index ?? null;
}

// 渲染层随 playback.open 传入的字幕偏好：与 injection.mjs preferredSubtitleIndex 同
// 规则——精确匹配 language+forced+hearingImpaired，退化为仅 language；{off:true} 表示
// 关字幕。open 时一次选好，避免 renderer 拿到默认选择后再串行 select 一次
// （burn-in 偏好会让转码/ffmpeg 会话开了废、废了开，首帧翻倍）。
export function preferredSubtitleIndexFromPreference(subtitles, preference) {
  if (!preference || typeof preference !== "object") return undefined;
  if (preference.off === true) return null;
  const language = typeof preference.language === "string" && preference.language
    ? preference.language
    : null;
  if (!language) return undefined;
  const exact = subtitles.find((subtitle) => (
    subtitle.language === language
    && Boolean(subtitle.isForced) === Boolean(preference.isForced)
    && Boolean(subtitle.isHearingImpaired) === Boolean(preference.isHearingImpaired)
  ));
  return (exact ?? subtitles.find((subtitle) => subtitle.language === language))?.index;
}

function mediaSourceContainer(mediaSource) {
  return String(mediaSource?.Container ?? "").toLowerCase();
}

function mediaSourceVideoStream(mediaSource) {
  const streams = Array.isArray(mediaSource?.MediaStreams) ? mediaSource.MediaStreams : [];
  return streams.find((stream) => String(stream?.Type ?? "").toLowerCase() === "video") ?? null;
}

const LOCAL_HLS_SYNTHETIC_ORIGIN = "https://agent-companion.local";

function localHlsPlaylistUrl(playbackId) {
  return `${LOCAL_HLS_SYNTHETIC_ORIGIN}/hls/${encodeURIComponent(String(playbackId))}/index.m3u8`;
}

// 原生 Direct Play（<video src> 经 CDP Fetch 拦截直通 Chromium 网络栈，不走 CDP Base64 与 MSE）：
// - 不受 40 Mbps 的 CDP 通道限制；
// - 根据渲染层实时 canPlayType 探测放行浏览器支持的编解码器（如 macOS 硬件 HEVC MP4、WebM VP9）；
// - HDR/杜比视界仍需本机 libplacebo 色调映射，交由 LocalHlsSession 处理。
export function mediaSourceSupportsNativeDirect(mediaSource, capabilities = null) {
  const container = mediaSourceContainer(mediaSource);
  if (!["mp4", "m4v", "mov", "webm"].includes(container)) return false;
  const streams = Array.isArray(mediaSource?.MediaStreams) ? mediaSource.MediaStreams : [];
  const videos = streams.filter((stream) => String(stream?.Type ?? "").toLowerCase() === "video");
  const audios = streams.filter((stream) => String(stream?.Type ?? "").toLowerCase() === "audio");
  if (videos.length !== 1 || audios.length > 1) return false;
  if (videoColorInfo(mediaSource).requiresToneMapping) return false;

  const videoCodec = String(videos[0]?.Codec ?? "").toLowerCase();
  const videoBitDepth = Number(videos[0]?.BitDepth);
  const audioCodec = String(audios[0]?.Codec ?? "").toLowerCase();

  let videoSupported = false;
  if (container === "webm") {
    videoSupported = ["vp9", "vp09", "vp8"].includes(videoCodec) && capabilities?.vp9Webm === true;
  } else {
    const isH264 = ["h264", "avc", "avc1"].includes(videoCodec)
      && (!Number.isFinite(videoBitDepth) || videoBitDepth <= 8);
    const isHevc = ["hevc", "h265", "hvc1", "hev1"].includes(videoCodec)
      && capabilities?.hevcMp4 === true;
    const isAv1 = ["av1", "av01"].includes(videoCodec)
      && capabilities?.av1Mp4 === true;
    videoSupported = (isH264 && capabilities?.h264Mp4 !== false) || isHevc || isAv1;
  }
  if (!videoSupported) return false;

  if (audios.length === 0) return true;
  if (["aac", "mp4a"].includes(audioCodec)) return capabilities?.aac !== false;
  if (audioCodec === "mp3") return true;
  if (audioCodec === "opus") return capabilities?.opus === true;
  if (audioCodec === "ac3") return capabilities?.ac3 === true;
  if (["eac3", "ec-3"].includes(audioCodec)) return capabilities?.eac3 === true;
  return false;
}

// 兼容导出别名
export const mediaSourceSupportsRendererFmp4 = mediaSourceSupportsNativeDirect;

function mediaSourceHasSubtitles(mediaSource) {
  const streams = Array.isArray(mediaSource?.MediaStreams) ? mediaSource.MediaStreams : [];
  return streams.some((stream) => String(stream?.Type ?? "").toLowerCase() === "subtitle");
}

// 源的画质高度：优先取视频流分辨率，回退到版本 Name 里的分辨率档，再回退码率。
function mediaSourceHeight(mediaSource) {
  const video = mediaSourceVideoStream(mediaSource);
  const height = Number(video?.Height);
  if (Number.isSafeInteger(height) && height > 0) return height;
  const name = String(mediaSource?.Name ?? "");
  if (/\b(4k|2160p?)\b/i.test(name)) return 2160;
  const match = /\b(\d{3,4})p\b/i.exec(name);
  if (match) return Number(match[1]);
  return 0;
}

function mediaSourceBitrate(mediaSource) {
  const video = mediaSourceVideoStream(mediaSource);
  const bitrate = Number(video?.BitRate ?? mediaSource?.Bitrate);
  return Number.isFinite(bitrate) && bitrate > 0 ? bitrate : 0;
}

function mediaSourceResolutionRank(mediaSource) {
  const height = mediaSourceHeight(mediaSource);
  if (Number(mediaSourceVideoStream(mediaSource)?.Width) >= 3800) return 2160;
  // 同一画质档里的轻微裁边（2160 / 2232）不应压过播放成本；用户看到的都是 4K。
  if (height >= 2000) return 2160;
  return height;
}

function mediaSourcePlaybackMode(mediaSource, {
  capabilities = null,
  mediaTransport = "intercept"
} = {}) {
  if (
    mediaSource?.SupportsTranscoding === true
    || (typeof mediaSource?.TranscodingUrl === "string" && mediaSource.TranscodingUrl.length > 0)
  ) return "hls";
  const supportsDirect = mediaSource?.SupportsDirectPlay === true || mediaSource?.SupportsDirectStream === true;
  const hasDirectUrl = typeof mediaSource?.DirectStreamUrl === "string" && mediaSource.DirectStreamUrl.length > 0;
  if (!supportsDirect || !hasDirectUrl) return null;
  if (mediaSourceSupportsNativeDirect(mediaSource, capabilities) && mediaTransport === "intercept") {
    return "direct-mp4";
  }
  return "local-hls";
}

function estimatedPlaybackCost(mediaSource, {
  localFfmpegAvailable = true,
  capabilities = null,
  mediaTransport = "intercept"
} = {}) {
  const mode = mediaSourcePlaybackMode(mediaSource, { capabilities, mediaTransport });
  if (!mode) return Number.POSITIVE_INFINITY;
  // EmbyClient 的 HLS 请求上限固定为 8 Mbps；服务端转码不占本机输入 + 输出两条链路。
  if (mode === "hls") return 8_000_000;

  const inputBitrate = mediaSourceBitrate(mediaSource);
  const knownInputBitrate = inputBitrate > 0 ? inputBitrate : 16_000_000;
  // 原生 Direct Play 零转码、零 CDP 流量，优先级显著高于本地 FFmpeg 转码。
  if (mode === "direct-mp4") return Math.round(knownInputBitrate * 0.4);
  if (!localFfmpegAvailable) return Number.MAX_SAFE_INTEGER;

  const outputBitrate = Number(videoBitrateFor(mediaSource, { maxHeight: DEFAULT_TRANSCODE_MAX_HEIGHT }));
  const hdrPenalty = videoColorInfo(mediaSource).requiresToneMapping ? 20_000_000 : 0;
  return knownInputBitrate + (Number.isFinite(outputBitrate) ? outputBitrate : knownInputBitrate) + hdrPenalty;
}

function formatQualityLabel(mediaSource, streamMode, maxHeight = null) {
  if (!mediaSource) return "";
  const base = mapMediaSourceOption(mediaSource).label;
  if (streamMode !== "local-hls") return base;
  const downscaled = Number.isSafeInteger(maxHeight)
    && maxHeight > 0
    && mediaSourceHeight(mediaSource) > maxHeight;
  const toneMapped = videoColorInfo(mediaSource).requiresToneMapping;
  if (downscaled && toneMapped) return `${base} → ${maxHeight}p SDR`;
  if (downscaled) return `${base} → ${maxHeight}p`;
  if (toneMapped) return `${base} → SDR`;
  return base;
}

// 归一化的分辨率档（跨集稳定；码率数字会微调，这里丢弃）。
function resolutionLabel(mediaSource) {
  const height = mediaSourceResolutionRank(mediaSource);
  if (height >= 2000) return "4K";
  if (height > 0) return `${height}p`;
  return "SD";
}

// 跨集稳定键：源 Id 每集不同，用「分辨率档|容器|序号」组合。
// 序号兜底同档同容器的重名（如两个 1080p mkv）。
export function computeSourceKey(mediaSource, ordinal = 0) {
  const resolution = resolutionLabel(mediaSource).toLowerCase();
  const container = mediaSourceContainer(mediaSource) || "unknown";
  return `${resolution}|${container}#${ordinal}`;
}

// 枚举给前端展示的源选项。
export function mapMediaSourceOption(mediaSource, ordinal = 0) {
  const resolution = resolutionLabel(mediaSource);
  const container = mediaSourceContainer(mediaSource) || "unknown";
  const video = mediaSourceVideoStream(mediaSource);
  const codec = String(video?.Codec ?? "").toUpperCase();
  const hasSubtitles = mediaSourceHasSubtitles(mediaSource);
  const labelParts = [resolution, container.toUpperCase()];
  if (codec) labelParts.push(codec);
  const color = videoColorInfo(mediaSource);
  if (color.requiresToneMapping) labelParts.push(color.label);
  return {
    sourceKey: computeSourceKey(mediaSource, ordinal),
    label: labelParts.filter(Boolean).join(" "),
    container,
    resolution,
    hasSubtitles
  };
}

export function mapMediaSourceOptions(mediaSources, {
  localFfmpegAvailable = true,
  capabilities = null,
  mediaTransport = "intercept"
} = {}) {
  const list = Array.isArray(mediaSources) ? mediaSources : [];
  const recommendedOrdinal = pickMediaSource(list, { localFfmpegAvailable, capabilities, mediaTransport }).ordinal;
  return list.map((source, ordinal) => ({
    ...mapMediaSourceOption(source, ordinal),
    recommended: ordinal === recommendedOrdinal
  }));
}

// 选源优先级（流畅优先 + 尊重显式选择）：
// 1. 传入的 preferredSourceKey 命中（跨集稳定键）→ 强制用它（且若为 4K 则放行原分辨率转码）。
// 2. 本机无 FFmpeg 时，优先过滤出不依赖 FFmpeg 的可播放源；全都需要 FFmpeg 时保留候选以便给出明确错误。
// 3. 有字幕源时优先保留有字幕源，避免默认字幕消失。
// 4. 在清晰度 >= 1080p 的档位里优先选择零转码（Direct Play / 服务端 HLS）与低综合成本源，
//    避免默认硬挑 4K HDR MKV 拖慢起播；没有 1080p+ 时回退到可用最高分辨率档。
// 返回 { mediaSource, ordinal, explicit }。
export function pickMediaSource(mediaSources, {
  preferredSourceKey = null,
  localFfmpegAvailable = true,
  capabilities = null,
  mediaTransport = "intercept"
} = {}) {
  const list = Array.isArray(mediaSources) ? mediaSources : [];
  if (list.length === 0) return { mediaSource: undefined, ordinal: -1, explicit: false };

  if (preferredSourceKey) {
    const ordinal = list.findIndex((source, index) => computeSourceKey(source, index) === preferredSourceKey);
    if (ordinal >= 0) return { mediaSource: list[ordinal], ordinal, explicit: true };
  }

  const modeOptions = { capabilities, mediaTransport, localFfmpegAvailable };
  const allPlayable = list
    .map((source, ordinal) => ({
      source,
      ordinal,
      mode: mediaSourcePlaybackMode(source, modeOptions)
    }))
    .filter(({ mode }) => Boolean(mode));
  if (allPlayable.length === 0) return { mediaSource: undefined, ordinal: -1, explicit: false };

  const withoutFfmpeg = localFfmpegAvailable
    ? allPlayable
    : allPlayable.filter(({ mode }) => mode !== "local-hls");
  const playable = withoutFfmpeg.length > 0 ? withoutFfmpeg : allPlayable;

  const subtitled = playable.filter(({ source }) => mediaSourceHasSubtitles(source));
  const candidates = subtitled.length > 0 ? subtitled : playable;
  const hdPlus = candidates.filter(({ source }) => mediaSourceResolutionRank(source) >= 1080);
  const highestResolution = Math.max(...candidates.map(({ source }) => mediaSourceResolutionRank(source)));
  const pool = hdPlus.length > 0
    ? hdPlus
    : candidates.filter(({ source }) => mediaSourceResolutionRank(source) === highestResolution);

  const modeRank = (mode) => (mode === "direct-mp4" ? 0 : mode === "hls" ? 1 : 2);
  pool.sort((a, b) => {
    const aInterlaced = mediaSourceVideoStream(a.source)?.IsInterlaced === true ? 1 : 0;
    const bInterlaced = mediaSourceVideoStream(b.source)?.IsInterlaced === true ? 1 : 0;
    if (aInterlaced !== bInterlaced) return aInterlaced - bInterlaced;
    const byMode = modeRank(a.mode) - modeRank(b.mode);
    if (byMode !== 0) return byMode;
    const byCost = estimatedPlaybackCost(a.source, modeOptions) - estimatedPlaybackCost(b.source, modeOptions);
    if (byCost !== 0) return byCost;
    const byBitrate = mediaSourceBitrate(a.source) - mediaSourceBitrate(b.source);
    return byBitrate || a.ordinal - b.ordinal;
  });
  return { mediaSource: pool[0].source, ordinal: pool[0].ordinal, explicit: false };
}


function toUint8Array(bytes) {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

function requiredString(params, key, message) {
  const value = params?.[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new EmbyError("INVALID_PARAMS", message ?? `缺少参数 ${key}`);
  }
  return value.trim();
}

function playbackEventName(value, isPaused) {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (normalized === "pause") return isPaused ? "Pause" : "Unpause";
  if (normalized === "play" || normalized === "unpause") return "Unpause";
  if (normalized === "volume" || normalized === "volumechange") return "VolumeChange";
  return "TimeUpdate";
}

export function toRpcError(error, secrets = []) {
  // 平台媒体库抛出的 MediaError 与 EmbyError 一样带稳定错误码，原样转出。
  const normalized = error instanceof MediaError
    ? error
    : new EmbyError("INTERNAL_ERROR", "Emby 操作失败", { cause: error });
  return {
    code: normalized.code,
    message: redactSensitive(normalized.message, secrets),
    retryable: Boolean(normalized.retryable)
  };
}

// resource.load 只给界面读本账号签发过的封面和当前播放会话的 HLS 资源（按签发授权，不按路径片段猜）：
// - 封面：首页、库、搜索、选集等结果里交给界面的 imageUrl / backdropUrl 按账号登记（有上限）；
// - HLS：每个远端 HLS 播放会话登记主清单，加载清单时再把它引用的子清单、分片、初始化段、密钥登记到同一会话，
//   会话停止即失效。
// 请求前、每一跳重定向和最终地址都先规范化（canonicalResourceUrl）再授权；重定向目标除了已登记的地址，
// 只允许留在原授权的范围里（同一封面条目的图片路由 / 同一视频的媒体目录）。返回后再按类别核对内容类型，
// 没标类型的字节不当作媒体。同源的其它接口（用户、库、系统信息等 JSON）即使带着登录凭证也读不到。
// 独立的 playback.subtitle.load 不走这里，保留自己的字幕格式处理。
const IMAGE_ROUTE = /^\/items\/([^/]+)\/images\/[^/]+(?:\/\d+)?$/i;
const HLS_BINARY_CONTENT = /^(?:video\/|audio\/|application\/(?:octet-stream|mp4|x-mpegurl|vnd\.apple\.mpegurl)\b|binary\/octet-stream\b)/i;
const MAX_IMAGE_GRANTS = 8192;
const MAX_HLS_GRANTS_PER_PLAYBACK = 20_000;

function unauthorizedResource() {
  return new EmbyError("UNSUPPORTED_RESOURCE_URL", "RPC 资源通道只允许加载本账号签发的封面或当前播放的 HLS 资源");
}

function canonicalOrNull(baseUrl, input) {
  try { return canonicalResourceUrl(baseUrl, input); } catch { return null; }
}

/** 地址在服务器根路径（baseUrl 可能带 /emby 之类的子路径）之下的部分；不在其下返回 null。 */
function pathUnderBase(baseUrl, url) {
  const basePath = new URL(baseUrl).pathname.replace(/\/+$/, "");
  if (!basePath) return url.pathname;
  if (!url.pathname.toLowerCase().startsWith(`${basePath.toLowerCase()}/`)) return null;
  return url.pathname.slice(basePath.length);
}

export function imageRouteItem(baseUrl, url) {
  const path = pathUnderBase(baseUrl, url);
  const match = path === null ? null : IMAGE_ROUTE.exec(path);
  return match ? match[1].toLowerCase() : null;
}

/** HLS 清单（已经过 sanitizeHlsManifest，都是绝对地址）引用的全部资源地址。 */
export function hlsManifestUris(text) {
  const uris = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith("#")) {
      uris.push(trimmed);
      continue;
    }
    for (const match of trimmed.matchAll(/URI="([^"]+)"/g)) uris.push(match[1]);
  }
  return uris;
}

function collectIssuedImages(value, out, depth = 0) {
  if (!value || typeof value !== "object" || depth > 6) return;
  if (Array.isArray(value)) {
    for (const entry of value) collectIssuedImages(entry, out, depth + 1);
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if ((key === "imageUrl" || key === "backdropUrl") && typeof entry === "string") out.push(entry);
    else if (entry && typeof entry === "object") collectIssuedImages(entry, out, depth + 1);
  }
}

export function assertResourceResponse(result, resourceType, wantsText) {
  const contentType = String(result?.contentType ?? "").split(";")[0].trim();
  let ok;
  if (resourceType === "image") ok = result?.contentTypeDeclared !== false && /^image\//i.test(contentType);
  else if (wantsText) ok = /^#EXTM3U/.test(String(result?.text ?? "").replace(/^\uFEFF/, "").trimStart());
  else ok = result?.contentTypeDeclared !== false && HLS_BINARY_CONTENT.test(contentType);
  if (!ok) throw new EmbyError("UNEXPECTED_RESOURCE_RESPONSE", "Emby 返回的内容不是预期的图片或 HLS 媒体");
}

export class EmbyService {
  constructor({
    storage = new EmbyStorage(),
    fetchImpl = globalThis.fetch,
    clientFactory,
    localHlsSessionFactory,
    ffmpegSessionFactory,
    subtitleWindowImpl = extractSubtitleWindow,
    hlsProxyFactory,
    randomUUIDImpl = randomUUID,
    logger = null,
    resourceLimit = DEFAULT_RESOURCE_LIMIT,
    metadataTimeoutMs = DEFAULT_METADATA_TIMEOUT_MS,
    metadataAttempts = DEFAULT_METADATA_ATTEMPTS,
    playbackEventTimeoutMs = DEFAULT_PLAYBACK_EVENT_TIMEOUT_MS,
    ffmpegAvailable,
    loginHostGuard = assertLoginHostAllowed,
    // 平台注入的 CDP 媒体拦截（api.media.interceptor）：登记代理端口、把 loopback 地址换成拦截地址。
    // 没有时（测试、一次性注入）原生直放不可用，自动走本地 FFmpeg HLS。
    interceptor = null,
    now = Date.now
  } = {}) {
    if (!Number.isFinite(metadataTimeoutMs) || metadataTimeoutMs <= 0) {
      throw new TypeError("metadataTimeoutMs 必须是正数");
    }
    if (!Number.isSafeInteger(metadataAttempts) || metadataAttempts < 1) {
      throw new TypeError("metadataAttempts 必须是正整数");
    }
    if (!Number.isFinite(playbackEventTimeoutMs) || playbackEventTimeoutMs <= 0) {
      throw new TypeError("playbackEventTimeoutMs 必须是正数");
    }
    this.storage = storage;
    this.fetchImpl = fetchImpl;
    this.clientFactory = clientFactory ?? ((options) => new EmbyClient({ ...options, fetchImpl: this.fetchImpl, resourceLimit }));
    const customLocalFactory = localHlsSessionFactory ?? ffmpegSessionFactory;
    this.localHlsSessionFactory = customLocalFactory ?? ((options) => new LocalHlsSession(options));
    this.subtitleWindowImpl = subtitleWindowImpl;
    this.ffmpegAvailable = typeof ffmpegAvailable === "boolean"
      ? ffmpegAvailable
      : (typeof customLocalFactory === "function" || Boolean(resolveFfmpegPath()));
    // Emby 本地媒体代理：远端与本地 HLS 在 CSP 允许的宿主直连 loopback；
    // 原生直放经 CDP 媒体拦截持续 Range 播放，避开主文档 CSP 与 RPC 分片通道。
    // lazy start（首次代理播放时启动）；传 hlsProxyFactory: null 可整体关闭（测试用）。
    this.hlsProxy = hlsProxyFactory === null
      ? null
      : (hlsProxyFactory ?? ((options) => new HlsProxy(options)))({
          upstream: (args) => this.#mediaUpstream(args),
          randomUUIDImpl,
          registerInterceptPort: interceptor?.register ?? null
        });
    this.interceptor = interceptor;
    this.randomUUIDImpl = randomUUIDImpl;
    this.logger = logger;
    this.config = null;
    this.serverState = null;
    this.token = null;
    this.client = null;
    this.loaded = false;
    this.loading = null;
    this.playbacks = new Map();
    this.stoppingPlaybacks = new Map();
    this.itemPositions = new Map();
    this.metadataTimeoutMs = metadataTimeoutMs;
    this.metadataAttempts = metadataAttempts;
    this.playbackEventTimeoutMs = playbackEventTimeoutMs;
    this.loginHostGuard = loginHostGuard;
    this.now = now;
    this.homeCache = null;
    this.homeCacheKey = null;
    // 本账号签发给界面的封面地址（规范形式 → true，按插入顺序淘汰）。账号一变整体作废。
    this.imageGrants = { account: null, urls: new Map() };
  }

  async handleRpc(method, params = {}, context = {}) {
    const result = await this.#dispatchRpc(method, params, context);
    this.#recordIssuedResources(method, result);
    return result;
  }

  async #dispatchRpc(method, params, context) {
    const signal = context.signal;
    switch (method) {
      case "connection.status": return this.connectionStatus();
      case "auth.login": return this.login(params, { signal });
      case "auth.logout": return this.logout({ signal });
      case "servers.list": return this.listServers({ signal });
      case "servers.switch": return this.switchServer(params, { signal });
      case "servers.remove": return this.removeServer(params, { signal });
      case "home.get": return this.home({ signal, refresh: params?.refresh === true });
      case "library.get": return this.library(params, { signal });
      case "search": return this.search(params, { signal });
      case "series.get": return this.series(params, { signal, mediaTransport: context.mediaTransport });
      case "playback.open": return this.openPlayback(params, { signal, targetId: context.targetId, mediaTransport: context.mediaTransport });
      case "playback.progress": return this.progressPlayback(params, { signal });
      case "playback.stop": return this.stopPlayback(params, { signal });
      case "playback.hls.fetch": return this.fetchLocalHls(params, { signal, binary: context.binaryResponse === true });
      case "playback.fallback": return this.fallbackToLocalHls(params, { signal });
      case "playback.subtitle.load": return this.loadSubtitle(params, { signal });
      case "playback.subtitle.select": return this.selectSubtitle(params, { signal });
      case "resource.load": return this.loadResource(params, { signal, binary: context.binaryResponse === true, targetId: context.targetId });
      default: throw new EmbyError("METHOD_NOT_FOUND", `不支持的 Emby RPC 方法：${method}`);
    }
  }

  async connectionStatus() {
    await this.#loadStoredSession();
    return this.#statusDto();
  }

  async login(params, { signal } = {}) {
    const baseUrl = normalizeServerUrl(requiredString(params, "baseUrl", "请输入 Emby 服务器地址"));
    const username = requiredString(params, "username", "请输入 Emby 用户名");
    const password = requiredString(params, "password", "请输入 Emby 密码");
    // SSRF 收口：这是唯一由渲染层直接决定 baseUrl 的网络入口，登录前先确认主机不是
    // 回环 / 链路本地 / 云元数据地址（仍允许自建 Emby 常驻的 LAN 私网）。
    await this.loginHostGuard(baseUrl);
    await this.#loadStoredSession();
    const deviceId = this.storage.createDeviceId(this.config ?? this.serverState?.servers?.[0]);
    const anonymousClient = this.clientFactory({ baseUrl, deviceId, token: null });
    let authenticated;
    try {
      authenticated = await anonymousClient.authenticate(username, password, { signal });
    } finally {
      // 匿名 client 的 keep-alive 连接池登录后即无用，立即释放（无论成败）。
      anonymousClient.close?.();
    }
    const accessToken = authenticated?.AccessToken;
    const serverId = authenticated?.ServerId;
    const userId = authenticated?.User?.Id;
    if (!accessToken || !serverId || !userId) {
      throw new EmbyError("INVALID_RESPONSE", "Emby 登录响应缺少 ServerId、UserId 或 AccessToken");
    }

    const config = { baseUrl, serverId, userId, username, deviceId };
    const key = embyServerKey(config);
    if (this.serverState?.activeServerKey && this.serverState.activeServerKey !== key) {
      await this.#stopAllBestEffort({ signal });
    }
    // 凭证写入、配置提交与失败回滚在同一把跨进程锁里：另一个进程对同一账号的登录 / 移除 / 401 清理
    // 不会插在中间，回滚也只会恢复到锁内读到的那一代。
    this.serverState = await this.#withStorageLock(async (transaction) => {
      const previousToken = await this.storage.readToken(serverId, userId);
      await this.storage.saveToken(serverId, userId, accessToken);
      try {
        const current = await transaction.loadState();
        const servers = [...(current?.servers ?? [])];
        const existingIndex = servers.findIndex((entry) => embyServerKey(entry) === key);
        if (existingIndex >= 0) servers[existingIndex] = config;
        else servers.push(config);
        return await transaction.saveState({ activeServerKey: key, servers });
      } catch (error) {
        if (previousToken) await this.storage.saveToken(serverId, userId, previousToken).catch(() => {});
        else await this.storage.deleteToken(serverId, userId).catch(() => {});
        throw error;
      }
    });
    this.config = config;
    this.token = accessToken;
    this.client?.close?.();
    this.client = this.clientFactory({ baseUrl, deviceId, token: accessToken });
    this.itemPositions.clear();
    this.homeCache = null;
    this.homeCacheKey = null;
    this.loaded = true;
    this.#log("info", "Emby 登录成功", { baseUrl, username });
    return this.#statusDto();
  }

  async logout({ signal } = {}) {
    await this.#loadStoredSession();
    await this.#stopAllBestEffort({ signal });
    const config = this.config;
    if (config) {
      // 只删本进程在用的这一代凭证：另一个进程刚为同一账号重新登录得到的新凭证不受影响。
      await this.#deleteTokenGeneration(config, this.token);
      // 内存态与磁盘缓存都清空：登出后不应在盘上残留私有库标题/缩略图。
      await this.storage.clearHomeCache?.(config.serverId, config.userId).catch(() => {});
    }
    this.token = null;
    this.client?.close?.();
    this.client = null;
    this.itemPositions.clear();
    this.homeCache = null;
    this.homeCacheKey = null;
    return this.#statusDto();
  }

  async listServers({ signal } = {}) {
    await this.#loadStoredSession();
    // 服务器列表可能被另一个进程改过（共用 emby.json）：列表以磁盘为准；「当前服务器」以本进程实际加载的连接为准。
    if (typeof this.storage.loadState === "function") {
      const latest = await this.storage.loadState().catch(() => null);
      if (latest) await this.#reconcileLocalServer(latest, { signal });
    }
    const localKey = this.config ? embyServerKey(this.config) : null;
    const servers = await Promise.all((this.serverState?.servers ?? []).map(async (config) => {
      const key = embyServerKey(config);
      const hasToken = key === localKey
        ? Boolean(this.token)
        : Boolean(await this.storage.readToken(config.serverId, config.userId));
      return {
        key,
        baseUrl: config.baseUrl,
        username: config.username,
        serverId: config.serverId,
        userId: config.userId,
        active: key === localKey,
        connected: hasToken
      };
    }));
    return { servers };
  }

  async switchServer(params, { signal } = {}) {
    const key = requiredString(params, "serverKey", "缺少要切换的 Emby 服务器");
    await this.#loadStoredSession();
    if (typeof this.storage.loadState === "function") {
      const latest = await this.storage.loadState().catch(() => null);
      if (latest) this.serverState = { ...latest, activeServerKey: this.serverState?.activeServerKey ?? latest.activeServerKey };
    }
    const config = this.serverState?.servers?.find((entry) => embyServerKey(entry) === key);
    if (!config) throw new EmbyError("SERVER_NOT_FOUND", "保存的 Emby 服务器不存在");
    // 只有本进程确实已经连着这台（同一份配置、有 client）才跳过；本地连接缺失或配置变了都重建。
    const alreadyConnected = this.config && this.client && this.token
      && embyServerKey(this.config) === key
      && this.config.baseUrl === config.baseUrl
      && this.config.deviceId === config.deviceId;
    if (!alreadyConnected) {
      if (this.config && embyServerKey(this.config) !== key) await this.#stopAllBestEffort({ signal });
      this.serverState = await this.#updateServerState((current) => {
        if (!current?.servers?.some((entry) => embyServerKey(entry) === key)) {
          throw new EmbyError("SERVER_NOT_FOUND", "保存的 Emby 服务器不存在");
        }
        return { ...current, activeServerKey: key };
      });
      await this.#connectLocal(this.serverState.servers.find((entry) => embyServerKey(entry) === key) ?? config);
    }
    return this.#statusDto();
  }

  // 用磁盘上的最新列表校正本进程的连接：本地没有连接时采用磁盘上的活动服务器（与启动时一致）；
  // 本地连着的服务器已被别的进程移除或改了地址时，停掉它的播放并按磁盘重建。
  async #reconcileLocalServer(latest, { signal } = {}) {
    const localKey = this.config ? embyServerKey(this.config) : null;
    const onDisk = localKey ? latest.servers.find((entry) => embyServerKey(entry) === localKey) : null;
    if (this.config && onDisk && onDisk.baseUrl === this.config.baseUrl && onDisk.deviceId === this.config.deviceId) {
      this.serverState = { ...latest, activeServerKey: localKey };
      return;
    }
    if (this.config && this.playbacks.size > 0) await this.#stopAllBestEffort({ signal });
    const adopt = onDisk
      ?? latest.servers.find((entry) => embyServerKey(entry) === latest.activeServerKey)
      ?? null;
    this.serverState = { ...latest, activeServerKey: adopt ? embyServerKey(adopt) : null };
    await this.#connectLocal(adopt);
  }

  async #connectLocal(config) {
    this.config = config ?? null;
    this.token = config ? await this.storage.readToken(config.serverId, config.userId) : null;
    this.client?.close?.();
    this.client = config && this.token
      ? this.clientFactory({ baseUrl: config.baseUrl, deviceId: config.deviceId, token: this.token })
      : null;
    this.itemPositions.clear();
  }

  async removeServer(params, { signal } = {}) {
    const key = requiredString(params, "serverKey", "缺少要移除的 Emby 服务器");
    await this.#loadStoredSession();
    const removed = this.serverState?.servers?.find((entry) => embyServerKey(entry) === key);
    if (!removed) throw new EmbyError("SERVER_NOT_FOUND", "保存的 Emby 服务器不存在");
    if (key === this.serverState.activeServerKey) await this.#stopAllBestEffort({ signal });
    const previousActive = this.serverState.activeServerKey;
    // 移除配置与删除凭证在同一把锁里：释放锁之前别的进程不能为同一账号重新登录，
    // 之后的重新登录写入的新凭证也不会再被这里删掉。
    const written = await this.#withStorageLock(async (transaction) => {
      const current = await transaction.loadState();
      const servers = (current?.servers ?? []).filter((entry) => embyServerKey(entry) !== key);
      const activeServerKey = key === current?.activeServerKey || !servers.some((entry) => embyServerKey(entry) === current?.activeServerKey)
        ? (servers[0] ? embyServerKey(servers[0]) : null)
        : current.activeServerKey;
      const saved = await transaction.saveState({ activeServerKey, servers });
      await this.storage.deleteToken(removed.serverId, removed.userId);
      return saved;
    });
    // 本进程正在用的服务器没被移除时保持不变（磁盘上的活动服务器可能已被另一个进程切走）。
    const servers = written.servers;
    const activeServerKey = previousActive !== key && servers.some((entry) => embyServerKey(entry) === previousActive)
      ? previousActive
      : written.activeServerKey;
    this.serverState = { ...written, activeServerKey };
    this.config = activeServerKey
      ? servers.find((entry) => embyServerKey(entry) === activeServerKey) ?? null
      : null;
    this.token = this.config ? await this.storage.readToken(this.config.serverId, this.config.userId) : null;
    this.client?.close?.();
    this.client = this.config && this.token
      ? this.clientFactory({ baseUrl: this.config.baseUrl, deviceId: this.config.deviceId, token: this.token })
      : null;
    this.itemPositions.clear();
    // 与 logout 一致：被移除服务器的首页缓存（内存与磁盘）一并清掉，不在盘上残留私有库标题/缩略图。
    // 磁盘缓存同一时刻只存一个服务器的数据，按 serverId/userId 判断是不是被移除的这台。
    const removedCacheKey = `${removed.serverId}:${removed.userId}`;
    const ownsHomeCache = this.homeCacheKey === removedCacheKey
      || Boolean(await Promise.resolve(this.storage.loadHomeCache?.(removed.serverId, removed.userId)).catch(() => null));
    if (ownsHomeCache) {
      await Promise.resolve(this.storage.clearHomeCache?.(removed.serverId, removed.userId)).catch(() => {});
      if (this.homeCacheKey === removedCacheKey) {
        this.homeCache = null;
        this.homeCacheKey = null;
      }
    }
    return this.#statusDto();
  }

  async home({ signal, refresh = false } = {}) {
    return this.#withSession(async (client, config) => {
      const cached = await this.#loadHomeCache(config);
      const cacheAge = cached ? this.now() - cached.at : Infinity;
      if (!refresh && cached && cacheAge <= HOME_CACHE_MAX_AGE_MS) {
        const result = {
          ...cached.data,
          cacheStatus: cacheAge < HOME_CACHE_FRESH_MS ? "fresh" : "stale"
        };
        this.#rememberPositions([...result.resume, ...result.latest]);
        return result;
      }

      const operations = [
        ["views", "加载 Emby 媒体库", (requestSignal) => client.getViews(config.userId, { signal: requestSignal })],
        ["resume", "加载 Emby 继续观看", (requestSignal) => client.getResume(config.userId, { limit: 5, signal: requestSignal })],
        ["latest", "加载 Emby 最近添加", (requestSignal) => client.getLatest(config.userId, { limit: 12, signal: requestSignal })]
      ];
      const settled = await Promise.allSettled(operations.map(([, label, operation]) => (
        this.#metadataRequest(label, operation, { signal })
      )));
      const unauthorized = settled.find((entry) => entry.status === "rejected" && entry.reason?.code === "UNAUTHORIZED");
      if (unauthorized) throw unauthorized.reason;

      const responses = Object.fromEntries(operations.map(([name], index) => [name, settled[index]]));
      const contentSucceeded = responses.resume.status === "fulfilled" || responses.latest.status === "fulfilled";
      if (!contentSucceeded && !cached) throw responses.resume.reason ?? responses.latest.reason;
      const result = {
        views: responses.views.status === "fulfilled"
          ? asItems(responses.views.value).map((item) => mapEmbyItem(item, client))
          : (cached?.data.views ?? []),
        resume: responses.resume.status === "fulfilled"
          ? asItems(responses.resume.value).map((item) => mapEmbyItem(item, client))
          : (cached?.data.resume ?? []),
        latest: responses.latest.status === "fulfilled"
          ? asItems(responses.latest.value).map((item) => mapEmbyItem(item, client))
          : (cached?.data.latest ?? [])
      };
      if (responses.resume.status === "fulfilled" && responses.latest.status === "fulfilled") {
        await this.#saveHomeCache(config, result);
      }
      this.#rememberPositions([...result.resume, ...result.latest]);
      return result;
    });
  }

  async library(params, { signal } = {}) {
    const parentId = requiredString(params, "parentId", "缺少媒体库目录 ID");
    const startIndex = Math.max(0, Math.round(Number(params?.startIndex) || 0));
    const limit = Math.min(100, Math.max(1, Math.round(Number(params?.limit) || 60)));
    return this.#withSession(async (client, config) => {
      const response = await this.#metadataRequest(
        "加载 Emby 媒体库分类",
        (requestSignal) => client.getLibraryItems(config.userId, parentId, { startIndex, limit, signal: requestSignal }),
        { signal }
      );
      const items = asItems(response).map((item) => mapEmbyItem(item, client));
      this.#rememberPositions(items);
      const totalRecordCount = Math.max(items.length + startIndex, Number(response?.TotalRecordCount) || 0);
      return { parentId, startIndex, totalRecordCount, items };
    });
  }

  async search(params, { signal } = {}) {
    const query = String(params?.query ?? params?.term ?? "").trim();
    if (query.length < 2) return { items: [] };
    return this.#withSession(async (client, config) => {
      const response = await this.#metadataRequest(
        "搜索 Emby 媒体库",
        (requestSignal) => client.search(config.userId, query, { limit: 30, signal: requestSignal }),
        { signal }
      );
      const items = asItems(response).map((item) => mapEmbyItem(item, client));
      this.#rememberPositions(items);
      return { items };
    });
  }

  async series(params, { signal, mediaTransport } = {}) {
    const seriesId = requiredString(params, "seriesId", "缺少剧集 ID");
    return this.#withSession(async (client, config) => {
      const { seasons, selectedSeasonId, episodesResponse } = await this.#metadataRequest(
        "加载 Emby 剧集",
        async (requestSignal) => {
          const seasonsResponse = await client.getSeasons(seriesId, config.userId, { signal: requestSignal });
          const seasons = asItems(seasonsResponse).map((item) => mapSeason(item, client));
          const requestedSeason = params?.seasonId ? String(params.seasonId) : null;
          const selectedSeasonId = seasons.some((season) => season.id === requestedSeason)
            ? requestedSeason
            : (seasons[0]?.id ?? null);
          const episodesResponse = selectedSeasonId
            ? await client.getEpisodes(seriesId, config.userId, { seasonId: selectedSeasonId, signal: requestSignal })
            : { Items: [] };
          return { seasons, selectedSeasonId, episodesResponse };
        },
        { signal }
      );
      const episodes = asItems(episodesResponse).map((item) => mapEmbyItem(item, client));
      this.#rememberPositions(episodes);
      // 枚举可选源：对代表集（本季第一集）调一次 PlaybackInfo。列表接口只返回单源，
      // 只有 PlaybackInfo 才带全部版本。失败/单源时返回空数组，前端不显示选源控件。
      let sourceOptions = [];
      const representativeEpisode = episodes[0];
      if (representativeEpisode?.id) {
        try {
          const playbackInfo = await client.getPlaybackInfo(representativeEpisode.id, config.userId, { signal });
          sourceOptions = mapMediaSourceOptions(playbackInfo?.MediaSources, {
            localFfmpegAvailable: this.ffmpegAvailable,
            capabilities: params?.clientCapabilities ?? null,
            mediaTransport: mediaTransport ?? (this.interceptor ? "intercept" : undefined)
          });
        } catch (error) {
          this.#log("warn", "枚举 Emby 媒体源失败", { message: error?.message });
        }
      }
      return {
        seriesId,
        seasons,
        selectedSeasonId,
        episodes,
        sourceOptions
      };
    });
  }

  async openPlayback(params, { signal, targetId, mediaTransport } = {}) {
    const itemId = requiredString(params, "itemId", "缺少播放项目 ID");
    const startPositionTicks = params?.startPositionTicks === undefined
      ? (params?.startPositionSeconds === undefined
        ? (this.itemPositions.get(itemId) ?? 0)
        : secondsToTicks(params.startPositionSeconds))
      : Math.max(0, Math.round(Number(params.startPositionTicks) || 0));
    return this.#withSession(async (client, config) => {
      const playbackInfo = await client.getPlaybackInfo(itemId, config.userId, { startTimeTicks: startPositionTicks, signal });
      const mediaSources = Array.isArray(playbackInfo?.MediaSources) ? playbackInfo.MediaSources : [];
      const preferredSourceKey = typeof params?.preferredSourceKey === "string" && params.preferredSourceKey.length > 0
        ? params.preferredSourceKey
        : null;
      const capabilities = params?.clientCapabilities && typeof params.clientCapabilities === "object"
        ? params.clientCapabilities
        : null;
      const effectiveMediaTransport = mediaTransport === "intercept" ? "intercept" : null;

      // 优先尊重用户偏好；默认在 1080p+ 档内按真实播放成本选源（直放 / 服务端 HLS 优于本机转码）。
      const picked = pickMediaSource(mediaSources, {
        preferredSourceKey,
        localFfmpegAvailable: this.ffmpegAvailable,
        capabilities,
        mediaTransport: effectiveMediaTransport
      });
      const mediaSource = picked.mediaSource;
      const selectedMode = mediaSourcePlaybackMode(mediaSource, {
        capabilities,
        mediaTransport: effectiveMediaTransport
      });
      if (!selectedMode) throw new EmbyError("NOT_PLAYABLE", "Emby 未返回可播放的媒体源");
      const mediaSourceId = mediaSource?.Id;
      const playSessionId = playbackInfo?.PlaySessionId;
      if (!mediaSourceId || !playSessionId) {
        throw new EmbyError("NOT_PLAYABLE", "Emby 未返回可播放的媒体源");
      }

      const playbackId = this.randomUUIDImpl();
      const subtitles = mapSubtitleStreams(mediaSource);
      const preferredSubtitle = preferredSubtitleIndexFromPreference(subtitles, params?.subtitlePreference);
      const selectedSubtitleStreamIndex = preferredSubtitle !== undefined
        ? preferredSubtitle
        : defaultSubtitleIndex(mediaSource, subtitles);
      const selectedSubtitle = subtitles.find((subtitle) => subtitle.index === selectedSubtitleStreamIndex) ?? null;
      const subtitleMode = selectedSubtitle?.mode ?? "off";
      let baseStreamMode = selectedMode;
      let streamMode = subtitleMode === "burn-in" && baseStreamMode !== "hls"
        ? "local-hls"
        : baseStreamMode;
      if (streamMode === "local-hls" && !this.ffmpegAvailable) {
        throw new EmbyError("FFMPEG_UNAVAILABLE", "此片源需要系统 FFmpeg；请选择兼容片源或安装 FFmpeg");
      }
      // 显式选择高分片源（如 4K 芯片）时放行原分辨率转码；默认走 1080p 流畅上限。
      const transcodeMaxHeight = (picked.explicit && mediaSourceResolutionRank(mediaSource) > DEFAULT_TRANSCODE_MAX_HEIGHT)
        ? null
        : DEFAULT_TRANSCODE_MAX_HEIGHT;

      const session = {
        playbackId,
        targetId,
        itemId,
        userId: config.userId,
        mediaSourceId,
        playSessionId,
        startTimeTicks: startPositionTicks,
        positionTicks: startPositionTicks,
        isPaused: false,
        isMuted: false,
        volumeLevel: 100,
        playMethod: selectedMode === "hls" ? "Transcode" : "DirectStream",
        baseStreamMode,
        streamMode,
        mediaTransport: mediaTransport ?? null,
        transcodeMaxHeight,
        localHlsSession: null,
        hlsProxySession: null,
        startedAbortController: new AbortController(),
        directResolvedUrl: null,
        directStreamUrl: null,
        directStreamGeneration: 0,
        directRefreshPromise: null,
        mediaSource,
        subtitles,
        subtitleSources: new Map(
          (mediaSource.MediaStreams ?? [])
            .filter((stream) => String(stream?.Type ?? "").toLowerCase() === "subtitle")
            .map((stream) => [Number(stream.Index), stream])
        ),
        subtitleStreamIndex: selectedSubtitleStreamIndex,
        subtitleMode,
        subtitleData: null,
        readRange: null,
        openRangeStream: null,
        durationSeconds: Number.isFinite(Number(mediaSource?.RunTimeTicks))
          ? Number(mediaSource.RunTimeTicks) / 10_000_000
          : null
      };

      // 停旧会话与新会话资源准备并行启动，注册新会话前再 await，首帧少一个串行 RTT。
      const stopOldSessions = this.#stopSessionsForTarget(client, targetId, { signal });
      if (selectedMode !== "hls") {
        session.directStreamUrl = sanitizeDirectStreamUrl(client.baseUrl, mediaSource.DirectStreamUrl);
        this.#attachRangeReaders(client, session);
        if (needsLocalSubtitleFile(selectedSubtitle)) {
          session.subtitleData = await this.#loadBurnInSubtitle(client, session, selectedSubtitle, signal);
        }
      }

      let directMediaUrl = null;
      let hlsUrl = null;
      let hlsProxyUrl = null;
      try {
        if (session.streamMode === "direct-mp4") {
          const mediaProxySession = await this.#registerMediaProxySession(client, session.directStreamUrl);
          directMediaUrl = mediaProxySession
            ? (this.interceptor?.toUrl(mediaProxySession.urlFor(session.directStreamUrl)) ?? null)
            : null;
          if (directMediaUrl) {
            session.hlsProxySession = mediaProxySession;
          } else {
            if (mediaProxySession) this.hlsProxy.unregister(mediaProxySession.secret);
            if (!this.ffmpegAvailable) {
              throw new EmbyError("FFMPEG_UNAVAILABLE", "原生直放通道不可用且未安装系统 FFmpeg");
            }
            session.baseStreamMode = "local-hls";
            session.streamMode = "local-hls";
          }
        }
        if (session.streamMode === "local-hls") {
          session.localHlsSession = this.#createLocalHlsSession(session, selectedSubtitle);
          hlsUrl = localHlsPlaylistUrl(playbackId);
          const localProxySession = await this.#registerLocalHlsProxySession(session.localHlsSession);
          if (localProxySession) {
            session.hlsProxySession = localProxySession;
            hlsProxyUrl = localProxySession.urlFor("index.m3u8");
          }
        } else if (session.streamMode === "hls") {
          hlsUrl = client.hlsUrl(itemId, session);
          const remoteProxySession = await this.#registerMediaProxySession(client, hlsUrl);
          if (remoteProxySession) {
            session.hlsProxySession = remoteProxySession;
            hlsProxyUrl = remoteProxySession.urlFor(hlsUrl);
          }
        }
        await stopOldSessions;
        signal?.throwIfAborted();
      } catch (error) {
        session.subtitleLoader?.dispose();
        session.subtitleFullLoader?.dispose();
        session.localHlsSession?.destroy();
        this.#releaseHlsProxySession(session);
        if (selectedMode === "hls") await client.stopActiveEncoding(playSessionId).catch(() => {});
        throw error;
      }

      this.playbacks.set(playbackId, session);
      // Started 只是服务端续播遥测，后台异步发送，绝不阻塞首帧起播。
      void this.#reportPlaybackStartedBestEffort(client, session, {
        signal: session.startedAbortController.signal
      }).catch(() => {});

      const result = {
        playbackId,
        itemId,
        mediaSourceId,
        playSessionId,
        streamMode: session.streamMode,
        startPositionTicks,
        subtitles,
        selectedSubtitleIndex: selectedSubtitleStreamIndex,
        subtitleMode,
        qualityLabel: formatQualityLabel(mediaSource, session.streamMode, session.transcodeMaxHeight),
        sourceKey: mediaSourceId
          ? computeSourceKey(mediaSource, mediaSources.indexOf(mediaSource))
          : null
      };
      if (directMediaUrl) result.directMediaUrl = directMediaUrl;
      if (hlsUrl) result.hlsUrl = hlsUrl;
      if (hlsProxyUrl) result.hlsProxyUrl = hlsProxyUrl;
      return result;
    });
  }

  async loadSubtitle(params, { signal } = {}) {
    const session = this.#playback(params);
    const subtitleStreamIndex = Number(params?.subtitleStreamIndex);
    const subtitle = session.subtitles.find((candidate) => candidate.index === subtitleStreamIndex);
    if (!subtitle) throw new EmbyError("INVALID_SUBTITLE_INDEX", "字幕轨道不存在");
    if (subtitle.mode !== "external-vtt") {
      throw new EmbyError("SUBTITLE_REQUIRES_BURN_IN", "该字幕必须通过视频转码显示");
    }
    signal?.throwIfAborted();
    return this.#withSession(async (client) => {
      const positionSeconds = Math.max(0, Number(params.positionTicks ?? session.positionTicks) || 0) / 10_000_000;
      const local = !subtitle.isExternal && session.readRange && this.ffmpegAvailable
        && typeof client.openDirectRangeStream === "function" && this.subtitleWindowImpl;
      session.subtitleLoader ??= new SubtitleLoader();
      session.subtitleFullLoader ??= new SubtitleLoader();
      const fullKey = `${session.mediaSourceId}:${subtitle.index}:full`;
      const fullReady = session.subtitleFullLoader.cache.has(fullKey);
      const key = `${session.mediaSourceId}:${subtitle.index}:${local && !fullReady ? Math.floor(positionSeconds / SUBTITLE_WINDOW_SECONDS) : "full"}`;
      return session.subtitleLoader.load(key, async (loadSignal) => {
        // 当前片段先显示；同时准备完整字幕。一旦完整结果可用，之后不再逐段请求媒体。
        const full = session.subtitleFullLoader.load(fullKey, (fullSignal) => this.#fetchSubtitle(client, session, subtitle, fullSignal));
        let result;
        if (local && !fullReady) {
          const controller = new AbortController();
          const abort = () => controller.abort(loadSignal.reason);
          loadSignal.addEventListener("abort", abort, { once: true });
          if (loadSignal.aborted) abort();
          // 前端已等到首帧出画才拉字幕；给服务端字幕接口 500ms 先手，超时即启动本地窗口提取。
          const window = delay(500, undefined, { signal: controller.signal }).then(() => this.subtitleWindowImpl({
            readRange: session.readRange, openRangeStream: session.openRangeStream,
            index: subtitle.index, positionSeconds, signal: controller.signal
          }));
          try {
            result = await Promise.any([window, full]);
          } catch (error) {
            if (loadSignal.aborted) throw error;
            throw error.errors?.at(-1) ?? error;
          } finally {
            loadSignal.removeEventListener("abort", abort);
            controller.abort();
          }
        } else result = await full;
        return { ...result, encoding: "utf8", contentType: "text/vtt", subtitleStreamIndex: subtitle.index };
      });
    });
  }

  async #fetchSubtitle(client, session, subtitle, signal) {
    const styledText = STYLED_SUBTITLE_CODECS.has(subtitle.codec);
    const standardUrl = client.subtitleUrl(session.itemId, session.mediaSourceId, subtitle.index, {
      format: styledText ? "ass" : "vtt",
      startPositionTicks: 0
    });
    const source = session.subtitleSources?.get(subtitle.index);
    const urls = [];
    if (subtitle.isExternal && source?.DeliveryUrl && (styledText || /\.vtt(?:\?|$)/i.test(source.DeliveryUrl))) {
      urls.push(new URL(source.DeliveryUrl, `${client.baseUrl}/`).href);
    }
    urls.push(standardUrl);
    let result = null;
    let lastError = null;
    for (const url of [...new Set(urls)]) {
      try {
        result = await client.loadResource(url, {
          signal,
          responseType: "bytes",
          resourceType: "subtitle",
          maxBytes: DEFAULT_SUBTITLE_LIMIT
        });
        break;
      } catch (error) {
        if (signal?.aborted || error?.code === "CANCELLED") throw error;
        lastError = error;
      }
    }
    if (!result) throw lastError;
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(result.bytes).replace(/^\uFEFF/, "");
    } catch (cause) {
      throw new EmbyError("INVALID_SUBTITLE_ENCODING", "Emby 字幕不是有效 UTF-8 文本", { cause });
    }
    if (styledText) text = assToWebVtt(text);
    if (!/^WEBVTT(?:[ \t][^\r\n]*)?(?:\r?\n|$)/.test(text)) {
      throw new EmbyError("INVALID_SUBTITLE_RESPONSE", "Emby 返回的字幕不是有效 WebVTT");
    }
    return { data: text };
  }

  async selectSubtitle(params, { signal } = {}) {
    const session = this.#playback(params);
    const requested = params?.subtitleStreamIndex;
    const subtitleStreamIndex = requested === null || requested === undefined
      ? null
      : Number(requested);
    const subtitle = subtitleStreamIndex === null
      ? null
      : session.subtitles.find((candidate) => candidate.index === subtitleStreamIndex);
    if (subtitleStreamIndex !== null && !subtitle) {
      throw new EmbyError("INVALID_SUBTITLE_INDEX", "字幕轨道不存在");
    }
    const previousMode = session.subtitleMode;
    const nextMode = subtitle?.mode ?? "off";
    const restartRequired = previousMode === "burn-in" || nextMode === "burn-in";
    const positionTicks = params?.positionTicks === undefined
      ? session.positionTicks
      : Math.max(0, Math.round(Number(params.positionTicks) || 0));

    if (!restartRequired) {
      if (subtitleStreamIndex === null) {
        session.subtitleLoader?.cancel();
        session.subtitleFullLoader?.cancel();
      }
      session.subtitleStreamIndex = subtitleStreamIndex;
      session.subtitleMode = nextMode;
      session.positionTicks = positionTicks;
      return this.#subtitleSelectionDto(session, false);
    }

    return this.#withSession(async (client) => {
      let nextStreamMode = nextMode === "burn-in" && session.baseStreamMode !== "hls"
        ? "local-hls"
        : session.baseStreamMode;
      let replacement = null;
      let replacementProxy = null;
      let replacementDirectMediaUrl = null;
      let replacementHls = null;
      let subtitleData = null;

      if (nextStreamMode === "direct-mp4") {
        const mediaProxySession = await this.#registerMediaProxySession(client, session.directStreamUrl);
        replacementDirectMediaUrl = mediaProxySession
          ? (this.interceptor?.toUrl(mediaProxySession.urlFor(session.directStreamUrl)) ?? null)
          : null;
        if (replacementDirectMediaUrl) {
          replacementProxy = mediaProxySession;
        } else {
          if (mediaProxySession) this.hlsProxy.unregister(mediaProxySession.secret);
          nextStreamMode = "local-hls";
        }
      }

      if (nextStreamMode === "local-hls") {
        if (!this.ffmpegAvailable) {
          throw new EmbyError("FFMPEG_UNAVAILABLE", "此字幕需要系统 FFmpeg 烧录；请关闭字幕或安装 FFmpeg");
        }
        subtitleData = needsLocalSubtitleFile(subtitle)
          ? await this.#loadBurnInSubtitle(client, session, subtitle, signal)
          : null;
        const candidate = {
          ...session,
          streamMode: nextStreamMode,
          startTimeTicks: positionTicks,
          positionTicks,
          subtitleData
        };
        const warmReplacement = async ({ preferChunkedRange = false } = {}) => {
          const next = this.#createLocalHlsSession(candidate, subtitle, { preferChunkedRange });
          try {
            await next.warm({ startTimeSeconds: positionTicks / 10_000_000, signal });
            return next;
          } catch (error) {
            next.destroy();
            throw error;
          }
        };
        try {
          replacement = await warmReplacement();
        } catch (error) {
          // 切换本机烧录字幕时，旧 FFmpeg 会保留到新流就绪。少数 CDN 会拒绝两条
          // 长 Range 流重复读取 MKV 尾部，并把它误报成签名过期；有限分块 Range
          // 不依赖第二条长连接，且仍保持“新流成功后再替换旧流”的事务语义。
          if (
            error?.code !== "DIRECT_URL_EXPIRED"
            || typeof session.openRangeStream !== "function"
            || typeof session.readRange !== "function"
          ) throw error;
          this.#log("warn", "Emby 持续媒体流被 CDN 拒绝，改用分块 Range 初始化字幕流", {
            mediaSourceId: session.mediaSourceId
          });
          try {
            replacement = await warmReplacement({ preferChunkedRange: true });
          } catch (retryError) {
            if (retryError?.code !== "DIRECT_URL_EXPIRED") throw retryError;
            this.#log("warn", "CDN 拒绝新旧媒体流共存，停止旧流后重试字幕流初始化", {
              mediaSourceId: session.mediaSourceId
            });
            session.localHlsSession?.destroy();
            session.localHlsSession = null;
            replacement = await warmReplacement({ preferChunkedRange: true });
          }
        }
        replacementProxy = await this.#registerLocalHlsProxySession(replacement);
      } else if (nextStreamMode === "hls") {
        replacementHls = await this.#prepareHlsSubtitleSelection(
          client,
          session,
          subtitleStreamIndex,
          nextMode,
          positionTicks,
          signal
        );
      }

      const previousLocal = session.localHlsSession;
      const previousHls = session.streamMode === "hls" ? { ...session } : null;
      const previousProxy = session.hlsProxySession;
      session.localHlsSession = replacement;
      if (replacementProxy || nextStreamMode !== "hls") {
        session.hlsProxySession = replacementProxy;
      }
      session.streamMode = nextStreamMode;
      session.playMethod = nextStreamMode === "hls" ? "Transcode" : "DirectStream";
      if (replacementHls) {
        session.mediaSource = replacementHls.mediaSource;
        session.mediaSourceId = replacementHls.mediaSourceId;
        session.playSessionId = replacementHls.playSessionId;
        session.durationSeconds = replacementHls.durationSeconds;
        session.subtitleSources = replacementHls.subtitleSources;
      }
      session.subtitleStreamIndex = subtitleStreamIndex;
      session.subtitleMode = nextMode;
      session.subtitleData = subtitleData;
      session.positionTicks = positionTicks;
      session.startTimeTicks = positionTicks;
      previousLocal?.destroy();
      if (previousProxy && previousProxy !== session.hlsProxySession) {
        this.hlsProxy?.unregister(previousProxy.secret);
      }
      if (previousHls) {
        const cleanup = await Promise.allSettled([
          client.reportPlaybackStopped(previousHls, { signal }),
          client.stopActiveEncoding(previousHls.playSessionId, { signal })
        ]);
        const failures = cleanup.filter((result) => result.status === "rejected");
        if (failures.length > 0) {
          this.#log("warn", "切换字幕后清理旧 Emby HLS 会话失败", {
            count: failures.length,
            playSessionId: previousHls.playSessionId
          });
        }
      }
      return this.#subtitleSelectionDto(session, true, client, replacementDirectMediaUrl);
    });
  }

  // binary：宿主能直接传二进制（Paseo 插件的顶层 Uint8Array RPC）时原样交出字节，不做 base64。
  async fetchLocalHls(params, { signal, binary = false } = {}) {
    const session = this.#playback(params);
    if (session.streamMode !== "local-hls" || !session.localHlsSession) {
      throw new EmbyError("PLAYBACK_MODE_MISMATCH", "当前播放会话不是本地 HLS 模式");
    }
    const resource = requiredString(params, "resource", "缺少本地 HLS 资源名");
    const loaded = await session.localHlsSession.readResource(resource, { signal });
    if (loaded.encoding === "utf8") {
      return { data: loaded.text, encoding: "utf8", contentType: loaded.contentType };
    }
    if (binary) return { data: toUint8Array(loaded.bytes), encoding: "binary", contentType: loaded.contentType };
    return {
      data: Buffer.from(loaded.bytes).toString("base64"),
      encoding: "base64",
      contentType: loaded.contentType
    };
  }

  async fallbackToLocalHls(params, { signal } = {}) {
    signal?.throwIfAborted();
    const session = this.#playback(params);
    if (params?.positionTicks !== undefined) {
      session.positionTicks = Math.max(0, Math.round(Number(params.positionTicks) || 0));
      session.startTimeTicks = session.positionTicks;
    } else if (params?.positionSeconds !== undefined) {
      session.positionTicks = secondsToTicks(params.positionSeconds);
      session.startTimeTicks = session.positionTicks;
    }
    if (session.streamMode === "local-hls" && session.localHlsSession) {
      return {
        playbackId: session.playbackId,
        streamMode: "local-hls",
        hlsUrl: localHlsPlaylistUrl(session.playbackId),
        ...(session.hlsProxySession ? { hlsProxyUrl: session.hlsProxySession.urlFor("index.m3u8") } : {}),
        startPositionTicks: session.positionTicks,
        qualityLabel: formatQualityLabel(session.mediaSource, "local-hls", session.transcodeMaxHeight)
      };
    }
    if (session.streamMode !== "direct-mp4") {
      throw new EmbyError("PLAYBACK_MODE_MISMATCH", "当前播放会话不支持降级到本地 HLS");
    }
    if (!this.ffmpegAvailable) {
      throw new EmbyError("FFMPEG_UNAVAILABLE", "原生直放失败且未安装系统 FFmpeg");
    }
    const selectedSubtitle = session.subtitles.find((subtitle) => subtitle.index === session.subtitleStreamIndex) ?? null;
    const localSession = this.#createLocalHlsSession(session, selectedSubtitle);
    let localProxySession = null;
    try {
      localProxySession = await this.#registerLocalHlsProxySession(localSession);
      signal?.throwIfAborted();
    } catch (error) {
      localSession.destroy();
      if (localProxySession?.secret) this.hlsProxy?.unregister(localProxySession.secret);
      throw error;
    }
    this.#releaseHlsProxySession(session);
    session.localHlsSession = localSession;
    session.hlsProxySession = localProxySession;
    session.streamMode = "local-hls";
    session.baseStreamMode = "local-hls";
    return {
      playbackId: session.playbackId,
      streamMode: "local-hls",
      hlsUrl: localHlsPlaylistUrl(session.playbackId),
      ...(localProxySession ? { hlsProxyUrl: localProxySession.urlFor("index.m3u8") } : {}),
      startPositionTicks: session.positionTicks,
      qualityLabel: formatQualityLabel(session.mediaSource, "local-hls", session.transcodeMaxHeight)
    };
  }

  async progressPlayback(params, { signal } = {}) {
    const playbackId = requiredString(params, "playbackId", "缺少 Playback ID");
    const session = this.playbacks.get(playbackId);
    if (!session) throw new EmbyError("PLAYBACK_NOT_FOUND", "播放会话不存在或已经结束");
    // 已经进入停止流程的会话不再上报进度：progress 与 stop 不串行化，
    // 迟到的 progress 若在 Stopped 之后到达服务端，会把停止位置覆盖/复活。
    if (session.stopped || this.stoppingPlaybacks.has(playbackId)) {
      return { playbackId, positionTicks: session.positionTicks, stopped: true };
    }
    if (params.positionTicks !== undefined) session.positionTicks = Math.max(0, Math.round(Number(params.positionTicks) || 0));
    else if (params.positionSeconds !== undefined) session.positionTicks = secondsToTicks(params.positionSeconds);
    if (params.isPaused !== undefined) session.isPaused = Boolean(params.isPaused);
    if (params.isMuted !== undefined) session.isMuted = Boolean(params.isMuted);
    if (params.volumeLevel !== undefined) session.volumeLevel = Number(params.volumeLevel);
    session.eventName = playbackEventName(params.event, session.isPaused);
    return this.#withSession(async (client) => {
      if (session.stopped) return { playbackId, positionTicks: session.positionTicks, stopped: true };
      await client.reportPlaybackProgress(session, { signal });
      return { playbackId, positionTicks: session.positionTicks };
    });
  }

  async stopPlayback(params, { signal } = {}) {
    const playbackId = requiredString(params, "playbackId", "缺少 Playback ID");
    const session = this.playbacks.get(playbackId);
    if (!session) return { playbackId, stopped: false };
    if (params.positionTicks !== undefined) session.positionTicks = Math.max(0, Math.round(Number(params.positionTicks) || 0));
    else if (params.positionSeconds !== undefined) session.positionTicks = secondsToTicks(params.positionSeconds);
    // 标记停止：从此刻起并发的 progress 请求都会被 progressPlayback 短路，
    // 不会有进度上报排在这次 Stopped 之后。
    session.stopped = true;
    await this.#withSession((client) => this.#stopOne(client, session, { signal }));
    return { playbackId, stopped: true };
  }

  async loadResource(params, { signal, binary = false, targetId } = {}) {
    const url = requiredString(params, "url", "缺少资源地址");
    const resourceType = params?.resourceType;
    if (resourceType !== "image" && resourceType !== "hls") {
      throw new EmbyError("UNSUPPORTED_RESOURCE_TYPE", "RPC 资源通道只允许加载图片或 HLS 媒体");
    }
    const wantsText = resourceType === "hls"
      && (params?.responseType === "text" || /\.m3u8(?:$|\?)/i.test(url));
    return this.#withSession(async (client, config) => {
      const grant = this.#authorizeResource(client, config, url, resourceType, targetId);
      const result = await client.loadResource(grant.url.href, {
        signal,
        responseType: wantsText ? "text" : "bytes",
        resourceType,
        authorize: grant.authorize,
        maxBytes: Math.min(DEFAULT_RESOURCE_LIMIT, Math.max(1, Number(params?.maxBytes) || DEFAULT_RESOURCE_LIMIT))
      });
      // 底层 client 不一定支持 authorize（测试替身、旧实现）：最终地址在这里再授权一次。
      if (result?.url) grant.authorize(result.url);
      assertResourceResponse(result, resourceType, wantsText);
      if (wantsText && grant.session) {
        // 清单引用的子清单、分片、初始化段、密钥登记到同一播放会话，哪怕不在 Videos/ 之下。
        for (const uri of hlsManifestUris(result.text)) this.#grantHls(client.baseUrl, grant.session, uri);
      }
      if (wantsText) return { data: result.text, encoding: "utf8", contentType: result.contentType, url: result.url };
      return binary
        ? { data: toUint8Array(result.bytes), encoding: "binary", contentType: result.contentType, url: result.url }
        : { data: Buffer.from(result.bytes).toString("base64"), encoding: "base64", contentType: result.contentType, url: result.url };
    });
  }

  async disposeTarget(targetId) {
    // 先同步记下这一代的播放，再等会话加载：等待期间同一 targetId 新打开的播放不在本次清理范围内。
    const sessions = [...this.playbacks.values()].filter((session) => session.targetId === targetId);
    await this.#loadStoredSession();
    if (!this.client) return;
    const results = await Promise.allSettled(
      sessions.map((session) => this.#stopOneWithRetry(this.client, session))
    );
    const failures = sessions.filter((_session, index) => results[index].status === "rejected");
    if (failures.length > 0) {
      this.#log("warn", "renderer 断开后仍有 Emby 播放会话未停止", { count: failures.length });
      // 重试耗尽：远端或许还显示 Playing，但本地不能留僵尸会话——#stopOne 失败路径
      // 不会从 playbacks 移除，本地一定回收。
      for (const session of failures) {
        session.startedAbortController?.abort();
        session.localHlsSession?.destroy();
        this.#releaseHlsProxySession(session);
        this.playbacks.delete(session.playbackId);
      }
    }
  }

  async dispose() {
    await this.#loadStoredSession();
    await this.#stopAllWithRetry();
    this.client?.close?.();
    await this.hlsProxy?.close?.();
  }

  async #loadHomeCache(config) {
    const key = `${config.serverId}:${config.userId}`;
    if (this.homeCacheKey === key) return this.homeCache;
    this.homeCacheKey = key;
    this.homeCache = null;
    if (typeof this.storage.loadHomeCache !== "function") return null;
    try {
      const snapshot = await this.storage.loadHomeCache(config.serverId, config.userId);
      if (snapshot && this.now() - snapshot.at <= HOME_CACHE_MAX_AGE_MS) this.homeCache = snapshot;
    } catch (error) {
      this.#log("warn", "读取 Emby 首页缓存失败", { code: error?.code, message: error?.message });
    }
    return this.homeCache;
  }

  async #saveHomeCache(config, data) {
    const snapshot = { at: this.now(), data };
    this.homeCacheKey = `${config.serverId}:${config.userId}`;
    this.homeCache = snapshot;
    if (typeof this.storage.saveHomeCache !== "function") return;
    try {
      await this.storage.saveHomeCache(config.serverId, config.userId, snapshot);
    } catch (error) {
      this.#log("warn", "保存 Emby 首页缓存失败", { code: error?.code, message: error?.message });
    }
  }

  async #loadStoredSession() {
    if (this.loaded) return;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      this.serverState = await this.#loadServerState();
      this.config = this.serverState?.activeServerKey
        ? this.serverState.servers.find((entry) => embyServerKey(entry) === this.serverState.activeServerKey) ?? null
        : null;
      if (this.config) {
        this.token = await this.storage.readToken(this.config.serverId, this.config.userId);
        if (this.token) {
          this.client = this.clientFactory({
            baseUrl: this.config.baseUrl,
            deviceId: this.config.deviceId,
            token: this.token
          });
        }
      }
      this.loaded = true;
    })();
    try {
      await this.loading;
    } finally {
      this.loading = null;
    }
  }

  async #loadServerState() {
    if (typeof this.storage.loadState === "function") {
      return await this.storage.loadState() ?? { version: 2, activeServerKey: null, servers: [] };
    }
    const config = await this.storage.loadConfig();
    return config
      ? { version: 2, activeServerKey: embyServerKey(config), servers: [config] }
      : { version: 2, activeServerKey: null, servers: [] };
  }

  // 改动服务器列表：存储支持 updateState 时在跨进程锁内基于磁盘上的最新状态修改，
  // 避免与另一个进程（Codex 注入版 / Paseo 插件）互相覆盖。
  async #updateServerState(mutator) {
    if (typeof this.storage.updateState === "function") return this.storage.updateState(mutator);
    return this.#saveServerState(await mutator(this.serverState));
  }

  async #saveServerState(state) {
    if (typeof this.storage.saveState === "function") return this.storage.saveState(state);
    const active = state?.servers?.find((entry) => embyServerKey(entry) === state.activeServerKey) ?? null;
    if (active) await this.storage.saveConfig(active);
    return {
      version: 2,
      activeServerKey: active ? embyServerKey(active) : null,
      servers: Array.isArray(state?.servers) ? state.servers : []
    };
  }

  #accountKey(config) {
    return config ? `${config.baseUrl}\n${config.serverId}\n${config.userId}` : null;
  }

  #imageGrantsFor(config) {
    const account = this.#accountKey(config);
    if (this.imageGrants.account !== account) this.imageGrants = { account, urls: new Map() };
    return this.imageGrants.urls;
  }

  // 结果里交给界面的封面按账号登记；远端 HLS 播放的主清单登记到对应播放会话。
  #recordIssuedResources(method, result) {
    if (!result || typeof result !== "object" || method === "resource.load") return;
    const config = this.config;
    const baseUrl = config?.baseUrl;
    if (!baseUrl) return;
    const images = [];
    collectIssuedImages(result, images);
    if (images.length > 0) {
      const grants = this.#imageGrantsFor(config);
      for (const image of images) {
        const url = canonicalOrNull(baseUrl, image);
        if (!url || !imageRouteItem(baseUrl, url)) continue;
        grants.delete(url.href);
        grants.set(url.href, true);
      }
      while (grants.size > MAX_IMAGE_GRANTS) grants.delete(grants.keys().next().value);
    }
    if (typeof result.playbackId === "string" && typeof result.hlsUrl === "string") {
      const session = this.playbacks.get(result.playbackId);
      if (session?.streamMode === "hls") this.#grantHls(baseUrl, session, result.hlsUrl);
    }
  }

  #grantHls(baseUrl, session, input) {
    const url = canonicalOrNull(baseUrl, input);
    if (!url) return;
    session.resourceGrants ??= new Set();
    session.resourceGrants.delete(url.href);
    session.resourceGrants.add(url.href);
    while (session.resourceGrants.size > MAX_HLS_GRANTS_PER_PLAYBACK) {
      session.resourceGrants.delete(session.resourceGrants.values().next().value);
    }
  }

  // 返回 { url, session?, authorize }：url 是规范地址；authorize 用于每一跳重定向与最终地址。
  #authorizeResource(client, config, input, resourceType, targetId) {
    const baseUrl = client.baseUrl;
    let url;
    try {
      url = canonicalResourceUrl(baseUrl, input);
    } catch {
      throw unauthorizedResource();
    }
    if (resourceType === "image") {
      const grants = this.#imageGrantsFor(config);
      const itemId = imageRouteItem(baseUrl, url);
      if (!itemId || !grants.has(url.href)) throw unauthorizedResource();
      return {
        url,
        authorize: (hop) => {
          const next = canonicalOrNull(baseUrl, hop);
          if (!next || !(grants.has(next.href) || imageRouteItem(baseUrl, next) === itemId)) throw unauthorizedResource();
        }
      };
    }
    const session = [...this.playbacks.values()].find((candidate) => candidate.streamMode === "hls"
      && candidate.resourceGrants?.has(url.href)
      && (!targetId || !candidate.targetId || candidate.targetId === targetId));
    if (!session) throw unauthorizedResource();
    const basePath = new URL(baseUrl).pathname.replace(/\/+$/, "");
    const mediaPrefix = `${basePath}/videos/${encodeURIComponent(session.itemId)}/`.toLowerCase();
    return {
      url,
      session,
      authorize: (hop) => {
        const next = canonicalOrNull(baseUrl, hop);
        const allowed = next && this.playbacks.get(session.playbackId) === session
          && (session.resourceGrants?.has(next.href) || next.pathname.toLowerCase().startsWith(mediaPrefix));
        if (!allowed) throw unauthorizedResource();
      }
    };
  }

  async #withSession(operation) {
    await this.#loadStoredSession();
    if (!this.config || !this.client || !this.token) {
      throw new EmbyError("NOT_CONNECTED", "请先连接 Emby 服务器");
    }
    // 捕获发起请求时的 client/config，401 处理只针对它自己。RPC 并发不串行化：
    // 若期间 switchServer/login 换掉了 this.client，旧服务器迟到的 401 绝不能删除
    // 新服务器的 token 或置空新 client（否则有效登录被误清、新服务器显示未连接）。
    const client = this.client;
    const config = this.config;
    const token = this.token;
    try {
      return await operation(client, config);
    } catch (error) {
      if (error?.code === "UNAUTHORIZED" && this.client === client) {
        // 只删发起这次请求所用的那一代凭证：另一个进程可能已为同一账号重新登录。
        await this.#deleteTokenGeneration(config, token).catch(() => {});
        if (this.client === client) {
          this.token = null;
          client.close?.();
          this.client = null;
          this.itemPositions.clear();
        }
      }
      throw error;
    }
  }

  // 锁内重读凭证，与 token 相同才删除（没有凭证或已被换成新一代时保持不动）。
  async #deleteTokenGeneration(config, token) {
    if (!token) return false;
    return this.#withStorageLock(async () => {
      const stored = await this.storage.readToken(config.serverId, config.userId);
      if (stored !== token) return false;
      await this.storage.deleteToken(config.serverId, config.userId);
      return true;
    });
  }

  // 存储支持跨进程锁（EmbyStorage.withLock）时在锁内执行；测试替身等简单存储退回内存状态。
  async #withStorageLock(operation) {
    if (typeof this.storage.withLock === "function") return this.storage.withLock(operation);
    return operation({
      loadState: async () => (typeof this.storage.loadState === "function" ? await this.storage.loadState() : null)
        ?? this.serverState ?? { version: 2, activeServerKey: null, servers: [] },
      saveState: (state) => this.#saveServerState(state)
    });
  }

  async #metadataRequest(label, operation, { signal } = {}) {
    let lastError = null;
    for (let attempt = 0; attempt < this.metadataAttempts; attempt += 1) {
      if (signal?.aborted) throw signal.reason ?? new EmbyError("CANCELLED", "Emby 请求已取消");
      const controller = new AbortController();
      let timedOut = false;
      const forwardAbort = () => controller.abort(signal.reason);
      signal?.addEventListener("abort", forwardAbort, { once: true });
      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort(new EmbyError("NETWORK_TIMEOUT", `${label}响应超时，请重试`, { retryable: true }));
      }, this.metadataTimeoutMs);
      const aborted = new Promise((resolve, reject) => {
        controller.signal.addEventListener("abort", () => {
          reject(controller.signal.reason ?? new EmbyError("CANCELLED", "Emby 请求已取消"));
        }, { once: true });
      });
      try {
        return await Promise.race([
          Promise.resolve().then(() => operation(controller.signal)),
          aborted
        ]);
      } catch (error) {
        if (signal?.aborted) throw error;
        lastError = timedOut
          ? new EmbyError("NETWORK_TIMEOUT", `${label}响应超时，请重试`, { retryable: true, cause: error })
          : error;
        if (attempt + 1 >= this.metadataAttempts || lastError?.retryable !== true) throw lastError;
      } finally {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", forwardAbort);
      }
    }
    throw lastError;
  }

  async #reportPlaybackStartedBestEffort(client, session, { signal } = {}) {
    if (signal?.aborted) throw signal.reason ?? new EmbyError("CANCELLED", "Emby 请求已取消");
    const controller = new AbortController();
    const forwardAbort = () => controller.abort(signal.reason);
    signal?.addEventListener("abort", forwardAbort, { once: true });
    const timeoutError = new EmbyError(
      "PLAYBACK_EVENT_TIMEOUT",
      "Emby 播放状态上报超时",
      { retryable: true }
    );
    const timeout = setTimeout(() => controller.abort(timeoutError), this.playbackEventTimeoutMs);
    timeout.unref?.();
    const aborted = new Promise((_resolve, reject) => {
      controller.signal.addEventListener("abort", () => {
        reject(controller.signal.reason ?? timeoutError);
      }, { once: true });
    });
    try {
      await Promise.race([
        client.reportPlaybackStarted(session, { signal: controller.signal }),
        aborted
      ]);
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      // Started 只是服务端状态/续播遥测，PlaybackInfo 与媒体 URL 已经成功。
      // 服务器该端点异常时不能牺牲实际播放；后续 progress/stop 仍会继续尝试同步。
      this.#log("warn", "Emby Started 上报失败，继续本地播放", {
        code: error?.code,
        message: error?.message
      });
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", forwardAbort);
    }
  }

  async #stopOne(client, session, { signal } = {}) {
    session.startedAbortController?.abort();
    session.subtitleLoader?.dispose();
    session.subtitleFullLoader?.dispose();
    const existing = this.stoppingPlaybacks.get(session.playbackId);
    if (existing) return existing;
    const stopping = (async () => {
      session.localHlsSession?.destroy();
      this.#releaseHlsProxySession(session);
      const operations = [client.reportPlaybackStopped(session, { signal })];
      if (session.playMethod === "Transcode") {
        operations.push(client.stopActiveEncoding(session.playSessionId, { signal }));
      }
      const results = await Promise.allSettled(operations);
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
      this.playbacks.delete(session.playbackId);
    })();
    this.stoppingPlaybacks.set(session.playbackId, stopping);
    try {
      return await stopping;
    } finally {
      if (this.stoppingPlaybacks.get(session.playbackId) === stopping) {
        this.stoppingPlaybacks.delete(session.playbackId);
      }
    }
  }

  async #stopAll({ signal } = {}) {
    if (!this.client || this.playbacks.size === 0) return;
    const sessions = [...this.playbacks.values()];
    const results = await Promise.allSettled(sessions.map((session) => this.#stopOne(this.client, session, { signal })));
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  // 停掉某个渲染目标下的所有旧会话，为同目标的新播放让路。先同步回收本地媒体
  // 资源，再给服务端 Stopped / stop encoding 一个有界的 best-effort 窗口。它们只是
  // 远端状态同步，绝不能因为 Emby 端点挂起而阻断下一次实际起播。
  async #stopSessionsForTarget(client, targetId, { signal } = {}) {
    if (targetId === null || targetId === undefined) return;
    const sessions = [...this.playbacks.values()].filter((session) => session.targetId === targetId);
    await Promise.allSettled(sessions.map(async (session) => {
      session.stopped = true;
      session.startedAbortController?.abort();
      // 与 #stopOne 一致：字幕加载器（含 FFmpeg 子进程与缓存）随会话一起回收。
      session.subtitleLoader?.dispose();
      session.subtitleFullLoader?.dispose();
      session.localHlsSession?.destroy();
      this.#releaseHlsProxySession(session);
      this.playbacks.delete(session.playbackId);
      if (!client) return;

      const controller = new AbortController();
      const timeoutError = new EmbyError(
        "PLAYBACK_EVENT_TIMEOUT",
        "Emby 停止状态上报超时",
        { retryable: true }
      );
      const forwardAbort = () => controller.abort(signal.reason);
      signal?.addEventListener("abort", forwardAbort, { once: true });
      const timeout = setTimeout(() => controller.abort(timeoutError), this.playbackEventTimeoutMs);
      timeout.unref?.();
      const aborted = new Promise((_resolve, reject) => {
        controller.signal.addEventListener("abort", () => {
          reject(controller.signal.reason ?? timeoutError);
        }, { once: true });
      });
      const operations = [
        Promise.resolve().then(() => client.reportPlaybackStopped(session, { signal: controller.signal }))
      ];
      if (session.playMethod === "Transcode") {
        operations.push(
          Promise.resolve().then(() => client.stopActiveEncoding(session.playSessionId, { signal: controller.signal }))
        );
      }
      try {
        const remoteStop = Promise.allSettled(operations).then((results) => {
          const failure = results.find((result) => result.status === "rejected");
          if (failure) throw failure.reason;
        });
        await Promise.race([remoteStop, aborted]);
      } catch (error) {
        if (!signal?.aborted) {
          this.#log("warn", "旧播放会话停止上报失败，继续新播放", {
            code: error?.code,
            message: error?.message
          });
        }
      } finally {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", forwardAbort);
      }
    }));
  }

  async #stopOneWithRetry(client, session, { signal, attempts = 2 } = {}) {
    let lastError = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await this.#stopOne(client, session, { signal });
      } catch (error) {
        lastError = error;
        if (signal?.aborted) throw error;
      }
    }
    throw lastError;
  }

  async #stopAllWithRetry({ signal, attempts = 2 } = {}) {
    let lastError = null;
    for (let attempt = 0; attempt < attempts && this.playbacks.size > 0; attempt += 1) {
      try {
        await this.#stopAll({ signal });
        return;
      } catch (error) {
        lastError = error;
        if (signal?.aborted) throw error;
      }
    }
    if (lastError) throw lastError;
  }

  // 切换 / 移除 / 重新登录另一个服务器时，必须容忍旧服务器的停止上报失败：
  // 若旧服务器离线，reportPlaybackStopped 会失败，绝不能因此把用户卡在坏服务器上。
  // 本地资源一定回收（销毁 localHlsSession、清空 playbacks），只把远端上报失败降级为日志。
  async #stopAllBestEffort({ signal } = {}) {
    try {
      await this.#stopAllWithRetry({ signal });
    } catch (error) {
      this.#log("warn", "切换服务器前停止播放失败，已本地清理", { code: error?.code, message: error?.message });
    } finally {
      for (const session of this.playbacks.values()) {
        session.startedAbortController?.abort();
        session.localHlsSession?.destroy();
        this.#releaseHlsProxySession(session);
      }
      this.playbacks.clear();
    }
  }

  #statusDto() {
    return {
      connected: Boolean(this.config && this.token && this.client),
      baseUrl: this.config?.baseUrl ?? "",
      username: this.config?.username ?? "",
      serverId: this.config?.serverId ?? null,
      userId: this.config?.userId ?? null
    };
  }

  #rememberPositions(items) {
    for (const item of items) {
      if (!item?.id) continue;
      this.itemPositions.delete(item.id);
      this.itemPositions.set(item.id, Math.max(0, Number(item.positionTicks) || 0));
      if (this.itemPositions.size > 500) this.itemPositions.delete(this.itemPositions.keys().next().value);
    }
  }

  #playback(params) {
    const playbackId = requiredString(params, "playbackId", "缺少 Playback ID");
    const session = this.playbacks.get(playbackId);
    if (!session) throw new EmbyError("PLAYBACK_NOT_FOUND", "播放会话不存在或已经结束");
    return session;
  }

  #attachRangeReaders(client, session) {
    session.readRange = async ({
      start,
      end,
      resolvedUrl,
      refreshPositionTicks = session.positionTicks,
      signal: rangeSignal
    }) => {
      const load = async (cachedUrl) => {
        const generation = session.directStreamGeneration;
        const result = await client.loadDirectRange(session.directStreamUrl, {
          start,
          end,
          resolvedUrl: cachedUrl,
          signal: rangeSignal
        });
        return { generation, result };
      };
      let loaded;
      try {
        loaded = await load(resolvedUrl ?? session.directResolvedUrl);
      } catch (error) {
        if (error?.code !== "DIRECT_URL_EXPIRED") throw error;
        session.directResolvedUrl = null;
        try {
          loaded = await load(null);
        } catch (retryError) {
          if (retryError?.code !== "DIRECT_URL_EXPIRED") throw retryError;
          await this.#refreshDirectStreamUrl(client, session, refreshPositionTicks, rangeSignal);
          loaded = await load(null);
        }
      }
      if (
        loaded.result.resolvedUrl
        && loaded.generation === session.directStreamGeneration
      ) {
        session.directResolvedUrl = loaded.result.resolvedUrl;
      }
      return loaded.result;
    };
    if (typeof client.openDirectRangeStream === "function") {
      session.openRangeStream = async ({
        start,
        end = null,
        refreshPositionTicks = session.positionTicks,
        signal: rangeSignal
      }) => {
        const open = async (cachedUrl) => {
          const generation = session.directStreamGeneration;
          const result = await client.openDirectRangeStream(session.directStreamUrl, {
            start,
            end,
            resolvedUrl: cachedUrl,
            signal: rangeSignal
          });
          return { generation, result };
        };
        let opened;
        try {
          opened = await open(session.directResolvedUrl);
        } catch (error) {
          if (error?.code !== "DIRECT_URL_EXPIRED") throw error;
          session.directResolvedUrl = null;
          try {
            opened = await open(null);
          } catch (retryError) {
            if (retryError?.code !== "DIRECT_URL_EXPIRED") throw retryError;
            await this.#refreshDirectStreamUrl(client, session, refreshPositionTicks, rangeSignal);
            opened = await open(null);
          }
        }
        if (
          opened.result.resolvedUrl
          && opened.generation === session.directStreamGeneration
        ) {
          session.directResolvedUrl = opened.result.resolvedUrl;
        }
        return opened.result;
      };
    }
  }

  // 旧直连入口整体过期（重解析后 CDN 仍拒绝）时，重新取 PlaybackInfo 换新的 DirectStreamUrl。
  // 只换媒体地址，不采用新的 PlaySessionId：进度上报继续走开播时的同一条会话时间轴，
  // 也因此没有需要停止的新转码会话（直连路径不会触发服务端转码）。
  #refreshDirectStreamUrl(client, session, positionTicks, signal) {
    if (!session.directRefreshPromise) {
      session.directRefreshPromise = (async () => {
        const playbackInfo = await client.getPlaybackInfo(session.itemId, session.userId, {
          startTimeTicks: Math.max(0, Math.round(Number(positionTicks) || 0)),
          signal
        });
        const mediaSources = Array.isArray(playbackInfo?.MediaSources) ? playbackInfo.MediaSources : [];
        const mediaSource = mediaSources.find((source) => source?.Id === session.mediaSourceId)
          ?? mediaSources.find((source) => (
            (source?.SupportsDirectPlay === true || source?.SupportsDirectStream === true)
            && typeof source?.DirectStreamUrl === "string"
            && source.DirectStreamUrl.length > 0
          ));
        if (typeof mediaSource?.DirectStreamUrl !== "string" || mediaSource.DirectStreamUrl.length === 0) {
          throw new EmbyError("DIRECT_URL_EXPIRED", "媒体 CDN 地址已失效，且 Emby 未返回新的直连地址");
        }
        session.mediaSource = mediaSource;
        session.directStreamUrl = sanitizeDirectStreamUrl(client.baseUrl, mediaSource.DirectStreamUrl);
        session.directResolvedUrl = null;
        session.directStreamGeneration += 1;
      })().finally(() => {
        session.directRefreshPromise = null;
      });
    }
    return session.directRefreshPromise;
  }

  #createLocalHlsSession(session, subtitle, { preferChunkedRange = false } = {}) {
    const readRange = typeof session.readRange === "function"
      ? (options) => session.readRange({ ...options, refreshPositionTicks: session.positionTicks })
      : null;
    const openRangeStream = !preferChunkedRange && typeof session.openRangeStream === "function"
      ? (options) => session.openRangeStream({ ...options, refreshPositionTicks: session.positionTicks })
      : null;
    return this.localHlsSessionFactory({
      readRange,
      openRangeStream,
      mediaSource: session.mediaSource,
      durationSeconds: session.durationSeconds,
      initialStartTimeSeconds: session.startTimeTicks / 10_000_000,
      maxHeight: session.transcodeMaxHeight ?? null,
      subtitleTrack: subtitle?.mode === "burn-in" ? subtitle : null,
      subtitleData: subtitle?.mode === "burn-in" ? session.subtitleData : null
    });
  }

  async #loadBurnInSubtitle(client, session, subtitle, signal) {
    const format = ["ass", "ssa"].includes(subtitle.codec)
      ? "ass"
      : ["hdmv_pgs_subtitle", "pgs", "pgssub"].includes(subtitle.codec)
        ? "sup"
        : "sub";
    const standardUrl = client.subtitleUrl(session.itemId, session.mediaSourceId, subtitle.index, {
      format,
      startPositionTicks: 0
    });
    const source = session.subtitleSources?.get(subtitle.index);
    const urls = [standardUrl];
    if (subtitle.isExternal && source?.DeliveryUrl) {
      urls.push(new URL(source.DeliveryUrl, `${client.baseUrl}/`).href);
    }
    let result = null;
    let lastError = null;
    for (const url of [...new Set(urls)]) {
      try {
        result = await client.loadResource(url, {
          signal,
          responseType: "bytes",
          maxBytes: MAX_BURN_IN_SUBTITLE_BYTES
        });
        break;
      } catch (error) {
        if (signal?.aborted || error?.code === "CANCELLED") throw error;
        lastError = error;
      }
    }
    if (!result) throw lastError;
    if (!(result.bytes instanceof Uint8Array) || result.bytes.byteLength === 0) {
      throw new EmbyError("INVALID_SUBTITLE_RESPONSE", "Emby 返回了空的字幕内容");
    }
    return result.bytes;
  }

  async #prepareHlsSubtitleSelection(
    client,
    session,
    subtitleStreamIndex,
    subtitleMode,
    positionTicks,
    signal
  ) {
    const playbackInfo = await client.getPlaybackInfo(session.itemId, session.userId, {
      startTimeTicks: positionTicks,
      subtitleStreamIndex,
      signal
    });
    const mediaSources = Array.isArray(playbackInfo?.MediaSources) ? playbackInfo.MediaSources : [];
    const mediaSource = mediaSources.find((source) => source?.Id === session.mediaSourceId)
      ?? mediaSources.find((source) => (
        source?.SupportsTranscoding === true
        || (typeof source?.TranscodingUrl === "string" && source.TranscodingUrl.length > 0)
      ));
    const playSessionId = playbackInfo?.PlaySessionId;
    if (!mediaSource?.Id || !playSessionId) {
      throw new EmbyError("NOT_PLAYABLE", "Emby 没有为所选字幕返回可转码的视频源");
    }
    const candidate = {
      ...session,
      mediaSource,
      mediaSourceId: mediaSource.Id,
      playSessionId,
      streamMode: "hls",
      playMethod: "Transcode",
      subtitleStreamIndex,
      subtitleMode,
      subtitleSources: new Map(
        (mediaSource.MediaStreams ?? [])
          .filter((stream) => String(stream?.Type ?? "").toLowerCase() === "subtitle")
          .map((stream) => [Number(stream.Index), stream])
      ),
      startTimeTicks: positionTicks,
      positionTicks
    };
    const durationSeconds = Number(mediaSource.RunTimeTicks ?? session.mediaSource?.RunTimeTicks) / 10_000_000;
    candidate.durationSeconds = Number.isFinite(durationSeconds) && durationSeconds > 0
      ? durationSeconds
      : session.durationSeconds;
    const hlsUrl = client.hlsUrl(session.itemId, candidate);
    try {
      await Promise.all([
        client.loadResource(hlsUrl, {
          signal,
          responseType: "text",
          resourceType: "hls",
          maxBytes: MAX_HLS_MANIFEST_BYTES
        }),
        this.#reportPlaybackStartedBestEffort(client, candidate, { signal })
      ]);
    } catch (error) {
      await client.stopActiveEncoding(playSessionId).catch(() => {});
      throw error;
    }
    return candidate;
  }

  #subtitleSelectionDto(session, restartRequired, client = null, directMediaUrl = null) {
    const result = {
      playbackId: session.playbackId,
      mediaSourceId: session.mediaSourceId,
      playSessionId: session.playSessionId,
      selectedSubtitleIndex: session.subtitleStreamIndex,
      subtitleMode: session.subtitleMode,
      restartRequired,
      streamMode: session.streamMode,
      startPositionTicks: session.positionTicks
    };
    if (session.mediaSource) {
      result.qualityLabel = formatQualityLabel(session.mediaSource, session.streamMode, session.transcodeMaxHeight);
    }
    if (session.streamMode === "direct-mp4" && directMediaUrl) {
      result.directMediaUrl = directMediaUrl;
    } else if (session.streamMode === "local-hls") {
      result.hlsUrl = localHlsPlaylistUrl(session.playbackId);
      const hlsProxyUrl = session.hlsProxySession?.urlFor("index.m3u8");
      if (hlsProxyUrl) result.hlsProxyUrl = hlsProxyUrl;
    } else if (session.streamMode === "hls") {
      const activeClient = client ?? this.client;
      result.hlsUrl = activeClient.hlsUrl(session.itemId, session);
      const hlsProxyUrl = session.hlsProxySession?.urlFor(result.hlsUrl);
      if (hlsProxyUrl) result.hlsProxyUrl = hlsProxyUrl;
    }
    return result;
  }

  // 为一次远端 HLS 或原生直放注册本地代理会话。pathPrefix 取媒体 URL 所在目录
  // （含 baseUrl 可能携带的子路径，如 /emby/Videos/<itemId>/），把可代理的
  // 路径收口到该视频自己的媒体端点。
  async #registerMediaProxySession(client, mediaUrl) {
    if (!this.hlsProxy) return null;
    try {
      await this.hlsProxy.start();
      const pathname = new URL(mediaUrl).pathname;
      const pathPrefix = pathname.slice(0, pathname.lastIndexOf("/") + 1);
      return this.hlsProxy.register({
        token: client.token ?? this.token,
        baseUrl: client.baseUrl,
        pathPrefix
      });
    } catch (error) {
      this.#log("warn", "Emby 本地媒体代理不可用，回退到有界 RPC 加载通道", {
        code: error?.code,
        message: error?.message
      });
      return null;
    }
  }

  // 为 LocalHlsSession 注册本地只读 HLS 路由（CSP 允许 loopback 的宿主可零 CDP 流量直拉分片）。
  async #registerLocalHlsProxySession(localHlsSession) {
    if (!this.hlsProxy || typeof this.hlsProxy.registerLocal !== "function") return null;
    try {
      await this.hlsProxy.start();
      return this.hlsProxy.registerLocal({
        readResource: async (resource, options) => {
          try {
            return await localHlsSession.readResource(resource, options);
          } catch (error) {
            if (!options?.signal?.aborted && !["CANCELLED", "PLAYBACK_NOT_FOUND", "HLS_SEGMENT_EOF", "HLS_SEGMENT_OUT_OF_RANGE"].includes(error?.code)) {
              this.#log("warn", "Emby 本地 HLS 资源读取失败", {
                resource,
                code: error?.code,
                message: error?.message
              });
            }
            throw error;
          }
        }
      });
    } catch (error) {
      this.#log("warn", "本地 HLS 回环代理不可用，回退到有界 RPC 加载通道", {
        code: error?.code,
        message: error?.message
      });
      return null;
    }
  }

  #releaseHlsProxySession(session) {
    const hlsProxySession = session.hlsProxySession;
    session.hlsProxySession = null;
    if (hlsProxySession?.secret) this.hlsProxy?.unregister(hlsProxySession.secret);
  }

  // 媒体代理的上游实现：同源走当前 client 的 fetch（附带同源流超时 dispatcher），
  // 跨源走带 DNS 校验的外网传输；重定向逐跳校验，token 绝不泄露到跨源；
  // 会话级缓存已校验的 302 CDN 目标，避免原生直放每次 Range 请求都重复绕路 Emby 源站。
  async #mediaUpstream({ url, method = "GET", headers, signal, proxySession = null }) {
    const client = this.client;
    if (!client) throw new EmbyError("NOT_CONNECTED", "请先连接 Emby 服务器");
    const baseOrigin = new URL(client.baseUrl).origin;
    const wrapResponse = (response, idleGuard) => {
      if (!idleGuard) return response;
      if (!response.body || typeof response.body[Symbol.asyncIterator] !== "function") {
        idleGuard.release();
        return response;
      }
      return {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        url: response.url,
        body: idleGuard.wrapBody(response.body)
      };
    };

    const cachedTarget = proxySession?.redirectCache?.get(url);
    if (cachedTarget) {
      const externalHeaders = { ...headers, "User-Agent": EMBY_USER_AGENT };
      delete externalHeaders["X-Emby-Token"];
      delete externalHeaders["X-Emby-Authorization"];
      const requestImpl = client.directStreamFetchImpl ?? client.fetchImpl;
      const idleGuard = client.streamIdleTimeoutMs ? createStreamIdleGuard(signal, client.streamIdleTimeoutMs) : null;
      try {
        const pending = requestImpl(new URL(cachedTarget), {
          method,
          headers: externalHeaders,
          signal: idleGuard?.signal ?? signal,
          redirect: "manual"
        });
        const response = await (idleGuard ? idleGuard.wait(pending) : pending);
        if (![301, 302, 303, 307, 308, 401, 403, 404, 410].includes(response.status)) {
          return wrapResponse(response, idleGuard);
        }
        idleGuard?.release();
        if (typeof response.body?.cancel === "function") await response.body.cancel().catch(() => {});
        else response.body?.destroy?.();
        proxySession.redirectCache.delete(url);
      } catch (error) {
        idleGuard?.release();
        proxySession.redirectCache.delete(url);
        if (signal?.aborted) throw error;
      }
    }

    const requestHeaders = {
      ...headers,
      "User-Agent": EMBY_USER_AGENT,
      "X-Emby-Authorization": embyAuthorizationHeader(client.deviceId)
    };
    let current = new URL(url);
    let redirectedExternal = false;
    for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
      const external = current.origin !== baseOrigin;
      if (external) {
        delete requestHeaders["X-Emby-Token"];
        delete requestHeaders["X-Emby-Authorization"];
      }
      const requestImpl = external ? (client.directStreamFetchImpl ?? client.fetchImpl) : client.fetchImpl;
      // dispatcher 的超时在 Bun 编译版里不生效：另用 JS 层空闲超时兜底（等响应头与每次读取分片数据）。
      const idleGuard = client.streamIdleTimeoutMs ? createStreamIdleGuard(signal, client.streamIdleTimeoutMs) : null;
      const options = { method, headers: requestHeaders, signal: idleGuard?.signal ?? signal, redirect: "manual" };
      // 与 openDirectRangeStream 一致：同源流附带带 bodyTimeout 的 dispatcher，
      // 避免半开的 Emby 套接字让分片请求永久挂起。
      if (!external && client.sameOriginStreamDispatcher && client.fetchImpl === globalThis.fetch) {
        options.dispatcher = client.sameOriginStreamDispatcher;
      }
      let response;
      try {
        const pending = requestImpl(current, options);
        response = await (idleGuard ? idleGuard.wait(pending) : pending);
      } catch (error) {
        idleGuard?.release();
        throw error;
      }
      if (![301, 302, 303, 307, 308].includes(response.status)) {
        if (redirectedExternal && external && response.status >= 200 && response.status < 400 && proxySession?.redirectCache) {
          if (proxySession.redirectCache.size >= 64) {
            proxySession.redirectCache.delete(proxySession.redirectCache.keys().next().value);
          }
          proxySession.redirectCache.set(url, current.href);
        }
        return wrapResponse(response, idleGuard);
      }
      idleGuard?.release();
      const location = response.headers.get("location");
      if (typeof response.body?.cancel === "function") await response.body.cancel().catch(() => {});
      else response.body?.destroy?.();
      if (!location || redirectCount === 3) {
        throw new EmbyError("UNSAFE_MEDIA_REDIRECT", "媒体资源重定向无效或次数过多");
      }
      const next = new URL(location, current);
      if (next.origin === baseOrigin) {
        current = validateSameOriginResource(client.baseUrl, next);
      } else {
        current = typeof client.validateExternalUrlOnce === "function"
          ? await client.validateExternalUrlOnce(next)
          : await validateExternalMediaUrl(next, { dnsLookup: client.dnsLookup });
        redirectedExternal = true;
      }
    }
    throw new EmbyError("UNSAFE_MEDIA_REDIRECT", "媒体资源重定向次数过多");
  }

  #log(level, message, detail) {
    if (!this.logger?.[level]) return;
    const safe = JSON.parse(redactSensitive(JSON.stringify(detail ?? {}), [this.token]));
    this.logger[level](message, safe);
  }
}
