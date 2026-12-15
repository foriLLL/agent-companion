import { createHostRegistry, validateHostDescriptor } from "../core/host-contract.mjs";
import { antigravityHostAdapter } from "./antigravity/index.mjs";
import { codexHostAdapter } from "./codex/index.mjs";
import { t3CodeHostAdapter } from "./t3-code/index.mjs";

/**
 * Node 端宿主适配器注册表：集中维护所有受支持宿主的描述符、目标匹配、进程发现、会话源与启动配置。
 * 新增宿主（如 T3 Code）只需实现适配器并在此注册，Core 层、targets/injector/supervisor/card-api 均自动适配。
 */

function validateNodeHostAdapter(adapter) {
  if (!adapter || typeof adapter !== "object") {
    throw new TypeError("宿主适配器必须是对象");
  }
  const descriptor = validateHostDescriptor(adapter.descriptor ?? adapter);
  return Object.freeze({
    ...adapter,
    ...descriptor,
    descriptor
  });
}

const registry = createHostRegistry({ validate: validateNodeHostAdapter });

export function registerHost(adapter, options) {
  return registry.registerHost(adapter, options);
}

export function getHost(id) {
  return registry.getHost(id);
}

export function requireHost(id) {
  return registry.requireHost(id);
}

export function hasHost(id) {
  return registry.hasHost(id);
}

export function listHosts() {
  return registry.listHosts();
}

export function unregisterHost(id) {
  return registry.unregisterHost(id);
}

registerHost(codexHostAdapter);
registerHost(antigravityHostAdapter);
registerHost(t3CodeHostAdapter);
