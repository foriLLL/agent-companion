import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path, { basename, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// Linux 内核以 USER_HZ 记录进程启动时刻；主流架构固定为 100。
const USER_HZ = 100;

async function bootTimeMs({ procRoot, readFileImpl }) {
  const text = await readFileImpl(join(procRoot, "stat"), "utf8");
  const seconds = Number(text.match(/^btime\s+(\d+)$/m)?.[1]);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new Error("无法读取系统启动时间");
  return seconds * 1000;
}

// /proc/<pid>/stat 的进程名可含空格和括号，字段从最后一个 ")" 之后数起；starttime 是第 22 个字段。
export function parseLinuxStartTicks(statText) {
  const fields = String(statText).slice(String(statText).lastIndexOf(")") + 2).split(" ");
  const ticks = Number(fields[19]);
  return Number.isSafeInteger(ticks) && ticks >= 0 ? ticks : null;
}

/**
 * 把 /proc/<pid>/cmdline 还原成 argv。Chromium 会用 setproctitle 改写主进程的 cmdline，
 * 参数被空格拼成一个字符串：此时按空格切分，带引号或反斜杠的无法确认原样，arguments 记为 null（只观察不接管）。
 */
export function parseLinuxCmdline(cmdline, executable) {
  const parts = String(cmdline).split("\0");
  if (parts.at(-1) === "") parts.pop();
  if (parts[0] === executable) return { command: parts.join(" "), arguments: parts.slice(1) };
  if (parts.length !== 1 || !parts[0].startsWith(`${executable} `)) return null;
  const suffix = parts[0].slice(executable.length + 1).trim();
  return { command: parts[0], arguments: /["'\\]/.test(suffix) ? null : suffix ? suffix.split(/\s+/) : [] };
}

/**
 * 从 /proc 找出 Codex 主进程：argv[0] 与可执行文件一致，且不是 Chromium 子进程（--type=）。
 * 已退出或无权读取的进程跳过。
 */
export async function findLinuxCodexProcesses(executable, {
  procRoot = "/proc", readFileImpl = readFile, readdirImpl = readdir
} = {}) {
  const bootMs = await bootTimeMs({ procRoot, readFileImpl });
  const entries = await readdirImpl(procRoot);
  const processes = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    let cmdline;
    let stat;
    try {
      cmdline = await readFileImpl(join(procRoot, name, "cmdline"), "utf8");
      if (!cmdline.startsWith(`${executable}\0`) && !cmdline.startsWith(`${executable} `) && cmdline !== executable) continue;
      stat = await readFileImpl(join(procRoot, name, "stat"), "utf8");
    } catch { continue; }
    const parsed = parseLinuxCmdline(cmdline, executable);
    if (!parsed || /(?:^|\s)--type=/.test(parsed.command)) continue;
    const ticks = parseLinuxStartTicks(stat);
    if (ticks === null) continue;
    const pid = Number(name);
    const launchedAt = bootMs + Math.round((ticks * 1000) / USER_HZ);
    processes.push({ pid, key: `${pid}:${launchedAt}`, launchedAt, command: parsed.command, arguments: parsed.arguments });
  }
  return processes.sort((left, right) => left.pid - right.pid);
}

// Windows 路径一律按 win32 语义拼接，在其它平台上测试时结果也与真机一致。
const winJoin = path.win32.join;

/**
 * Windows 默认 Codex 桌面端可执行路径：
 * 优先使用 MSIX AppExecutionAlias（商店自动升级后路径不变），其次回退常规安装目录。
 */
export function defaultWindowsCodexExecutable({ env = process.env, exists = existsSync } = {}) {
  const localAppData = env.LOCALAPPDATA?.trim() || (env.USERPROFILE ? winJoin(env.USERPROFILE, "AppData", "Local") : "");
  const aliasPath = localAppData ? winJoin(localAppData, "Microsoft", "WindowsApps", "chatgpt-desktop.exe") : "chatgpt-desktop.exe";
  const candidates = [
    aliasPath,
    localAppData ? winJoin(localAppData, "Programs", "ChatGPT", "ChatGPT.exe") : null,
    localAppData ? winJoin(localAppData, "Programs", "Codex", "Codex.exe") : null
  ].filter(Boolean);
  return candidates.find((candidate) => {
    try { return exists(candidate); } catch { return false; }
  }) ?? aliasPath;
}

/**
 * Windows 默认 Antigravity 桌面端可执行路径。
 */
export function defaultWindowsAntigravityExecutable({ env = process.env, exists = existsSync } = {}) {
  const localAppData = env.LOCALAPPDATA?.trim() || (env.USERPROFILE ? winJoin(env.USERPROFILE, "AppData", "Local") : "");
  const programFiles = env.ProgramFiles?.trim() || "C:\\Program Files";
  const primary = localAppData ? winJoin(localAppData, "Programs", "antigravity", "Antigravity.exe") : winJoin(programFiles, "Antigravity", "Antigravity.exe");
  const candidates = [
    primary,
    winJoin(programFiles, "Antigravity", "Antigravity.exe")
  ];
  return candidates.find((candidate) => {
    try { return exists(candidate); } catch { return false; }
  }) ?? primary;
}

/**
 * 按 Windows CommandLineToArgvW 规则切分命令行，返回去掉 argv[0] 后的参数列表。
 */
export function parseWindowsCommandLine(commandLine) {
  const input = String(commandLine ?? "");
  const tokens = [];
  let index = 0;
  while (index < input.length) {
    while (index < input.length && (input[index] === " " || input[index] === "\t")) index += 1;
    if (index >= input.length) break;
    let token = "";
    let inQuotes = false;
    while (index < input.length) {
      let backslashes = 0;
      while (index < input.length && input[index] === "\\") {
        backslashes += 1;
        index += 1;
      }
      if (index < input.length && input[index] === "\"") {
        if (backslashes % 2 === 0) {
          token += "\\".repeat(backslashes / 2);
          if (inQuotes && input[index + 1] === "\"") {
            token += "\"";
            index += 2;
          } else {
            inQuotes = !inQuotes;
            index += 1;
          }
        } else {
          token += "\\".repeat((backslashes - 1) / 2) + "\"";
          index += 1;
        }
        continue;
      }
      if (backslashes > 0) token += "\\".repeat(backslashes);
      if (index >= input.length || (!inQuotes && (input[index] === " " || input[index] === "\t"))) break;
      token += input[index];
      index += 1;
    }
    tokens.push(token);
  }
  return tokens.slice(1);
}

export function isWindowsElectronHelperArgs(args) {
  if (!Array.isArray(args)) return false;
  return args.some((arg) => arg === "--type" || arg.startsWith("--type=")
    || arg === "--import" || arg.startsWith("--import="));
}

function normalizeWinPath(value) {
  return String(value ?? "").replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

function windowsTargetFileNames(executable) {
  const base = basename(String(executable ?? "").replace(/\\/g, "/")).toLowerCase();
  const names = new Set();
  if (base) names.add(base);
  // chatgpt-desktop.exe 为 MSIX AppExecutionAlias，运行后的主进程映像名为 ChatGPT.exe。
  if (base === "chatgpt-desktop.exe") names.add("chatgpt.exe");
  return [...names];
}

const WINDOWS_CIM_QUERY_SCRIPT = [
  // Windows PowerShell 5.1 重定向输出默认用 OEM 代码页：中文用户名等非 ASCII 路径会乱码、与可执行路径对不上。
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "$names = ($env:AGENT_COMPANION_PROC_NAMES -split '\\|') | Where-Object { $_ }",
  "if (-not $names) { '[]'; exit 0 }",
  "$filter = ($names | ForEach-Object { \"Name='\" + ($_.Replace(\"'\", \"''\")) + \"'\" }) -join ' OR '",
  "$rows = @(Get-CimInstance Win32_Process -Filter $filter | ForEach-Object {",
  "  $ms = if ($_.CreationDate) { [DateTimeOffset]::new($_.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds() } else { 0 }",
  "  [pscustomobject]@{ pid = [int]$_.ProcessId; path = [string]$_.ExecutablePath; cmd = [string]$_.CommandLine; launchedAt = [int64]$ms }",
  "})",
  "if ($rows.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject $rows -Compress -Depth 3 }"
].join("; ");

/**
 * Windows 进程发现回退实现（无原生助手时供 launcher / CLI / 轮询使用）：
 * 借助 PowerShell CIM 查询目标主进程，剔除 Chromium 子进程（--type=）与 Node sidecar（--import=）。
 */
export async function findWindowsProcesses(executable, {
  execFileImpl = execFileAsync,
  timeoutMs = 10_000,
  env = process.env
} = {}) {
  const names = windowsTargetFileNames(executable);
  if (names.length === 0) return [];
  const { stdout } = await execFileImpl("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", WINDOWS_CIM_QUERY_SCRIPT
  ], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
    env: { ...env, AGENT_COMPANION_PROC_NAMES: names.join("|") }
  });
  const text = String(stdout ?? "").trim();
  if (!text) return [];
  const parsed = JSON.parse(text);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const expectedPath = normalizeWinPath(executable);
  const isAlias = basename(String(executable ?? "").replace(/\\/g, "/")).toLowerCase() === "chatgpt-desktop.exe";
  const processes = [];
  for (const row of rows) {
    if (!row || !Number.isSafeInteger(row.pid) || row.pid <= 0) continue;
    const imagePath = normalizeWinPath(row.path);
    if (!isAlias && imagePath && expectedPath && imagePath !== expectedPath) continue;
    if (isAlias && imagePath && !imagePath.endsWith("\\chatgpt.exe") && imagePath !== expectedPath) continue;
    const command = typeof row.cmd === "string" ? row.cmd : "";
    const args = command ? parseWindowsCommandLine(command) : null;
    if (args && isWindowsElectronHelperArgs(args)) continue;
    const launchedAt = Number.isSafeInteger(row.launchedAt) && row.launchedAt > 0 ? row.launchedAt : 0;
    processes.push({
      pid: row.pid,
      key: `${row.pid}:${launchedAt}`,
      launchedAt,
      command,
      arguments: args
    });
  }
  return processes.sort((left, right) => left.pid - right.pid);
}
