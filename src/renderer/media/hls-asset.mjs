import Hls from "hls.js";

// 共享资源 media-hls 的入口（npm run generate:renderer 单独打包、压缩）：只在页面第一次需要 HLS 播放时，
// 由后台经 CDP 校验哈希后送进页面执行；__companionAsset 由送达时的包装函数提供，把 Hls 交给平台登记。
__companionAsset(Hls);
