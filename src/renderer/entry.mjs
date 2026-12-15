import { cleanupLegacyGlobals } from "./legacy-globals.mjs";
import { createRendererHostRegistry } from "./host-registry.mjs";
import { createCardRuntime } from "./runtime/card-runtime.mjs";

const BRIDGE_KEY = "__AGENT_COMPANION__";
const ASSETS_KEY = "__AGENT_COMPANION_ASSETS__";
let pending = null;
// 送到这个页面的卡片界面：id → { hash, module }。平台代码里不含任何卡片，
// 每张卡片的 renderer.js 由注入器包上 register / defineCard 调用后单独送来（或运行时按需拉取）。
const cards = new Map();
// 宿主 Adapter 包在 Core 之后执行，把当前宿主的渲染端条目登记到这里；入口按注入时给出的宿主 id 取用。
const hosts = createRendererHostRegistry();
// 共享资源（例如 media-hls）按内容哈希缓存在页面全局：整页重新注入（新运行时）也不重复加载同一份代码。
const assets = (globalThis[ASSETS_KEY] ??= { values: new Map(), loading: new Map() });

function registerHost(entry) {
  return hosts.registerHost(entry, { override: true }).id;
}

// 共享资源送达：后台校验哈希后执行资源代码，代码把导出值交到这里。
export function defineAsset(id, hash, value) {
  if (typeof id !== "string" || typeof hash !== "string" || value === undefined) return { status: "invalid", id };
  assets.values.set(hash, value);
  return { status: "defined", id };
}

/**
 * 按哈希取共享资源：每个页面同一哈希只加载一次（并发调用共享同一个 Promise），首次需要时才经 load() 拉取。
 * load(id, hash) 由运行时提供（经 RPC 请后台送来资源代码）。
 */
export function loadAsset(id, hash, load) {
  if (assets.values.has(hash)) return Promise.resolve(assets.values.get(hash));
  let promise = assets.loading.get(hash);
  if (!promise) {
    promise = Promise.resolve().then(() => load(id, hash)).then(() => {
      if (!assets.values.has(hash)) throw Object.assign(new Error(`共享资源 ${id} 没有送达`), { code: "ASSET_UNAVAILABLE" });
      return assets.values.get(hash);
    }).finally(() => assets.loading.delete(hash));
    assets.loading.set(hash, promise);
  }
  return promise;
}

function validCard(id, hash, module) {
  return typeof id === "string" && /^[a-z][a-z0-9-]*$/.test(id) && (hash === null || typeof hash === "string")
    && typeof module?.mount === "function";
}

// 随整页注入一起送来的卡片：只登记，由随后的 bootstrap 一并交给新建的运行时。
function register(id, hash, module) {
  if (!validCard(id, hash, module)) return { status: "invalid", id };
  cards.set(id, { hash, module });
  return { status: "registered", id };
}

// 页面已挂载后补送的卡片（例如刚在设置里启用）：登记并交给正在运行的运行时挂载。
function defineCard(id, hash, module) {
  if (!validCard(id, hash, module)) return { status: "invalid", id };
  cards.set(id, { hash, module });
  const accepted = globalThis[BRIDGE_KEY]?.runtime?.defineCard?.(id, module, hash) ?? false;
  return { status: accepted ? "defined" : "registered", id };
}

