import assert from "node:assert/strict";
import test from "node:test";
import { resolveFfmpegPath } from "../src/platform/media/ffmpeg-path.mjs";

test("环境变量覆盖优先且必须存在", () => {
  const path = resolveFfmpegPath({
    platform: "darwin",
    env: { AGENT_COMPANION_FFMPEG: "/custom/ffmpeg" },
    execPath: "/anything/bin",
    fileExists: (p) => p === "/custom/ffmpeg"
  });
  assert.equal(path, "/custom/ffmpeg");
});

test("环境变量指向不存在文件时跳过", () => {
  const path = resolveFfmpegPath({
    platform: "darwin",
    env: { AGENT_COMPANION_FFMPEG: "/missing" },
    execPath: "/app/Contents/MacOS/launcher",
    fileExists: (p) => p === "/app/Contents/Resources/ffmpeg"
  });
  assert.equal(path, "/app/Contents/Resources/ffmpeg");
});

test("解析与二进制同级的 sidecar", () => {
  const path = resolveFfmpegPath({
    platform: "darwin",
    env: {},
    execPath: "/opt/tool/agent-companion",
    fileExists: (p) => p === "/opt/tool/ffmpeg"
  });
  assert.equal(path, "/opt/tool/ffmpeg");
});

test("解析 .app Resources 下的 sidecar", () => {
  const path = resolveFfmpegPath({
    platform: "darwin",
    env: {},
    execPath: "/Applications/Agent Companion.app/Contents/MacOS/launcher",
    fileExists: (p) => p === "/Applications/Agent Companion.app/Contents/Resources/ffmpeg"
  });
  assert.equal(path, "/Applications/Agent Companion.app/Contents/Resources/ffmpeg");
});

test("从 PATH 解析系统 FFmpeg", () => {
  const path = resolveFfmpegPath({
    platform: "darwin",
    env: { PATH: "/usr/bin:/opt/tools/bin" },
    execPath: "/usr/local/bin/node",
    fileExists: (p) => p === "/opt/tools/bin/ffmpeg"
  });
  assert.equal(path, "/opt/tools/bin/ffmpeg");
});

test("GUI 的精简 PATH 下仍能发现 Homebrew FFmpeg", () => {
  const path = resolveFfmpegPath({
    platform: "darwin",
    env: { PATH: "/usr/bin:/bin" },
    execPath: "/Applications/Agent Companion.app/Contents/Resources/agent-companion",
    fileExists: (p) => p === "/opt/homebrew/bin/ffmpeg"
  });
  assert.equal(path, "/opt/homebrew/bin/ffmpeg");
});

test("全部缺失时返回 null", () => {
  const path = resolveFfmpegPath({
    platform: "darwin",
    env: {},
    execPath: "/usr/local/bin/node",
    fileExists: () => false
  });
  assert.equal(path, null);
});

test("Linux 精简 PATH 下发现发行版与 Snap 安装的 FFmpeg", () => {
  assert.equal(resolveFfmpegPath({
    platform: "linux",
    env: { PATH: "/bin" },
    execPath: "/opt/companion/agent-companion",
    fileExists: (p) => p === "/snap/bin/ffmpeg"
  }), "/snap/bin/ffmpeg");
});

test("Windows 按 Path 查找 ffmpeg.exe，并识别 winget/Scoop 安装位置", () => {
  assert.equal(resolveFfmpegPath({
    platform: "win32",
    env: { Path: "C:\\Windows\\System32;\"C:\\Tools\\ffmpeg\\bin\"" },
    execPath: "C:\\Companion\\agent-companion.exe",
    fileExists: (p) => p === "C:\\Tools\\ffmpeg\\bin\\ffmpeg.exe"
  }), "C:\\Tools\\ffmpeg\\bin\\ffmpeg.exe");
  assert.equal(resolveFfmpegPath({
    platform: "win32",
    env: { Path: "C:\\Windows", LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local", USERPROFILE: "C:\\Users\\me" },
    execPath: "C:\\Companion\\agent-companion.exe",
    fileExists: (p) => p === "C:\\Users\\me\\scoop\\shims\\ffmpeg.exe"
  }), "C:\\Users\\me\\scoop\\shims\\ffmpeg.exe");
  assert.equal(resolveFfmpegPath({ platform: "win32", env: {}, execPath: "C:\\x\\a.exe", fileExists: () => false }), null);
});

test("Windows 在 WinGet\\Packages 里找到 winget 装的 FFmpeg（Links 建不了符号链接、PATH 是旧快照时）", () => {
  const local = "C:\\Users\\me\\AppData\\Local";
  const packagesRoot = `${local}\\Microsoft\\WinGet\\Packages`;
  const full = `${packagesRoot}\\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe`;
  const essentials = `${packagesRoot}\\Gyan.FFmpeg.Essentials_Microsoft.Winget.Source_8wekyb3d8bbwe`;
  const listings = {
    [packagesRoot]: ["Gyan.FFmpeg.Essentials_Microsoft.Winget.Source_8wekyb3d8bbwe", "Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe", "Git.Git_x"],
    [full]: ["ffmpeg-7.1.1-full_build", "ffmpeg-8.0-full_build"],
    [essentials]: ["ffmpeg-8.0-essentials_build"]
  };
  const listDir = (dir) => listings[dir] ?? [];
  const env = { Path: "C:\\Windows", LOCALAPPDATA: local };
  const fullExe = `${full}\\ffmpeg-8.0-full_build\\bin\\ffmpeg.exe`;
  const olderFullExe = `${full}\\ffmpeg-7.1.1-full_build\\bin\\ffmpeg.exe`;
  const essentialsExe = `${essentials}\\ffmpeg-8.0-essentials_build\\bin\\ffmpeg.exe`;
  const existing = new Set([fullExe, olderFullExe, essentialsExe]);
  const resolve = (options = {}) => resolveFfmpegPath({
    platform: "win32", env, execPath: "C:\\Program Files\\nodejs\\node.exe", listDir, fileExists: (p) => existing.has(p), ...options
  });

  // 完整版排在精简版前，新构建排在旧构建前。
  assert.equal(resolve(), fullExe);
  // 只有精简版时也能用（普通播放不需要 libplacebo）。
  existing.delete(fullExe);
  existing.delete(olderFullExe);
  assert.equal(resolve(), essentialsExe);
  // HDR 需要完整版：PATH 里的精简版排在 WinGet 的完整版之后。
  existing.add(fullExe);
  existing.add("C:\\Tools\\ffmpeg.exe");
  assert.equal(resolve({ env: { ...env, Path: "C:\\Tools" }, preferFull: true }), fullExe);
  assert.equal(resolve({ env: { ...env, Path: "C:\\Tools" } }), "C:\\Tools\\ffmpeg.exe");
  // 非 Windows 平台不扫描目录。
  assert.equal(resolveFfmpegPath({
    platform: "linux", env: { PATH: "/bin" }, execPath: "/x/node", fileExists: () => false,
    listDir: () => { throw new Error("不应在 Linux 扫描 WinGet 目录"); }
  }), null);
});
