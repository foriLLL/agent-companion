import { execFile, spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CdpConnection } from "../src/transports/cdp/connection.mjs";
import { buildInjectionSource, createInjectionArtifact } from "../src/injection.mjs";
import { reserveLoopbackPort } from "../src/launcher.mjs";
import { CardCatalog, builtinCardsDir } from "../src/platform/cards/catalog.mjs";
import { resolveFfmpegPath } from "../src/platform/media/ffmpeg-path.mjs";
import { listCdpTargets } from "../src/transports/cdp/targets.mjs";

const execFileAsync = promisify(execFile);
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// README 动图与截图自动录制脚本：
//   node scripts/record-readme-assets.mjs [--only task-board,trace,switcher,hongguo] [--out-dir assets/readme]
//
// 特点：
// - 全程运行在独立临时 Chrome profile 中，绝不触碰用户真实的 ChatGPT / Antigravity 实例与会话数据；
// - 注入真实构建产物（src/renderer-embedded.generated.mjs + cards/*/renderer.js）到高保真 Codex 桌面壳，
//   保证卡片外框、主题、动画、Trace 波浪折叠、Option+Tab 切换器与侧栏悬停动作和正式版完全一致；
// - 全部会话、对话内容、红果封面与模糊视频均在脚本内本地生成，零外网依赖、零隐私与版权风险。

const VIEWPORT_W = 1280;
const VIEWPORT_H = 804;
const GIF_FPS = 15;
const DEVICE_SCALE = 2;

const CHROME_CANDIDATES = [
  process.env.AGENT_COMPANION_CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser"
].filter(Boolean);

function parseArgs(argv) {
  const outIdx = argv.indexOf("--out-dir");
  const outDir = outIdx > 0 && argv[outIdx + 1]
    ? path.resolve(ROOT, argv[outIdx + 1])
    : path.join(ROOT, "assets", "readme");
  const onlyRaw = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--only" && argv[i + 1]) {
      onlyRaw.push(...argv[i + 1].split(",").map((s) => s.trim()).filter(Boolean));
    }
  }
  const all = ["task-board", "trace", "switcher", "hongguo"];
  const targets = onlyRaw.length ? onlyRaw : all;
  for (const name of targets) {
    if (!all.includes(name)) {
      throw new Error(`未知目标 "${name}"，可选：${all.join(", ")}`);
    }
  }
  return { outDir, targets: new Set(targets) };
}

