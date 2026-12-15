import { t3CodeDescriptor } from "./descriptor.mjs";
import { createT3CodeAdapter } from "./renderer-layout.mjs";
import { createT3CodeThreads } from "./renderer-threads.mjs";

// T3 Code 的渲染端条目：浮动抽屉布局与侧栏会话联动（额度在后台读）。
export const t3CodeRendererEntry = Object.freeze({
  descriptor: t3CodeDescriptor,
  adapterFactory: createT3CodeAdapter,
  threadsFactory: createT3CodeThreads
});
