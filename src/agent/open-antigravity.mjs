import { execFile, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { buildCodexLaunchEnvironment, buildProxyLaunchEnv, configuredProxyPort, reserveLoopbackPort, sanitizeElectronLaunchEnv } from "../launcher.mjs";
import {
  buildAntigravityLaunchArgs,
  createAntigravitySnapshot,
  DEFAULT_ANTIGRAVITY_APP as HOST_DEFAULT_APP,
  DEFAULT_ANTIGRAVITY_EXECUTABLE,
  resolveAntigravityAppPath
} from "../adapters/antigravity/index.mjs";
import { toDesktopSnapshot } from "../adapters/shared/desktop/snapshot.mjs";

const execFileAsync = promisify(execFile);
export const DEFAULT_ANTIGRAVITY_APP = HOST_DEFAULT_APP;

const WINDOWS_GRACEFUL_CLOSE_SCRIPT = [
  "$targetPid = [int]$env:AGENT_COMPANION_CLOSE_PID",
  "$proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue",
  "if ($proc) { [void]$proc.CloseMainWindow() }"
].join("; ");

/**
 * 以本机随机调试端口打开 Antigravity，后台服务看到后自动注入卡片。
 * - 已经带本机调试端口在运行：什么都不做；
 * - 在运行但没带端口（或端口开在非本机地址）：默认不动，restart 时先正常退出（和在菜单里点退出一样，绝不强杀）再打开；
 * 退出等不到（例如弹了「有未完成的任务」确认框）就报错，让用户自己处理。
 * 设置里开了「通过代理启动」时同样带上本机代理：--proxy-server 与 HTTP(S)_PROXY。
 */
export async function openAntigravity({
  restart = false, appPath, executable, snapshot, reservePort = reserveLoopbackPort, configStore = null,
  execFileImpl = execFileAsync, spawnImpl = spawn, sleepImpl = (ms) => sleep(ms), quitTimeoutMs = 20_000, pollMs = 300,
  platform = process.platform, env = process.env, logger = console
} = {}) {
  if (platform !== "darwin" && platform !== "win32") {
    throw Object.assign(new Error("目前只支持 macOS 和 Windows 版 Antigravity"), { code: "UNSUPPORTED" });
  }
  const targetApp = appPath ?? (platform === "win32" ? resolveAntigravityAppPath({ env, platform: "win32" }) : DEFAULT_ANTIGRAVITY_APP);
  const targetExecutable = executable ?? (platform === "win32" ? targetApp : DEFAULT_ANTIGRAVITY_EXECUTABLE);
  const readSnapshot = snapshot ?? createAntigravitySnapshot({ executable: targetExecutable, execFileImpl, platform });

  const instances = async () => toDesktopSnapshot(await readSnapshot()).instances;
  const apps = await instances();
  const ready = apps.find((app) => app.debugPort !== null && app.loopback);
  if (ready) return { launched: false, reason: "already-running", pid: ready.pid, port: ready.debugPort };
  if (apps.length) {
    if (!restart) return { launched: false, reason: "needs-restart", pid: apps[0].pid };
    if (platform === "win32") {
      for (const app of apps) {
        await execFileImpl("powershell.exe", [
          "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", WINDOWS_GRACEFUL_CLOSE_SCRIPT
        ], {
          timeout: 10_000,
          windowsHide: true,
          env: { ...env, AGENT_COMPANION_CLOSE_PID: String(app.pid) }
        });
      }
    } else {
      // 应用路径作为参数传给脚本，不拼进 AppleScript 源码。
      await execFileImpl("/usr/bin/osascript", ["-e", "on run argv\ntell application (item 1 of argv) to quit\nend run", targetApp], { timeout: 10_000 });
    }
    const deadline = Date.now() + quitTimeoutMs;
    while ((await instances()).length) {
      if (Date.now() >= deadline) throw Object.assign(new Error("Antigravity 没有退出，请手动退出后再试"), { code: "QUIT_TIMEOUT" });
      await sleepImpl(pollMs);
    }
  }
  let proxyPort = null;
  if (configStore) {
    try { proxyPort = configuredProxyPort(await configStore.loadV2()); }
    catch (error) { logger?.warn?.(`[agent-companion] 读取代理配置失败，按直连启动 Antigravity：${error?.message ?? error}`); }
  }
  const port = await reservePort();
  const launchArgs = buildAntigravityLaunchArgs(port, proxyPort);
  if (platform === "win32") {
    const child = spawnImpl(targetApp, launchArgs, {
      detached: true,
      stdio: "ignore",
      env: buildCodexLaunchEnvironment(proxyPort, env)
    });
    child.unref?.();
  } else {
    const envArgs = proxyPort === null ? [] : Object.entries(buildProxyLaunchEnv(proxyPort).env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
    await execFileImpl("/usr/bin/open", ["-a", targetApp, ...envArgs, "--args", ...launchArgs], {
      timeout: 10_000,
      env: sanitizeElectronLaunchEnv(env)
    });
  }
  return { launched: true, port, restarted: apps.length > 0, ...(proxyPort === null ? {} : { proxyPort }) };
}
