import { setTimeout as sleep } from "node:timers/promises";
import { requireHost } from "../../adapters/index.mjs";

// CDP 传输的目标发现：只认 loopback 调试端口；页面是否属于某个宿主由该宿主描述符上的
// isAppTarget / filterMainTargets 决定（这两项是 CDP 专属信息，Core 描述符不强制要求）。

const REQUEST_TIMEOUT_MS = 2_000;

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

/** 浏览器级 CDP 端点（/json/version 的 webSocketDebuggerUrl），用于订阅 Target 事件；拿不到时为 null。 */
export async function browserWebSocketUrl(port, { fetchImpl = fetch, signal } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/json/version`, {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if (!response.ok) return null;
    const url = (await response.json())?.webSocketDebuggerUrl;
    return typeof url === "string" && url ? url : null;
  } catch { return null; }
}

/** 宿主描述符 → CDP 目标匹配规格；描述符没有提供 CDP 目标匹配时抛 UNSUPPORTED（该宿主不走 CDP 传输）。 */
export function cdpTargetSpec(descriptor) {
  if (typeof descriptor?.isAppTarget !== "function" || typeof descriptor?.filterMainTargets !== "function") {
    throw Object.assign(new TypeError(`宿主 ${descriptor?.id} 不支持 CDP 传输：缺少 isAppTarget / filterMainTargets`), {
      code: "UNSUPPORTED", hostId: descriptor?.id ?? null
    });
  }
  return Object.freeze({
    id: descriptor.id,
    name: descriptor.displayName,
    isAppTarget: descriptor.isAppTarget,
    filterMainTargets: descriptor.filterMainTargets
  });
}

/** 从宿主注册表获取目标匹配规格；未知宿主抛 UNKNOWN_HOST。 */
export function hostTargets(host) {
  return cdpTargetSpec(requireHost(host));
}

export async function waitForHostTargets(port, { timeoutMs = 30_000, intervalMs = 300, signal, listTargets = listCdpTargets, host } = {}) {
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
