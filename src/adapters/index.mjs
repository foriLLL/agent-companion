import { NODE_CAPABILITY_IMPLEMENTATIONS } from "../core/capabilities.mjs";
import {
  assertCapabilityImplementations, createHostRegistry, resolveSessionSourceFactory, validateHostDescriptor
} from "../core/host-contract.mjs";
import { antigravityHostAdapter } from "./antigravity/index.mjs";
import { codexHostAdapter } from "./codex/index.mjs";
import { t3CodeHostAdapter } from "./t3-code/index.mjs";

/**
 * Node 端宿主适配器注册表：集中维护所有受支持宿主的描述符、目标匹配、进程发现、会话源与启动配置。
 * 新增宿主只需实现适配器并在此注册，Core、传输层、桌面监管与 card-api 均自动适配。
 * 注册时校验能力声明与实现一致：声明了能力却缺少实现直接报错（CAPABILITY_NOT_IMPLEMENTED）——
 * 包括后台额度（backendQuota → createQuotaService）与会话数据源的 trace / plan / listRecentUserSessions。
 */

export function validateNodeHostAdapter(adapter) {
  if (!adapter || typeof adapter !== "object") {
    throw new TypeError("宿主适配器必须是对象");
  }
  const descriptor = validateHostDescriptor(adapter.descriptor ?? adapter);
  // 会话数据源工厂与被校验对象同源：之后运行的就是这里校验过的实现。
  const createSessions = resolveSessionSourceFactory(descriptor, adapter);
  const resolved = createSessions ? { ...adapter, createSessions } : adapter;
  assertCapabilityImplementations(descriptor, resolved, NODE_CAPABILITY_IMPLEMENTATIONS);
  return Object.freeze({
    ...resolved,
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

/** 旧调用方式（只有一个宿主时）的顶层参数归属的宿主：注册表里第一个缺省开启的宿主。 */
export function defaultHostId() {
  return listHosts().find((adapter) => adapter.enabledByDefault === true)?.id ?? null;
}

registerHost(codexHostAdapter);
registerHost(antigravityHostAdapter);
registerHost(t3CodeHostAdapter);
