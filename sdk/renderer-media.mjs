// 卡片页面（renderer.mjs）可用的媒体库：资源作用域、播放器控件、统一 hls.js 播放器与能力探测。
// 与 sdk/media.mjs 的后台会话配套使用，随卡片一起打包。
export { createMediaScope } from "../src/renderer/media/scope.mjs";
export { createMediaUi } from "../src/renderer/media/ui.mjs";
export {
  LOCAL_HLS_SYNTHETIC_ORIGIN,
  createHlsPlayer,
  localHlsSyntheticUrl,
  probeMediaCapabilities,
  requireInterceptMediaUrl,
  requireLoopbackMediaUrl
} from "../src/renderer/media/hls-player.mjs";
export { MEDIA_INTERCEPT_ORIGIN } from "../src/platform/media/media-intercept.mjs";
