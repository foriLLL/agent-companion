// Paseo 桌面 / 网页端的页面级全局右侧抽屉：挂在 document.body 下自己的 Shadow DOM 里，不归属任何工作区，
// 切换工作区、进入设置页都不卸载（红果 / Emby 不断播）。外壳与卡片全部复用原版 Codex Companion：
//   - card-shell（可折叠吸顶标题条、摘要、刷新动作、滚动接力）+ attention-layer（播放中提醒、暂停与「去处理」）；
//   - 四张原版卡片 renderer（额度、任务看板、红果、Emby），数据经插件提供的数据源（sources）喂入。
//
// 与宿主的边界（AGENTS.md「宿主适配」）：
//   - 自有界面不依赖宿主：抽屉、呼出条都在自己的 ShadowRoot 里，宿主结构全变了也照样能开；
//   - 让位只在 #root 上增删 data-companion-room 属性 + 自有 <style>，写入后同步读回位置（probeRoom），
//     没生效就撤销并降级为浮层；不改写原生 style / class；
//   - 层级在宿主 #overlay-root（Paseo 0.19 的菜单 / Popover / Modal / Command Center 全部 portal 到这里，fixed + z-index 1）
//     之下：抽屉 z-index 1 且在 DOM 里排在 #overlay-root 之前，任何宿主浮层都盖在抽屉上面；
//   - 卡片的 overlay 能力（createOverlayLayer）同样放在抽屉旁边、#overlay-root 之前（topLayer 为 false），
//     任务看板的 Trace 悬停浮层因此不用 popover 顶层，fixed 定位在抽屉自己的层级里，不被抽屉裁切，也不盖住宿主弹窗。
//
// 依赖全部注入（cards / createShell / createAttentionLayer / createMediaRpc / sources），Node 里可以用替身测试。
import { mountCardInRoot } from "../card-host.mjs";
import { drawerThemeVariables, fallbackThemeColors, isDarkColor, parseColor } from "../theme.mjs";
import {
  DRAWER_HOST_ID,
  DRAWER_Z_INDEX,
  OVERLAY_TOP,
  ROOM_ATTR,
  ROOM_STYLE_ID,
  canInset,
  clampDrawerWidth,
  moveCard,
  orderCards,
  prefixedStorage,
  readDrawerPrefs,
  roomApplied,
  roomCss,
  writeDrawerPrefs
} from "./layout.mjs";

const COLLAPSE_KEY = "agent-companion.shell.collapsed";
/** 默认收起 Emby：避免一打开抽屉就同时起两个重媒体会话。 */
const DEFAULT_COLLAPSED = ["emby"];
/**
 * 任务看板卡片自身的提醒全部关闭：审批与完成提醒只由插件后台 companion.attention 一路推送，避免重复。
 * autoAdd 跟随插件设置 tasksAutoAdd（默认开：自动显示活跃会话），只影响卡片空态文案；看板内容由数据源按同一设置筛选。
 */
export const TASKS_CARD_SETTINGS = Object.freeze({ alertAttention: "off", alertDone: "off", switcher: false, switcherAll: false, autoAdd: true });

/** 插件设置 → 任务卡片设置。 */
export function tasksCardSettings(values) {
  const autoAdd = values?.tasksAutoAdd !== false;
  return autoAdd === TASKS_CARD_SETTINGS.autoAdd ? TASKS_CARD_SETTINGS : Object.freeze({ ...TASKS_CARD_SETTINGS, autoAdd });
}
const THEME_POLL_MS = 3000;
/** Paseo 0.19 把所有锚定菜单、Popover、Modal、Command Center portal 到这里（position:fixed; z-index:1）。 */
const OVERLAY_ROOT_ID = "overlay-root";

const BRAND_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1.4"/><rect x="2.25" y="9" width="4.75" height="4.75" rx="1.4"/><rect x="9" y="9" width="4.75" height="4.75" rx="1.4"/><path d="M11.4 1.9c.2 1.55.8 2.15 2.35 2.35-1.55.2-2.15.8-2.35 2.35-.2-1.55-.8-2.15-2.35-2.35 1.55-.2 2.15-.8 2.35-2.35Z"/></svg>';
const GEAR_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 5h5.25m3.5 0h2.25M2.5 11h2.25m3.5 0h5.25"/><circle cx="9.5" cy="5" r="1.75"/><circle cx="6.5" cy="11" r="1.75"/></svg>';
const CLOSE_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg>';

