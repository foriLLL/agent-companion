// Paseo 插件（独立仓库 foriLLL/paseo-agent-companion）后台用到的仓库代码。构建脚本
// （scripts/build-paseo-core.mjs）把这里连同依赖打成 dist/server.mjs，作为 npm 包 @agent-companion/core
// 发布，插件按版本依赖它；源码仍只有本仓库里的一份，Codex 注入版直接引用源码。
// 公开的 Paseo 插件不带红果短剧，这里也不导出红果的任何代码。
export { EmbyService } from "../../../cards/emby/emby-service.mjs";
// 插件用 new EmbyStorage({ strictSecrets: true })：AccessToken 只进系统凭证库，没有密钥环时登录报错。
export { EmbyStorage } from "../../../cards/emby/emby-storage.mjs";
// createService 与 Codex 注入版的卡片后台完全相同（含 Emby 播放会话归属校验、cleanupMethods），
// 插件按 { methods, disposeTarget, dispose } 这套平台契约调度。
export { EMBY_OPERATIONS, createService as createEmbyCardService } from "../../../cards/emby/service.mjs";
// 伴侣侧栏「额度」的本机 Codex 兜底：与 Codex 注入版的额度卡片同一份读取（codex app-server）与 5 分钟缓存。
// 只引入通用的读取与缓存层；「跟随 Codex 启动代理」只在 Codex 注入版的 cards/usage/service.mjs 里。
export { createCodexUsageService } from "../../../cards/usage/codex-usage.mjs";
export { resolveFfmpegPath } from "../../../sdk/media.mjs";
export { sanitizeRpcError } from "../../../src/rpc-bridge.mjs";
export { PLAN_HINT_BODY } from "../../../src/codex-plan-hint-text.mjs";

// 构建信息（版本、构建时间）。不含任何构建机路径。
// 占位串由构建脚本替换成 JSON 文本（打包器会原样保留字符串字面量）。
export const BUILD_INFO = Object.freeze(JSON.parse("__COMPANION_CORE_BUILD_JSON__"));
