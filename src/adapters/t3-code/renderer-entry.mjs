import { t3CodeDescriptor } from "./descriptor.mjs";
import { createT3CodeAdapter } from "./renderer-layout.mjs";
import { createT3CodeHostApi } from "./renderer-quota.mjs";
import { createT3CodeThreads } from "./renderer-threads.mjs";

// T3 Code 的渲染端条目：浮动抽屉布局、侧栏会话联动与页面额度（ctx.host.quota，读不到时卡片改问后台）。
export const t3CodeRendererEntry = Object.freeze({
  descriptor: t3CodeDescriptor,
  adapterFactory: createT3CodeAdapter,
  threadsFactory: createT3CodeThreads,
  hostApiFactory: createT3CodeHostApi
});
