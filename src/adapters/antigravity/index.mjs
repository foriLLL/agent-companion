import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { parseCodexDebugArgs } from "../../agent/codex-args.mjs";
import { buildCodexLaunchEnvironment, buildProxyLaunchEnv, buildProxyServerArgs } from "../../launcher.mjs";
import { defaultWindowsAntigravityExecutable, findWindowsProcesses } from "../../platform/processes.mjs";
import { rpcError } from "../../platform/services/errors.mjs";
import { antigravityDescriptor, isAntigravityMainProcess } from "./descriptor.mjs";
import { AntigravitySessions } from "./sessions.mjs";

const execFileAsync = promisify(execFile);
export const DEFAULT_ANTIGRAVITY_APP = "/Applications/Antigravity.app";
export const DEFAULT_ANTIGRAVITY_EXECUTABLE = `${DEFAULT_ANTIGRAVITY_APP}/Contents/MacOS/Antigravity`;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function resolveAntigravityAppPath({ env = process.env, platform = process.platform } = {}) {
  if (platform === "win32") {
    return path.win32.resolve(env.AGENT_COMPANION_ANTIGRAVITY_APP || defaultWindowsAntigravityExecutable({ env }));
  }
  return path.posix.resolve(env.AGENT_COMPANION_ANTIGRAVITY_APP || DEFAULT_ANTIGRAVITY_APP);
}

export function resolveAntigravityExecutable({ appPath, env = process.env, platform = process.platform } = {}) {
  const resolvedApp = appPath ?? resolveAntigravityAppPath({ env, platform });
  return platform === "win32" ? resolvedApp : `${resolvedApp}/Contents/MacOS/Antigravity`;
}

/** 接受本机监听地址（含省略地址，Chromium 默认只监听 127.0.0.1）的调试实例。 */
export function isAntigravityDebugInstance(parsed) {
  return parsed?.known === true
    && Number.isInteger(parsed.debugPort) && parsed.debugPort >= 1 && parsed.debugPort <= 65_535
    && (parsed.debugAddress === null || LOOPBACK.has(parsed.debugAddress));
}

/**
 * 从主进程参数里读调试端口、监听地址与本机代理端口；没带端口为 null。地址缺省时 Chromium 只监听 127.0.0.1。
 * 代理只认 Companion 写入的 loopback 形式（--proxy-server=http://127.0.0.1:<port>）。
 */
export function parseAntigravityDebugArgs(args = []) {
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

/** 启动 Antigravity 的参数：本机随机调试端口，开了代理时再加 --proxy-server。 */
export function buildAntigravityLaunchArgs(port, proxyPort = null) {
  return [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", ...buildProxyServerArgs(proxyPort)];
}

/** 列出正在运行的 Antigravity 主进程（不含 Helper 子进程与 Node sidecar）。 */
export function createAntigravitySnapshot({
  executable, execFileImpl = execFileAsync, platform = process.platform, findWindowsImpl = findWindowsProcesses
} = {}) {
  const targetExecutable = executable ?? (platform === "win32" ? defaultWindowsAntigravityExecutable() : DEFAULT_ANTIGRAVITY_EXECUTABLE);
  if (platform === "win32") {
    return async () => {
      const processes = await findWindowsImpl(targetExecutable, { execFileImpl });
      return processes.map(({ pid, arguments: args }) => ({
        pid,
        ...parseAntigravityDebugArgs(Array.isArray(args) ? args : [])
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
      if (!isAntigravityMainProcess(command, targetExecutable)) continue;
      apps.push({ pid: Number(pid), ...parseAntigravityDebugArgs(command.slice(targetExecutable.length).trim().split(/\s+/).filter(Boolean)) });
    }
    return apps;
  };
}

// Antigravity 的会话由页面里的路由直接打开（ctx.threads.reveal），没有可用的深链。
export async function openAntigravityThread() {
  throw rpcError("UNSUPPORTED", "请在 Antigravity 侧栏里打开这个会话");
}

export const antigravityHostAdapter = Object.freeze({
  ...antigravityDescriptor,
  descriptor: antigravityDescriptor,
  enabledByDefault: false,
  isPrimary: false,
  createSessions: (options) => new AntigravitySessions(options),
  openThread: openAntigravityThread,
  resolveAppPath: resolveAntigravityAppPath,
  resolveExecutable: resolveAntigravityExecutable,
  buildLaunchArgs: buildAntigravityLaunchArgs,
  // Antigravity 没开代理时不动环境变量，照旧继承；开了代理时注入 HTTP(S)_PROXY。
  buildLaunchEnv: (proxyPort) => (proxyPort === null ? {} : buildProxyLaunchEnv(proxyPort)),
  launchEnvironment: (proxyPort, env) => buildCodexLaunchEnvironment(proxyPort, env),
  parseDebugArgs: parseCodexDebugArgs,
  isDebugInstance: isAntigravityDebugInstance,
  createFallbackSnapshot: createAntigravitySnapshot,
  inspectProxy: async () => ({ supported: false, running: null, proxyPort: null })
});
