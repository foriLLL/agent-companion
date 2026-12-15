import {
  emptyHostState, hasHostData, sanitizeEvent, sanitizeHosts, sanitizeKeyList, sanitizeLastAttemptAt, sanitizePid, sanitizePort
} from "../core/runtime-state.mjs";

/**
 * runtime.json 旧字段 codec：0.6 之前只有单宿主，宿主状态平铺在文件顶层；随后第二个宿主只加了一个顶层键列表。
 * Swift 设置 App、Windows / Linux 安装器与回滚到旧版本的 agent 仍按这些顶层字段读取，所以：
 * - 读取时把顶层字段解码进通用的 `hosts[hostId]`（顶层显式写出的标量字段优先，已处理实例键取并集）；
 * - 写入时从 `hosts[hostId]` 生成顶层镜像。
 * 旧字段名只出现在这张表里，运行时代码只认 `hosts[hostId]`。
 */
export const LEGACY_HOST_FIELDS = Object.freeze({
  codex: Object.freeze({
    port: "port", pid: "codexPid", key: "codexKey", lastAttemptAt: "lastAttemptAt", lastEvent: "lastEvent", handledKeys: "handledKeys"
  }),
  antigravity: Object.freeze({ handledKeys: "antigravityHandledKeys" })
});

const SANITIZERS = Object.freeze({
  port: sanitizePort,
  pid: sanitizePid,
  key: (value) => (typeof value === "string" ? value : null),
  lastAttemptAt: sanitizeLastAttemptAt,
  lastEvent: sanitizeEvent
});

/** 是否带有任何旧版顶层宿主字段里的端口（旧文件的有效性判断沿用「有端口或有 agentPid」）。 */
export function legacyTopLevelPort(raw) {
  const field = LEGACY_HOST_FIELDS.codex.port;
  return raw && typeof raw === "object" ? sanitizePort(raw[field]) : null;
}

/** 把旧顶层字段解码进 `hosts`，返回只含通用结构的状态。 */
export function decodeLegacyRuntimeState(raw) {
  const hosts = sanitizeHosts(raw?.hosts);
  for (const [hostId, fields] of Object.entries(LEGACY_HOST_FIELDS)) {
    const fromHosts = hosts[hostId];
    const merged = { ...emptyHostState(), ...(fromHosts ?? {}) };
    for (const [field, legacyKey] of Object.entries(fields)) {
      if (field === "handledKeys") {
        merged.handledKeys = sanitizeKeyList([...(fromHosts?.handledKeys ?? []), ...sanitizeKeyList(raw?.[legacyKey])]);
      } else if (Object.hasOwn(raw ?? {}, legacyKey)) {
        merged[field] = SANITIZERS[field](raw[legacyKey]);
      }
    }
    if (fromHosts || hasHostData(merged)) hosts[hostId] = merged;
  }
  return {
    daemonPid: sanitizePid(raw?.daemonPid),
    startedAt: Number.isFinite(Number(raw?.startedAt)) ? Number(raw.startedAt) : null,
    agentPid: sanitizePid(raw?.agentPid),
    hosts
  };
}

/** 从 `hosts` 生成旧顶层镜像（返回新对象，不修改入参）。 */
export function encodeLegacyRuntimeState(state) {
  const next = { ...state };
  for (const [hostId, fields] of Object.entries(LEGACY_HOST_FIELDS)) {
    const entry = state?.hosts?.[hostId] ?? emptyHostState();
    for (const [field, legacyKey] of Object.entries(fields)) {
      next[legacyKey] = field === "handledKeys" ? [...(entry.handledKeys ?? [])] : (entry[field] ?? emptyHostState()[field]);
    }
  }
  return next;
}

export const legacyRuntimeStateCodec = Object.freeze({
  decode: decodeLegacyRuntimeState,
  encode: encodeLegacyRuntimeState
});

const EMPTY_LEGACY_PRIMARY_STATUS = Object.freeze({ running: false, pid: null, attached: false, port: null, proxyPort: null });

/**
 * `agent status` 与设置页的旧状态字段（从 `hosts` 派生）：Swift 设置 App 与 check-host 读 `codex.running / attached / port`
 * 与顶层 `lastEvent`；0.6 的设置页读 `antigravity.attached`。新代码只读 `hosts[hostId]` / `hostStatus`。
 */
export function legacyAgentStatusFields(hosts = {}) {
  const primary = hosts.codex;
  const secondary = hosts.antigravity;
  return {
    codex: primary
      ? { running: primary.running ?? false, pid: primary.pid ?? null, attached: primary.attached, port: primary.port ?? null, proxyPort: primary.proxyPort ?? null }
      : { ...EMPTY_LEGACY_PRIMARY_STATUS },
    lastEvent: primary?.lastEvent ?? null,
    ...(secondary ? { antigravity: { attached: secondary.attached, port: secondary.port ?? null, proxyPort: secondary.proxyPort ?? null, lastEvent: secondary.lastEvent ?? null } } : {})
  };
}
