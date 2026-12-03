// Paseo 插件在桌面 / 网页端（React Native Web）复用仓库现有的红果、Emby 卡片界面。
// 构建脚本把本文件连同卡片 renderer、媒体库与 hls.js 打成 dist/web.mjs；插件只在
// Platform.OS === "web" 时由 client/web.ts 懒加载它，iOS / Android 不会执行这里的任何代码。
//
// 这里扮演 Codex 注入版里「平台运行时」的角色：给卡片一个 ShadowRoot 和与原平台同形的 ctx
// （rpc / storage / effects / signal / setHeader / confirmAction …），卡片代码原样复用。
import { mount as mountHongguo } from "../../../cards/hongguo/renderer.mjs";
import { mount as mountEmby } from "../../../cards/emby/renderer.mjs";
import { createEffects } from "../../../src/renderer/platform/effects.mjs";
import { createStore } from "../../../src/renderer/platform/storage.mjs";
import { createTranslator } from "../../../src/renderer/platform/i18n.mjs";

const DEFAULT_TIMEOUT_MS = 70_000;

// 卡片描述与原 manifest 一致；只有这两张卡片有界面在 Paseo 里复用。
// binary：返回字节的方法，走插件的二进制 RPC（顶层 Uint8Array），不再 base64。
export const CARD_DEFINITIONS = Object.freeze({
  hongguo: Object.freeze({
    mount: mountHongguo,
    manifest: Object.freeze({
      id: "hongguo", title: "红果短剧", titles: { en: "Hongguo" }, version: 1,
      state: { scope: "target", version: 1 }, capabilities: ["rpc", "storage"]
    }),
    binary: new Set(["image.load", "playback.hls.fetch"])
  }),
  emby: Object.freeze({
    mount: mountEmby,
    manifest: Object.freeze({
      id: "emby", title: "Emby", titles: { en: "Emby" }, version: 1,
      state: { scope: "target", version: 1 }, capabilities: ["rpc", "storage"]
    }),
    binary: new Set(["playback.hls.fetch", "resource.load"])
  })
});

/** 渲染层的方法名：红果写成 hongguo.home，Emby 写成 home.get；统一去掉卡片前缀。 */
export function bareOperation(cardId, method) {
  const name = String(method ?? "");
  return name.startsWith(`${cardId}.`) ? name.slice(cardId.length + 1) : name;
}

export function isBinaryOperation(cardId, method) {
  return CARD_DEFINITIONS[cardId]?.binary.has(bareOperation(cardId, method)) === true;
}

function rpcError(code, message, retryable = false) {
  return Object.assign(new Error(message), { code, retryable });
}

/**
 * 与 src/renderer/platform/rpc-client.mjs 的 scoped() 同形：call(method, params) 返回 Promise，
 * call.request 返回 { id, promise, cancel }，call.cancel(id) 取消。Paseo 的插件 RPC 不能中途撤销，
 * 取消只让本地 Promise 以 ABORTED 结束，后台随会话结束（disposeTarget）回收资源。
 */
export function createCardRpc({ cardId, transport, signal, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const pending = new Map();
  let sequence = 0;
  function request(method, params = {}, options = {}) {
    const id = `${cardId}-${++sequence}`;
    let abortRequest = () => {};
    const promise = new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const signals = [...new Set([signal, options.signal].filter(Boolean))];
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        pending.delete(id);
        if (timer) clearTimeout(timer);
        for (const item of signals) item.removeEventListener("abort", abort);
        if (error) reject(error); else resolve(value);
      };
      const abort = () => finish(rpcError("ABORTED", "请求已取消"));
      abortRequest = abort;
      if (signals.some((item) => item.aborted)) { finish(rpcError("ABORTED", "卡片已卸载")); return; }
      pending.set(id, abort);
      for (const item of signals) item.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => finish(rpcError("RPC_TIMEOUT", `${method} 请求超时`, true)), options.timeoutMs ?? timeoutMs);
      const operation = bareOperation(cardId, method);
      let sent;
      try {
        sent = transport({ operation, params: params ?? {}, binary: isBinaryOperation(cardId, operation) });
      } catch (error) {
        finish(error);
        return;
      }
      Promise.resolve(sent).then((value) => finish(null, value), (error) => finish(error));
    });
    return { id, promise, cancel: () => abortRequest() };
  }
  const call = (method, params, options) => request(method, params, options).promise;
  call.request = request;
  call.cancel = (id) => pending.get(id)?.();
  return call;
}

