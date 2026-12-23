import { unknownHostError } from "../../core/host-contract.mjs";
import { effectiveCardCapabilities, matchesHost } from "../../platform/registry/manifest.mjs";
import { createCardLifecycle } from "../platform/lifecycle.mjs";
import { createInheritedStore, createStore, resolveScopeId } from "../platform/storage.mjs";
import { createRpcClient } from "../platform/rpc-client.mjs";
import { createCardShell } from "../shell/card-shell.mjs";
import { createSettingsPanel } from "../shell/settings-panel.mjs";
import { createOverlayLayer } from "../shell/overlay-layer.mjs";
import { createAttentionLayer } from "../shell/attention-layer.mjs";
import { createTranslator, localizeTitle, resolveLocale } from "../platform/i18n.mjs";

import { normalizeRuntimeConfig } from "../../platform/config/runtime-config.mjs";
export { normalizeRuntimeConfig };

// 注入产物升级后仍沿用同一 document 的代次，避免后台把新实例判为旧请求。
const generationKey = Symbol.for("agent-companion.card-generation");
function allocateGeneration() {
  const generation = (globalThis[generationKey] ?? 0) + 1;
  globalThis[generationKey] = generation;
  return generation;
}

function safeBackend(name, onError) {
  try { return globalThis[name]; } catch (error) {
    onError(error);
    return { getItem: () => null, setItem: () => { throw error; } };
  }
}

/**
 * 按需创建、引用计数释放的共享资源（会话定位、宿主数据、提醒层）：第一个需要它的卡片挂上时才创建，
 * 最后一个消费者撤下时 dispose；创建失败只报告一次错误，消费者拿到 null。
 */
function createSharedResource(create, onError) {
  let value = null;
  let users = 0;
  let failed = false;
  return {
    acquire() {
      users += 1;
      if (!value && !failed) {
        try { value = create(); } catch (error) { failed = true; onError(error); }
      }
      return value;
    },
    release() {
      if (users === 0) return;
      users -= 1;
      if (users > 0) return;
      const current = value;
      value = null;
      failed = false;
      try { current?.dispose?.(); } catch (error) { onError(error); }
    },
    get current() { return value; },
    get users() { return users; }
  };
}

function isRendererHost(host) {
  return Boolean(host && typeof host === "object" && host.descriptor && typeof host.adapterFactory === "function");
}

