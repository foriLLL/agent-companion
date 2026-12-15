import { setTimeout as sleep } from "node:timers/promises";
import { getHost, listHosts, requireHost } from "./adapters/index.mjs";
import { filterAntigravityTargets, isAntigravityHubTarget } from "./adapters/antigravity/descriptor.mjs";
import { filterCodexTargets, isCodexAppTarget } from "./adapters/codex/descriptor.mjs";
import { filterT3CodeTargets, isT3CodeAppTarget } from "./adapters/t3-code/descriptor.mjs";

const REQUEST_TIMEOUT_MS = 2_000;

export {
  isCodexAppTarget, filterCodexTargets,
  isAntigravityHubTarget, filterAntigravityTargets,
  isT3CodeAppTarget, filterT3CodeTargets
};

export async function listCdpTargets(port, { fetchImpl = fetch, signal } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new TypeError(`无效 CDP 端口：${port}`);
  }

  const response = await fetchImpl(`http://127.0.0.1:${port}/json/list`, {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error(`CDP target 查询失败：HTTP ${response.status}`);

  const targets = await response.json();
  if (!Array.isArray(targets)) throw new Error("CDP target 响应不是数组");
  return targets;
}

function toTargetSpec(adapter) {
  return Object.freeze({
    id: adapter.id,
    name: adapter.displayName,
    isAppTarget: adapter.isAppTarget,
    filterTargets: adapter.filterMainTargets,
    filterMainTargets: adapter.filterMainTargets,
    isMainProcess: adapter.isMainProcess
  });
}

// 兼容视图：从宿主注册表动态映射，不再写死双宿主表。
export const HOST_TARGETS = new Proxy(Object.create(null), {
  get(_target, prop) {
    if (typeof prop !== "string") return undefined;
    const adapter = getHost(prop);
    return adapter ? toTargetSpec(adapter) : undefined;
  },
  has(_target, prop) {
    return typeof prop === "string" && Boolean(getHost(prop));
  },
  ownKeys() {
    return listHosts().map((adapter) => adapter.id);
  },
  getOwnPropertyDescriptor(_target, prop) {
    if (typeof prop !== "string") return undefined;
    const adapter = getHost(prop);
    if (!adapter) return undefined;
    return { enumerable: true, configurable: true, value: toTargetSpec(adapter) };
  }
});

/** 从宿主注册表获取目标匹配规格；未知宿主显式抛出带 code: "UNKNOWN_HOST" 的错误。 */
export function hostTargets(host = "codex") {
  return toTargetSpec(requireHost(host));
}

export async function waitForHostTargets(port, { timeoutMs = 30_000, intervalMs = 300, signal, listTargets = listCdpTargets, host = "codex" } = {}) {
  const { filterMainTargets, name } = hostTargets(host);
  const deadline = Date.now() + timeoutMs;
  let lastError;

  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    try {
      const targets = filterMainTargets(await listTargets(port, { signal }));
      signal?.throwIfAborted();
      if (targets.length > 0) return targets;
    } catch (error) {
      signal?.throwIfAborted();
      lastError = error;
    }
    await sleep(intervalMs, undefined, { signal });
  }

  const suffix = lastError ? `；最后错误：${lastError.message}` : "";
  throw new Error(`等待 ${name} renderer 超时（端口 ${port}）${suffix}`);
}

// 兼容旧名称。
export const waitForCodexTargets = waitForHostTargets;