async function resolveChrome() {
  const { access } = await import("node:fs/promises");
  for (const candidate of CHROME_CANDIDATES) {
    try {
      await access(candidate);
      return candidate;
    } catch {}
  }
  throw new Error("未找到 Google Chrome / Chromium，可通过环境变量 AGENT_COMPANION_CHROME 指定路径");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 生成一段柔和暖色调电影感虚化散景循环视频，供红果卡片演示播放（零外部依赖、零版权素材）。
async function generateBlurredDemoVideo(ffmpeg, outputPath) {
  await execFileAsync(ffmpeg, [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi",
    "-i", "color=c=#18120e:s=360x640:r=24:d=12,geq="
      + "r='clip(42 + 125*exp(-((X-120-58*sin(T*0.75))*(X-120-58*sin(T*0.75))+(Y-210-42*cos(T*0.55))*(Y-210-42*cos(T*0.55)))/19000) + 95*exp(-((X-255+48*cos(T*0.6))*(X-255+48*cos(T*0.6))+(Y-430-45*sin(T*0.7))*(Y-430-45*sin(T*0.7)))/23000) + 55*exp(-((X-180+35*sin(T*0.4))*(X-180+35*sin(T*0.4))+(Y-310+50*cos(T*0.5))*(Y-310+50*cos(T*0.5)))/30000),0,255)':"
      + "g='clip(30 + 82*exp(-((X-120-58*sin(T*0.75))*(X-120-58*sin(T*0.75))+(Y-210-42*cos(T*0.55))*(Y-210-42*cos(T*0.55)))/19000) + 92*exp(-((X-255+48*cos(T*0.6))*(X-255+48*cos(T*0.6))+(Y-430-45*sin(T*0.7))*(Y-430-45*sin(T*0.7)))/23000) + 74*exp(-((X-180+35*sin(T*0.4))*(X-180+35*sin(T*0.4))+(Y-310+50*cos(T*0.5))*(Y-310+50*cos(T*0.5)))/30000),0,255)':"
      + "b='clip(26 + 44*exp(-((X-120-58*sin(T*0.75))*(X-120-58*sin(T*0.75))+(Y-210-42*cos(T*0.55))*(Y-210-42*cos(T*0.55)))/19000) + 128*exp(-((X-255+48*cos(T*0.6))*(X-255+48*cos(T*0.6))+(Y-430-45*sin(T*0.7))*(Y-430-45*sin(T*0.7)))/23000) + 95*exp(-((X-180+35*sin(T*0.4))*(X-180+35*sin(T*0.4))+(Y-310+50*cos(T*0.5))*(Y-310+50*cos(T*0.5)))/30000),0,255)'",
    "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    outputPath
  ]);
}

// 生成柔和模糊风格 SVG 剧集海报（data base64），与 README 隐私与版权脱敏风格一致。
function makeBlurredPosterSvg([bg, c1, c2, c3]) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="240" viewBox="0 0 180 240">
    <defs>
      <filter id="b" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="16"/></filter>
    </defs>
    <rect width="180" height="240" fill="${bg}"/>
    <g filter="url(#b)">
      <circle cx="52" cy="72" r="56" fill="${c1}" opacity="0.88"/>
      <circle cx="136" cy="118" r="64" fill="${c2}" opacity="0.82"/>
      <ellipse cx="90" cy="196" rx="76" ry="52" fill="${c3}" opacity="0.9"/>
      <ellipse cx="92" cy="88" rx="34" ry="42" fill="#f7e4d4" opacity="0.45"/>
    </g>
  </svg>`;
}

// 构造高保真 ChatGPT Codex 桌面端 HTML 壳（与 macOS 浅色模式 Codex 1:1 对齐）。
function buildCodexShellHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Codex</title>
<style>
  :root {
    color-scheme: light;
    --bg: #ffffff;
    --rail: #f4f4f4;
    --sidebar: #f8f8f8;
    --fg: #0d0d0d;
    --fg-2: #5d5d5d;
    --fg-3: #8f8f8f;
    --line: rgba(0, 0, 0, 0.065);
    --hover: rgba(0, 0, 0, 0.048);
    --active: rgba(0, 0, 0, 0.072);
    --color-token-main-surface-primary: #ffffff;
    --color-token-dropdown-background: #ffffff;
    --color-token-text-primary: #0d0d0d;
    --color-token-text-secondary: #5d5d5d;
    --color-token-text-tertiary: #8f8f8f;
    --color-token-border-light: rgba(0, 0, 0, 0.08);
    --color-token-border-heavy: rgba(0, 0, 0, 0.14);
    --color-token-list-hover-background: rgba(0, 0, 0, 0.055);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--bg);
    color: var(--fg);
    font: 13.5px/1.45 -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif;
    -webkit-font-smoothing: antialiased;
    user-select: none;
  }

  /* 顶部工具栏 */
  header.codex-topbar {
    position: fixed;
    top: 0;
    left: 48px;
    right: 0;
    height: 44px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 14px 0 18px;
    background: rgba(255, 255, 255, 0.92);
    z-index: 30;
  }
  .topbar-left {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .topbar-nav {
    display: flex;
    align-items: center;
    gap: 4px;
    color: var(--fg-3);
  }
  .topbar-icon-btn {
    width: 28px;
    height: 28px;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--fg-2);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    padding: 0;
  }
  .topbar-icon-btn:hover { background: var(--hover); color: var(--fg); }
  .topbar-icon-btn svg { width: 16px; height: 16px; stroke: currentColor; fill: none; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
  .topbar-thread-crumb {
    display: none;
    align-items: center;
    gap: 6px;
    margin-left: 162px;
    font-size: 13px;
    font-weight: 500;
    color: var(--fg);
  }
  .topbar-thread-crumb.visible { display: inline-flex; }
  .topbar-thread-crumb svg { width: 15px; height: 15px; stroke: var(--fg-2); fill: none; stroke-width: 1.5; }
  .topbar-right {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .plus-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 28px;
    padding: 0 10px;
    border-radius: 999px;
    border: 0;
    background: transparent;
    color: #5b6cf9;
    font-size: 12.5px;
    font-weight: 500;
    cursor: pointer;
  }
  .plus-pill:hover { background: rgba(91, 108, 249, 0.08); }

  /* 左侧 48px 图标栏 */
  .app-rail {
    position: fixed;
    top: 0;
    left: 0;
    bottom: 0;
    width: 48px;
    background: var(--rail);
    border-right: 1px solid var(--line);
    display: flex;
    flex-direction: column;
    align-items: center;
    padding-top: 44px;
    gap: 10px;
    z-index: 40;
  }
  .rail-btn {
    width: 32px;
    height: 32px;
    border: 0;
    border-radius: 9px;
    background: transparent;
    color: #6b6b6b;
    display: grid;
    place-items: center;
    cursor: pointer;
  }
  .rail-btn.active { background: #141414; color: #ffffff; }
  .rail-btn svg { width: 16px; height: 16px; stroke: currentColor; fill: none; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }

  /* Codex 会话侧栏 */
  #app-shell-sidebar {
    position: fixed;
    top: 44px;
    left: 48px;
    bottom: 0;
    width: 236px;
    background: var(--sidebar);
    border-right: 1px solid var(--line);
    display: flex;
    flex-direction: column;
    z-index: 20;
  }
  .sidebar-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 14px 6px 16px;
  }
  .sidebar-brand {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 15px;
    font-weight: 600;
    color: var(--fg);
  }
  .sidebar-brand svg { width: 13px; height: 13px; stroke: var(--fg-3); fill: none; stroke-width: 1.8; }
  .sidebar-head-actions { display: flex; gap: 4px; color: var(--fg-2); }
  .sidebar-new {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 4px 10px 8px;
    padding: 6px 10px;
    border-radius: 8px;
    color: var(--fg);
    font-size: 13px;
    cursor: pointer;
  }
  .sidebar-new:hover { background: var(--hover); }
  .sidebar-new svg { width: 15px; height: 15px; stroke: var(--fg-2); fill: none; stroke-width: 1.6; }

  [data-app-action-sidebar-scroll] {
    flex: 1;
    overflow-y: auto;
    padding: 0 10px 18px;
    scrollbar-width: none;
  }
  .section-label {
    padding: 10px 8px 5px;
    font-size: 11.5px;
    font-weight: 500;
    color: var(--fg-3);
  }
  .project-row {
    display: flex;
    align-items: center;
    gap: 7px;
    height: 30px;
    padding: 0 8px;
    border-radius: 8px;
    color: var(--fg-2);
    font-size: 12.5px;
    font-weight: 500;
    cursor: pointer;
  }
  .project-row.selected { background: var(--hover); color: var(--fg); }
  .project-row svg { width: 14px; height: 14px; stroke: currentColor; fill: none; stroke-width: 1.5; flex: none; opacity: 0.78; }
  .thread-row {
    position: relative;
    display: flex;
    align-items: center;
    height: 31px;
    padding: 0 8px 0 22px;
    border-radius: 8px;
    color: #202020;
    font-size: 13px;
    cursor: pointer;
    margin-bottom: 1px;
    transition: background-color 0.12s ease;
  }
  .thread-row:hover { background: var(--hover); }
  .thread-row[data-app-action-sidebar-thread-active="true"] {
    background: var(--active);
    font-weight: 500;
    color: #0d0d0d;
  }
  .thread-title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .thread-row:hover .thread-title {
    -webkit-mask-image: linear-gradient(90deg, #000 72%, transparent 98%);
    mask-image: linear-gradient(90deg, #000 72%, transparent 98%);
  }
  .thread-actions {
    position: absolute;
    right: 4px;
    top: 50%;
    transform: translateY(-50%);
    display: inline-flex;
    align-items: center;
    gap: 1px;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.12s ease;
  }
  .thread-row:hover .thread-actions { opacity: 1; pointer-events: auto; }
  .native-row-btn {
    width: 24px;
    height: 24px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    cursor: pointer;
    color: #0d0d0d;
  }
  .native-row-btn:hover { background: rgba(0, 0, 0, 0.06); }
  .native-row-btn svg {
    width: 14px;
    height: 14px;
    stroke: #7a7a7a;
    opacity: 0.72;
    fill: none;
    stroke-width: 1.35;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .native-row-btn:hover svg { stroke: #0d0d0d; opacity: 1; }
  .show-more {
    padding: 4px 22px 6px;
    font-size: 12px;
    color: var(--fg-3);
  }

  /* 主对话区 */
  .thread-scroll-container {
    position: fixed;
    top: 44px;
    left: 284px;
    right: 0;
    bottom: 0;
    background: var(--bg);
    overflow: hidden;
  }
  .conversation-stage {
    position: relative;
    width: 100%;
    height: 100%;
    transition: padding-right 0.24s cubic-bezier(0.22, 1, 0.36, 1);
  }
  body.drawer-open .conversation-stage {
    padding-right: 320px;
  }
  .welcome-view {
    height: calc(100% - 138px);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 14px;
  }
  .welcome-logo {
    width: 44px;
    height: 44px;
    color: #a9a9a9;
  }
  .welcome-heading {
    margin: 0;
    font-size: 26px;
    font-weight: 500;
    letter-spacing: -0.02em;
    color: #141414;
  }
  .welcome-heading .proj {
    text-decoration: underline;
    text-decoration-color: rgba(0, 0, 0, 0.2);
    text-underline-offset: 5px;
  }

  .chat-view {
    display: none;
    max-width: 640px;
    margin: 0 auto;
    padding: 26px 28px 160px;
  }
  .chat-view.visible { display: block; }
  .bubble-user {
    margin-left: auto;
    margin-bottom: 22px;
    width: fit-content;
    max-width: 78%;
    padding: 10px 16px;
    border-radius: 18px;
    background: #141414;
    color: #ffffff;
    font-size: 14px;
    line-height: 1.55;
  }
  .bubble-assistant {
    color: #1a1a1a;
    font-size: 14.5px;
    line-height: 1.72;
  }
  .bubble-assistant p { margin: 0 0 13px; }
  .bubble-assistant code {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12.5px;
    background: rgba(0, 0, 0, 0.05);
    padding: 1px 5px;
    border-radius: 5px;
  }
  .assistant-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-top: 10px;
    color: #8f8f8f;
  }
  .assistant-actions svg { width: 15px; height: 15px; stroke: currentColor; fill: none; stroke-width: 1.5; }

  /* 底部输入框 */
  .composer-wrap {
    position: absolute;
    left: 50%;
    bottom: 22px;
    transform: translateX(-50%);
    width: min(596px, calc(100% - 48px));
    transition: left 0.24s cubic-bezier(0.22, 1, 0.36, 1), width 0.24s cubic-bezier(0.22, 1, 0.36, 1);
  }
  body.drawer-open .composer-wrap {
    left: calc(50% - 160px);
    width: min(560px, calc(100% - 368px));
  }
  .composer-chipbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 7px 14px 12px;
    margin: 0 10px -8px;
    border-radius: 14px 14px 0 0;
    background: #f4f4f4;
    border: 1px solid rgba(0, 0, 0, 0.06);
    border-bottom: 0;
    font-size: 12px;
    color: var(--fg-2);
  }
  .composer-chipbar.hidden { display: none; }
  .composer-box {
    position: relative;
    background: #ffffff;
    border: 1px solid rgba(0, 0, 0, 0.1);
    border-radius: 22px;
    box-shadow: 0 4px 18px rgba(0, 0, 0, 0.045);
    padding: 13px 14px 10px 16px;
  }
  .composer-input {
    width: 100%;
    border: 0;
    outline: none;
    background: transparent;
    font: 14px/1.45 inherit;
    color: var(--fg);
    resize: none;
    height: 26px;
  }
  .composer-input::placeholder { color: #a4a4a4; }
  .composer-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-top: 8px;
  }
  .composer-foot-left {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 12.5px;
    color: var(--fg-2);
  }
  .composer-foot-right {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .send-circle {
    width: 28px;
    height: 28px;
    border-radius: 999px;
    background: #9a9a9a;
    color: #fff;
    display: grid;
    place-items: center;
  }
  .send-circle svg { width: 15px; height: 15px; stroke: currentColor; fill: none; stroke-width: 2; }

  /* 拟真 macOS 光标叠加层 */
  #demo-cursor {
    position: fixed;
    left: 0;
    top: 0;
    width: 22px;
    height: 22px;
    pointer-events: none;
    z-index: 2147483647;
    transform: translate3d(760px, 440px, 0);
    filter: drop-shadow(0 2px 3px rgba(0, 0, 0, 0.28));
    opacity: 0;
    transition: opacity 0.16s ease;
  }
  #demo-cursor.visible { opacity: 1; }
  #demo-click-ring {
    position: fixed;
    left: 0;
    top: 0;
    width: 24px;
    height: 24px;
    margin: -12px 0 0 -12px;
    border-radius: 999px;
    border: 2px solid rgba(37, 99, 235, 0.52);
    background: rgba(37, 99, 235, 0.12);
    pointer-events: none;
    z-index: 2147483646;
    opacity: 0;
    transform: scale(0.4);
  }
  #demo-click-ring.pop {
    animation: demo-ring-pop 0.36s cubic-bezier(0.22, 1, 0.36, 1) forwards;
  }
  @keyframes demo-ring-pop {
    0% { opacity: 0.9; transform: scale(0.4); }
    100% { opacity: 0; transform: scale(1.7); }
  }
</style>
</head>
<body>
  <aside class="app-rail" aria-label="导航">
    <div class="rail-btn active" title="主页"><svg viewBox="0 0 24 24"><path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5.5v-6.5h-5V21H4a1 1 0 0 1-1-1z"/></svg></div>
    <div class="rail-btn" title="媒体"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="1.6"/><path d="m21 16-5.5-5.5L8 18"/></svg></div>
    <div class="rail-btn" title="定时"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg></div>
    <div class="rail-btn" title="文档"><svg viewBox="0 0 24 24"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v17H6.5A2.5 2.5 0 0 0 4 22z"/><path d="M8 7h8M8 11h6"/></svg></div>
    <div class="rail-btn" title="技能"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 8v8M8 12h8"/></svg></div>
    <div class="rail-btn" title="更多"><svg viewBox="0 0 24 24"><circle cx="6" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="18" cy="12" r="1.4" fill="currentColor" stroke="none"/></svg></div>
  </aside>

  <header class="codex-topbar">
    <div class="topbar-left">
      <div class="topbar-nav">
        <button class="topbar-icon-btn" type="button" aria-label="返回"><svg viewBox="0 0 24 24"><path d="M19 12H5m6-6-6 6 6 6"/></svg></button>
        <button class="topbar-icon-btn" type="button" aria-label="前进"><svg viewBox="0 0 24 24"><path d="M5 12h14m-6-6 6 6-6 6"/></svg></button>
        <button class="topbar-icon-btn" type="button" aria-label="侧栏"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/></svg></button>
      </div>
      <div class="topbar-thread-crumb" id="topbar-crumb">
        <svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
        <span id="topbar-crumb-title">升级 hls.js</span>
      </div>
    </div>
    <div class="topbar-right">
      <button class="plus-pill" type="button">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2 14.8 9.2 22 12l-7.2 2.8L12 22l-2.8-7.2L2 12l7.2-2.8z"/></svg>
        获取 Plus
      </button>
      <button class="topbar-icon-btn" id="native-summary-toggle" type="button" data-thread-summary-panel-toggle="" aria-label="Toggle pinned summary" aria-pressed="false" title="摘要">
        <svg viewBox="0 0 24 24"><rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="M15 4.5v15"/></svg>
      </button>
    </div>
  </header>

  <nav id="app-shell-sidebar">
    <div class="sidebar-head">
      <div class="sidebar-brand">Codex <svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg></div>
      <div class="sidebar-head-actions">
        <button class="topbar-icon-btn" type="button" aria-label="通知"><svg viewBox="0 0 24 24"><path d="M6 10a6 6 0 0 1 12 0c0 5 2 6.5 2 6.5H4s2-1.5 2-6.5"/><path d="M10 20a2 2 0 0 0 4 0"/></svg></button>
        <button class="topbar-icon-btn" type="button" aria-label="搜索"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/></svg></button>
      </div>
    </div>
    <div class="sidebar-new" id="new-chat-btn">
      <svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
      <span>新聊天</span>
    </div>
    <div data-app-action-sidebar-scroll="" id="sidebar-scroll"></div>
  </nav>

  <main class="thread-scroll-container" data-request-input-activity-root="">
    <div class="conversation-stage">
      <div class="welcome-view" id="welcome-view">
        <svg class="welcome-logo" viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
          <path d="M17.5 11.5a7.5 7.5 0 0 1 13 0 7.5 7.5 0 0 1 6.5 11.2 7.5 7.5 0 0 1-6.5 11.3 7.5 7.5 0 0 1-13 0A7.5 7.5 0 0 1 11 22.7a7.5 7.5 0 0 1 6.5-11.2Z"/>
          <path d="m19 20 3.6 3-3.6 3M24.8 27h4.2"/>
        </svg>
        <h1 class="welcome-heading">我们应该在 <span class="proj">docs-site</span> 中做些什么？</h1>
      </div>

      <div class="chat-view" id="chat-view" data-thread-user-message-navigation-content="">
        <div class="bubble-user" id="chat-user-msg"></div>
        <div class="bubble-assistant" id="chat-assistant-msg"></div>
        <div class="assistant-actions">
          <svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          <svg viewBox="0 0 24 24"><path d="M7 10v10M14 9V5a3 3 0 0 0-3-3l-4 9v10h11.3a2 2 0 0 0 2-1.7l1.2-7.5a2 2 0 0 0-2-2.3z"/></svg>
          <svg viewBox="0 0 24 24"><path d="M17 14V4M10 15v4a3 3 0 0 0 3 3l4-9V4H5.7a2 2 0 0 0-2 1.7L2.5 13.2a2 2 0 0 0 2 2.3z"/></svg>
          <svg viewBox="0 0 24 24"><circle cx="6" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="18" cy="12" r="1.4" fill="currentColor" stroke="none"/></svg>
        </div>
      </div>

      <div class="composer-wrap" data-thread-scroll-footer="">
        <div class="composer-chipbar" id="composer-chipbar">
          <span>docs-site</span>
          <span>创建 Git 存储库</span>
        </div>
        <div class="composer-box">
          <textarea class="composer-input" id="composer" placeholder="随心输入"></textarea>
          <div class="composer-foot">
            <div class="composer-foot-left">
              <span style="font-size:17px;line-height:1">＋</span>
              <span>完全访问</span>
            </div>
            <div class="composer-foot-right">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#6b6b6b" stroke-width="1.6"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>
              <div class="send-circle"><svg viewBox="0 0 24 24"><path d="M12 19V5m-6 6 6-6 6 6"/></svg></div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </main>

  <div id="demo-click-ring"></div>
  <svg id="demo-cursor" viewBox="0 0 24 24">
    <path d="M4.2 2.4 18.8 14.3l-6.1.5 3.1 6.4-2.5 1.2-3.1-6.5-4.3 4.1z" fill="#111111" stroke="#ffffff" stroke-width="1.6" stroke-linejoin="round"/>
  </svg>

  <script>
    const PIN_SVG = '<svg viewBox="0 0 16 16"><path d="M9.8 2.6 13.4 6.2 11.7 7.9l-.6-.3-2.6 2.6.6 1.7-1.2 1.2-2.2-2.2-2.8 2.8-.7-.7 2.8-2.8-2.2-2.2 1.2-1.2 1.7.6 2.6-2.6-.3-.6z"/></svg>';
    const ARCHIVE_SVG = '<svg viewBox="0 0 16 16"><rect x="2.3" y="3" width="11.4" height="3" rx="0.9"/><path d="M3.4 6v6.2a1.1 1.1 0 0 0 1.1 1.1h7a1.1 1.1 0 0 0 1.1-1.1V6"/><path d="M6.4 8.8h3.2"/></svg>';
    const FOLDER_SVG = '<svg viewBox="0 0 16 16"><path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.4h5.3A1.2 1.2 0 0 1 14 5.6v6.2a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8z"/></svg>';

    globalThis.__DEMO_THREADS__ = {
      "01a18216-3b02-7db0-b394-000000000001": {
        title: "发布 v0.5 检查清单",
        project: "notes",
        user: "整理一下 v0.5 发布前需要确认的冒烟项和截图清单。",
        assistant: [
          "已完成卡片外框、双端侧栏标记和 Trace 波浪折叠的全部冒烟检查。",
          "剩余步骤：确认 README 动图与切换器截图已替换为新版样式，随后执行 <code>npm run release -- 0.5.7</code>。"
        ]
      },
      "01a18216-3b02-7db0-b394-000000000002": {
        title: "评审设置页二期前端",
        project: "notes",
        user: "评审一下设置页二期的前端改动，有问题直接列出来。",
        assistant: [
          "设置页二期的前端改动看完了，整体没有阻塞问题，有一处需要你定：",
          "「播放提醒」分组和 #482 里调整的分组间距有冲突，先合并哪个会影响另一个要不要返工；预览环境目前还是旧版本。",
          "要先合并 #482 还是先发预览？"
        ]
      },
      "01a18216-3b02-7db0-b394-000000000003": {
        title: "升级 hls.js",
        project: "notes",
        user: "把 hls.js 升到 1.6，红果和 Emby 的播放冒烟都跑一遍。",
        assistant: [
          "已把 <code>hls.js</code> 从 1.5.17 升级到 1.6.2。",
          "红果和 Emby 的播放冒烟都通过了：首帧、拖动进度、字幕轨挂载和 <code>LocalHlsSession</code> 尾段扫描都正常，控制台没有新的报错。",
          "改动只涉及 <code>package.json</code> 和锁文件，可以直接合并。"
        ]
      },
      "01a18216-3b02-7db0-b394-000000000004": {
        title: "准备周五分享",
        project: "notes",
        user: "帮我整理周五内部分享的提纲，重点讲多 Agent 并行协作工作流。",
        assistant: [
          "已起草 3 节提纲，卡在补充真实 Trace 截图这一步，等待确认是否需要附带 Antigravity 对比。"
        ]
      },
      "01a18216-3b02-7db0-b394-000000000005": {
        title: "接入任务看板",
        project: "notes",
        user: "帮我把任务看板卡片接入到新的卡片外壳里。",
        assistant: [
          "看板已接入 <code>card-shell</code> 折叠标题栏，并同步了侧栏 6px 圆点与悬停加入按钮，等你确认样式。"
        ]
      },
      "01a18216-3b02-7db0-b394-000000000011": { title: "整理周报数据", project: "docs-site", user: "汇总本周的构建与发布数据。", assistant: ["本周共发布 3 个版本，全平台 CI 均已通过。"] },
      "01a18216-3b02-7db0-b394-000000000012": { title: "排查代理超时", project: "docs-site", user: "查一下本地代理偶发超时的原因。", assistant: ["定位到是端口探活超时阈值过短，已调整为 3s。"] },
      "01a18216-3b02-7db0-b394-000000000013": { title: "Emby 字幕偏移", project: "docs-site", user: "Emby 切源后外挂字幕慢半拍。", assistant: ["已改为根据起始分片偏移校准 VTTCue 时间轴。"] },
      "01a18216-3b02-7db0-b394-000000000014": { title: "重构播放器状态机", project: "docs-site", user: "把播放器状态切换收敛成有限状态机。", assistant: ["已完成状态机拆分并补齐单元测试。"] },
      "01a18216-3b02-7db0-b394-000000000015": { title: "补齐 Windows 测试", project: "docs-site", user: "修一下 Windows 下的路径断言。", assistant: ["已改用 path.dirname 并通过 windows-latest CI。"] },
      "01a18216-3b02-7db0-b394-000000000021": { title: "优化首屏加载", project: "playground", user: "分析首屏 bundle 体积。", assistant: ["已延迟加载非核心卡片模块。"] },
      "01a18216-3b02-7db0-b394-000000000022": { title: "接入暗色主题", project: "playground", user: "同步宿主亮暗色主题变量。", assistant: ["已接入 mirror-theme 自动跟随系统主题。"] },
      "01a18216-3b02-7db0-b394-000000000023": { title: "迁移到 pnpm", project: "playground", user: "评估依赖安装提速方案。", assistant: ["对比完成，保持 npm ci 以兼顾 Homebrew 配方。"] }
    };

    const PROJECTS = [
      { id: "/Users/me/projects/notes", label: "notes", section: "pinned", ids: [
        "01a18216-3b02-7db0-b394-000000000001",
        "01a18216-3b02-7db0-b394-000000000002",
        "01a18216-3b02-7db0-b394-000000000003",
        "01a18216-3b02-7db0-b394-000000000004",
        "01a18216-3b02-7db0-b394-000000000005"
      ] },
      { id: "/Users/me/projects/docs-site", label: "docs-site", section: "projects", selected: true, ids: [
        "01a18216-3b02-7db0-b394-000000000011",
        "01a18216-3b02-7db0-b394-000000000012",
        "01a18216-3b02-7db0-b394-000000000013",
        "01a18216-3b02-7db0-b394-000000000014",
        "01a18216-3b02-7db0-b394-000000000015"
      ] },
      { id: "/Users/me/projects/playground", label: "playground", section: "projects", ids: [
        "01a18216-3b02-7db0-b394-000000000021",
        "01a18216-3b02-7db0-b394-000000000022",
        "01a18216-3b02-7db0-b394-000000000023"
      ] }
    ];

    function renderSidebar() {
      const container = document.getElementById("sidebar-scroll");
      const makeRows = (proj) => proj.ids.map((id) => {
        const meta = globalThis.__DEMO_THREADS__[id];
        return \`<div class="thread-row" data-app-action-sidebar-thread-row="" data-app-action-sidebar-thread-id="local:\${id}" data-app-action-sidebar-thread-kind="local" data-app-action-sidebar-thread-active="false" data-app-action-sidebar-thread-pinned="\${proj.section === 'pinned'}" data-app-action-sidebar-thread-selected="false" data-app-action-sidebar-thread-title="\${meta.title}">
          <span class="thread-title" data-thread-title="">\${meta.title}</span>
          <div class="thread-actions">
            <button class="native-row-btn" type="button" aria-label="置顶" title="置顶">\${PIN_SVG}</button>
            <button class="native-row-btn" type="button" aria-label="归档" title="归档">\${ARCHIVE_SVG}</button>
          </div>
        </div>\`;
      }).join("");

      const pinned = PROJECTS.filter((p) => p.section === "pinned");
      const regular = PROJECTS.filter((p) => p.section === "projects");
      container.innerHTML = [
        '<div class="section-label">置顶</div>',
        ...pinned.map((p) => \`<div class="project-row" data-app-action-sidebar-project-row="" data-app-action-sidebar-project-id="\${p.id}" data-app-action-sidebar-project-label="\${p.label}" data-app-action-sidebar-project-collapsed="false">\${FOLDER_SVG}<span>\${p.label}</span></div><div data-app-action-sidebar-project-list-id="\${p.id}" data-app-action-sidebar-project-show-all="true">\${makeRows(p)}</div><div class="show-more">展开显示</div>\`),
        '<div class="section-label">项目</div>',
        ...regular.map((p) => \`<div class="project-row\${p.selected ? ' selected' : ''}" data-app-action-sidebar-project-row="" data-app-action-sidebar-project-id="\${p.id}" data-app-action-sidebar-project-label="\${p.label}" data-app-action-sidebar-project-collapsed="false">\${FOLDER_SVG}<span>\${p.label}</span></div><div data-app-action-sidebar-project-list-id="\${p.id}" data-app-action-sidebar-project-show-all="true">\${makeRows(p)}</div><div class="show-more">展开显示</div>\`)
      ].join("");
    }
    renderSidebar();

    globalThis.__DEMO_OPEN_THREAD__ = (id) => {
      for (const row of document.querySelectorAll("[data-app-action-sidebar-thread-active=true]")) {
        row.setAttribute("data-app-action-sidebar-thread-active", "false");
        row.setAttribute("data-app-action-sidebar-thread-selected", "false");
      }
      const welcome = document.getElementById("welcome-view");
      const chat = document.getElementById("chat-view");
      const crumb = document.getElementById("topbar-crumb");
      const crumbTitle = document.getElementById("topbar-crumb-title");
      const chipbar = document.getElementById("composer-chipbar");
      const composer = document.getElementById("composer");
      if (!id || !globalThis.__DEMO_THREADS__[id]) {
        welcome.style.display = "flex";
        chat.classList.remove("visible");
        crumb.classList.remove("visible");
        chipbar.classList.remove("hidden");
        composer.placeholder = "随心输入";
        return;
      }
      const row = document.querySelector(\`[data-app-action-sidebar-thread-id="local:\${id}"]\`);
      if (row) {
        row.setAttribute("data-app-action-sidebar-thread-active", "true");
        row.setAttribute("data-app-action-sidebar-thread-selected", "true");
      }
      const data = globalThis.__DEMO_THREADS__[id];
      welcome.style.display = "none";
      chat.classList.add("visible");
      crumb.classList.add("visible");
      crumbTitle.textContent = data.title;
      chipbar.classList.add("hidden");
      composer.placeholder = "和 Codex 一起工作";
      document.getElementById("chat-user-msg").textContent = data.user;
      document.getElementById("chat-assistant-msg").innerHTML = data.assistant.map((p) => \`<p>\${p}</p>\`).join("");
    };

    document.addEventListener("click", (event) => {
      if (event.target.closest("button")) return;
      const row = event.target.closest("[data-app-action-sidebar-thread-row]");
      if (!row) return;
      const raw = row.getAttribute("data-app-action-sidebar-thread-id") || "";
      const id = raw.slice(raw.lastIndexOf(":") + 1);
      globalThis.__DEMO_OPEN_THREAD__(id);
    });

    // 监听 Companion 抽屉开合，联动对话区柔和让位
    const syncDrawerClass = () => {
      const open = Boolean(globalThis.__AGENT_COMPANION__?.runtime?.getDiagnostics?.()?.adapter?.visible);
      document.body.classList.toggle("drawer-open", open);
    };
    setInterval(syncDrawerClass, 60);

    // 统一取卡片外槽与 ShadowRoot（兼容独立抽屉 shell 内与页面根下两种挂载位置）
    globalThis.__COMPANION_HOST__ = () =>
      document.getElementById("agent-companion-root")
      || document.getElementById("agent-companion-root-shell")?.shadowRoot?.getElementById("agent-companion-root")
      || null;
    globalThis.__CARD_SLOT__ = (id) =>
      globalThis.__COMPANION_HOST__()?.shadowRoot?.querySelector(\`.slot[data-card="\${id}"]\`) || null;
    globalThis.__CARD_ROOT__ = (id) =>
      globalThis.__CARD_SLOT__(id)?.querySelector(".content")?.shadowRoot || null;

    // 拟真光标控制
    globalThis.__DEMO_CURSOR__ = { x: 760, y: 440 };
    globalThis.__SET_CURSOR__ = (x, y, visible = true) => {
      globalThis.__DEMO_CURSOR__ = { x, y };
      const el = document.getElementById("demo-cursor");
      el.style.transform = \`translate3d(\${x}px, \${y}px, 0)\`;
      el.classList.toggle("visible", visible);
    };
    globalThis.__POP_CLICK__ = (x, y) => {
      const ring = document.getElementById("demo-click-ring");
      ring.style.left = \`\${x}px\`;
      ring.style.top = \`\${y}px\`;
      ring.classList.remove("pop");
      void ring.offsetWidth;
      ring.classList.add("pop");
    };
  </script>
</body>
</html>`;
}

