import { validateHostDescriptor } from "../../core/host-contract.mjs";

export const ANTIGRAVITY_THREAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/;

export const ANTIGRAVITY_NOTIFICATIONS = Object.freeze({
  "needs-restart": "Companion 未加载：退出并重新打开 Antigravity 即可显示卡片。",
  skipped: "本次未自动加载 Companion，下次打开 Antigravity 时生效。",
  cooldown: "Companion 刚刚尝试过自动重开，本次已跳过；请稍等两分钟后再重启 Antigravity 以加载卡片。",
  "relaunch-failed": "Antigravity 自动重开失败，请手动打开 Antigravity。",
  reopening: "正在为 Antigravity 开启调试端口并重开，请稍候…",
  "reopening-background": "正在后台为 Antigravity 开启调试端口并重开，不打断当前窗口…"
});

// Antigravity 的界面（Hub）是 language_server 在本机随机端口上提供的网页（https），由 Electron 窗口加载；
// sidecar 面板是 iframe 类型的目标，不在这里。
export function isAntigravityHubTarget(target) {
  if (target?.type !== "page" || typeof target.webSocketDebuggerUrl !== "string") return false;
  if (typeof target.url !== "string") return false;
  try {
    const url = new URL(target.url);
    return (url.protocol === "https:" || url.protocol === "http:")
      && (url.hostname === "127.0.0.1" || url.hostname === "localhost")
      && url.port !== "";
  } catch {
    return false;
  }
}

export function filterAntigravityTargets(targets) {
  return targets.filter(isAntigravityHubTarget);
}

export function isAntigravityMainProcess(command, executable) {
  return Boolean(executable) && (command === executable || command.startsWith(`${executable} `));
}

export const antigravityDescriptor = validateHostDescriptor({
  id: "antigravity",
  displayName: "Antigravity",
  // 媒体传输：页面可以直连 127.0.0.1 的媒体代理（失败时自动降级到 RPC）。
  media: { transport: "direct" },
  capabilities: {
    sessions: true,
    sessionTrace: true,
    // 计划只认可信的结构化步骤：brain/<id>/task.md 任务清单，或模型明确写出的 companion-plan 消息；
    // task_boundary 只是当前阶段，不当成计划，没有真实步骤时为 null。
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
      zh: "⌃Tab 可能和 Antigravity 自己的快捷键冲突",
      en: "⌃Tab may conflict with Antigravity shortcuts"
    },
    autoAddHint: {
      zh: "打开后在 Antigravity 里新开的会话自动加入，移出后不再加回；命令行（agy）里的会话不算",
      en: "Automatically pin new Antigravity desktop chats; removed ones stay removed (excludes agy CLI)"
    }
  },
  quota: {
    source: "host",
    title: { zh: "模型额度", en: "Model Quota" }
  },
  isAppTarget: isAntigravityHubTarget,
  filterMainTargets: filterAntigravityTargets,
  isMainProcess: isAntigravityMainProcess,
  isValidSessionId: (id) => typeof id === "string" && ANTIGRAVITY_THREAD_ID_PATTERN.test(id),
  storageSuffix: "-antigravity",
  notifications: ANTIGRAVITY_NOTIFICATIONS
});
