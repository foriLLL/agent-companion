import { antigravityRendererEntry } from "./antigravity/renderer-entry.mjs";
import { codexRendererEntry } from "./codex/renderer-entry.mjs";
import { t3CodeRendererEntry } from "./t3-code/renderer-entry.mjs";
import { createRendererHostRegistry } from "../renderer/host-registry.mjs";

/**
 * 全部宿主的渲染端注册表（测试、诊断与 Node 侧工具用）。页面里不会加载它：按宿主拆分构建后，
 * 每个页面只有 Renderer Core（src/renderer/host-registry.mjs）+ 当前宿主的 Adapter 包（<宿主>/renderer-bundle.mjs）。
 */
const registry = createRendererHostRegistry();

export function registerRendererHost(entry, options) {
  return registry.registerHost(entry, options);
}

export function getRendererHost(id) {
  return registry.getHost(id);
}

export function requireRendererHost(id) {
  return registry.requireHost(id);
}

export function hasRendererHost(id) {
  return registry.hasHost(id);
}

export function listRendererHosts() {
  return registry.listHosts();
}

export function unregisterRendererHost(id) {
  return registry.unregisterHost(id);
}

export const RENDERER_HOST_ENTRIES = Object.freeze({
  codex: codexRendererEntry,
  antigravity: antigravityRendererEntry,
  "t3-code": t3CodeRendererEntry
});

for (const entry of Object.values(RENDERER_HOST_ENTRIES)) registerRendererHost(entry);
