import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { searchPathCandidates } from "../paths.mjs";

/**
 * 解析 FFmpeg 可执行文件路径。
 *
 * 项目不分发 FFmpeg 二进制，避免把许可状态不明确的第三方构建塞进安装包。
 * 运行时按优先级解析：
 *   1. 环境变量 AGENT_COMPANION_FFMPEG（显式覆盖）；
 *   2. 相对可执行文件的 sidecar（兼容用户自行放置的旧安装）；
 *   3. PATH 与各平台常见包管理器目录中的 ffmpeg：
 *      macOS Homebrew/MacPorts，Linux 发行版/Snap/Linuxbrew，
 *      Windows winget/Scoop/Chocolatey。
 *
 * Windows 的 winget 便携包优先在 WinGet\Links 建符号链接；没有开发者模式或管理员权限时建不了，
 * winget 改为把包目录写进用户 PATH。后台服务的 PATH 是安装时的快照，看不到这条新增项，
 * 所以还要直接到 WinGet\Packages 里找 Gyan.FFmpeg 等包，装好就能用，不必重装 Companion。
 *
 * 全部依赖注入以便测试。
 */
function listDirectory(directory) {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

// WinGet\Packages\<包 id>_<源 id>\<构建目录>\bin\ffmpeg.exe。完整版 Gyan.FFmpeg 排在精简版
// 与其它发布者之前；同一个包里版本号大的构建目录在前。
function wingetPackageCandidates(env, { join }, listDir, { fullOnly = false } = {}) {
  const roots = [
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Packages"),
    env.ProgramFiles && join(env.ProgramFiles, "WinGet", "Packages")
  ].filter(Boolean);
  const rank = (name) => /^Gyan\.FFmpeg_/i.test(name) ? 0 : /^Gyan\.FFmpeg\.Essentials_/i.test(name) ? 2 : 1;
  const candidates = [];
  for (const root of roots) {
    const packages = listDir(root)
      .filter((name) => /ffmpeg/i.test(name) && (!fullOnly || rank(name) === 0))
      .sort((left, right) => rank(left) - rank(right) || left.localeCompare(right));
    for (const name of packages) {
      const packageDir = join(root, name);
      const builds = listDir(packageDir).sort((left, right) => right.localeCompare(left, "en", { numeric: true }));
      for (const build of builds) candidates.push(join(packageDir, build, "bin", "ffmpeg.exe"));
    }
  }
  return candidates;
}

function platformCandidates(platform, env, paths, listDir) {
  const { join } = paths;
  if (platform === "win32") {
    return [
      env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "ffmpeg.exe"),
      ...wingetPackageCandidates(env, paths, listDir),
      env.USERPROFILE && join(env.USERPROFILE, "scoop", "shims", "ffmpeg.exe"),
      env.ProgramData && join(env.ProgramData, "chocolatey", "bin", "ffmpeg.exe"),
      "C:\\ffmpeg\\bin\\ffmpeg.exe"
    ].filter(Boolean);
  }
  if (platform === "darwin") return ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/opt/local/bin/ffmpeg"];
  return ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/snap/bin/ffmpeg", "/home/linuxbrew/.linuxbrew/bin/ffmpeg"];
}

export function resolveFfmpegPath({
  env = process.env,
  execPath = process.execPath,
  fileExists = existsSync,
  preferFull = false,
  platform = process.platform,
  listDir = listDirectory
} = {}) {
  const override = env.AGENT_COMPANION_FFMPEG;
  if (typeof override === "string" && override.trim() !== "" && fileExists(override)) {
    return override;
  }

  const paths = platform === "win32" ? path.win32 : path.posix;
  const binary = platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const execDir = paths.dirname(execPath);
  const candidates = [
    // 与二进制同级，以及 .app/Contents/MacOS/<bin> → .app/Contents/Resources/ffmpeg。
    paths.join(execDir, binary),
    ...(platform === "darwin" ? [paths.join(execDir, "..", "Resources", "ffmpeg")] : []),
    ...(preferFull && platform === "darwin" ? ["/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg", "/usr/local/opt/ffmpeg-full/bin/ffmpeg"] : []),
    ...(preferFull && platform === "win32" ? [
      ...wingetPackageCandidates(env, paths, listDir, { fullOnly: true }),
      ...(env.LOCALAPPDATA ? [paths.join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "ffmpeg.exe")] : [])
    ] : []),
    ...searchPathCandidates([binary], { platform, env }),
    ...platformCandidates(platform, env, paths, platform === "win32" ? listDir : null)
  ];
  for (const candidate of new Set(candidates)) {
    if (fileExists(candidate)) return candidate;
  }

  // 找不到时返回 null，让调用方抛出 FFMPEG_UNAVAILABLE。
  return null;
}