const CHROME_STYLE = `
  :host{all:initial}
  *{box-sizing:border-box}
  .panel{position:fixed;top:0;right:0;bottom:0;width:var(--drawer-w,380px);display:flex;flex-direction:column;min-width:0;
    background:var(--cc-drawer-bg,var(--cc-card-bg,Canvas));color:var(--cc-card-fg,CanvasText);
    border-left:1px solid var(--cc-drawer-border,var(--cc-card-border,rgba(0,0,0,.1)));
    font:13px/1.4 var(--cc-card-font,-apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif);
    -webkit-font-smoothing:antialiased;letter-spacing:-.006em;pointer-events:auto}
  .panel:not([data-open]){display:none}
  .panel[data-mode=overlay]{top:${OVERLAY_TOP}px;border-top:1px solid var(--cc-drawer-border,rgba(0,0,0,.1));border-top-left-radius:12px;
    box-shadow:var(--cc-drawer-shadow,-14px 0 32px rgba(15,23,42,.14));overflow:hidden}
  .bar{flex:none;display:flex;align-items:center;gap:2px;height:40px;padding:0 6px 0 14px;user-select:none;-webkit-user-select:none;
    -webkit-app-region:drag}
  .panel[data-mode=overlay] .bar{-webkit-app-region:no-drag}
  .brand{display:inline-flex;align-items:center;gap:7px;min-width:0;margin-right:auto;font-size:12.5px;font-weight:600;white-space:nowrap}
  .brand svg{flex:none;width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.2;stroke-linecap:round;stroke-linejoin:round;opacity:.8}
  .icon-btn{flex:none;display:grid;place-items:center;width:26px;height:26px;padding:0;border:0;border-radius:7px;cursor:pointer;
    background:transparent;color:var(--cc-card-fg-muted,color-mix(in srgb,currentColor 55%,transparent));-webkit-app-region:no-drag;
    transition:background-color .14s,color .14s}
  .icon-btn:hover{background:var(--cc-card-hover,color-mix(in srgb,currentColor 7%,transparent));color:var(--cc-card-fg,currentColor)}
  .icon-btn:focus-visible{outline:2px solid var(--cc-card-focus,#3a83f7);outline-offset:1px}
  .icon-btn[hidden]{display:none}
  .icon-btn svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.2;stroke-linecap:round;stroke-linejoin:round}
  .scroller{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;padding:2px 10px 16px;scrollbar-gutter:stable}
  .empty{margin:24px 8px;font-size:12px;line-height:1.6;text-align:center;color:var(--cc-card-fg-muted,inherit)}
  .empty[hidden]{display:none}
  .resize{position:absolute;left:-3px;top:0;bottom:0;width:7px;cursor:col-resize;z-index:5;-webkit-app-region:no-drag;touch-action:none}
  .resize::after{content:"";position:absolute;left:3px;top:0;bottom:0;width:1px;background:transparent;transition:background-color .15s}
  .resize:hover::after,.resize[data-active]::after{background:var(--cc-card-focus,#3a83f7)}
  .edge{position:fixed;right:0;top:50%;width:14px;height:96px;margin-top:-48px;padding:0;border:0;background:transparent;cursor:pointer;
    opacity:0;transition:opacity .16s ease;pointer-events:auto;-webkit-app-region:no-drag}
  .edge::before{content:"";position:absolute;right:3px;top:8px;bottom:8px;width:4px;border-radius:4px;
    background:color-mix(in srgb,var(--cc-card-fg,#888) 42%,transparent)}
  .edge:hover,.edge:focus-visible{opacity:1}
  .edge:focus-visible{outline:none}
  .edge[hidden]{display:none}
  @media (prefers-reduced-motion:reduce){.edge,.icon-btn,.resize::after{transition:none}}
`;

// 写进外壳 ShadowRoot 的补充样式：拖拽排序的抓手与落点提示（只作用于本抽屉里的卡片槽位）。
const SHELL_EXTRA_STYLE = `
  .slot-head[draggable="true"]{cursor:grab}
  .slot[data-dragging]{opacity:.55}
  .slot[data-drop="before"]{box-shadow:0 -2px 0 0 var(--cc-card-focus,#3a83f7),var(--cc-card-shadow,none)}
  .slot[data-drop="after"]{box-shadow:0 2px 0 0 var(--cc-card-focus,#3a83f7),var(--cc-card-shadow,none)}
  .media-wait{display:flex;align-items:center;justify-content:center;min-height:120px;font-size:12px;color:var(--cc-card-fg-muted,inherit)}
`;

function createTargetId(random = Math.random, now = Date.now) {
  let suffix = "";
  while (suffix.length < 16) suffix += Math.floor(random() * 36 ** 4).toString(36).padStart(4, "0");
  return `d${now().toString(36)}${suffix.slice(0, 16)}`;
}

/**
 * options:
 *   document, storage（localStorage）, locale（"zh-CN" | "en"，或返回它的函数：每次挂卡片时取当前语言）
 *   cards: [{ id, manifest, mount, media? }]；createShell / createAttentionLayer：原版外壳与提醒层；
 *   createOverlayLayer（可选）：原版 overlay-layer，声明了 overlay 能力的卡片（任务看板）挂载时各开一层，卸载时由卡片 effects 回收；
 *   createMediaRpc({ cardId, transport, signal })：媒体卡片的 rpc（二进制 / 清理方法通道）
 *   sources（可用 setSources 换成另一个 host 的数据源）:
 *     usage({ force }) → Promise<额度卡片数据>
 *     tasks: { acquire() → { rpc, threads }, release() }（任务卡片挂载时取、卸载时还；也接受直接的 { rpc, threads }）
 *     media: { connect(card, targetId, { ready(session), error(err) }) → stop,
 *              call({ card, targetId, operation, params, binary, signal }) → Promise, release(card, targetId) → Promise }
 *     focusAgent(agentId)：提醒里的「去处理」
 *   settings：插件设置（usage / tasks / hongguo / emby 开关）。不传时在首份设置到达（setSettings）之前只恢复抽屉外框，不挂任何卡片。
 *   theme：Paseo theme.colors；openSettings()：齿轮；onError(error)
 */
