// 卡片页面可用的通用库。平台运行时能力（存档、RPC、会话列表、浮层、提醒等）在 mount(ctx) 的 ctx 上，不在这里。
export { createEffects } from "../src/renderer/platform/effects.mjs";
export { createTranslator, localizeTitle, resolveLocale } from "../src/renderer/platform/i18n.mjs";
