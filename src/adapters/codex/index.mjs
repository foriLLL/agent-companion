import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { isCompanionDebugInstance, parseCodexDebugArgs } from "../../agent/codex-args.mjs";
import {
  DEFAULT_CODEX_EXECUTABLE,
  buildCodexLaunchArgs,
  buildCodexLaunchEnvironment,
  buildProxyLaunchEnv,
  defaultCodexExecutable,
  detectCodexProxy
} from "../../launcher.mjs";
import { defaultWindowsCodexExecutable, findLinuxCodexProcesses, findWindowsProcesses } from "../../platform/processes.mjs";
import { rpcError } from "../../platform/services/errors.mjs";
import { codexDescriptor, isCodexMainProcess } from "./descriptor.mjs";
import { createPlanHint } from "./plan-hint.mjs";
import { CodexSessions } from "./sessions.mjs";

const execFileAsync = promisify(execFile);

export function resolveCodexAppPath({ env = process.env, platform = process.platform } = {}) {
  if (platform === "win32") {
    return resolve(env.AGENT_COMPANION_CODEX_APP || env.AGENT_COMPANION_CODEX_EXECUTABLE || defaultWindowsCodexExecutable({ env }));
  }
  return resolve(env.AGENT_COMPANION_CODEX_APP || defaultCodexExecutable("darwin").replace(/\/Contents\/MacOS\/[^/]+$/, ""));
}

export function resolveCodexExecutable({ appPath, env = process.env, platform = process.platform } = {}) {
  if (platform === "linux") {
    return resolve(env.AGENT_COMPANION_CODEX_EXECUTABLE || defaultCodexExecutable("linux"));
  }
  const resolvedApp = appPath ?? resolveCodexAppPath({ env, platform });
  if (platform === "win32") return resolvedApp;
  return `${resolvedApp}/Contents/MacOS/${DEFAULT_CODEX_EXECUTABLE.split("/").at(-1)}`;
}

// Codex 的会话深链由桌面端注册（macOS / Windows 可用）；侧栏里找不到条目时作为兜底。
export async function openCodexThread(id, { platform = process.platform, execFileImpl = execFileAsync } = {}) {
  if (platform === "darwin") {
    await execFileImpl("/usr/bin/open", [`codex://threads/${id}`], { timeout: 5000 });
    return;
  }
  if (platform === "win32") {
    await execFileImpl("rundll32.exe", ["url.dll,FileProtocolHandler", `codex://threads/${id}`], { timeout: 5000, windowsHide: true });
    return;
  }
  throw rpcError("UNSUPPORTED", "此系统暂不支持从看板打开会话");
}

export function createCodexPollingSnapshot({
  executable = DEFAULT_CODEX_EXECUTABLE, execFileImpl = execFileAsync, now = Date.now,
  platform = process.platform, findLinuxImpl = findLinuxCodexProcesses, findWindowsImpl = findWindowsProcesses
} = {}) {
  if (platform === "linux") {
    // Linux 没有原生助手：不判断前台与输入，只用于识别与 attach，不自动重开。
    return async () => ({
      apps: (await findLinuxImpl(executable)).map((app) => ({ ...app, finishedLaunching: true })),
      frontmostPid: 0, inputStamp: "0:0:0:0:0", inputIdleMs: 0, now: now()
    });
  }
  if (platform === "win32") {
    return async () => ({
      apps: (await findWindowsImpl(executable, { execFileImpl })).map((app) => ({ ...app, finishedLaunching: true })),
      frontmostPid: 0, inputStamp: "0:0:0:0:0", inputIdleMs: 0, now: now()
    });
  }
  return async () => {
    // lstart 按 locale 输出（中文系统是「四 11月/26 …」），固定 C locale 才能按英文格式解析。
    const { stdout } = await execFileImpl("/bin/ps", ["-axo", "pid=,lstart=,command="], {
      timeout: 2000, encoding: "utf8", env: { ...process.env, LC_ALL: "C" }
    });
    const apps = [];
    for (const line of String(stdout).split("\n")) {
      const match = line.match(/^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/);
      if (!match) continue;
      const [, pidText, date, command] = match;
      if (!isCodexMainProcess(command, executable)) continue;
      const pid = Number(pidText);
      const launchedAt = Date.parse(date);
      if (!Number.isFinite(launchedAt)) throw new Error("无法读取 Codex 进程启动时间");
      const suffix = command.slice(executable.length).trim();
      // ps 无法还原带引号或转义的 argv；无法确认的实例只观察，不接管。
      const args = /["'\\]/.test(suffix) ? null : suffix ? suffix.split(/\s+/) : [];
      apps.push({ pid, key: `${pid}:${launchedAt}`, launchedAt, finishedLaunching: true, arguments: args });
    }
    return { apps, frontmostPid: 0, inputStamp: "0:0:0:0:0", inputIdleMs: 0, now: now() };
  };
}

export const codexHostAdapter = Object.freeze({
  ...codexDescriptor,
  descriptor: codexDescriptor,
  enabledByDefault: true,
  isPrimary: true,
  createSessions: (options) => new CodexSessions(options),
  openThread: openCodexThread,
  createPlanHint,
  resolveAppPath: resolveCodexAppPath,
  resolveExecutable: resolveCodexExecutable,
  buildLaunchArgs: buildCodexLaunchArgs,
  buildLaunchEnv: (proxyPort) => buildProxyLaunchEnv(proxyPort),
  launchEnvironment: (proxyPort, env) => buildCodexLaunchEnvironment(proxyPort, env),
  parseDebugArgs: parseCodexDebugArgs,
  isDebugInstance: isCompanionDebugInstance,
  createFallbackSnapshot: createCodexPollingSnapshot,
  inspectProxy: (options) => detectCodexProxy(options)
});
