// 红果 / Emby 卡片的方法通道：binary 走插件的字节 RPC（media.bytes），其余走 JSON（media.call）；
// cleanup 是卡片卸载后仍要发出的清理方法。插件后台（paseo-plugin/shared/contracts.ts 的
// MEDIA_BINARY_OPERATIONS）按同一份清单在执行前校验通道，两边由插件测试比对。
export const CARD_CHANNELS = Object.freeze({
  hongguo: Object.freeze({ binary: Object.freeze(["image.load", "playback.hls.fetch"]), cleanup: Object.freeze(["playback.stop"]) }),
  emby: Object.freeze({ binary: Object.freeze(["playback.hls.fetch", "resource.load"]), cleanup: Object.freeze(["playback.stop"]) })
});
