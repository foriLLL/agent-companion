import { existsSync } from "node:fs";
import { join } from "node:path";
import { searchPathCandidates } from "../src/platform/paths.mjs";

// 为本机 Chromium 冒烟测试查找可用的 Chrome / Edge / Chromium 可执行文件。
export function resolveSmokeChrome({ env = process.env, platform = process.platform, exists = existsSync } = {}) {
  if (env.CHROME?.trim()) return env.CHROME.trim();
  const candidates = [];
  if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
    );
  } else if (platform === "win32") {
    const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      candidates.push(
        join(root, "Google", "Chrome", "Application", "chrome.exe"),
        join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
        join(root, "Chromium", "Application", "chrome.exe")
      );
    }
    candidates.push(...searchPathCandidates(["chrome.exe", "msedge.exe"], { platform, env }));
  } else {
    candidates.push(...searchPathCandidates(["google-chrome", "chromium", "chromium-browser", "microsoft-edge"], { platform, env }));
  }
  return candidates.find((candidate) => exists(candidate)) ?? candidates[0] ?? "google-chrome";
}