// 构造页面内 Mock RPC 后端（挂在 globalThis.__AGENT_COMPANION_RPC__），
// 返回 Promise 即可被真实的 createRpcClient 直接消费。
function buildMockRpcBootstrapScript({ videoUrl, postersBase64, scenario }) {
  return `(() => {
    const POSTERS = ${JSON.stringify(postersBase64)};
    const VIDEO_URL = ${JSON.stringify(videoUrl)};
    const SCENARIO = ${JSON.stringify(scenario)};

    const now = Date.now();
    const min = 60_000;
    const hour = 3_600_000;
    const day = 86_400_000;
    const s = 1000;

    const IDS = {
      release: "01a18216-3b02-7db0-b394-000000000001",
      review:  "01a18216-3b02-7db0-b394-000000000002",
      hls:     "01a18216-3b02-7db0-b394-000000000003",
      share:   "01a18216-3b02-7db0-b394-000000000004",
      board:   "01a18216-3b02-7db0-b394-000000000005"
    };

    const initialTasks = SCENARIO === "hongguo" ? [
      {
        threadId: IDS.release,
        suggestedName: "发布 v0.5 检查清单",
        customName: null,
        color: 3,
        projectId: "/Users/me/projects/notes",
        addedAt: now - 30 * min,
        seenAt: now - 30 * min,
        status: "running",
        updatedAt: now - 5 * s,
        activity: "跑冒烟并截图确认",
        summary: "正在运行全量冒烟并更新截图",
        plan: { total: 4, done: 2, active: 2, steps: [
          { text: "梳理现有看板卡片结构", status: "completed" },
          { text: "改条目样式与配色", status: "completed" },
          { text: "跑冒烟并截图确认", status: "in_progress" },
          { text: "整理改动说明", status: "pending" }
        ] }
      },
      {
        threadId: IDS.review,
        suggestedName: "评审设置页二期前端",
        customName: null,
        color: 1,
        projectId: "/Users/me/projects/notes",
        addedAt: now - 25 * min,
        seenAt: now - 25 * min,
        status: "running",
        updatedAt: now - 8 * s,
        activity: "审阅 settings-panel.mjs",
        summary: "审阅 settings-panel.mjs",
        plan: null
      },
      {
        threadId: IDS.hls,
        suggestedName: "升级 hls.js",
        customName: null,
        color: 2,
        projectId: "/Users/me/projects/notes",
        addedAt: now - 40 * min,
        seenAt: now - 5 * min,
        status: "idle",
        updatedAt: now - 25 * min,
        summary: "已升级到 1.6.2，播放冒烟通过",
        plan: null
      }
    ] : [
      {
        threadId: IDS.review,
        suggestedName: "评审设置页二期前端",
        customName: null,
        color: 1,
        projectId: "/Users/me/projects/notes",
        addedAt: now - 3 * hour,
        seenAt: 1,
        status: "asking",
        updatedAt: now - 2 * hour,
        summary: "要先合并 #482 还是先发预览？",
        plan: null
      },
      {
        threadId: IDS.hls,
        suggestedName: "升级 hls.js",
        customName: null,
        color: 2,
        projectId: "/Users/me/projects/notes",
        addedAt: now - 50 * min,
        seenAt: 1,
        status: "idle",
        updatedAt: now - 25 * min,
        summary: "已升级到 1.6.2，播放冒烟通过",
        plan: null
      },
      {
        threadId: IDS.share,
        suggestedName: "准备周五分享",
        customName: null,
        color: 0,
        projectId: "/Users/me/projects/notes",
        addedAt: now - 4 * day,
        seenAt: 1,
        status: "interrupted",
        updatedAt: now - 3 * day,
        summary: "已中断，需要你处理",
        plan: null
      },
      {
        threadId: IDS.release,
        suggestedName: "发布 v0.5 检查清单",
        customName: null,
        color: 3,
        projectId: "/Users/me/projects/notes",
        addedAt: now - 35 * min,
        seenAt: now - 35 * min,
        status: "running",
        updatedAt: now - 3 * s,
        activity: "跑冒烟并截图确认",
        summary: "样式已改完，正在跑冒烟确认",
        plan: { total: 4, done: 2, active: 2, steps: [
          { text: "梳理现有看板卡片结构", status: "completed" },
          { text: "改条目样式与配色", status: "completed" },
          { text: "跑冒烟并截图确认", status: "in_progress" },
          { text: "整理改动说明", status: "pending" }
        ] }
      },
      {
        threadId: IDS.board,
        suggestedName: "接入任务看板",
        customName: null,
        color: 4,
        projectId: "/Users/me/projects/notes",
        addedAt: now - 12 * min,
        seenAt: now - 1 * min,
        status: "idle",
        updatedAt: now - 6 * min,
        summary: "看板已接入，等你确认样式",
        plan: null
      }
    ];

    let tasks = initialTasks.map((t) => ({ ...t }));
    let recent = [IDS.review, IDS.release, IDS.hls, IDS.share, IDS.board];
    let revision = 1;
    const watchers = [];
    const wakeWatchers = () => {
      while (watchers.length) watchers.shift()?.();
    };

    const boardView = () => ({
      tasks: tasks.map((task) => ({
        ...task,
        name: task.customName || task.suggestedName,
        unread: task.status !== "running" && task.updatedAt > task.seenAt
      })),
      sig: \`rev-\${revision}\`,
      now: Date.now()
    });

    const pickColor = () => {
      const used = new Array(8).fill(0);
      for (const t of tasks) used[t.color % 8] += 1;
      return used.indexOf(Math.min(...used));
    };

    // Trace 数据：包含一段 > 35s 的长命令以触发新版波浪折叠（≈），以及并行工具调用与计划进度。
    const buildTrace = (threadId) => {
      const cur = Date.now();
      const seg = (lane, kind, from, to, label, extra = {}) => ({ lane, kind, start: from, end: to, label, ...extra });
      const t1 = cur - 14 * min;
      const t2 = cur - 115 * s;
      const turns = [
        {
          start: t1, end: t1 + 52 * s, status: "done", asking: false, ttftMs: 1400,
          tokens: { input: 38200, output: 1940, reasoning: 720 },
          segments: [
            seg("model", "think", t1, t1 + 10 * s, "思考"),
            seg("model", "call", t1 + 10 * s, t1 + 13 * s, "准备修改 renderer.mjs", { tokens: { output: 540, reasoning: 260, perSecond: 48 } }),
            seg("edit", "tool", t1 + 13 * s, t1 + 17 * s, "修改 renderer.mjs", { failed: false }),
            seg("agent", "tool", t1 + 17 * s, t1 + 38 * s, "派出子代理检查样式", { failed: false }),
            seg("model", "reply", t1 + 38 * s, t1 + 52 * s, "已完成卡片样式微调", { tokens: { output: 1400, reasoning: 460, perSecond: 62 } })
          ]
        },
        {
          start: t2, end: null, status: "running", asking: false, ttftMs: 1100,
          tokens: { input: 54600, output: 1280, reasoning: 420 },
          segments: [
            seg("model", "think", t2, t2 + 12 * s, "思考"),
            seg("model", "call", t2 + 12 * s, t2 + 16 * s, "准备运行 npm run smoke", { tokens: { output: 900, reasoning: 300, perSecond: 58 } }),
            // 76 秒长命令，自动触发新版跨泳道波浪折叠（≈ 胶囊）
            seg("shell", "tool", t2 + 16 * s, t2 + 92 * s, "运行 npm run smoke", { failed: false }),
            seg("edit", "tool", t2 + 20 * s, t2 + 34 * s, "更新 smoke-task-board.mjs", { failed: false }),
            seg("model", "think", t2 + 92 * s, null, "思考中")
          ],
          notes: [
            { at: t2 + 6 * s, text: "先跑全量冒烟，确认圆角、间距和侧栏圆点都达标" },
            { at: t2 + 94 * s, text: "冒烟已通过，正在整理最终改动说明" }
          ]
        }
      ];
      const task = tasks.find((t) => t.threadId === threadId);
      const plan = task?.plan ? {
        createdAt: t1 + 4 * s,
        updatedAt: t2 + 16 * s,
        explanation: "样式已改完，正在跑冒烟确认",
        steps: [
          { text: "梳理现有看板卡片结构", status: "completed", start: t1 + 4 * s, end: t1 + 26 * s },
          { text: "改条目样式与配色", status: "completed", start: t1 + 26 * s, end: t2 + 16 * s },
          { text: "跑冒烟并截图确认", status: "in_progress", start: t2 + 16 * s, end: null },
          { text: "整理改动说明", status: "pending", start: null, end: null }
        ]
      } : null;
      return {
        threadId,
        model: "gpt-5.6-codex",
        contextWindow: 258400,
        turns,
        updatedAt: cur,
        plan,
        sig: \`trace-\${threadId}-\${revision}\`,
        now: cur
      };
    };

    // 红果演示片单（虚构剧名 + 本地模糊封面 + 本地散景视频）
    const DRAMAS = [
      { id: "7686008653844859966", name: "重回九八：从修收音机开始", totalEpisodes: 82, playableEpisodes: 82, posterUrl: "https://mock.local/p0.svg", description: "年代轻喜剧演示数据，封面与画面已模糊处理。" },
      { id: "7683432711033211928", name: "重生，他只做创一代", totalEpisodes: 73, playableEpisodes: 73, posterUrl: "https://mock.local/p1.svg", description: "都市创业演示数据，封面与画面已模糊处理。" },
      { id: "7681951473533471768", name: "星海客栈奇遇记", totalEpisodes: 65, playableEpisodes: 65, posterUrl: "https://mock.local/p2.svg", description: "奇幻短剧演示数据，封面与画面已模糊处理。" },
      { id: "7682645700781296665", name: "长安小厨神", totalEpisodes: 60, playableEpisodes: 60, posterUrl: "https://mock.local/p3.svg", description: "古风轻喜剧演示数据，封面与画面已模糊处理。" },
      { id: "7685094877408395573", name: "垫底漫画家：靠画架构图出圈", totalEpisodes: 54, playableEpisodes: 54, posterUrl: "https://mock.local/p4.svg", description: "职场轻喜剧演示数据，封面与画面已模糊处理。" },
      { id: "7687123409812340011", name: "回到 2005 写代码", totalEpisodes: 48, playableEpisodes: 48, posterUrl: "https://mock.local/p5.svg", description: "怀旧科技演示数据，封面与画面已模糊处理。" }
    ];
    let hongguoList = DRAMAS.slice(0, 3).map(({ id, name, posterUrl }) => ({ id, name, posterUrl }));

    // 供外部编排脚本在录制途中触发实时状态变化（例如任务完成、任务需要确认）
    globalThis.__DEMO_CTRL__ = {
      IDS,
      completeReleaseTask() {
        const t = tasks.find((item) => item.threadId === IDS.release);
        if (!t) return;
        t.status = "idle";
        t.activity = "冒烟通过，截图已更新";
        t.summary = "冒烟通过，截图已更新";
        t.updatedAt = Date.now();
        t.seenAt = 1;
        if (t.plan) {
          t.plan = {
            ...t.plan,
            done: 4,
            active: null,
            steps: t.plan.steps.map((step) => ({ ...step, status: "completed" }))
          };
        }
        revision += 1;
        wakeWatchers();
      },
      triggerReviewNeedsInput() {
        const t = tasks.find((item) => item.threadId === IDS.review);
        if (!t) return;
        t.status = "asking";
        t.activity = "要先合并 #482 还是先发预览？";
        t.summary = "要先合并 #482 还是先发预览？";
        t.updatedAt = Date.now();
        t.seenAt = 1;
        revision += 1;
        wakeWatchers();
      }
    };

    globalThis.__AGENT_COMPANION_RPC__ = (raw) => {
      const req = JSON.parse(raw);
      const { method, params = {} } = req;
      if (method === "rpc.cancel") return undefined;
      if (method === "rpc.ping") return Promise.resolve({ ok: true });

      // companion.*
      if (method === "companion.update.status") {
        return Promise.resolve({ currentVersion: "0.5.7", latestVersion: "0.5.7", hasUpdate: false, notice: null });
      }
      if (method === "companion.agent.status") {
        return Promise.resolve({ running: true, version: "0.5.7" });
      }

      // proxy.*
      if (method === "proxy.status") {
        return Promise.resolve({ supported: true, app: "Codex", running: true, proxyPort: 7890, reachable: true, canRestart: false });
      }

      // tasks.*
      if (method === "tasks.list") return Promise.resolve(boardView());
      if (method === "tasks.watch") {
        const view = boardView();
        if (params.since !== view.sig) return Promise.resolve(view);
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve(boardView()), Math.min(params.waitMs || 2000, 1500));
          watchers.push(() => { clearTimeout(timer); resolve(boardView()); });
        });
      }
      if (method === "tasks.add") {
        if (!tasks.some((t) => t.threadId === params.threadId)) {
          tasks.unshift({
            threadId: params.threadId,
            suggestedName: params.title || "新会话",
            customName: null,
            color: pickColor(),
            projectId: params.projectId || null,
            addedAt: Date.now(),
            seenAt: Date.now(),
            status: "idle",
            updatedAt: Date.now() - 2 * min,
            activity: "已加入任务看板",
            plan: null
          });
          revision += 1;
          wakeWatchers();
        }
        return Promise.resolve(boardView());
      }
      if (method === "tasks.remove") {
        const index = tasks.findIndex((t) => t.threadId === params.threadId);
        const removed = index >= 0 ? { task: tasks[index], index } : null;
        if (index >= 0) {
          tasks.splice(index, 1);
          revision += 1;
          wakeWatchers();
        }
        return Promise.resolve({ ...boardView(), removed });
      }
      if (method === "tasks.seen") {
        const t = tasks.find((item) => item.threadId === params.threadId);
        if (t && t.seenAt < (params.at || Date.now())) {
          t.seenAt = params.at || Date.now();
          revision += 1;
          wakeWatchers();
        }
        return Promise.resolve(boardView());
      }
      if (method === "tasks.recent") return Promise.resolve({ recent: [...recent] });
      if (method === "tasks.visit") {
        recent = [params.threadId, ...recent.filter((id) => id !== params.threadId)];
        return Promise.resolve({ recent: [...recent] });
      }
      if (method === "tasks.trace") {
        if (params.since && params.since === \`trace-\${params.threadId}-\${revision}\`) {
          return new Promise((resolve) => setTimeout(() => resolve(buildTrace(params.threadId)), 1500));
        }
        return Promise.resolve(buildTrace(params.threadId));
      }
      if (method === "tasks.open") {
        globalThis.__DEMO_OPEN_THREAD__(params.threadId);
        return Promise.resolve({ opened: true });
      }

      // hongguo.*
      if (method === "hongguo.home") {
        return Promise.resolve({ items: DRAMAS, cursor: null, hasMore: false, total: DRAMAS.length, cacheStatus: "fresh" });
      }
      if (method === "hongguo.list.get") {
        return Promise.resolve({ items: [...hongguoList] });
      }
      if (method === "hongguo.list.add") {
        const entry = { id: String(params.id), name: params.name || "", posterUrl: params.posterUrl || "" };
        hongguoList = [entry, ...hongguoList.filter((i) => i.id !== entry.id)];
        return Promise.resolve({ items: [...hongguoList] });
      }
      if (method === "hongguo.list.remove") {
        hongguoList = hongguoList.filter((i) => i.id !== String(params.id));
        return Promise.resolve({ items: [...hongguoList] });
      }
      if (method === "hongguo.search") {
        return Promise.resolve({ items: DRAMAS, cursor: null, hasMore: false });
      }
      if (method === "hongguo.detail") {
        const found = DRAMAS.find((d) => d.id === String(params.dramaId)) || DRAMAS[0];
        return Promise.resolve({ ...found, seasons: [] });
      }
      if (method === "hongguo.playback.open") {
        return Promise.resolve({
          playbackId: "demo-pb-1",
          externalSource: VIDEO_URL,
          episode: Number(params.episode) || 1
        });
      }
      if (method === "hongguo.playback.stop") {
        return Promise.resolve({ stopped: true });
      }
      if (method === "hongguo.image.load") {
        const match = String(params.url || "").match(/p(\d+)\.svg/);
        const idx = match ? Number(match[1]) % POSTERS.length : 0;
        return Promise.resolve({
          contentType: "image/svg+xml",
          encoding: "base64",
          data: POSTERS[idx]
        });
      }
      return Promise.resolve({});
    };
  })()`;
}

