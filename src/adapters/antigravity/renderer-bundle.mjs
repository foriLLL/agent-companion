import { antigravityRendererEntry } from "./renderer-entry.mjs";

// 页面产物 renderer-adapter-antigravity 的入口（npm run generate:renderer 打包、压缩）：在 Renderer Core 之后执行，
// 把本宿主的渲染端条目登记给 Core；一个页面只加载当前宿主这一个 Adapter。
globalThis.__AGENT_COMPANION_RENDERER__.registerHost(antigravityRendererEntry);
