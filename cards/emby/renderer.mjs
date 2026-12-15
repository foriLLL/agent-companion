import {
  createHlsPlayer,
  createMediaScope,
  createMediaUi,
  probeMediaCapabilities,
  requireInterceptMediaUrl
} from "../../sdk/renderer-media.mjs";
import { createTranslator } from "../../sdk/renderer.mjs";
import { cardStyles } from "./styles.mjs";

export const titles = Object.freeze({ en: "Emby" });

// <video> 回到应有位置之前 currentTime 不可信（还是 0）：首次续播的 seek 要等 MANIFEST_PARSED /
// loadedmetadata 才应用（慢启动的 HLS 可能超过 10 秒），字幕重启与缓存恢复也要等 restore 落地。
// 这段时间里进度与停止上报用待恢复的位置，不能用 0 覆盖服务器上的续播点。返回秒数；null 表示可以信 currentTime。
export function pendingPlaybackPosition(playback) {
  if (!playback || playback.mediaReady === true) return null;
  const restore = Number(playback.restorePlaybackState?.currentTime);
  if (Number.isFinite(restore) && restore > 0) return restore;
  if (playback.initialPositionApplied === true) return null;
  const start = Number(playback.startPositionTicks || 0) / 10_000_000;
  return Number.isFinite(start) && start > 0 ? start : null;
}

