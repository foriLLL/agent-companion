import { RENDERER_CAPABILITY_IMPLEMENTATIONS } from "../core/capabilities.mjs";
import { assertCapabilityImplementations, createHostRegistry, validateHostDescriptor } from "../core/host-contract.mjs";

/**
 * 渲染端宿主注册表（Renderer Core，不认识任何具体宿主）：每个宿主的 Adapter 包在页面里登记
 * `{ descriptor, adapterFactory, threadsFactory?, hostApiFactory? }`，入口按注入时给出的宿主 id 取用。
 * 按宿主拆分构建后，每个页面只加载 Core 与当前宿主这一个 Adapter。
 */
export function validateRendererEntry(entry) {
  if (!entry || typeof entry !== "object") throw new TypeError("渲染端宿主适配器必须是对象");
  const descriptor = validateHostDescriptor(entry.descriptor);
  if (typeof entry.adapterFactory !== "function") {
    throw new TypeError(`宿主 ${descriptor.id} 缺少 adapterFactory`);
  }
  assertCapabilityImplementations(descriptor, entry, RENDERER_CAPABILITY_IMPLEMENTATIONS);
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
    threadsFactory: typeof entry.threadsFactory === "function" ? entry.threadsFactory : null,
    hostApiFactory
  });
}

export function createRendererHostRegistry() {
  return createHostRegistry({ validate: validateRendererEntry });
}
