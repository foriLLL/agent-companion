import { createHlsPlayer, createMediaScope, createMediaUi } from "../../sdk/renderer-media.mjs";
import { createTranslator } from "../../sdk/renderer.mjs";
import { attachPlayback } from "./playback.mjs";
import { cardStyles } from "./styles.mjs";

export const titles = Object.freeze({ en: "Hongguo" });

// 「我的片单」超过这个数时折叠，只列最近打开的几部。
const LIST_COLLAPSED = 3;

// 能直接播放的集数：官网只开放前 accessibleEpisodeCount 集（hongguo.detail 返回），之后的集选了只会报
// EPISODE_NOT_AVAILABLE。选集网格把它们显示为未开放，自动连播也以此为界。没有这个字段时退回 totalEpisodes。
export function playableEpisodeCount(drama) {
  const total = Math.max(0, Math.floor(Number(drama?.totalEpisodes) || 0));
  const accessible = drama?.accessibleEpisodeCount;
  if (typeof accessible !== "number" || !Number.isFinite(accessible) || accessible < 0) return total;
  return Math.floor(accessible);
}

// 播放器倍速归一化：限定在浏览器支持的常用区间（0.25x–4x），异常值回退 1x。
export function normalizePlaybackRate(value) {
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate < 0.25 || rate > 4) return 1;
  return Math.round(rate * 100) / 100;
}

