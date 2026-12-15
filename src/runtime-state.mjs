import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { HOST_ID_PATTERN } from "./core/capabilities.mjs";
import { companionDataDir } from "./platform/paths.mjs";
import { replaceFile } from "./platform/replace-file.mjs";

/**
 * 运行时状态文件：记录常驻 agent 与各宿主的调试端口、PID、冷却时间、最近事件与已处理实例键。
 * 通用结构存在 `hosts[hostId]`，同时向后兼容并迁移旧顶层字段（`handledKeys` / `antigravityHandledKeys` /
 * `codexPid` / `codexKey` / `port` / `lastAttemptAt` / `lastEvent`）。权限 0600。
 */
export function defaultRuntimeStatePath(home = homedir()) {
  return join(companionDataDir(home), "runtime.json");
}

function sanitizePort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65_535 ? value : null;
}

function sanitizePid(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

const PROCESS_KEY = /^\d+:\d+$/;
const MAX_HANDLED_KEYS = 32;

function sanitizeKeyList(value) {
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

function sanitizeEvent(value) {
  return typeof value?.event === "string" && Number.isFinite(value.at)
    ? { event: value.event, at: value.at }
    : null;
}

function sanitizeHostEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  return {
    port: sanitizePort(entry.port),
    pid: sanitizePid(entry.pid),
    key: typeof entry.key === "string" ? entry.key : null,
    lastAttemptAt: Number.isFinite(entry.lastAttemptAt) && entry.lastAttemptAt >= 0 ? entry.lastAttemptAt : 0,
    lastEvent: sanitizeEvent(entry.lastEvent),
    handledKeys: sanitizeKeyList(entry.handledKeys)
  };
}

function hasHostData(entry) {
  return Boolean(entry && (
    entry.port !== null || entry.pid !== null || entry.key !== null
    || entry.lastAttemptAt > 0 || entry.lastEvent !== null || entry.handledKeys.length > 0
  ));
}

function emptyHostState() {
  return { port: null, pid: null, key: null, lastAttemptAt: 0, lastEvent: null, handledKeys: [] };
}

export function normalizeRuntimeState(value) {
  if (!value || typeof value !== "object") return null;
  const rawHosts = value.hosts && typeof value.hosts === "object" && !Array.isArray(value.hosts) ? value.hosts : null;
  const hosts = {};
  if (rawHosts) {
    for (const [hostId, rawEntry] of Object.entries(rawHosts)) {
      if (!HOST_ID_PATTERN.test(hostId)) continue;
      const sanitized = sanitizeHostEntry(rawEntry);
      if (sanitized) hosts[hostId] = sanitized;
    }
  }

  const topPort = sanitizePort(value.port);
  const topCodexPid = sanitizePid(value.codexPid);
  const topCodexKey = typeof value.codexKey === "string" ? value.codexKey : null;
  const topLastAttemptAt = Number.isFinite(value.lastAttemptAt) && value.lastAttemptAt >= 0 ? value.lastAttemptAt : 0;
  const topLastEvent = sanitizeEvent(value.lastEvent);
  const topHandledKeys = sanitizeKeyList(value.handledKeys);
  const topAntigravityKeys = sanitizeKeyList(value.antigravityHandledKeys);

  const hasAnyHostPort = Object.values(hosts).some((entry) => entry.port !== null);
  // agent 在宿主未启动时也要保存冷却时间，不能再要求始终有 CDP 端口。
  if (topPort === null && !hasAnyHostPort && !Object.hasOwn(value, "agentPid")) return null;

  // 兼容旧版顶层字段，双向同步到 hosts.codex 与 hosts.antigravity。
  const codexFromHosts = hosts.codex;
  const mergedCodex = {
    port: Object.hasOwn(value, "port") ? topPort : (codexFromHosts?.port ?? null),
    pid: Object.hasOwn(value, "codexPid") ? topCodexPid : (codexFromHosts?.pid ?? null),
    key: Object.hasOwn(value, "codexKey") ? topCodexKey : (codexFromHosts?.key ?? null),
    lastAttemptAt: Object.hasOwn(value, "lastAttemptAt") ? topLastAttemptAt : (codexFromHosts?.lastAttemptAt ?? 0),
    lastEvent: Object.hasOwn(value, "lastEvent") ? topLastEvent : (codexFromHosts?.lastEvent ?? null),
    handledKeys: sanitizeKeyList([...(codexFromHosts?.handledKeys ?? []), ...topHandledKeys])
  };
  if (hasHostData(mergedCodex) || codexFromHosts) hosts.codex = mergedCodex;

  const agyFromHosts = hosts.antigravity;
  const mergedAgyKeys = sanitizeKeyList([...(agyFromHosts?.handledKeys ?? []), ...topAntigravityKeys]);
  if (agyFromHosts) {
    hosts.antigravity = { ...agyFromHosts, handledKeys: mergedAgyKeys };
  } else if (mergedAgyKeys.length > 0) {
    hosts.antigravity = { ...emptyHostState(), handledKeys: mergedAgyKeys };
  }

  return {
    port: mergedCodex.port,
    codexPid: mergedCodex.pid,
    daemonPid: sanitizePid(value.daemonPid),
    startedAt: Number.isFinite(Number(value.startedAt)) ? Number(value.startedAt) : null,
    agentPid: sanitizePid(value.agentPid),
    lastAttemptAt: mergedCodex.lastAttemptAt,
    lastEvent: mergedCodex.lastEvent,
    codexKey: mergedCodex.key,
    handledKeys: mergedCodex.handledKeys,
    antigravityHandledKeys: hosts.antigravity?.handledKeys ?? [],
    hosts
  };
}

/** 读取某个宿主的归一化运行状态（缺失时返回空状态，并兼容旧顶层字段）。 */
export function readHostState(state, hostId) {
  if (!state || typeof state !== "object" || typeof hostId !== "string") return emptyHostState();
  const normalized = state.hosts ? state : normalizeRuntimeState(state);
  const entry = normalized?.hosts?.[hostId];
  return entry ? { ...entry, handledKeys: [...entry.handledKeys] } : emptyHostState();
}

/** 将某个宿主的增量更新合并到运行状态，自动保持 hosts[hostId] 与兼容顶层字段一致。 */
export function mergeHostState(state, hostId, patch = {}) {
  const base = state && typeof state === "object" ? state : {};
  const previous = readHostState(base, hostId);
  const nextEntry = {
    ...previous,
    ...patch,
    ...(patch.handledKeys !== undefined ? { handledKeys: sanitizeKeyList(patch.handledKeys) } : {})
  };
  const nextHosts = { ...(base.hosts ?? {}), [hostId]: nextEntry };
  const next = { ...base, hosts: nextHosts };
  if (hostId === "codex") {
    next.port = nextEntry.port;
    next.codexPid = nextEntry.pid;
    next.codexKey = nextEntry.key;
    next.lastAttemptAt = nextEntry.lastAttemptAt;
    next.lastEvent = nextEntry.lastEvent;
    next.handledKeys = nextEntry.handledKeys;
  } else if (hostId === "antigravity") {
    next.antigravityHandledKeys = nextEntry.handledKeys;
  }
  return next;
}

/**
 * 判断一个 pid 是否仍存活（signal 0 不真正发信号，只做存在性/权限探测）。
 * 注意：受 pid 复用影响，仅作启发式使用。
 */
export function pidIsAlive(pid, killImpl = process.kill.bind(process)) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killImpl(pid, 0);
    return true;
  } catch (error) {
    // EPERM：进程存在但无权限（仍算存活）；ESRCH：不存在。
    return error?.code === "EPERM";
  }
}

export class RuntimeState {
  constructor(options = {}) {
    this.path = options.path ?? defaultRuntimeStatePath();
    this.randomUUIDImpl = options.randomUUIDImpl ?? randomUUID;
  }

  async load() {
    let raw;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
    try {
      return normalizeRuntimeState(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async save(state) {
    const normalized = normalizeRuntimeState(state);
    if (!normalized) throw new Error("无效运行时状态：缺少有效端口");
    const directory = dirname(this.path);
    await mkdir(directory, { recursive: true });
    const temporary = join(directory, `.runtime-${process.pid}-${this.randomUUIDImpl()}.tmp`);
    try {
      await writeFile(temporary, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      await replaceFile(temporary, this.path);
      await chmod(this.path, 0o600);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
    return normalized;
  }

  async clear() {
    await unlink(this.path).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
  }
}
