import { isLoopbackAddress, parseDebugArgs } from "./debug-args.mjs";

/**
 * 三端统一的桌面进程快照 DesktopSnapshot：`{ instances, frontmostPid, inputIdleMs, observedAt }`。
 *
 * instance：`{ pid, key, launchedAt, finishedLaunching, arguments, debugPort, debugAddress, loopback, proxyPort }`
 * - arguments 为 null 表示无法可靠还原 argv（例如 ps 输出带引号），状态机只观察不接管；
 * - 调试端口 / 地址 / 代理由宿主适配器的 parseDebugArgs 从 argv 解析，已解析好的轻量快照可直接给出这些字段。
 *
 * 原生助手的输出（`{ apps, now, frontmostPid, inputIdleMs }`）与只列出实例的数组都在这里归一，
 * 监管器与状态机只处理 DesktopSnapshot。
 */

function finiteOr(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function normalizeInstance(raw, parseArgs) {
  const pid = Number.isInteger(raw?.pid) && raw.pid > 0 ? raw.pid : null;
  if (pid === null) return null;
  const args = Array.isArray(raw.arguments) && raw.arguments.every((arg) => typeof arg === "string") ? [...raw.arguments] : null;
  const parsed = args ? parseArgs(args) : null;
  const debugPort = parsed?.debugPort ?? raw.debugPort ?? raw.port ?? null;
  const debugAddress = parsed ? parsed.debugAddress ?? null : (raw.debugAddress ?? raw.address ?? null);
  const launchedAt = Number.isFinite(raw.launchedAt) ? raw.launchedAt : null;
  return {
    pid,
    key: typeof raw.key === "string" && raw.key ? raw.key : `${pid}:${launchedAt ?? debugPort ?? 0}`,
    launchedAt,
    finishedLaunching: raw.finishedLaunching !== false,
    arguments: args,
    debugPort: Number.isInteger(debugPort) && debugPort >= 1 && debugPort <= 65_535 ? debugPort : null,
    debugAddress: typeof debugAddress === "string" ? debugAddress : null,
    loopback: typeof raw.loopback === "boolean" && !parsed ? raw.loopback : isLoopbackAddress(debugAddress),
    proxyPort: Number.isInteger(parsed?.proxyPort ?? raw.proxyPort) ? (parsed?.proxyPort ?? raw.proxyPort) : null
  };
}

export function isDesktopSnapshot(value) {
  return Boolean(value && typeof value === "object" && Array.isArray(value.instances) && Number.isFinite(value.observedAt));
}

export function toDesktopSnapshot(raw, { parseArgs = parseDebugArgs, now = Date.now } = {}) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.instances) ? raw.instances : Array.isArray(raw?.apps) ? raw.apps : [];
  const instances = list.map((entry) => normalizeInstance(entry, parseArgs)).filter(Boolean);
  const meta = Array.isArray(raw) ? {} : raw ?? {};
  return {
    instances,
    frontmostPid: Number.isInteger(meta.frontmostPid) ? meta.frontmostPid : 0,
    inputIdleMs: finiteOr(meta.inputIdleMs, 0),
    observedAt: finiteOr(meta.observedAt, finiteOr(meta.now, now()))
  };
}

/** 构造 DesktopSnapshot（适配器的进程枚举用）。 */
export function desktopSnapshot(instances, { observedAt = Date.now(), frontmostPid = 0, inputIdleMs = 0 } = {}) {
  return { instances, frontmostPid, inputIdleMs, observedAt };
}
