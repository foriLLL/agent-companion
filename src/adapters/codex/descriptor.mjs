import { PLAN_HINT_BODY, PLAN_TOOL_SNIPPET } from "../../codex-plan-hint-text.mjs";
import { validateHostDescriptor } from "../../core/host-contract.mjs";

export const CODEX_THREAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/;

export const CODEX_NOTIFICATIONS = Object.freeze({
  "needs-restart": "Companion 未加载：退出并重新打开 Codex 即可显示卡片。",
  skipped: "本次未自动加载 Companion，下次打开 Codex 时生效。",
  cooldown: "Companion 刚刚尝试过自动重开，本次已跳过；请稍等两分钟后再重启 Codex 以加载卡片。",
  "relaunch-failed": "Codex 自动重开失败，请手动打开 Codex。",
  reopening: "正在为 Codex 开启调试端口并重开，请稍候…",
  "reopening-background": "正在后台为 Codex 开启调试端口并重开，不打断当前窗口…"
});

// Linux 不自动重开：卡片只在经应用菜单（Companion 覆盖的启动入口）打开时加载。
export const CODEX_LINUX_NOTIFICATIONS = Object.freeze({
  "needs-restart": "Companion 未加载：退出 ChatGPT 后从应用菜单重新打开即可显示卡片（终端直接运行 chatgpt 不会加载）。"
});

export function isCodexAppTarget(target) {
  if (target?.type !== "page" || typeof target.webSocketDebuggerUrl !== "string") return false;
  if (typeof target.url !== "string") return false;
  try {
    const url = new URL(target.url);
    return url.protocol === "app:" && url.hostname === "-";
  } catch {
    return false;
  }
}

export function filterCodexTargets(targets) {
  return targets.filter((target) => {
    if (!isCodexAppTarget(target)) return false;
    try {
      const url = new URL(target.url);
      return url.pathname === "/index.html"
        && url.searchParams.get("initialRoute") !== "/avatar-overlay";
    } catch {
      return false;
    }
  });
}

export function isCodexMainProcess(command, executable) {
  return Boolean(executable) && (command === executable || command.startsWith(`${executable} `));
}

export const codexDescriptor = validateHostDescriptor({
  id: "codex",
  displayName: "Codex",
  // 媒体传输：Codex 主页面是 app://，CSP 禁止连接 127.0.0.1：直放片源经 CDP 拦截，HLS 经 RPC。
  media: { transport: "intercept" },
  capabilities: {
    sessions: true,
    sessionTrace: true,
    sessionPlan: true,
    sessionDiscovery: true,
    mediaIntercept: true,
    mediaRpc: true,
    quota: true,
    proxyLaunch: true,
    placement: true,
    planHint: true,
    autoRelaunch: true,
    sidebarThreads: true,
    deepLinkOpen: true,
    shortcutsHint: {
      zh: "⌃Tab 会盖掉 Codex 的切换标签页",
      en: "⌃Tab overrides Codex's native tab switch shortcut"
    },
    autoAddHint: {
      zh: "打开后在 Codex 里新开的会话自动加入，移出后不再加回；终端里的 Codex 和子代理不算",
      en: "Automatically pin new Codex desktop chats; removed ones stay removed (excludes CLI & sub-agents)"
    }
  },
  planHint: {
    body: PLAN_HINT_BODY,
    toolSnippet: PLAN_TOOL_SNIPPET,
    confirmLabel: {
      zh: "确认修改 Codex 全局指令",
      en: "Confirm editing Codex global instructions"
    },
    confirmHeading: {
      zh: "开启将修改 Codex 全局指令",
      en: "This edits Codex global instructions"
    },
    hintText: {
      zh: "会修改 Codex 全局 AGENTS.md 并开启 update_plan 工具，影响所有新会话；仅用于列计划和同步进度。开启前需确认，关闭即删除",
      en: "Updates Codex global AGENTS.md and enables update_plan for all new sessions to track step progress. Requires confirmation; removed when off."
    },
    description: [
      {
        zh: "将向 Codex 的全局 AGENTS.md 追加计划规则（若 AGENTS.override.md 非空，则写入它），并在 Codex 的 config.toml 里开启它自带的 update_plan 计划工具。规则会进入模型上下文，两处都影响所有新会话，而不只是看板中的任务。",
        en: "Appends planning rules to Codex global AGENTS.md (or non-empty AGENTS.override.md) and enables the built-in update_plan tool in config.toml. Both apply to all new sessions, not just board tasks."
      },
      {
        zh: "用途：要求长任务先列计划并同步步骤状态。Codex 用 update_plan 工具报告进度，不会出现在对话里；工具不可用时才通过专用进度消息报告，供看板显示进度。不会改写你的输入消息，也不保证任务完成正确。",
        en: "Purpose: asks Codex to outline steps and sync progress for long tasks via update_plan (falling back to structured progress notes if unavailable) so Task Board can show step progress."
      },
      {
        zh: "关闭后只删除这段规则和 Companion 写入的 update_plan 设置，保留原有指令与配置；你在 config.toml 里自己设置过 update_plan 的，以你的设置为准。已加载规则的会话不会自动撤回。",
        en: "Disabling cleanly removes only Companion's block and update_plan entry while preserving your existing rules and custom config. Already-running sessions keep their loaded context."
      }
    ]
  },
  quota: {
    source: "rpc",
    title: { zh: "额度", en: "Usage" }
  },
  isAppTarget: isCodexAppTarget,
  filterMainTargets: filterCodexTargets,
  isMainProcess: isCodexMainProcess,
  isValidSessionId: (id) => typeof id === "string" && CODEX_THREAD_ID_PATTERN.test(id),
  storageSuffix: "",
  notifications: CODEX_NOTIFICATIONS,
  linuxNotifications: CODEX_LINUX_NOTIFICATIONS
});