/** 本地存档：与原平台同一个 createStore，落在 localStorage（设备本地，用于倍速之类的偏好）。 */
export function createCardStorage({ manifest, signal, storage = globalThis.localStorage, onError }) {
  const stores = new Map();
  const assertActive = () => {
    if (signal.aborted) throw Object.assign(new Error("卡片实例已卸载"), { code: "STATE_DISPOSED" });
  };
  function namespace(name = "state", options = {}) {
    const version = options.version ?? manifest.state.version;
    const cacheKey = JSON.stringify([name, version]);
    if (stores.has(cacheKey)) return stores.get(cacheKey);
    const store = createStore({
      ...options,
      storage,
      namespace: `agent-companion.paseo.card.${manifest.id}.${encodeURIComponent(name)}`,
      version,
      onError
    });
    const guarded = { key: store.key, diagnostics: () => store.diagnostics() };
    for (const method of ["read", "write", "update"]) {
      guarded[method] = (...args) => { assertActive(); return store[method](...args); };
    }
    stores.set(cacheKey, guarded);
    return guarded;
  }
  const facade = { namespace };
  for (const method of ["read", "write", "update", "diagnostics"]) {
    facade[method] = (...args) => namespace()[method](...args);
  }
  return facade;
}

/** 把 Paseo 主题色换成卡片样式使用的 CSS 变量（与 Codex 适配器写的是同一组变量）。 */
export function themeVariables(colors = {}, { font } = {}) {
  const bg = colors.surface0 || "#ffffff";
  const fg = colors.foreground || "#1f1f1f";
  const dark = isDarkColor(bg);
  const muted = colors.foregroundMuted || (dark ? "#a3a3a3" : "#6b6b6b");
  const border = colors.border || (dark ? "rgba(255,255,255,.12)" : "rgba(0,0,0,.1)");
  const raised = colors.surface1 || bg;
  const accent = colors.accent || (dark ? "#19c37d" : "#10a37f");
  const fontFamily = font || "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"PingFang SC\", \"Hiragino Sans GB\", sans-serif";
  return {
    "color-scheme": dark ? "dark" : "light",
    "--hg-panel-bg": bg,
    "--hg-panel-color": fg,
    "--hg-panel-radius": "0px",
    "--hg-panel-shadow": "none",
    "--hg-header-bg": raised,
    "--hg-header-color": muted,
    "--hg-divider": border,
    "--hg-font-family": fontFamily,
    "--hg-font-weight": "445",
    "--cc-card-bg": bg,
    "--cc-card-surface": bg,
    "--cc-card-fg": fg,
    "--cc-card-fg-muted": muted,
    "--cc-card-border": border,
    "--cc-card-border-strong": colors.surface2 || border,
    "--cc-card-input-bg": raised,
    "--cc-card-radius": "0px",
    "--cc-card-row-radius": "8px",
    "--cc-card-pad-x": "16px",
    "--cc-card-shadow": "none",
    "--cc-card-font": fontFamily,
    "--cc-card-hover": dark ? "rgba(255,255,255,.06)" : "rgba(0,0,0,.045)",
    "--cc-card-active": dark ? "rgba(255,255,255,.10)" : "rgba(0,0,0,.075)",
    "--cc-card-focus": accent,
    "--cc-card-accent": accent,
    "--cc-card-gap": "12px",
    "--cc-section-title-size": "13px",
    "--cc-section-title-weight": "600",
    "--cc-section-title-color": fg,
    "--cc-bar-track": `color-mix(in srgb, ${fg} ${dark ? "11%" : "8%"}, transparent)`,
    "--cc-bar-fill": fg,
    "--cc-warn": colors.statusWarning || (dark ? "#f09c42" : "#9f4f0c"),
    "--cc-danger": colors.statusDanger || (dark ? "#f06d67" : "#c42b25"),
    "--cc-ok": colors.statusSuccess || (dark ? "#19c37d" : "#10a37f"),
    "--color-token-text-primary": fg,
    "--color-token-text-tertiary": muted,
    "--color-token-focus-border": accent,
    "--color-token-main-surface-primary": bg,
    "--emby-accent": accent,
    "--emby-danger": colors.statusDanger || (dark ? "#f06d67" : "#c42b25"),
    "--emby-focus": accent
  };
}

