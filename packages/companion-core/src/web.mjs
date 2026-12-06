// Paseo 插件在桌面 / 网页端（React Native Web）复用仓库现有的卡片界面。
// 构建脚本把本文件连同卡片 renderer、平台外壳（card-shell / attention-layer）、媒体库与 hls.js 打成 dist/web.mjs；
// 插件只在 Platform.OS === "web" 时由 client/web.ts 懒加载它，iOS / Android 不会执行这里的任何代码。
//
// 这里扮演 Codex 注入版里「平台运行时」的角色：给卡片一个 ShadowRoot 和与原平台同形的 ctx
// （rpc / storage / effects / signal / setHeader / confirmAction …），卡片代码原样复用。
// - createCompanionDrawer：页面级全局右侧抽屉，原版外壳 + 额度 / 任务看板 / 红果 / Emby 四张卡片；
// - mountCompanionCard：在给定节点里挂单张媒体卡片（保留给单卡场景与测试）。
import { mount as mountHongguo } from "../../../cards/hongguo/renderer.mjs";
import { mount as mountEmby } from "../../../cards/emby/renderer.mjs";
import { mount as mountUsage } from "../../../cards/usage/renderer.mjs";
import { mount as mountTasks } from "../../../cards/tasks/renderer.mjs";
import { createCardShell } from "../../../src/renderer/shell/card-shell.mjs";
import { createAttentionLayer } from "../../../src/renderer/shell/attention-layer.mjs";
import { createOverlayLayer } from "../../../src/renderer/shell/overlay-layer.mjs";

import { bareOperation, createCardRpc as createScopedRpc } from "./card-rpc.mjs";
import { CARD_CHANNELS } from "./card-channels.mjs";
import { createCardStorage, mountCardInRoot } from "./card-host.mjs";
import { themeVariables, drawerThemeVariables, isDarkColor, fallbackThemeColors } from "./theme.mjs";
import { createCompanionDrawer as createDrawer } from "./drawer/drawer.mjs";
import { createSidebarTaskBars, sidebarRowKey, MAX_BAR_SEGMENTS } from "./drawer/sidebar-bars.mjs";

export { bareOperation };
// 侧栏工作区行左侧的任务色竖条（与 Codex / Antigravity 侧栏同款），见 drawer/sidebar-bars.mjs。
export { createSidebarTaskBars, sidebarRowKey, MAX_BAR_SEGMENTS };

// 卡片描述与原 manifest 一致；只有这两张卡片有界面在 Paseo 里复用。
// binary：返回字节的方法，走插件的二进制 RPC（顶层 Uint8Array），不再 base64。
export const CARD_DEFINITIONS = Object.freeze({
  hongguo: Object.freeze({
    mount: mountHongguo,
    manifest: Object.freeze({
      id: "hongguo", title: "红果短剧", titles: { en: "Hongguo" }, version: 1,
      state: { scope: "target", version: 1 }, capabilities: ["rpc", "storage"]
    }),
    binary: new Set(CARD_CHANNELS.hongguo.binary),
    cleanup: new Set(CARD_CHANNELS.hongguo.cleanup)
  }),
  emby: Object.freeze({
    mount: mountEmby,
    manifest: Object.freeze({
      id: "emby", title: "Emby", titles: { en: "Emby" }, version: 1,
      state: { scope: "target", version: 1 }, capabilities: ["rpc", "storage"]
    }),
    binary: new Set(CARD_CHANNELS.emby.binary),
    cleanup: new Set(CARD_CHANNELS.emby.cleanup)
  })
});

export function isBinaryOperation(cardId, method) {
  return CARD_DEFINITIONS[cardId]?.binary.has(bareOperation(cardId, method)) === true;
}

function rpcError(code, message, retryable = false) {
  return Object.assign(new Error(message), { code, retryable });
}

/** 按卡片定义建 rpc：二进制方法与清理方法来自 CARD_DEFINITIONS。 */
export function createCardRpc({ cardId, transport, signal, timeoutMs }) {
  const definition = CARD_DEFINITIONS[cardId];
  return createScopedRpc({ cardId, transport, signal, timeoutMs, binary: definition?.binary, cleanup: definition?.cleanup });
}

export { createCardStorage, themeVariables, drawerThemeVariables, isDarkColor, fallbackThemeColors };

const HOST_STYLE = "display:block;position:relative;width:100%;height:100%;min-height:0;overflow:auto;";
const ROOT_STYLE = ":host{display:block;height:100%;background:var(--cc-card-bg);color:var(--cc-card-fg);"
  + "font-family:var(--cc-card-font);-webkit-font-smoothing:antialiased}";

