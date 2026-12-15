import { getRendererHost, listRendererHosts, requireRendererHost } from "../../adapters/renderer.mjs";
import { matchesHost } from "../../platform/registry/manifest.mjs";
import { createCardLifecycle } from "../platform/lifecycle.mjs";
import { createStore, resolveScopeId } from "../platform/storage.mjs";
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

// 兼容视图：从渲染端宿主注册表动态映射，不再写死双宿主表。
export const HOST_FACTORIES = new Proxy(Object.create(null), {
  get(_target, prop) {
    if (typeof prop !== "string") return undefined;
    const entry = getRendererHost(prop);
    return entry ? Object.freeze({
      adapterFactory: entry.adapterFactory,
      threadsFactory: entry.threadsFactory,
      hostApiFactory: entry.hostApiFactory
    }) : undefined;
  },
  has(_target, prop) {
    return typeof prop === "string" && Boolean(getRendererHost(prop));
  },
  ownKeys() {
    return listRendererHosts().map((entry) => entry.id);
  },
  getOwnPropertyDescriptor(_target, prop) {
    if (typeof prop !== "string") return undefined;
    const entry = getRendererHost(prop);
    if (!entry) return undefined;
    return {
      enumerable: true,
      configurable: true,
      value: Object.freeze({
        adapterFactory: entry.adapterFactory,
        threadsFactory: entry.threadsFactory,
        hostApiFactory: entry.hostApiFactory
      })
    };
  }
});