// 启动独立 Headless Chrome 并连上 CDP。
async function launchHeadlessChrome(chromePath, url) {
  const port = await reserveLoopbackPort();
  const profile = await mkdtemp(path.join(os.tmpdir(), "agent-companion-record-"));
  const chrome = spawn(chromePath, [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--autoplay-policy=no-user-gesture-required",
    `--window-size=${VIEWPORT_W},${VIEWPORT_H}`,
    `--force-device-scale-factor=${DEVICE_SCALE}`,
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "about:blank"
  ], { stdio: "ignore" });

  let connection = null;
  const deadline = Date.now() + 15_000;
  while (!connection && Date.now() < deadline) {
    try {
      const target = (await listCdpTargets(port)).find((entry) => entry.type === "page");
      if (target?.webSocketDebuggerUrl) {
        connection = new CdpConnection(target.webSocketDebuggerUrl);
        await connection.connect();
      }
    } catch {}
    if (!connection) await sleep(100);
  }
  if (!connection) {
    chrome.kill("SIGKILL");
    await rm(profile, { recursive: true, force: true });
    throw new Error("无法启动并连接 Headless Chrome");
  }

  await connection.send("Emulation.setDeviceMetricsOverride", {
    width: VIEWPORT_W,
    height: VIEWPORT_H,
    deviceScaleFactor: DEVICE_SCALE,
    mobile: false
  });
  await connection.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: "light" }]
  });
  await connection.send("Page.enable");
  await connection.send("Page.navigate", { url });
  await sleep(300);

  const evaluate = async (expression) => {
    const result = await connection.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
  };

  const waitFor = (expression, label, timeoutMs = 8000) => evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + ${timeoutMs};
    const poll = () => {
      try { if (${expression}) { resolve(true); return; } } catch {}
      if (Date.now() > deadline) reject(new Error(${JSON.stringify(`等待超时: ${label}`)}));
      else setTimeout(poll, 25);
    };
    poll();
  })`);

  const moveCursor = async (toX, toY, durationMs = 480) => {
    const start = await evaluate("globalThis.__DEMO_CURSOR__");
    const steps = Math.max(4, Math.round(durationMs / 24));
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps;
      // 三次缓入缓出，模拟自然手部移动轨迹
      const ease = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      const x = Math.round(start.x + (toX - start.x) * ease);
      const y = Math.round(start.y + (toY - start.y) * ease);
      await connection.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await evaluate(`globalThis.__SET_CURSOR__(${x}, ${y}, true)`);
      await sleep(durationMs / steps);
    }
  };

  const clickAt = async (x, y) => {
    await evaluate(`globalThis.__POP_CLICK__(${x}, ${y})`);
    await connection.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await sleep(40);
    await connection.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  };

  const close = async () => {
    try { await connection.close(); } catch {}
    try { chrome.kill("SIGTERM"); } catch {}
    await sleep(150);
    try { chrome.kill("SIGKILL"); } catch {}
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  };

  return { connection, evaluate, waitFor, moveCursor, clickAt, close };
}

// 实时截帧录制器：记录每帧的真实时间戳，交给 ffmpeg ffconcat 保持精确墙钟节奏。
function createGifRecorder(connection, tempDir) {
  let active = false;
  let loopPromise = null;
  const frames = [];

  const start = () => {
    active = true;
    const intervalMs = 1000 / GIF_FPS;
    loopPromise = (async () => {
      while (active) {
        const t0 = performance.now();
        try {
          const { data } = await connection.send("Page.captureScreenshot", {
            format: "png",
            optimizeForSpeed: true
          });
          const index = frames.length;
          const filePath = path.join(tempDir, `frame_${String(index).padStart(4, "0")}.png`);
          await writeFile(filePath, Buffer.from(data, "base64"));
          frames.push({ filePath, t: performance.now() });
        } catch {
          break;
        }
        const elapsed = performance.now() - t0;
        if (elapsed < intervalMs) await sleep(intervalMs - elapsed);
      }
    })();
  };

  const stopAndEncode = async (ffmpeg, outputGif) => {
    active = false;
    await loopPromise;
    if (frames.length < 2) throw new Error("录制帧数不足，无法生成 GIF");

    const lines = ["ffconcat version 1.0"];
    for (let i = 0; i < frames.length; i += 1) {
      const durationSec = i + 1 < frames.length
        ? Math.max(0.03, Math.min(0.4, (frames[i + 1].t - frames[i].t) / 1000))
        : 0.12;
      lines.push(`file '${frames[i].filePath.replace(/'/g, "'\\''")}'`);
      lines.push(`duration ${durationSec.toFixed(4)}`);
    }
    lines.push(`file '${frames.at(-1).filePath.replace(/'/g, "'\\''")}'`);
    const concatPath = path.join(tempDir, "frames.ffconcat");
    const palettePath = path.join(tempDir, "palette.png");
    await writeFile(concatPath, `${lines.join("\n")}\n`, "utf8");

    const vfScale = `fps=${GIF_FPS},scale=${VIEWPORT_W}:-1:flags=lanczos`;
    await execFileAsync(ffmpeg, [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "concat", "-safe", "0", "-i", concatPath,
      "-vf", `${vfScale},palettegen=stats_mode=diff:max_colors=256`,
      palettePath
    ]);
    await execFileAsync(ffmpeg, [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "concat", "-safe", "0", "-i", concatPath,
      "-i", palettePath,
      "-lavfi", `${vfScale} [x]; [x][1:v] paletteuse=dither=sierra2_4a:diff_mode=rectangle`,
      "-loop", "0",
      outputGif
    ]);
    return frames.length;
  };

  return { start, stopAndEncode };
}