export function isDarkColor(value) {
  const rgb = parseColor(value);
  if (!rgb) return false;
  const [r, g, b] = rgb.map((channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.4;
}

function parseColor(value) {
  const text = String(value ?? "").trim();
  let match = /^#([0-9a-f]{3,8})$/i.exec(text);
  if (match) {
    let hex = match[1];
    if (hex.length === 3 || hex.length === 4) hex = [...hex.slice(0, 3)].map((c) => c + c).join("");
    if (hex.length < 6) return null;
    return [0, 2, 4].map((offset) => parseInt(hex.slice(offset, offset + 2), 16));
  }
  match = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(text);
  return match ? match.slice(1, 4).map(Number) : null;
}

const HOST_STYLE = "display:block;position:relative;width:100%;height:100%;min-height:0;overflow:auto;";
const ROOT_STYLE = ":host{display:block;height:100%;background:var(--cc-card-bg);color:var(--cc-card-fg);"
  + "font-family:var(--cc-card-font);-webkit-font-smoothing:antialiased}";

/**
 * 在 container（React Native Web 的 View 对应的 DOM 节点）里挂一张卡片。
 * 卡片画在自建子节点的 ShadowRoot 里，不改 View 自己的 style / class；卸载时整个子节点移除。
 * options:
 *   cardId: "hongguo" | "emby"
 *   transport({ operation, params, binary }) → Promise<result>   插件 RPC（二进制方法已在调用方解开信封）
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

  const controller = new AbortController();
  const signal = controller.signal;
  const reportError = (error) => {
    try { options.onError?.(error); } catch {}
  };
  const effects = createEffects({ signal, onError: reportError });
  const locale = options.locale === "en" ? "en" : "zh-CN";
  const t = createTranslator(locale);
  let visible = true;
  let disposed = false;

  const applyTheme = (colors) => {
    const variables = themeVariables(colors ?? {});
    for (const [name, value] of Object.entries(variables)) host.style.setProperty(name, value);
  };
  applyTheme(options.theme);

  const rpc = createCardRpc({ cardId: definition.manifest.id, transport: options.transport, signal, timeoutMs: options.timeoutMs });
  const ctx = {
    root: shadow,
    manifest: definition.manifest,
    settings: {},
    locale,
    t,
    signal,
    storage: createCardStorage({ manifest: definition.manifest, signal, onError: reportError }),
    rpc,
    effects,
    reportError,
    isVisible: () => visible,
    requestOpen: () => {},
    setHeader: (header) => { if (!signal.aborted) { try { options.onHeader?.(header ?? {}); } catch {} } },
    ...(typeof options.confirmAction === "function" ? { confirmAction: (request) => options.confirmAction(request) } : {})
  };

  let handle = null;
  try {
    handle = definition.mount(ctx) ?? null;
  } catch (error) {
    controller.abort();
    void effects.dispose();
    host.remove();
    throw error;
  }
  // 卡片自己写进 ShadowRoot 的 <style> 之前补一段宿主级样式：撑满面板、用主题色。
  const baseStyle = doc.createElement("style");
  baseStyle.textContent = ROOT_STYLE;
  shadow.prepend(baseStyle);

  const mediaElements = () => [...shadow.querySelectorAll("video, audio")];

  return {
    cardId: definition.manifest.id,
    api: handle?.api ?? null,
    setTheme: applyTheme,
    setVisible(next) {
      const value = Boolean(next);
      if (value === visible) return;
      visible = value;
      try { handle?.visibilityChanged?.({ visible: value }); } catch (error) { reportError(error); }
    },
    /** 是否有未暂停、未结束的媒体在播。提醒只在有媒体播放时打断用户。 */
    isPlaying() {
      return mediaElements().some((media) => !media.paused && !media.ended);
    },
    /** 暂停卡片里所有正在播放的媒体，返回暂停了几个。 */
    pauseMedia() {
      let paused = 0;
      for (const media of mediaElements()) {
        if (media.paused || media.ended) continue;
        try { media.pause(); paused += 1; } catch {}
      }
      return paused;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      controller.abort();
      try { await handle?.dispose?.(); } catch (error) { reportError(error); }
      try { await effects.dispose(); } catch (error) { reportError(error); }
      host.remove();
    }
  };
}
