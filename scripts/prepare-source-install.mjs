import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolveFfmpegPath } from "../src/platform/media/ffmpeg-path.mjs";
import { searchPathCandidates } from "../src/platform/paths.mjs";
import { buildNative } from "./build-native.mjs";

const execFileAsync = promisify(execFile);

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const DARWIN_NATIVE_SOURCES = join(repoRoot, "packaging", "mac-app", "Native");
const WIN32_NATIVE_SOURCES = join(repoRoot, "packaging", "win-app", "Native");

// 从源码安装（npm start）前的准备，让一条命令就能装好：
// - macOS / Windows 编译原生助手。没有它后台服务既不能识别刚打开的 Codex，也不能带调试参数重开，卡片不会出现；
// - 检查 FFmpeg。红果短剧必须用它，Emby 的 HEVC / MKV / 图形字幕也要用；macOS 上有 Homebrew 时自动安装。
// FFmpeg 装不上不阻止安装，只在最后说明哪些功能不可用。

async function newestMtime(directory, ext = ".swift") {
  let newest = 0;
  for (const name of await readdir(directory)) {
    if (name.endsWith(ext)) newest = Math.max(newest, (await stat(join(directory, name))).mtimeMs);
  }
  return newest;
}

export async function ensureNativeHelper({
  platform = process.platform, arch = process.arch, root = repoRoot, sourcesDir,
  buildNativeImpl = buildNative, statImpl = stat, newestSourceImpl = newestMtime
} = {}) {
  if (platform !== "darwin" && platform !== "win32") return { status: "not-needed" };
  const isWin = platform === "win32";
  const target = `${platform}-${arch}`;
  const output = join(root, "dist", "native", target, isWin ? "companion-native.exe" : "companion-native");
  const runnerOutput = isWin ? join(root, "dist", "native", target, "agent-runner.exe") : null;
  const sourceDirectory = sourcesDir ?? (isWin ? WIN32_NATIVE_SOURCES : DARWIN_NATIVE_SOURCES);
  const built = await statImpl(output).then((info) => info.mtimeMs, () => null);
  const runnerBuilt = runnerOutput ? await statImpl(runnerOutput).then((info) => info.mtimeMs, () => null) : built;
  const newest = await newestSourceImpl(sourceDirectory, isWin ? ".cs" : ".swift");
  // 源码比产物新（拉了新代码）时重新编译，否则直接复用。
  if (built !== null && runnerBuilt !== null && Math.min(built, runnerBuilt) >= newest) {
    return { status: "existing", path: output };
  }
  try {
    await buildNativeImpl({
      target,
      outputPath: output,
      ...(runnerOutput ? { runnerOutputPath: runnerOutput, includeRunner: true } : {})
    });
  } catch (error) {
    const missing = error?.code === "ENOENT" || /xcrun: error|no developer tools|command not found/i.test(`${error?.stderr ?? ""} ${error?.message ?? ""}`);
    const hint = isWin
      ? "编译 Windows 原生助手需要内置 .NET Framework 编译器（csc.exe），请确认 %SystemRoot%\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe 可用。"
      : "编译原生助手需要 Xcode Command Line Tools：先运行 xcode-select --install，装好后重新执行 npm start。";
    throw Object.assign(new Error(missing
      ? hint
      : `编译原生助手失败：${String(error?.stderr || error?.stdout || error?.message || error).trim().split("\n").slice(-3).join(" ")}`), { code: "NATIVE_HELPER_BUILD_FAILED", cause: error });
  }
  return { status: "built", path: output };
}

function findBrew({ env = process.env, fileExists = existsSync } = {}) {
  return [...searchPathCandidates(["brew"], { platform: "darwin", env }), "/opt/homebrew/bin/brew", "/usr/local/bin/brew"]
    .find((candidate) => fileExists(candidate)) ?? null;
}

function findWinget({ env = process.env, fileExists = existsSync } = {}) {
  const candidates = [
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Microsoft", "WindowsApps", "winget.exe"),
    ...searchPathCandidates(["winget.exe", "winget"], { platform: "win32", env })
  ].filter(Boolean);
  return candidates.find((candidate) => fileExists(candidate)) ?? null;
}

async function hasLibplaceboFilter(ffmpegPath, { execFileImpl = execFileAsync } = {}) {
  if (!ffmpegPath) return null;
  try {
    const { stdout } = await execFileImpl(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-filters"], {
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true
    });
    return /\blibplacebo\b/.test(String(stdout ?? ""));
  } catch {
    return null;
  }
}

function runInherited(command, args) {
  return new Promise((resolveRun) => {
    const child = spawn(command, args, { stdio: "inherit" });
    child.once("error", () => resolveRun(false));
    child.once("close", (code) => resolveRun(code === 0));
  });
}

