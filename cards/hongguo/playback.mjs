// 观察用户实际遇到的断流。后台转码可能因为预取已满而主动挂起，不能只看分片生成间隔。
const STALL_MS = 8_000;
const START_MS = 12_000;
const MAX_RECONNECTS = 3;

export function createStallMonitor() {
  let waitingSince = null;
  let lastTime = null;
  let playedSeconds = 0;
  let attempts = 0;
  return {
    reset() {
      waitingSince = null;
      lastTime = null;
      playedSeconds = 0;
    },
    sample(video, now, starting = false) {
      const time = video.currentTime;
      const delta = lastTime === null ? 0 : time - lastTime;
      const moved = Math.abs(delta) > 0.01;
      lastTime = time;
      // 只有实播了一段时间才恢复重试预算，防止每次重连只播一片就无限循环。
      if (moved && !video.seeking && !video.paused && delta > 0 && delta <= 3) {
        playedSeconds += delta;
        if (playedSeconds >= 15) attempts = 0;
      }
      // 未知时长时清单也要等首片，尚未调用 play() 的初始 paused 不能当作用户暂停。
      if ((video.paused && !starting) || video.ended || moved || video.readyState >= 3) {
        waitingSince = null;
        return false;
      }
      for (let i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= time && video.buffered.end(i) - time > 0.3) {
          waitingSince = null;
          return false;
        }
      }
      // 拖动中每次移动都会重置计时；若目标片一直不到，seeking 也可能永远为 true。
      waitingSince ??= now;
      return now - waitingSince >= (video.readyState === 0 || video.seeking ? START_MS : STALL_MS);
    },
    tryReconnect() {
      if (attempts >= MAX_RECONNECTS) return false;
      attempts++;
      this.reset();
      return true;
    }
  };
}

const FAILED_INPUT = ["FFMPEG_FAILED", "FFMPEG_OUTPUT_INVALID", "FFMPEG_START_TIMEOUT", "HLS_SEGMENT_TIMEOUT"];
const RECOVERABLE_FAILURES = new Set([
  ...FAILED_INPUT, "NETWORK_ERROR",
  "fragLoadError", "fragLoadTimeOut", "manifestLoadError", "manifestLoadTimeOut"
]);

function makeStreamControls({ scope, ui, playback, chrome, switchStream }) {
  const { t, makeElement, makeToolbarIcon } = ui;
  const name = t("画质与线路", "Quality and connection");
  const anchor = makeElement("div", "hg-stream-options");
  const toggle = makeElement("button", "hg-icon-button hg-stream-toggle");
  toggle.type = "button";
  toggle.setAttribute("aria-haspopup", "menu");
  toggle.setAttribute("aria-expanded", "false");
  const summary = makeElement("span", "hg-stream-summary");
  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  icon.setAttribute("viewBox", "0 0 20 20");
  icon.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(icon.namespaceURI, "path");
  path.setAttribute("d", "M2.5 6h3m4 0h8M2.5 14h8m4 0h3M9.5 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0M14.5 14a2 2 0 1 1-4 0 2 2 0 1 1 4 0");
  icon.append(path);
  toggle.append(summary, icon);
  const menu = makeElement("div", "hg-stream-menu");
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", name);
  menu.hidden = true;
  anchor.append(toggle, menu);
  chrome.querySelector(".hg-playback-fullscreen").before(anchor);

  const close = (restoreFocus = false) => {
    if (menu.hidden) return;
    menu.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    if (restoreFocus) toggle.focus({ preventScroll: true });
  };
  const group = label => {
    const section = makeElement("div", "hg-stream-group");
    section.setAttribute("role", "group");
    section.setAttribute("aria-label", label);
    section.append(makeElement("div", "hg-stream-heading", label));
    menu.append(section);
    return section;
  };
  const items = [];
  const option = (section, key, value, label, detail = "") => {
    const button = makeElement("button", "hg-stream-option");
    button.type = "button";
    button.tabIndex = -1;
    button.setAttribute("role", "menuitemradio");
    button.dataset[key] = value;
    button.append(makeElement("span", "", label), makeElement("span", "hg-stream-detail", detail), makeToolbarIcon("check"));
    scope.listen(button, "click", () => {
      close(true);
      if (playback[key] !== value) void switchStream({ [key]: value });
    });
    section.append(button);
    items.push({ button, key, value });
    return button;
  };
  const quality = group(t("画质", "Quality"));
  const levels = playback.qualities;
  const auto = option(quality, "quality", "auto", t("自动", "Auto"));
  const labels = levels.map(({ height, bitrate }, index) => {
    const pixels = height ? height + "p" : "";
    const rate = bitrate ? Math.max(1, Math.round(bitrate / 1000)) + " kbps" : "";
    const duplicate = levels.some((level, i) => i !== index && level.height === height);
    const label = pixels && !duplicate ? pixels : [pixels, rate].filter(Boolean).join(" · ");
    return label || t("画质 {n}", "Stream {n}", { n: index + 1 });
  });
  if (levels.length > 1) labels.forEach((label, index) => option(quality, "quality", index, label));
  const route = group(t("线路", "Connection"));
  const direct = t("直连", "Direct");
  const proxy = t("代理", "Proxy");
  option(route, "route", "direct", direct);
  option(route, "route", "proxy", proxy, playback.proxyPort || t("未配置", "Unavailable")).disabled = !playback.proxyPort;

  const enabled = items.map(item => item.button).filter(button => !button.disabled);
  scope.listen(toggle, "click", () => {
    if (!menu.hidden) return close(true);
    menu.hidden = false;
    toggle.setAttribute("aria-expanded", "true");
    menu.querySelector('[aria-checked="true"]').focus({ preventScroll: true });
  });
  scope.listen(anchor, "focusout", event => {
    if (!anchor.contains(event.relatedTarget)) close();
  });
  // 点击原生视频控件不一定转移焦点。
  scope.listen(chrome.parentElement, "pointerdown", event => {
    if (!anchor.contains(event.target)) close();
  }, true);
  scope.listen(anchor, "keydown", event => {
    if (menu.hidden) return;
    const index = enabled.indexOf(event.target);
    let next;
    if (event.key === "ArrowDown") next = enabled[(index + 1) % enabled.length];
    else if (event.key === "ArrowUp") next = enabled[(index + enabled.length - 1) % enabled.length];
    else if (event.key === "Home") next = enabled[0];
    else if (event.key === "End") next = enabled.at(-1);
    else if (event.key === "Escape") close(true);
    else return;
    event.preventDefault();
    event.stopPropagation();
    next?.focus();
  });
  return (busy) => {
    if (busy) close();
    toggle.disabled = busy;
    const active = labels[playback.activeQuality];
    const mode = playback.quality === "auto" ? t("自动 {active}", "Auto {active}", { active }) : active;
    summary.textContent = mode + " · " + (playback.route === "proxy" ? proxy : direct);
    toggle.title = name + " · " + summary.textContent;
    toggle.setAttribute("aria-label", toggle.title);
    auto.querySelector(".hg-stream-detail").textContent = playback.quality === "auto" ? active : "";
    for (const { button, key, value } of items) {
      button.setAttribute("aria-checked", String(playback[key] === value));
    }
  };
}

