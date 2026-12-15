import { RENDERER_CAPABILITY_IMPLEMENTATIONS } from "../core/capabilities.mjs";
import { assertCapabilityImplementations, createHostRegistry, validateHostDescriptor } from "../core/host-contract.mjs";
import { antigravityDescriptor } from "./antigravity/descriptor.mjs";
import { createAntigravityAdapter } from "./antigravity/renderer-layout.mjs";
import { createAntigravityHostApi } from "./antigravity/renderer-quota.mjs";
import { createAntigravityThreads } from "./antigravity/renderer-threads.mjs";
import { codexDescriptor } from "./codex/descriptor.mjs";
import { createCodexAdapter } from "./codex/renderer-layout.mjs";
import { createCodexThreads } from "./codex/renderer-threads.mjs";
import { t3CodeDescriptor } from "./t3-code/descriptor.mjs";
import { createT3CodeAdapter } from "./t3-code/renderer-layout.mjs";
import { createT3CodeThreads } from "./t3-code/renderer-threads.mjs";

/**
 * 渲染端宿主注册表（纯浏览器安全，不含任何 node:* 依赖）。
 * 每个注册项包含 descriptor、adapterFactory、threadsFactory、hostApiFactory。
 */

function createCodexHostApi() {
  return Object.freeze({
    id: codexDescriptor.id,
    displayName: codexDescriptor.displayName,
    capabilities: codexDescriptor.capabilities,
    quotaTitle: codexDescriptor.quota?.title ?? null
  });
}

function validateRendererEntry(entry) {
  if (!entry || typeof entry !== "object") throw new TypeError("渲染端宿主适配器必须是对象");
  const descriptor = validateHostDescriptor(entry.descriptor);
  if (typeof entry.adapterFactory !== "function") {
    throw new TypeError(`宿主 ${descriptor.id} 缺少 adapterFactory`);
  }
  assertCapabilityImplementations(descriptor, entry, RENDERER_CAPABILITY_IMPLEMENTATIONS);
  if (descriptor.capabilities.quota && descriptor.quota?.source === "host" && typeof entry.hostApiFactory !== "function") {
    throw Object.assign(new TypeError(`宿主 ${descriptor.id} 声明了页面额度但缺少 hostApiFactory`), {
      code: "CAPABILITY_NOT_IMPLEMENTED", hostId: descriptor.id, missing: ["quota.hostApiFactory"]
    });
  }
  const threadsFactory = typeof entry.threadsFactory === "function" ? entry.threadsFactory : null;
  const hostApiFactory = typeof entry.hostApiFactory === "function"
    ? entry.hostApiFactory
    : () => Object.freeze({
      id: descriptor.id,
      displayName: descriptor.displayName,
      capabilities: descriptor.capabilities,
      quotaTitle: descriptor.quota?.title ?? null
    });
  return Object.freeze({
    id: descriptor.id,
    descriptor,
    adapterFactory: entry.adapterFactory,
    threadsFactory,
    hostApiFactory
  });
}

const registry = createHostRegistry({ validate: validateRendererEntry });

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

registerRendererHost({
  descriptor: codexDescriptor,
  adapterFactory: createCodexAdapter,
  threadsFactory: createCodexThreads,
  hostApiFactory: createCodexHostApi
});

registerRendererHost({
  descriptor: antigravityDescriptor,
  adapterFactory: createAntigravityAdapter,
  threadsFactory: createAntigravityThreads,
  hostApiFactory: createAntigravityHostApi
});

registerRendererHost({
  descriptor: t3CodeDescriptor,
  adapterFactory: createT3CodeAdapter,
  threadsFactory: createT3CodeThreads
});
