// Paseo 里的「平台运行时」：给卡片一个 ShadowRoot 和与 Codex 注入版同形的 ctx
// （rpc / storage / effects / signal / setHeader / threads / attention …），卡片代码原样复用。
// 单卡面板（mountCompanionCard）与全局抽屉（drawer/drawer.mjs）共用这里的挂载逻辑。
import { createEffects } from "../../../src/renderer/platform/effects.mjs";
import { createStore } from "../../../src/renderer/platform/storage.mjs";
import { createTranslator } from "../../../src/renderer/platform/i18n.mjs";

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

/**
 * 在 root（ShadowRoot）里挂一张卡片：definition = { manifest, mount }；rpc 由调用方按卡片的通道建好。
 * 可选：settings、threads、attention(effects) → 交给卡片的提醒接口、overlay(effects) → 卡片区之外的浮层、
 * host、onHeader、confirmAction、onError、storage。
 * 返回 { api, setVisible, updateSettings, isPlaying, pauseMedia, dispose }。卸载时清空 root。
 */
export function mountCardInRoot(root, options) {
  const { definition } = options;
  const manifest = definition.manifest;
  const controller = new AbortController();
  const signal = controller.signal;
  const reportError = (error) => {
    try { options.onError?.(error); } catch {}
  };
  const effects = createEffects({ signal, onError: reportError });
  const locale = options.locale === "en" ? "en" : "zh-CN";
  let visible = options.visible !== false;
  let disposed = false;
  const ctx = {
    root,
    manifest,
    settings: options.settings ?? {},
    locale,
    t: createTranslator(locale),
    signal,
    storage: createCardStorage({ manifest, signal, storage: options.storage ?? globalThis.localStorage, onError: reportError }),
    rpc: typeof options.createRpc === "function" ? options.createRpc(signal) : options.rpc,
    effects,
    reportError,
    isVisible: () => visible,
    requestOpen: () => { try { options.requestOpen?.(); } catch {} },
    setHeader: (header) => { if (!signal.aborted) { try { options.onHeader?.(header ?? {}); } catch {} } },
    ...(options.threads ? { threads: options.threads } : {}),
    ...(typeof options.attention === "function" ? { attention: options.attention(effects) } : {}),
    ...(typeof options.overlay === "function" ? { overlay: options.overlay(effects) } : {}),
    ...(options.host ? { host: options.host } : {}),
    ...(typeof options.confirmAction === "function" ? { confirmAction: (request) => options.confirmAction(request) } : {})
  };

  let handle = null;
  try {
    handle = definition.mount(ctx) ?? null;
  } catch (error) {
    controller.abort();
    void effects.dispose();
    root.replaceChildren?.();
    throw error;
  }
  const mediaElements = () => [...(root.querySelectorAll?.("video, audio") ?? [])];
  return {
    cardId: manifest.id,
    api: handle?.api ?? null,
    signal,
    setVisible(next) {
      const value = Boolean(next);
      if (value === visible || disposed) return;
      visible = value;
      try { handle?.visibilityChanged?.({ visible: value }); } catch (error) { reportError(error); }
    },
    updateSettings(next) {
      if (disposed) return;
      ctx.settings = next ?? {};
      try { handle?.updateSettings?.(ctx.settings); } catch (error) { reportError(error); }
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
      try { root.replaceChildren?.(); } catch {}
    }
  };
}
