import { antigravityDescriptor } from "./descriptor.mjs";
import { createAntigravityAdapter } from "./renderer-layout.mjs";
import { createAntigravityHostApi } from "./renderer-quota.mjs";
import { createAntigravityThreads } from "./renderer-threads.mjs";

// Antigravity 的渲染端条目：页面布局、侧栏会话联动与页面额度（ctx.host.quota）。
export const antigravityRendererEntry = Object.freeze({
  descriptor: antigravityDescriptor,
  adapterFactory: createAntigravityAdapter,
  threadsFactory: createAntigravityThreads,
  hostApiFactory: createAntigravityHostApi
});
