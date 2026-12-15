import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, unlink, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { companionDataDir } from "../platform/paths.mjs";
import { replaceFile } from "../platform/replace-file.mjs";

const execFileAsync = promisify(execFile);

export const WINDOWS_TASK_NAME = "Agent Companion";
export const WINDOWS_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
export const WINDOWS_RUNNER_MUTEX = "Local\\AgentCompanionRunnerMutex";
export const WINDOWS_RUNNER_STOP_EVENT = "Local\\AgentCompanionRunnerStop";

export function resolveWindowsUserId(env = process.env) {
  const username = env.USERNAME?.trim() || (() => { try { return userInfo().username; } catch { return ""; } })();
  const domain = env.USERDOMAIN?.trim();
  if (domain && username) return `${domain}\\${username}`;
  return username || null;
}

function sanitizeId(label) {
  return String(label).replace(/[^A-Za-z0-9._-]/g, "_");
}

function xmlEscape(text) {
  return String(text).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&apos;"
  }[char]));
}

function quoteWindowsArg(arg) {
  const value = String(arg);
  if (!value) return "\"\"";
  if (!/[\s"]/.test(value)) return value;
  return `"${value.replace(/(\\*)"/g, "$1$1\\\"").replace(/(\\+)$/, "$1$1")}"`;
}

export function windowsLocations({ home = homedir(), env, label } = {}) {
  const winDataDir = companionDataDir(home, { platform: "win32", env });
  // 在 macOS / Linux 上用 POSIX 临时目录测 Windows 流程时，避免 win32 反斜杠在当前工作目录建出 `\var\folders\...`。
  const dataDir = process.platform !== "win32" && typeof home === "string" && home.startsWith("/")
    ? winDataDir.replace(/\\/g, "/")
    : winDataDir;
  const custom = label && label !== WINDOWS_TASK_NAME ? String(label) : null;
  const suffix = custom ? `_${sanitizeId(custom)}` : "";
  return {
    dataDir,
    serviceConfigPath: join(dataDir, "service.json"),
    logDir: join(dataDir, "logs"),
    taskName: custom ? `Agent Companion (${custom})` : WINDOWS_TASK_NAME,
    mutexName: `${WINDOWS_RUNNER_MUTEX}${suffix}`,
    stopEventName: `${WINDOWS_RUNNER_STOP_EVENT}${suffix}`
  };
}

export function buildWindowsTaskXml({
  runnerPath, configPath, userId = resolveWindowsUserId(), description = "Agent Companion background agent"
}) {
  const args = `--config ${quoteWindowsArg(configPath)}`;
  // 非管理员用户注册 LogonTrigger 必须显式限定当前 UserId，否则任务计划程序按「任意用户登录」处理并拒绝访问。
  const userTag = userId ? `\n      <UserId>${xmlEscape(userId)}</UserId>` : "";
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${xmlEscape(description)}</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>${userTag}
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">${userTag}
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(runnerPath)}</Command>
      <Arguments>${xmlEscape(args)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

const STOP_RUNNER_SCRIPT = [
  "$ev = $null",
  "if ([System.Threading.EventWaitHandle]::TryOpenExisting($env:AGENT_COMPANION_STOP_EVENT, [ref]$ev)) {",
  "  try { [void]$ev.Set() } finally { $ev.Dispose() }",
  "}",
  "$deadline = [DateTime]::UtcNow.AddMilliseconds([int]$env:AGENT_COMPANION_STOP_TIMEOUT_MS)",
  "while ([DateTime]::UtcNow -lt $deadline) {",
  "  $m = $null",
  "  if (-not [System.Threading.Mutex]::TryOpenExisting($env:AGENT_COMPANION_STOP_MUTEX, [ref]$m)) { break }",
  "  $m.Dispose()",
  "  Start-Sleep -Milliseconds 150",
  "}"
].join("; ");

export async function signalWindowsStop({
  stopEventName, mutexName, timeoutMs = 8000, execFileImpl = execFileAsync, env = process.env
}) {
  try {
    await execFileImpl("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", STOP_RUNNER_SCRIPT
    ], {
      timeout: timeoutMs + 5000,
      windowsHide: true,
      env: {
        ...env,
        AGENT_COMPANION_STOP_EVENT: stopEventName,
        AGENT_COMPANION_STOP_MUTEX: mutexName,
        AGENT_COMPANION_STOP_TIMEOUT_MS: String(timeoutMs)
      }
    });
  } catch {
    // 停止信号失败不阻断后续卸载或重新安装。
  }
}

async function writeFileAtomic(targetPath, content) {
  await mkdir(dirname(targetPath), { recursive: true });
  const temporary = join(dirname(targetPath), `.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { flag: "wx" });
    await replaceFile(temporary, targetPath, { platform: "win32" });
  } finally {
    await unlink(temporary).catch((error) => { if (error.code !== "ENOENT") throw error; });
  }
}

export async function installWindowsAgent({
  home, env, label, programArguments, environment = {}, runnerPath, workingDirectory,
  execFileImpl = execFileAsync, spawnImpl = spawn, accessImpl = access
}) {
  if (!runnerPath) {
    throw Object.assign(new Error("未找到 Windows 后台守护程序 agent-runner.exe，请先运行 npm start 或 node scripts/build-native.mjs 编译"), {
      code: "WINDOWS_RUNNER_MISSING"
    });
  }
  try {
    await accessImpl(runnerPath);
  } catch (cause) {
    throw Object.assign(new Error(`Windows 后台守护程序不存在：${runnerPath}`), {
      code: "WINDOWS_RUNNER_MISSING", cause
    });
  }

  const locations = windowsLocations({ home, env, label });
  const resolvedRunner = resolve(runnerPath);
  const resolvedConfig = resolve(locations.serviceConfigPath);
  const run = (file, args) => execFileImpl(file, args, { windowsHide: true, timeout: 30_000 });

  // 先温和停掉旧的后台守护壳与计划任务，避免重装后新旧实例竞争。
  await signalWindowsStop({
    stopEventName: locations.stopEventName,
    mutexName: locations.mutexName,
    execFileImpl,
    env
  });
  await run("schtasks.exe", ["/End", "/TN", locations.taskName]).catch(() => {});

  await mkdir(locations.dataDir, { recursive: true });
  await mkdir(locations.logDir, { recursive: true });

  const serviceConfig = {
    programArguments: [...programArguments, "--log-dir", locations.logDir],
    environment,
    logDir: locations.logDir,
    ...(workingDirectory ? { workingDirectory: resolve(workingDirectory) } : {}),
    throttleSeconds: 10,
    stopEventName: locations.stopEventName,
    mutexName: locations.mutexName
  };
  await writeFileAtomic(resolvedConfig, `${JSON.stringify(serviceConfig, null, 2)}\n`);

  const userId = resolveWindowsUserId(env ?? process.env);
  const xmlText = buildWindowsTaskXml({ runnerPath: resolvedRunner, configPath: resolvedConfig, userId });
  const xmlPath = join(locations.dataDir, `.task-${randomUUID()}.xml`);
  const utf16Bom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xmlText, "utf16le")]);
  let mode = "scheduled-task";
  try {
    await writeFile(xmlPath, utf16Bom, { flag: "wx" });
    await run("schtasks.exe", ["/Create", "/TN", locations.taskName, "/XML", xmlPath, "/F"]);
    await run("reg.exe", ["delete", WINDOWS_RUN_KEY, "/v", locations.taskName, "/f"]).catch(() => {});
    await run("schtasks.exe", ["/Run", "/TN", locations.taskName]);
  } catch (taskError) {
    // 若受组策略限制无法创建计划任务，退回 HKCU\...\Run 登录自启并直接后台拉起无窗口守护壳。
    mode = "registry-run";
    const command = `${quoteWindowsArg(resolvedRunner)} --config ${quoteWindowsArg(resolvedConfig)}`;
    await run("reg.exe", ["add", WINDOWS_RUN_KEY, "/v", locations.taskName, "/t", "REG_SZ", "/d", command, "/f"]);
    const child = spawnImpl(resolvedRunner, ["--config", resolvedConfig], {
      detached: true,
      stdio: "ignore",
      windowsHide: true
    });
    child.unref?.();
    if (!child.pid) throw taskError;
  } finally {
    await unlink(xmlPath).catch((error) => { if (error.code !== "ENOENT") throw error; });
  }

  return {
    installed: true,
    mode,
    taskName: locations.taskName,
    serviceConfigPath: resolvedConfig,
    logDir: locations.logDir,
    runnerPath: resolvedRunner
  };
}

export async function uninstallWindowsAgent({
  home, env, label, execFileImpl = execFileAsync
}) {
  const locations = windowsLocations({ home, env, label });
  const run = (file, args) => execFileImpl(file, args, { windowsHide: true, timeout: 30_000 });

  await signalWindowsStop({
    stopEventName: locations.stopEventName,
    mutexName: locations.mutexName,
    execFileImpl,
    env
  });
  await run("schtasks.exe", ["/End", "/TN", locations.taskName]).catch(() => {});
  await run("schtasks.exe", ["/Delete", "/TN", locations.taskName, "/F"]).catch(() => {});
  await run("reg.exe", ["delete", WINDOWS_RUN_KEY, "/v", locations.taskName, "/f"]).catch(() => {});

  let serviceConfigRemoved = false;
  try {
    await unlink(locations.serviceConfigPath);
    serviceConfigRemoved = true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  return { taskName: locations.taskName, serviceConfigRemoved };
}
