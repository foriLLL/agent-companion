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

/**
 * 实例身份（连接、状态查询与卸载共用同一判断）。两件事分开表达：
 * - connectable（可安全连接）：快照给出了合法的、只监听本机的调试端口。完整 argv 可用时端口由宿主的 parseDebugArgs 解析；
 *   argv 无法完整还原（arguments 为 null）时，轻量 fallback 快照已解析好的本机端口同样可以安全连接；
 * - relaunchable（可交给状态机接管、自动重开）：必须有完整命令行参数并通过宿主的 isDebugInstance 验证，
 *   arguments 为 null 时一律为 false（只观察、不接管）。
 * isDebugInstance 缺省为「只要合法端口」；状态机与监管器按宿主适配器传入。
 */
export function instanceIdentity(app, { isDebugInstance = null } = {}) {
  if (!app) return { argumentsKnown: false, connectable: false, relaunchable: false, debugPort: null };
  const debugPort = Number.isInteger(app.debugPort) && app.debugPort >= 1 && app.debugPort <= 65_535 ? app.debugPort : null;
  const argumentsKnown = Array.isArray(app.arguments);
  const connectable = debugPort !== null && app.loopback !== false && isLoopbackAddress(app.debugAddress);
  const parsed = { known: argumentsKnown, debugPort, debugAddress: app.debugAddress ?? null, proxyPort: app.proxyPort ?? null };
  const verified = typeof isDebugInstance === "function" ? isDebugInstance(parsed) : debugPort !== null;
  return { argumentsKnown, connectable, relaunchable: argumentsKnown && connectable && verified === true, debugPort };
}

/** 运行状态里记下的连接（key + 端口）是否仍指向快照里同一个、可安全连接的实例。 */
export function isAttachedInstance(app, attachment) {
  if (!app || !attachment || app.key !== attachment.key) return false;
  const { connectable, debugPort } = instanceIdentity(app);
  return connectable && debugPort === attachment.port;
}
