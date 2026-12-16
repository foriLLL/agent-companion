import { isSafeSessionId, validateHostDescriptor } from "../../core/host-contract.mjs";

export const T3_CODE_NOTIFICATIONS = Object.freeze({
  "needs-restart": "Companion 未加载：退出并重新打开 T3 Code 即可显示卡片。",
  skipped: "本次未自动加载 Companion，下次打开 T3 Code 时生效。",
  cooldown: "Companion 刚刚尝试过自动重开，本次已跳过；请稍等两分钟后再重启 T3 Code 以加载卡片。",
  "relaunch-failed": "T3 Code 自动重开失败，请手动打开 T3 Code。",
  reopening: "正在为 T3 Code 开启调试端口并重开，请稍候…",
  "reopening-background": "正在后台为 T3 Code 开启调试端口并重开，不打断当前窗口…"
});

const AUXILIARY_PATH_PATTERN = /^\/(?:pair|pip|preview-pip|snapshot)(?:\/|$)/i;
const EMBEDDED_SERVER_PATTERN = /apps[\\/]server[\\/]dist[\\/]bin\.mjs/i;
const HELPER_FLAG_PATTERN = /(?:^|\s)(?:--type(?:=|\s)|--bootstrap-fd(?:=|\s)|--import(?:=|\s))/;
const COMPILE_CACHE_PATTERN = /compileCache\.cjs/i;

/**
 * T3 Code 主窗口判断：仅接受 `t3code://app` 与 `t3code-dev://app` 的 page 目标，
 * 显式排除 `data:`（如 Preview PiP）、`t3code://pair` 以及辅助路径/查询参数窗口。
 * 不按 `target.title` 排除（T3 会将会话标题写入 `document.title`）。
 */
export function isT3CodeAppTarget(target) {
  if (target?.type !== "page" || typeof target.webSocketDebuggerUrl !== "string") return false;
  if (typeof target.url !== "string") return false;
  try {
    const url = new URL(target.url);
    if (url.protocol !== "t3code:" && url.protocol !== "t3code-dev:") return false;
    if (url.hostname !== "app") return false;
    if (AUXILIARY_PATH_PATTERN.test(url.pathname)) return false;
    if (url.searchParams.has("pip") || url.searchParams.has("previewPip") || url.searchParams.has("snapshot")) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function filterT3CodeTargets(targets) {
  return targets.filter(isT3CodeAppTarget);
}

/**
 * T3 Code 主进程判断：排除与主程序同可执行路径的内嵌服务端（`apps/server/dist/bin.mjs` / `ELECTRON_RUN_AS_NODE` /
 * `--bootstrap-fd` / `compileCache.cjs`）及 Chromium Helper 子进程，避免多进程同名被误判为 `multiple-instances`。
 */
export function isT3CodeMainProcess(command, executable) {
  if (!executable || typeof command !== "string") return false;
  if (command !== executable && !command.startsWith(`${executable} `)) return false;
  const suffix = command.slice(executable.length);
  if (EMBEDDED_SERVER_PATTERN.test(suffix)) return false;
  if (/\bELECTRON_RUN_AS_NODE\b/.test(command)) return false;
  if (COMPILE_CACHE_PATTERN.test(suffix)) return false;
  if (HELPER_FLAG_PATTERN.test(suffix)) return false;
  return true;
}

export const t3CodeDescriptor = validateHostDescriptor({
  id: "t3-code",
  displayName: "T3 Code",
  // 媒体传输：页面可以直连 127.0.0.1 的媒体代理（失败时自动降级到 RPC）。
  media: { transport: "direct" },
  capabilities: {
    sessions: true,
    sessionTrace: true,
    sessionPlan: true,
    sessionDiscovery: true,
    mediaIntercept: true,
    mediaRpc: true,
    quota: true,
    proxyLaunch: true,
    placement: false,
    planHint: false,
    autoRelaunch: true,
    sidebarThreads: true,
    deepLinkOpen: false,
    shortcutsHint: {
      zh: "⌃Tab 可能和 T3 Code 自己的快捷键冲突",
      en: "⌃Tab may conflict with T3 Code shortcuts"
    },
    autoAddHint: {
      zh: "打开后在 T3 Code 里新开的顶层会话自动加入，移出后不再加回；子代理与侧边分支对话不算",
      en: "Automatically pin new top-level T3 Code threads; removed ones stay removed (excludes subagents & side chats)"
    }
  },
  // 额度：页面优先读 T3 Code 自己维护的各 Provider 额度（renderer-quota.mjs），页面读不到时交给后台（quota.mjs）。
  quota: {
    source: "hybrid",
    title: { zh: "额度", en: "Usage" }
  },
  isAppTarget: isT3CodeAppTarget,
  filterMainTargets: filterT3CodeTargets,
  isMainProcess: isT3CodeMainProcess,
  isValidSessionId: isSafeSessionId,
  storageSuffix: "-t3-code",
  notifications: T3_CODE_NOTIFICATIONS
});