// renderers：已送到页面的卡片界面模块（id → 模块），rendererHashes 是它们的内容哈希。
// 启用了但还没送来的卡片由运行时按需拉取（rpc.load）：immediate 卡片立即拉，first-visible 卡片等卡片区第一次可见
// （设置页也在卡片区里）再拉；到了就经 defineCard 挂载，没送到的卡片不占位。
// assets / loadAsset：共享资源的哈希表与按哈希加载函数（入口提供，每个页面同一哈希只加载一次），供 ctx.media.loadHls 用。
// host：渲染端宿主条目 `{ descriptor, adapterFactory, threadsFactory?, hostApiFactory? }`，由入口从注册表解析后交进来；
// 运行时本身不认识任何具体宿主，也不做宿主查找。
export function createCardRuntime({
  manifests: allManifests, renderers = {}, rendererHashes = {}, config: initialConfig = {}, artifactHash, host,
  // 注入产物版本与各卡片当前的界面哈希：按需拉取卡片时一并带上，后台核对一致（且卡片仍启用）才执行。
  sourceArtifactHash = artifactHash, cardHashes = {},
  assets = {}, loadAsset = null,
  shellFactory = createCardShell,
  adapterFactory,
  threadsFactory,
  hostApiFactory,
  attentionFactory = createAttentionLayer,
  localStorage: localBackend, sessionStorage: sessionBackend,
  rpcClient = createRpcClient(), onError = () => {},
  // 上一个运行时的界面状态（getUiState）：页面整体重新注入后抽屉与设置保持原样打开。
  restoreUi = null,
  // 有效界面语言变化时通知入口就地重建，让外壳、设置页与全部卡片同步切换语言。
  onLocaleChange = null
}) {
  // 没有给出宿主条目（或只给了宿主 id）时显式抛出 UNKNOWN_HOST，不回退到任何默认宿主。
  if (!isRendererHost(host)) throw unknownHostError(typeof host === "string" ? host : host?.id ?? null);
  const hostDescriptor = host.descriptor;
  const resolvedAdapterFactory = adapterFactory ?? host.adapterFactory;
  const resolvedThreadsFactory = threadsFactory === undefined ? host.threadsFactory ?? null : threadsFactory;
  const resolvedHostApiFactory = hostApiFactory === undefined ? host.hostApiFactory ?? null : hostApiFactory;

  // 同时按 manifest.hosts 与 manifest.requires 过滤：不适配当前宿主或其能力矩阵的卡片不出现。
  const manifests = allManifests.filter((manifest) => matchesHost(manifest, hostDescriptor));
  const modules = new Map(Object.entries(renderers).map(([id, module]) => [id, { module, hash: rendererHashes[id] ?? null }]));
  let config = normalizeRuntimeConfig(initialConfig, manifests);
  const records = new Map();
  const failures = [];
  const probeShell = shellFactory({ locale: resolveLocale(config.locale, typeof document !== "undefined" ? document?.defaultView?.navigator : null) });
  const shell = probeShell;
  const docNav = shell.host?.ownerDocument?.defaultView?.navigator ?? null;
  const locale = resolveLocale(config.locale, docNav);
  const t = createTranslator(locale);
  // 卡片的轻量元数据：界面模块送到后以模块为准；还没送到（first-visible 卡片）时用 manifest 里随产物生成的
  // titles / hasSettings，标题照样本地化、设置入口照样出现。
  const cardMeta = (manifest) => {
    const mod = modules.get(manifest.id)?.module;
    return {
      titles: mod?.titles ?? manifest.titles ?? null,
      settings: typeof mod?.settings === "function" ? mod.settings : null,
      hasSettings: typeof mod?.settings === "function" || manifest.hasSettings === true
    };
  };
  const titleOf = (manifest) => localizeTitle({ title: manifest.title, titles: cardMeta(manifest).titles }, locale);
  const cardTitles = new Map(manifests.map((manifest) => [manifest.id, cardMeta(manifest).titles]).filter(([, titles]) => Boolean(titles)));
  // 设置节：模块已送到时用卡片自己的 settings(kit)；还没送到但 manifest 声明了 hasSettings 时先放一个占位节，
  // 打开设置就按需拉取这张卡片，送到后由 defineCard 换成真正的设置节。
  let requestCardForSettings = () => {};
  const settingsEntry = (manifest) => {
    const meta = cardMeta(manifest);
    if (meta.settings) return { id: manifest.id, title: manifest.title, titles: meta.titles, settings: meta.settings };
    if (!meta.hasSettings) return null;
    return {
      id: manifest.id, title: manifest.title, titles: meta.titles,
      settings(kit) {
        const note = kit.node("p", kit.t("正在载入这张卡片的设置…", "Loading this card's settings…"), "cc-settings-note");
        kit.group.append(note);
        return { render() { if (kit.isOpen() && kit.enabled()) requestCardForSettings(manifest.id); } };
      }
    };
  };
  const platformController = new AbortController();
  // 设置有独立代次和 signal，关闭业务卡片不能中止平台 RPC。
  const hasSettings = typeof shell.configureSettings === "function";
  if (hasSettings) {
    const call = rpcClient.scoped("companion", allocateGeneration(), platformController.signal);
    // 卡片 renderer 导出 settings(kit) 时，设置面板为它单独开一节。
    const cardSettings = manifests.map(settingsEntry).filter(Boolean);
    shell.configureSettings({
      createSettingsPanel,
      call: (method, params) => call(method, params, { timeoutMs: 15_000 }),
      connection: rpcClient.connection,
      cardSettings,
      cardTitles,
      locale,
      host: hostDescriptor
    });
  }
  let disposed = false;
  let disposal;
  let visibility = { visible: false, reason: "initial", placement: initialConfig.placement };

  function report(error, details = {}) {
    failures.push({ message: error?.message || String(error), code: error?.code, ...details });
    if (failures.length > 50) failures.shift();
    try { Promise.resolve(onError(error, details)).catch(() => {}); } catch {}
  }
  localBackend ??= safeBackend("localStorage", (error) => report(error, { phase: "storage" }));
  sessionBackend ??= safeBackend("sessionStorage", (error) => report(error, { phase: "storage" }));
  shell.configureCollapseStorage?.(localBackend);
  let scopeId;
  try { scopeId = resolveScopeId(sessionBackend); } catch (error) {
    report(error, { phase: "storage" });
    scopeId = `volatile-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  function makeStorage(manifest, signal) {
    const stores = new Map();
    const assertActive = () => {
      if (signal.aborted) throw Object.assign(new Error("卡片实例已卸载"), { code: "STATE_DISPOSED" });
    };
    function namespace(name = "state", options = {}) {
      const cacheKey = JSON.stringify([name, options.version ?? manifest.state.version]);
      if (stores.has(cacheKey)) {
        const existing = stores.get(cacheKey);
        for (const key of ["validate", "migrate"]) {
          if (Object.hasOwn(options, key) && options[key] !== existing.options[key]) {
            throw Object.assign(new Error("同一状态命名空间不能重复声明不同 schema"), { code: "STATE_SCHEMA_CONFLICT" });
          }
        }
        if (Boolean(options.inherit) !== Boolean(existing.options.inherit)) {
          throw Object.assign(new Error("同一状态命名空间不能重复声明不同 schema"), { code: "STATE_SCHEMA_CONFLICT" });
        }
        return existing.guarded;
      }
      const { inherit = false, ...schema } = options;
      const openStore = (storeScope) => createStore({
        ...schema, storage: manifest.state.scope === "session" ? sessionBackend : localBackend,
        namespace: `agent-companion.card.${manifest.id}.${encodeURIComponent(name)}`,
        scopeId: storeScope,
        version: options.version ?? manifest.state.version,
        onError: (error) => report(error, { cardId: manifest.id, phase: "storage" })
      });
      let store = openStore(manifest.state.scope === "global" ? undefined : scopeId);
      // inherit：界面偏好在宿主重启、换了窗口标识后沿用最近一次写入的值；只对 target 范围有意义。
      if (inherit && manifest.state.scope === "target") store = createInheritedStore(store, openStore(undefined));
      // 改名前的存档在 codex-companion.card.* 下：新 key 还没有记录时复制一次，旧记录原样保留供回退。
      const legacyNamespace = `codex-companion.card.${manifest.id}.${encodeURIComponent(name)}`;
      const scoped = manifest.state.scope === "global" ? undefined : scopeId;
      // 配额不足时 copyLegacy 会抛错（已经由 onError 上报），不能因此拿不到存储。
      try { store.copyLegacy(scoped ? `${legacyNamespace}::${scoped}` : legacyNamespace); } catch {}
      const guarded = { key: store.key, diagnostics: () => store.diagnostics() };
      for (const method of ["read", "write", "update", "copyLegacy"]) {
        guarded[method] = (...args) => {
          assertActive();
          // localStorage 不提供跨窗口原子 CAS；共享写入必须走后端服务。
          if (manifest.state.scope === "global" && method !== "read") {
            throw Object.assign(new Error("共享状态不能在 renderer 中写入，请通过后端服务原子更新"), { code: "STATE_SCOPE_READONLY" });
          }
          return store[method](...args);
        };
      }
      stores.set(cacheKey, { guarded, options });
      return guarded;
    }
    const facade = {
      namespace,
      readLegacy(key) { assertActive(); return localBackend.getItem(key); }
    };
    for (const method of ["read", "write", "update", "copyLegacy", "diagnostics"]) {
      facade[method] = (...args) => namespace()[method](...args);
    }
    Object.defineProperty(facade, "key", { get: () => namespace().key });
    return facade;
  }

  // 单卡可见性 = 卡片区可见 ∧ 本卡没有被单独折叠：ctx.isVisible()、hidden: "suspend" 的 effects 暂停与
  // visibilityChanged 都按这两层判断（单独折叠额度卡时它的定时刷新也会停下，展开后恢复并立即通知一次）。
  const cardVisibility = (record) => {
    const collapsed = record.slot?.collapsed === true;
    return { ...visibility, visible: visibility.visible && !collapsed, collapsed };
  };
  function syncCardVisibility(record, { notify = true } = {}) {
    const state = cardVisibility(record);
    record.effects?.setSuspended?.(record.manifest.lifecycle.hidden === "suspend" && !state.visible);
    // 首次挂载仍按卡片区可见启动：折叠着的卡片也要挂上，标题栏里的折叠摘要（例如剩余额度）才有内容。
    if (visibility.visible) start(record);
    if (notify) record.lifecycle.visibilityChanged(state).catch((error) => report(error, { cardId: record.manifest.id }));
  }

  function start(record) {
    if (record.started || disposed) return;
    record.started = true;
    record.lifecycle.start(record.settings).catch((error) => report(error, { cardId: record.manifest.id, phase: "start" }));
  }

  // 共享资源只为实际挂载的卡片创建：会话列表属于宿主原生界面（声明 threads 的卡片才拿得到），
  // 宿主数据给声明 host 的卡片；提醒层同时监听每张卡片里的媒体播放，所以挂着任意一张卡片时都需要。
  const sharedThreads = createSharedResource(
    () => resolvedThreadsFactory?.({ document: shell.host.ownerDocument, onError: (error) => report(error, { phase: "threads" }) }) ?? null,
    (error) => report(error, { phase: "threads" })
  );
  const sharedHostApi = createSharedResource(
    () => resolvedHostApiFactory?.({ document: shell.host.ownerDocument }) ?? null,
    (error) => report(error, { phase: "host" })
  );
  const sharedAttention = createSharedResource(
    () => attentionFactory({ document: shell.host.ownerDocument, source: shell.host, locale, onError: (error) => report(error, { phase: "attention" }) }),
    (error) => report(error, { phase: "attention" })
  );

  // 媒体：传输策略由宿主适配器声明（播放器不再按页面协议猜测）；HLS 播放器是共享资源，首次播放时才加载，
  // 每个页面只加载一次。任何卡片都可用（不暴露宿主数据），第三方自包含卡片照旧自带 hls.js。
  const mediaTransport = hostDescriptor.media?.transport ?? "rpc";
  const loadShared = (id) => {
    const hash = assets?.[id];
    if (typeof hash !== "string" || typeof loadAsset !== "function") {
      return Promise.reject(Object.assign(new Error(`共享资源 ${id} 不可用`), { code: "ASSET_UNAVAILABLE" }));
    }
    return loadAsset(id, hash, (assetId, assetHash) => rpcClient.load({ kind: "asset", id: assetId, hash: assetHash }));
  };
  const media = Object.freeze({
    transport: mediaTransport,
    loadHls({ signal } = {}) {
      signal?.throwIfAborted();
      const loading = loadShared("media-hls");
      if (!signal) return loading;
      return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        loading.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
      });
    }
  });

  // 按需拉取卡片界面：同一张卡片同时只拉一次。请求带着产物版本与卡片哈希，后台核对后才执行。
  // 拉取失败时给这张卡片放一个带「重试」的占位（标题、错误说明），用户可以随时重试；送到或关闭后占位撤下。
  const requested = new Set();
  const loadFailures = new Map();
  function clearLoadFailure(id) {
    const slot = loadFailures.get(id);
    if (!slot) return;
    loadFailures.delete(id);
    try { slot.remove(); } catch {}
  }
  function showLoadFailure(id, error) {
    const manifest = manifests.find((item) => item.id === id);
    if (!manifest || disposed || records.has(id) || !config.enabled || !config.cards[id]?.enabled) return;
    clearLoadFailure(id);
    const titles = cardMeta(manifest)?.titles;
    const slot = shell.add(titles ? { ...manifest, titles } : manifest, () => { clearLoadFailure(id); requestCard(id); });
    loadFailures.set(id, slot);
    slot.showError(error);
    shell.reorder(config.order);
    shell.setEmptyState?.({ enabled: config.enabled, count: records.size + loadFailures.size });
  }
  requestCardForSettings = (id) => requestCard(id);
  function requestCard(id) {
    if (disposed || modules.has(id) || requested.has(id) || typeof rpcClient.load !== "function") return;
    requested.add(id);
    const hash = typeof cardHashes?.[id] === "string" ? cardHashes[id] : undefined;
    rpcClient.load({ kind: "card", id, ...(hash ? { hash } : {}), ...(typeof sourceArtifactHash === "string" ? { artifact: sourceArtifactHash } : {}) })
      .then(() => {
        // 后台回复执行成功还不够：本运行时确实登记了这张卡片的模块（defineCard 已收下）才算送到，否则按加载失败放重试占位。
        if (disposed || modules.has(id)) return;
        throw Object.assign(new Error(`卡片 ${id} 的界面代码没有送达`), { code: "RPC_LOAD_FAILED" });
      })
      .catch((error) => {
        if (disposed || error?.code === "ABORTED") return;
        report(error, { cardId: id, phase: "load" });
        showLoadFailure(id, error);
      })
      .finally(() => requested.delete(id));
  }
  // 启用了但还没送来的卡片：immediate 立即拉；其余等卡片区第一次可见再拉。
  function requestMissing() {
    if (disposed || !config.enabled) return;
    for (const manifest of manifests) {
      if (!config.cards[manifest.id]?.enabled || modules.has(manifest.id)) continue;
      if (manifest.lifecycle.start === "immediate" || visibility.visible) requestCard(manifest.id);
    }
  }

  // 页面 ctx 能力 = 声明 ∩ 宿主支持（v2 的 optionalCapabilities 只在宿主支持时授予）。
  const capabilitiesOf = (manifest) => new Set(effectiveCardCapabilities(manifest, hostDescriptor.capabilities).renderer);

  function acquireShared(capabilities) {
    const has = (capability) => capabilities.has(capability);
    return {
      threads: has("threads") ? sharedThreads.acquire() : null,
      hostApi: has("host") ? sharedHostApi.acquire() : null,
      attention: sharedAttention.acquire()
    };
  }

  function releaseShared(record) {
    const has = (capability) => record.capabilities.has(capability);
    if (has("threads")) sharedThreads.release();
    if (has("host")) sharedHostApi.release();
    sharedAttention.release();
  }

  function createRecord(manifest) {
    const record = { manifest, capabilities: capabilitiesOf(manifest), settings: config.cards[manifest.id].settings, started: false, handle: null };
    const modTitles = cardMeta(manifest).titles;
    record.slot = shell.add(modTitles ? { ...manifest, titles: modTitles } : manifest, () => retry(manifest.id));
    record.shared = acquireShared(record.capabilities);
    const { threads, hostApi, attention } = record.shared;
    record.unobserveMedia = attention?.observe(record.slot.root) ?? (() => {});
    record.lifecycle = createCardLifecycle({
      createContext({ signal, effects, settings }) {
        record.effects = effects;
        effects.setSuspended?.(manifest.lifecycle.hidden === "suspend" && !cardVisibility(record).visible);
        const generation = allocateGeneration();
        record.generation = generation;
        const can = (capability) => record.capabilities.has(capability);
        const hasRpc = can("rpc");
        const hasStorage = can("storage");
        return {
          root: record.slot.root, manifest, settings, locale, t,
          ...(hasStorage ? { storage: makeStorage(manifest, signal) } : {}),
          ...(hasRpc ? { rpc: rpcClient.scoped(manifest.id, generation, signal) } : {}),
          effects,
          media,
          reportError: (error) => report(error, { cardId: manifest.id, phase: "card" }),
          isVisible: () => cardVisibility(record).visible,
          ...(can("threads") ? { threads } : {}),
          // 宿主页面提供的数据与能力（ctx.host）。
          ...(can("host") && hostApi ? { host: hostApi } : {}),
          // 顶层浮层与本实例同生命周期：卸载、关闭或重试时随 effects 一起移除。
          ...(can("overlay")
            ? { overlay: createOverlayLayer({ document: shell.host.ownerDocument, source: shell.host, cardId: manifest.id, effects }) } : {}),
          // 提醒随本实例撤回：卸载、关闭或重试时由 effects 清掉它发出的提醒和订阅。
          ...(can("attention") && attention ? { attention: attention.forCard(manifest.id, effects) } : {}),
          // 只有平台负责可见性；业务可以申请展开，不能操作原生 DOM。
          requestOpen: () => adapter?.setOpen(true),
          // 可选：更新平台吸顶标题栏的标题/摘要，便于折叠态或左侧定位提示展示关键状态。
          setHeader: (header) => { if (!signal.aborted) record.slot.setHeader?.(header); }
        };
      },
      async mount(ctx) {
        const module = modules.get(manifest.id)?.module;
        if (typeof module?.mount !== "function") throw new Error(`卡片 ${manifest.id} 缺少 mount 入口`);
        // Lifecycle 内部的局部代次用于清理；对业务暴露与 RPC 一致的 document 代次。
        const handle = await module.mount({ ...ctx, generation: record.generation });
        if (!ctx.signal.aborted) record.handle = handle;
        return handle;
      },
      onError(error, info) {
        report(error, { cardId: manifest.id, ...info });
        if (records.get(manifest.id) === record && info?.phase !== "dispose") record.slot.showError(error);
      }
    });
    records.set(manifest.id, record);
    record.unwatchCollapse = record.slot.onCollapseChange?.(() => {
      if (records.get(manifest.id) === record && !disposed) syncCardVisibility(record);
    }) ?? (() => {});
    record.lifecycle.visibilityChanged(cardVisibility(record));
    if (manifest.lifecycle.start === "immediate" || visibility.visible) start(record);
    return record;
  }

  function visibilityChanged(state) {
    visibility = typeof state === "boolean" ? { visible: state, placement: config.placement } : state;
    shell.setVisible?.(visibility.visible);
    if (visibility.visible) requestMissing();
    for (const record of records.values()) syncCardVisibility(record);
  }

  const adapter = resolvedAdapterFactory({
    host: shell.host, placement: config.placement, hasCards: false, hasSettings, locale,
    onVisibilityChange: visibilityChanged,
    onError: (error) => report(error, { phase: "adapter" })
  });
  // 宿主自己的模态遮罩只有适配器认得：外壳的定位条据此让位。
  shell.setModalProbe?.(() => adapter.isModalOpen?.() === true);

  function remove(record, reason) {
    records.delete(record.manifest.id);
    record.unwatchCollapse?.();
    record.unobserveMedia?.();
    const cleanup = record.lifecycle.dispose(reason);
    record.slot.remove();
    releaseShared(record);
    // 生命周期释放走独立 RPC，不能被刚刚中止的业务 signal 一起取消。
    let release = Promise.resolve();
    if (record.generation && record.capabilities.has("rpc")) {
      release = rpcClient.scoped(record.manifest.id, record.generation).request("lifecycle.dispose", {}, { timeoutMs: 5000 }).promise.catch((error) => {
        if (error.code !== "BRIDGE_UNAVAILABLE") report(error, { cardId: record.manifest.id, phase: "release" });
      });
    }
    return Promise.allSettled([cleanup, release]);
  }

  async function applyConfig(next) {
    if (disposed) return false;
    const normalized = normalizeRuntimeConfig(next, manifests);
    if (normalized.revision !== null && config.revision !== null && normalized.revision < config.revision) return false;
    const nextLocale = resolveLocale(normalized.locale, docNav);
    if (nextLocale !== locale && typeof onLocaleChange === "function") {
      onLocaleChange(normalized);
      return true;
    }
    const keepSettingsOpen = normalized.placement !== config.placement && shell.isSettingsOpen?.();
    config = normalized;
    const cleanups = [];
    for (const [id, record] of records) {
      if (!config.enabled || !config.cards[id]?.enabled) cleanups.push(remove(record, "disabled"));
    }
    for (const id of [...loadFailures.keys()]) if (!config.enabled || !config.cards[id]?.enabled) clearLoadFailure(id);
    for (const manifest of manifests) {
      if (!config.enabled || !config.cards[manifest.id].enabled) continue;
      const record = records.get(manifest.id);
      if (!record) { if (modules.has(manifest.id)) createRecord(manifest); }
      else if (JSON.stringify(record.settings) !== JSON.stringify(config.cards[manifest.id].settings)) {
        record.settings = config.cards[manifest.id].settings;
        record.lifecycle.update(record.settings).catch((error) => report(error, { cardId: manifest.id }));
      }
    }
    requestMissing();
    shell.reorder(config.order);
    shell.setEmptyState?.({ enabled: config.enabled, count: records.size });
    adapter.setPlacement(config.placement);
    adapter.setHasCards(records.size > 0);
    if (keepSettingsOpen) adapter.setOpen(true);
    await Promise.allSettled(cleanups);
    return true;
  }

  // 后送来的卡片界面：记下模块，按当前配置挂载；同一张卡片换了代码（哈希不同）时重建它的实例。
  function defineCard(id, module, hash = null) {
    if (disposed || typeof module?.mount !== "function") return false;
    const manifest = manifests.find((item) => item.id === id);
    if (!manifest) return false;
    const previous = modules.get(id);
    if (previous && previous.hash !== null && previous.hash === hash) return false;
    modules.set(id, { module, hash });
    if (module?.titles) shell.setCardTitles?.(id, module.titles);
    const entry = settingsEntry(manifest);
    if (entry) shell.addCardSettings?.(entry);
    clearLoadFailure(id);
    const record = records.get(id);
    if (record) void remove(record, "updated");
    void applyConfig(config);
    return true;
  }

  async function retry(id) {
    const previous = records.get(id);
    if (!previous || disposed) return;
    remove(previous, "retry");
    createRecord(previous.manifest);
    shell.reorder(config.order);
  }

  function dispose() {
    if (disposal) return disposal;
    disposed = true;
    platformController.abort();
    for (const id of [...loadFailures.keys()]) clearLoadFailure(id);
    const jobs = [...records.values()].map((record) => remove(record, "unmounted"));
    adapter.dispose();
    shell.dispose();
    disposal = Promise.allSettled(jobs).then(() => rpcClient.dispose());
    return disposal;
  }

  void applyConfig(initialConfig);
  // 与旧运行时的释放在同一个任务里完成，中间不会画出关闭的一帧。
  if (restoreUi?.open === true) {
    try {
      adapter.setOpen(true);
      if (restoreUi.settings?.open === true) shell.openSettings?.(typeof restoreUi.settings.notice === "string" ? restoreUi.settings.notice : "");
    } catch (error) { report(error, { phase: "restore" }); }
  }
  return {
    artifactHash, applyConfig, receiveRpc: rpcClient.receiveRpc, retry, dispose, defineCard,
    getDefinedCards: () => Object.fromEntries([...modules].map(([id, { hash }]) => [id, hash])),
    probeRpc: (timeoutMs) => rpcClient.ping(timeoutMs),
    getCardApi: (id) => records.get(id)?.handle?.api,
    isMounted: () => !disposed,
    isPlaced: () => adapter.isPlaced(),
    getPlacement: () => adapter.getDiagnostics().mode,
    setOpen: (open) => adapter.setOpen(open),
    getConfig: () => config,
    getUiState: () => (disposed ? null : { open: adapter.isOpen?.() === true, settings: shell.settingsState?.() ?? null }),
    getDiagnostics: () => ({ artifactHash, revision: config.revision, scopeId, disposed,
      adapter: adapter.getDiagnostics(), shell: shell.diagnostics(), rpc: rpcClient.diagnostics(), attention: sharedAttention.current?.diagnostics() ?? null,
      shared: { threads: sharedThreads.users, host: sharedHostApi.users, attention: sharedAttention.users },
      cards: Object.fromEntries([...records].map(([id, record]) => [id, record.lifecycle.diagnostics()])), errors: [...failures] })
  };
}