function bootstrap({ action = "mount", config = {}, host, artifactHash, sourceArtifactHash = artifactHash, version, manifests = [], cards: cardHashes = {}, assets: assetHashes = {} } = {}) {
  const previous = globalThis[BRIDGE_KEY];
  if (action === "unmount") {
    pending?.();
    pending = null;
    previous?.unmount?.();
    delete globalThis[BRIDGE_KEY];
    cleanupLegacyGlobals();
    return { status: "unmounted", version };
  }
  if (!document.body) {
    pending?.();
    const ready = () => { pending = null; bootstrap({ action, config, host, artifactHash, sourceArtifactHash, version, manifests, cards: cardHashes, assets: assetHashes }); };
    document.addEventListener("DOMContentLoaded", ready, { once: true });
    pending = () => document.removeEventListener("DOMContentLoaded", ready);
    return { status: "scheduled", version };
  }
  cleanupLegacyGlobals();
  if (previous?.artifactHash === artifactHash && previous?.runtime?.isMounted()) {
    void previous.runtime.applyConfig(config);
    // 本轮随整页注入登记（register）的卡片也交给正在运行的运行时：它还没有的就地挂载，
    // 已有且哈希相同的由 defineCard 自行忽略。不能等注入器下一轮补送。
    for (const [id, { hash, module }] of cards) {
      try { previous.runtime.defineCard?.(id, module, hash); } catch {}
    }
    return { status: "already-mounted", version };
  }
  // 换注入产物（安装、卸载卡片等）时整体重建：先记下抽屉和设置是否开着，新运行时接着打开。
  let restoreUi = null;
  try { restoreUi = previous?.runtime?.getUiState?.() ?? null; } catch {}
  try { previous?.unmount?.(); } catch {}
  // 只清理本平台旧宿主，不访问原生 Summary。
  for (const id of [
    "agent-companion-root",
    "agent-companion-rail",
    "agent-companion-rail-backdrop",
    "agent-companion-rail-dock-style",
    "agent-companion-rail-dock-probe",
    "agent-companion-nav"
  ]) document.getElementById(id)?.remove();
  const renderers = Object.fromEntries([...cards].map(([id, { module }]) => [id, module]));
  const rendererHashes = Object.fromEntries([...cards].map(([id, { hash }]) => [id, hash]));
  let rebuildingForLocale = false;
  // 入口是渲染端唯一认识宿主注册表的地方：按注入时给出的宿主 id 取适配器交给运行时（未知宿主抛 UNKNOWN_HOST）。
  const runtime = createCardRuntime({
    manifests, renderers, rendererHashes, config, artifactHash, host: hosts.requireHost(host), restoreUi,
    // 按需拉取卡片时带上注入产物版本与卡片哈希（语言切换就地重建时 artifactHash 带后缀，版本仍是原产物）。
    sourceArtifactHash, cardHashes,
    assets: assetHashes, loadAsset,
    onLocaleChange(nextConfig) {
      if (rebuildingForLocale || globalThis[BRIDGE_KEY]?.runtime !== runtime) return;
      rebuildingForLocale = true;
      // 切换界面语言时就地重建运行时，沿用 restoreUi 保持抽屉和设置页打开状态。
      bootstrap({ action: "mount", config: nextConfig, host, artifactHash: `${artifactHash}:rebuild:${Date.now()}`, sourceArtifactHash, version, manifests, cards: cardHashes, assets: assetHashes });
      if (globalThis[BRIDGE_KEY]) globalThis[BRIDGE_KEY].artifactHash = artifactHash;
    }
  });
  const bridge = {
    version, artifactHash, cardsKey: artifactHash, runtime, host,
    hostId: "agent-companion-root", railId: "agent-companion-rail",
    isMounted: runtime.isMounted, isPlaced: runtime.isPlaced, getPlacement: runtime.getPlacement,
    receiveRpc: runtime.receiveRpc,
    setOpen: runtime.setOpen,
    unmount() {
      if (globalThis[BRIDGE_KEY] === bridge) delete globalThis[BRIDGE_KEY];
      return runtime.dispose();
    },
    // 调试入口：卡片 mount 返回的 api（例如冒烟脚本驱动 Emby 卡片）。平台不认识具体卡片。
    card: (id) => runtime.getCardApi(id)
  };
  globalThis[BRIDGE_KEY] = bridge;
  // first-visible 卡片在卡片区第一次可见时才拉取：挂载时还没有卡片占位不代表卡片关闭，只按总开关判断。
  return { status: config.enabled === false ? "cards-disabled" : "mounted", placement: runtime.getPlacement(), version };
}

globalThis.__AGENT_COMPANION_RENDERER__?.cancelPending?.();
globalThis.__AGENT_COMPANION_RENDERER__ = {
  bootstrap,
  register,
  defineCard,
  registerHost,
  defineAsset,
  cancelPending() { pending?.(); pending = null; }
};
