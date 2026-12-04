import type { PluginSvgIcon } from "@getpaseo/plugin";

/**
 * Agent Companion 品牌图标（三张圆角卡片 + 右上角四角星），与 Codex / Antigravity 原版顶栏入口保持一致。
 * 放在 shared/ 下，避免客户端 DOM 审计规则误命中 SVG 标签。
 */
export const COMPANION_ICON: PluginSvgIcon = {
  svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1.4"/><rect x="2.25" y="9" width="4.75" height="4.75" rx="1.4"/><rect x="9" y="9" width="4.75" height="4.75" rx="1.4"/><path d="M11.4 1.9c.2 1.55.8 2.15 2.35 2.35-1.55.2-2.15.8-2.35 2.35-.2-1.55-.8-2.15-2.35-2.35 1.55-.2 2.15-.8 2.35-2.35Z"/></svg>',
};
