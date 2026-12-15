const LOOPBACK_UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const LOOPBACK_HLS_PATH = new RegExp(`^/hls/${LOOPBACK_UUID}/.+`, "i");
const INTERCEPT_MEDIA_PATH = new RegExp(`^/\\d{1,5}/hls/${LOOPBACK_UUID}/.+`, "i");
export const LOCAL_HLS_SYNTHETIC_ORIGIN = "https://agent-companion.local";

let cachedCapabilities = null;

// 探测当前宿主 Chromium 实际支持的原生容器与编解码器（只探测一次）。
// 用于放宽 Direct Play 命中率（如 macOS 硬件 HEVC / WebM），避免把能原生直放的片源送进 FFmpeg。
export function probeMediaCapabilities(documentImpl = globalThis.document) {
  if (cachedCapabilities && documentImpl === globalThis.document) return cachedCapabilities;
  if (typeof documentImpl?.createElement !== "function") {
    return {
      h264Mp4: true,
      hevcMp4: false,
      vp9Webm: false,
      av1Mp4: false,
      aac: true,
      ac3: false,
      eac3: false,
      opus: false
    };
  }
  const video = documentImpl.createElement("video");
  const can = (mime) => {
    try {
      return typeof video?.canPlayType === "function" && video.canPlayType(mime) !== "";
    } catch {
      return false;
    }
  };
  const result = {
    h264Mp4: can('video/mp4; codecs="avc1.640028, mp4a.40.2"') || can('video/mp4; codecs="avc1.42E01E"'),
    hevcMp4: can('video/mp4; codecs="hvc1.1.6.L120.90, mp4a.40.2"') || can('video/mp4; codecs="hev1.1.6.L120.90, mp4a.40.2"'),
    vp9Webm: can('video/webm; codecs="vp09.00.10.08, opus"') || can('video/webm; codecs="vp9, opus"'),
    av1Mp4: can('video/mp4; codecs="av01.0.04M.08, mp4a.40.2"'),
    aac: can('audio/mp4; codecs="mp4a.40.2"'),
    ac3: can('audio/mp4; codecs="ac-3"'),
    eac3: can('audio/mp4; codecs="ec-3"'),
    opus: can('audio/webm; codecs="opus"')
  };
  if (documentImpl === globalThis.document) cachedCapabilities = result;
  return result;
}

export function requireLoopbackMediaUrl(value) {
  try {
    const url = new URL(String(value ?? ""));
    if (
      url.protocol !== "http:"
      || url.hostname !== "127.0.0.1"
      || !url.port
      || url.username
      || url.password
      || url.hash
      || !LOOPBACK_HLS_PATH.test(url.pathname)
    ) throw new Error("unsafe loopback URL");
    return url.href;
  } catch {
    return null;
  }
}

