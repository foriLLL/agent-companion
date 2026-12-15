import { mount as mountEmby } from "/emby.js";
import { mount as mountHongguo } from "/hongguo.js";
import { createEffects } from "/effects.js";

const errors = [];
window.addEventListener("error", (event) => errors.push(event.message));
window.addEventListener("unhandledrejection", (event) => errors.push(String(event.reason)));
const calls = [];
const checks = [];
const assert = (value, label) => { if (!value) throw new Error(label); checks.push(label); };
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const wait = async (predicate, label) => {
  const until = Date.now() + 10000;
  while (Date.now() < until) { if (predicate()) return; await delay(30); }
  throw new Error(`等待超时：${label}`);
};
const movie = { id: "movie", name: "媒体夹具", type: "Movie" };
const drama = { id: "123", name: "短剧夹具第一季", totalEpisodes: 2, seasonIndex: 1, posterUrl: "https://p6-novel.byteimg.com/fixture.png" };
const secondSeason = { id: "124", name: "短剧夹具第二季", totalEpisodes: 3, seasonIndex: 2, posterUrl: drama.posterUrl };
const dramaDetail = series => ({ ...series, accessibleEpisodeCount: series.totalEpisodes, fullEpisodeCount: series.totalEpisodes, episodeIds: Array.from({ length: series.totalEpisodes }, (value, index) => String(201 + index)), seasons: [drama, secondSeason] });
const fixture = await fetch("/fixture.json").then((response) => response.json());
let mode = "hls";
let id = 0;
const requested = new Map();
const hongguoSearches = new Map();
let pendingHongguoPlayback = null;
let holdHongguoPlayback = false;
let stallHongguo = false;
let failHongguoInit = false;
let hgPlayback;
let holdHongguoDetail = false;
let failHongguoDetail = false;
const pendingHongguoDetails = new Map();
let hongguoHomeMode = "normal";
let pendingHongguoHome = null;
let hongguoListOverride = null;
let hongguoFeedHandler = null;
let hongguoHomeHandler = null;
const base = location.origin;
async function handle(method, params) {
  if (method === "emby.connection.status") return { connected: true, baseUrl: "https://fixture.invalid", username: "fixture" };
  if (method === "emby.servers.list") return { servers: [{ key: "fixture", name: "夹具" }] };
  if (method === "emby.home.get") return { views: [], resume: [], latest: [movie] };
  if (method === "emby.search") return { items: [movie] };
  if (method === "emby.playback.open") {
    const streamMode = mode.startsWith("native") ? "direct-mp4" : mode;
    return {
      playbackId: "emby-play",
      itemId: params.itemId,
      streamMode,
      directMediaUrl: mode.startsWith("native")
        ? `https://agent-companion.invalid/${location.port}/hls/11111111-1111-4111-8111-111111111111/${mode === "native" ? "clip.mp4" : "missing.mp4"}`
        : undefined,
      hlsUrl: streamMode === "local-hls"
        ? "https://agent-companion.local/hls/emby-play/index.m3u8"
        : `${base}/stream.m3u8`,
      subtitles: [{ index: 0, language: "chi", label: "中文", isExternal: true }],
      selectedSubtitleIndex: 0,
      subtitleMode: "external-vtt"
    };
  }
  if (method === "emby.playback.fallback") {
    return {
      playbackId: params.playbackId,
      streamMode: "local-hls",
      hlsUrl: "https://agent-companion.local/hls/emby-play/index.m3u8",
      qualityLabel: "1080p MP4 H264"
    };
  }
  if (method === "emby.playback.subtitle.load") return { data: "WEBVTT\n\n00:00:00.000 --> 00:00:10.000\n字幕夹具\n" };
  if (method === "emby.playback.subtitle.select") return { selectedSubtitleIndex: params.subtitleStreamIndex, subtitleMode: params.subtitleStreamIndex === null ? "off" : "external-vtt" };
  if (method === "emby.resource.load") {
    const response = await fetch(params.url);
    if (params.responseType === "text") return { data: await response.text(), url: params.url };
    return { data: await response.arrayBuffer(), url: params.url };
  }
  if (method === "hongguo.home") {
    if (hongguoHomeHandler) return hongguoHomeHandler(params);
    if (hongguoHomeMode === "fail") throw Object.assign(new Error("推荐暂不可用"), { code: "HONGGUO_NETWORK", retryable: true });
    if (hongguoHomeMode === "hold") return new Promise((resolve, reject) => { pendingHongguoHome = { resolve, reject }; });
    return { items: [drama], hasMore: false };
  }
  if (method === "hongguo.feed.next") {
    if (hongguoFeedHandler) return hongguoFeedHandler(params);
    return { items: [], cursor: null, hasMore: false, total: 1 };
  }
  if (method === "hongguo.search") return new Promise((resolve, reject) => hongguoSearches.set(params.cursor ? `${params.query}:${params.cursor}` : params.query, { resolve, reject }));
  if (method === "hongguo.image.load") return { contentType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1ioAAAAASUVORK5CYII=", encoding: "base64" };
  if (method === "hongguo.list.get") return { items: hongguoListOverride ?? (hongguoHomeMode === "fail" ? [drama] : []) };
  if (method === "hongguo.list.add") return { items: [drama] };
  if (method === "hongguo.detail") {
    if (failHongguoDetail) { failHongguoDetail = false; throw new Error("详情暂时失败"); }
    if (holdHongguoDetail) return new Promise(resolve => pendingHongguoDetails.set(params.dramaId, resolve));
    return dramaDetail(params.dramaId === secondSeason.id ? secondSeason : drama);
  }
  if (method === "hongguo.playback.open") {
    if (holdHongguoPlayback) return new Promise(resolve => { pendingHongguoPlayback = resolve; });
    return hgPlayback = {
      playbackId: "hg-play",
      episode: params.episode,
      qualities: [{ height: 1080, bitrate: 2400000 }, { height: 720, bitrate: 900000 }],
      quality: "auto", activeQuality: 0, route: params.route, proxyPort: 7890,
      startSeconds: params.startSeconds,
      streamMode: "local-hls",
      hlsUrl: "https://agent-companion.local/hls/hg-play/index.m3u8"
    };
  }
  if (method === "hongguo.playback.switch") {
    const quality = params.quality ?? hgPlayback.quality;
    stallHongguo = false;
    return hgPlayback = {
      ...hgPlayback, quality, route: params.route ?? hgPlayback.route, startSeconds: params.startSeconds,
      activeQuality: quality === "auto" ? (params.recover ? 1 : 0) : quality
    };
  }
  if (method.endsWith("playback.hls.fetch")) {
    const resource = String(params.resource || "");
    if (method === "hongguo.playback.hls.fetch" && failHongguoInit && resource === "init.mp4") {
      throw Object.assign(new Error("模拟首片失败"), { code: "FFMPEG_FAILED" });
    }
    if (method === "hongguo.playback.hls.fetch" && stallHongguo && resource === "seg_1.m4s") {
      return new Promise(() => {});
    }
    const payload = fixture.localHls?.[resource];
    if (!payload) throw Object.assign(new Error(`未知资源 ${resource}`), { code: "HLS_SEGMENT_OUT_OF_RANGE" });
    return resource.endsWith(".m3u8")
      ? { data: payload, encoding: "utf8", contentType: "application/vnd.apple.mpegurl" }
      : { data: payload, encoding: "base64", contentType: "video/mp4" };
  }
  if (method.endsWith("playback.progress") || method.endsWith("playback.stop")) return {};
  throw new Error(`未实现夹具方法 ${method}`);
}
// 平台的 ctx.media：宿主声明的媒体传输（夹具页面可直连 loopback）+ 共享 HLS（每个页面只加载一次）。
let hlsScriptLoads = 0;
let hlsLoading = null;
const media = Object.freeze({
  transport: "direct",
  loadHls({ signal } = {}) {
    signal?.throwIfAborted();
    hlsLoading ??= new Promise((resolve, reject) => {
      globalThis.__companionAsset = resolve;
      const script = document.createElement("script");
      script.src = "/media-hls.js";
      script.onerror = () => reject(new Error("media-hls 加载失败"));
      hlsScriptLoads += 1;
      document.head.append(script);
    });
    return hlsLoading;
  }
});

function context(card) {
  const controller = new AbortController();
  const effects = createEffects({ signal: controller.signal, onError: (error) => errors.push(error.message) });
  const host = document.createElement("div");
  host.style.cssText = "width:360px;height:520px;margin:8px;display:inline-block;vertical-align:top";
  document.body.append(host);
  const root = host.attachShadow({ mode: "open" });
  const rpc = (method, params, options) => rpc.request(method, params, options).promise;
  rpc.request = (method, params = {}, options = {}) => {
    const fullMethod = method.startsWith(`${card}.`) ? method : `${card}.${method}`;
    calls.push({ method: fullMethod, params });
    const requestId = String(++id);
    let cancel;
    const promise = new Promise((resolve, reject) => {
      const abort = () => reject(Object.assign(new Error("aborted"), { code: "ABORTED" }));
      cancel = abort;
      options.signal?.addEventListener("abort", abort, { once: true });
      Promise.resolve().then(() => handle(fullMethod, params)).then(resolve, reject).finally(() => options.signal?.removeEventListener("abort", abort));
    });
    requested.set(requestId, cancel);
    promise.then(() => requested.delete(requestId), () => requested.delete(requestId));
    return { id: requestId, promise, cancel };
  };
  rpc.cancel = (requestId) => requested.get(requestId)?.();
  return { root, signal: controller.signal, effects, rpc, media, settings: {}, reportError: (error) => errors.push(error.message), isVisible: () => !host.hidden, requestOpen: () => { host.hidden = false; }, controller, host };
}

async function run() {
  const embyContext = context("emby");
  const hgContext = context("hongguo");
  const emby = mountEmby(embyContext);
  const hg = mountHongguo(hgContext);
  await wait(() => emby.api.getState().view === "home", "首页");
  await wait(() => hg.api.getState().view === "home", "红果首页");
  assert(hg.api.getState().featuredCount === 1, "红果首页数据通过平台 RPC 加载");
  assert(emby.api.getState().latestCount === 1, "Emby 首页数据通过平台 RPC 加载");
  assert(getComputedStyle(embyContext.root.querySelector(".panel")).boxShadow === "none", "外框阴影由平台独占");

  emby.api.dispatch("showSearch", { query: "媒体", items: [] });
  embyContext.root.querySelector(".emby-search-wrap").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await wait(() => emby.api.getState().searchCount === 1, "搜索结果");
  assert(calls.some((call) => call.method === "emby.search"), "Emby 搜索走平台 RPC");
  embyContext.root.querySelector(".emby-list-button").click();
  await wait(() => embyContext.root.querySelector("video")?.readyState >= 2, "HLS 首帧");
  const video = embyContext.root.querySelector("video");
  video.pause();
  await wait(() => video.querySelector("track")?.track?.cues?.length > 0 && video.querySelector("track").track.mode === "showing", "字幕");
  assert(video.readyState >= 2 && emby.api.getState().playing, "Emby 本地 hls.js 实际解码 RPC 媒体");
  assert(video.querySelector("track").track.cues[0].text === "字幕夹具" && video.querySelector("track").track.mode === "showing", "外挂 VTT 字幕保持可用且处于显示状态");
  const time = video.currentTime;
  const stopCount = calls.filter((call) => call.method.endsWith("playback.stop")).length;
  embyContext.host.hidden = true;
  emby.visibilityChanged({ visible: false, reason: "inline-collapse" });
  await delay(80);
  embyContext.host.hidden = false;
  emby.visibilityChanged({ visible: true });
  assert(embyContext.root.querySelector("video") === video && video.currentTime === time, "Emby inline 隐藏重开保留视频身份和进度");
  assert(calls.filter((call) => call.method.endsWith("playback.stop")).length === stopCount, "Emby 隐藏不发送停止请求");

  const submitHongguoSearch = query => {
    hgContext.root.querySelector(".hg-search-input").value = query;
    hgContext.root.querySelector(".hg-search-form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  };
  for (const outcome of ["success", "error"]) {
    const oldQuery = `旧搜索-${outcome}`;
    const newQuery = `新搜索-${outcome}`;
    submitHongguoSearch(oldQuery);
    await wait(() => hongguoSearches.has(oldQuery), "旧搜索请求");
    hgContext.root.querySelector('[aria-label="返回"]').click();
    submitHongguoSearch(newQuery);
    await wait(() => hongguoSearches.has(newQuery), "新搜索请求");
    hongguoSearches.get(newQuery).resolve({ items: [{ ...drama, name: "新搜索结果" }] });
    await wait(() => hgContext.root.textContent.includes("新搜索结果"), "新搜索结果");
    if (outcome === "success") hongguoSearches.get(oldQuery).resolve({ items: [{ ...drama, name: "过期搜索结果" }] });
    else hongguoSearches.get(oldQuery).reject(new Error("过期搜索错误"));
    await delay(50);
    assert(hgContext.root.querySelector("h2").textContent === `搜索：${newQuery}`
      && hgContext.root.textContent.includes("新搜索结果")
      && !hgContext.root.textContent.includes("过期搜索结果")
      && !hgContext.root.textContent.includes("过期搜索错误"), `红果迟到搜索 ${outcome} 不覆盖新搜索`);
    await hg.api.openDrama(drama);
    hgContext.root.querySelector('[aria-label="返回"]').click();
    assert(hg.api.getState().view === "search" && hgContext.root.textContent.includes("新搜索结果"), "红果详情返回保留搜索结果");
    hgContext.root.querySelector('[aria-label="返回"]').click();
  }

  submitHongguoSearch("多季搜索");
  await wait(() => hongguoSearches.has("多季搜索"), "多季搜索请求");
  hongguoSearches.get("多季搜索").resolve({ items: [drama], cursor: "20", hasMore: true });
  await wait(() => hgContext.root.querySelector(".hg-result-poster img")?.naturalWidth > 0, "搜索封面显示");
  assert(hgContext.root.querySelector(".hg-result-poster img").src.startsWith("blob:"), "红果搜索结果经 RPC 显示实际封面");
  hgContext.root.querySelector('[data-search-more="true"]').click();
  await wait(() => hongguoSearches.has("多季搜索:20"), "搜索下一页");
  const failedSearchPage = hongguoSearches.get("多季搜索:20");
  failedSearchPage.reject(new Error("分页暂时失败"));
  await wait(() => hgContext.root.textContent.includes("加载失败，点击重试"), "分页失败重试入口");
  assert(hgContext.root.querySelectorAll(".hg-result").length === 1, "搜索下一页失败不清空已有结果");
  hgContext.root.querySelector('[data-search-more="true"]').click();
  await wait(() => hongguoSearches.get("多季搜索:20") !== failedSearchPage, "搜索下一页重试");
  hongguoSearches.get("多季搜索:20").resolve({ items: [drama, secondSeason], hasMore: false });
  await wait(() => hgContext.root.querySelectorAll(".hg-result").length === 2, "下一季搜索结果");
  assert(hgContext.root.textContent.includes(secondSeason.name) && !hgContext.root.querySelector('[data-search-more="true"]'), "红果搜索分页保留不同季并去重");
  failHongguoDetail = true;
  hgContext.root.querySelector(".hg-result").click();
  await wait(() => hg.api.getState().view === "error", "详情失败");
  hgContext.root.querySelector(".hg-error-actions .primary").click();
  await wait(() => hg.api.getState().view === "detail", "第一季详情");
  const seasonPicker = hgContext.root.querySelector('[aria-label="切换季"]');
  assert(seasonPicker.options.length === 2 && seasonPicker.value === drama.id, "详情显示真实季选择器并选中当前季");
  seasonPicker.value = secondSeason.id;
  seasonPicker.dispatchEvent(new Event("change", { bubbles: true }));
  await wait(() => hg.api.getState().selectedDramaId === secondSeason.id, "第二季详情");
  assert(hgContext.root.querySelectorAll(".hg-episode").length === 3 && hgContext.root.querySelector('[aria-label="切换季"]').value === secondSeason.id, "切换季刷新季 ID 与对应选集");
  await hg.api.playEpisode(1);
  await wait(() => hgContext.root.querySelector("video")?.readyState >= 2, "第二季第一集首帧");
  hgContext.root.querySelector("video").pause();
  assert(calls.some(call => call.method === "hongguo.playback.open" && call.params.dramaId === secondSeason.id), "切换季后使用新季 ID 播放");
  const pausedVideo = hgContext.root.querySelector("video");
  pausedVideo.currentTime = 3.5;
  pausedVideo.playbackRate = 1.5;
  await wait(() => !pausedVideo.seeking && pausedVideo.readyState >= 3, "红果暂停后定位");
  const toggle = hgContext.root.querySelector(".hg-stream-toggle");
  const menu = hgContext.root.querySelector(".hg-stream-menu");
  hgContext.host.style.width = "287px";
  const playerBox = pausedVideo.getBoundingClientRect();
  assert(menu.hidden && toggle.clientWidth === 24 && !hgContext.root.querySelector(".hg-playback-chrome select")
    && hgContext.root.querySelector(".hg-playback-chrome").clientHeight <= 42, "窄屏只保留一行标题与图标");
  toggle.click();
  const menuBox = menu.getBoundingClientRect();
  assert(!menu.hidden && menuBox.left >= playerBox.left && menuBox.right <= playerBox.right
    && menuBox.bottom <= playerBox.bottom && menu.querySelectorAll('[aria-checked="true"]').length === 2,
    "画质与线路共用菜单，两个分组各自勾选且不溢出");
  const press = key => hgContext.root.activeElement.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key }));
  press("ArrowDown");
  assert(hgContext.root.activeElement.dataset.quality === "0", "方向键移动焦点");
  press("Escape");
  assert(menu.hidden && hgContext.root.activeElement === toggle && hg.api.getState().playing, "Escape 仅关闭菜单");
  toggle.click();
  hgContext.root.querySelector(".hg-playback-back").focus();
  assert(menu.hidden, "焦点移出自动关闭菜单");
  toggle.click();
  pausedVideo.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  assert(menu.hidden, "点视频区域收起菜单");
  hgContext.host.style.width = "360px";
  const selectStream = async (key, value) => {
    toggle.click();
    const input = menu.querySelector(`[data-${key}="${value}"]`);
    const before = pausedVideo.currentSrc;
    assert(input && !input.disabled, key + " 可用");
    input.click();
    assert(menu.hidden, "选择后收起菜单");
    await wait(() => pausedVideo.currentSrc && pausedVideo.currentSrc !== before && !pausedVideo.seeking
      && pausedVideo.readyState >= 3, key + " 切换完成");
    assert(pausedVideo.paused && Math.abs(pausedVideo.currentTime - 3.5) < .1 && pausedVideo.playbackRate === 1.5,
      key + " 保留暂停、进度和倍速");
    assert(input.getAttribute("aria-checked") === "true", "切换后更新勾选");
  };
  await selectStream("quality", "1");
  await selectStream("route", "proxy");
  assert(hg.api.getState().diagnostics.activeQuality.height === 720
    && hg.api.getState().diagnostics.route === "proxy", "换线路不改变手动清晰度");
  await selectStream("route", "direct");
  pausedVideo.playbackRate = 1;
  hgContext.root.querySelector('[aria-label="返回选集"]').click();
  hgContext.root.querySelector('[aria-label="返回"]').click();
  assert(hg.api.getState().view === "search" && hgContext.root.querySelectorAll(".hg-result").length === 2, "切换季与播放后返回原搜索结果");
  hgContext.root.querySelector('[aria-label="返回"]').click();

  holdHongguoDetail = true;
  const firstDetail = hg.api.openById(drama.id);
  await wait(() => pendingHongguoDetails.has(drama.id), "旧季详情请求");
  const latestDetail = hg.api.openById(secondSeason.id);
  await wait(() => pendingHongguoDetails.has(secondSeason.id), "新季详情请求");
  pendingHongguoDetails.get(secondSeason.id)(dramaDetail(secondSeason));
  await latestDetail;
  pendingHongguoDetails.get(drama.id)(dramaDetail(drama));
  await firstDetail;
  assert(hg.api.getState().selectedDramaId === secondSeason.id, "迟到的旧季详情不覆盖新季");
  holdHongguoDetail = false;

  await hg.api.openById("123");
  assert(hg.api.getState().selectedDramaId === "123", "红果 ID 直达和详情 API");
  holdHongguoPlayback = true;
  const cancelledPlayback = hg.api.playEpisode(1);
  await wait(() => pendingHongguoPlayback, "在途播放请求");
  const beforeCancelledFetch = calls.filter(call => call.method === "hongguo.playback.hls.fetch").length;
  hg.api.clearVideo();
  pendingHongguoPlayback({
    playbackId: "cancelled-hg",
    episode: 1,
    streamMode: "local-hls",
    hlsUrl: "https://agent-companion.local/hls/cancelled-hg/index.m3u8"
  });
  await cancelledPlayback;
  await delay(50);
  assert(hg.api.getState().view === "detail" && !hg.api.getState().playing
    && calls.filter(call => call.method === "hongguo.playback.hls.fetch").length === beforeCancelledFetch, "红果取消的迟到播放不复活视图或启动本地 HLS");
  holdHongguoPlayback = false;
  stallHongguo = true;
  await hg.api.playEpisode(1);
  await wait(() => hgContext.root.querySelector("video")?.readyState >= 2, "红果本地 HLS 首帧");
  const hgVideo = hgContext.root.querySelector("video");
  await wait(() => hgVideo.currentTime > 2.8 && hgVideo.readyState < 3, "红果第二片断流");
  await wait(() => hgVideo.currentTime > 3.2, "红果重连后越过卡点");
  hgVideo.pause();
  const recovered = calls.filter(call => call.method === "hongguo.playback.switch" && call.params.recover);
  assert(recovered.length === 1 && Math.abs(recovered[0].params.startSeconds - 3) < .2
    && hgContext.root.querySelector('[data-quality="auto"]').textContent.includes("720p"),
    "断流只重连一次，自动降低码率并从卡点续播");
  assert(hg.api.getState().diagnostics.streamMode === "local-hls", "红果使用统一本地 HLS 播放管线");
  hgContext.host.hidden = true;
  hg.visibilityChanged({ visible: false, reason: "inline-collapse" });
  await delay(80);
  hgContext.host.hidden = false;
  hg.visibilityChanged({ visible: true });
  assert(hgContext.root.querySelector("video") === hgVideo && hg.api.getState().playing, "红果 inline 隐藏重开保留播放实例");
  const beforeNextEpisode = calls.filter(call => call.method === "hongguo.playback.open").length;
  hgVideo.dispatchEvent(new Event("ended"));
  hgVideo.dispatchEvent(new Event("ended"));
  assert(calls.filter(call => call.method === "hongguo.playback.open").length === beforeNextEpisode + 1
    && hg.api.getState().view === "loading", "红果零等待自动续播且重复 ended 不重复切集");
  await wait(() => calls.some((call) => call.method === "hongguo.playback.open" && call.params.episode === 2), "红果下一集");
  await wait(() => hgContext.root.querySelector("video")?.readyState >= 2, "红果第二集首帧");
  hgContext.root.querySelector("video").pause();
  const beforeLastEpisode = calls.filter(call => call.method === "hongguo.playback.open").length;
  hgContext.root.querySelector("video").dispatchEvent(new Event("ended"));
  assert(hgContext.root.querySelector(".hg-autoplay").textContent.includes("已经是最后一集")
    && calls.filter(call => call.method === "hongguo.playback.open").length === beforeLastEpisode, "最后一集不续播不存在的选集");
  // 单次 error 触发原地自愈；耗尽恢复预算后进入错误页且不依赖 Emby 状态。
  hgContext.root.querySelector("video").dispatchEvent(new Event("error"));
  assert(hg.api.getState().view === "playback", "红果单次解码异常原地自愈不直接摔错误页");
  for (let attempt = 0; attempt < 4 && hg.api.getState().view === "playback"; attempt += 1) {
    hgContext.root.querySelector("video")?.dispatchEvent(new Event("error"));
  }
  assert(hg.api.getState().view === "error", "红果恢复预算耗尽后展示独立错误页");

  failHongguoInit = true;
  await hg.api.playEpisode(1);
  await wait(() => hg.api.getState().view === "error", "首片失败后停止重连");
  const alternative = hgContext.root.querySelector(".hg-error-actions .primary");
  assert(hgContext.root.textContent.includes("模拟首片失败") && alternative.textContent === "用代理重试",
    "首片失败保留后台原因，允许切换线路");
  failHongguoInit = false;
  alternative.click();
  await wait(() => hgContext.root.querySelector("video")?.readyState >= 2, "经代理重试首帧");
  assert(hg.api.getState().diagnostics.route === "proxy" && !hgContext.root.querySelector(".hg-playback-status .hg-spinner"),
    "换线路重试且不叠加第二个转圈");
  hg.api.clearVideo();

  hongguoHomeMode = "fail";
  const failedHomeContext = context("hongguo");
  const failedHome = mountHongguo(failedHomeContext);
  await wait(() => failedHomeContext.root.querySelector('[data-home-error="true"]'), "推荐局部失败提示");
  assert(failedHome.api.getState().view === "home" && failedHomeContext.root.querySelector(".hg-search-form")
    && failedHomeContext.root.textContent.includes("我的片单"), "推荐失败仍保留搜索与片单，不显示整卡错误页");
  failedHomeContext.root.querySelector(".hg-search-input").value = "推荐失败后搜索";
  failedHomeContext.root.querySelector(".hg-search-form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await wait(() => hongguoSearches.has("推荐失败后搜索"), "推荐失败后的独立搜索");
  hongguoSearches.get("推荐失败后搜索").resolve({ items: [drama], hasMore: false });
  await wait(() => failedHomeContext.root.querySelector(".hg-result"), "推荐失败后搜索结果");
  assert(failedHome.api.getState().view === "search", "推荐失败不阻止独立搜索");
  await failedHome.api.openDrama(drama);
  await failedHome.api.playEpisode(1);
  await wait(() => failedHomeContext.root.querySelector("video")?.readyState >= 2, "推荐失败后播放首帧");
  const survivingVideo = failedHomeContext.root.querySelector("video");
  survivingVideo.pause();
  const beforeHomeRetry = calls.filter(call => call.method === "hongguo.home").length;
  await delay(1700);
  assert(failedHome.api.getState().playing && failedHomeContext.root.querySelector("video") === survivingVideo
    && calls.filter(call => call.method === "hongguo.home").length === beforeHomeRetry, "离开首页取消推荐后台重试，不打断搜索或播放");
  failedHome.api.clearVideo();
  failedHomeContext.root.querySelector('[aria-label="返回"]').click();
  failedHomeContext.root.querySelector('[aria-label="返回"]').click();
  hongguoHomeMode = "normal";
  failedHomeContext.root.querySelector('[data-home-error="true"] button').click();
  await wait(() => failedHome.api.getState().featuredCount === 1 && !failedHomeContext.root.querySelector('[data-home-error="true"]'), "推荐重试成功");
  assert(failedHome.api.getState().view === "home", "局部重试恢复推荐并保持首页可用");

  hongguoHomeMode = "hold";
  const lateHomeContext = context("hongguo");
  const lateHome = mountHongguo(lateHomeContext);
  await wait(() => pendingHongguoHome, "在途推荐请求");
  assert(lateHomeContext.root.querySelector(".hg-search-form"), "推荐尚未返回时搜索入口即可使用");
  await lateHome.api.openDrama(drama);
  await lateHome.api.playEpisode(1);
  await wait(() => lateHomeContext.root.querySelector("video")?.readyState >= 2, "推荐在途时播放首帧");
  lateHomeContext.root.querySelector("video").pause();
  pendingHongguoHome.reject(new Error("迟到推荐失败"));
  await delay(50);
  assert(lateHome.api.getState().view === "playback" && lateHome.api.getState().playing, "迟到推荐失败不会复活首页或销毁播放");
  hongguoHomeMode = "normal";
  // 推荐在途时被打开选集取消：回到首页重新加载，而不是停在「暂无推荐」
  const beforeReturnHome = calls.filter(call => call.method === "hongguo.home").length;
  lateHome.api.clearVideo();
  for (let step = 0; step < 3 && lateHome.api.getState().view !== "home"; step += 1) lateHomeContext.root.querySelector('[aria-label="返回"]')?.click();
  await wait(() => lateHome.api.getState().view === "home" && lateHome.api.getState().featuredCount === 1, "回到首页重新加载推荐");
  assert(calls.filter(call => call.method === "hongguo.home").length === beforeReturnHome + 1 && !lateHomeContext.root.textContent.includes("暂无推荐"), "被取消的推荐只补加载一次");

  // 我的片单超过 3 部时折叠
  hongguoListOverride = Array.from({ length: 5 }, (value, index) => ({ ...drama, id: String(9001 + index), name: `片单 ${index + 1}` }));
  const listContext = context("hongguo");
  const listCard = mountHongguo(listContext);
  await wait(() => listCard.api.getState().listCount === 5 && listContext.root.querySelector(".hg-list-toggle"), "片单折叠按钮");
  assert(listContext.root.querySelectorAll(".hg-list-row").length === 3 && listContext.root.querySelector(".hg-list-toggle").textContent === "展开全部 5 部", "片单默认只列 3 部");
  listContext.root.querySelector(".hg-list-toggle").click();
  assert(listContext.root.querySelectorAll(".hg-list-row").length === 5 && listContext.root.querySelector(".hg-list-toggle").textContent === "收起", "展开后列出全部");
  listContext.root.querySelector(".hg-list-toggle").click();
  assert(listContext.root.querySelectorAll(".hg-list-row").length === 3, "收起后回到 3 部");
  hongguoListOverride = null;

  // 下滑加载更多遇 FEED_EXPIRED（如后台重启/重连）时静默重建推荐流并增量追加，不重建滚动容器也不弹回顶部。
  const page1 = Array.from({ length: 10 }, (_v, idx) => ({ ...drama, id: String(8001 + idx), name: `推荐 ${idx + 1}` }));
  const page2 = Array.from({ length: 4 }, (_v, idx) => ({ ...drama, id: String(8101 + idx), name: `续页 ${idx + 1}` }));
  const page3 = Array.from({ length: 2 }, (_v, idx) => ({ ...drama, id: String(8201 + idx), name: `尾页 ${idx + 1}` }));
  let feedHomeCalls = 0;
  hongguoHomeHandler = () => {
    feedHomeCalls += 1;
    return { items: page1, cursor: feedHomeCalls === 1 ? "stale-cursor" : "fresh-cursor", hasMore: true, total: 10 };
  };
  hongguoFeedHandler = (params) => {
    if (params.cursor === "stale-cursor") {
      throw Object.assign(new Error("推荐流已更新，请重新加载"), { code: "FEED_EXPIRED", retryable: true });
    }
    if (params.cursor === "fresh-cursor") {
      return { items: page2, cursor: "page2-cursor", hasMore: true, total: 14 };
    }
    if (params.cursor === "page2-cursor") {
      return { items: page3, cursor: null, hasMore: false, total: 16 };
    }
    return { items: [], cursor: null, hasMore: false, total: 16 };
  };
  const feedContext = context("hongguo");
  const feedCard = mountHongguo(feedContext);
  await wait(() => feedCard.api.getState().featuredCount === 10 && feedContext.root.querySelector(".hg-scroll"), "分页推荐首屏");
  const feedScroll = feedContext.root.querySelector(".hg-scroll");
  assert(feedScroll.scrollHeight > feedScroll.clientHeight + 200, "分页推荐首屏可纵向滚动");
  const nearBottom = feedScroll.scrollHeight - feedScroll.clientHeight - 40;
  feedScroll.scrollTop = nearBottom;
  feedScroll.dispatchEvent(new Event("scroll"));
  await wait(() => feedCard.api.getState().featuredCount === 14, "FEED_EXPIRED 静默重建并推进下一页");
  assert(
    feedContext.root.querySelector(".hg-scroll") === feedScroll
      && Math.abs(feedScroll.scrollTop - nearBottom) <= 2
      && !feedContext.root.textContent.includes("正在加载推荐")
      && feedCard.api.getState().homeLoading === false,
    "FEED_EXPIRED 原地追加不重建滚动容器也不弹回顶部"
  );
  const secondBottom = feedScroll.scrollHeight - feedScroll.clientHeight - 40;
  feedScroll.scrollTop = secondBottom;
  feedScroll.dispatchEvent(new Event("scroll"));
  await wait(() => feedCard.api.getState().featuredCount === 16 && !feedCard.api.getState().feedHasMore, "正常分页原地追加尾页");
  assert(
    feedContext.root.querySelector(".hg-scroll") === feedScroll
      && Math.abs(feedScroll.scrollTop - secondBottom) <= 2,
    "正常下滑加载更多保留同一滚动容器与 scrollTop"
  );
  hongguoHomeHandler = null;
  hongguoFeedHandler = null;

  emby.api.dispatch("back");
  mode = "local-hls";
  emby.api.dispatch("showSearch", { query: "媒体", items: [movie] });
  embyContext.root.querySelector(".emby-list-button").click();
  await wait(() => embyContext.root.querySelector("video")?.readyState >= 2, "Emby 本地 HLS 首帧");
  await wait(() => embyContext.root.querySelector("video track")?.track?.mode === "showing" && embyContext.root.querySelector("video track").track.cues?.length > 0, "Emby 本地 HLS 字幕显示");
  assert(calls.some((call) => call.method === "emby.playback.hls.fetch"), "Emby 本地 HLS 走统一分片通道");
  const secondContext = context("emby");
  const second = mountEmby(secondContext);
  await wait(() => second.api.getState().view === "home", "第二个 Emby");
  assert(second.api.getState().playing === false && emby.api.getState().playing, "同一卡片两个实例状态独立");

  // 耗尽 hls-player 媒体自愈预算后进入错误页并保留诊断。
  for (let attempt = 0; attempt < 5 && emby.api.getState().view === "playback"; attempt += 1) {
    embyContext.root.querySelector("video")?.dispatchEvent(new Event("error"));
  }
  assert(
    emby.api.getState().view === "error"
      && emby.api.getState().playbackDiagnostics?.mediaRecoveries === 3,
    "Emby HLS 失败保留诊断并显示重试界面"
  );

  mode = "native";
  emby.api.dispatch("showSearch", { query: "媒体", items: [movie] });
  embyContext.root.querySelector(".emby-list-button").click();
  await wait(() => embyContext.root.querySelector("video")?.readyState >= 2, "CDP 拦截原生直放首帧");
  const nativeVideo = embyContext.root.querySelector("video");
  assert(nativeVideo.currentSrc.startsWith("https://agent-companion.invalid/"), "原生直放不经 MSE/RPC");
  emby.visibilityChanged({ visible: false, reason: "inline-collapse" });
  emby.visibilityChanged({ visible: true });
  assert(embyContext.root.querySelector("video") === nativeVideo, "原生直放隐藏后保留同一视频元素");
  emby.api.dispatch("back");
  mode = "native-missing";
  emby.api.dispatch("showSearch", { query: "媒体", items: [movie] });
  embyContext.root.querySelector(".emby-list-button").click();
  await wait(() => embyContext.root.querySelector("video")?.currentSrc.startsWith("blob:") && embyContext.root.querySelector("video").readyState >= 2, "原生加载失败自动降级本地 HLS");
  assert(calls.some((call) => call.method === "emby.playback.fallback"), "原生直放失败触发 playback.fallback");

  embyContext.controller.abort();
  hgContext.controller.abort();
  secondContext.controller.abort();
  failedHomeContext.controller.abort();
  lateHomeContext.controller.abort();
  listContext.controller.abort();
  feedContext.controller.abort();
  await Promise.all([emby.dispose(), hg.dispose(), second.dispose(), failedHome.dispose(), lateHome.dispose(), listCard.dispose(), feedCard.dispose()]);
  assert(embyContext.root.childNodes.length === 0, "卸载移除业务 DOM");
  assert(hgContext.root.childNodes.length === 0, "红果卸载移除业务 DOM");
  assert(embyContext.effects.diagnostics().active === 0, "卸载回收平台副作用");
  assert(hgContext.effects.diagnostics().active === 0, "红果卸载回收平台副作用");
  const afterDispose = calls.length;
  hg.api.setVideoSource(`${base}/clip.mp4`);
  emby.api.dispatch("previewPlayback");
  await delay(100);
  assert(calls.length === afterDispose && embyContext.root.childNodes.length === 0, "旧 API 不复活已卸载实例");
  assert(errors.length === 0, `没有未隔离异常：${errors.join(", ")}`);
  assert(hlsScriptLoads === 1, `两张媒体卡、多次播放只加载一次共享 HLS（实际 ${hlsScriptLoads} 次）`);
  checks.push("共享 HLS 每个页面只加载一次");
  return { checks, rpcCalls: calls.length, errors, hlsLoads: hlsScriptLoads };
}
globalThis.__mediaResult = run().then((result) => ({ ok: true, ...result }), (error) => ({ ok: false, error: error.stack, calls: calls.slice(-12), errors, checks }));