export async function ensureFfmpeg({
  platform = process.platform, env = process.env, fileExists = existsSync,
  resolveImpl = resolveFfmpegPath, findBrewImpl = findBrew, findWingetImpl = findWinget,
  runImpl = runInherited, log = console.log
} = {}) {
  const lookup = () => resolveImpl({ env, platform, fileExists });
  const found = lookup();
  if (found) return { status: "existing", path: found };
  if (env.AGENT_COMPANION_SKIP_FFMPEG === "1") return { status: "skipped" };
  if (platform === "darwin") {
    const brew = findBrewImpl({ env, fileExists });
    if (!brew) return { status: "missing-homebrew" };
    log("[agent-companion] 未检测到 FFmpeg，正在通过 Homebrew 安装（设置 AGENT_COMPANION_SKIP_FFMPEG=1 可跳过）…");
    if (!await runImpl(brew, ["install", "ffmpeg"])) return { status: "install-failed" };
    const installed = lookup();
    return installed ? { status: "installed", path: installed } : { status: "install-failed" };
  }
  if (platform === "win32") {
    const winget = findWingetImpl({ env, fileExists });
    if (!winget) return { status: "missing" };
    log("[agent-companion] 未检测到 FFmpeg，正在通过 WinGet 安装完整版 Gyan.FFmpeg（设置 AGENT_COMPANION_SKIP_FFMPEG=1 可跳过）…");
    if (!await runImpl(winget, ["install", "--id", "Gyan.FFmpeg", "--exact", "--source", "winget", "--accept-source-agreements", "--accept-package-agreements"])) {
      return { status: "install-failed" };
    }
    const installed = lookup();
    return installed ? { status: "installed", path: installed } : { status: "install-failed" };
  }
  return { status: "missing" };
}

const WITHOUT_FFMPEG = "没有 FFmpeg 时红果短剧无法播放，Emby 的 HEVC、EC-3、MKV、超高码率媒体和图形字幕也不可用；Emby HLS、常规 MP4 与其它卡片不受影响。";

export function ffmpegSummary({ status, path, hdrToneMapping }, platform = process.platform) {
  if (status === "existing" || status === "installed") {
    const headline = status === "existing"
      ? `FFmpeg：已就绪（${path}）。`
      : (platform === "win32" ? `FFmpeg：已通过 WinGet 安装（${path}）。` : `FFmpeg：已通过 Homebrew 安装（${path}）。`);
    if (hdrToneMapping === false) {
      const upgrade = platform === "darwin"
        ? "brew install ffmpeg-full molten-vk"
        : platform === "win32"
          ? "winget install --id Gyan.FFmpeg（完整版，含 libplacebo）"
          : "安装包含 libplacebo 的 FFmpeg 版本";
      return [headline, `ℹ️  当前 FFmpeg 缺少 libplacebo 滤镜，Emby 4K HDR / 杜比视界暂不可用；如需支持请安装：${upgrade}。`];
    }
    return [headline];
  }
  const install = platform === "darwin"
    ? (status === "missing-homebrew" ? "安装 Homebrew（https://brew.sh/）后运行 brew install ffmpeg" : "运行 brew install ffmpeg")
    : platform === "win32"
      ? "运行 winget install Gyan.FFmpeg（完整版，支持 4K HDR/杜比视界；或下载 FFmpeg full_build 加入 PATH）"
      : "运行 sudo apt install ffmpeg（Fedora：sudo dnf install ffmpeg-free）";
  const reason = status === "skipped" ? "已按 AGENT_COMPANION_SKIP_FFMPEG=1 跳过" : status === "install-failed" ? "自动安装失败" : "未检测到";
  return [`⚠️  FFmpeg：${reason}。${WITHOUT_FFMPEG}`, `    补装：${install}，装好后不用重新安装 Companion。`];
}

export async function prepareSourceInstall(options = {}) {
  const log = options.log ?? console.log;
  const platform = options.platform ?? process.platform;
  const native = await ensureNativeHelper(options);
  if (native.status === "built") log(`[agent-companion] 已编译原生助手：${native.path}`);
  const ffmpeg = await ensureFfmpeg(options);
  if ((ffmpeg.status === "existing" || ffmpeg.status === "installed") && ffmpeg.path) {
    const checkHdr = options.checkHdrImpl ?? (options.resolveImpl ? null : hasLibplaceboFilter);
    if (typeof checkHdr === "function") {
      const supported = await checkHdr(ffmpeg.path);
      if (typeof supported === "boolean") ffmpeg.hdrToneMapping = supported;
    }
  }
  for (const line of ffmpegSummary(ffmpeg, platform)) log(`[agent-companion] ${line}`);
  return { native, ffmpeg };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareSourceInstall().catch((error) => {
    console.error(`[agent-companion] ${error.message}`);
    process.exitCode = 1;
  });
}