export function requireInterceptMediaUrl(value) {
  try {
    const url = new URL(String(value ?? ""));
    if (
      url.origin !== "https://agent-companion.invalid"
      || url.username
      || url.password
      || url.hash
      || !INTERCEPT_MEDIA_PATH.test(url.pathname)
    ) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function localHlsSyntheticUrl(playbackId, resource = "index.m3u8") {
  return `${LOCAL_HLS_SYNTHETIC_ORIGIN}/hls/${encodeURIComponent(String(playbackId))}/${String(resource).replace(/^\/+/, "")}`;
}

function resourceNameFromUrl(rawUrl) {
  try {
    const url = new URL(String(rawUrl));
    const segments = url.pathname.split("/").filter(Boolean);
    return segments.at(-1) || "";
  } catch {
    return String(rawUrl || "").split(/[?#]/, 1)[0].split("/").filter(Boolean).at(-1) || "";
  }
}

/**
 * 统一 hls.js 播放器工厂。media 来自平台的 ctx.media：
 * - transport：宿主适配器声明的媒体传输策略（direct 可直连 loopback 媒体代理，intercept / rpc 一律经 RPC Loader）；
 *   不给时按最保守的 rpc 处理，不再按页面协议猜测宿主；
 * - loadHls({ signal })：共享的 hls.js（每个页面只加载一次，首次播放时才加载）。
 * 第三方自包含卡片可以在 attachHlsPlayer 的 HlsClass 里直接传自己打包的 hls.js。
 */
export function createHlsPlayer(scope, ui, media = {}) {
  const { requestRpc, cancelRpc, listen, unlisten, createObjectURL, revokeObjectURL, isDisposed } = scope;
  const transport = ["direct", "intercept", "rpc"].includes(media?.transport) ? media.transport : "rpc";
  const { rpcError, toRpcError, responseBytes } = ui;
  const fatalMessage = typeof ui.t === "function"
    ? ui.t("视频流播放失败，请返回后重试", "Video stream failed. Go back and try again.")
    : "视频流播放失败，请返回后重试";
  let workerFallbackReported = false;

  const canCreateBlobWorker = () => {
    if (typeof Worker !== "function") return false;
    let workerUrl = null;
    let worker = null;
    try {
      workerUrl = createObjectURL(new Blob(["self.close();"], { type: "text/javascript" }));
      worker = new Worker(workerUrl);
      return true;
    } catch {
      return false;
    } finally {
      worker?.terminate?.();
      if (workerUrl) revokeObjectURL(workerUrl);
    }
  };

  const reportWorkerFallback = () => {
    if (workerFallbackReported) return;
    workerFallbackReported = true;
    console.warn("[agent-companion] HLS Blob Worker 不可用，已降级到主线程解码");
  };

  // 通用 hls.js RPC Loader：既可加载 Emby 远端 HLS（resource.load），
  // 也可加载本地 LocalHlsSession 分片（playback.hls.fetch）。
  const createRpcLoaderClass = ({ method, buildParams, onRpcSuccess = null, onRpcError = null }) => class CompanionHlsRpcLoader {
    constructor() {
      this.context = null;
      this.callbacks = null;
      this.requestId = null;
      this.aborted = false;
      this.settled = false;
      this.stats = {
        aborted: false,
        loaded: 0,
        total: 0,
        retry: 0,
        chunkCount: 0,
        bwEstimate: 0,
        loading: { start: 0, first: 0, end: 0 },
        parsing: { start: 0, end: 0 },
        buffering: { start: 0, first: 0, end: 0 }
      };
    }

    load(context, loaderConfig, callbacks) {
      this.context = context;
      this.callbacks = callbacks;
      this.aborted = false;
      this.settled = false;
      const now = performance.now();
      Object.assign(this.stats, {
        aborted: false,
        loaded: 0,
        total: 0,
        retry: 0,
        chunkCount: 0,
        bwEstimate: 0,
        loading: { start: now, first: 0, end: 0 },
        parsing: { start: 0, end: 0 },
        buffering: { start: 0, first: 0, end: 0 }
      });
      const timeoutMs = Math.max(45_000, Number(loaderConfig?.timeout || 0));
      const request = requestRpc(method, buildParams(context), { timeoutMs });
      this.requestId = request.id;
      request.promise.then((result) => {
        if (this.aborted) return;
        const bytes = responseBytes(result);
        const isArrayBuffer = context.responseType === "arraybuffer";
        const data = isArrayBuffer
          ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
          : result?.encoding === "base64"
            ? new TextDecoder().decode(bytes)
            : String(result?.data ?? "");
        const end = performance.now();
        this.stats.loaded = isArrayBuffer ? bytes.byteLength : new TextEncoder().encode(data).byteLength;
        this.stats.total = this.stats.loaded;
        this.stats.chunkCount = 1;
        this.stats.loading.first = end;
        this.stats.loading.end = end;
        this.settled = true;
        this.requestId = null;
        onRpcSuccess?.();
        callbacks.onSuccess(
          { url: result?.url || context.url, data },
          this.stats,
          context,
          { code: 200, text: "OK" }
        );
      }).catch((errorValue) => {
        if (this.aborted) return;
        this.settled = true;
        this.requestId = null;
        const normalized = toRpcError(errorValue);
        onRpcError?.(normalized);
        const code = ["HLS_SEGMENT_EOF", "HLS_SEGMENT_OUT_OF_RANGE", "INVALID_HLS_RESOURCE"].includes(normalized.code) ? 404 : 0;
        callbacks.onError(
          { code, text: normalized.message },
          context,
          null,
          this.stats
        );
      });
    }

    abort() {
      if (this.aborted || this.settled) return;
      this.aborted = true;
      this.settled = true;
      this.stats.aborted = true;
      if (this.requestId) cancelRpc(this.requestId, true);
      this.callbacks?.onAbort?.(this.stats, this.context, null);
    }

    destroy() {
      this.abort();
      this.context = null;
      this.callbacks = null;
    }

    getCacheAge() {
      return null;
    }
  };

  // 统一 hls.js 播放器（覆盖 Emby 远程 HLS、Emby 本地 LocalHlsSession、红果短剧）：
  // - 传输策略为 direct 的宿主优先直连 127.0.0.1（零 CDP 流量），失败时自动无感降级一次到 RPC Loader；
  // - intercept / rpc 的宿主（例如 Codex 的 app:// 页面不能连 loopback）直接走 RPC Loader；
  // - 内置前后缓冲驱逐（backBufferLength + frontBufferFlushThreshold + maxBufferSize）与
  //   BUFFER_FULL_ERROR 自动缩容自愈，彻底消除 SourceBuffer 配额崩溃。
  // 没有显式 HlsClass 时先加载共享 hls.js（异步），返回的句柄立即可用：加载期间 destroy 会取消挂载。
  const attachHlsPlayer = (video, options) => {
    if (options?.HlsClass) return attachWithClass(video, options);
    if (typeof media?.loadHls !== "function") throw rpcError("HLS_UNAVAILABLE", "当前 Renderer 无法启动 HLS 播放器");
    const controller = new AbortController();
    let inner = null;
    let destroyed = false;
    media.loadHls({ signal: controller.signal }).then((HlsClass) => {
      if (destroyed || isDisposed()) return;
      try { inner = attachWithClass(video, { ...options, HlsClass }); }
      catch (error) { options?.onFailure?.(toRpcError(error)); }
    }, (error) => {
      if (destroyed || controller.signal.aborted || isDisposed()) return;
      options?.onFailure?.(rpcError("HLS_UNAVAILABLE", `HLS 播放器加载失败，请稍后重试（${error?.code ?? "LOAD_FAILED"}）`, true));
    });
    return {
      destroy() {
        if (destroyed) return;
        destroyed = true;
        controller.abort();
        inner?.destroy();
      },
      getDiagnostics: () => inner?.getDiagnostics() ?? { mode: options?.isLocalFmp4 ? "local-hls" : "hls", transport: "loading" }
    };
  };

  const attachWithClass = (video, {
    HlsClass,
    proxyUrl = null,
    sourceUrl,
    isLocalFmp4 = false,
    startSeconds = 0,
    maxLevelHeight = null,
    rpcMethod = "resource.load",
    buildRpcParams = null,
    playbackId = null,
    failFastCodes = [],
    isStopping = () => false,
    onManifestParsed = () => {},
    onDiagnostics = () => {},
    onFailure = () => {}
  }) => {
    if (typeof HlsClass !== "function" || (typeof HlsClass.isSupported === "function" && !HlsClass.isSupported())) {
      throw rpcError("HLS_UNAVAILABLE", "当前 Renderer 无法启动 HLS 播放器");
    }

    const diagnostics = {
      mode: isLocalFmp4 ? "local-hls" : "hls",
      transport: "rpc",
      proxyFallback: false,
      bufferFullRecoveries: 0,
      mediaRecoveries: 0,
      networkRecoveries: 0,
      lastError: null
    };
    const emitDiagnostics = () => onDiagnostics({ ...diagnostics });

    // 后台明确报告、重试也不会好的配置问题（没装 FFmpeg、FFmpeg 缺 libplacebo 处理不了 HDR）：立刻停止并展示原因。
    // 其它后台错误（FFmpeg 中途退出、到达末尾的 404 等）仍交给 hls.js 自己重试与恢复，最后失败时才带上后台原因，
    // 并保留「重试」入口。MediaError 默认 retryable=false，不能据此判断是否该立刻放弃。
    const TERMINAL_BACKEND_CODES = new Set(["FFMPEG_UNAVAILABLE", "HDR_TONEMAPPING_UNAVAILABLE"]);
    let lastBackendError = null;
    const readProxyHeader = (networkDetails, name) => {
      try {
        if (typeof networkDetails?.getResponseHeader === "function") return networkDetails.getResponseHeader(name);
        if (typeof networkDetails?.headers?.get === "function") return networkDetails.headers.get(name);
      } catch {}
      return null;
    };
    const extractBackendError = (data) => {
      const headerCode = readProxyHeader(data?.networkDetails, "X-Companion-Error-Code");
      const rawMessage = readProxyHeader(data?.networkDetails, "X-Companion-Error-Message");
      const rawRetryable = readProxyHeader(data?.networkDetails, "X-Companion-Error-Retryable");
      if (headerCode || rawMessage) {
        let message = "";
        if (rawMessage) {
          try { message = decodeURIComponent(rawMessage); } catch { message = rawMessage; }
        }
        return {
          code: headerCode || "HLS_FATAL",
          message: message || fatalMessage,
          retryable: rawRetryable === "false" ? false : true
        };
      }
      return lastBackendError;
    };

    const rpcLoader = createRpcLoaderClass({
      method: rpcMethod,
      buildParams: buildRpcParams ?? (isLocalFmp4
        ? (context) => ({ playbackId, resource: resourceNameFromUrl(context.url) })
        : (context) => ({
            url: context.url,
            responseType: context.responseType === "arraybuffer" ? "arraybuffer" : "text",
            resourceType: "hls"
          })),
      onRpcSuccess: () => {
        lastBackendError = null;
      },
      onRpcError: (normalized) => {
        if (normalized?.code || normalized?.message) {
          lastBackendError = {
            code: normalized.code || "HLS_FATAL",
            message: normalized.message || fatalMessage,
            retryable: normalized.retryable !== false
          };
        }
      }
    });

    let activeHls = null;
    let destroyed = false;
    let proxyFallbackUsed = false;
    let networkRecoveries = 0;
    let mediaRecoveries = 0;
    let bufferFullRecoveries = 0;
    const MAX_NETWORK_RECOVERIES = 4;
    const MAX_MEDIA_RECOVERIES = 3;
    const MAX_BUFFER_FULL_RECOVERIES = 4;

    const onVideoError = () => {
      if (destroyed || isDisposed() || isStopping()) return;
      if (activeHls && mediaRecoveries < MAX_MEDIA_RECOVERIES) {
        mediaRecoveries += 1;
        diagnostics.mediaRecoveries = mediaRecoveries;
        diagnostics.lastError = "VIDEO_ELEMENT_ERROR";
        emitDiagnostics();
        try {
          activeHls.recoverMediaError();
          return;
        } catch {}
      }
      diagnostics.lastError = "MEDIA_DECODE_ERROR";
      emitDiagnostics();
      onFailure(rpcError("MEDIA_DECODE_ERROR", "视频解码失败，当前编码可能不受支持", true));
    };
    listen(video, "error", onVideoError);

    // 清理函数在任何 hls 实例创建之前就建立：初始化（attachMedia / loadSource）或降级重挂载中途抛错时，
    // 与外层 destroy 走同一条路径，视频监听与 hls 实例一个都不留。
    const cleanup = () => {
      if (destroyed) return;
      destroyed = true;
      unlisten(video, "error", onVideoError);
      try { activeHls?.destroy?.(); } catch {}
      activeHls = null;
    };

    const mountInstance = (resumeSeconds) => {
      if (destroyed || isDisposed()) return;
      const safeProxyUrl = transport === "direct" ? requireLoopbackMediaUrl(proxyUrl) : null;
      const useProxy = Boolean(safeProxyUrl) && !proxyFallbackUsed;
      diagnostics.transport = useProxy ? "loopback" : "rpc";
      diagnostics.proxyFallback = proxyFallbackUsed;
      emitDiagnostics();

      // 本地 fMP4-HLS 无需 JS 侧 TS→MP4 混流，禁用 Worker 避免 Blob Worker 探测与 CSP 兼容问题。
      const enableWorker = isLocalFmp4 ? false : canCreateBlobWorker();
      if (!isLocalFmp4 && !enableWorker) reportWorkerFallback();

      const hlsOptions = {
        enableWorker,
        // 字幕由卡片自己的 <track data-emby-subtitle> 管理，彻底关闭 hls.js 内置字幕与时间轴控制器，
        // 避免其在附加/卸载/错误恢复时禁用或清空 DOM TextTrack。
        renderTextTracksNatively: false,
        enableWebVTT: false,
        enableIMSC1: false,
        enableCEA708Captions: false,
        subtitleTrackController: null,
        subtitleStreamController: null,
        timelineController: null,
        maxBufferLength: 15,
        maxMaxBufferLength: 20,
        backBufferLength: 10,
        frontBufferFlushThreshold: 20,
        maxBufferSize: 30 * 1024 * 1024,
        maxBufferHole: 0.8,
        nudgeOffset: 0.15,
        nudgeMaxRetry: 5,
        capLevelToPlayerSize: !isLocalFmp4,
        startPosition: Number.isFinite(resumeSeconds) && resumeSeconds > 0 ? resumeSeconds : -1,
        fragLoadingTimeOut: 45_000,
        manifestLoadingTimeOut: 45_000,
        levelLoadingTimeOut: 45_000
      };
      if (!useProxy) {
        hlsOptions.loader = rpcLoader;
        hlsOptions.pLoader = rpcLoader;
        hlsOptions.fLoader = rpcLoader;
      }

      let hls;
      try {
        hls = new HlsClass(hlsOptions);
      } catch {
        reportWorkerFallback();
        hls = new HlsClass({ ...hlsOptions, enableWorker: false });
      }
      activeHls = hls;
      try { attachAndLoad(hls, { resumeSeconds, useProxy, safeProxyUrl }); }
      catch (error) {
        // 这个实例已经建好：先销毁它，再把错误交给调用方（初始化时由外层清理，降级重挂载时由错误处理清理）。
        try { hls.destroy?.(); } catch {}
        if (activeHls === hls) activeHls = null;
        throw error;
      }
    };

    // 事件绑定与挂载拆开：attachMedia / loadSource 任一步抛错都由 mountInstance 统一回收这个实例。
    function attachAndLoad(hls, { resumeSeconds, useProxy, safeProxyUrl }) {

      if (typeof hls.on === "function" && HlsClass.Events?.MANIFEST_PARSED) {
        hls.on(HlsClass.Events.MANIFEST_PARSED, () => {
          if (destroyed || isDisposed() || activeHls !== hls) return;
          if (Number.isFinite(maxLevelHeight) && maxLevelHeight > 0 && Array.isArray(hls.levels)) {
            const cappedIndex = hls.levels.reduce(
              (best, level, index) => (Number(level?.height || 0) <= maxLevelHeight ? index : best),
              -1
            );
            if (cappedIndex >= 0) hls.autoLevelCapping = cappedIndex;
          }
          if (Number.isFinite(resumeSeconds) && resumeSeconds > 0) {
            video.currentTime = resumeSeconds;
          }
          onManifestParsed();
        });
      }

      if (typeof hls.on === "function" && HlsClass.Events?.ERROR) {
        hls.on(HlsClass.Events.ERROR, (_event, data) => {
          if (destroyed || isDisposed() || isStopping() || activeHls !== hls) return;
          if (data?.event === "demuxerWorker") reportWorkerFallback();
          const ErrorTypes = HlsClass.ErrorTypes || {};
          const ErrorDetails = HlsClass.ErrorDetails || {};
          const backendError = data?.type === ErrorTypes.NETWORK_ERROR ? extractBackendError(data) : null;

          // 本地代理或 RPC 报告了重试无用的配置问题（如缺 libplacebo / FFmpeg 不可用）：
          // 立刻终止 hls.js 内部重试并把原始可读原因直接呈给用户，不回退、不覆盖成笼统文案。
          // 调用方能重建取流会话时，直接交给它处理已失败的进程，避免反复请求同一份失败的 init。
          const terminal = TERMINAL_BACKEND_CODES.has(backendError?.code);
          if (backendError && (terminal || failFastCodes.includes(backendError.code))) {
            diagnostics.lastError = backendError.code || data.details || "HLS_FATAL";
            emitDiagnostics();
            try { hls.stopLoad?.(); } catch {}
            onFailure(rpcError(backendError.code || "HLS_FATAL", backendError.message, !terminal));
            return;
          }

          // 宿主若意外拦截了 127.0.0.1 loopback，首次清单加载网络失败时自动无缝降级到 RPC Loader。
          if (
            useProxy
            && !proxyFallbackUsed
            && !backendError
            && data?.type === ErrorTypes.NETWORK_ERROR
            && !data?.frag
          ) {
            proxyFallbackUsed = true;
            const current = Number(video.currentTime || 0);
            const nextResume = Number.isFinite(current) && current > 0 ? current : resumeSeconds;
            try { hls.destroy(); } catch {}
            if (activeHls === hls) activeHls = null;
            try { mountInstance(nextResume); }
            catch (error) {
              // 降级重挂载失败：释放全部监听与实例，再如实报错（不留半挂着的播放器）。
              cleanup();
              onFailure(toRpcError(error));
            }
            return;
          }

          // SourceBuffer 配额满：主动折半目标缓冲并触发原地恢复，不直接摔错误页。
          const isBufferFull = data?.details === ErrorDetails.BUFFER_FULL_ERROR
            || data?.error?.name === "QuotaExceededError"
            || /SourceBuffer is full|QuotaExceededError/i.test(String(data?.error?.message || ""));
          if (isBufferFull && bufferFullRecoveries < MAX_BUFFER_FULL_RECOVERIES) {
            bufferFullRecoveries += 1;
            diagnostics.bufferFullRecoveries = bufferFullRecoveries;
            diagnostics.lastError = "BUFFER_FULL_ERROR";
            emitDiagnostics();
            if (hls.config) {
              hls.config.maxBufferLength = Math.max(4, Math.floor((hls.config.maxBufferLength || 15) / 2));
              hls.config.maxMaxBufferLength = Math.max(6, Math.floor((hls.config.maxMaxBufferLength || 20) / 2));
              hls.config.backBufferLength = Math.max(3, Math.floor((hls.config.backBufferLength || 10) / 2));
            }
            if (data?.fatal) {
              try { hls.recoverMediaError(); return; } catch {}
            } else {
              return;
            }
          }

          if (!data?.fatal) return;

          if (data.type === ErrorTypes.NETWORK_ERROR && networkRecoveries < MAX_NETWORK_RECOVERIES) {
            networkRecoveries += 1;
            diagnostics.networkRecoveries = networkRecoveries;
            diagnostics.lastError = data.details || "NETWORK_ERROR";
            emitDiagnostics();
            try { hls.startLoad(); return; } catch {}
          } else if (data.type === ErrorTypes.MEDIA_ERROR && mediaRecoveries < MAX_MEDIA_RECOVERIES) {
            mediaRecoveries += 1;
            diagnostics.mediaRecoveries = mediaRecoveries;
            diagnostics.lastError = data.details || "MEDIA_ERROR";
            emitDiagnostics();
            try { hls.recoverMediaError(); return; } catch {}
          }

          diagnostics.lastError = backendError?.code || data.details || data.type || "HLS_FATAL";
          emitDiagnostics();
          onFailure(rpcError(
            backendError?.code || "HLS_FATAL",
            backendError?.message || fatalMessage,
            true
          ));
        });
      }

      hls.attachMedia(video);
      hls.loadSource(useProxy ? safeProxyUrl : sourceUrl);
    }

    try { mountInstance(startSeconds); }
    catch (error) {
      cleanup();
      throw error;
    }

    return {
      destroy: cleanup,
      getDiagnostics: () => ({ ...diagnostics })
    };
  };

  return {
    attachHlsPlayer,
    probeMediaCapabilities,
    requireLoopbackMediaUrl,
    requireInterceptMediaUrl
  };
}