export function mount(ctx) {
  const locale = ctx.locale ?? "zh-CN";
  const t = ctx.t ?? createTranslator(locale);
  const scope = createMediaScope(ctx);
  const { rpc, requestRpc, cancelRpc, listen, unlisten, setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame, queueMicrotask, createObjectURL, revokeObjectURL, isDisposed } = scope;
  const ui = createMediaUi(scope, { locale });
  const { makeElement, makeToolbarIcon, makeFullscreenButton, rpcError, toRpcError, decodeBase64, responseBytes } = ui;
  // 共享 HLS 播放器（首次播放时才加载、每个页面只加载一次）与宿主声明的媒体传输策略都来自平台的 ctx.media。
  const hlsPlayer = createHlsPlayer(scope, ui, ctx.media);
  const shadow = ctx.root;
  shadow.innerHTML = `<style>${cardStyles}</style><section class="panel emby-card" data-card="emby" aria-label="${t("Emby 媒体库", "Emby Library")}"><div class="emby-app" aria-live="polite"></div></section>`;
  const embyApp = shadow.querySelector(".emby-app");
  let refreshEmbyImages = () => {};
  const embyState = {
    view: "loading",
    connected: false,
    config: { baseUrl: "", username: "", serverId: "", userId: "" },
    loadingLabel: t("正在检查 Emby 连接…", "Checking Emby connection…"),
    inlineError: "",
    home: { views: [], resume: [], latest: [] },
    servers: [],
    addingServer: false,
    pendingServerInput: "",
    pendingUsernameInput: "",
    libraryStack: [],
    libraryItems: [],
    libraryTotal: 0,
    libraryLoadingMore: false,
    searchQuery: "",
    searchItems: [],
    searching: false,
    searchReturnView: "home",
    seriesItem: null,
    seriesReturnView: "home",
    seasons: [],
    selectedSeasonId: null,
    episodes: [],
    sourceOptions: [],
    playback: null,
    previousRoute: null,
    error: null,
    retry: null,
    scrollPositions: new Map()
  };
  let searchTimer = null;
  let searchGeneration = 0;
  // 首页与媒体库请求的代际：重新加载、换文件夹、切换 / 移除服务器、登出时递增，迟到的旧结果直接丢弃。
  let homeGeneration = 0;
  let libraryGeneration = 0;
  let searchRequestId = null;
  let progressTimer = null;
  let volumeReportTimer = null;
  let activeHlsPlayer = null;
  let lastPlaybackDiagnostics = null;
  let playbackStopping = false;
  // 播完界面的自动下一集倒计时；播放页重建（字幕切换重启等）或拆掉媒体时一并取消。
  let cancelAutoNextCountdown = null;
  let subtitleRequestId = null;
  let subtitleObjectUrl = null;
  let fallbackSubtitleTrack = null;
  let fallbackSubtitleVideo = null;
  const subtitleObjectUrls = new Set();
  let subtitlePreference = null;
  let subtitleSwitching = false;
  // 按 seriesId 记住用户选中的源（sourceKey），会话级，退出 Codex 不保留（与字幕偏好一致）。
  const sourcePreferences = new Map();
  let episodeContextRequestId = null;
  const imageCache = new Map();
  const imageLoads = new Map();
  const imageRequests = new Set();
  const imageLoadQueue = [];
  let imageCacheBytes = 0;
  let activeImageLoads = 0;
  let imageLoadGeneration = 0;
  const MAX_IMAGE_COUNT = 50;
  const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
  const MAX_CONCURRENT_IMAGE_LOADS = 4;
  const releaseImageCache = () => {
    for (const entry of imageCache.values()) revokeObjectURL(entry.url);
    imageCache.clear();
    imageCacheBytes = 0;
  };

  const trimImageCache = () => {
    // 未超限时直接返回：否则每张图加载完都全扫一次 DOM 建 Set
    // （60+ 海报的媒体库页就是 60 次全扫，O(n²)）。
    if (imageCache.size <= MAX_IMAGE_COUNT && imageCacheBytes <= MAX_IMAGE_BYTES) return;
    const activeUrls = new Set(
      [...embyApp.querySelectorAll("img[src]")].map((image) => image.src).filter(Boolean)
    );
    let protectedCount = 0;
    while (
      (imageCache.size > MAX_IMAGE_COUNT || imageCacheBytes > MAX_IMAGE_BYTES)
      && protectedCount < imageCache.size
    ) {
      const oldestKey = imageCache.keys().next().value;
      const oldest = imageCache.get(oldestKey);
      if (activeUrls.has(oldest.url)) {
        imageCache.delete(oldestKey);
        imageCache.set(oldestKey, oldest);
        protectedCount += 1;
        continue;
      }
      imageCache.delete(oldestKey);
      imageCacheBytes -= oldest.size;
      revokeObjectURL(oldest.url);
      protectedCount = 0;
    }
  };

  const drainImageLoadQueue = () => {
    while (activeImageLoads < MAX_CONCURRENT_IMAGE_LOADS && imageLoadQueue.length > 0) {
      const task = imageLoadQueue.shift();
      if (task.generation !== imageLoadGeneration) {
        task.reject(rpcError("ABORTED", "图片加载已取消", true));
        continue;
      }
      activeImageLoads += 1;
      Promise.resolve()
        .then(task.operation)
        .then(task.resolve, task.reject)
        .finally(() => {
          activeImageLoads -= 1;
          drainImageLoadQueue();
        });
    }
  };

  const scheduleImageLoad = (operation, generation) => new Promise((resolve, reject) => {
    imageLoadQueue.push({ operation, generation, resolve, reject });
    drainImageLoadQueue();
  });

  const cancelImageLoads = () => {
    imageLoadGeneration += 1;
    const error = rpcError("ABORTED", "图片加载已取消", true);
    for (const task of imageLoadQueue.splice(0)) task.reject(error);
    imageLoads.clear();
  };

  const imageRetryDelay = (milliseconds, generation) => new Promise((resolve, reject) => {
    setTimeout(() => {
      if (generation === imageLoadGeneration) resolve();
      else reject(rpcError("ABORTED", "图片加载已取消", true));
    }, milliseconds);
  });

  const requestImageResource = async (reference, generation) => {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (generation !== imageLoadGeneration) throw rpcError("ABORTED", "图片加载已取消", true);
      try {
        return await scheduleImageLoad(async () => {
          const request = requestRpc("resource.load", {
            url: reference,
            responseType: "arraybuffer",
            resourceType: "image"
          }, { timeoutMs: 30_000 });
          imageRequests.add(request.id);
          try {
            return await request.promise;
          } finally {
            imageRequests.delete(request.id);
          }
        }, generation);
      } catch (errorValue) {
        lastError = toRpcError(errorValue);
        if (attempt === 2 || lastError.retryable !== true || generation !== imageLoadGeneration) throw lastError;
        await imageRetryDelay(250 * (attempt + 1), generation);
      }
    }
    throw lastError;
  };

  const canvasToBlob = (canvas) => {
    if (typeof canvas.convertToBlob === "function") {
      return canvas.convertToBlob({ type: "image/webp", quality: .82 });
    }
    return new Promise((resolve) => canvas.toBlob(resolve, "image/webp", .82));
  };

  const optimizeImageBlob = async (sourceBlob, item, kind) => {
    let bitmap;
    let fallbackUrl = null;
    try {
      if (typeof createImageBitmap === "function") {
        try {
          bitmap = await createImageBitmap(sourceBlob);
        } catch {
          // 部分合法图片可由 <img> 解码，但 createImageBitmap 会拒绝；继续走兼容解码。
        }
      }
      if (!bitmap) {
        fallbackUrl = createObjectURL(sourceBlob);
        bitmap = new Image();
        bitmap.src = fallbackUrl;
        await bitmap.decode();
      }
      // tile 为首页媒体库 16:9 小方块；海报按 80px 宽的 2x 屏尺寸输出。
      const targetWidth = kind === "backdrop" ? 600 : kind === "tile" ? 320 : 160;
      const targetHeight = kind === "backdrop" ? 338 : kind === "tile" ? 180 : 240;
      const isLibraryTemplate = kind !== "backdrop"
        && item?.type === "CollectionFolder"
        && bitmap.width / Math.max(1, bitmap.height) > 1.4;
      const region = isLibraryTemplate
        ? { x: 0, y: bitmap.height * .25, width: bitmap.width, height: bitmap.height * .60 }
        : { x: 0, y: 0, width: bitmap.width, height: bitmap.height };
      const targetRatio = targetWidth / targetHeight;
      const regionRatio = region.width / region.height;
      let sourceX = region.x;
      let sourceY = region.y;
      let sourceWidth = region.width;
      let sourceHeight = region.height;
      if (regionRatio > targetRatio) {
        sourceWidth = region.height * targetRatio;
        sourceX += (region.width - sourceWidth) / 2;
      } else {
        sourceHeight = region.width / targetRatio;
        // 竖版封面裁成横图时偏上取景，人物面部通常位于上部。
        sourceY += (region.height - sourceHeight) * (kind === "tile" ? .22 : .5);
      }
      const canvas = typeof OffscreenCanvas === "function"
        ? new OffscreenCanvas(targetWidth, targetHeight)
        : Object.assign(document.createElement("canvas"), { width: targetWidth, height: targetHeight });
      const context = canvas.getContext("2d", { alpha: false });
      if (!context) return sourceBlob;
      context.drawImage(
        bitmap,
        sourceX,
        sourceY,
        sourceWidth,
        sourceHeight,
        0,
        0,
        targetWidth,
        targetHeight
      );
      return await canvasToBlob(canvas) || sourceBlob;
    } catch {
      return sourceBlob;
    } finally {
      bitmap?.close?.();
      if (fallbackUrl) revokeObjectURL(fallbackUrl);
    }
  };

  const imageReference = (item, kind = "primary") => {
    if (!item || typeof item !== "object") return null;
    return kind === "backdrop"
      ? item.backdropUrl || item.imageUrl || null
      : item.imageUrl || item.backdropUrl || null;
  };

  const applyImageEntry = (img, entry) => {
    listen(img, "load", () => {
      img.dataset.imageState = "loaded";
    }, { once: true });
    listen(img, "error", () => {
      img.dataset.imageState = "failed";
    }, { once: true });
    img.src = entry.url;
  };

  const bindImage = (img, item, kind = "primary") => {
    const reference = imageReference(item, kind);
    if (!reference) return;
    // 记录绑定信息：host 重挂回 DOM 时 refreshEmbyImages 用它补绑/重试缺 src 的图。
    img.embyImageBinding = { item, kind };
    const profile = kind === "backdrop" ? "backdrop" : kind === "tile" ? "tile" : item?.type === "CollectionFolder" ? "library" : "primary";
    const key = `${profile}:${typeof reference === "string" ? reference : JSON.stringify(reference)}`;
    img.dataset.imageState = "loading";
    const cached = imageCache.get(key);
    if (cached) {
      imageCache.delete(key);
      imageCache.set(key, cached);
      applyImageEntry(img, cached);
      // 缓存命中说明字节就在内存（blob URL）：直接置 loaded，不等 load 事件淡入。
      // 否则每次视图重建（加载更多 / 切 tab / stale 刷新）所有已显示的海报都会
      // 从 opacity:0 重播一遍 120ms 渐显，肉眼可见地齐闪。
      img.dataset.imageState = "loaded";
      return;
    }
    const generation = imageLoadGeneration;
    let loading = imageLoads.get(key);
    if (!loading) {
      const pending = (async () => {
        const result = await requestImageResource(reference, generation);
        if (isDisposed() || generation !== imageLoadGeneration) throw rpcError("ABORTED", "图片加载已取消", true);
        const bytes = responseBytes(result);
        if (!bytes.byteLength) throw rpcError("EMPTY_IMAGE", "Emby 返回了空图片");
        const sourceBlob = new Blob([bytes], { type: result.contentType || "image/jpeg" });
        const blob = await optimizeImageBlob(sourceBlob, item, kind);
        const entry = { url: createObjectURL(blob), size: blob.size };
        imageCache.set(key, entry);
        imageCacheBytes += entry.size;
        return entry;
      })();
      loading = pending.finally(() => {
        if (imageLoads.get(key) === loading) imageLoads.delete(key);
      });
      imageLoads.set(key, loading);
    }
    loading.then((entry) => {
      if (isDisposed() || generation !== imageLoadGeneration) return;
      // Summary 折叠 / 切会话时 host 会暂时脱离 DOM。即使此刻 disconnected 也必须
      // 把 Blob URL 写回原节点（entry 已在缓存，写 src 无副作用），否则重新挂载后
      // 这些位置会永久停在占位图。
      applyImageEntry(img, entry);
      queueMicrotask(trimImageCache);
    }).catch((errorValue) => {
      if (img.isConnected && generation === imageLoadGeneration) {
        img.dataset.imageState = "failed";
        console.warn("[agent-companion] Emby 图片加载失败", {
          item: item?.name || item?.id || "unknown",
          code: toRpcError(errorValue).code
        });
      }
    });
  };

  // host 重挂回 DOM 时补绑没有 src 的图：覆盖加载途中 detach 被跳过的（现在 then
  // 已无条件写回，主要是加载失败/被取消且未进缓存的）——按绑定时记录的 item 重试。
  refreshEmbyImages = () => {
    for (const img of embyApp.querySelectorAll("img")) {
      if (img.getAttribute("src") || !img.embyImageBinding) continue;
      bindImage(img, img.embyImageBinding.item, img.embyImageBinding.kind);
    }
  };

  const rememberScroll = () => {
    const scroller = embyApp.querySelector(".emby-scroll[data-scroll-key]");
    if (scroller) embyState.scrollPositions.set(scroller.dataset.scrollKey, scroller.scrollTop);
  };

  const restoreScroll = () => {
    const scroller = embyApp.querySelector(".emby-scroll[data-scroll-key]");
    if (!scroller) return;
    const top = embyState.scrollPositions.get(scroller.dataset.scrollKey) ?? 0;
    requestAnimationFrame(() => {
      if (scroller.isConnected) scroller.scrollTop = top;
    });
  };

  const formatDuration = (ticks) => {
    const seconds = Math.max(0, Math.round(Number(ticks || 0) / 10_000_000));
    if (!seconds) return "";
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    return `${minutes}:${String(remainder).padStart(2, "0")}`;
  };

  const itemMeta = (item) => {
    const parts = [];
    if (item.type) parts.push(item.type === "Series" ? t("剧集", "Series") : item.type === "Movie" ? t("电影", "Movie") : item.type === "Episode" ? t("单集", "Episode") : t("视频", "Video"));
    if (item.productionYear) parts.push(String(item.productionYear));
    const duration = formatDuration(item.runtimeTicks);
    if (duration) parts.push(duration);
    return parts.join(" · ");
  };

  const safePercent = (value) => Math.max(0, Math.min(100, Number(value || 0)));

  const makeIconButton = (label, icon, onClick) => {
    const button = makeElement("button", "emby-icon-button");
    button.type = "button";
    button.setAttribute("aria-label", label);
    button.title = label;
    button.append(makeToolbarIcon(icon));
    listen(button, "click", onClick);
    return button;
  };

  const makeSearchField = (options = {}) => {
    const form = makeElement("form", "emby-search-wrap");
    form.setAttribute("role", "search");
    const input = makeElement("input", "emby-search-input");
    input.type = "search";
    input.placeholder = options.placeholder || t("搜索电影、剧集或单集", "Search movies, shows, or episodes");
    input.setAttribute("aria-label", t("搜索 Emby 媒体", "Search Emby media"));
    input.value = options.value || "";
    const submit = makeIconButton(t("搜索媒体", "Search media"), "search", () => {});
    submit.type = "submit";
    submit.classList.add("emby-search-submit");
    form.append(input, submit);
    listen(form, "submit", (event) => {
      event.preventDefault();
      options.onSubmit?.(input.value);
    });
    // IME 组词期间不触发搜索：中文/日文等输入法在 compositionstart..compositionend
    // 之间会连续 fire input 事件，此时查询是半成品。等 compositionend 再回调一次，
    // 避免用未完成的拼音发请求、以及后续重渲染打断组词。
    let composing = false;
    listen(input, "compositionstart", () => { composing = true; });
    listen(input, "compositionend", () => {
      composing = false;
      options.onInput?.(input.value);
    });
    listen(input, "input", () => {
      if (composing) return;
      options.onInput?.(input.value);
    });
    listen(input, "keydown", (event) => {
      if (event.key === "Escape" && options.onEscape) {
        event.preventDefault();
        options.onEscape();
      }
      event.stopPropagation();
    });
    return { form, input };
  };

  const makeToolbar = (title, options = {}) => {
    const toolbar = makeElement("header", "emby-toolbar");
    if (options.back) toolbar.append(makeIconButton(t("返回", "Back"), "back", options.back));
    if (options.searchField) toolbar.append(makeSearchField(options.searchField).form);
    else {
      toolbar.append(makeElement("h2", "emby-toolbar-title", title));
      if (options.search) toolbar.append(makeIconButton(t("搜索媒体", "Search media"), "search", options.search));
    }
    if (options.serverAvatar) toolbar.append(makeServerAvatar(options.serverAvatar));
    if (options.servers) toolbar.append(makeIconButton(t("切换 Emby 服务器", "Switch Emby server"), "servers", options.servers));
    if (options.logout) toolbar.append(makeIconButton(t("退出 Emby", "Sign out of Emby"), "logout", options.logout));
    return toolbar;
  };

  const makeEmpty = (text) => makeElement("div", "emby-empty", text);

  const renderLoading = () => {
    const view = makeElement("div", "emby-view emby-center");
    view.dataset.view = "loading";
    view.append(makeElement("div", "emby-spinner"), makeElement("span", "", embyState.loadingLabel));
    return view;
  };

  const renderDisconnected = () => {
    const view = makeElement("div", "emby-view");
    view.dataset.view = "disconnected";
    const form = makeElement("form", "emby-login");
    const brand = makeElement("div", "emby-brand");
    const brandCopy = makeElement("div");
    brandCopy.append(makeElement("strong", "", "Emby"), makeElement("span", "emby-muted", t("连接你的个人媒体库", "Connect to your media server")));
    brand.append(makeElement("div", "emby-mark", "E"), brandCopy);

    const serverLabel = makeElement("label", "emby-field", t("服务器地址", "Server URL"));
    const serverInput = makeElement("input", "emby-input");
    serverInput.name = "server";
    serverInput.type = "url";
    serverInput.required = true;
    // autocomplete="url" 不是合法 token（spec 无此值，浏览器直接忽略），不设即可。
    serverInput.placeholder = "https://emby.example.com";
    serverInput.value = embyState.addingServer
      ? (embyState.pendingServerInput || "")
      : (embyState.config.baseUrl || "");
    serverLabel.append(serverInput);

    const usernameLabel = makeElement("label", "emby-field", t("用户名", "Username"));
    const usernameInput = makeElement("input", "emby-input");
    usernameInput.name = "username";
    usernameInput.required = true;
    usernameInput.autocomplete = "username";
    usernameInput.value = embyState.addingServer
      ? (embyState.pendingUsernameInput || "")
      : (embyState.config.username || "");
    usernameLabel.append(usernameInput);

    const passwordLabel = makeElement("label", "emby-field", t("密码", "Password"));
    const passwordInput = makeElement("input", "emby-input");
    passwordInput.name = "password";
    passwordInput.type = "password";
    passwordInput.autocomplete = "current-password";
    passwordLabel.append(passwordInput);

    const error = makeElement("p", "emby-inline-error", embyState.inlineError || "");
    const submit = makeElement("button", "emby-button primary", t("连接", "Connect"));
    submit.type = "submit";
    form.append(brand, serverLabel, usernameLabel, passwordLabel, error, submit);
    if (embyState.servers.length > 0) {
      const cancel = makeElement("button", "emby-button", embyState.connected ? t("取消", "Cancel") : t("查看已保存服务器", "Saved servers"));
      cancel.type = "button";
      listen(cancel, "click", () => {
        embyState.addingServer = false;
        embyState.pendingServerInput = "";
        embyState.pendingUsernameInput = "";
        embyState.inlineError = "";
        embyState.view = "servers";
        renderEmby();
      });
      form.append(cancel);
    }
    listen(form, "submit", async (event) => {
      event.preventDefault();
      embyState.inlineError = "";
      const baseUrl = serverInput.value.trim();
      const username = usernameInput.value.trim();
      submit.disabled = true;
      submit.textContent = t("连接中…", "Connecting…");
      try {
        const result = await rpc("auth.login", {
          baseUrl,
          username,
          password: passwordInput.value
        }, { timeoutMs: 20_000 });
        passwordInput.value = "";
        Object.assign(embyState.config, result || {});
        embyState.addingServer = false;
        embyState.pendingServerInput = "";
        embyState.pendingUsernameInput = "";
        embyState.connected = Boolean(result?.connected);
        if (!embyState.connected) throw rpcError("AUTH_FAILED", t("服务器未确认登录状态", "Server did not confirm sign-in"));
        await loadServers();
        await loadHome(true);
      } catch (errorValue) {
        const errorObject = toRpcError(errorValue);
        passwordInput.value = "";
        // 保留用户已填的地址/用户名，登录失败后不必从头再输（新增服务器时尤其重要）。
        if (embyState.addingServer) {
          embyState.pendingServerInput = baseUrl;
          embyState.pendingUsernameInput = username;
        }
        embyState.connected = false;
        embyState.inlineError = errorObject.message || t("连接失败，请检查地址和账号", "Connection failed. Check URL and credentials.");
        if (!isDisposed()) renderEmby();
      }
    });
    view.append(form);
    return view;
  };

  // 首页右上角的服务器头像：用户名首字母 + 稳定配色，悬停可见完整的 主机 · 用户。
  const makeServerAvatar = ({ server, onClick }) => {
    const label = server ? `${serverTitle(server)}${server.username ? ` · ${server.username}` : ""}` : t("Emby 服务器", "Emby Server");
    const button = makeElement("button", "emby-server-avatar");
    button.type = "button";
    button.setAttribute("aria-label", t("切换 Emby 服务器（当前：{label}）", "Switch Emby server (current: {label})", { label }));
    button.title = label;
    const seed = [...(server?.key || server?.baseUrl || "emby")].reduce((sum, char) => sum + char.charCodeAt(0), 0);
    // 只从饱和度适中的几种色相里取，避免算出橄榄、土黄等发灰的颜色。
    button.style.setProperty("--emby-avatar-hue", String([212, 248, 276, 328, 6, 168, 194][seed % 7]));
    button.textContent = (server?.username || serverTitle(server) || "E").trim().charAt(0).toUpperCase() || "E";
    listen(button, "click", onClick);
    return button;
  };

  const makeSection = (title, className = "") => {
    const section = makeElement("section", `emby-section${className ? ` ${className}` : ""}`);
    section.append(makeElement("h3", "emby-section-title", title));
    return section;
  };

  const episodeCode = (item) => item?.type === "Episode" && item.indexNumber
    ? `${item.parentIndexNumber ? `S${item.parentIndexNumber}` : ""}E${item.indexNumber}`
    : "";

  const remainingLabel = (item) => {
    const runtime = Number(item?.runtimeTicks || 0);
    if (!runtime) return "";
    const position = Number(item.positionTicks || 0) || runtime * safePercent(item.progressPercent) / 100;
    const minutes = Math.max(1, Math.round((runtime - position) / 600_000_000));
    return minutes >= 60
      ? t("剩余 {h} 小时 {m} 分", "{h}h {m}m left", { h: Math.floor(minutes / 60), m: minutes % 60 })
      : t("剩余 {m} 分钟", "{m}m left", { m: minutes });
  };

  // 继续观看：16:9 横滑卡片，底部渐变上叠剧名、集数与剩余时长，底边为进度条。
  const makeResumeCard = (item) => {
    const button = makeElement("button", "emby-media-button emby-resume");
    button.type = "button";
    const title = item.seriesName || item.name || t("继续播放", "Resume");
    button.title = item.seriesName && item.name ? `${item.seriesName} · ${item.name}` : title;
    const image = makeElement("img");
    image.alt = "";
    bindImage(image, item, "backdrop");
    const copy = makeElement("span", "emby-resume-copy");
    copy.append(makeElement("span", "emby-resume-name", title));
    // 单集名单独一行；集数与剩余时长放最后一行，避免长标题把剩余时长挤出可视区。
    if (item.seriesName && item.name) copy.append(makeElement("span", "emby-resume-episode", item.name));
    const meta = [episodeCode(item), remainingLabel(item)].filter(Boolean).join(" · ");
    if (meta) copy.append(makeElement("span", "emby-resume-meta", meta));
    const progress = makeElement("span", "emby-progress");
    const progressFill = makeElement("span");
    progressFill.style.width = `${safePercent(item.progressPercent)}%`;
    progress.append(progressFill);
    button.append(image, makeElement("span", "emby-resume-play"), copy, progress);
    listen(button, "click", () => openItem(item));
    return button;
  };

  // 媒体库只是分类入口：两列 16:9 小方块，名称压在图上，比竖版海报省约三分之二高度。
  const makeLibraryTile = (item) => {
    const button = makeElement("button", "emby-library-tile");
    button.type = "button";
    button.title = item.name || t("媒体库", "Library");
    if (imageReference(item, "primary")) {
      const image = makeElement("img");
      image.alt = "";
      bindImage(image, item, "tile");
      button.append(image);
    }
    button.append(makeElement("span", "emby-library-name", item.name || t("媒体库", "Library")));
    listen(button, "click", () => openItem(item));
    return button;
  };

  const posterMeta = (item) => [
    item.productionYear ? String(item.productionYear) : "",
    item.type === "Series" ? t("剧集", "Series") : item.type === "Movie" ? t("电影", "Movie") : ""
  ].filter(Boolean).join(" · ");

  const makePosterButton = (item, options = {}) => {
    const button = makeElement("button", "emby-poster-button");
    button.type = "button";
    button.title = item.name || t("打开媒体", "Open media");
    const poster = makeElement("div", "emby-poster");
    if (imageReference(item, "primary")) {
      const image = makeElement("img");
      image.alt = "";
      bindImage(image, item);
      poster.append(image);
    } else {
      // 无封面的条目（文件夹/合集最常见）给兜底图标，不再只显示灰色渐变块。
      const folderish = ["CollectionFolder", "Folder", "BoxSet", "Season", "Series"].includes(item?.type);
      const fallback = makeElement("span", "emby-poster-fallback");
      fallback.append(makeToolbarIcon(folderish ? "folder" : "film"));
      poster.append(fallback);
    }
    if (item.played) poster.append(makeElement("span", "emby-badge", t("已看", "Watched")));
    button.append(poster, makeElement("span", "emby-poster-name", item.name || t("未命名", "Untitled")));
    const meta = options.meta ? posterMeta(item) : "";
    if (meta) button.append(makeElement("span", "emby-poster-meta", meta));
    listen(button, "click", () => openItem(item));
    return button;
  };

  const renderHome = () => {
    const view = makeElement("div", "emby-view");
    view.dataset.view = "home";
    const activeServer = embyState.servers.find((entry) => entry.active);
    const openServers = () => {
      rememberScroll();
      embyState.view = "servers";
      renderEmby();
    };
    view.append(makeToolbar("Emby", {
      searchField: {
        value: embyState.searchQuery,
        onSubmit: (query) => {
          if (!query.trim()) return;
          embyState.searchQuery = query;
          rememberScroll();
          embyState.searchReturnView = "home";
          embyState.view = "search";
          renderEmby({ focusSearch: true });
          runSearch(query);
        }
      },
      // 当前服务器只保留一个入口；悬停/读屏可获得完整的 主机 · 用户。
      serverAvatar: { server: activeServer, onClick: openServers }
    }));
    const scroll = makeElement("div", "emby-scroll emby-content");
    scroll.dataset.scrollKey = "home";

    // 继续观看最常用，放在最上方；没有记录时整段不显示。
    if (embyState.home.resume.length) {
      const resumeSection = makeSection(t("继续观看", "Continue Watching"));
      const row = makeElement("div", "emby-row emby-resume-row");
      for (const item of embyState.home.resume) row.append(makeResumeCard(item));
      resumeSection.append(row);
      scroll.append(resumeSection);
    }

    const librariesSection = makeSection(t("媒体库", "Libraries"));
    if (embyState.home.views.length) {
      // 超过 4 个时改为两行横滑，避免媒体库多时把下方内容推出首屏。
      const tiles = makeElement("div", embyState.home.views.length > 4 ? "emby-row emby-library-tiles" : "emby-library-tiles");
      for (const item of embyState.home.views) tiles.append(makeLibraryTile(item));
      librariesSection.append(tiles);
    } else {
      librariesSection.append(makeEmpty(t("服务器没有可浏览的媒体库", "No browsable libraries on this server")));
    }

    const recentSection = makeSection(t("最近添加", "Recently Added"));
    if (embyState.home.latest.length) {
      const row = makeElement("div", "emby-row emby-poster-row");
      for (const item of embyState.home.latest) row.append(makePosterButton(item, { meta: true }));
      recentSection.append(row);
    } else {
      recentSection.append(makeEmpty(t("媒体库暂无视频内容", "No videos in library yet")));
    }
    scroll.append(librariesSection, recentSection);
    view.append(scroll);
    return view;
  };

  const serverTitle = (server) => {
    try {
      return new URL(server?.baseUrl).host || server?.baseUrl || t("Emby 服务器", "Emby Server");
    } catch {
      return server?.baseUrl || t("Emby 服务器", "Emby Server");
    }
  };

  // 切换/移除服务器时清空上一台服务器的浏览态，避免把 A 的搜索/剧集/媒体库数据
  // 带进 B 的视图（点进去会用 A 的 item id 去打 B 而报错）。
  const resetEmbyBrowseState = () => {
    homeGeneration += 1;
    libraryGeneration += 1;
    embyState.home = { views: [], resume: [], latest: [] };
    embyState.libraryStack = [];
    embyState.libraryItems = [];
    embyState.libraryTotal = 0;
    embyState.libraryLoadingMore = false;
    embyState.searchQuery = "";
    embyState.searchItems = [];
    embyState.searching = false;
    embyState.searchReturnView = "home";
    embyState.seriesItem = null;
    embyState.seriesReturnView = "home";
    embyState.seasons = [];
    embyState.selectedSeasonId = null;
    embyState.episodes = [];
    embyState.sourceOptions = [];
    embyState.previousRoute = null;
    embyState.scrollPositions.clear();
  };

  const switchEmbyServer = async (server) => {
    if (!server?.key) return;
    embyState.loadingLabel = t("正在切换到 {server}…", "Switching to {server}…", { server: serverTitle(server) });
    resetEmbyBrowseState();
    embyState.view = "loading";
    renderEmby();
    try {
      const result = await rpc("servers.switch", { serverKey: server.key }, { timeoutMs: 20_000 });
      Object.assign(embyState.config, result || {});
      embyState.connected = Boolean(result?.connected);
      await loadServers();
      if (embyState.connected) await loadHome(false);
      else {
        embyState.addingServer = false;
        embyState.inlineError = t("这个服务器的登录已失效，请重新输入密码", "Session expired for this server. Enter your password again.");
        embyState.view = "disconnected";
        renderEmby();
      }
    } catch (errorValue) {
      showError(errorValue, () => switchEmbyServer(server), "servers");
    }
  };

  const removeCurrentEmbyServer = async () => {
    const server = embyState.servers.find((entry) => entry.active);
    if (!server?.key) return;
    const message = t("移除 {server}（{user}）？", "Remove {server} ({user})?", { server: serverTitle(server), user: server.username || t("未知用户", "Unknown user") });
    const confirmed = typeof ctx.confirmAction === "function"
      ? await ctx.confirmAction({ title: t("移除服务器？", "Remove server?"), message, confirmLabel: t("移除", "Remove"), destructive: true })
      : confirm(message);
    if (!confirmed || isDisposed()) return;
    embyState.loadingLabel = t("正在移除 {server}…", "Removing {server}…", { server: serverTitle(server) });
    resetEmbyBrowseState();
    embyState.view = "loading";
    renderEmby();
    try {
      const result = await rpc("servers.remove", { serverKey: server.key }, { timeoutMs: 20_000 });
      Object.assign(embyState.config, result || {});
      embyState.connected = Boolean(result?.connected);
      await loadServers();
      if (embyState.connected) await loadHome(false);
      else {
        embyState.view = embyState.servers.length > 0 ? "servers" : "disconnected";
        renderEmby();
      }
    } catch (errorValue) {
      showError(errorValue, removeCurrentEmbyServer, "servers");
    }
  };

  const renderServers = () => {
    const view = makeElement("div", "emby-view");
    view.dataset.view = "servers";
    view.append(makeToolbar(t("Emby 服务器", "Emby Servers"), {
      back: () => {
        embyState.view = embyState.connected ? "home" : "disconnected";
        renderEmby();
      }
    }));
    const scroll = makeElement("div", "emby-scroll emby-server-list");
    for (const server of embyState.servers) {
      const button = makeElement("button", "emby-list-button");
      button.type = "button";
      button.setAttribute("aria-current", String(Boolean(server.active)));
      const dot = makeElement("span", `emby-server-dot${server.connected ? " connected" : ""}`);
      const copy = makeElement("span", "emby-list-copy");
      copy.append(
        makeElement("span", "emby-list-name", serverTitle(server)),
        makeElement("span", "emby-list-meta", `${server.username || t("未知用户", "Unknown user")}${server.active ? t(" · 当前", " · Active") : ""}${server.connected ? "" : t(" · 需登录", " · Sign in required")}`)
      );
      button.append(dot, copy);
      listen(button, "click", () => switchEmbyServer(server));
      scroll.append(button);
    }
    if (!embyState.servers.length) scroll.append(makeEmpty(t("还没有保存的 Emby 服务器", "No saved Emby servers yet")));
    const actions = makeElement("div", "emby-server-actions");
    const add = makeElement("button", "emby-button primary", t("添加 Emby 服务器", "Add Emby Server"));
    add.type = "button";
    listen(add, "click", () => {
      embyState.addingServer = true;
      embyState.pendingServerInput = "";
      embyState.pendingUsernameInput = "";
      embyState.inlineError = "";
      embyState.view = "disconnected";
      renderEmby();
    });
    actions.append(add);
    if (embyState.connected) {
      const disconnect = makeElement("button", "emby-button", t("退出当前服务器", "Sign out"));
      disconnect.type = "button";
      listen(disconnect, "click", logoutEmby);
      actions.append(disconnect);
    }
    if (embyState.servers.some((server) => server.active)) {
      const remove = makeElement("button", "emby-button danger", t("移除当前服务器", "Remove server"));
      remove.type = "button";
      listen(remove, "click", removeCurrentEmbyServer);
      actions.append(remove);
    }
    view.append(scroll, actions);
    return view;
  };

  const loadLibrary = async (folder, { append = false, stack = null } = {}) => {
    if (!folder?.id) return;
    const previousView = embyState.view;
    const startIndex = append ? embyState.libraryItems.length : 0;
    // 换文件夹（含返回上级）让进行中的加载与「加载更多」作废；加载更多只沿用当前代际。
    const generation = append ? libraryGeneration : ++libraryGeneration;
    // 加载更多的结果只追加回发起时的那个文件夹列表：期间离开了媒体库页就丢弃，不把用户拉回来。
    const stale = () => isDisposed() || generation !== libraryGeneration || (append && (
      embyState.view !== "library" || embyState.libraryStack.at(-1)?.id !== folder.id
    ));
    if (append) {
      embyState.libraryLoadingMore = true;
      renderEmby();
    } else {
      embyState.libraryLoadingMore = false;
      embyState.loadingLabel = t("正在加载 {name}…", "Loading {name}…", { name: folder.name || t("媒体库", "library") });
      embyState.view = "loading";
      renderEmby();
    }
    try {
      const result = await rpc("library.get", { parentId: folder.id, startIndex, limit: 60 });
      if (stale()) {
        if (!isDisposed() && generation === libraryGeneration) embyState.libraryLoadingMore = false;
        return;
      }
      if (stack) embyState.libraryStack = stack;
      const items = Array.isArray(result?.items) ? result.items : [];
      embyState.libraryItems = append ? [...embyState.libraryItems, ...items] : items;
      embyState.libraryTotal = Math.max(embyState.libraryItems.length, Number(result?.totalRecordCount) || 0);
      embyState.libraryLoadingMore = false;
      embyState.view = "library";
      renderEmby();
    } catch (errorValue) {
      if (stale()) {
        if (!isDisposed() && generation === libraryGeneration) embyState.libraryLoadingMore = false;
        return;
      }
      embyState.libraryLoadingMore = false;
      showError(errorValue, () => loadLibrary(folder, { append, stack }), previousView);
    }
  };

  const renderLibrary = () => {
    const view = makeElement("div", "emby-view");
    view.dataset.view = "library";
    const folder = embyState.libraryStack.at(-1);
    view.append(makeToolbar(folder?.name || t("媒体库", "Library"), {
      back: () => {
        rememberScroll();
        if (embyState.libraryStack.length <= 1) {
          embyState.libraryStack = [];
          embyState.view = "home";
          renderEmby();
          return;
        }
        const stack = embyState.libraryStack.slice(0, -1);
        loadLibrary(stack.at(-1), { stack });
      },
      search: () => {
        rememberScroll();
        embyState.searchReturnView = "library";
        embyState.view = "search";
        renderEmby({ focusSearch: true });
      }
    }));
    const grid = makeElement("div", "emby-scroll emby-library-grid");
    grid.dataset.scrollKey = `library:${folder?.id || "unknown"}`;
    for (const item of embyState.libraryItems) grid.append(makePosterButton(item));
    if (!embyState.libraryItems.length) grid.append(makeEmpty(t("这个媒体库暂无内容", "This library is empty")));
    if (embyState.libraryItems.length < embyState.libraryTotal) {
      const more = makeElement("button", "emby-button emby-load-more", embyState.libraryLoadingMore ? t("加载中…", "Loading…") : t("加载更多", "Load more"));
      more.type = "button";
      more.disabled = embyState.libraryLoadingMore;
      listen(more, "click", () => loadLibrary(folder, { append: true }));
      grid.append(more);
    }
    view.append(grid);
    return view;
  };

  const makeResultButton = (item) => {
    const button = makeElement("button", "emby-list-button");
    button.type = "button";
    const poster = makeElement("span", "emby-list-poster", "Emby");
    const image = makeElement("img");
    image.alt = "";
    bindImage(image, item);
    poster.append(image);
    const copy = makeElement("span", "emby-list-copy");
    copy.append(
      makeElement("span", "emby-list-name", item.name || t("未命名", "Untitled")),
      makeElement("span", "emby-list-meta", itemMeta(item))
    );
    button.append(poster, copy);
    listen(button, "click", () => openItem(item));
    return button;
  };

  // 原地刷新搜索结果与状态行，不重建整个视图 —— 关键是不销毁正在输入的 <input>，
  // 否则会打断 IME 组词并把光标跳到末尾。仅当搜索视图已挂载时用它；否则退回整渲染。
  const updateSearchResults = () => {
    if (embyState.view !== "search") {
      renderEmby({ focusSearch: true });
      return;
    }
    const results = embyApp.querySelector(".emby-results");
    const status = embyApp.querySelector(".emby-search-status");
    if (!results) {
      renderEmby({ focusSearch: true });
      return;
    }
    if (status) {
      status.textContent = embyState.searching
        ? t("搜索中…", "Searching…")
        : embyState.searchQuery.trim().length < 2
          ? t("输入至少 2 个字符", "Type at least 2 characters")
          : t("{n} 条结果", "{n} results", { n: embyState.searchItems.length });
    }
    results.dataset.scrollKey = `search:${embyState.searchQuery}`;
    const children = embyState.searchItems.map((item) => makeResultButton(item));
    if (embyState.searchQuery.trim().length >= 2 && !embyState.searching && !embyState.searchItems.length) {
      children.push(makeEmpty(t("没有找到匹配内容", "No matching results")));
    }
    results.replaceChildren(...children);
  };

  const runSearch = async (query) => {
    const generation = ++searchGeneration;
    if (searchRequestId) {
      cancelRpc(searchRequestId, true);
      searchRequestId = null;
    }
    if (query.trim().length < 2) {
      embyState.searchItems = [];
      embyState.searching = false;
      updateSearchResults();
      return;
    }
    embyState.searching = true;
    const status = embyApp.querySelector(".emby-search-status");
    if (status) status.textContent = t("搜索中…", "Searching…");
    const request = requestRpc("search", { query: query.trim(), limit: 30 });
    searchRequestId = request.id;
    try {
      const result = await request.promise;
      if (isDisposed() || generation !== searchGeneration || embyState.view !== "search") return;
      embyState.searchItems = Array.isArray(result?.items) ? result.items.slice(0, 30) : [];
      embyState.searching = false;
      updateSearchResults();
    } catch (errorValue) {
      if (generation !== searchGeneration || isDisposed()) return;
      embyState.searching = false;
      showError(errorValue, () => runSearch(embyState.searchQuery), "search");
    } finally {
      if (searchRequestId === request.id) searchRequestId = null;
    }
  };

  const renderSearch = () => {
    const view = makeElement("div", "emby-view");
    view.dataset.view = "search";
    const toolbar = makeElement("header", "emby-toolbar");
    const goBack = () => {
      if (searchTimer) clearTimeout(searchTimer);
      if (searchRequestId) {
        cancelRpc(searchRequestId, true);
        searchRequestId = null;
      }
      searchGeneration += 1;
      rememberScroll();
      embyState.view = embyState.searchReturnView === "library" ? "library" : "home";
      renderEmby();
    };
    const handleInput = (query) => {
      embyState.searchQuery = query;
      if (searchTimer) clearTimeout(searchTimer);
      searchGeneration += 1;
      if (searchRequestId) {
        cancelRpc(searchRequestId, true);
        searchRequestId = null;
      }
      embyState.searching = false;
      const status = embyApp.querySelector(".emby-search-status");
      if (query.trim().length < 2) {
        embyState.searchItems = [];
        if (status) status.textContent = t("输入至少 2 个字符", "Type at least 2 characters");
        const results = embyApp.querySelector(".emby-results");
        results?.replaceChildren();
        return;
      }
      if (status) status.textContent = t("等待输入完成…", "Waiting for input…");
      searchTimer = setTimeout(() => runSearch(embyState.searchQuery), 300);
    };
    const { form } = makeSearchField({
      value: embyState.searchQuery,
      onInput: handleInput,
      onSubmit: (query) => {
        embyState.searchQuery = query;
        if (searchTimer) clearTimeout(searchTimer);
        runSearch(query);
      },
      onEscape: goBack
    });
    toolbar.append(makeIconButton(t("返回首页", "Back to home"), "back", goBack), form);
    view.append(toolbar);
    const status = makeElement(
      "div",
      "emby-search-status emby-muted",
      embyState.searching
        ? t("搜索中…", "Searching…")
        : embyState.searchQuery.trim().length < 2
          ? t("输入至少 2 个字符", "Type at least 2 characters")
          : t("{n} 条结果", "{n} results", { n: embyState.searchItems.length })
    );
    view.append(status);
    const scroll = makeElement("div", "emby-scroll emby-results");
    scroll.dataset.scrollKey = `search:${embyState.searchQuery}`;
    for (const item of embyState.searchItems) scroll.append(makeResultButton(item));
    if (embyState.searchQuery.trim().length >= 2 && !embyState.searching && !embyState.searchItems.length) {
      scroll.append(makeEmpty(t("没有找到匹配内容", "No matching results")));
    }
    view.append(scroll);
    return view;
  };

  const loadSeries = async (item, seasonId = null) => {
    rememberScroll();
    const previousView = embyState.view;
    if (!seasonId && ["home", "search", "library"].includes(previousView)) {
      embyState.seriesReturnView = previousView;
    }
    embyState.loadingLabel = seasonId ? t("正在加载选集…", "Loading episodes…") : t("正在加载剧集…", "Loading series…");
    embyState.view = "loading";
    renderEmby();
    try {
      const result = await rpc("series.get", {
        seriesId: item.id,
        seasonId,
        clientCapabilities: probeMediaCapabilities()
      });
      if (isDisposed()) return;
      embyState.seriesItem = item;
      embyState.seasons = Array.isArray(result?.seasons) ? result.seasons : [];
      embyState.selectedSeasonId = result?.selectedSeasonId || seasonId || embyState.seasons[0]?.id || null;
      embyState.episodes = Array.isArray(result?.episodes) ? result.episodes : [];
      embyState.sourceOptions = Array.isArray(result?.sourceOptions) ? result.sourceOptions : [];
      embyState.view = "series";
      renderEmby();
    } catch (errorValue) {
      showError(errorValue, () => loadSeries(item, seasonId), previousView);
    }
  };

  const renderSeries = () => {
    const view = makeElement("div", "emby-view");
    view.dataset.view = "series";
    view.append(makeToolbar(t("剧集与选集", "Series & Episodes"), {
      back: () => {
        rememberScroll();
        embyState.view = ["search", "library"].includes(embyState.seriesReturnView)
          ? embyState.seriesReturnView
          : "home";
        renderEmby();
      }
    }));
    const visual = makeElement("div", "emby-series-visual");
    const image = makeElement("img");
    image.alt = "";
    bindImage(image, embyState.seriesItem, "backdrop");
    visual.append(image, makeElement("div", "emby-series-title", embyState.seriesItem?.name || t("剧集", "Series")));
    view.append(visual);
    const chips = makeElement("div", "emby-chips");
    for (const season of embyState.seasons) {
      const chip = makeElement("button", "emby-chip", season.name || t("第 {n} 季", "Season {n}", { n: season.indexNumber || "?" }));
      chip.type = "button";
      chip.setAttribute("aria-selected", String(season.id === embyState.selectedSeasonId));
      listen(chip, "click", () => {
        if (season.id !== embyState.selectedSeasonId) loadSeries(embyState.seriesItem, season.id);
      });
      chips.append(chip);
    }
    view.append(chips);
    // 选源 chips：仅当该剧有多个可选源时显示。推荐项由后端按最高画质档、
    // 字幕可用性与端到端播放成本统一计算；用户点选后记入按 seriesId 的会话偏好。
    if (embyState.sourceOptions.length > 1) {
      const seriesId = embyState.seriesItem?.id;
      const recommended = embyState.sourceOptions.find((option) => option.recommended)
        ?? embyState.sourceOptions.find((option) => option.hasSubtitles)
        ?? embyState.sourceOptions[0];
      const activeKey = preferredSourceKey(seriesId) ?? recommended?.sourceKey;
      const sourceChips = makeElement("div", "emby-chips emby-source-chips");
      for (const option of embyState.sourceOptions) {
        const chip = makeElement("button", "emby-chip emby-source-chip", option.label || option.sourceKey);
        chip.type = "button";
        chip.dataset.sourceKey = option.sourceKey;
        chip.setAttribute("aria-selected", String(option.sourceKey === activeKey));
        if (!option.hasSubtitles) chip.title = t("该源没有字幕", "No subtitles for this source");
        listen(chip, "click", () => {
          if (preferredSourceKey(seriesId) === option.sourceKey) return;
          rememberSourcePreference(seriesId, option.sourceKey);
          renderEmby();
        });
        sourceChips.append(chip);
      }
      view.append(sourceChips);
    }
    const scroll = makeElement("div", "emby-scroll emby-episodes");
    scroll.dataset.scrollKey = `series:${embyState.seriesItem?.id || "unknown"}:${embyState.selectedSeasonId || "all"}`;
    if (!embyState.episodes.length) scroll.append(makeEmpty(t("这一季暂无可播放单集", "No playable episodes in this season")));
    for (const episode of embyState.episodes) {
      const button = makeElement("button", "emby-list-button emby-episode-button");
      button.type = "button";
      button.append(makeElement("span", "emby-episode-index", episode.indexNumber ? `E${episode.indexNumber}` : "▶"));
      const copy = makeElement("span", "emby-list-copy");
      copy.append(
        makeElement("span", "emby-list-name", episode.name || t("第 {n} 集", "Episode {n}", { n: episode.indexNumber || "?" })),
        makeElement("span", "emby-list-meta", [formatDuration(episode.runtimeTicks), episode.played ? t("已看", "Watched") : ""].filter(Boolean).join(" · "))
      );
      if (safePercent(episode.progressPercent) > 0) {
        const progress = makeElement("span", "emby-episode-progress");
        const fill = makeElement("span");
        fill.style.width = `${safePercent(episode.progressPercent)}%`;
        progress.append(fill);
        copy.append(progress);
      }
      button.append(copy);
      listen(button, "click", () => beginPlayback(episode));
      scroll.append(button);
    }
    view.append(scroll);
    return view;
  };

  // Codex 的 app:// 主页面通过 CSP 禁止连接 127.0.0.1。HLS 数据因此由
  const currentEmbyVideo = () => embyApp.querySelector(".emby-video");

  const playbackPayload = (eventName) => {
    const playback = embyState.playback;
    const embyVideo = currentEmbyVideo();
    if (!playback) return null;
    const positionSeconds = pendingPlaybackPosition(playback) ?? Number(embyVideo?.currentTime || 0);
    return {
      playbackId: playback.playbackId,
      itemId: playback.itemId,
      mediaSourceId: playback.mediaSourceId,
      playSessionId: playback.playSessionId,
      positionTicks: Math.max(0, Math.round(positionSeconds * 10_000_000)),
      isPaused: Boolean(embyVideo?.paused),
      isMuted: Boolean(embyVideo?.muted),
      volumeLevel: Math.max(0, Math.min(100, Math.round(Number(embyVideo?.volume ?? 1) * 100))),
      event: eventName
    };
  };

  const reportProgress = (eventName) => {
    if (isDisposed() || playbackStopping || !embyState.playback) return;
    const payload = playbackPayload(eventName);
    if (payload) rpc("playback.progress", payload, { timeoutMs: 5_000 }).catch(() => {});
  };

  const setSubtitleStatus = (message = "", retry = null) => {
    const status = embyApp.querySelector(".emby-subtitle-status");
    if (!status) return;
    status.textContent = message;
    status.hidden = !message;
    if (retry) {
      const button = makeElement("button", "emby-subtitle-retry", t("重试", "Retry"));
      button.type = "button";
      button.style.cssText = "margin-left:8px;color:inherit;text-decoration:underline;cursor:pointer";
      listen(button, "click", retry);
      status.append(button);
    }
  };

  const clearTextTrackCues = (textTrack) => {
    if (!textTrack) return;
    const prevMode = textTrack.mode;
    if (prevMode === "disabled") textTrack.mode = "hidden";
    const cues = textTrack.cues;
    if (cues) {
      for (let index = cues.length - 1; index >= 0; index -= 1) {
        try { textTrack.removeCue(cues[index]); } catch {}
      }
    }
    textTrack.mode = "disabled";
  };

  const parseWebVttTimestamp = (raw) => {
    const parts = String(raw || "").trim().split(":");
    if (parts.length < 2 || parts.length > 3) return NaN;
    const numbers = parts.map(Number);
    if (numbers.some((value) => !Number.isFinite(value) || value < 0)) return NaN;
    return numbers.length === 3
      ? numbers[0] * 3600 + numbers[1] * 60 + numbers[2]
      : numbers[0] * 60 + numbers[1];
  };

  const parseWebVttCues = (vttText) => {
    const cues = [];
    const blocks = String(vttText || "").replace(/\r\n?/g, "\n").split(/\n\s*\n/);
    for (const block of blocks) {
      const lines = block.split("\n");
      const timeIndex = lines.findIndex((line) => /^(?:\d{2,}:)?\d{2}:\d{2}\.\d{3}\s+-->\s+(?:\d{2,}:)?\d{2}:\d{2}\.\d{3}/.test(line.trim()));
      if (timeIndex < 0) continue;
      const match = /^((?:\d{2,}:)?\d{2}:\d{2}\.\d{3})\s+-->\s+((?:\d{2,}:)?\d{2}:\d{2}\.\d{3})/.exec(lines[timeIndex].trim());
      if (!match) continue;
      const start = parseWebVttTimestamp(match[1]);
      const end = parseWebVttTimestamp(match[2]);
      const body = lines.slice(timeIndex + 1).join("\n").trim();
      if (Number.isFinite(start) && Number.isFinite(end) && end > start && body) {
        cues.push({ start, end, body });
      }
    }
    return cues;
  };

  const applyInlineTextTrackFallback = (video, subtitle, text) => {
    if (typeof video?.addTextTrack !== "function" || typeof globalThis.VTTCue !== "function") return false;
    const cues = parseWebVttCues(text);
    const textTrack = (fallbackSubtitleVideo === video && fallbackSubtitleTrack)
      ? fallbackSubtitleTrack
      : video.addTextTrack("subtitles", subtitle.label, subtitle.language || "und");
    fallbackSubtitleTrack = textTrack;
    fallbackSubtitleVideo = video;
    clearTextTrackCues(textTrack);
    textTrack.mode = "showing";
    for (const cue of cues) {
      try {
        textTrack.addCue(new globalThis.VTTCue(cue.start, cue.end, cue.body));
      } catch {}
    }
    return true;
  };

  const hasActiveSubtitleTrack = (video) => Boolean(
    video && (video.querySelector("track[data-emby-subtitle]") || (fallbackSubtitleVideo === video && fallbackSubtitleTrack?.mode === "showing"))
  );

  const releaseSubtitleTrack = (video = currentEmbyVideo()) => {
    if (subtitleRequestId) cancelRpc(subtitleRequestId, true);
    subtitleRequestId = null;
    if (fallbackSubtitleTrack) {
      clearTextTrackCues(fallbackSubtitleTrack);
      fallbackSubtitleTrack = null;
      fallbackSubtitleVideo = null;
    }
    if (video) {
      for (const textTrack of video.textTracks || []) textTrack.mode = "disabled";
      for (const track of video.querySelectorAll("track[data-emby-subtitle]")) track.remove();
    }
    for (const url of subtitleObjectUrls) revokeObjectURL(url);
    subtitleObjectUrls.clear();
    subtitleObjectUrl = null;
  };

  const subtitleDescription = (subtitle) => {
    const flags = [];
    if (subtitle?.isForced) flags.push(t("强制", "Forced"));
    if (subtitle?.isHearingImpaired) flags.push(t("听障", "SDH"));
    if (subtitle?.isExternal) flags.push(t("外挂", "External"));
    return flags.join(" · ");
  };

  const rememberSubtitlePreference = (subtitle) => {
    subtitlePreference = subtitle
      ? {
          off: false,
          language: subtitle.language || "und",
          isForced: Boolean(subtitle.isForced),
          isHearingImpaired: Boolean(subtitle.isHearingImpaired)
        }
      : { off: true };
  };

  const preferredSubtitleIndex = (subtitles) => {
    if (!subtitlePreference) return undefined;
    if (subtitlePreference.off) return null;
    const exact = subtitles.find((subtitle) => (
      subtitle.language === subtitlePreference.language
      && Boolean(subtitle.isForced) === subtitlePreference.isForced
      && Boolean(subtitle.isHearingImpaired) === subtitlePreference.isHearingImpaired
    ));
    return (exact ?? subtitles.find((subtitle) => subtitle.language === subtitlePreference.language))?.index;
  };

  const rememberSourcePreference = (seriesId, sourceKey) => {
    if (!seriesId || !sourceKey) return;
    sourcePreferences.set(String(seriesId), String(sourceKey));
  };

  const preferredSourceKey = (seriesId) => {
    if (!seriesId) return undefined;
    return sourcePreferences.get(String(seriesId));
  };

  const syncSubtitleControls = (playback) => {
    const selected = playback?.selectedSubtitleIndex;
    const button = embyApp.querySelector(".emby-subtitle-button");
    const track = playback?.subtitles?.find((subtitle) => subtitle.index === selected);
    if (button) {
      button.title = track ? t("字幕：{label}", "Subtitles: {label}", { label: track.label }) : t("字幕：关闭", "Subtitles: Off");
      button.setAttribute("aria-label", button.title);
      const value = button.querySelector(".emby-subtitle-value");
      if (value) value.textContent = track?.label || t("关闭", "Off");
    }
    for (const option of embyApp.querySelectorAll(".emby-subtitle-option")) {
      const value = option.dataset.subtitleIndex === "off"
        ? null
        : Number(option.dataset.subtitleIndex);
      option.setAttribute("aria-checked", String(value === selected));
    }
  };

  const applyExternalSubtitle = async (video, playback, positionSeconds = Number(video.currentTime || 0)) => {
    if (subtitleRequestId) cancelRpc(subtitleRequestId, true);
    subtitleRequestId = null;
    if (playback.subtitleMode !== "external-vtt" || !Number.isSafeInteger(playback.selectedSubtitleIndex)) {
      releaseSubtitleTrack(video);
      syncSubtitleControls(playback);
      return;
    }
    const subtitle = playback.subtitles?.find((candidate) => candidate.index === playback.selectedSubtitleIndex);
    if (!subtitle) return;
    if (playback.subtitleLoadedIndex !== subtitle.index) {
      releaseSubtitleTrack(video);
      playback.subtitleWindows = new Map();
      playback.subtitleFull = false;
      playback.subtitleLoadedIndex = subtitle.index;
    }
    if (!hasActiveSubtitleTrack(video)) setSubtitleStatus(t("正在加载字幕…", "Loading subtitles…"));
    const request = requestRpc("playback.subtitle.load", {
      playbackId: playback.playbackId,
      subtitleStreamIndex: subtitle.index,
      positionTicks: Math.round(positionSeconds * 10_000_000)
    }, { timeoutMs: 60_000 });
    subtitleRequestId = request.id;
    try {
      const result = await request.promise;
      if (isDisposed() || embyState.playback !== playback || subtitleRequestId !== request.id) return;
      subtitleRequestId = null;
      let text = String(result?.data ?? "");
      if (result.window) {
        playback.subtitleWindows.set(result.window.from, result);
        if (playback.subtitleWindows.size > 3) playback.subtitleWindows.delete(playback.subtitleWindows.keys().next().value);
        // 相邻窗口有重叠：去掉 cue ID 后按时间行与正文去重，保持跨边界字幕连续。
        const cues = new Set();
        for (const part of [...playback.subtitleWindows.values()].sort((a, b) => a.window.from - b.window.from)) {
          for (const block of part.data.replace(/\r/g, "").split(/\n\s*\n/)) {
            const at = block.search(/^(?:\d{2,}:)?\d{2}:\d{2}\.\d{3} --> /m);
            if (at >= 0) cues.add(block.slice(at).trim());
          }
        }
        text = `WEBVTT\n\n${[...cues].join("\n\n")}\n`;
      } else playback.subtitleFull = true;
      if (fallbackSubtitleVideo === video && fallbackSubtitleTrack) {
        applyInlineTextTrackFallback(video, subtitle, text);
        setSubtitleStatus("");
        syncSubtitleControls(playback);
        return;
      }
      const blob = new Blob([text], { type: "text/vtt;charset=utf-8" });
      const nextUrl = createObjectURL(blob);
      subtitleObjectUrls.add(nextUrl);
      const track = document.createElement("track");
      track.dataset.embySubtitle = "true";
      track.kind = "subtitles";
      track.label = subtitle.label;
      track.srclang = subtitle.language || "und";
      track.src = nextUrl;
      track.default = true;
      // 浏览器完成解析前保留旧轨；新字幕可用后再换，后台预读不闪断当前字幕。
      const previousTracks = [...video.querySelectorAll("track[data-emby-subtitle]")];
      const previousUrl = subtitleObjectUrl;
      subtitleObjectUrl = nextUrl;
      const activateTrack = () => {
        if (!video.contains(track)) return;
        for (const previous of previousTracks) { previous.track.mode = "disabled"; previous.remove(); }
        if (previousUrl) { revokeObjectURL(previousUrl); subtitleObjectUrls.delete(previousUrl); }
        track.track.mode = "showing";
      };
      listen(track, "load", activateTrack, { once: true });
      listen(track, "error", () => {
        if (isDisposed() || embyState.playback !== playback || !video.contains(track)) return;
        track.track.mode = "disabled";
        track.remove();
        for (const previous of previousTracks) { previous.track.mode = "disabled"; previous.remove(); }
        if (previousUrl) { revokeObjectURL(previousUrl); subtitleObjectUrls.delete(previousUrl); }
        revokeObjectURL(nextUrl);
        subtitleObjectUrls.delete(nextUrl);
        if (subtitleObjectUrl === nextUrl) subtitleObjectUrl = null;
        if (applyInlineTextTrackFallback(video, subtitle, text)) {
          setSubtitleStatus("");
          syncSubtitleControls(playback);
          return;
        }
        setSubtitleStatus(t("字幕轨道加载失败", "Failed to load subtitle track"), () => {
          playback.subtitleRetryAfter = 0;
          void applyExternalSubtitle(video, playback);
        });
      }, { once: true });
      video.append(track);
      track.track.mode = previousTracks.length > 0 ? "hidden" : "showing";
      if (track.readyState === 2) activateTrack();
      setSubtitleStatus("");
      syncSubtitleControls(playback);
    } catch (errorValue) {
      if (isDisposed() || embyState.playback !== playback || subtitleRequestId !== request.id) return;
      subtitleRequestId = null;
      playback.subtitleRetryAfter = Date.now() + 30_000;
      setSubtitleStatus(t("字幕暂未就绪：{msg}", "Subtitles unavailable: {msg}", { msg: toRpcError(errorValue).message }), () => {
        playback.subtitleRetryAfter = 0;
        void applyExternalSubtitle(video, playback);
      });
      syncSubtitleControls(playback);
    }
  };

  let detachNativeError = null;

  const teardownPlaybackMedia = () => {
    cancelAutoNextCountdown?.();
    cancelAutoNextCountdown = null;
    scope.release(() => detachNativeError?.());
    detachNativeError = null;
    scope.release(() => activeHlsPlayer?.destroy?.());
    activeHlsPlayer = null;
    const video = currentEmbyVideo();
    releaseSubtitleTrack(video);
    if (video) {
      scope.release(() => video.pause());
      video.removeAttribute("src");
      scope.release(() => video.load());
    }
  };

  const switchEmbySubtitle = async (subtitleStreamIndex) => {
    if (subtitleSwitching || !embyState.playback) return;
    const playback = embyState.playback;
    const video = currentEmbyVideo();
    if (!video) return;
    const subtitle = subtitleStreamIndex === null
      ? null
      : playback.subtitles?.find((candidate) => candidate.index === subtitleStreamIndex);
    if (subtitleStreamIndex !== null && !subtitle) return;
    if (playback.mediaReady !== true) {
      playback.pendingSubtitleSelection = subtitleStreamIndex;
      playback.pendingSubtitlePaused = playback.restorePlaybackState?.paused ?? false;
      setSubtitleStatus(t("视频准备完成后切换字幕…", "Switching subtitles once video is ready…"));
      return;
    }
    const previous = {
      index: playback.selectedSubtitleIndex,
      mode: playback.subtitleMode
    };
    const restorePlaybackState = {
      paused: Object.prototype.hasOwnProperty.call(playback, "pendingSubtitlePaused")
        ? playback.pendingSubtitlePaused
        : video.paused,
      volume: video.volume,
      muted: video.muted,
      currentTime: Number(video.currentTime || 0)
    };
    delete playback.pendingSubtitlePaused;
    subtitleSwitching = true;
    setSubtitleStatus(subtitle?.mode === "burn-in" || previous.mode === "burn-in"
      ? t("正在切换字幕并恢复播放…", "Switching subtitles and resuming…")
      : t("正在切换字幕…", "Switching subtitles…"));
    try {
      const result = await rpc("playback.subtitle.select", {
        playbackId: playback.playbackId,
        subtitleStreamIndex,
        positionTicks: Math.max(0, Math.round(restorePlaybackState.currentTime * 10_000_000))
      }, { timeoutMs: 65_000 });
      if (isDisposed() || embyState.playback !== playback) return;
      Object.assign(playback, result);
      rememberSubtitlePreference(subtitle);
      if (result.restartRequired) {
        playback.restorePlaybackState = restorePlaybackState;
        playback.mediaReady = false;
        if (progressTimer) clearInterval(progressTimer);
        progressTimer = null;
        teardownPlaybackMedia();
        renderEmby();
      } else if (playback.subtitleMode === "external-vtt") {
        void applyExternalSubtitle(video, playback);
      } else {
        releaseSubtitleTrack(video);
        setSubtitleStatus("");
        syncSubtitleControls(playback);
      }
    } catch (errorValue) {
      if (isDisposed() || embyState.playback !== playback) return;
      playback.selectedSubtitleIndex = previous.index;
      playback.subtitleMode = previous.mode;
      setSubtitleStatus(t("字幕切换失败：{msg}", "Failed to switch subtitles: {msg}", { msg: toRpcError(errorValue).message }));
      syncSubtitleControls(playback);
    } finally {
      if (embyState.playback === playback) subtitleSwitching = false;
    }
  };

  const activatePlaybackState = (video, playback) => {
    if (isDisposed() || embyState.playback !== playback) return;
    let cancelPendingInitialSubtitle = null;
    if (!video.dataset.subtitleWindowListener) {
      video.dataset.subtitleWindowListener = "true";
      const refresh = (seeking = false) => {
        if (isDisposed() || embyState.playback !== playback || playback.subtitleMode !== "external-vtt" || playback.subtitleFull) return;
        if (!seeking && (subtitleRequestId || Date.now() < (playback.subtitleRetryAfter || 0))) return;
        // 若由播放/跳转提前触发字幕加载，立刻取消尚未触发的首帧延迟回调，避免后到回调取消在途字幕 RPC。
        cancelPendingInitialSubtitle?.();
        const position = Number(video.currentTime || 0);
        const windows = [...(playback.subtitleWindows?.values() ?? [])];
        const current = windows.find((part) => part.window.from <= position && position < part.window.until);
        if (!current) void applyExternalSubtitle(video, playback, position);
        else if (position >= current.window.until - 15 && !windows.some((part) => part.window.from === current.window.until)) {
          void applyExternalSubtitle(video, playback, current.window.until);
        }
      };
      listen(video, "timeupdate", () => refresh());
      listen(video, "seeking", () => refresh(true));
    }
    const restore = playback.restorePlaybackState;
    if (restore) {
      video.volume = Math.max(0, Math.min(1, Number(restore.volume ?? 1)));
      video.muted = Boolean(restore.muted);
      const currentTime = Number(restore.currentTime);
      if (Number.isFinite(currentTime) && currentTime > 0) video.currentTime = currentTime;
    }
    delete playback.restorePlaybackState;
    playback.mediaReady = true;
    playback.initialPositionApplied = true;
    if (!restore?.paused) video.play().catch(() => {});
    if (Object.prototype.hasOwnProperty.call(playback, "pendingSubtitleSelection")) {
      const pendingSubtitleSelection = playback.pendingSubtitleSelection;
      delete playback.pendingSubtitleSelection;
      queueMicrotask(() => {
        if (!isDisposed() && embyState.playback === playback) {
          void switchEmbySubtitle(pendingSubtitleSelection);
        }
      });
      return;
    }
    if (playback.subtitleMode === "external-vtt") {
      // 等首帧出画（loadeddata）后再拉外挂字幕，避免与起播视频分片争抢带宽；
      // 若期间已被 timeupdate/seeking 启动，不再重复取消重发。
      if (video.readyState >= 2) {
        void applyExternalSubtitle(video, playback);
      } else {
        let triggered = false;
        const cleanupTrigger = () => {
          triggered = true;
          clearTimeout(fallbackTimer);
          unlisten(video, "loadeddata", triggerSubtitleLoad);
          cancelPendingInitialSubtitle = null;
        };
        const triggerSubtitleLoad = () => {
          if (triggered) return;
          cleanupTrigger();
          if (isDisposed() || embyState.playback !== playback || playback.subtitleMode !== "external-vtt") return;
          if (subtitleRequestId || playback.subtitleFull || hasActiveSubtitleTrack(video)) return;
          void applyExternalSubtitle(video, playback);
        };
        const fallbackTimer = setTimeout(triggerSubtitleLoad, 1_500);
        cancelPendingInitialSubtitle = cleanupTrigger;
        listen(video, "loadeddata", triggerSubtitleLoad, { once: true });
      }
    } else {
      releaseSubtitleTrack(video);
      syncSubtitleControls(playback);
      setSubtitleStatus("");
    }
  };

  // 原生直放：<video> 直接请求拦截地址，Range 数据走 Chromium 网络栈，
  // 不经 RPC/Base64，也不占 MSE SourceBuffer 配额。
  const configureNativeVideo = async (video, playback, mediaUrl) => {
    video.src = mediaUrl;
    video.load();
    await new Promise((resolve, reject) => {
      if (video.readyState >= 1) {
        resolve();
        return;
      }
      const timeout = setTimeout(() => finish(reject, rpcError("MEDIA_METADATA_TIMEOUT", t("视频元数据加载超时", "Timed out loading video metadata"), true)), 15_000);
      const finish = (callback, value) => {
        clearTimeout(timeout);
        unlisten(video, "loadedmetadata", onMetadata);
        unlisten(video, "error", onError);
        callback(value);
      };
      const onMetadata = () => finish(resolve);
      const onError = () => finish(
        reject,
        rpcError("MEDIA_LOAD_FAILED", video.error?.message || t("原生视频加载失败", "Failed to load video"), true)
      );
      listen(video, "loadedmetadata", onMetadata, { once: true });
      listen(video, "error", onError, { once: true });
    });
    if (isDisposed() || embyState.playback !== playback) throw rpcError("ABORTED", "播放器已经关闭");
    const restoreTime = Number(playback.restorePlaybackState?.currentTime);
    const startTime = Number.isFinite(restoreTime) && restoreTime > 0
      ? restoreTime
      : Number(playback.startPositionTicks || 0) / 10_000_000;
    if (Number.isFinite(startTime) && startTime > 0) video.currentTime = startTime;
    return video;
  };

  const configureHls = (embyVideo, playback) => {
    scope.release(() => activeHlsPlayer?.destroy?.());
    activeHlsPlayer = null;
    lastPlaybackDiagnostics = null;
    const isLocalFmp4 = playback.streamMode === "local-hls";
    const restoreTime = Number(playback.restorePlaybackState?.currentTime);
    const startSeconds = Number.isFinite(restoreTime) && restoreTime > 0
      ? restoreTime
      : Number(playback.startPositionTicks || 0) / 10_000_000;
    activeHlsPlayer = hlsPlayer.attachHlsPlayer(embyVideo, {
      proxyUrl: playback.hlsProxyUrl || null,
      sourceUrl: playback.hlsUrl,
      isLocalFmp4,
      startSeconds,
      maxLevelHeight: isLocalFmp4 ? null : 720,
      rpcMethod: isLocalFmp4 ? "playback.hls.fetch" : "resource.load",
      playbackId: playback.playbackId,
      isStopping: () => playbackStopping || subtitleSwitching,
      onManifestParsed: () => {
        if (isDisposed() || embyState.playback !== playback) return;
        activatePlaybackState(embyVideo, playback);
      },
      onDiagnostics: (diagnostics) => {
        lastPlaybackDiagnostics = diagnostics;
      },
      onFailure: (errorObject) => showError(
        errorObject,
        () => beginPlayback(playback.item, true),
        embyState.previousRoute?.view || "home"
      )
    });
  };

  // 原生直放加载或解码失败时，将同一播放会话无感升级为本地 FFmpeg fMP4-HLS。
  const fallbackNativeToLocalHls = async (embyVideo, playback, { preserveState = false } = {}) => {
    scope.release(() => detachNativeError?.());
    detachNativeError = null;
    playback.nativeFallback = true;
    const currentSeconds = Number(embyVideo.currentTime || 0);
    const positionTicks = Number.isFinite(currentSeconds) && currentSeconds > 0
      ? Math.round(currentSeconds * 10_000_000)
      : Number(playback.startPositionTicks || 0);
    if (preserveState) {
      playback.restorePlaybackState = {
        paused: embyVideo.paused,
        volume: embyVideo.volume,
        muted: embyVideo.muted,
        currentTime: currentSeconds
      };
      playback.mediaReady = false;
    }
    embyVideo.removeAttribute("src");
    scope.release(() => embyVideo.load());
    const fallback = await rpc("playback.fallback", {
      playbackId: playback.playbackId,
      positionTicks
    }, { timeoutMs: 30_000 });
    if (isDisposed() || embyState.playback !== playback || embyState.view !== "playback") return;
    Object.assign(playback, fallback);
    const qualityEl = embyApp.querySelector(".emby-playback-quality");
    if (qualityEl && playback.qualityLabel) qualityEl.textContent = playback.qualityLabel;
    configureHls(embyVideo, playback);
  };

  const episodeContextMatches = (item) => (
    item?.type === "Episode"
    && embyState.seriesItem?.id === item.seriesId
    && embyState.selectedSeasonId === item.seasonId
    && embyState.episodes.some((episode) => episode.id === item.id)
  );

  const applyPlaybackEpisodeContext = (item, result) => {
    if (!item?.seriesId || !result) return;
    embyState.seriesItem = embyState.seriesItem?.id === item.seriesId
      ? embyState.seriesItem
      : {
          id: item.seriesId,
          name: item.seriesName || t("剧集", "Series"),
          type: "Series"
        };
    embyState.seasons = Array.isArray(result.seasons) ? result.seasons : [];
    embyState.selectedSeasonId = result.selectedSeasonId || item.seasonId || embyState.seasons[0]?.id || null;
    embyState.episodes = Array.isArray(result.episodes) ? result.episodes : [];
  };

  const fetchPlaybackEpisodeContext = (item, seasonId = item?.seasonId) => {
    if (item?.type !== "Episode" || !item.seriesId) return Promise.resolve(null);
    if (episodeContextRequestId) cancelRpc(episodeContextRequestId, true);
    const request = requestRpc("series.get", {
      seriesId: item.seriesId,
      seasonId: seasonId || undefined
    }, { timeoutMs: 30_000 });
    episodeContextRequestId = request.id;
    return request.promise.finally(() => {
      if (episodeContextRequestId === request.id) episodeContextRequestId = null;
    });
  };

  const currentEpisodeIndex = (itemId) => embyState.episodes.findIndex((episode) => episode.id === itemId);

  const adjacentEpisodeInSeason = (itemId, direction) => {
    const index = currentEpisodeIndex(itemId);
    return index >= 0 ? embyState.episodes[index + direction] || null : null;
  };

  const adjacentSeason = (direction) => {
    const index = embyState.seasons.findIndex((season) => season.id === embyState.selectedSeasonId);
    return index >= 0 ? embyState.seasons[index + direction] || null : null;
  };

  const hasAdjacentEpisode = (itemId, direction) => (
    Boolean(adjacentEpisodeInSeason(itemId, direction))
    || Boolean(adjacentSeason(direction))
  );

  const playbackEpisodeLabel = (item) => {
    const seasonNumber = Number(item?.parentIndexNumber);
    const episodeNumber = Number(item?.indexNumber);
    if (seasonNumber > 0 && episodeNumber > 0) return `S${seasonNumber} · E${episodeNumber}`;
    if (episodeNumber > 0) return t("第 {n} 集", "Episode {n}", { n: episodeNumber });
    return "";
  };

  const syncPlaybackEpisodeNavigation = (view = embyApp.querySelector(".emby-playback")) => {
    const playback = embyState.playback;
    if (!view || !playback) return;
    const item = playback.item;
    const nav = view.querySelector(".emby-playback-episode-nav");
    const previous = view.querySelector('[data-episode-direction="-1"]');
    const next = view.querySelector('[data-episode-direction="1"]');
    const picker = view.querySelector(".emby-episode-picker");
    const pickerLabel = view.querySelector(".emby-episode-picker-button");
    const pickerHeader = view.querySelector(".emby-episode-picker-header");
    const pickerGrid = view.querySelector(".emby-episode-picker-grid");
    const endedNext = view.querySelector(".emby-ended-next");
    const isEpisode = item?.type === "Episode";
    const hasContext = isEpisode && episodeContextMatches(item);
    // 整部剧只有一集可播时，选集/上一集/下一集都没有意义：整条导航隐藏。
    // （加载上下文期间 hasContext=false，先保持现状避免闪烁；hasContext 为真
    // 即表示当前集在 episodes 里，此时 episodes.length<=1 就是整部只有一集。）
    const singleEpisodeOnly = hasContext
      && (Array.isArray(embyState.seasons) ? embyState.seasons.length : 0) <= 1
      && (Array.isArray(embyState.episodes) ? embyState.episodes.length : 0) <= 1;
    if (nav) nav.hidden = !isEpisode || singleEpisodeOnly;
    if (picker) picker.hidden = !isEpisode || !item.seriesId || singleEpisodeOnly;
    if (endedNext) endedNext.hidden = !isEpisode;
    if (!isEpisode) return;

    // 选集里切到别的季浏览时，episodes 不再包含当前集：上一集/下一集沿用最后一次
    // 在当前季算出的可用性（playAdjacentEpisode 会先切回当前季再跳转）。
    if (hasContext) {
      playback.adjacent = { previous: hasAdjacentEpisode(item.id, -1), next: hasAdjacentEpisode(item.id, 1) };
    }
    const adjacent = playback.adjacent || { previous: false, next: false };
    if (previous) previous.disabled = !adjacent.previous;
    if (next) next.disabled = !adjacent.next;
    if (endedNext) endedNext.disabled = !adjacent.next;
    if (pickerLabel) {
      pickerLabel.textContent = hasContext && embyState.episodes.length ? t("共 {n} 集", "{n} eps", { n: embyState.episodes.length }) : "";
    }
    if (!pickerHeader || !pickerGrid) return;

    const sameSeries = embyState.seriesItem?.id === item.seriesId;
    const seasons = sameSeries ? embyState.seasons : [];
    pickerHeader.hidden = seasons.length <= 1;
    pickerHeader.replaceChildren();
    for (const season of seasons) {
      const chip = makeElement("button", "emby-episode-season", season.name || t("第 {n} 季", "Season {n}", { n: season.indexNumber || "?" }));
      chip.type = "button";
      chip.setAttribute("aria-selected", String(season.id === embyState.selectedSeasonId));
      listen(chip, "click", () => {
        if (season.id !== embyState.selectedSeasonId) void loadPlaybackSeason(season.id, playback);
      });
      pickerHeader.append(chip);
    }

    pickerGrid.replaceChildren();
    if (!sameSeries || !embyState.episodes.length) {
      delete pickerGrid.dataset.layout;
      pickerGrid.append(makeElement(
        "div",
        "emby-episode-picker-empty",
        episodeContextRequestId ? t("正在加载选集…", "Loading episodes…") : t("暂无可播放单集", "No playable episodes")
      ));
      return;
    }
    // 全有集号时用紧凑数字网格；缺少集号（如按标题命名的教学/合集）时自动切单列标题列表，避免长文本挤爆小格子。
    const useListLayout = embyState.episodes.some((episode) => !(Number(episode.indexNumber) > 0));
    pickerGrid.dataset.layout = useListLayout ? "list" : "grid";
    let current = null;
    for (let index = 0; index < embyState.episodes.length; index += 1) {
      const episode = embyState.episodes[index];
      const hasIndex = Number(episode.indexNumber) > 0;
      const button = makeElement(
        "button",
        "emby-episode-picker-item",
        useListLayout ? "" : String(episode.indexNumber)
      );
      if (useListLayout) {
        const displayIndex = hasIndex ? String(episode.indexNumber) : String(index + 1);
        const displayName = episode.name || t("第 {n} 集", "Episode {n}", { n: displayIndex });
        button.append(
          makeElement("span", "emby-episode-picker-index", displayIndex),
          makeElement("span", "emby-episode-picker-name", displayName)
        );
      }
      button.type = "button";
      button.title = [hasIndex ? t("第 {n} 集", "Episode {n}", { n: episode.indexNumber }) : "", episode.name].filter(Boolean).join(" · ");
      button.setAttribute("aria-label", button.title || t("播放", "Play"));
      button.setAttribute("aria-current", String(episode.id === playback.itemId));
      if (episode.played) button.dataset.played = "true";
      if (episode.id === playback.itemId) current = button;
      listen(button, "click", () => {
        if (episode.id !== playback.itemId) void beginPlayback(episode, true);
      });
      pickerGrid.append(button);
    }
    // 集数多时网格自身限高滚动：只滚网格让当前集可见，不用 scrollIntoView——
    // 它会顺带滚动信息区和外层卡片列表。
    if (current) {
      requestAnimationFrame(() => {
        if (!current.isConnected || pickerGrid.scrollHeight <= pickerGrid.clientHeight) return;
        pickerGrid.scrollTop = Math.max(0, current.offsetTop - pickerGrid.offsetTop - (pickerGrid.clientHeight - current.offsetHeight) / 2);
      });
    }
  };

  const loadPlaybackSeason = async (seasonId, playback = embyState.playback) => {
    if (!playback?.item?.seriesId || embyState.playback !== playback) return null;
    const pickerLabel = embyApp.querySelector(".emby-episode-picker-button");
    if (pickerLabel) pickerLabel.textContent = t("正在加载…", "Loading…");
    try {
      const result = await fetchPlaybackEpisodeContext(playback.item, seasonId);
      if (isDisposed() || embyState.playback !== playback) return null;
      applyPlaybackEpisodeContext({ ...playback.item, seasonId }, result);
      syncPlaybackEpisodeNavigation();
      return result;
    } catch (errorValue) {
      if (!isDisposed() && embyState.playback === playback) {
        setSubtitleStatus(toRpcError(errorValue).message || t("加载选集失败", "Failed to load episodes"));
        setTimeout(() => {
          if (embyState.playback === playback) setSubtitleStatus("");
        }, 2_500);
        syncPlaybackEpisodeNavigation();
      }
      return null;
    }
  };

  const playAdjacentEpisode = async (direction) => {
    const playback = embyState.playback;
    if (!playback?.item || playback.item.type !== "Episode") return;
    // 选集里正浏览别的季：先切回当前集所在季，相邻集按当前季计算。
    if (!episodeContextMatches(playback.item) && playback.item.seasonId) {
      await loadPlaybackSeason(playback.item.seasonId, playback);
      if (embyState.playback !== playback || !episodeContextMatches(playback.item)) return;
    }
    let episode = adjacentEpisodeInSeason(playback.itemId, direction);
    if (episode) {
      await beginPlayback(episode, true);
      return;
    }
    const season = adjacentSeason(direction);
    if (!season) return;
    const result = await loadPlaybackSeason(season.id, playback);
    if (!result || embyState.playback !== playback) return;
    episode = direction > 0 ? embyState.episodes[0] : embyState.episodes.at(-1);
    if (episode) {
      await beginPlayback(episode, true);
      return;
    }
    // 相邻季存在但没有可播放的单集：给出明确反馈而不是静默失败（否则按钮看似可点却无反应）。
    if (!isDisposed() && embyState.playback === playback) {
      setSubtitleStatus(direction > 0 ? t("下一季暂无可播放的单集", "No playable episodes in next season") : t("上一季暂无可播放的单集", "No playable episodes in previous season"));
      setTimeout(() => {
        if (embyState.playback === playback) setSubtitleStatus("");
      }, 2_500);
      syncPlaybackEpisodeNavigation();
    }
  };

  const AUTO_NEXT_SECONDS = 8;

  const renderPlayback = () => {
    const view = makeElement("div", "emby-view emby-playback");
    view.dataset.view = "playback";
    view.tabIndex = 0;
    const playback = embyState.playback;
    const directMediaUrl = playback?.streamMode === "direct-mp4"
      ? requireInterceptMediaUrl(playback.directMediaUrl)
      : null;
    const embyVideo = makeElement("video", "emby-video");
    embyVideo.controls = true;
    embyVideo.playsInline = true;
    embyVideo.preload = "metadata";
    // 禁用画中画：Electron 下 PiP 行为未验证。
    embyVideo.disablePictureInPicture = true;
    // 布局：视频按片源比例固定在顶部（.emby-stage），画面上只叠返回/全屏两个
    // 自动隐藏的控件；标题、集数、上一集/下一集、字幕与选集都放在下方信息区，
    // 不再遮挡画面。全屏时信息区隐藏，舞台铺满。
    const stage = makeElement("div", "emby-stage");
    const chrome = makeElement("div", "emby-playback-chrome");
    const back = makeIconButton(t("返回媒体列表", "Back to media list"), "back", () => stopPlayback(true));
    back.classList.add("emby-playback-back");
    chrome.append(back, makeElement("span", "emby-playback-spacer"));
    const playbackItem = embyState.playback?.item || {};
    const info = makeElement("div", "emby-playback-info emby-scroll");
    const heading = makeElement("div", "emby-playback-heading");
    if (playbackItem.type === "Episode" && playbackItem.seriesName) {
      heading.append(makeElement("div", "emby-playback-kicker", playbackItem.seriesName));
    }
    heading.append(makeElement("div", "emby-playback-title", playbackItem.name || t("正在播放", "Now playing")));
    const tags = makeElement("div", "emby-playback-tags");
    const codeLabel = playbackItem.type === "Episode"
      ? playbackEpisodeLabel(playbackItem)
      : playbackItem.productionYear ? String(playbackItem.productionYear) : "";
    if (codeLabel) tags.append(makeElement("span", "emby-playback-tag", codeLabel));
    // 画质透出：与选源 chips 同源的标签（如 "4K MKV H264"、"1080p MP4"），没有时不占位。
    if (embyState.playback?.qualityLabel) {
      tags.append(makeElement("span", "emby-playback-tag emby-playback-quality", embyState.playback.qualityLabel));
    }
    if (tags.childElementCount) heading.append(tags);
    info.append(heading);
    const subtitles = Array.isArray(embyState.playback?.subtitles) ? embyState.playback.subtitles : [];
    let subtitleMenu = null;
    const episodeNav = makeElement("div", "emby-playback-episode-nav");
    episodeNav.hidden = true;
    episodeNav.setAttribute("role", "group");
    episodeNav.setAttribute("aria-label", t("切换剧集", "Switch episodes"));
    const makeEpisodeNavButton = (direction, label, icon) => {
      const button = makeElement("button", "emby-episode-nav-button");
      button.type = "button";
      button.dataset.episodeDirection = String(direction);
      button.setAttribute("aria-label", t("播放{label}", "Play {label}", { label }));
      const text = makeElement("span", "", label);
      button.append(...(direction < 0 ? [makeToolbarIcon(icon), text] : [text, makeToolbarIcon(icon)]));
      listen(button, "click", () => void playAdjacentEpisode(direction));
      return button;
    };
    episodeNav.append(
      makeEpisodeNavButton(-1, t("上一集", "Prev"), "previous"),
      makeEpisodeNavButton(1, t("下一集", "Next"), "next")
    );
    info.append(episodeNav);
    // 选集直接内嵌在信息区：季切换 + 横滑集数，不再弹出遮挡画面的对话框。
    const episodePicker = makeElement("section", "emby-episode-picker");
    episodePicker.hidden = true;
    episodePicker.setAttribute("aria-label", t("剧集与选集", "Series & Episodes"));
    const pickerTitle = makeElement("div", "emby-section-title");
    pickerTitle.append(
      makeElement("span", "", t("选集", "Episodes")),
      makeElement("span", "emby-episode-picker-button", "")
    );
    episodePicker.append(
      pickerTitle,
      makeElement("div", "emby-episode-picker-header"),
      makeElement("div", "emby-episode-picker-grid")
    );
    const settingsGroup = makeElement("div", "emby-playback-settings");
    if (subtitles.length > 0) {
      const subtitleButton = makeElement("button", "emby-playback-row emby-subtitle-button");
      subtitleButton.type = "button";
      subtitleButton.append(
        makeToolbarIcon("subtitles"),
        makeElement("span", "emby-playback-row-label", t("字幕", "Subtitles")),
        makeElement("span", "emby-playback-row-value emby-subtitle-value", ""),
        makeToolbarIcon("chevron")
      );
      subtitleButton.setAttribute("aria-haspopup", "menu");
      subtitleButton.setAttribute("aria-expanded", "false");
      subtitleMenu = makeElement("div", "emby-subtitle-menu");
      subtitleMenu.hidden = true;
      subtitleMenu.setAttribute("role", "menu");
      const makeOption = (subtitle) => {
        const option = makeElement("button", "emby-subtitle-option");
        option.type = "button";
        option.setAttribute("role", "menuitemradio");
        option.dataset.subtitleIndex = subtitle ? String(subtitle.index) : "off";
        const check = makeToolbarIcon("check");
        check.classList.add("emby-subtitle-check");
        option.append(
          check,
          makeElement("span", "emby-subtitle-label", subtitle?.label || t("关闭字幕", "Off")),
          makeElement("span", "emby-subtitle-meta", subtitleDescription(subtitle))
        );
        listen(option, "click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          closeSubtitleMenu();
          void switchEmbySubtitle(subtitle?.index ?? null);
        });
        return option;
      };
      subtitleMenu.append(makeOption(null), ...subtitles.map(makeOption));
      listen(subtitleButton, "click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        subtitleMenu.hidden = !subtitleMenu.hidden;
        subtitleButton.setAttribute("aria-expanded", String(!subtitleMenu.hidden));
        if (!subtitleMenu.hidden) subtitleMenu.querySelector('[aria-checked="true"]')?.focus();
      });
      listen(subtitleMenu, "keydown", (event) => {
        const options = [...subtitleMenu.querySelectorAll(".emby-subtitle-option")];
        const current = Math.max(0, options.indexOf(shadow.activeElement));
        let next = null;
        if (event.key === "ArrowDown") next = options[(current + 1) % options.length];
        else if (event.key === "ArrowUp") next = options[(current - 1 + options.length) % options.length];
        else if (event.key === "Home") next = options[0];
        else if (event.key === "End") next = options.at(-1);
        if (next) {
          event.preventDefault();
          event.stopPropagation();
          next.focus();
        }
      });
      const subtitleAnchor = makeElement("div", "emby-playback-menu-anchor");
      subtitleAnchor.append(subtitleButton, subtitleMenu);
      settingsGroup.append(subtitleAnchor);
    }
    if (settingsGroup.childElementCount) info.append(settingsGroup);
    info.append(episodePicker);
    const closeSubtitleMenu = ({ focus = false } = {}) => {
      if (!subtitleMenu || subtitleMenu.hidden) return false;
      subtitleMenu.hidden = true;
      const subtitleButton = info.querySelector(".emby-subtitle-button");
      subtitleButton?.setAttribute("aria-expanded", "false");
      if (focus) subtitleButton?.focus();
      return true;
    };
    chrome.append(makeFullscreenButton(view, "emby-icon-button emby-playback-fullscreen"));
    const subtitleStatus = makeElement("div", "emby-subtitle-status");
    subtitleStatus.hidden = true;
    // 播完：有下一集时显示带倒计时圆环的「下一集」卡片，倒计时结束自动续播；
    // 用户点取消或重播后不再自动跳转。电影只保留重播。
    const ended = makeElement("div", "emby-ended");
    ended.hidden = true;
    const endedCard = makeElement("div", "emby-ended-card");
    const endedCopy = makeElement("div", "emby-ended-copy");
    endedCopy.append(
      makeElement("span", "emby-ended-label", t("即将播放", "Up next")),
      makeElement("span", "emby-ended-name", "")
    );
    const endedNext = makeElement("button", "emby-ended-next");
    endedNext.type = "button";
    endedNext.hidden = true;
    endedNext.setAttribute("aria-label", t("立即播放下一集", "Play next episode now"));
    const ring = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    ring.setAttribute("viewBox", "0 0 36 36");
    ring.setAttribute("aria-hidden", "true");
    ring.classList.add("emby-ended-ring");
    for (const className of ["emby-ended-ring-track", "emby-ended-ring-value"]) {
      const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      circle.setAttribute("cx", "18");
      circle.setAttribute("cy", "18");
      circle.setAttribute("r", "16");
      circle.setAttribute("pathLength", "100");
      circle.classList.add(className);
      ring.append(circle);
    }
    const nextIcon = makeToolbarIcon("next");
    nextIcon.classList.add("emby-ended-next-icon");
    endedNext.append(ring, nextIcon);
    const endedActions = makeElement("div", "emby-ended-actions");
    const cancelAutoNext = makeElement("button", "emby-ended-action emby-ended-cancel", t("取消", "Cancel"));
    cancelAutoNext.type = "button";
    const replay = makeElement("button", "emby-ended-action", t("重播", "Replay"));
    replay.type = "button";
    replay.prepend(makeToolbarIcon("replay"));
    endedActions.append(cancelAutoNext, replay);
    endedCard.append(endedNext, endedCopy, endedActions);
    ended.append(endedCard);
    let autoNextTimer = null;
    const stopAutoNext = () => {
      clearTimeout(autoNextTimer);
      autoNextTimer = null;
      delete ended.dataset.countdown;
      cancelAutoNext.hidden = true;
    };
    const showEnded = () => {
      stopAutoNext();
      const playback = embyState.playback;
      const nextEpisode = playback?.item && episodeContextMatches(playback.item)
        ? adjacentEpisodeInSeason(playback.itemId, 1)
        : null;
      const canAdvance = !endedNext.hidden && !endedNext.disabled;
      ended.dataset.hasNext = String(canAdvance);
      endedCopy.querySelector(".emby-ended-name").textContent = nextEpisode
        ? ([playbackEpisodeLabel(nextEpisode), /^第\s*\d+\s*集$/.test(nextEpisode.name || "") ? "" : nextEpisode.name].filter(Boolean).join(" · ") || t("下一集", "Next episode"))
        : adjacentSeason(1) && playback?.item && episodeContextMatches(playback.item) ? t("下一季第一集", "Next season · Ep 1") : t("下一集", "Next episode");
      ended.hidden = false;
      if (!canAdvance) return;
      cancelAutoNext.hidden = false;
      // 圆环动画与 CSS 同步：data-countdown 触发 8s 的 stroke-dashoffset 过渡。
      ended.dataset.countdown = "running";
      autoNextTimer = setTimeout(() => {
        autoNextTimer = null;
        // 播放页已被重建（旧 view 已不在卡片里）时不再跳集。
        if (embyApp.contains(view) && embyState.playback === playback && !ended.hidden) void playAdjacentEpisode(1);
      }, AUTO_NEXT_SECONDS * 1000);
    };
    cancelAutoNextCountdown = stopAutoNext;
    const hideEnded = () => {
      stopAutoNext();
      ended.hidden = true;
    };
    listen(cancelAutoNext, "click", stopAutoNext);
    listen(endedNext, "click", () => {
      stopAutoNext();
      void playAdjacentEpisode(1);
    });
    listen(replay, "click", () => {
      if (!embyVideo) return;
      hideEnded();
      embyVideo.currentTime = 0;
      embyVideo.play().catch(() => {});
    });
    const wirePlaybackVideo = () => {
      if (!embyVideo) return;
      // 暂停状态同步到 view.dataset.paused：CSS 据此常显 chrome（初始 paused 时
      // 加载中也显示返回键/标题）。play/pause 覆盖全部状态翻转点。
      const syncPausedState = () => { view.dataset.paused = String(embyVideo.paused); };
      listen(embyVideo, "play", syncPausedState);
      listen(embyVideo, "playing", syncPausedState);
      listen(embyVideo, "pause", syncPausedState);
      syncPausedState();
      listen(embyVideo, "pause", () => reportProgress("pause"));
      listen(embyVideo, "play", () => {
        reportProgress("play");
        // ended 时停掉了定时上报；重播（ended 界面按钮或拖回进度条）时恢复。
        if (!progressTimer && !embyState.playback?.preview) {
          progressTimer = setInterval(() => reportProgress("progress"), 10_000);
        }
      });
      listen(embyVideo, "seeked", () => reportProgress("seek"));
      listen(embyVideo, "volumechange", () => {
        // 拖原生音量条时每帧都触发：500ms 尾沿节流，避免每帧一个 playback.progress RPC。
        if (volumeReportTimer) return;
        volumeReportTimer = setTimeout(() => {
          volumeReportTimer = null;
          reportProgress("volumechange");
        }, 500);
      });
      listen(embyVideo, "ended", () => {
        // 播完即停表：否则用户停在重播界面时，每 10s 的 progress 会让服务端
        // 转码会话无限期保活。不发 playback.stop —— 重播复用同一 playSessionId，
        // stop 会让服务端会话（含 HLS 转码）失效；离开播放页时 cleanupPlayback 统一 stop。
        clearInterval(progressTimer);
        progressTimer = null;
        reportProgress("ended");
        showEnded();
      });
      // 播完界面里直接拖进度条重新播放时，收起播完卡片并取消自动下一集。
      listen(embyVideo, "play", () => {
        if (!ended.hidden) hideEnded();
      });
      // 舞台按片源真实比例显示：竖屏/超宽片源也不留上下黑边（受 max-height 约束时
      // 才由 object-fit 留边）。
      const syncAspect = () => {
        const width = Number(embyVideo.videoWidth);
        const height = Number(embyVideo.videoHeight);
        if (width > 0 && height > 0) stage.style.setProperty("--emby-aspect", `${width} / ${height}`);
      };
      listen(embyVideo, "loadedmetadata", syncAspect);
      listen(embyVideo, "resize", syncAspect);
      syncAspect();
    };
    wirePlaybackVideo();
    listen(view, "keydown", (event) => {
      // 空格/左右方向键转发给 video：仅当焦点在容器本身，避免劫持内部按钮的
      // 空格激活与字幕菜单/选集内的方向键导航。
      if (event.target === view && (event.key === " " || event.key === "ArrowLeft" || event.key === "ArrowRight")) {
        event.preventDefault();
        event.stopPropagation();
        if (!embyVideo) return;
        if (event.key === " ") {
          if (embyVideo.paused) embyVideo.play().catch(() => {});
          else embyVideo.pause();
        } else {
          const delta = event.key === "ArrowRight" ? 5 : -5;
          const duration = Number(embyVideo.duration);
          embyVideo.currentTime = Math.max(
            0,
            Math.min(Number.isFinite(duration) ? duration : Infinity, Number(embyVideo.currentTime || 0) + delta)
          );
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (closeSubtitleMenu({ focus: true })) return;
        if (autoNextTimer) {
          stopAutoNext();
          return;
        }
        stopPlayback(true);
      }
    });
    listen(view, "click", (event) => {
      if (subtitleMenu && !subtitleMenu.hidden && !subtitleMenu.parentNode.contains(event.target)) closeSubtitleMenu();
    });
    stage.append(embyVideo, chrome, subtitleStatus, ended);
    view.append(stage, info);
    setTimeout(() => {
      if (!view.isConnected) return;
      view.focus({ preventScroll: true });
      syncSubtitleControls(embyState.playback);
      syncPlaybackEpisodeNavigation(view);
      if (!embyState.playback?.preview) {
        const playback = embyState.playback;
        const start = async () => {
          let nativeReady = false;
          if (playback.streamMode === "direct-mp4" && directMediaUrl && !playback.nativeFallback) {
            try {
              await configureNativeVideo(embyVideo, playback, directMediaUrl);
              nativeReady = true;
            } catch (errorValue) {
              if (toRpcError(errorValue).code === "ABORTED") throw errorValue;
              // 原生解码失败或拦截通道失效：同一会话无感降级到本地 HLS。
              await fallbackNativeToLocalHls(embyVideo, playback);
            }
          } else if (playback.streamMode === "direct-mp4") {
            await fallbackNativeToLocalHls(embyVideo, playback);
          } else {
            configureHls(embyVideo, playback);
          }
          if (nativeReady) {
            if (embyState.playback !== playback || embyState.view !== "playback") return;
            const onNativeError = () => {
              if (isDisposed() || playbackStopping || subtitleSwitching || playback.nativeFallback || embyState.playback !== playback) return;
              fallbackNativeToLocalHls(embyVideo, playback, { preserveState: true }).catch((errorValue) => {
                if (embyState.playback !== playback || embyState.view !== "playback") return;
                showError(
                  errorValue,
                  () => beginPlayback(playback.item, true),
                  embyState.previousRoute?.view || "home"
                );
              });
            };
            listen(embyVideo, "error", onNativeError);
            detachNativeError = () => unlisten(embyVideo, "error", onNativeError);
            activatePlaybackState(embyVideo, playback);
          }
          if (embyState.playback !== playback || embyState.view !== "playback") return;
          clearInterval(progressTimer);
          progressTimer = setInterval(() => reportProgress("progress"), 10_000);
        };
        start().catch((errorValue) => {
          if (embyState.playback !== playback || embyState.view !== "playback") return;
          const playbackItem = playback.item;
          showError(
            errorValue,
            () => beginPlayback(playbackItem, true),
            embyState.previousRoute?.view || "home"
          );
        });
      }
    }, 0);
    return view;
  };

  const cleanupPlayback = (reportStop = true) => {
    const payload = playbackPayload("stop");
    playbackStopping = true;
    // 上一个播放的字幕切换 RPC（最长 65s）可能还没落地：播放既已销毁，
    // 必须复位切换标志，否则新播放的字幕切换与失败上报会被旧 flag 阻塞。
    // 进行中的旧 RPC 由 switchEmbySubtitle 内的 playback 代际判断兜底。
    subtitleSwitching = false;
    if (episodeContextRequestId) cancelRpc(episodeContextRequestId, true);
    episodeContextRequestId = null;
    if (progressTimer) clearInterval(progressTimer);
    progressTimer = null;
    if (volumeReportTimer) clearTimeout(volumeReportTimer);
    volumeReportTimer = null;
    teardownPlaybackMedia();
    if (reportStop && payload && !embyState.playback?.preview) {
      rpc("playback.stop", payload, { timeoutMs: 5_000 }).catch(() => {});
    }
    embyState.playback = null;
    playbackStopping = false;
  };

  const stopPlayback = (restoreRoute) => {
    const route = embyState.previousRoute;
    cleanupPlayback(true);
    if (!restoreRoute || isDisposed()) return;
    embyState.view = route?.view && route.view !== "playback" ? route.view : "home";
    if (route?.scrollKey) embyState.scrollPositions.set(route.scrollKey, route.scrollTop || 0);
    embyState.previousRoute = null;
    renderEmby();
  };

  const beginPlayback = async (item, preserveRoute = false) => {
    if (!item?.id) return;
    const currentScroller = embyApp.querySelector(".emby-scroll[data-scroll-key]");
    if (!preserveRoute) {
      embyState.previousRoute = {
        view: embyState.view,
        scrollKey: currentScroller?.dataset.scrollKey || null,
        scrollTop: currentScroller?.scrollTop || 0
      };
    }
    if (embyState.playback) cleanupPlayback(true);
    const episodeContextPromise = item.type === "Episode" && item.seriesId && !episodeContextMatches(item)
      ? fetchPlaybackEpisodeContext(item).catch(() => null)
      : Promise.resolve(null);
    embyState.loadingLabel = t("正在准备 {name}…", "Preparing {name}…", { name: item.name || t("视频", "video") });
    embyState.view = "loading";
    renderEmby();
    try {
      const result = await rpc("playback.open", {
        itemId: item.id,
        startPositionTicks: Number(item.positionTicks || 0),
        clientCapabilities: probeMediaCapabilities(),
        ...(item.seriesId && preferredSourceKey(item.seriesId)
          ? { preferredSourceKey: preferredSourceKey(item.seriesId) }
          : {}),
        // 字幕偏好随 open 一次选好，避免默认选择不合时再串行 select 一次
        // （burn-in 偏好会让转码/ffmpeg 会话开两次）。service 返回已匹配偏好时，
        // 下方的 preferredIndex 比较自然相等，不会再发 select。
        ...(subtitlePreference ? { subtitlePreference } : {})
      }, { timeoutMs: 30_000 });
      if (isDisposed()) return;
      const streamMode = result?.streamMode || (result?.hlsUrl ? "hls" : null);
      if ((streamMode === "hls" || streamMode === "local-hls") && !result.hlsUrl) {
        throw rpcError("PLAYBACK_SOURCE_MISSING", t("服务器没有返回可播放的 HLS 视频流", "The server returned no playable HLS stream"));
      }
      if (!["hls", "local-hls", "direct-mp4"].includes(streamMode)) {
        throw rpcError("PLAYBACK_SOURCE_MISSING", t("服务器没有返回受支持的视频流", "The server returned no supported video stream"));
      }
      const playback = {
        ...result,
        streamMode,
        item,
        itemId: result.itemId || item.id,
        mediaReady: false
      };
      const preferredIndex = preferredSubtitleIndex(playback.subtitles || []);
      if (preferredIndex !== undefined && preferredIndex !== playback.selectedSubtitleIndex) {
        const selection = await rpc("playback.subtitle.select", {
          playbackId: playback.playbackId,
          subtitleStreamIndex: preferredIndex,
          positionTicks: Number(playback.startPositionTicks || 0)
        }, { timeoutMs: 65_000 });
        Object.assign(playback, selection);
      }
      if (isDisposed()) return;
      embyState.playback = playback;
      embyState.view = "playback";
      renderEmby();
      void episodeContextPromise.then((context) => {
        if (!context || isDisposed() || embyState.playback !== playback) return;
        applyPlaybackEpisodeContext(item, context);
        syncPlaybackEpisodeNavigation();
      });
    } catch (errorValue) {
      if (episodeContextRequestId) cancelRpc(episodeContextRequestId, true);
      episodeContextRequestId = null;
      showError(errorValue, () => beginPlayback(item, true), embyState.previousRoute?.view || "home");
    }
  };

  const openItem = (item) => {
    // 离开当前列表前记住滚动位置，返回时可回到原处（此前打开媒体库文件夹会丢失首页滚动）。
    rememberScroll();
    if (item?.isFolder) {
      const stack = embyState.view === "library"
        ? [...embyState.libraryStack, item]
        : [item];
      loadLibrary(item, { stack });
    } else if (item?.type === "Series") loadSeries(item);
    else beginPlayback(item);
  };

  const renderError = () => {
    const view = makeElement("div", "emby-view emby-center");
    view.dataset.view = "error";
    view.append(
      makeElement("div", "emby-error-title", t("Emby 暂时不可用", "Emby unavailable")),
      makeElement("div", "emby-muted", embyState.error?.message || t("请求失败，请稍后重试", "Request failed. Please retry."))
    );
    const actions = makeElement("div", "emby-error-actions");
    if (embyState.retry) {
      const retry = makeElement("button", "emby-button", t("重试", "Retry"));
      retry.type = "button";
      listen(retry, "click", embyState.retry);
      actions.append(retry);
    }
    const back = makeElement("button", "emby-button", t("返回", "Back"));
    back.type = "button";
    listen(back, "click", () => {
      embyState.view = embyState.error?.returnView === "playback"
        ? embyState.previousRoute?.view || "home"
        : embyState.error?.returnView || (embyState.connected ? "home" : "disconnected");
      embyState.error = null;
      embyState.retry = null;
      renderEmby();
    });
    actions.append(back);
    view.append(actions);
    return view;
  };

  const showError = (errorValue, retry, returnView) => {
    if (isDisposed()) return;
    if (embyState.playback) cleanupPlayback(true);
    const errorObject = toRpcError(errorValue);
    if (errorObject.code === "UNAUTHORIZED" || errorObject.code === "AUTH_EXPIRED" || errorObject.code === "HTTP_401") {
      cleanupPlayback(false);
      embyState.connected = false;
      embyState.inlineError = t("登录已失效，请重新连接", "Session expired. Please sign in again.");
      embyState.view = "disconnected";
      renderEmby();
      return;
    }
    embyState.error = { message: errorObject.message, code: errorObject.code, returnView };
    embyState.retry = typeof retry === "function" ? retry : null;
    embyState.view = "error";
    renderEmby();
  };

  const loadHome = async (showLoading = true) => {
    // 后台刷新与首次加载都按代际收口：期间切换 / 移除服务器、登出或重新加载首页时，旧结果不再覆盖当前界面。
    const generation = ++homeGeneration;
    const stale = () => isDisposed() || generation !== homeGeneration;
    if (showLoading) {
      embyState.loadingLabel = t("正在加载媒体库…", "Loading library…");
      embyState.view = "loading";
      renderEmby();
    }
    const applyHomeResult = (result) => {
      embyState.home = {
        views: Array.isArray(result?.views) ? result.views : [],
        resume: Array.isArray(result?.resume) ? result.resume.slice(0, 5) : [],
        latest: Array.isArray(result?.latest) ? result.latest.slice(0, 12) : []
      };
      embyState.connected = true;
      embyState.view = "home";
      renderEmby();
    };
    try {
      const result = await rpc("home.get", {}, { timeoutMs: 30_000 });
      if (stale()) return;
      applyHomeResult(result);
      if (result?.cacheStatus === "stale") {
        void rpc("home.get", { refresh: true }, { timeoutMs: 30_000 }).then((refreshed) => {
          if (stale()) return;
          embyState.home = {
            views: Array.isArray(refreshed?.views) ? refreshed.views : embyState.home.views,
            resume: Array.isArray(refreshed?.resume) ? refreshed.resume.slice(0, 5) : embyState.home.resume,
            latest: Array.isArray(refreshed?.latest) ? refreshed.latest.slice(0, 12) : embyState.home.latest
          };
          if (embyState.view === "home") renderEmby();
        }).catch(() => {});
      }
    } catch (errorValue) {
      if (stale()) return;
      showError(errorValue, () => loadHome(true), "home");
    }
  };

  const loadServers = async () => {
    const result = await rpc("servers.list");
    if (isDisposed()) return;
    embyState.servers = Array.isArray(result?.servers) ? result.servers : [];
  };

  const logoutEmby = async () => {
    cleanupPlayback(true);
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = null;
    searchGeneration += 1;
    homeGeneration += 1;
    libraryGeneration += 1;
    if (searchRequestId) cancelRpc(searchRequestId, true);
    searchRequestId = null;
    cancelImageLoads();
    for (const requestId of imageRequests) cancelRpc(requestId, true);
    imageRequests.clear();
    releaseImageCache();
    embyState.connected = false;
    embyState.home = { views: [], resume: [], latest: [] };
    embyState.libraryStack = [];
    embyState.libraryItems = [];
    embyState.libraryTotal = 0;
    embyState.searchQuery = "";
    embyState.searchItems = [];
    embyState.seriesItem = null;
    embyState.seasons = [];
    embyState.episodes = [];
    embyState.sourceOptions = [];
    embyState.scrollPositions.clear();
    embyState.inlineError = "";
    embyState.view = "disconnected";
    renderEmby();
    try {
      const result = await rpc("auth.logout", {});
      Object.assign(embyState.config, result || {});
      await loadServers();
      if (!isDisposed()) renderEmby();
    } catch {
      // 本地已退出；后端清理失败不把敏感状态带回 UI。
    }
  };

  const renderEmby = (options = {}) => {
    if (isDisposed()) return;
    let view;
    if (embyState.view === "disconnected") view = renderDisconnected();
    else if (embyState.view === "home") view = renderHome();
    else if (embyState.view === "servers") view = renderServers();
    else if (embyState.view === "library") view = renderLibrary();
    else if (embyState.view === "search") view = renderSearch();
    else if (embyState.view === "series") view = renderSeries();
    else if (embyState.view === "playback") view = renderPlayback();
    else if (embyState.view === "error") view = renderError();
    else view = renderLoading();
    embyApp.replaceChildren(view);
    restoreScroll();
    const playbackItem = embyState.view === "playback" ? embyState.playback?.item : null;
    const playingTitle = playbackItem
      ? [playbackItem.type === "Episode" ? playbackItem.seriesName : "", playbackItem.name].filter(Boolean).join(" · ") || t("播放中", "Playing")
      : "";
    ctx.setHeader?.(playingTitle
      ? { summary: `▶ ${playingTitle}`, tone: "ok", collapsedOnly: false }
      : embyState.home.resume.length > 0
        ? { summary: t("继续观看 {n} 部", "{n} to resume", { n: embyState.home.resume.length }), tone: "", collapsedOnly: true }
        : { summary: "", tone: "", collapsedOnly: true });
    if (options.focusSearch) {
      requestAnimationFrame(() => {
        const input = embyApp.querySelector(".emby-search-input");
        if (!input) return;
        input.focus({ preventScroll: true });
        input.setSelectionRange(input.value.length, input.value.length);
      });
    }
  };

  const getEmbyState = () => ({
    view: embyState.view,
    connected: embyState.connected,
    baseUrl: embyState.config.baseUrl,
    username: embyState.config.username,
    resumeCount: embyState.home.resume.length,
    latestCount: embyState.home.latest.length,
    libraryCount: embyState.home.views.length,
    libraryItemCount: embyState.libraryItems.length,
    serverCount: embyState.servers.length,
    query: embyState.searchQuery,
    searchCount: embyState.searchItems.length,
    seasonCount: embyState.seasons.length,
    selectedSeasonId: embyState.selectedSeasonId,
    episodeCount: embyState.episodes.length,
    playing: Boolean(embyState.playback),
    subtitleCount: embyState.playback?.subtitles?.length || 0,
    selectedSubtitleIndex: embyState.playback?.selectedSubtitleIndex ?? null,
    subtitleMode: embyState.playback?.subtitleMode || "off",
    pendingRpcCount: scope.pendingRpcCount(),
    imageCacheCount: imageCache.size,
    imageCacheBytes,
    activeImageLoads,
    queuedImageLoads: imageLoadQueue.length,
    streamMode: embyState.playback?.streamMode || null,
    playbackDiagnostics: activeHlsPlayer?.getDiagnostics?.() ?? lastPlaybackDiagnostics,
    mseDiagnostics: activeHlsPlayer?.getDiagnostics?.() ?? lastPlaybackDiagnostics
  });

  const dispatchEmby = (actionValue, payload = {}) => {
    const actionName = typeof actionValue === "string" ? actionValue : actionValue?.type;
    const actionPayload = typeof actionValue === "object" && actionValue !== null
      ? actionValue.payload ?? payload
      : payload;
    rememberScroll();
    if (actionName === "showDisconnected") {
      cleanupPlayback(false);
      embyState.connected = false;
      embyState.view = "disconnected";
    } else if (actionName === "showHome") {
      cleanupPlayback(false);
      embyState.connected = true;
      embyState.home = {
        views: actionPayload.views || [],
        resume: actionPayload.resume || [],
        latest: actionPayload.latest || []
      };
      embyState.libraryStack = [];
      embyState.libraryItems = [];
      embyState.view = "home";
    } else if (actionName === "showSearch") {
      embyState.searchQuery = actionPayload.query || "";
      embyState.searchItems = actionPayload.items || [];
      embyState.view = "search";
    } else if (actionName === "showSeries") {
      embyState.seriesReturnView = embyState.view === "search" ? "search" : "home";
      embyState.seriesItem = actionPayload.series || actionPayload.item || { id: "preview", name: "剧集", type: "Series" };
      embyState.seasons = actionPayload.seasons || [];
      embyState.selectedSeasonId = actionPayload.selectedSeasonId || embyState.seasons[0]?.id || null;
      embyState.episodes = actionPayload.episodes || [];
      embyState.sourceOptions = actionPayload.sourceOptions || [];
      embyState.view = "series";
    } else if (actionName === "previewPlayback") {
      embyState.previousRoute = { view: embyState.view, scrollKey: null, scrollTop: 0 };
      embyState.playback = {
        preview: true,
        itemId: actionPayload.item?.id || "preview",
        item: actionPayload.item || { id: "preview", name: "播放预览", type: "Video" }
      };
      embyState.view = "playback";
    } else if (actionName === "back") {
      if (embyState.view === "playback") {
        stopPlayback(true);
        return getEmbyState();
      }
      embyState.view = embyState.connected ? "home" : "disconnected";
    } else {
      throw new TypeError(`未知 Emby 动作：${actionName}`);
    }
    renderEmby({ focusSearch: embyState.view === "search" });
    return getEmbyState();
  };

  const initializeEmby = async () => {
    renderEmby();
    try {
      const result = await rpc("connection.status");
      if (isDisposed()) return;
      Object.assign(embyState.config, result || {});
      embyState.connected = Boolean(result?.connected);
      await loadServers();
      if (embyState.connected) await loadHome(false);
      else if (embyState.servers.length > 1) {
        embyState.view = "servers";
        renderEmby();
      } else {
        embyState.view = "disconnected";
        renderEmby();
      }
    } catch (errorValue) {
      if (isDisposed()) return;
      embyState.connected = false;
      embyState.inlineError = toRpcError(errorValue).message;
      embyState.view = "disconnected";
      renderEmby();
    }
  };

  const cleanupEmby = () => {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = null;
    searchGeneration += 1;
    if (searchRequestId) cancelRpc(searchRequestId, true);
    searchRequestId = null;
    cleanupPlayback(true);
    cancelImageLoads();
    for (const requestId of imageRequests) cancelRpc(requestId, true);
    imageRequests.clear();
    releaseImageCache();
  };

  const api = Object.freeze({ dispatch: scope.guard(dispatchEmby), getState: getEmbyState });
  scope.effects.add(cleanupEmby);
  scope.effects.add(() => shadow.replaceChildren());
  queueMicrotask(() => { void initializeEmby(); });
  return {
    api,
    updateSettings() {},
    visibilityChanged(state) {
      if (isDisposed()) return;
      if (state?.visible) refreshEmbyImages();
    },
    dispose: scope.dispose,
  };
}
