import { HOST_ID_PATTERN } from "./capabilities.mjs";

/**
 * 按 hostId 隔离的运行时状态（纯逻辑，不读写文件、不认识具体宿主）。
 *
 * 结构：`{ agentPid, daemonPid, startedAt, hosts: { [hostId]: HostState } }`，
 * HostState = `{ port, pid, key, lastAttemptAt, lastEvent, handledKeys }`。
 * 旧版本写在顶层的宿主字段由调用方提供的 codec 负责解码 / 镜像（见 src/platform/legacy-runtime-state.mjs）。
 */

const PROCESS_KEY = /^\d+:\d+$/;
export const MAX_HANDLED_KEYS = 32;

export function sanitizePort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65_535 ? value : null;
}

export function sanitizePid(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

export function sanitizeKeyList(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const keys = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !PROCESS_KEY.test(entry) || seen.has(entry)) continue;
    seen.add(entry);
    keys.push(entry);
  }
  return keys.slice(-MAX_HANDLED_KEYS);
}

/** 追加已处理实例键；没有新增时返回 null（调用方据此跳过写盘）。 */
export function mergeHandledKeys(existing = [], additions = []) {
  const list = sanitizeKeyList(existing);
  let changed = false;
  for (const key of additions) {
    if (typeof key !== "string" || !PROCESS_KEY.test(key) || list.includes(key)) continue;
    list.push(key);
    changed = true;
  }
  return changed ? list.slice(-MAX_HANDLED_KEYS) : null;
}

export function sanitizeEvent(value) {
  return typeof value?.event === "string" && Number.isFinite(value.at)
    ? { event: value.event, at: value.at }
    : null;
}

export function sanitizeLastAttemptAt(value) {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

export function emptyHostState() {
  return { port: null, pid: null, key: null, lastAttemptAt: 0, lastEvent: null, handledKeys: [] };
}

export function sanitizeHostEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  return {
    port: sanitizePort(entry.port),
    pid: sanitizePid(entry.pid),
    key: typeof entry.key === "string" ? entry.key : null,
    lastAttemptAt: sanitizeLastAttemptAt(entry.lastAttemptAt),
    lastEvent: sanitizeEvent(entry.lastEvent),
    handledKeys: sanitizeKeyList(entry.handledKeys)
  };
}

export function hasHostData(entry) {
  return Boolean(entry && (
    entry.port !== null || entry.pid !== null || entry.key !== null
    || entry.lastAttemptAt > 0 || entry.lastEvent !== null || entry.handledKeys.length > 0
  ));
}

/** 归一化 `hosts` 映射：丢弃非法宿主 id 与非对象条目。 */
export function sanitizeHosts(rawHosts) {
  const hosts = {};
  if (!rawHosts || typeof rawHosts !== "object" || Array.isArray(rawHosts)) return hosts;
  for (const [hostId, rawEntry] of Object.entries(rawHosts)) {
    if (!HOST_ID_PATTERN.test(hostId)) continue;
    const sanitized = sanitizeHostEntry(rawEntry);
    if (sanitized) hosts[hostId] = sanitized;
  }
  return hosts;
}

/** 读取某个宿主的运行状态副本（缺失时返回空状态）。 */
export function readHostState(state, hostId) {
  const entry = state?.hosts?.[hostId];
  if (typeof hostId !== "string" || !entry) return emptyHostState();
  const sanitized = sanitizeHostEntry(entry) ?? emptyHostState();
  return { ...sanitized, handledKeys: [...sanitized.handledKeys] };
}

/** 把某个宿主的增量更新合并进运行状态（不改动其它宿主，也不认识任何旧字段）。 */
export function mergeHostState(state, hostId, patch = {}) {
  const base = state && typeof state === "object" ? state : {};
  const previous = readHostState(base, hostId);
  const nextEntry = {
    ...previous,
    ...patch,
    ...(patch.handledKeys !== undefined ? { handledKeys: sanitizeKeyList(patch.handledKeys) } : {})
  };
  return { ...base, hosts: { ...(base.hosts ?? {}), [hostId]: nextEntry } };
}

/** 清空全部宿主的连接信息（端口 / PID / 实例键），保留冷却时间、最近事件与已处理实例。 */
export function clearHostAttachments(state) {
  let next = state && typeof state === "object" ? state : {};
  for (const hostId of Object.keys(next.hosts ?? {})) {
    next = mergeHostState(next, hostId, { port: null, pid: null, key: null });
  }
  return next;
}

const identityCodec = Object.freeze({ encode: (state) => state });

/**
 * 运行时状态串行写入器：所有宿主共享同一份状态与写队列，后写的增量总是基于前一次成功写入的结果。
 * store 只需提供 `save(state)`；codec.encode 在落盘前把通用结构转换成文件格式（例如补写旧字段镜像）。
 * 写入失败向调用方传播，内存状态保持为上一次成功写入的值。
 */
export function createRuntimeStateWriter({ store, initialState = null, codec = identityCodec } = {}) {
  if (typeof store?.save !== "function") throw new TypeError("运行时状态写入器需要 store.save(state)");
  let state = initialState && typeof initialState === "object" ? initialState : {};
  let writes = Promise.resolve();

  function update(patchOrUpdater) {
    const operation = writes.then(async () => {
      const patch = typeof patchOrUpdater === "function" ? patchOrUpdater(state) : patchOrUpdater;
      if (!patch) return state;
      const next = { ...state, ...patch };
      await store.save(codec.encode(next));
      state = next;
      return state;
    });
    writes = operation.catch(() => {});
    return operation;
  }

  function updateHost(hostId, patchOrUpdater) {
    return update((current) => {
      const patch = typeof patchOrUpdater === "function"
        ? patchOrUpdater(readHostState(current, hostId), current)
        : patchOrUpdater;
      return patch ? mergeHostState(current, hostId, patch) : null;
    });
  }

  function rememberHostKeys(hostId, keys) {
    return updateHost(hostId, (host) => {
      const handledKeys = mergeHandledKeys(host.handledKeys, keys);
      return handledKeys ? { handledKeys } : null;
    });
  }

  return Object.freeze({
    get state() { return state; },
    update,
    updateHost,
    rememberHostKeys,
    host: (hostId) => readHostState(state, hostId),
    flush: () => writes
  });
}