/**
 * 在 container（React Native Web 的 View 对应的 DOM 节点）里挂一张卡片。
 * 卡片画在自建子节点的 ShadowRoot 里，不改 View 自己的 style / class；卸载时整个子节点移除。
 * options:
 *   cardId: "hongguo" | "emby"
 *   transport({ operation, params, binary, signal }) → Promise<result>   插件 RPC（二进制方法已在调用方解开信封；
 *     signal 在请求被取消 / 超时 / 卡片卸载时中止，transport 据此让后台中止这一个请求）
 *   theme: Paseo theme.colors；locale: "zh-CN" | "en"
 *   onHeader(header)、confirmAction({ title, message, confirmLabel, destructive }) → Promise<boolean>
 *   onError(error)
 */
export function mountCompanionCard(container, options = {}) {
  const definition = CARD_DEFINITIONS[options.cardId];
  if (!definition) throw rpcError("UNKNOWN_CARD", `未知卡片：${options.cardId}`);
  if (!container || typeof container.appendChild !== "function") throw rpcError("NO_CONTAINER", "缺少挂载节点");
  const doc = container.ownerDocument ?? globalThis.document;
  const host = doc.createElement("div");
  host.setAttribute("data-agent-companion-card", definition.manifest.id);
  host.setAttribute("style", HOST_STYLE);
  container.appendChild(host);
  const shadow = host.attachShadow({ mode: "open" });
  const applyTheme = (colors) => {
    for (const [name, value] of Object.entries(themeVariables(colors ?? {}))) host.style.setProperty(name, value);
  };
  applyTheme(options.theme);

  let card;
  try {
    card = mountCardInRoot(shadow, {
      definition,
      locale: options.locale,
      createRpc: (signal) => createCardRpc({ cardId: definition.manifest.id, transport: options.transport, signal, timeoutMs: options.timeoutMs }),
      onHeader: options.onHeader,
      confirmAction: options.confirmAction,
      onError: options.onError
    });
  } catch (error) {
    host.remove();
    throw error;
  }
  // 卡片自己写进 ShadowRoot 的 <style> 之前补一段宿主级样式：撑满面板、用主题色。
  const baseStyle = doc.createElement("style");
  baseStyle.textContent = ROOT_STYLE;
  shadow.prepend(baseStyle);

  return {
    cardId: definition.manifest.id,
    api: card.api,
    setTheme: applyTheme,
    setVisible: (next) => card.setVisible(next),
    isPlaying: () => card.isPlaying(),
    pauseMedia: () => card.pauseMedia(),
    async dispose() {
      await card.dispose();
      host.remove();
    }
  };
}

// 全局抽屉里的四张卡片：与各自 cards/<id>/manifest.json 的标题、布局一致（可折叠的吸顶标题条）。
// media：红果 / Emby，走插件的媒体 RPC 与播放会话；其余两张由插件提供数据源。
export const DRAWER_CARDS = Object.freeze([
  Object.freeze({
    id: "usage", mount: mountUsage,
    manifest: Object.freeze({
      id: "usage", title: "额度", titles: { en: "Usage" }, version: 1, state: { scope: "global", version: 1 },
      layout: { height: "content", minHeight: 0, scroll: "outer", collapsible: true }
    })
  }),
  Object.freeze({
    id: "tasks", mount: mountTasks,
    manifest: Object.freeze({
      id: "tasks", title: "任务看板", titles: { en: "Task Board" }, version: 1, state: { scope: "global", version: 1 },
      // overlay：悬停 Trace 浮层（抽屉给的是非顶层的浮层层级，见 drawer.mjs overlayFor）。
      capabilities: ["rpc", "threads", "overlay", "attention"],
      layout: { height: "content", minHeight: 0, scroll: "outer", collapsible: true }
    })
  }),
  Object.freeze({
    id: "hongguo", mount: mountHongguo, media: true,
    manifest: Object.freeze({ ...CARD_DEFINITIONS.hongguo.manifest, layout: { height: "viewport", minHeight: 320, scroll: "inner", collapsible: true } })
  }),
  Object.freeze({
    id: "emby", mount: mountEmby, media: true,
    manifest: Object.freeze({ ...CARD_DEFINITIONS.emby.manifest, layout: { height: "viewport", minHeight: 320, scroll: "inner", collapsible: true } })
  })
]);

/**
 * 页面级全局右侧抽屉（单例由调用方保证）：原版 card-shell 外壳 + attention-layer 提醒层 + 四张原版卡片。
 * 参数见 drawer/drawer.mjs；这里补上卡片定义、外壳与提醒层的实现和媒体卡片的 RPC 通道。
 */
export function createCompanionDrawer(options = {}) {
  return createDrawer({
    cards: DRAWER_CARDS,
    createShell: createCardShell,
    createAttentionLayer,
    createOverlayLayer,
    createMediaRpc: ({ cardId, transport, signal }) => createCardRpc({ cardId, transport, signal }),
    ...options
  });
}