export function createCompanionDrawer(options = {}) {
  const doc = options.document ?? globalThis.document;
  const win = doc.defaultView ?? globalThis;
  const localeOf = () => {
    let value = options.locale;
    if (typeof value === "function") { try { value = value(); } catch { value = null; } }
    return value === "en" ? "en" : "zh-CN";
  };
  // 外框文案在创建时定语言；卡片每次挂载都取当前语言（重新展开即换成新语言）。
  const chromeLocale = localeOf();
  const t = (zh, en) => (chromeLocale === "en" ? en : zh);
  let sources = options.sources ?? {};
  const report = (error) => { try { options.onError?.(error); } catch {} };
  const store = prefixedStorage(options.storage ?? win.localStorage);
  if (store.getItem(COLLAPSE_KEY) === null) store.setItem(COLLAPSE_KEY, JSON.stringify(DEFAULT_COLLAPSED));
  const prefs = readDrawerPrefs(store);
  const cards = (options.cards ?? []).filter((card) => card?.id && card.manifest && typeof card.mount === "function");
  let order = orderCards(cards.map((card) => card.id), prefs.order);
  // 用户选的宽度（只在拖拽 / setWidth 时变）与当前窗口下实际使用的宽度分开：窗口变窄只钳位后者。
  let prefWidth = clampDrawerWidth(prefs.width, Number.POSITIVE_INFINITY);
  let width = clampDrawerWidth(prefWidth, win.innerWidth);
  let isOpen = false;
  let mode = "overlay";
  let roomFallback = null;
  let headerPresent = false;
  let explicitTheme = options.theme ?? null;
  let appliedTheme = null;
  let settingsReady = options.settings !== undefined && options.settings !== null;
  let settings = { usage: true, tasks: true, hongguo: true, emby: true, ...(options.settings ?? {}) };
  let disposed = false;
  let disposing = null;
  let layoutFrame = null;
  let overlayFrame = null;
  let themeTimer = null;
  let hostOverlay = false;
  let workspaceId = null;
  let dragging = null;
  const cleanups = [];
  const listen = (target, type, handler, opts) => {
    target?.addEventListener?.(type, handler, opts);
    cleanups.push(() => target?.removeEventListener?.(type, handler, opts));
  };
  // 所有进行中的卸载 / 释放（含折叠、关抽屉、换 host 时发起的）：dispose 等它们全部结束。
  const inflight = new Set();
  const track = (promise) => {
    inflight.add(promise);
    const done = () => inflight.delete(promise);
    promise.then(done, done);
    return promise;
  };

  // ---------- DOM ----------
  const host = doc.createElement("div");
  host.id = DRAWER_HOST_ID;
  host.setAttribute("data-agent-companion-drawer", "");
  // 宿主节点本身不占位、不接收指针：面板与呼出条各自 position:fixed。
  host.style.cssText = `all:initial;display:block;position:fixed;top:0;right:0;width:0;height:0;z-index:${DRAWER_Z_INDEX};color-scheme:light dark`;
  const shadow = host.attachShadow({ mode: "open" });
  const chromeStyle = doc.createElement("style");
  chromeStyle.textContent = CHROME_STYLE;
  const panel = doc.createElement("aside");
  panel.className = "panel";
  panel.setAttribute("aria-label", t("Companion 伴侣抽屉", "Companion drawer"));
  const resize = doc.createElement("div");
  resize.className = "resize";
  resize.setAttribute("role", "separator");
  resize.setAttribute("aria-orientation", "vertical");
  resize.setAttribute("aria-label", t("拖动调整抽屉宽度", "Drag to resize"));
  const bar = doc.createElement("header");
  bar.className = "bar";
  const brand = doc.createElement("span");
  brand.className = "brand";
  brand.innerHTML = `${BRAND_SVG}<span>Companion</span>`;
  const gear = doc.createElement("button");
  gear.type = "button";
  gear.className = "icon-btn";
  gear.dataset.action = "settings";
  gear.title = t("Companion 设置", "Companion Settings");
  gear.setAttribute("aria-label", gear.title);
  gear.innerHTML = GEAR_SVG;
  gear.hidden = typeof options.openSettings !== "function";
  const closeButton = doc.createElement("button");
  closeButton.type = "button";
  closeButton.className = "icon-btn";
  closeButton.dataset.action = "close";
  closeButton.title = t("收起抽屉", "Close drawer");
  closeButton.setAttribute("aria-label", closeButton.title);
  closeButton.innerHTML = CLOSE_SVG;
  bar.append(brand, gear, closeButton);
  const scroller = doc.createElement("div");
  scroller.className = "scroller";
  // 外壳的滚轮接力（scroll-handoff）只认带平台标记的外层容器。
  scroller.setAttribute("data-agent-companion-scroller", "");
  const empty = doc.createElement("p");
  empty.className = "empty";
  empty.hidden = true;
  panel.append(resize, bar, scroller);
  const edge = doc.createElement("button");
  edge.type = "button";
  edge.className = "edge";
  edge.title = t("打开 Companion 伴侣抽屉", "Open Companion drawer");
  edge.setAttribute("aria-label", edge.title);
  edge.hidden = true;
  shadow.append(chromeStyle, panel, edge);

  // ---------- 外壳与提醒层 ----------
  const states = new Map();
  const entryOf = (state) => state.entry;
  const isCollapsed = (state) => Boolean(entryOf(state)?.collapsed);
  const isEnabled = (state) => settingsReady && state.enabled;
  const shell = options.createShell({
    document: doc,
    hostId: "agent-companion-drawer-shell",
    storage: store,
    locale: chromeLocale,
    onCollapse: (id) => { if (!disposed) syncCard(states.get(id)); }
  });
  const shellExtra = doc.createElement("style");
  shellExtra.textContent = SHELL_EXTRA_STYLE;
  shell.root.append(shellExtra);
  scroller.append(shell.host, empty);
  // 提醒层的主题变量从抽屉宿主镜像（宿主上写的就是 --cc-* 变量）。
  const layer = options.createAttentionLayer({ document: doc, source: host, onError: report, locale: chromeLocale });
  const alerts = layer.forCard("companion");

  for (const card of cards) {
    const state = { id: card.id, card, entry: null, handle: null, lease: null, media: null, teardown: null, resync: false, enabled: settings[card.id] !== false };
    state.entry = shell.add(card.manifest, () => retry(state));
    states.set(card.id, state);
    wireDrag(state);
  }
  shell.reorder(order);
  placeHost();

  // ---------- 卸载串行化 ----------
  // 同一张卡片的根节点上，上一代实例的异步 dispose 结束（它最后会清空根节点）之前不挂下一代，
  // 否则旧实例会把新播放器清掉。
  function teardown(state, handle) {
    if (!handle) return state.teardown ?? Promise.resolve();
    const previous = state.teardown ?? Promise.resolve();
    const current = previous.then(() => handle.dispose()).catch(report);
    state.teardown = current;
    track(current);
    current.then(() => { if (state.teardown === current) state.teardown = null; });
    return current;
  }
  /** 上一代卸载完成后重新按当前状态同步这张卡片（只排一次）。 */
  function resyncAfterTeardown(state) {
    if (state.resync || !state.teardown) return;
    state.resync = true;
    state.teardown.then(() => {
      state.resync = false;
      if (!disposed) syncCard(state);
    });
  }

  // ---------- 卡片挂载 ----------
  function cardRpc(state, taskSource) {
    if (state.id === "usage") {
      const usage = sources.usage;
      return (method, params) => (method === "status" && typeof usage === "function"
        ? usage({ force: params?.force === true })
        : Promise.reject(Object.assign(new Error(`不支持的方法：${method}`), { code: "RPC_UNKNOWN_METHOD" })));
    }
    if (state.id === "tasks") return taskSource?.rpc;
    return null;
  }

  /**
   * 声明了 overlay 能力的卡片：给一层原版浮层，宿主节点放在抽屉之后、#overlay-root 之前（同为 z-index 1，
   * DOM 顺序在后的在上面），所以盖在抽屉上、在宿主的弹窗 / 命令面板 / 下拉菜单之下。卡片卸载时随卡片 effects 移除。
   */
  function overlayFor(state) {
    if (typeof options.createOverlayLayer !== "function") return null;
    if (!state.card.manifest.capabilities?.includes?.("overlay")) return null;
    return (effects) => options.createOverlayLayer({
      document: doc,
      cardId: state.id,
      effects,
      source: host,
      zIndex: DRAWER_Z_INDEX,
      place: (node) => {
        if (host.parentNode) host.parentNode.insertBefore(node, host.nextSibling);
        else doc.body?.append?.(node);
      }
    });
  }

  /** 任务数据源按需取用：卡片挂载时 acquire（开始订阅），卸载时 release（结束订阅）。 */
  function acquireTasks() {
    const source = sources.tasks;
    if (!source) return { source: null, release: null };
    if (typeof source.acquire !== "function") return { source, release: null };
    const lease = source.acquire();
    let released = false;
    return { source: lease, release: () => { if (!released) { released = true; source.release?.(); } } };
  }

  function mountPlain(state) {
    if (state.handle || !isEnabled(state)) return;
    if (state.teardown) { resyncAfterTeardown(state); return; }
    const entry = entryOf(state);
    let lease = null;
    try {
      entry.clearError();
      if (state.id === "tasks") lease = acquireTasks();
      state.handle = mountCardInRoot(entry.root, {
        definition: state.card,
        locale: localeOf(),
        storage: options.storage ?? win.localStorage,
        rpc: cardRpc(state, lease?.source),
        visible: isOpen && !isCollapsed(state),
        requestOpen: () => api.open(),
        onHeader: (header) => entry.setHeader(header),
        onError: report,
        ...(state.id === "tasks"
          ? { settings: tasksCardSettings(settings), threads: lease?.source?.threads, attention: (effects) => layer.forCard("tasks", effects) }
          : {}),
        ...(overlayFor(state) ? { overlay: overlayFor(state) } : {})
      });
      state.lease = lease?.release ?? null;
      state.unobserve = layer.observe(entry.root);
    } catch (error) {
      state.handle = null;
      try { lease?.release?.(); } catch {}
      entry.showError(error);
      report(error);
    }
  }

  function unmountPlain(state) {
    const handle = state.handle;
    const lease = state.lease;
    state.handle = null;
    state.lease = null;
    state.unobserve?.();
    state.unobserve = null;
    if (!handle) {
      try { lease?.(); } catch (error) { report(error); }
      return state.teardown ?? Promise.resolve();
    }
    return track(teardown(state, handle).then(() => { try { lease?.(); } catch (error) { report(error); } }));
  }

  function waitingText(root, text) {
    const box = doc.createElement("div");
    box.className = "media-wait";
    box.textContent = text;
    root.replaceChildren?.(box);
  }

  function startMedia(state) {
    if (state.media || !sources.media) return;
    if (state.teardown) { resyncAfterTeardown(state); return; }
    const entry = entryOf(state);
    // 会话归属当时的数据源（host）：之后换了 host，释放仍发给原来的 host。
    const source = sources.media;
    const media = { targetId: createTargetId(), source, session: null, handle: null, stop: null, unobserve: null, gen: 0 };
    state.media = media;
    entry.clearError();
    waitingText(entry.root, t("正在连接…", "Connecting…"));
    const ready = (session) => {
      if (state.media !== media || disposed) return;
      // 宽限期内重连是同一个 session：卡片继续播放；会话被回收后重建会换新值，重挂卡片。
      if (media.session === session) return;
      media.session = session;
      remountMedia(state, media);
    };
    const failed = (error) => {
      if (state.media !== media || disposed) return;
      void stopMedia(state);
      entry.showError(error);
      report(error);
    };
    try {
      media.stop = source.connect(state.id, media.targetId, { ready, error: failed });
    } catch (error) {
      failed(error);
    }
  }

  function remountMedia(state, media) {
    const entry = entryOf(state);
    const previous = media.handle;
    media.handle = null;
    media.unobserve?.();
    media.unobserve = null;
    const generation = ++media.gen;
    const mount = () => {
      if (state.media !== media || media.gen !== generation || disposed) return;
      try {
        media.handle = mountCardInRoot(entry.root, {
          definition: state.card,
          locale: localeOf(),
          storage: options.storage ?? win.localStorage,
          createRpc: (signal) => options.createMediaRpc({
            cardId: state.id,
            signal,
            transport: ({ operation, params, binary, signal: requestSignal }) =>
              media.source.call({ card: state.id, targetId: media.targetId, operation, params, binary, signal: requestSignal })
          }),
          onHeader: (header) => entry.setHeader(header),
          confirmAction: (request) => Promise.resolve(Boolean(win.confirm?.([request?.title, request?.message].filter(Boolean).join("\n\n")))),
          onError: report
        });
        media.unobserve = layer.observe(entry.root);
      } catch (error) {
        entry.showError(error);
        report(error);
      }
    };
    // 旧一代播放器先卸载完（它最后清空根节点），再按代次复核后挂新的。
    if (previous) teardown(state, previous);
    if (state.teardown) state.teardown.then(mount);
    else mount();
  }

  /** 收起卡片、关闭抽屉、设置里关掉、换 host 或卸载：卸载播放器（发出 playback.stop），media.release，结束订阅。 */
  function stopMedia(state) {
    const media = state.media;
    if (!media) return state.teardown ?? Promise.resolve();
    state.media = null;
    media.gen += 1;
    media.unobserve?.();
    media.unobserve = null;
    const handle = media.handle;
    media.handle = null;
    return track(teardown(state, handle).then(async () => {
      try { await media.source?.release?.(state.id, media.targetId); } catch (error) { report(error); }
      try { media.stop?.(); } catch (error) { report(error); }
    }));
  }

  /** 一张卡片该处于的状态：媒体卡片只在抽屉开着、启用且展开时挂载；额度 / 任务首次打开后常驻，关闭时只标为不可见。 */
  function syncCard(state) {
    if (!state || disposed) return;
    const entry = entryOf(state);
    const enabled = isEnabled(state);
    entry.outer.hidden = !enabled;
    if (state.card.media) {
      if (enabled && isOpen && !isCollapsed(state)) startMedia(state);
      else void stopMedia(state);
      return;
    }
    if (!enabled) { void unmountPlain(state); return; }
    if (isOpen) mountPlain(state);
    state.handle?.setVisible(isOpen && !isCollapsed(state));
  }

  function syncAll() {
    for (const state of states.values()) syncCard(state);
    const enabledCount = [...states.values()].filter((state) => isEnabled(state)).length;
    empty.textContent = settingsReady
      ? t("所有卡片都已在 Agent Companion 设置里关闭", "All cards are turned off in Agent Companion settings")
      : t("正在读取 Agent Companion 设置…", "Loading Agent Companion settings…");
    empty.hidden = settingsReady && enabledCount > 0;
    shell.setEmptyState?.({ enabled: enabledCount > 0, count: enabledCount });
    syncEdge();
  }

  function retry(state) {
    const settle = state.card.media ? stopMedia(state) : unmountPlain(state);
    void settle.then(() => syncCard(state));
  }

  // ---------- 拖拽排序 ----------
  function wireDrag(state) {
    const outer = entryOf(state)?.outer;
    const head = outer?.querySelector?.(".slot-head");
    if (!outer || !head) return;
    head.setAttribute("draggable", "true");
    head.addEventListener("dragstart", (event) => {
      dragging = state.id;
      outer.dataset.dragging = "";
      try {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", state.id);
      } catch {}
    });
    head.addEventListener("dragend", () => clearDrag());
    outer.addEventListener("dragover", (event) => {
      if (!dragging || dragging === state.id) return;
      event.preventDefault();
      const rect = outer.getBoundingClientRect();
      outer.dataset.drop = event.clientY > rect.top + rect.height / 2 ? "after" : "before";
    });
    outer.addEventListener("dragleave", () => { delete outer.dataset.drop; });
    outer.addEventListener("drop", (event) => {
      if (!dragging || dragging === state.id) return;
      event.preventDefault();
      const after = outer.dataset.drop === "after";
      applyOrder(moveCard(order, dragging, state.id, after));
      clearDrag();
    });
  }
  function clearDrag() {
    dragging = null;
    for (const state of states.values()) {
      const outer = entryOf(state)?.outer;
      if (!outer) continue;
      delete outer.dataset.dragging;
      delete outer.dataset.drop;
    }
  }
  function applyOrder(next) {
    order = next;
    shell.reorder(order);
    persist();
  }

  // ---------- 主题 ----------
  const solid = (value) => (value && parseColor(value) ? value : null);
  const backgroundOf = (node) => solid(win.getComputedStyle?.(node)?.backgroundColor);
  /**
   * 没有顶栏推送时的兜底采样，按可信度：宿主主题变量（Unistyles 写在 :root 上）→ #root 里应用自己的可见表面 →
   * body（index.html 按系统偏好给的底色，可能与应用主题不一致）→ 由调用方再退到 prefers-color-scheme。
   */
  function sampleBackground() {
    const rootStyle = win.getComputedStyle?.(doc.documentElement);
    for (const name of ["--colors-surface0", "--colors-background"]) {
      const value = solid(rootStyle?.getPropertyValue?.(name)?.trim());
      if (value) return value;
    }
    let level = [doc.getElementById?.("root")].filter(Boolean);
    for (let depth = 0; depth < 4 && level.length; depth += 1) {
      const next = [];
      for (const node of level) {
        const color = backgroundOf(node);
        if (color) return color;
        next.push(...[...(node.children ?? [])].slice(0, 6));
      }
      level = next;
    }
    return doc.body ? backgroundOf(doc.body) : null;
  }
  function fallbackColors() {
    return fallbackThemeColors({ background: sampleBackground(), prefersDark: Boolean(win.matchMedia?.("(prefers-color-scheme: dark)")?.matches) });
  }
  function applyTheme(colors) {
    appliedTheme = colors;
    for (const [name, value] of Object.entries(drawerThemeVariables(colors ?? {}))) host.style.setProperty(name, value);
  }
  /** 没有顶栏组件推送主题（设置页等）时：显式主题与页面实际亮暗一致就沿用，否则改用采样兜底。 */
  function refreshTheme() {
    if (disposed) return;
    if (headerPresent && explicitTheme) {
      if (appliedTheme !== explicitTheme) applyTheme(explicitTheme);
      return;
    }
    const fallback = fallbackColors();
    if (explicitTheme && isDarkColor(explicitTheme.surface0) === isDarkColor(fallback.surface0)) {
      if (appliedTheme !== explicitTheme) applyTheme(explicitTheme);
      return;
    }
    if (!appliedTheme || appliedTheme === explicitTheme || isDarkColor(appliedTheme.surface0) !== isDarkColor(fallback.surface0)) applyTheme(fallback);
  }
  function syncThemeWatch() {
    const need = !headerPresent && !disposed;
    if (need && themeTimer === null) themeTimer = win.setInterval?.(refreshTheme, THEME_POLL_MS) ?? null;
    else if (!need && themeTimer !== null) { win.clearInterval?.(themeTimer); themeTimer = null; }
  }
  const scheme = win.matchMedia?.("(prefers-color-scheme: dark)");
  listen(scheme, "change", refreshTheme);

  // ---------- 层级：排在宿主 #overlay-root 之前 ----------
  function overlayRoot() {
    const node = doc.getElementById?.(OVERLAY_ROOT_ID);
    return node && node.parentNode === doc.body ? node : null;
  }
  /** 抽屉与 #overlay-root 同为 z-index 1，DOM 顺序在前的在下面：保证抽屉在它之前。 */
  function placeHost() {
    if (disposed || !doc.body) return;
    const overlay = overlayRoot();
    if (!overlay) {
      if (host.parentNode !== doc.body) doc.body.append(host);
      return;
    }
    for (let node = host.parentNode === doc.body ? host.nextSibling : null; node; node = node.nextSibling) {
      if (node === overlay) return;
    }
    // 只有顺序不对时才移动（移动会让正在播放的视频暂停；宿主正常只会把 #overlay-root 追加在后面）。
    doc.body.insertBefore(host, overlay);
  }

  // ---------- 布局：宽屏让位 / 窄屏浮层 ----------
  let roomStyle = null;
  let roomTarget = null;
  function clearRoom() {
    roomTarget?.removeAttribute?.(ROOM_ATTR);
    doc.getElementById?.("root")?.removeAttribute?.(ROOM_ATTR);
    roomTarget = null;
  }
  /** 写入让位样式后同步读回 #root 的位置；没有真的收缩就撤销，交给浮层模式。 */
  function probeRoom() {
    const root = doc.getElementById?.("root");
    if (!root) { roomFallback = "no-root"; return false; }
    if (!roomStyle) {
      roomStyle = doc.createElement("style");
      roomStyle.id = ROOM_STYLE_ID;
      (doc.head ?? doc.documentElement).append(roomStyle);
    }
    roomStyle.textContent = roomCss(width);
    root.setAttribute(ROOM_ATTR, "inset");
    roomTarget = root;
    let rect = null;
    try { rect = root.getBoundingClientRect(); } catch {}
    if (roomApplied(rect, win.innerWidth, width)) { roomFallback = null; return true; }
    clearRoom();
    roomFallback = "probe-failed";
    return false;
  }
  function applyLayout() {
    if (disposed) return;
    layoutFrame = null;
    width = clampDrawerWidth(prefWidth, win.innerWidth);
    panel.style.setProperty("--drawer-w", `${Math.min(width, Math.max(0, win.innerWidth || width))}px`);
    let next = "overlay";
    if (isOpen && canInset(win.innerWidth, width)) next = probeRoom() ? "inset" : "overlay";
    else {
      clearRoom();
      if (isOpen) roomFallback = "narrow";
    }
    mode = next;
    panel.dataset.mode = mode;
    if (isOpen) panel.dataset.open = ""; else delete panel.dataset.open;
    syncHostOverlay();
    syncEdge();
  }
  function scheduleLayout() {
    if (layoutFrame !== null || disposed) return;
    const raf = win.requestAnimationFrame;
    layoutFrame = typeof raf === "function" ? raf.call(win, applyLayout) : win.setTimeout(applyLayout, 16);
  }
  function syncEdge() {
    const anyEnabled = !settingsReady || [...states.values()].some((state) => isEnabled(state));
    edge.hidden = isOpen || headerPresent || !anyEnabled;
  }
  listen(win, "resize", scheduleLayout);

  // 宿主浮层：#overlay-root 里可见、可交互的菜单 / Popover / Modal / Command Center，或 body 下 z-index ≥ 1000 的可见层
  // （react-native-web Modal 的 portal）。它们本来就盖在抽屉之上；这里只用来决定 Esc 归谁。
  function visibleBox(node) {
    const style = win.getComputedStyle?.(node);
    if (!style || style.display === "none" || style.visibility === "hidden" || style.pointerEvents === "none" || style.opacity === "0") return false;
    const rect = node.getBoundingClientRect?.();
    return Boolean(rect && rect.width > 0 && rect.height > 0);
  }
  function hostOverlayVisible() {
    const overlay = overlayRoot();
    if (overlay) {
      let seen = 0;
      for (const node of overlay.querySelectorAll?.("*") ?? []) {
        if ((seen += 1) > 400) break;
        if (visibleBox(node)) return true;
      }
    }
    for (const node of [...(doc.body?.children ?? [])]) {
      if (node === host || node === overlay || node.id === "root" || /^(SCRIPT|STYLE|LINK|TEMPLATE)$/.test(node.tagName ?? "")) continue;
      const style = win.getComputedStyle?.(node);
      if (!style || style.display === "none" || style.visibility === "hidden") continue;
      const z = Number.parseInt(style.zIndex, 10);
      if (!Number.isFinite(z) || z < 1000) continue;
      const rect = node.getBoundingClientRect?.();
      if (rect && rect.width > 0 && rect.height > 0) return true;
    }
    return false;
  }
  function syncHostOverlay() {
    overlayFrame = null;
    hostOverlay = isOpen && hostOverlayVisible();
  }
  function scheduleOverlaySync() {
    if (overlayFrame !== null || disposed) return;
    const raf = win.requestAnimationFrame;
    overlayFrame = typeof raf === "function" ? raf.call(win, syncHostOverlay) : win.setTimeout(syncHostOverlay, 16);
  }
  let watchedOverlay = null;
  let overlayObserver = null;
  function watchOverlay() {
    const overlay = overlayRoot();
    if (overlay === watchedOverlay) return;
    overlayObserver?.disconnect();
    overlayObserver = null;
    watchedOverlay = overlay;
    if (!overlay || typeof win.MutationObserver !== "function") return;
    overlayObserver = new win.MutationObserver(scheduleOverlaySync);
    overlayObserver.observe(overlay, { childList: true, subtree: true });
  }
  if (typeof win.MutationObserver === "function" && doc.body) {
    const observer = new win.MutationObserver(() => {
      placeHost();
      watchOverlay();
      scheduleOverlaySync();
    });
    observer.observe(doc.body, { childList: true });
    cleanups.push(() => observer.disconnect(), () => { overlayObserver?.disconnect(); overlayObserver = null; });
  }
  watchOverlay();

  // Esc：只在浮层模式下收起。按下的那一刻（window 捕获阶段，早于宿主任何监听）宿主有浮层开着、或事件已被处理，
  // 这次 Esc 就归宿主（关它自己的菜单 / 弹窗），一次 Esc 只关最上层。
  let escForHost = false;
  listen(win, "keydown", (event) => {
    if (event.key === "Escape") escForHost = Boolean(event.defaultPrevented) || hostOverlayVisible();
  }, true);
  listen(win, "keydown", (event) => {
    if (event.key !== "Escape") return;
    const forHost = escForHost || event.defaultPrevented;
    escForHost = false;
    if (forHost || !isOpen || mode !== "overlay") return;
    api.close();
  });

  // ---------- 拖拽调宽 ----------
  let resizing = null;
  listen(resize, "pointerdown", (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    event.preventDefault?.();
    resizing = event.pointerId ?? true;
    resize.dataset.active = "";
    try { resize.setPointerCapture?.(event.pointerId); } catch {}
  });
  listen(resize, "pointermove", (event) => {
    if (resizing === null) return;
    api.setWidth(win.innerWidth - event.clientX, { persist: false });
  });
  const endResize = (event) => {
    if (resizing === null) return;
    resizing = null;
    delete resize.dataset.active;
    try { resize.releasePointerCapture?.(event?.pointerId); } catch {}
    persist();
  };
  listen(resize, "pointerup", endResize);
  listen(resize, "pointercancel", endResize);

  listen(closeButton, "click", () => api.close());
  listen(gear, "click", () => { try { options.openSettings?.(); } catch (error) { report(error); } });
  listen(edge, "click", () => api.open());

  function applySettings(values) {
    const before = tasksCardSettings(settings);
    if (values === null || values === undefined) {
      settingsReady = false;
    } else {
      settingsReady = true;
      settings = { usage: true, tasks: true, hongguo: true, emby: true, ...values };
    }
    for (const state of states.values()) state.enabled = settings[state.id] !== false;
    // 已挂着的任务卡片就地换设置（「自动显示活跃会话」开关），不重挂。
    const after = tasksCardSettings(settings);
    const tasks = states.get("tasks");
    if (after !== before && tasks?.handle) {
      try { tasks.handle.updateSettings?.(after); } catch (error) { report(error); }
    }
  }

  function persist() {
    writeDrawerPrefs(store, { open: isOpen, width: prefWidth, order });
  }

  const api = {
    host,
    open() {
      if (disposed || isOpen) return;
      isOpen = true;
      applyLayout();
      syncAll();
      persist();
    },
    close() {
      if (disposed || !isOpen) return;
      isOpen = false;
      applyLayout();
      syncAll();
      persist();
    },
    toggle() {
      if (isOpen) api.close(); else api.open();
      return isOpen;
    },
    isOpen: () => isOpen,
    /** 顶栏组件推送 Paseo 的实时 theme.colors（亮 / 暗切换时也会推）。 */
    setTheme(colors) {
      if (disposed || !colors) return;
      explicitTheme = colors;
      refreshTheme();
    },
    /** 当前页是否有工作区顶栏按钮：没有时（设置页等）抽屉关着就显示右边缘呼出条，主题改走采样兜底。 */
    setHeaderPresent(present) {
      if (disposed) return;
      headerPresent = Boolean(present);
      syncEdge();
      syncThemeWatch();
      refreshTheme();
    },
    setWorkspace(id) { workspaceId = typeof id === "string" ? id : null; },
    /** 插件设置推送：关掉的卡片立即隐藏并清理（媒体卡片 media.release）。null 表示设置尚未到达：只留外框。 */
    setSettings(values) {
      if (disposed) return;
      applySettings(values);
      syncAll();
    },
    /**
     * 换成另一个 host 的数据源：先卸载全部卡片、释放原 host 的媒体会话与任务订阅，再按新数据源重新挂载。
     * 返回的 Promise 在原 host 的资源全部释放后完成。
     */
    setSources(next, nextSettings) {
      if (disposed) return Promise.resolve();
      const work = [];
      for (const state of states.values()) work.push(stopMedia(state), unmountPlain(state));
      sources = next ?? {};
      // 同时换成新 host 的设置（undefined 表示不变，null 表示尚未到达），避免先按旧 host 的开关挂一遍。
      if (nextSettings !== undefined) applySettings(nextSettings);
      syncAll();
      return Promise.allSettled(work).then(() => undefined);
    },
    /**
     * 插件后台 companion.attention 推来的提醒：只在有媒体播放时显示，pause 级别先暂停再显示「去处理」。
     * focus 是发出提醒的那个 host 的跳转（多 host 时提醒可能来自当前没展示的 host）。
     */
    notify(event, focus) {
      if (disposed || !event?.id) return false;
      const agentId = typeof event.agentId === "string" && event.agentId ? event.agentId : null;
      const go = typeof focus === "function" ? focus : sources.focusAgent;
      const attention = event.kind !== "done";
      try {
        return alerts.notify({
          key: agentId ?? event.id,
          tone: attention ? "attention" : "done",
          title: String(event.title ?? ""),
          text: String(event.body ?? ""),
          pause: event.pause === true,
          sticky: event.kind === "permission" || event.kind === "question",
          action: agentId && typeof go === "function"
            ? { label: t("去处理", "Open"), run: () => { void go(agentId); } }
            : null
        });
      } catch (error) {
        report(error);
        return false;
      }
    },
    /** 用户调宽（拖拽或显式设置）：更新偏好宽度。 */
    setWidth(next, { persist: save = true } = {}) {
      if (disposed) return width;
      prefWidth = clampDrawerWidth(next, win.innerWidth);
      width = prefWidth;
      if (layoutFrame === null) applyLayout(); else scheduleLayout();
      if (save) persist();
      return width;
    },
    diagnostics: () => ({
      open: isOpen,
      mode,
      width,
      prefWidth,
      roomFallback,
      headerPresent,
      hostOverlay,
      settingsReady,
      workspaceId,
      inflight: inflight.size,
      order: [...order],
      cards: Object.fromEntries([...states.values()].map((state) => [state.id, {
        enabled: isEnabled(state),
        collapsed: isCollapsed(state),
        mounted: Boolean(state.handle || state.media?.handle),
        targetId: state.media?.targetId ?? null
      }]))
    }),
    /**
     * 停用 / 热重载 / 卸载：先同步移除全部 DOM、样式、#root 属性与监听，再等所有卸载与 media.release 结束
     * （包括之前折叠 / 关闭时已经发起、还在进行的）。重复调用返回同一个 Promise。
     */
    dispose() {
      if (disposing) return disposing;
      disposed = true;
      isOpen = false;
      for (const frame of [layoutFrame, overlayFrame]) {
        if (frame === null) continue;
        win.cancelAnimationFrame?.(frame);
        win.clearTimeout?.(frame);
      }
      layoutFrame = null;
      overlayFrame = null;
      if (themeTimer !== null) { win.clearInterval?.(themeTimer); themeTimer = null; }
      for (const cleanup of cleanups.splice(0)) { try { cleanup(); } catch {} }
      clearRoom();
      roomStyle?.remove();
      roomStyle = null;
      const work = [];
      for (const state of states.values()) work.push(stopMedia(state), unmountPlain(state));
      try { layer.dispose(); } catch (error) { report(error); }
      try { shell.dispose(); } catch (error) { report(error); }
      host.remove();
      disposing = (async () => {
        await Promise.allSettled(work);
        while (inflight.size) await Promise.allSettled([...inflight]);
      })();
      return disposing;
    }
  };

  refreshTheme();
  syncThemeWatch();
  applyLayout();
  syncAll();
  if (prefs.open) api.open();
  return api;
}