export function mount(ctx) {
  const locale = ctx.locale ?? "zh-CN";
  const t = ctx.t ?? createTranslator(locale);
  const scope = createMediaScope(ctx);
  const { rpc, requestRpc, cancelRpc, listen, unlisten, setTimeout, clearTimeout, requestAnimationFrame, queueMicrotask, createObjectURL, revokeObjectURL, isDisposed } = scope;
  const ui = createMediaUi(scope, { locale });
  const { makeElement, makeToolbarIcon, makeFullscreenButton, rpcError, toRpcError, decodeBase64, responseBytes } = ui;
  // 共享 HLS 播放器（首次播放时才加载、每个页面只加载一次）与宿主声明的媒体传输策略都来自平台的 ctx.media。
  const hlsPlayer = createHlsPlayer(scope, ui, ctx.media);
  const shadow = ctx.root;
  shadow.innerHTML = `<style>${cardStyles}</style><section class="panel hg-panel" data-card="hongguo" aria-label="${t("红果短剧播放器", "Hongguo Player")}"><div class="hg-app" aria-live="polite"></div></section>`;
  const hongguoApp = shadow.querySelector(".hg-app");
  let refreshHongguoImages = () => {};
  let objectUrl = null;
  const releaseObjectUrl = () => {
    if (objectUrl) revokeObjectURL(objectUrl);
    objectUrl = null;
  };
  const playbackStore = ctx.storage?.namespace("playback", {
    version: 1,
    validate: (value) => value !== null && typeof value === "object"
      && Number.isFinite(Number(value.playbackRate))
      && Number(value.playbackRate) >= 0.25
      && Number(value.playbackRate) <= 4
  }) ?? null;
  const loadSavedPlaybackRate = () => {
    try {
      return normalizePlaybackRate(playbackStore?.read({ playbackRate: 1 })?.value?.playbackRate ?? 1);
    } catch {
      return 1;
    }
  };
  const savePlaybackRate = (value) => {
    const next = normalizePlaybackRate(value);
    hongguoState.playbackRate = next;
    try { playbackStore?.update(() => ({ playbackRate: next })); } catch {}
  };
  const hongguoState = {
    view: "loading",
    loadingLabel: t("正在加载短剧内容…", "Loading dramas…"),
    featured: [],
    // 推荐是否成功加载过：在途时被打开选集、搜索等取消后，回到首页要重新加载，不能停在「暂无推荐」。
    homeLoaded: false,
    homeLoading: false,
    homeError: null,
    feedCursor: null,
    feedHasMore: false,
    feedTotal: 0,
    feedLoading: false,
    feedError: null,
    searchQuery: "",
    searchResults: [],
    searchLoading: false,
    searchError: null,
    searchCursor: null,
    searchHasMore: false,
    searchMoreLoading: false,
    searchMoreError: null,
    listItems: [],
    listExpanded: false,
    selectedDrama: null,
    playback: null,
    playbackRoute: "direct",
    playbackRate: loadSavedPlaybackRate(),
    error: null,
    retryAction: null,
    detailReturnView: "home",
    errorReturnView: "home",
    scrollPositions: new Map()
  };
  let hongguoHlsPlayer = null;
  let hongguoPlaybackStopping = false;
  let hongguoFeedRequestId = null;
  let hongguoSearchRequest = null;
  let hongguoDetailRequest = null;
  let hongguoHomeRequest = null;
  let hongguoPlaybackRequest = null;
  let hongguoHomeRetryTimer = null;
  let hongguoHomeRetryAttempt = 0;
  const hongguoImageCache = new Map();
  const hongguoImageRequests = new Map();
  const hongguoImageRetries = new Map();
  let hongguoImageBytes = 0;
  const hongguoImageRetryDelays = [1_500, 5_000];

  const cancelHongguoSearch = () => {
    const request = hongguoSearchRequest;
    hongguoSearchRequest = null;
    if (request) cancelRpc(request.id);
    hongguoState.searchLoading = false;
    hongguoState.searchMoreLoading = false;
  };

  const cancelHongguoDetail = () => {
    const request = hongguoDetailRequest;
    hongguoDetailRequest = null;
    if (request) cancelRpc(request.id);
  };

  const cancelHongguoHome = () => {
    const request = hongguoHomeRequest;
    hongguoHomeRequest = null;
    if (request) cancelRpc(request.id);
    if (hongguoHomeRetryTimer !== null) clearTimeout(hongguoHomeRetryTimer);
    hongguoHomeRetryTimer = null;
    hongguoState.homeLoading = false;
  };

  const cancelHongguoFeed = (silent = false) => {
    const requestId = hongguoFeedRequestId;
    hongguoFeedRequestId = null;
    if (requestId) cancelRpc(requestId, silent);
    hongguoState.feedLoading = false;
  };

  const rememberHongguoScroll = () => {
    const scroller = hongguoApp.querySelector(".hg-scroll[data-scroll-key]");
    if (scroller) hongguoState.scrollPositions.set(scroller.dataset.scrollKey, scroller.scrollTop);
  };

  const restoreHongguoScroll = () => {
    const scroller = hongguoApp.querySelector(".hg-scroll[data-scroll-key]");
    if (!scroller) return;
    const top = hongguoState.scrollPositions.get(scroller.dataset.scrollKey) || 0;
    if (top <= 0) return;
    scroller.scrollTop = top;
    if (scroller.scrollTop < top - 1) {
      requestAnimationFrame(() => {
        if (scroller.isConnected && scroller.scrollTop < top - 1) scroller.scrollTop = top;
      });
    }
  };

  const releaseHongguoImages = () => {
    for (const entry of hongguoImageCache.values()) revokeObjectURL(entry.url);
    hongguoImageCache.clear();
    hongguoImageBytes = 0;
  };

  const trimHongguoImages = () => {
    if (hongguoImageCache.size <= 30 && hongguoImageBytes <= 12 * 1024 * 1024) return;
    // 只回收「已不被任何在场 <img> 引用」的 Blob URL。瀑布流里向上滚出的封面仍在 DOM 中，
    // 若按纯 LRU 直接 revoke 会让这些图变空白（用户所见「刷着刷着上面图没了」）。
    const inUse = new Set();
    for (const img of hongguoApp.querySelectorAll("img[data-hg-image-reference]")) {
      if (img.src) inUse.add(img.src);
    }
    let guard = hongguoImageCache.size;
    while ((hongguoImageCache.size > 30 || hongguoImageBytes > 12 * 1024 * 1024) && guard-- > 0) {
      const oldestKey = hongguoImageCache.keys().next().value;
      const oldest = hongguoImageCache.get(oldestKey);
      hongguoImageCache.delete(oldestKey);
      if (inUse.has(oldest.url)) {
        // 仍在使用：重新放回队尾（保活），不 revoke。等它滚出/被替换后再回收。
        hongguoImageCache.set(oldestKey, oldest);
      } else {
        hongguoImageBytes -= oldest.size;
        revokeObjectURL(oldest.url);
      }
    }
  };

  const clearHongguoImageRetry = (reference) => {
    const retry = hongguoImageRetries.get(reference);
    if (retry?.timer != null) clearTimeout(retry.timer);
    hongguoImageRetries.delete(reference);
  };

  const scheduleHongguoImageRetry = (reference, targets) => {
    if (isDisposed() || !reference) return;
    let retry = hongguoImageRetries.get(reference);
    if (!retry) {
      retry = { attempt: 0, timer: null, targets: new Set() };
      hongguoImageRetries.set(reference, retry);
    }
    for (const target of targets) retry.targets.add(target);
    if (retry.timer !== null) return;
    if (retry.attempt >= hongguoImageRetryDelays.length) {
      // 本轮退避预算耗尽后释放 DOM 引用；下次重挂载仍可开启一轮新重试。
      hongguoImageRetries.delete(reference);
      return;
    }
    const delay = hongguoImageRetryDelays[retry.attempt++];
    retry.timer = setTimeout(() => {
      retry.timer = null;
      const retryTargets = [...retry.targets].filter((target) => (
        target.isConnected && !target.getAttribute("src")
      ));
      retry.targets.clear();
      if (retryTargets.length === 0) {
        clearHongguoImageRetry(reference);
        return;
      }
      for (const target of retryTargets) {
        bindHongguoImage(target, { posterUrl: reference });
      }
    }, delay);
  };

  const handleHongguoImageError = (img, reference) => {
    const failedUrl = img.src;
    img.removeAttribute("src");
    const cached = hongguoImageCache.get(reference);
    if (cached?.url === failedUrl) {
      hongguoImageCache.delete(reference);
      hongguoImageBytes -= cached.size;
      revokeObjectURL(cached.url);
    }
    scheduleHongguoImageRetry(reference, [img]);
  };

  const bindHongguoImage = (img, item) => {
    const reference = item?.posterUrl;
    if (!reference) return;
    img.dataset.hgImageReference = reference;
    const cached = hongguoImageCache.get(reference);
    if (cached) {
      hongguoImageCache.delete(reference);
      hongguoImageCache.set(reference, cached);
      img.src = cached.url;
      return;
    }
    const pending = hongguoImageRequests.get(reference);
    if (pending) {
      pending.targets.add(img);
      return;
    }
    const request = requestRpc("hongguo.image.load", { url: reference }, { timeoutMs: 20_000 });
    const entry = { id: request.id, targets: new Set([img]) };
    hongguoImageRequests.set(reference, entry);
    request.promise.then((result) => {
      if (isDisposed()) return;
      const bytes = responseBytes(result);
      if (!bytes.byteLength) return;
      const blob = new Blob([bytes], { type: result?.contentType || "image/jpeg" });
      const url = createObjectURL(blob);
      hongguoImageCache.set(reference, { url, size: blob.size });
      hongguoImageBytes += blob.size;
      // Summary 关闭时 host 会暂时脱离 DOM。即使此刻 disconnected，
      // 也必须把 Blob URL 写回原节点，否则重新打开后会永久停在占位图。
      for (const target of entry.targets) target.src = url;
      // 必须先绑定再回收：新 URL 在赋给 img 前不属于 inUse，先 trim 会把
      // 第 31 张起的新封面立即 revoke，随后触发 error 并永久留下占位图。
      clearHongguoImageRetry(reference);
      trimHongguoImages();
    }).catch(() => {
      // 瞬时网络失败不进入缓存；保留 img，并做有限退避重试。
      scheduleHongguoImageRetry(reference, entry.targets);
    }).finally(() => {
      if (hongguoImageRequests.get(reference) === entry) {
        hongguoImageRequests.delete(reference);
      }
    });
  };

  refreshHongguoImages = () => {
    for (const img of hongguoApp.querySelectorAll("img[data-hg-image-reference]")) {
      if (img.getAttribute("src")) continue;
      bindHongguoImage(img, { posterUrl: img.dataset.hgImageReference });
    }
  };

  const makeHongguoToolbar = (title, { back = null } = {}) => {
    const toolbar = makeElement("header", "hg-toolbar");
    if (back) {
      const button = makeElement("button", "hg-icon-button");
      button.type = "button";
      button.title = t("返回", "Back");
      button.setAttribute("aria-label", t("返回", "Back"));
      button.append(makeToolbarIcon("back"));
      listen(button, "click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        back();
      });
      toolbar.append(button);
    }
    toolbar.append(makeElement("h2", "hg-toolbar-title", title));
    return toolbar;
  };

  const makeHongguoIdForm = () => {
    const form = makeElement("form", "hg-search-form");
    const input = makeElement("input", "hg-search-input");
    input.type = "text";
    input.placeholder = t("搜索短剧，或输入剧集 ID 打开", "Search dramas or enter drama ID");
    input.autocomplete = "off";
    input.setAttribute("aria-label", t("搜索短剧或输入剧集 ID", "Search dramas or enter drama ID"));
    const submit = makeElement("button", "hg-button primary", t("搜索", "Search"));
    submit.type = "submit";
    form.append(input, submit);
    listen(form, "submit", (event) => {
      event.preventDefault();
      const query = input.value.trim();
      if (!query) return;
      // 纯数字按剧集 ID 直达；其余按关键词搜索。
      if (/^[0-9]{1,32}$/.test(query)) void openHongguoById(query);
      else void searchHongguo(query);
    });
    listen(input, "keydown", (event) => event.stopPropagation());
    return form;
  };

  const makeHongguoPoster = (item, className) => {
    const poster = makeElement("span", className, t("短剧", "Drama"));
    if (item?.posterUrl) {
      const img = document.createElement("img");
      img.alt = "";
      // 图片字节由 hongguo.image.load RPC 立即拉取（blob 赋值），loading="lazy"
      // 不影响请求时机，只误导读者，故不设。
      listen(img, "error", () => handleHongguoImageError(img, item.posterUrl));
      poster.append(img);
      bindHongguoImage(img, item);
    }
    return poster;
  };

  const makeHongguoResult = (item, { removable = false } = {}) => {
    const button = makeElement("button", "hg-result");
    button.type = "button";
    const copy = makeElement("span", "hg-result-copy");
    copy.append(
      makeElement("span", "hg-result-name", item.name || t("短剧 {id}", "Drama {id}", { id: item.id })),
      makeElement("span", "hg-muted", item.totalEpisodes
        ? t("{n} 集 · ID {id}", "{n} eps · ID {id}", { n: item.totalEpisodes, id: item.id })
        : t("点击加载选集 · ID {id}", "Click for episodes · ID {id}", { id: item.id }))
    );
    button.append(makeHongguoPoster(item, "hg-result-poster"), copy);
    listen(button, "click", () => void openHongguoDetail(item));
    if (!removable) return button;
    // 片单项：包一层，带一个移除按钮
    const row = makeElement("div", "hg-list-row");
    const remove = makeElement("button", "hg-icon-button hg-list-remove");
    remove.type = "button";
    remove.title = t("从片单移除", "Remove from watchlist");
    remove.setAttribute("aria-label", t("从片单移除", "Remove from watchlist"));
    remove.append(makeToolbarIcon("close"));
    listen(remove, "click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void removeFromHongguoList(item.id);
    });
    row.append(button, remove);
    return row;
  };

  const renderHongguoLoading = () => {
    const view = makeElement("div", "hg-view hg-center");
    view.dataset.view = "loading";
    view.append(makeElement("div", "hg-spinner"), makeElement("span", "hg-muted", hongguoState.loadingLabel));
    return view;
  };

  let clearFeedRetryListener = null;

  const makeHongguoFeatureButton = (item) => {
    const button = makeElement("button", "hg-feature");
    button.type = "button";
    button.append(makeHongguoPoster(item, "hg-feature-poster"), makeElement("span", "hg-feature-name", item.name));
    listen(button, "click", () => void openHongguoDetail(item));
    return button;
  };

  const renderFeedStatusContent = (feedStatus) => {
    clearFeedRetryListener?.();
    clearFeedRetryListener = null;
    feedStatus.replaceChildren();
    if (hongguoState.feedLoading) {
      const status = makeElement("div", "hg-inline-status");
      status.append(makeElement("span", "hg-mini-spinner"), makeElement("span", "", t("正在加载更多…", "Loading more…")));
      feedStatus.append(status);
    } else if (hongguoState.feedError) {
      const retry = makeElement("button", "hg-button", t("加载失败，点击重试", "Load failed, click to retry"));
      retry.type = "button";
      clearFeedRetryListener = listen(retry, "click", () => void loadMoreHongguo());
      feedStatus.append(retry);
    } else if (hongguoState.feedHasMore) {
      feedStatus.textContent = t("继续下滑加载更多", "Scroll down for more");
    } else {
      feedStatus.textContent = hongguoState.feedTotal > 0
        ? t("已加载本次推荐的 {n} 部短剧", "Loaded all {n} recommendations", { n: hongguoState.feedTotal })
        : t("已经到底了", "End of list");
    }
  };

  const renderHongguoHome = () => {
    const view = makeElement("div", "hg-view");
    view.dataset.view = "home";
    view.append(makeHongguoToolbar(t("红果短剧", "Hongguo")));
    const scroll = makeElement("div", "hg-scroll hg-content");
    scroll.dataset.scrollKey = "home";
    scroll.append(
      makeHongguoIdForm()
    );
    // 我的片单：ID 直达打开过的剧留在这里，点一下直接进选集，无需重输
    // 超过 LIST_COLLAPSED 部时默认只列最近的几部，其余折叠。
    if (hongguoState.listItems.length > 0) {
      scroll.append(makeElement("h3", "hg-section-title", t("我的片单", "Watchlist")));
      const total = hongguoState.listItems.length;
      const shown = hongguoState.listExpanded ? hongguoState.listItems : hongguoState.listItems.slice(0, LIST_COLLAPSED);
      for (const item of shown) {
        scroll.append(makeHongguoResult(item, { removable: true }));
      }
      if (total > LIST_COLLAPSED) {
        const toggle = makeElement("button", "hg-list-toggle", hongguoState.listExpanded ? t("收起", "Collapse") : t("展开全部 {n} 部", "Show all {n}", { n: total }));
        toggle.type = "button";
        toggle.setAttribute("aria-expanded", String(hongguoState.listExpanded));
        listen(toggle, "click", () => {
          hongguoState.listExpanded = !hongguoState.listExpanded;
          renderHongguo();
        });
        scroll.append(toggle);
      }
    }
    if (hongguoState.homeLoading) {
      const status = makeElement("div", "hg-inline-status");
      status.append(makeElement("span", "hg-mini-spinner"), makeElement("span", "", t("正在加载推荐…", "Loading feed…")));
      scroll.append(status);
    } else if (hongguoState.homeError) {
      const status = makeElement("div", "hg-feed-status");
      status.dataset.homeError = "true";
      const retry = makeElement("button", "hg-button", t("重试推荐", "Retry"));
      retry.type = "button";
      listen(retry, "click", () => void loadHongguoHome());
      status.append(makeElement("div", "hg-muted", t("推荐暂不可用，仍可搜索或从片单打开短剧", "Feed unavailable. You can still search or open from Watchlist.")), retry);
      scroll.append(status);
    }
    if (hongguoState.featured.length === 0 && !hongguoState.homeLoading && !hongguoState.homeError) {
      scroll.append(makeElement("div", "hg-empty", t("暂无推荐内容，可搜索短剧或输入剧集 ID 打开", "No recommendations. Search or enter a drama ID.")));
    } else if (hongguoState.featured.length > 0) {
      scroll.append(makeElement("h3", "hg-section-title", t("为你推荐", "Recommended")));
      const grid = makeElement("div", "hg-feature-grid");
      for (const item of hongguoState.featured) {
        grid.append(makeHongguoFeatureButton(item));
      }
      scroll.append(grid);
      const feedStatus = makeElement("div", "hg-feed-status");
      feedStatus.dataset.feedStatus = "true";
      renderFeedStatusContent(feedStatus);
      scroll.append(feedStatus);
      listen(scroll, "scroll", () => {
        if (scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 180) void loadMoreHongguo();
      }, { passive: true });
    }
    view.append(scroll);
    return view;
  };

  const renderHongguoSearch = () => {
    const view = makeElement("div", "hg-view");
    view.dataset.view = "search";
    view.append(makeHongguoToolbar(t("搜索：{q}", "Search: {q}", { q: hongguoState.searchQuery }), {
      back: () => {
        cancelHongguoSearch();
        hongguoState.view = "home";
        renderHongguo();
      }
    }));
    const scroll = makeElement("div", "hg-scroll hg-content");
    scroll.dataset.scrollKey = "search";
    if (hongguoState.searchLoading) {
      const status = makeElement("div", "hg-inline-status");
      status.append(makeElement("span", "hg-mini-spinner"), makeElement("span", "", t("正在搜索…", "Searching…")));
      scroll.append(status);
    } else if (hongguoState.searchError) {
      const retry = makeElement("button", "hg-button", t("搜索失败，点击重试", "Search failed, retry"));
      retry.type = "button";
      listen(retry, "click", () => void searchHongguo(hongguoState.searchQuery));
      scroll.append(makeElement("div", "hg-empty", hongguoState.searchError), retry);
    } else if (hongguoState.searchResults.length === 0) {
      scroll.append(makeElement("div", "hg-empty", t("没有找到相关短剧", "No dramas found")));
    } else {
      for (const item of hongguoState.searchResults) {
        scroll.append(makeHongguoResult(item));
      }
    }
    if (hongguoState.searchHasMore) {
      const footer = makeElement("div", "hg-feed-status");
      const more = makeElement("button", "hg-button", hongguoState.searchMoreLoading
        ? t("正在加载…", "Loading…")
        : hongguoState.searchMoreError ? t("加载失败，点击重试", "Failed, retry") : t("加载更多搜索结果", "Load more results"));
      more.type = "button";
      more.disabled = hongguoState.searchMoreLoading;
      more.dataset.searchMore = "true";
      listen(more, "click", () => void fetchHongguoSearch({ append: true }));
      if (hongguoState.searchMoreError) footer.append(makeElement("div", "hg-muted", hongguoState.searchMoreError));
      footer.append(more);
      scroll.append(footer);
    }
    view.append(scroll);
    return view;
  };

  const renderHongguoDetail = () => {
    const drama = hongguoState.selectedDrama || {};
    const view = makeElement("div", "hg-view");
    view.dataset.view = "detail";
    view.append(makeHongguoToolbar(drama.name || t("选择集数", "Episodes"), {
      back: () => {
        hongguoState.view = hongguoState.detailReturnView || "home";
        renderHongguo();
      }
    }));
    const scroll = makeElement("div", "hg-scroll");
    scroll.dataset.scrollKey = `detail:${drama.id || "unknown"}`;
    const hero = makeElement("div", "hg-detail-hero");
    const copy = makeElement("div", "hg-detail-copy");
    copy.append(
      makeElement("h3", "hg-detail-title", drama.name || t("短剧 {id}", "Drama {id}", { id: drama.id || "" })),
      makeElement(
        "div",
        "hg-muted",
        drama.fullEpisodeCount > drama.accessibleEpisodeCount
          ? t("官网开放前 {avail} 集 · 全 {full} 集", "First {avail} of {full} episodes available", { avail: drama.accessibleEpisodeCount || 0, full: drama.fullEpisodeCount })
          : t("{n} 集 · ID {id}", "{n} episodes · ID {id}", { n: drama.totalEpisodes || 0, id: drama.id || "-" })
      )
    );
    if (drama.description) copy.append(makeElement("div", "hg-muted hg-detail-description", drama.description));
    hero.append(makeHongguoPoster(drama, "hg-detail-poster"), copy);
    scroll.append(hero);
    if (drama.seasons?.length > 1) {
      const picker = makeElement("label", "hg-season-picker");
      const select = makeElement("select", "hg-search-input hg-season-select");
      select.setAttribute("aria-label", t("切换季", "Switch season"));
      for (const season of drama.seasons) {
        const option = makeElement("option", "", `${season.seasonIndex ? t("第 {n} 季", "Season {n}", { n: season.seasonIndex }) : season.name}${season.totalEpisodes ? t(" · {n} 集", " · {n} eps", { n: season.totalEpisodes }) : ""}`);
        option.value = season.id;
        option.selected = season.id === drama.id;
        select.append(option);
      }
      listen(select, "change", () => {
        const season = drama.seasons.find(candidate => candidate.id === select.value);
        if (season && season.id !== drama.id) void openHongguoDetail(season);
      });
      picker.append(makeElement("span", "", t("切换季", "Season")), select);
      scroll.append(picker);
    } else if (drama.seasonError) {
      const status = makeElement("div", "hg-inline-status");
      const retry = makeElement("button", "hg-button", t("重试季列表", "Retry seasons"));
      retry.type = "button";
      listen(retry, "click", () => void openHongguoDetail(drama));
      status.append(makeElement("span", "", drama.seasonError.message), retry);
      scroll.append(status);
    }
    const grid = makeElement("div", "hg-episode-grid");
    const playable = playableEpisodeCount(drama);
    const total = Math.max(playable, Math.floor(Number(drama.totalEpisodes) || 0));
    if (playable === 0) grid.append(makeElement("div", "hg-empty", t("红果官网当前没有开放可播放剧集", "No playable episodes currently available")));
    for (let episode = 1; episode <= total; episode += 1) {
      const button = makeElement("button", "hg-episode", String(episode));
      button.type = "button";
      if (episode > playable) {
        // 官网未开放的集：显示但不可点，不让用户点进 EPISODE_NOT_AVAILABLE 错误页。
        button.classList.add("locked");
        button.disabled = true;
        button.title = t("红果官网暂未开放这一集", "Episode not available");
        button.setAttribute("aria-label", t("第 {n} 集，官网暂未开放", "Episode {n}, unavailable", { n: episode }));
      } else {
        button.setAttribute("aria-label", t("播放第 {n} 集", "Play episode {n}", { n: episode }));
        listen(button, "click", () => void beginHongguoPlayback(drama, episode));
      }
      grid.append(button);
    }
    scroll.append(grid);
    view.append(scroll);
    return view;
  };

  const stopHongguoPlayback = (reportStop = true) => {
    cancelHongguoDetail();
    cancelHongguoHome();
    const request = hongguoPlaybackRequest;
    hongguoPlaybackRequest = null;
    if (request) cancelRpc(request.id);
    const playbackId = hongguoState.playback?.playbackId;
    hongguoPlaybackStopping = true;
    scope.release(() => hongguoHlsPlayer?.destroy?.());
    hongguoHlsPlayer = null;
    const video = hongguoApp.querySelector(".hg-video");
    if (video) {
      scope.release(() => video.pause());
      video.removeAttribute("src");
      scope.release(() => video.load());
    }
    if (reportStop && playbackId) {
      rpc("hongguo.playback.stop", { playbackId }, { timeoutMs: 5_000 }).catch(() => {});
    }
    hongguoState.playback = null;
    releaseObjectUrl();
    hongguoPlaybackStopping = false;
  };

  const showHongguoError = (errorValue, returnView = "home", retryAction = null, alternateRoute = null) => {
    if (isDisposed()) return;
    const error = toRpcError(errorValue);
    stopHongguoPlayback(true);
    hongguoState.error = { code: error.code, message: error.message, retryable: error.retryable, alternateRoute };
    hongguoState.retryAction = typeof retryAction === "function" ? retryAction : null;
    hongguoState.errorReturnView = returnView;
    hongguoState.view = "error";
    renderHongguo();
  };

  const configureHongguoHls = (video, playback, status, chrome) => {
    scope.release(() => hongguoHlsPlayer?.destroy?.());
    hongguoHlsPlayer = attachPlayback({
      scope, ui, hlsPlayer, video, playback, status, chrome,
      onRoute: route => { hongguoState.playbackRoute = route; },
      onFailure: (errorObject, startSeconds, canSwitchRoute) => {
        if (hongguoState.playback !== playback) return;
        playback.lastError = errorObject.message;
        const drama = hongguoState.selectedDrama;
        const episode = Number(hongguoState.playback?.episode);
        const alternative = playback.route === "proxy" ? "direct" : playback.proxyPort ? "proxy" : null;
        showHongguoError(
          errorObject,
          "detail",
          drama?.id && episode > 0 ? () => beginHongguoPlayback(drama, episode, startSeconds) : null,
          canSwitchRoute ? alternative : null
        );
      }
    });
  };

  const renderHongguoPlayback = () => {
    const playback = hongguoState.playback || {};
    const view = makeElement("div", "hg-view hg-playback");
    view.dataset.view = "playback";
    view.tabIndex = 0;
    const video = makeElement("video", "hg-video");
    video.controls = true;
    video.playsInline = true;
    video.preload = "metadata";
    video.disablePictureInPicture = true;
    // 持久化倍速：同时写 defaultPlaybackRate 与 playbackRate，防止 video.load()/hls.js 挂载时把倍速重置回 1x。
    let applyingPlaybackRate = false;
    const applySavedPlaybackRate = () => {
      const target = normalizePlaybackRate(hongguoState.playbackRate);
      applyingPlaybackRate = true;
      try {
        if (video.defaultPlaybackRate !== target) video.defaultPlaybackRate = target;
        if (video.playbackRate !== target) video.playbackRate = target;
      } finally {
        applyingPlaybackRate = false;
      }
    };
    applySavedPlaybackRate();
    listen(video, "loadedmetadata", applySavedPlaybackRate);
    listen(video, "canplay", applySavedPlaybackRate);
    listen(video, "play", applySavedPlaybackRate);
    listen(video, "ratechange", () => {
      if (applyingPlaybackRate || hongguoPlaybackStopping || !video.isConnected || video.readyState === 0) return;
      const next = normalizePlaybackRate(video.playbackRate);
      if (video.defaultPlaybackRate !== next) video.defaultPlaybackRate = next;
      if (next !== hongguoState.playbackRate) savePlaybackRate(next);
    });
    const chrome = makeElement("div", "hg-playback-chrome");
    const back = makeElement("button", "hg-icon-button hg-playback-back");
    back.type = "button";
    back.title = t("返回选集", "Back to episodes");
    back.setAttribute("aria-label", t("返回选集", "Back to episodes"));
    back.append(makeToolbarIcon("back"));
    listen(back, "click", () => {
      stopHongguoPlayback(true);
      hongguoState.view = hongguoState.selectedDrama ? "detail" : "home";
      renderHongguo();
    });
    chrome.append(back, makeElement("span", "hg-playback-title", playback.title || t("正在播放", "Now playing")));
    chrome.append(makeFullscreenButton(view, "hg-icon-button hg-playback-fullscreen"));
    const status = makeElement("div", "hg-playback-status", t("正在连接视频源…", "Connecting to stream…"));
    status.setAttribute("role", "status");
    const autoplay = makeElement("div", "hg-autoplay");
    autoplay.hidden = true;
    autoplay.setAttribute("role", "dialog");
    autoplay.setAttribute("aria-label", t("自动连播", "Autoplay"));
    const autoplayCard = makeElement("div", "hg-autoplay-card");
    const autoplayTitle = makeElement("div", "hg-autoplay-title");
    const autoplayDetail = makeElement("div", "hg-autoplay-detail");
    autoplayDetail.setAttribute("aria-live", "polite");
    const autoplayActions = makeElement("div", "hg-autoplay-actions");
    autoplayCard.append(autoplayTitle, autoplayDetail, autoplayActions);
    autoplay.append(autoplayCard);
    const drama = hongguoState.selectedDrama;
    const currentEpisode = Number(playback.episode);
    // 连播只在官网开放的集数以内：下一集未开放时停在本集，不跳去报错。
    const totalEpisodes = playableEpisodeCount(drama);
    const knownTotal = totalEpisodes > 0;
    const lockedAfter = Math.floor(Number(drama?.totalEpisodes) || 0) > totalEpisodes;
    const nextEpisode =
      drama?.id && currentEpisode > 0 && (!knownTotal || currentEpisode < totalEpisodes)
        ? currentEpisode + 1
        : null;
    const autoAdvance = knownTotal && Boolean(nextEpisode);
    let playbackTransitionStarted = false;

    const hideAutoplay = () => {
      autoplay.hidden = true;
    };
    const restartCurrentEpisode = () => {
      if (playbackTransitionStarted) return;
      hideAutoplay();
      if (drama?.id && currentEpisode > 0) {
        playbackTransitionStarted = true;
        void beginHongguoPlayback(drama, currentEpisode);
        return;
      }
      video.currentTime = 0;
      void video.play().catch(() => {});
    };
    const playNextEpisode = () => {
      if (playbackTransitionStarted || !nextEpisode || !drama?.id) return;
      playbackTransitionStarted = true;
      hideAutoplay();
      void beginHongguoPlayback(drama, nextEpisode);
    };
    const makeAutoplayButton = (label, primary, onClick) => {
      const button = makeElement("button", `hg-button${primary ? " primary" : ""}`, label);
      button.type = "button";
      listen(button, "click", onClick);
      return button;
    };
    const showEndedActions = (title, detail, includeNext = false) => {
      autoplayTitle.textContent = title;
      autoplayDetail.textContent = detail;
      const replay = makeAutoplayButton(t("重播", "Replay"), false, restartCurrentEpisode);
      if (includeNext) {
        autoplayActions.replaceChildren(
          makeAutoplayButton(t("播放下一集", "Play next"), true, playNextEpisode),
          replay
        );
      } else {
        autoplayActions.replaceChildren(replay);
      }
      autoplay.hidden = false;
    };
    const handleEpisodeEnded = () => {
      if (playbackTransitionStarted || hongguoState.playback !== playback || hongguoState.view !== "playback") return;
      if (!nextEpisode) {
        showEndedActions(t("本集已播放完毕", "Episode finished"), !knownTotal ? t("没有更多可播放的选集", "No more episodes available")
          : lockedAfter ? t("红果官网只开放了前 {n} 集", "Only the first {n} episodes are available", { n: totalEpisodes }) : t("已经是最后一集", "Last episode reached"));
        return;
      }
      if (!autoAdvance) {
        // 集数未知：不自动跳转，改为提供手动续播入口（下一集可能不存在，交由用户决定）。
        showEndedActions(t("本集已播放完毕", "Episode finished"), t("可尝试播放第 {n} 集", "Try episode {n}", { n: nextEpisode }), true);
        return;
      }
      playNextEpisode();
    };
    listen(video, "ended", handleEpisodeEnded);
    listen(video, "play", () => {
      if (!playbackTransitionStarted && !autoplay.hidden) hideAutoplay();
    });
    // 暂停状态同步到 view.dataset.paused：CSS 据此常显 chrome（与 Emby 侧一致）。
    const syncPausedState = () => { view.dataset.paused = String(video.paused); };
    listen(video, "play", syncPausedState);
    listen(video, "playing", syncPausedState);
    listen(video, "pause", syncPausedState);
    syncPausedState();
    listen(view, "keydown", (event) => {
      // 空格/左右方向键转发给 video：仅当焦点在容器本身（与 Emby 播放视图一致）。
      if (event.target === view && (event.key === " " || event.key === "ArrowLeft" || event.key === "ArrowRight")) {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === " ") {
          if (video.paused) video.play().catch(() => {});
          else video.pause();
        } else {
          const delta = event.key === "ArrowRight" ? 5 : -5;
          const duration = Number(video.duration);
          video.currentTime = Math.max(
            0,
            Math.min(Number.isFinite(duration) ? duration : Infinity, Number(video.currentTime || 0) + delta)
          );
        }
        return;
      }
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      back.click();
    });
    view.append(video, chrome, status, autoplay);
    setTimeout(() => {
      if (!view.isConnected) return;
      view.focus({ preventScroll: true });
      try {
        if (playback.externalSource) {
          video.src = playback.externalSource;
          status.hidden = true;
          video.load();
          applySavedPlaybackRate();
          if (isDisposed() || hongguoState.playback !== playback) return;
          void video.play().catch(() => {});
        } else {
          configureHongguoHls(video, playback, status, chrome);
          applySavedPlaybackRate();
        }
      } catch (errorValue) {
        if (hongguoState.playback !== playback || hongguoState.view !== "playback") return;
        const drama = hongguoState.selectedDrama;
        const episode = Number(playback?.episode);
        showHongguoError(
          errorValue,
          drama ? "detail" : "home",
          drama?.id && episode > 0 ? () => beginHongguoPlayback(drama, episode) : null
        );
      }
    }, 0);
    return view;
  };

  const renderHongguoError = () => {
    const view = makeElement("div", "hg-view hg-center");
    view.dataset.view = "error";
    const sourceUnavailable = ["VIDEO_SOURCE_UNAVAILABLE", "HONGGUO_UNAVAILABLE", "CONTENT_KEY_UNAVAILABLE"].includes(hongguoState.error?.code);
    const ffmpegMissing = hongguoState.error?.code === "FFMPEG_UNAVAILABLE";
    const alternateRoute = hongguoState.error?.alternateRoute;
    view.append(
      makeElement("div", "hg-error-title", ffmpegMissing
        ? t("缺少本机 FFmpeg", "FFmpeg not found")
        : alternateRoute ? t("当前线路播放失败", "Playback failed on this connection")
        : sourceUnavailable ? t("该短剧线路暂不可用", "Stream unavailable") : t("短剧内容暂时不可用", "Content unavailable")),
      makeElement("div", "hg-muted", hongguoState.error?.message || t("请稍后重试", "Please try again later"))
    );
    const actions = makeElement("div", "hg-error-actions");
    const retry = makeElement("button", "hg-button primary", t("重试", "Retry"));
    retry.type = "button";
    listen(retry, "click", () => {
      const action = hongguoState.retryAction;
      hongguoState.retryAction = null;
      if (action) void action();
    });
    retry.hidden = !hongguoState.error?.retryable || !hongguoState.retryAction;
    const back = makeElement("button", "hg-button", t("返回", "Back"));
    back.type = "button";
    listen(back, "click", () => {
      hongguoState.view = hongguoState.errorReturnView === "detail" && hongguoState.selectedDrama
        ? "detail" : hongguoState.errorReturnView === "search" ? "search" : "home";
      renderHongguo();
    });
    if (alternateRoute && !retry.hidden) {
      const change = makeElement("button", "hg-button primary", alternateRoute === "proxy"
        ? t("用代理重试", "Retry via proxy") : t("用直连重试", "Retry directly"));
      change.type = "button";
      retry.classList.remove("primary");
      listen(change, "click", () => {
        hongguoState.playbackRoute = alternateRoute;
        retry.click();
      });
      actions.append(change);
    }
    actions.append(retry, back);
    view.append(actions);
    return view;
  };

  const renderHongguo = ({ preserveScroll = true } = {}) => {
    if (isDisposed()) return;
    if (preserveScroll) rememberHongguoScroll();
    let view;
    if (hongguoState.view === "home") view = renderHongguoHome();
    else if (hongguoState.view === "search") view = renderHongguoSearch();
    else if (hongguoState.view === "detail") view = renderHongguoDetail();
    else if (hongguoState.view === "playback") view = renderHongguoPlayback();
    else if (hongguoState.view === "error") view = renderHongguoError();
    else view = renderHongguoLoading();
    hongguoApp.replaceChildren(view);
    restoreHongguoScroll();
    const playingTitle = hongguoState.view === "playback"
      ? (hongguoState.playback?.title || hongguoState.selectedDrama?.name || t("播放中", "Playing"))
      : "";
    ctx.setHeader?.(playingTitle
      ? { summary: `▶ ${playingTitle}`, tone: "ok", collapsedOnly: false }
      : hongguoState.listItems.length > 0
        ? { summary: t("{n} 部片单", "{n} saved", { n: hongguoState.listItems.length }), tone: "", collapsedOnly: true }
        : { summary: "", tone: "", collapsedOnly: true });
    // 回到首页时推荐从没加载成功过（在途请求被打开选集、搜索等取消）、也没在加载或等重试：重新加载。
    if (hongguoState.view === "home" && !hongguoState.homeLoaded && !hongguoState.homeLoading && !hongguoState.homeError
      && !hongguoHomeRequest && hongguoHomeRetryTimer === null) {
      queueMicrotask(() => {
        if (hongguoState.view === "home" && !hongguoState.homeLoaded && !hongguoState.homeLoading && !hongguoHomeRequest) void loadHongguoHome({ automatic: true });
      });
    }
  };

  const appendFeaturedItemsInPlace = (incoming) => {
    const grid = hongguoApp.querySelector(".hg-feature-grid");
    const feedStatus = hongguoApp.querySelector('[data-feed-status="true"]');
    if (!grid || !feedStatus) {
      renderHongguo();
      return;
    }
    if (incoming.length > 0) {
      const fragment = document.createDocumentFragment();
      for (const item of incoming) fragment.append(makeHongguoFeatureButton(item));
      grid.append(fragment);
    }
    renderFeedStatusContent(feedStatus);
  };

  const loadMoreHongguo = async () => {
    if (
      isDisposed()
      || hongguoState.view !== "home"
      || hongguoState.feedLoading
      || !hongguoState.feedHasMore
      || !hongguoState.feedCursor
    ) return;
    hongguoState.feedLoading = true;
    hongguoState.feedError = null;
    const status = hongguoApp.querySelector('[data-feed-status="true"]');
    if (status) renderFeedStatusContent(status);
    const cursor = hongguoState.feedCursor;
    const request = requestRpc("hongguo.feed.next", { cursor, limit: 20 }, { timeoutMs: 15_000 });
    hongguoFeedRequestId = request.id;

    const existing = new Set(hongguoState.featured.map((item) => item.id));
    const collectUnique = (items) => {
      const unique = [];
      for (const item of Array.isArray(items) ? items : []) {
        if (!item?.id || existing.has(item.id)) continue;
        existing.add(item.id);
        unique.push(item);
      }
      return unique;
    };

    const finishFeedPage = ({ incoming, nextCursor, hasMore, total, resetTotal = false }) => {
      hongguoState.featured.push(...incoming);
      hongguoState.feedCursor = hasMore && nextCursor ? nextCursor : null;
      hongguoState.feedHasMore = Boolean(hongguoState.feedCursor);
      const reportedTotal = Number(total) || 0;
      hongguoState.feedTotal = resetTotal
        ? Math.max(hongguoState.featured.length, reportedTotal)
        : Math.max(hongguoState.feedTotal, hongguoState.featured.length, reportedTotal);
      hongguoState.feedLoading = false;
      hongguoState.feedError = null;
      if (hongguoState.view === "home") appendFeaturedItemsInPlace(incoming);
    };

    try {
      const result = await request.promise;
      if (isDisposed() || hongguoFeedRequestId !== request.id || hongguoState.feedCursor !== cursor) return;
      hongguoFeedRequestId = null;
      const incoming = collectUnique(result?.items);
      finishFeedPage({
        incoming,
        nextCursor: result?.cursor || null,
        hasMore: result?.hasMore === true && Boolean(result?.cursor),
        total: result?.total
      });
    } catch (errorValue) {
      if (hongguoFeedRequestId !== request.id) return;
      hongguoFeedRequestId = null;
      const error = toRpcError(errorValue);
      if (error.code === "FEED_EXPIRED") {
        // 后台重启/重连或上游游标失效时，在加载更多内部静默重建推荐流并去重追加，
        // 避免回退到 loadHongguoHome() 导致整页重建、顶部闪现加载态与滚动弹回顶部。
        const recoverHome = requestRpc("hongguo.home", { limit: 20 }, { timeoutMs: 30_000 });
        let activeRecoverId = recoverHome.id;
        hongguoFeedRequestId = activeRecoverId;
        try {
          const fresh = await recoverHome.promise;
          if (isDisposed() || hongguoFeedRequestId !== activeRecoverId || hongguoState.feedCursor !== cursor) return;
          hongguoFeedRequestId = null;
          const freshItems = Array.isArray(fresh?.items)
            ? fresh.items
            : Array.isArray(fresh?.featured) ? fresh.featured : [];
          const incoming = collectUnique(freshItems);
          let nextCursor = fresh?.hasMore === true && fresh?.cursor && fresh.cursor !== cursor ? fresh.cursor : null;
          let total = Number(fresh?.total) || 0;
          // 重建流后若首屏恰好全是已在列表里的剧集，顺势推进一页拿后续内容，避免停在旧页反复撞底。
          if (incoming.length === 0 && nextCursor) {
            const recoverNext = requestRpc("hongguo.feed.next", { cursor: nextCursor, limit: 20 }, { timeoutMs: 15_000 });
            activeRecoverId = recoverNext.id;
            hongguoFeedRequestId = activeRecoverId;
            try {
              const page = await recoverNext.promise;
              if (isDisposed() || hongguoFeedRequestId !== activeRecoverId || hongguoState.feedCursor !== cursor) return;
              hongguoFeedRequestId = null;
              incoming.push(...collectUnique(page?.items));
              nextCursor = page?.hasMore === true && page?.cursor && page.cursor !== cursor ? page.cursor : null;
              total = Math.max(total, Number(page?.total) || 0);
            } catch (nextErrorValue) {
              if (hongguoFeedRequestId !== activeRecoverId) return;
              if (toRpcError(nextErrorValue).code === "FEED_EXPIRED") {
                hongguoFeedRequestId = null;
                nextCursor = null;
              } else {
                throw nextErrorValue;
              }
            }
          }
          // 若重建并推进后依然没有新内容，结束本轮分页，防止底部反复触发死循环。
          const hasMore = Boolean(nextCursor) && incoming.length > 0;
          finishFeedPage({ incoming, nextCursor, hasMore, total, resetTotal: true });
          return;
        } catch (recoverErrorValue) {
          if (hongguoFeedRequestId !== activeRecoverId) return;
          hongguoFeedRequestId = null;
          if (isDisposed() || hongguoState.feedCursor !== cursor) return;
          hongguoState.feedLoading = false;
          hongguoState.feedError = toRpcError(recoverErrorValue).message;
          if (hongguoState.view === "home") appendFeaturedItemsInPlace([]);
          return;
        }
      }
      hongguoState.feedLoading = false;
      hongguoState.feedError = error.message;
      if (hongguoState.view === "home") appendFeaturedItemsInPlace([]);
    }
  };

  const loadHongguoHome = async ({ automatic = false } = {}) => {
    if (isDisposed() || (automatic && hongguoState.view !== "home")) return;
    cancelHongguoHome();
    cancelHongguoFeed();
    cancelHongguoSearch();
    cancelHongguoDetail();
    if (!automatic) {
      if (hongguoHomeRetryTimer !== null) clearTimeout(hongguoHomeRetryTimer);
      hongguoHomeRetryTimer = null;
      hongguoHomeRetryAttempt = 0;
    }
    hongguoState.homeLoading = true;
    hongguoState.homeError = null;
    hongguoState.view = "home";
    renderHongguo();
    const applyHomeResult = (result) => {
      hongguoState.featured = Array.isArray(result?.items)
        ? result.items
        : Array.isArray(result?.featured) ? result.featured : [];
      hongguoState.feedCursor = result?.cursor || null;
      hongguoState.feedHasMore = result?.hasMore === true && Boolean(result?.cursor);
      hongguoState.feedTotal = Number(result?.total) || hongguoState.featured.length;
      hongguoState.feedLoading = false;
      hongguoState.feedError = null;
      hongguoState.homeLoaded = true;
      hongguoState.homeLoading = false;
      hongguoState.homeError = null;
      hongguoState.error = null;
      hongguoState.retryAction = null;
      if (hongguoHomeRetryTimer !== null) clearTimeout(hongguoHomeRetryTimer);
      hongguoHomeRetryTimer = null;
      hongguoHomeRetryAttempt = 0;
      if (hongguoState.view === "home") renderHongguo();
    };
    const request = requestRpc("hongguo.home", { limit: 20 }, { timeoutMs: 30_000 });
    hongguoHomeRequest = request;
    try {
      const result = await request.promise;
      if (isDisposed() || hongguoHomeRequest !== request) return;
      hongguoHomeRequest = null;
      applyHomeResult(result);
      if (result?.cacheStatus === "stale") {
        // stale 数据先上屏，后台刷新完成后替换并重渲染 —— 此前完全忽略 cacheStatus，
        // 刷新结果要等下次挂载才生效（旧封面/已下架内容会一直挂着）。对齐 Emby 侧
        // loadHome 的 stale→refresh→二次渲染 模式。
        void rpc("hongguo.home", { limit: 20, refresh: true }, { timeoutMs: 30_000 }).then((refreshed) => {
          if (isDisposed()) return;
          if (Array.isArray(refreshed?.items)) {
            hongguoState.featured = refreshed.items;
            hongguoState.feedCursor = refreshed?.cursor || hongguoState.feedCursor;
            hongguoState.feedHasMore = refreshed?.hasMore === true && Boolean(refreshed?.cursor);
            hongguoState.feedTotal = Number(refreshed?.total) || hongguoState.feedTotal;
          }
          // 用户已离开首页（详情/播放）时只更新数据，不重渲染抢视图。
          if (hongguoState.view === "home") renderHongguo();
        }).catch(() => {});
      }
    } catch (errorValue) {
      if (isDisposed() || hongguoHomeRequest !== request) return;
      hongguoHomeRequest = null;
      const error = toRpcError(errorValue);
      hongguoState.homeLoading = false;
      hongguoState.homeError = error.message;
      if (hongguoState.view === "home") renderHongguo();
      const delays = [1_500, 4_000, 10_000, 30_000];
      if (!isDisposed() && error.retryable && hongguoHomeRetryAttempt < delays.length) {
        const delay = delays[hongguoHomeRetryAttempt++];
        if (hongguoHomeRetryTimer !== null) clearTimeout(hongguoHomeRetryTimer);
        hongguoHomeRetryTimer = setTimeout(() => {
          hongguoHomeRetryTimer = null;
          void loadHongguoHome({ automatic: true });
        }, delay);
      }
    }
  };

  const loadHongguoList = async () => {
    try {
      const result = await rpc("hongguo.list.get", {}, { timeoutMs: 15_000 });
      if (isDisposed()) return;
      hongguoState.listItems = Array.isArray(result?.items) ? result.items : [];
      if (hongguoState.view === "home") renderHongguo();
    } catch {
      // 片单加载失败不影响首页其余内容
    }
  };

  const addToHongguoList = async (item) => {
    if (!item?.id) return;
    try {
      const result = await rpc("hongguo.list.add", {
        id: String(item.id),
        name: item.name || "",
        posterUrl: item.posterUrl || ""
      }, { timeoutMs: 15_000 });
      if (isDisposed()) return;
      hongguoState.listItems = Array.isArray(result?.items) ? result.items : hongguoState.listItems;
    } catch {
      // 加入片单失败静默：不打断播放/浏览
    }
  };

  const removeFromHongguoList = async (id) => {
    try {
      const result = await rpc("hongguo.list.remove", { id: String(id) }, { timeoutMs: 15_000 });
      if (isDisposed()) return;
      hongguoState.listItems = Array.isArray(result?.items) ? result.items : hongguoState.listItems;
      if (hongguoState.view === "home") renderHongguo();
    } catch {
      // 忽略
    }
  };

  // 通过剧集 ID 直达：拉详情，成功则进入详情页并自动加入片单。
  const openHongguoById = (id) => {
    const dramaId = String(id ?? "").trim();
    if (!/^[0-9]{1,32}$/.test(dramaId)) {
      showHongguoError(rpcError("INVALID_DRAMA_ID", t("请输入有效的剧集 ID（纯数字）", "Enter a valid drama ID (digits only)")), "home");
      return Promise.resolve();
    }
    return openHongguoDetail({ id: dramaId });
  };

  const searchHongguo = async (query) => {
    const keyword = String(query ?? "").trim();
    if (!keyword) return;
    cancelHongguoSearch();
    cancelHongguoDetail();
    cancelHongguoHome();
    rememberHongguoScroll();
    hongguoState.scrollPositions.set("search", 0);
    hongguoState.searchQuery = keyword;
    hongguoState.searchResults = [];
    hongguoState.searchError = null;
    hongguoState.searchCursor = null;
    hongguoState.searchHasMore = false;
    hongguoState.searchMoreError = null;
    hongguoState.view = "search";
    return fetchHongguoSearch();
  };

  const fetchHongguoSearch = async ({ append = false } = {}) => {
    if (isDisposed() || hongguoSearchRequest || hongguoState.view !== "search") return;
    if (append && (!hongguoState.searchHasMore || !hongguoState.searchCursor)) return;
    const keyword = hongguoState.searchQuery;
    const cursor = append ? hongguoState.searchCursor : "";
    hongguoState.searchLoading = !append;
    hongguoState.searchMoreLoading = append;
    hongguoState.searchMoreError = null;
    renderHongguo({ preserveScroll: append });
    const request = requestRpc("hongguo.search", { query: keyword, cursor }, { timeoutMs: 30_000 });
    hongguoSearchRequest = request;
    try {
      const result = await request.promise;
      if (isDisposed() || hongguoSearchRequest !== request || hongguoState.view !== "search") return;
      hongguoSearchRequest = null;
      const existing = new Set(append ? hongguoState.searchResults.map(item => item.id) : []);
      const items = (Array.isArray(result?.items) ? result.items : []).filter(item => {
        if (!item?.id || existing.has(item.id)) return false;
        existing.add(item.id);
        return true;
      });
      if (append) {
        rememberHongguoScroll();
        hongguoState.searchResults.push(...items);
      } else hongguoState.searchResults = items;
      hongguoState.searchCursor = result?.cursor || null;
      hongguoState.searchHasMore = result?.hasMore === true && Boolean(result?.cursor) && result.cursor !== cursor;
      hongguoState.searchLoading = false;
      hongguoState.searchMoreLoading = false;
      renderHongguo();
    } catch (errorValue) {
      if (isDisposed() || hongguoSearchRequest !== request || hongguoState.view !== "search") return;
      hongguoSearchRequest = null;
      hongguoState.searchLoading = false;
      hongguoState.searchMoreLoading = false;
      if (append) hongguoState.searchMoreError = toRpcError(errorValue).message || t("加载失败", "Failed to load");
      else hongguoState.searchError = toRpcError(errorValue).message || t("搜索失败", "Search failed");
      renderHongguo();
    }
  };

  const openHongguoDetail = async (item) => {
    if (!item?.id) return;
    rememberHongguoScroll();
    const preserveOrigin = hongguoState.view === "detail" || Boolean(hongguoDetailRequest)
      || (hongguoState.view === "error" && hongguoState.errorReturnView !== "home");
    const originView = hongguoState.view === "search" ? "search"
      : preserveOrigin ? hongguoState.detailReturnView : "home";
    cancelHongguoSearch();
    stopHongguoPlayback(true);
    hongguoState.detailReturnView = originView;
    hongguoState.loadingLabel = t("正在读取选集…", "Loading episodes…");
    hongguoState.view = "loading";
    renderHongguo();
    const request = requestRpc("hongguo.detail", { dramaId: item.id }, { timeoutMs: 30_000 });
    hongguoDetailRequest = request;
    try {
      const drama = await request.promise;
      if (isDisposed() || hongguoDetailRequest !== request) return;
      hongguoDetailRequest = null;
      hongguoState.selectedDrama = { ...item, ...drama };
      hongguoState.detailReturnView = originView;
      hongguoState.error = null;
      hongguoState.view = "detail";
      renderHongguo();
      // 打开成功即收藏进片单（下次首页直接可点，无需重输 ID）
      void addToHongguoList(hongguoState.selectedDrama);
    } catch (errorValue) {
      if (isDisposed() || hongguoDetailRequest !== request) return;
      hongguoDetailRequest = null;
      showHongguoError(errorValue, originView, () => openHongguoDetail(item));
    }
  };

  const beginHongguoPlayback = async (drama, episode, startSeconds = 0) => {
    if (!drama?.id) {
      showHongguoError(rpcError("DRAMA_NOT_SELECTED", t("请先选择一部短剧", "Select a drama first")), "home");
      return;
    }
    stopHongguoPlayback(true);
    hongguoState.loadingLabel = t("正在准备第 {n} 集…", "Loading episode {n}…", { n: episode });
    hongguoState.view = "loading";
    renderHongguo();
    const request = requestRpc("hongguo.playback.open", {
      dramaId: drama.id,
      episode,
      route: hongguoState.playbackRoute,
      startSeconds
    }, { timeoutMs: 30_000 });
    hongguoPlaybackRequest = request;
    try {
      const playback = await request.promise;
      if (isDisposed() || hongguoPlaybackRequest !== request) return;
      hongguoPlaybackRequest = null;
      hongguoState.playback = {
        ...playback,
        title: t("{name} · 第 {n} 集", "{name} · Ep {n}", { name: drama.name, n: episode })
      };
      hongguoState.error = null;
      hongguoState.view = "playback";
      renderHongguo();
    } catch (errorValue) {
      if (isDisposed() || hongguoPlaybackRequest !== request) return;
      hongguoPlaybackRequest = null;
      showHongguoError(errorValue, "detail", () => beginHongguoPlayback(drama, episode, startSeconds));
    }
  };

  const setVideoSource = (source) => {
    if (typeof source !== "string" || source.length === 0) throw new TypeError("source 必须是非空字符串");
    stopHongguoPlayback(true);
    hongguoState.playback = { externalSource: source, title: t("外部视频", "External video") };
    hongguoState.view = "playback";
    renderHongguo();
  };

  const setVideoFile = (file) => {
    if (!(file instanceof Blob)) throw new TypeError("file 必须是 File 或 Blob");
    stopHongguoPlayback(true);
    objectUrl = createObjectURL(file);
    hongguoState.playback = { externalSource: objectUrl, title: file.name || t("本地视频", "Local video") };
    hongguoState.view = "playback";
    renderHongguo();
  };

  const clearVideo = () => {
    stopHongguoPlayback(true);
    hongguoState.view = hongguoState.selectedDrama ? "detail" : "home";
    renderHongguo();
  };

  const cleanupHongguo = () => {
    cancelHongguoSearch();
    cancelHongguoHome();
    cancelHongguoFeed(true);
    clearFeedRetryListener?.();
    clearFeedRetryListener = null;
    stopHongguoPlayback(true);
    for (const request of hongguoImageRequests.values()) cancelRpc(request.id, true);
    hongguoImageRequests.clear();
    for (const retry of hongguoImageRetries.values()) {
      if (retry.timer !== null) clearTimeout(retry.timer);
    }
    hongguoImageRetries.clear();
    releaseHongguoImages();
  };
  const api = Object.freeze({
    getState: () => ({
      view: hongguoState.view,
      featuredCount: hongguoState.featured.length,
      homeLoading: hongguoState.homeLoading,
      homeError: hongguoState.homeError,
      feedHasMore: hongguoState.feedHasMore,
      feedTotal: hongguoState.feedTotal,
      listCount: hongguoState.listItems.length,
      selectedDramaId: hongguoState.selectedDrama?.id || null,
      playing: Boolean(hongguoState.playback),
      error: hongguoState.error?.message || null,
      diagnostics: hongguoState.playback ? {
        streamMode: hongguoState.playback.streamMode || (hongguoState.playback.externalSource ? "external" : null),
        quality: hongguoState.playback.quality ?? null,
        activeQuality: hongguoState.playback.qualities?.[hongguoState.playback.activeQuality] ?? null,
        route: hongguoState.playback.route ?? null,
        lastError: hongguoState.playback.lastError || null,
        readyState: hongguoApp.querySelector(".hg-video")?.readyState ?? 0,
        videoWidth: hongguoApp.querySelector(".hg-video")?.videoWidth ?? 0
      } : null
    }),
    setVideoSource: scope.guard(setVideoSource),
    setVideoFile: scope.guard(setVideoFile),
    clearVideo: scope.guard(clearVideo),
    openById: scope.guard(openHongguoById),
    openDrama: scope.guard(openHongguoDetail),
    playEpisode: scope.guard((episode) => beginHongguoPlayback(hongguoState.selectedDrama, Number(episode)))
  });

  scope.effects.add(cleanupHongguo);
  scope.effects.add(() => shadow.replaceChildren());
  queueMicrotask(() => { void loadHongguoHome(); void loadHongguoList(); });
  return {
    api,
    updateSettings() {},
    visibilityChanged(state) {
      if (isDisposed()) return;
      if (state?.visible) refreshHongguoImages();
    },
    dispose: scope.dispose,
  };
}