// 截取高清晰度 2x 局部 PNG（自动带安全边距）。
async function captureClipPng(connection, clip, outputPath) {
  const x = Math.max(0, Math.floor(clip.x));
  const y = Math.max(0, Math.floor(clip.y));
  const width = Math.min(VIEWPORT_W - x, Math.ceil(clip.width));
  const height = Math.min(VIEWPORT_H - y, Math.ceil(clip.height));
  const { data } = await connection.send("Page.captureScreenshot", {
    format: "png",
    clip: { x, y, width, height, scale: 1 }
  });
  await writeFile(outputPath, Buffer.from(data, "base64"));
}

// 启动单场景并注入真实 Agent Companion 运行时。
async function bootScene({ chromePath, serverUrl, videoUrl, postersBase64, artifact, scenario, enabledCards, order, initialThreadId = null }) {
  const browser = await launchHeadlessChrome(chromePath, `${serverUrl}/codex.html`);
  await browser.waitFor("document.readyState === 'complete' && Boolean(document.getElementById('app-shell-sidebar'))", "页面加载");
  if (initialThreadId) {
    await browser.evaluate(`globalThis.__DEMO_OPEN_THREAD__(${JSON.stringify(initialThreadId)})`);
  }
  await browser.evaluate(buildMockRpcBootstrapScript({ videoUrl, postersBase64, scenario }));

  const config = {
    enabled: true,
    locale: "zh-CN",
    placement: "standalone-button",
    order,
    cards: Object.fromEntries(artifact.manifests.map((m) => [m.id, { enabled: enabledCards.includes(m.id), settings: {} }]))
  };
  const injectionSource = buildInjectionSource("mount", { host: "codex", config, artifact });
  await browser.evaluate(injectionSource);
  await browser.waitFor(
    "Boolean(document.getElementById('agent-companion-root-toolbar')) && Boolean(globalThis.__AGENT_COMPANION__?.runtime)",
    "注入 Agent Companion 运行时"
  );
  await sleep(350);
  return browser;
}