// renderers：已送到页面的卡片界面模块（id → 模块），rendererHashes 是它们的内容哈希。启用一张还没送来的卡片时，
// 注入器之后再经 defineCard 送来，到了就挂载；没送到的卡片不占位。
export function createCardRuntime({
  manifests: allManifests, renderers = {}, rendererHashes = {}, config: initialConfig = {}, artifactHash, host = "codex",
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
  // 未知宿主显式抛出 UNKNOWN_HOST，不再静默回退到任何默认宿主。
  const registeredHost = requireRendererHost(host);
  const hostDescriptor = registeredHost.descriptor;
  const resolvedAdapterFactory = adapterFactory ?? registeredHost.adapterFactory;
  const resolvedThreadsFactory = threadsFactory === undefined ? registeredHost.threadsFactory : threadsFactory;
  const resolvedHostApiFactory = hostApiFactory === undefined ? registeredHost.hostApiFactory : hostApiFactory;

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
  const titleOf = (manifest) => {
    const titles = modules.get(manifest.id)?.module?.titles;
    return localizeTitle({ title: manifest.title, titles }, locale);
  };
  const cardTitles = new Map(manifests.map((manifest) => [manifest.id, modules.get(manifest.id)?.module?.titles]).filter(([, titles]) => Boolean(titles)));
  const settingsEntry = (manifest) => {
    const mod = modules.get(manifest.id)?.module;
    const settings = mod?.settings;
    return typeof settings === "function" ? { id: manifest.id, title: manifest.title, titles: mod?.titles, settings } : null;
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
  // 会话列表属于宿主原生界面，只由平台创建；没有声明 threads 能力的卡片拿不到它。
  let threads = null;
  let hostApi = null;
  // 提醒层由所有卡片共享：平台监听每张卡片里的媒体播放，声明 attention 能力的卡片可以发提醒。
  let attention = null;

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
        return existing.guarded;
      }
      const store = createStore({
        ...options, storage: manifest.state.scope === "session" ? sessionBackend : localBackend,
        namespace: `agent-companion.card.${manifest.id}.${encodeURIComponent(name)}`,
        scopeId: manifest.state.scope === "global" ? undefined : scopeId,
        version: options.version ?? manifest.state.version,
        onError: (error) => report(error, { cardId: manifest.id, phase: "storage" })
      });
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

  function start(record) {
    if (record.started || disposed) return;
    record.started = true;
    record.lifecycle.start(record.settings).catch((error) => report(error, { cardId: record.manifest.id, phase: "start" }));
  }

  function createRecord(manifest) {
    const record = { manifest, settings: config.cards[manifest.id].settings, started: false, handle: null };
    const modTitles = modules.get(manifest.id)?.module?.titles;
    record.slot = shell.add(modTitles ? { ...manifest, titles: modTitles } : manifest, () => retry(manifest.id));
    record.unobserveMedia = attention?.observe(record.slot.root) ?? (() => {});
    record.lifecycle = createCardLifecycle({
      createContext({ signal, effects, settings }) {
        record.effects = effects;
        effects.setSuspended?.(manifest.lifecycle.hidden === "suspend" && !visibility.visible);
        const generation = allocateGeneration();
        record.generation = generation;
        const hasRpc = manifest.capabilities.includes("rpc");
        const hasStorage = manifest.capabilities.includes("storage");
        return {
          root: record.slot.root, manifest, settings, locale, t,
          ...(hasStorage ? { storage: makeStorage(manifest, signal) } : {}),
          ...(hasRpc ? { rpc: rpcClient.scoped(manifest.id, generation, signal) } : {}),
          effects,
          reportError: (error) => report(error, { cardId: manifest.id, phase: "card" }),
          isVisible: () => visibility.visible,
          ...(manifest.capabilities.includes("threads") ? { threads } : {}),
          // 宿主页面提供的数据与能力（ctx.host）。
          ...(manifest.capabilities.includes("host") && hostApi ? { host: hostApi } : {}),
          // 顶层浮层与本实例同生命周期：卸载、关闭或重试时随 effects 一起移除。
          ...(manifest.capabilities.includes("overlay")
            ? { overlay: createOverlayLayer({ document: shell.host.ownerDocument, source: shell.host, cardId: manifest.id, effects }) } : {}),
          // 提醒随本实例撤回：卸载、关闭或重试时由 effects 清掉它发出的提醒和订阅。
          ...(manifest.capabilities.includes("attention") && attention ? { attention: attention.forCard(manifest.id, effects) } : {}),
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
    record.lifecycle.visibilityChanged(visibility);
    if (manifest.lifecycle.start === "immediate" || visibility.visible) start(record);
    return record;
  }

  function visibilityChanged(state) {
    visibility = typeof state === "boolean" ? { visible: state, placement: config.placement } : state;
    shell.setVisible?.(visibility.visible);
    for (const record of records.values()) {
      record.effects?.setSuspended?.(record.manifest.lifecycle.hidden === "suspend" && !visibility.visible);
      if (visibility.visible) start(record);
      record.lifecycle.visibilityChanged(visibility).catch((error) => report(error, { cardId: record.manifest.id }));
    }
  }

  try { attention = attentionFactory({ document: shell.host.ownerDocument, source: shell.host, locale, onError: (error) => report(error, { phase: "attention" }) }); }
  catch (error) { report(error, { phase: "attention" }); }
  if (resolvedHostApiFactory && manifests.some((manifest) => manifest.capabilities.includes("host"))) {
    try { hostApi = resolvedHostApiFactory({ document: shell.host.ownerDocument }); }
    catch (error) { report(error, { phase: "host" }); }
  }
  if (resolvedThreadsFactory && manifests.some((manifest) => manifest.capabilities.includes("threads"))) {
    try { threads = resolvedThreadsFactory({ document: shell.host.ownerDocument, onError: (error) => report(error, { phase: "threads" }) }); }
    catch (error) { report(error, { phase: "threads" }); }
  }
  const adapter = resolvedAdapterFactory({
    host: shell.host, placement: config.placement, hasCards: false, hasSettings, locale,
    onVisibilityChange: visibilityChanged,
    onError: (error) => report(error, { phase: "adapter" })
  });

  function remove(record, reason) {
    records.delete(record.manifest.id);
    record.unobserveMedia?.();
    const cleanup = record.lifecycle.dispose(reason);
    record.slot.remove();
    // 生命周期释放走独立 RPC，不能被刚刚中止的业务 signal 一起取消。
    let release = Promise.resolve();
    if (record.generation && record.manifest.capabilities.includes("rpc")) {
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
    for (const manifest of manifests) {
      if (!config.enabled || !config.cards[manifest.id].enabled) continue;
      const record = records.get(manifest.id);
      if (!record) { if (modules.has(manifest.id)) createRecord(manifest); }
      else if (JSON.stringify(record.settings) !== JSON.stringify(config.cards[manifest.id].settings)) {
        record.settings = config.cards[manifest.id].settings;
        record.lifecycle.update(record.settings).catch((error) => report(error, { cardId: manifest.id }));
      }
    }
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
    const jobs = [...records.values()].map((record) => remove(record, "unmounted"));
    adapter.dispose();
    threads?.dispose();
    attention?.dispose();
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
      adapter: adapter.getDiagnostics(), shell: shell.diagnostics(), rpc: rpcClient.diagnostics(), attention: attention?.diagnostics() ?? null,
      cards: Object.fromEntries([...records].map(([id, record]) => [id, record.lifecycle.diagnostics()])), errors: [...failures] })
  };
}
