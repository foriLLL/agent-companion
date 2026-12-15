import { codexDescriptor } from "./descriptor.mjs";
import { createCodexAdapter } from "./renderer-layout.mjs";
import { createCodexThreads } from "./renderer-threads.mjs";

// Codex 的渲染端条目：页面布局、侧栏会话联动与宿主信息（额度在后台读，页面不提供 quota）。
export const codexRendererEntry = Object.freeze({
  descriptor: codexDescriptor,
  adapterFactory: createCodexAdapter,
  threadsFactory: createCodexThreads,
  hostApiFactory: () => Object.freeze({
    id: codexDescriptor.id,
    displayName: codexDescriptor.displayName,
    capabilities: codexDescriptor.capabilities,
    quotaTitle: codexDescriptor.quota?.title ?? null
  })
});
