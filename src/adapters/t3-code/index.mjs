import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { parseCodexDebugArgs } from "../../agent/codex-args.mjs";
import { buildCodexLaunchEnvironment, buildProxyLaunchEnv, buildProxyServerArgs } from "../../launcher.mjs";
import { findWindowsProcesses } from "../../platform/processes.mjs";
import { rpcError } from "../../platform/services/errors.mjs";
import { isT3CodeMainProcess, t3CodeDescriptor } from "./descriptor.mjs";
import { createT3CodeQuotaService } from "./quota.mjs";
import { T3CodeSessions } from "./sessions.mjs";

const execFileAsync = promisify(execFile);
export const DEFAULT_T3_CODE_NIGHTLY_APP = "/Applications/T3 Code (Nightly).app";
export const DEFAULT_T3_CODE_APP = "/Applications/T3 Code.app";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const EMBEDDED_SERVER_ARG_PATTERN = /apps[\\/]server[\\/]dist[\\/]bin\.mjs|compileCache\.cjs/i;

export function defaultWindowsT3CodeExecutable({ env = process.env, exists = existsSync } = {}) {
  const winJoin = path.win32.join;
  const localAppData = env.LOCALAPPDATA?.trim() || (env.USERPROFILE ? winJoin(env.USERPROFILE, "AppData", "Local") : "");
  const programFiles = env.ProgramFiles?.trim() || "C:\\Program Files";
  const primary = localAppData
    ? winJoin(localAppData, "Programs", "T3 Code", "T3 Code.exe")
    : winJoin(programFiles, "T3 Code", "T3 Code.exe");
  const candidates = [
    primary,
    localAppData ? winJoin(localAppData, "Programs", "T3 Code (Nightly)", "T3 Code (Nightly).exe") : null,
    winJoin(programFiles, "T3 Code", "T3 Code.exe"),
    winJoin(programFiles, "T3 Code (Nightly)", "T3 Code (Nightly).exe")
  ].filter(Boolean);
  return candidates.find((candidate) => {
    try { return exists(candidate); } catch { return false; }
  }) ?? primary;
}

export function resolveT3CodeAppPath({ env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const override = env.AGENT_COMPANION_T3_CODE_APP || env.AGENT_COMPANION_T3CODE_APP;
  if (platform === "win32") {
    return path.win32.resolve(override || defaultWindowsT3CodeExecutable({ env, exists }));
  }
  if (override) return path.posix.resolve(override);
  const candidates = [DEFAULT_T3_CODE_NIGHTLY_APP, DEFAULT_T3_CODE_APP];
  const existing = candidates.find((candidate) => {
    try { return exists(candidate); } catch { return false; }
  });
  return path.posix.resolve(existing ?? DEFAULT_T3_CODE_APP);
}

export function resolveT3CodeExecutable({ appPath, env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const resolvedApp = appPath ?? resolveT3CodeAppPath({ env, platform, exists });
  if (platform === "win32") return resolvedApp;
  const bundleName = path.posix.basename(resolvedApp, ".app") || "T3 Code";
  return `${resolvedApp}/Contents/MacOS/${bundleName}`;
}

/** 接受本机监听地址（含省略地址，Chromium 默认只监听 127.0.0.1）的调试实例。 */
export function isT3CodeDebugInstance(parsed) {
  return parsed?.known === true
    && Number.isInteger(parsed.debugPort) && parsed.debugPort >= 1 && parsed.debugPort <= 65_535
    && (parsed.debugAddress === null || LOOPBACK.has(parsed.debugAddress));
}

export function parseT3CodeDebugArgs(args = []) {
  let port = null;
  let address = null;
  for (const arg of args) {
    const portMatch = /^--remote-debugging-port=(\d{1,5})$/.exec(arg);
    if (portMatch) port = Number(portMatch[1]);
    const addressMatch = /^--remote-debugging-address=(\S+)$/.exec(arg);
    if (addressMatch) address = addressMatch[1];
  }
  if (!Number.isInteger(port) || port < 1 || port > 65_535) port = null;
  return { port, address, loopback: address === null || LOOPBACK.has(address), proxyPort: parseCodexDebugArgs(args).proxyPort };
}

/** 启动 T3 Code 的参数：本机随机调试端口，开了代理时再加 --proxy-server。 */
export function buildT3CodeLaunchArgs(port, proxyPort = null) {
  return [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", ...buildProxyServerArgs(proxyPort)];
}

/** 列出正在运行的 T3 Code 主进程（显式排除内嵌 server 子进程与 Helper）。 */
export function createT3CodeSnapshot({
  executable,
  env = process.env,
  exists = existsSync,
  execFileImpl = execFileAsync,
  platform = process.platform,
  findWindowsImpl = findWindowsProcesses
} = {}) {
  const targetExecutable = executable ?? resolveT3CodeExecutable({ env, platform, exists });
  if (platform === "win32") {
    return async () => {
      const processes = await findWindowsImpl(targetExecutable, { execFileImpl });
      return processes
        .filter(({ command, arguments: args }) => {
          if (typeof command === "string" && (EMBEDDED_SERVER_ARG_PATTERN.test(command) || /\bELECTRON_RUN_AS_NODE\b/.test(command))) return false;
          if (Array.isArray(args) && args.some((arg) => arg === "--bootstrap-fd" || EMBEDDED_SERVER_ARG_PATTERN.test(arg))) return false;
          return true;
        })
        .map(({ pid, arguments: args }) => ({
          pid,
          ...parseT3CodeDebugArgs(Array.isArray(args) ? args : [])
        }));
    };
  }
  return async () => {
    const { stdout } = await execFileImpl("/bin/ps", ["-axo", "pid=,command="], { timeout: 2000, encoding: "utf8" });
    const apps = [];
    for (const line of String(stdout).split("\n")) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!match) continue;
      const [, pid, command] = match;
      if (!isT3CodeMainProcess(command, targetExecutable)) continue;
      apps.push({
        pid: Number(pid),
        ...parseT3CodeDebugArgs(command.slice(targetExecutable.length).trim().split(/\s+/).filter(Boolean))
      });
    }
    return apps;
  };
}

// T3 Code 的会话由页面路由直接打开（ctx.threads.reveal），不使用系统深链。
export async function openT3CodeThread() {
  throw rpcError("UNSUPPORTED", "请在 T3 Code 侧栏里打开这个会话");
}

export const t3CodeHostAdapter = Object.freeze({
  ...t3CodeDescriptor,
  descriptor: t3CodeDescriptor,
  enabledByDefault: false,
  isPrimary: false,
  createSessions: (options) => new T3CodeSessions(options),
  createQuotaService: (options) => createT3CodeQuotaService(options),
  openThread: openT3CodeThread,
  resolveAppPath: resolveT3CodeAppPath,
  resolveExecutable: resolveT3CodeExecutable,
  buildLaunchArgs: buildT3CodeLaunchArgs,
  buildLaunchEnv: (proxyPort) => (proxyPort === null ? {} : buildProxyLaunchEnv(proxyPort)),
  launchEnvironment: (proxyPort, env) => buildCodexLaunchEnvironment(proxyPort, env),
  parseDebugArgs: parseCodexDebugArgs,
  isDebugInstance: isT3CodeDebugInstance,
  createFallbackSnapshot: createT3CodeSnapshot,
  inspectProxy: async () => ({ supported: false, running: null, proxyPort: null })
});