// 场景 1：demo-task-board.gif（独立全幅录制，不与局部裁剪截图并发，杜绝 Chromium 视口抖动）
async function recordTaskBoardGif({ chromePath, ffmpeg, serverUrl, videoUrl, postersBase64, artifact, outDir }) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "agent-companion-gif-tb-"));
  const browser = await bootScene({
    chromePath, serverUrl, videoUrl, postersBase64, artifact,
    scenario: "task-board",
    enabledCards: ["proxy", "tasks"],
    order: ["proxy", "tasks"]
  });

  try {
    const { connection, evaluate, waitFor, moveCursor, clickAt } = browser;
    await evaluate("globalThis.__SET_CURSOR__(760, 440, true)");
    await waitFor("document.querySelectorAll('[data-agent-companion-task]').length >= 5", "侧栏任务圆点标记");
    await sleep(300);

    const recorder = createGifRecorder(connection, tempDir);
    recorder.start();
    await sleep(700);

    // 1) 光标滑向顶栏 Companion 图标并点击打开抽屉
    const toolbarPt = await evaluate(`(() => {
      const r = document.getElementById('agent-companion-root-toolbar').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await moveCursor(toolbarPt.x, toolbarPt.y, 600);
    await sleep(160);
    await clickAt(toolbarPt.x, toolbarPt.y);
    await waitFor("globalThis.__AGENT_COMPANION__?.runtime?.getDiagnostics?.()?.adapter?.visible === true", "抽屉打开");
    await waitFor("(globalThis.__CARD_ROOT__('tasks')?.querySelectorAll('.task')?.length ?? 0) >= 5", "任务看板渲染完成");
    await sleep(850);

    // 2) 悬停到进行中任务「发布 v0.5 检查清单」，呼出带计划进度与波浪折叠的 Trace 浮层
    const runningPt = await evaluate(`(() => {
      const card = globalThis.__CARD_ROOT__('tasks');
      const row = card.querySelector('.task[data-id="' + globalThis.__DEMO_CTRL__.IDS.release + '"]');
      const r = row.getBoundingClientRect();
      return { x: Math.round(r.left + r.width * 0.52), y: Math.round(r.top + r.height * 0.45) };
    })()`);
    await moveCursor(runningPt.x, runningPt.y, 500);
    await waitFor(`(() => {
      const peek = globalThis.__CARD_ROOT__('tasks')?.querySelector('.peek');
      return Boolean(peek && peek.matches(':popover-open') && peek.querySelector('.seg-bar') && peek.textContent.includes('发布 v0.5'));
    })()`, "Trace 浮层展开");
    await sleep(700);

    // 先横向左移进入 Trace 浮层，避开下方任务行，再落到命令条展示底部详情栏
    const traceEntryX = await evaluate(`(() => {
      const peek = globalThis.__CARD_ROOT__('tasks').querySelector('.peek');
      const r = peek.getBoundingClientRect();
      return Math.round(r.right - 60);
    })()`);
    await moveCursor(traceEntryX, runningPt.y, 240);
    const traceBarPt = await evaluate(`(() => {
      const card = globalThis.__CARD_ROOT__('tasks');
      const bar = [...card.querySelectorAll('.peek .seg-bar')].find((el) => el.textContent.includes('smoke'))
        || card.querySelector('.peek .seg-bar');
      const r = bar.getBoundingClientRect();
      return { x: Math.round(r.left + Math.min(r.width * 0.45, 90)), y: Math.round(r.top + r.height / 2) };
    })()`);
    await moveCursor(traceBarPt.x, traceBarPt.y, 380);
    await sleep(1100);

    // 3) 移回「升级 hls.js」点击跳转，触发 WAAPI 圆点飞向侧栏与对话切换
    const hlsPt = await evaluate(`(() => {
      const card = globalThis.__CARD_ROOT__('tasks');
      const row = card.querySelector('.task[data-id="' + globalThis.__DEMO_CTRL__.IDS.hls + '"]');
      const r = row.getBoundingClientRect();
      return { x: Math.round(r.left + r.width * 0.45), y: Math.round(r.top + r.height * 0.5) };
    })()`);
    await moveCursor(hlsPt.x, hlsPt.y, 480);
    await sleep(220);
    await clickAt(hlsPt.x, hlsPt.y);
    await sleep(750);

    // 4) 移到左侧非看板条目「整理周报数据」展示新版悬停加入看板按钮，同时后台任务实时完成
    const sidebarHoverPt = await evaluate(`(() => {
      const row = document.querySelector('[data-app-action-sidebar-thread-title="整理周报数据"]');
      const r = row.getBoundingClientRect();
      return { x: Math.round(r.left + r.width * 0.52), y: Math.round(r.top + r.height / 2) };
    })()`);
    await moveCursor(sidebarHoverPt.x, sidebarHoverPt.y, 540);
    await sleep(360);
    await evaluate("globalThis.__DEMO_CTRL__.completeReleaseTask()");
    await sleep(1450);

    const frameCount = await recorder.stopAndEncode(ffmpeg, path.join(outDir, "demo-task-board.gif"));
    console.log(`已保存 ${path.relative(ROOT, path.join(outDir, "demo-task-board.gif"))}（${frameCount} 帧）`);
  } finally {
    await browser.close();
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

// 场景 2：task-board-trace.png（单独抓取高清晰度 2x 静态图）
async function recordTracePng({ chromePath, serverUrl, videoUrl, postersBase64, artifact, outDir }) {
  const browser = await bootScene({
    chromePath, serverUrl, videoUrl, postersBase64, artifact,
    scenario: "task-board",
    enabledCards: ["proxy", "tasks"],
    order: ["proxy", "tasks"],
    initialThreadId: "01a18216-3b02-7db0-b394-000000000003"
  });
  try {
    const { connection, evaluate, waitFor, moveCursor } = browser;
    await evaluate("document.getElementById('agent-companion-root-toolbar').shadowRoot.querySelector('button').click()");
    await waitFor("globalThis.__AGENT_COMPANION__?.runtime?.getDiagnostics?.()?.adapter?.visible === true", "抽屉打开");
    await waitFor("(globalThis.__CARD_ROOT__('tasks')?.querySelectorAll('.task')?.length ?? 0) >= 5", "任务看板渲染完成");
    await sleep(250);

    const runningPt = await evaluate(`(() => {
      const card = globalThis.__CARD_ROOT__('tasks');
      const row = card.querySelector('.task[data-id="' + globalThis.__DEMO_CTRL__.IDS.release + '"]');
      const r = row.getBoundingClientRect();
      return { x: Math.round(r.left + r.width * 0.52), y: Math.round(r.top + r.height * 0.45) };
    })()`);
    await moveCursor(runningPt.x, runningPt.y, 120);
    await waitFor(`(() => {
      const peek = globalThis.__CARD_ROOT__('tasks')?.querySelector('.peek');
      return Boolean(peek && peek.matches(':popover-open') && peek.querySelector('.seg-bar') && peek.textContent.includes('发布 v0.5'));
    })()`, "Trace 浮层展开");
    await sleep(300);

    // 横向左移进 Trace 再停在命令条上激活底部悬停详情，随后隐藏光标截取干净 PNG
    const traceEntryX = await evaluate(`(() => {
      const r = globalThis.__CARD_ROOT__('tasks').querySelector('.peek').getBoundingClientRect();
      return Math.round(r.right - 60);
    })()`);
    await moveCursor(traceEntryX, runningPt.y, 100);
    const traceBarPt = await evaluate(`(() => {
      const card = globalThis.__CARD_ROOT__('tasks');
      const bar = [...card.querySelectorAll('.peek .seg-bar')].find((el) => el.textContent.includes('smoke'))
        || card.querySelector('.peek .seg-bar');
      const r = bar.getBoundingClientRect();
      return { x: Math.round(r.left + Math.min(r.width * 0.45, 90)), y: Math.round(r.top + r.height / 2) };
    })()`);
    await moveCursor(traceBarPt.x, traceBarPt.y, 100);
    await evaluate("globalThis.__SET_CURSOR__(0, 0, false)");
    await sleep(260);

    const unionRect = await evaluate(`(() => {
      const slot = globalThis.__CARD_SLOT__('tasks');
      const peek = globalThis.__CARD_ROOT__('tasks').querySelector('.peek');
      const r1 = peek.getBoundingClientRect();
      const r2 = slot.getBoundingClientRect();
      const pad = 20;
      const left = Math.min(r1.left, r2.left) - pad;
      const top = Math.min(r1.top, r2.top) - pad;
      const right = Math.max(r1.right, r2.right) + pad;
      const bottom = Math.max(r1.bottom, r2.bottom) + pad;
      return { x: left, y: top, width: right - left, height: bottom - top };
    })()`);
    await captureClipPng(connection, unionRect, path.join(outDir, "task-board-trace.png"));
    console.log(`已保存 ${path.relative(ROOT, path.join(outDir, "task-board-trace.png"))}`);
  } finally {
    await browser.close();
  }
}

// 场景 3：task-board-switcher.png（Option+Tab 切换器 2x 高清截图）
async function recordSwitcherPng({ chromePath, serverUrl, videoUrl, postersBase64, artifact, outDir }) {
  const browser = await bootScene({
    chromePath, serverUrl, videoUrl, postersBase64, artifact,
    scenario: "task-board",
    enabledCards: ["proxy", "tasks"],
    order: ["proxy", "tasks"],
    initialThreadId: "01a18216-3b02-7db0-b394-000000000003"
  });
  try {
    const { connection, evaluate, waitFor } = browser;
    await evaluate("globalThis.__SET_CURSOR__(0, 0, false)");
    // 截纯切换器组件图时隐藏背后对话文字，避免上下边缘露出截断文字
    await evaluate("document.getElementById('chat-view').style.visibility = 'hidden'; document.querySelector('.composer-wrap').style.visibility = 'hidden'");
    await waitFor(
      "document.querySelectorAll('[data-agent-companion-task]').length >= 5",
      "看板同步完成"
    );
    await sleep(250);

    // 用真实 CDP 键盘事件按住 Alt + 按两下 Tab 呼出切换面板并选中进行中带进度条的任务
    const ALT = 1;
    const sendKey = (type, key, code, keyCode, modifiers) => connection.send("Input.dispatchKeyEvent", {
      type, key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers
    });
    await sendKey("rawKeyDown", "Alt", "AltLeft", 18, ALT);
    await sendKey("rawKeyDown", "Tab", "Tab", 9, ALT);
    await sendKey("keyUp", "Tab", "Tab", 9, ALT);
    await waitFor(
      "Boolean(document.getElementById('agent-companion-overlay-tasks')?.shadowRoot?.querySelector('.backdrop:not([hidden])'))",
      "Option+Tab 切换面板打开"
    );
    await sendKey("rawKeyDown", "Tab", "Tab", 9, ALT);
    await sendKey("keyUp", "Tab", "Tab", 9, ALT);
    await sleep(260);

    const panelRect = await evaluate(`(() => {
      const panel = document.getElementById('agent-companion-overlay-tasks').shadowRoot.querySelector('.panel');
      const r = panel.getBoundingClientRect();
      const pad = 18;
      return { x: r.left - pad, y: r.top - pad, width: r.width + pad * 2, height: r.height + pad * 2 };
    })()`);
    await captureClipPng(connection, panelRect, path.join(outDir, "task-board-switcher.png"));
    await sendKey("keyUp", "Alt", "AltLeft", 18, 0);
    console.log(`已保存 ${path.relative(ROOT, path.join(outDir, "task-board-switcher.png"))}`);
  } finally {
    await browser.close();
  }
}

// 场景 4：demo-hongguo.gif（看剧时任务需要你 → 自动暂停并弹窗提醒 → 点「去处理」直达会话）
async function recordHongguoGif({ chromePath, ffmpeg, serverUrl, videoUrl, postersBase64, artifact, outDir }) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "agent-companion-gif-hg-"));
  const browser = await bootScene({
    chromePath, serverUrl, videoUrl, postersBase64, artifact,
    scenario: "hongguo",
    enabledCards: ["tasks", "hongguo"],
    order: ["tasks", "hongguo"],
    initialThreadId: "01a18216-3b02-7db0-b394-000000000003"
  });
  try {
    const { connection, evaluate, waitFor, moveCursor, clickAt } = browser;
    // 打开抽屉
    await evaluate("document.getElementById('agent-companion-root-toolbar').shadowRoot.querySelector('button').click()");
    await waitFor("globalThis.__AGENT_COMPANION__?.runtime?.getDiagnostics?.()?.adapter?.visible === true", "抽屉打开");
    await waitFor("(globalThis.__CARD_ROOT__('hongguo')?.querySelectorAll('.hg-list-row, .hg-drama-card')?.length ?? 0) >= 3", "红果卡片加载完成");
    await sleep(500);

    await evaluate("globalThis.__SET_CURSOR__(760, 440, true)");
    const recorder = createGifRecorder(connection, tempDir);
    recorder.start();
    await sleep(750);

    // 1) 点击片单第一部剧进入选集
    const dramaPt = await evaluate(`(() => {
      const hgRoot = globalThis.__CARD_ROOT__('hongguo');
      const item = hgRoot.querySelector('.hg-list-row, .hg-drama-card');
      const r = item.getBoundingClientRect();
      return { x: Math.round(r.left + r.width * 0.45), y: Math.round(r.top + r.height * 0.5) };
    })()`);
    await moveCursor(dramaPt.x, dramaPt.y, 480);
    await sleep(160);
    await clickAt(dramaPt.x, dramaPt.y);

    await waitFor("Boolean(globalThis.__CARD_ROOT__('hongguo')?.querySelector('.hg-episode'))", "红果选集详情加载");
    await sleep(420);

    // 2) 点击第 1 集开始播放本地虚化视频
    const ep1Pt = await evaluate(`(() => {
      const hgRoot = globalThis.__CARD_ROOT__('hongguo');
      const btn = hgRoot.querySelector('.hg-episode');
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await moveCursor(ep1Pt.x, ep1Pt.y, 380);
    await sleep(140);
    await clickAt(ep1Pt.x, ep1Pt.y);

    await waitFor(`(() => {
      const v = globalThis.__CARD_ROOT__('hongguo')?.querySelector('video');
      return Boolean(v && !v.paused && v.currentTime > 0.25);
    })()`, "红果视频开始播放");

    // 移开光标观赏播放约 1.5s
    await moveCursor(680, 480, 420);
    await sleep(1100);

    // 3) 触发「评审设置页二期前端」转为待确认 → 平台提醒层自动暂停播放并弹窗
    await evaluate("globalThis.__DEMO_CTRL__.triggerReviewNeedsInput()");
    await waitFor(`(() => {
      const layer = document.getElementById('agent-companion-attention')?.shadowRoot;
      return Boolean(layer && layer.querySelector('button.go'));
    })()`, "自动暂停提醒弹窗出现");
    await sleep(1150);

    // 4) 光标移到提醒弹窗的「去处理」并点击 → 跳转至对应会话
    const actPt = await evaluate(`(() => {
      const layer = document.getElementById('agent-companion-attention').shadowRoot;
      const btn = layer.querySelector('button.go');
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await moveCursor(actPt.x, actPt.y, 480);
    await sleep(220);
    await clickAt(actPt.x, actPt.y);
    await waitFor(
      "document.getElementById('topbar-crumb-title')?.textContent === '评审设置页二期前端'",
      "点击去处理后跳转到目标会话"
    );
    await moveCursor(640, 520, 420);
    await sleep(1300);

    const frameCount = await recorder.stopAndEncode(ffmpeg, path.join(outDir, "demo-hongguo.gif"));
    console.log(`已保存 ${path.relative(ROOT, path.join(outDir, "demo-hongguo.gif"))}（${frameCount} 帧）`);
  } finally {
    await browser.close();
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const { outDir, targets } = parseArgs(process.argv.slice(2));
  const chromePath = await resolveChrome();
  const ffmpeg = resolveFfmpegPath();
  if (!ffmpeg) throw new Error("未找到 FFmpeg，无法编码 GIF 与演示视频");

  // 确保内置卡片 renderer.js 与嵌入平台产物为最新
  await execFileAsync(process.execPath, [path.join(ROOT, "scripts", "generate-renderer.mjs")], { cwd: ROOT });

  const catalog = new CardCatalog({ roots: [{ dir: builtinCardsDir(), source: "builtin" }] });
  await catalog.load();
  const manifests = catalog.manifests("codex");
  const artifact = createInjectionArtifact({
    manifests,
    renderers: manifests.map((m) => catalog.renderer(m.id)).filter(Boolean)
  });

  await mkdir(outDir, { recursive: true });
  const assetWorkDir = await mkdtemp(path.join(os.tmpdir(), "agent-companion-record-assets-"));
  const videoPath = path.join(assetWorkDir, "demo-bokeh.mp4");
  let videoBytes = null;
  if (targets.has("hongguo")) {
    await generateBlurredDemoVideo(ffmpeg, videoPath);
    const { readFile } = await import("node:fs/promises");
    videoBytes = await readFile(videoPath);
  }

  const postersBase64 = [
    ["#302320", "#b87a56", "#5e6a82", "#3a2e2a"],
    ["#2b251f", "#d29d5e", "#765c4a", "#261d17"],
    ["#232934", "#6e8bb5", "#b88a68", "#2d3847"],
    ["#312529", "#c97988", "#8d6b99", "#3c2832"],
    ["#1f2c2b", "#5c9e92", "#c49c62", "#263838"],
    ["#292634", "#7b7cc4", "#c4846b", "#2a2738"]
  ].map((palette) => Buffer.from(makeBlurredPosterSvg(palette), "utf8").toString("base64"));

  const html = buildCodexShellHtml();
  const server = http.createServer((req, res) => {
    if (req.url === "/codex.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
      return;
    }
    if (req.url === "/demo-bokeh.mp4" && videoBytes) {
      res.writeHead(200, {
        "content-type": "video/mp4",
        "content-length": String(videoBytes.byteLength),
        "accept-ranges": "bytes",
        "access-control-allow-origin": "*"
      }).end(videoBytes);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const serverUrl = `http://127.0.0.1:${server.address().port}`;
  const videoUrl = `${serverUrl}/demo-bokeh.mp4`;

  try {
    if (targets.has("task-board")) {
      await recordTaskBoardGif({ chromePath, ffmpeg, serverUrl, videoUrl, postersBase64, artifact, outDir });
    }
    if (targets.has("trace")) {
      await recordTracePng({ chromePath, serverUrl, videoUrl, postersBase64, artifact, outDir });
    }
    if (targets.has("switcher")) {
      await recordSwitcherPng({ chromePath, serverUrl, videoUrl, postersBase64, artifact, outDir });
    }
    if (targets.has("hongguo")) {
      await recordHongguoGif({ chromePath, ffmpeg, serverUrl, videoUrl, postersBase64, artifact, outDir });
    }
  } finally {
    server.close();
    await rm(assetWorkDir, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
