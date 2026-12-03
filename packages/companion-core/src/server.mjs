// Paseo 插件后台用到的仓库代码。构建脚本（scripts/build-paseo-core.mjs）把这里连同依赖打成
// dist/server.mjs：插件只能引用自己目录内的文件或「依赖包」，不能用相对路径跨出插件目录，
// 所以共享代码以这个包的产物形式交给插件，源码仍只有仓库里的一份。
export { HongguoService } from "../../../cards/hongguo/hongguo-service.mjs";
// createService 与 Codex 注入版的卡片后台完全相同（含 Emby 播放会话归属校验、cleanupMethods），
// 插件按 { methods, disposeTarget, dispose } 这套平台契约调度。
export { HONGGUO_OPERATIONS, createService as createHongguoCardService } from "../../../cards/hongguo/service.mjs";
export { runtimeDir as hongguoRuntimeDir, setRuntimeDir as setHongguoRuntimeDir } from "../../../cards/hongguo/hongguo-sdk-client.mjs";
export { EmbyService } from "../../../cards/emby/emby-service.mjs";
// 只供测试注入临时目录与假凭证库；插件运行时用默认的系统凭证库（钥匙串 / DPAPI / Secret Service）。
export { EmbyStorage } from "../../../cards/emby/emby-storage.mjs";
export { EMBY_OPERATIONS, createService as createEmbyCardService } from "../../../cards/emby/service.mjs";
export { resolveFfmpegPath } from "../../../sdk/media.mjs";
export { sanitizeRpcError } from "../../../src/rpc-bridge.mjs";
export { PLAN_HINT_BODY } from "../../../src/codex-plan-hint-text.mjs";

// 构建时写入：openhongguo 运行时（index.js + dist/openhongguo.wasm）拷到 dist/openhongguo，
// 这里记下它的绝对路径。Paseo 用 eval 执行插件后台，没有 import.meta.url / __dirname，
// 只能靠构建期写死的路径找到 wasm。
// 占位串由构建脚本替换成 JSON 文本（打包器会原样保留字符串字面量）。
export const BUILD_INFO = Object.freeze(JSON.parse("__COMPANION_CORE_BUILD_JSON__"));