// 同一集始终复用 video 和全屏容器。换源必须重新挂载 HLS，让浏览器重新读取新档位的 init.mp4。
export function attachPlayback({ scope, ui, hlsPlayer, playback, video, status, chrome, onRoute, onFailure }) {
  const { t, rpcError } = ui;
  let monitor = createStallMonitor();
  let player;
  let pending = null;
  let stopped = false;
  let autoplay = true;
  let manifestReady = false;
  const renderControls = makeStreamControls({ scope, ui, playback, chrome, switchStream });
  renderControls(false);
  const currentPosition = () => {
    const time = video.currentTime || (video.readyState ? 0 : playback.startSeconds || 0);
    return playback.durationSeconds > 0 ? Math.min(time, playback.durationSeconds) : time;
  };
  const fail = error => onFailure(error, currentPosition(),
    error.code === "STREAM_STALLED" || RECOVERABLE_FAILURES.has(error.code));
  const mount = () => {
    manifestReady = false;
    monitor.reset();
    player = hlsPlayer.attachHlsPlayer(video, {
      proxyUrl: playback.hlsProxyUrl || null,
      sourceUrl: playback.hlsUrl,
      isLocalFmp4: true,
      startSeconds: playback.startSeconds || 0,
      rpcMethod: "hongguo.playback.hls.fetch",
      playbackId: playback.playbackId,
      failFastCodes: FAILED_INPUT,
      isStopping: () => stopped || !!pending,
      onManifestParsed() {
        if (stopped) return;
        manifestReady = true;
        if (autoplay) void video.play().catch(() => {});
      },
      onFailure(error) {
        if (stopped || pending) return;
        if (RECOVERABLE_FAILURES.has(error.code) && (!video.paused || (!manifestReady && autoplay))) {
          void switchStream({ recover: true }, error);
        } else fail(error);
      }
    });
  };
  async function switchStream({ recover = false, ...options }, cause = null) {
    if (stopped || pending) return;
    if (recover && !monitor.tryReconnect()) {
      fail(cause ?? rpcError("STREAM_STALLED", video.readyState === 0
        ? t("多次重连仍未加载第一帧", "No video frame received after several attempts")
        : t("缓冲耗尽，多次重连仍未恢复", "Playback stalled after several attempts"), true));
      return;
    }
    const startSeconds = currentPosition();
    renderControls(true);
    status.hidden = false;
    status.textContent = recover
      ? t("正在重新连接视频源…", "Reconnecting to stream…")
      : t("正在切换视频源…", "Switching stream…");
    pending = scope.requestRpc("hongguo.playback.switch", {
      playbackId: playback.playbackId, startSeconds, recover, ...options
    }, { timeoutMs: 8_000 });
    try {
      const result = await pending.promise;
      if (stopped) return;
      autoplay = manifestReady ? !video.paused : autoplay;
      player.destroy();
      if (!recover) monitor = createStallMonitor();
      Object.assign(playback, { hlsProxyUrl: null }, result);
      onRoute(playback.route);
      renderControls(false);
      pending = null;
      mount();
    } catch (error) {
      if (!stopped) fail(error);
    } finally {
      pending = null;
    }
  }
  scope.listen(video, "canplay", () => {
    if (!pending) status.hidden = true;
  });
  mount();
  const stopMonitor = scope.setInterval(() => {
    if (!stopped && !pending && monitor.sample(video, performance.now(), !manifestReady && autoplay)) {
      void switchStream({ recover: true });
    }
  }, 500);
  return {
    destroy() {
      stopped = true;
      stopMonitor();
      if (pending) scope.cancelRpc(pending.id);
      player.destroy();
    }
  };
}
