// 媒体卡片（Emby）的方法通道：binary 走插件的字节 RPC（media.bytes），其余走 JSON（media.call）；
// cleanup 是卡片卸载后仍要发出的清理方法。插件后台（paseo-agent-companion 的 shared/contracts.ts
// MEDIA_BINARY_OPERATIONS）按同一份清单在执行前校验通道，两边由插件测试比对。
export const CARD_CHANNELS = Object.freeze({
  emby: Object.freeze({ binary: Object.freeze(["playback.hls.fetch", "resource.load"]), cleanup: Object.freeze(["playback.stop"]) })
});
