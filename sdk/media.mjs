// 卡片后台可用的媒体库：按需动态 VOD HLS（FFmpeg fMP4-HLS）、RangeProxy、HLS 本地代理、字幕提取、HDR 判断。
// 页面侧对应的播放器在 sdk/renderer-media.mjs；两边随卡片一起打包，协议版本总是一致。
// 例外：CDP 媒体拦截的端口登记表全局只有一份，由 api.media.interceptor 提供，HlsProxy 要传它的 register。
export { MediaError } from "../src/platform/media/errors.mjs";
export {
  SECRET_QUERY_KEYS, embeddedIpv4, ipv6Words, isPrivateAddress, resolveExternalMediaAddress, validateExternalMediaUrl
} from "../src/platform/media/net-guard.mjs";
export { RangeProxy } from "../src/platform/media/range-proxy.mjs";
export {
  DEFAULT_HLS_SEGMENT_SECONDS,
  DEFAULT_TRANSCODE_MAX_HEIGHT,
  DIRECT_VIDEO_BITRATE_LIMIT,
  FFMPEG_VIDEO_COPY_BITRATE_LIMIT,
  HARDWARE_VIDEO_PROFILES,
  LocalHlsSession,
  buildLocalHlsArguments,
  buildVodPlaylist,
  detectHardwareVideoProfile,
  ffmpegStrategy,
  mediaSourceExceedsDirectBitrate,
  parseLocalHlsResource,
  requireToneMappingSupport,
  videoBitrateFor,
  videoBitrateProfile,
  vodSegmentCount
} from "../src/platform/media/local-hls-session.mjs";
export { HlsProxy } from "../src/platform/media/hls-proxy.mjs";
export { DEFAULT_SUBTITLE_LIMIT, SUBTITLE_WINDOW_SECONDS, SubtitleLoader, extractSubtitleWindow, offsetWebVtt } from "../src/platform/media/subtitle-loader.mjs";
export { assToWebVtt } from "../src/platform/media/ass-to-vtt.mjs";
export { SDR_TONE_MAP_FILTER, videoColorInfo } from "../src/platform/media/video-color.mjs";
export { resolveFfmpegPath } from "../src/platform/media/ffmpeg-path.mjs";
export { MEDIA_INTERCEPT_ORIGIN } from "../src/platform/media/media-intercept.mjs";
