import assert from "node:assert/strict";
import test from "node:test";
import { EmbyClient, EmbyError } from "../cards/emby/emby-client.mjs";
import { embyServerKey } from "../cards/emby/emby-storage.mjs";
import { registerMediaInterceptPort, resolveMediaInterceptUrl, toMediaInterceptUrl } from "../src/platform/media/media-intercept.mjs";
import {
  EmbyService,
  computeSourceKey,
  defaultSubtitleIndex,
  mapEmbyItem,
  mapMediaSourceOption,
  mapMediaSourceOptions,
  mapSubtitleStreams,
  mediaSourceSupportsRendererFmp4,
  pickMediaSource,
  secondsToTicks
} from "../cards/emby/emby-service.mjs";

// 遥测超时计时器在生产中 unref，避免拖住进程退出；部分用例的假客户端永不完成，
// 若宿主上恰好没有其它活动句柄，事件循环会在超时触发前结束。这里显式保活。
const keepAlive = setInterval(() => {}, 60_000);
test.after(() => clearInterval(keepAlive));

class FakeStorage {
  constructor(config = null, token = null, homeCache = null) {
    this.config = config;
    this.token = token;
    this.homeCache = homeCache;
    this.savedTokens = [];
    this.deletedTokens = [];
    this.savedHomeCaches = [];
  }

  async loadConfig() { return this.config; }
  async saveConfig(config) { this.config = { ...config }; return this.config; }
  createDeviceId(config) { return config?.deviceId ?? "stable-device"; }
  async readToken() { return this.token; }
  async saveToken(serverId, userId, token) {
    this.savedTokens.push({ serverId, userId, token });
    this.token = token;
  }
  async deleteToken(serverId, userId) {
    this.deletedTokens.push({ serverId, userId });
    this.token = null;
    return true;
  }
  async loadHomeCache() { return this.homeCache; }
  async saveHomeCache(serverId, userId, snapshot) {
    this.savedHomeCaches.push({ serverId, userId, snapshot });
    this.homeCache = snapshot;
  }
  async clearHomeCache() {
    this.homeCacheCleared = (this.homeCacheCleared ?? 0) + 1;
    this.homeCache = null;
  }
}

function makeClient(settings, calls) {
  return {
    settings,
    baseUrl: settings.baseUrl,
    async authenticate(username, password, { signal } = {}) {
      calls.push({ method: "authenticate", username, password, signal });
      return { ServerId: "server", AccessToken: "token", User: { Id: "user", Name: username } };
    },
    imageUrl(id, options) { return `${settings.baseUrl}/Items/${id}/Images/${options.type}`; },
    async getViews() { return { Items: [{ Id: "view", Name: "影视", Type: "CollectionFolder" }] }; },
    async getResume() {
      return { Items: [{
        Id: "episode",
        Name: "第二集",
        Type: "Episode",
        SeriesId: "series",
        SeriesName: "示例剧集",
        SeasonId: "season",
        IndexNumber: 2,
        ParentIndexNumber: 1,
        RunTimeTicks: 1_000,
        ImageTags: { Primary: "tag" },
        UserData: { PlaybackPositionTicks: 250 }
      }] };
    },
    async getLatest() { return [{ Id: "movie", Name: "电影", Type: "Movie", ProductionYear: 2026 }]; },
    async getLibraryItems(_userId, parentId, options) {
      calls.push({ method: "library", parentId, options });
      return {
        TotalRecordCount: 2,
        Items: [
          { Id: "nested", Name: "动画电影", Type: "Folder", ChildCount: 8 },
          { Id: "library-movie", Name: "电影 A", Type: "Movie", ProductionYear: 2025 }
        ]
      };
    },
    async search(_userId, query) {
      calls.push({ method: "search", query });
      return { Items: [{ Id: "series", Name: "剧集", Type: "Series" }] };
    },
    async getSeasons() { return { Items: [{ Id: "season", Name: "第一季", Type: "Season", IndexNumber: 1 }] }; },
    async getEpisodes() { return { Items: [{ Id: "episode", Name: "第一集", Type: "Episode", IndexNumber: 1 }] }; },
    async getPlaybackInfo(itemId, userId, options) {
      calls.push({ method: "playbackInfo", itemId, userId, options });
      return { PlaySessionId: "play-session", MediaSources: [{ Id: "media-source", SupportsTranscoding: true }] };
    },
    hlsUrl(itemId, session) {
      const url = new URL(
        `${settings.baseUrl}/Videos/${itemId}/master.m3u8?MediaSourceId=${encodeURIComponent(session?.mediaSourceId ?? "media-source")}`
      );
      if (session?.subtitleMode === "burn-in") {
        url.searchParams.set("SubtitleStreamIndex", session.subtitleStreamIndex);
        url.searchParams.set("SubtitleMethod", "Encode");
      }
      return url.href;
    },
    subtitleUrl(itemId, mediaSourceId, index, options) {
      return `${settings.baseUrl}/Videos/${itemId}/${mediaSourceId}/Subtitles/${index}/Stream.${options.format}`;
    },
    async reportPlaybackStarted(session) { calls.push({ method: "started", session: { ...session } }); },
    async reportPlaybackProgress(session) { calls.push({ method: "progress", session: { ...session } }); },
    async reportPlaybackStopped(session) { calls.push({ method: "stopped", session: { ...session } }); },
    async stopActiveEncoding(playSessionId) { calls.push({ method: "stopEncoding", playSessionId }); },
    async loadResource(url, options) {
      calls.push({ method: "resource", url, options });
      if (String(url).includes("/Subtitles/")) {
        const text = String(url).includes("Stream.vtt")
          ? "WEBVTT\n\n00:00.000 --> 00:01.000\n字幕"
          : `[Script Info]
ScriptType: v4.00+

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,ASS 字幕`;
        return options.responseType === "text"
          ? { text, contentType: "text/vtt", url }
          : { bytes: new TextEncoder().encode(text), contentType: "text/vtt", url };
      }
      return options.responseType === "text"
        ? {
            text: "#EXTM3U",
            contentType: "application/vnd.apple.mpegurl",
            url
          }
        : { bytes: Uint8Array.of(1, 2, 3), contentType: /\/Images\//i.test(String(url)) ? "image/jpeg" : "video/mp2t", url };
    }
  };
}

test("字幕流映射把文字字幕统一交给 WebVTT，并仅烧录图形字幕", () => {
  const source = {
    DefaultSubtitleStreamIndex: 3,
    MediaStreams: [
      { Type: "Video", Index: 0, Codec: "h264" },
      {
        Type: "Subtitle", Index: 2, Codec: "subrip", Language: "chi",
        DisplayTitle: "中文 SRT", IsTextSubtitleStream: true, IsExternal: true
      },
      {
        Type: "Subtitle", Index: 3, Codec: "ass", Language: "jpn",
        Title: "日文 ASS", IsTextSubtitleStream: true, IsDefault: true
      },
      {
        Type: "Subtitle", Index: 4, Codec: "hdmv_pgs_subtitle", Language: "eng",
        IsTextSubtitleStream: false, IsForced: true, IsHearingImpaired: true
      }
    ]
  };
  const subtitles = mapSubtitleStreams(source);
  assert.deepEqual(subtitles.map(({ index, mode, isExternal }) => ({ index, mode, isExternal })), [
    { index: 2, mode: "external-vtt", isExternal: true },
    { index: 3, mode: "external-vtt", isExternal: false },
    { index: 4, mode: "burn-in", isExternal: false }
  ]);
  assert.equal(defaultSubtitleIndex(source, subtitles), 3);
  assert.equal(defaultSubtitleIndex({ ...source, DefaultSubtitleStreamIndex: null }, subtitles), 4);
});

test("登录、首页、搜索和选集输出 renderer 可直接消费的 camelCase DTO", async () => {
  const storage = new FakeStorage();
  const calls = [];
  const service = new EmbyService({
    storage,
    clientFactory: (settings) => makeClient(settings, calls),
    loginHostGuard: async () => {},
    randomUUIDImpl: () => "playback-id"
  });

  const status = await service.handleRpc("auth.login", {
    baseUrl: "https://emby.example/emby/",
    username: "alice",
    password: "secret"
  }, { signal: new AbortController().signal });
  assert.deepEqual(status, {
    connected: true,
    baseUrl: "https://emby.example/emby",
    username: "alice",
    serverId: "server",
    userId: "user"
  });
  assert.equal(storage.config.deviceId, "stable-device");
  assert.deepEqual(storage.savedTokens, [{ serverId: "server", userId: "user", token: "token" }]);

  const home = await service.handleRpc("home.get");
  assert.equal(home.views[0].id, "view");
  assert.deepEqual(home.resume[0], {
    id: "episode",
    name: "第二集",
    type: "Episode",
    seriesId: "series",
    seriesName: "示例剧集",
    seasonId: "season",
    indexNumber: 2,
    parentIndexNumber: 1,
    runtimeTicks: 1000,
    imageUrl: "https://emby.example/emby/Items/episode/Images/Primary",
    progressPercent: 25,
    positionTicks: 250,
    played: false
  });
  assert.equal(home.latest[0].productionYear, 2026);
  assert.equal(home.views[0].isFolder, true);
  const library = await service.handleRpc("library.get", { parentId: "view", startIndex: 0, limit: 60 });
  assert.equal(library.totalRecordCount, 2);
  assert.equal(library.items[0].isFolder, true);
  assert.equal(library.items[0].childCount, 8);
  assert.equal(library.items[1].type, "Movie");
  assert.equal(calls.find((call) => call.method === "library").parentId, "view");
  const resumed = await service.handleRpc("playback.open", { itemId: "episode" });
  assert.equal(resumed.startPositionTicks, 250);
  await service.handleRpc("playback.stop", { playbackId: resumed.playbackId });
  assert.deepEqual(await service.handleRpc("search", { query: "x" }), { items: [] });
  assert.equal((await service.handleRpc("search", { query: "剧集" })).items[0].type, "Series");

  const series = await service.handleRpc("series.get", { seriesId: "series" });
  assert.equal(series.selectedSeasonId, "season");
  assert.deepEqual(series.seasons[0], { id: "season", name: "第一季", indexNumber: 1, imageUrl: undefined });
  assert.equal(series.episodes[0].indexNumber, 1);
});

class MultiServerStorage {
  constructor(servers, activeServerKey, tokens) {
    this.state = { version: 2, servers: servers.map((server) => ({ ...server })), activeServerKey };
    this.tokens = new Map(tokens);
    this.deletedTokens = [];
  }

  async loadState() { return structuredClone(this.state); }
  async saveState(state) {
    this.state = structuredClone({ version: 2, ...state });
    return structuredClone(this.state);
  }
  createDeviceId(config) { return config?.deviceId ?? "stable-device"; }
  async readToken(serverId, userId) { return this.tokens.get(`${serverId}:${userId}`) ?? null; }
  async saveToken(serverId, userId, token) { this.tokens.set(`${serverId}:${userId}`, token); }
  async deleteToken(serverId, userId) {
    const key = `${serverId}:${userId}`;
    this.deletedTokens.push({ serverId, userId });
    return this.tokens.delete(key);
  }
}

test("保存多个服务器并快速切换，切换前停止当前播放且各 Token 相互独立", async () => {
  const serverA = {
    baseUrl: "https://a.example",
    serverId: "server-a",
    userId: "user-a",
    username: "alice",
    deviceId: "stable-device"
  };
  const serverB = {
    baseUrl: "https://b.example/emby",
    serverId: "server-b",
    userId: "user-b",
    username: "bob",
    deviceId: "stable-device"
  };
  const calls = [];
  const storage = new MultiServerStorage(
    [serverA, serverB],
    embyServerKey(serverA),
    [[embyServerKey(serverA), "token-a"], [embyServerKey(serverB), "token-b"]]
  );
  const service = new EmbyService({
    storage,
    clientFactory: (settings) => makeClient(settings, calls),
    randomUUIDImpl: () => "switch-playback"
  });

  const before = await service.handleRpc("servers.list");
  assert.deepEqual(before.servers.map(({ key, active, connected }) => ({ key, active, connected })), [
    { key: embyServerKey(serverA), active: true, connected: true },
    { key: embyServerKey(serverB), active: false, connected: true }
  ]);
  await service.handleRpc("playback.open", { itemId: "movie" });
  const switched = await service.handleRpc("servers.switch", { serverKey: embyServerKey(serverB) });
  assert.equal(switched.baseUrl, serverB.baseUrl);
  assert.equal(switched.connected, true);
  assert.ok(calls.some((call) => call.method === "stopped"));
  assert.equal(storage.tokens.get(embyServerKey(serverA)), "token-a");
  assert.equal(storage.tokens.get(embyServerKey(serverB)), "token-b");
  const after = await service.handleRpc("servers.list");
  assert.equal(after.servers.find((server) => server.key === embyServerKey(serverB)).active, true);
  const removed = await service.handleRpc("servers.remove", { serverKey: embyServerKey(serverB) });
  assert.equal(removed.baseUrl, serverA.baseUrl);
  assert.equal(removed.connected, true);
  assert.equal((await service.handleRpc("servers.list")).servers.length, 1);
  assert.equal(storage.tokens.has(embyServerKey(serverB)), false);
});

test("切换服务器时旧服务器停止上报失败不阻塞切换（不再卡在坏服务器）", async () => {
  const serverA = { baseUrl: "https://a.example", serverId: "server-a", userId: "user-a", username: "alice", deviceId: "stable-device" };
  const serverB = { baseUrl: "https://b.example", serverId: "server-b", userId: "user-b", username: "bob", deviceId: "stable-device" };
  const storage = new MultiServerStorage(
    [serverA, serverB],
    embyServerKey(serverA),
    [[embyServerKey(serverA), "token-a"], [embyServerKey(serverB), "token-b"]]
  );
  const service = new EmbyService({
    storage,
    clientFactory: (settings) => ({
      ...makeClient(settings, []),
      // 旧服务器离线：停止上报永远失败。
      async reportPlaybackStopped() { throw new EmbyError("NETWORK_ERROR", "服务器离线", { retryable: true }); }
    }),
    randomUUIDImpl: () => "switch-playback"
  });
  await service.handleRpc("playback.open", { itemId: "movie" });
  const switched = await service.handleRpc("servers.switch", { serverKey: embyServerKey(serverB) });
  assert.equal(switched.connected, true);
  assert.equal(switched.baseUrl, serverB.baseUrl);
});

test("旧服务器迟到的 401 不会删除切换后新服务器的 Token", async () => {
  const serverA = { baseUrl: "https://a.example", serverId: "server-a", userId: "user-a", username: "alice", deviceId: "stable-device" };
  const serverB = { baseUrl: "https://b.example", serverId: "server-b", userId: "user-b", username: "bob", deviceId: "stable-device" };
  const storage = new MultiServerStorage(
    [serverA, serverB],
    embyServerKey(serverA),
    [[embyServerKey(serverA), "token-a"], [embyServerKey(serverB), "token-b"]]
  );
  let releaseA;
  const service = new EmbyService({
    storage,
    clientFactory: (settings) => ({
      ...makeClient(settings, []),
      // 服务器 A 的 getViews 挂起，直到我们在切换到 B 之后才以 401 拒绝。
      getViews: () => settings.baseUrl.includes("a.example")
        ? new Promise((_resolve, reject) => { releaseA = () => reject(new EmbyError("UNAUTHORIZED", "过期", { status: 401 })); })
        : Promise.resolve({ Items: [] })
    }),
    randomUUIDImpl: () => "race-playback"
  });
  const slowHome = service.handleRpc("home.get").catch((error) => error);
  await service.handleRpc("servers.switch", { serverKey: embyServerKey(serverB) });
  releaseA();
  await slowHome;
  // 迟到的 401 属于服务器 A；服务器 B 的 Token 必须完好，且不在删除列表里。
  assert.equal(storage.tokens.get(embyServerKey(serverB)), "token-b");
  assert.ok(!storage.deletedTokens.some((entry) => entry.serverId === "server-b"));
});

test("停止播放期间并发的进度上报被短路，不会排在 Stopped 之后", async () => {
  const config = { baseUrl: "https://emby.example", serverId: "server", userId: "user", username: "alice", deviceId: "device" };
  const storage = new FakeStorage(config, "token");
  const calls = [];
  let releaseStop;
  const service = new EmbyService({
    storage,
    clientFactory: (settings) => ({
      ...makeClient(settings, calls),
      // 让 Stopped 上报挂起，制造 stop 尚未完成时 progress 抵达的竞态窗口。
      reportPlaybackStopped(session) {
        calls.push({ method: "stopped", session: { ...session } });
        return new Promise((resolve) => { releaseStop = resolve; });
      }
    }),
    randomUUIDImpl: () => "stop-race"
  });
  const opened = await service.handleRpc("playback.open", { itemId: "movie" });
  const stopping = service.handleRpc("playback.stop", { playbackId: opened.playbackId, positionTicks: 5000 });
  // stop 进行中（session.stopped 已置位）到达的 progress 必须被短路。
  const progressResult = await service.handleRpc("playback.progress", { playbackId: opened.playbackId, positionTicks: 9999 });
  assert.equal(progressResult.stopped, true);
  releaseStop();
  await stopping;
  // 全程只有 Stopped 上报，没有任何 progress 上报排在其后（或存在）。
  assert.equal(calls.some((call) => call.method === "stopped"), true);
  assert.equal(calls.some((call) => call.method === "progress"), false);
});

test("同一目标重新打开播放会先停掉旧会话，不留僵尸会话/未停转码", async () => {
  const config = { baseUrl: "https://emby.example", serverId: "server", userId: "user", username: "alice", deviceId: "device" };
  const storage = new FakeStorage(config, "token");
  const calls = [];
  let nextId = 0;
  const service = new EmbyService({
    storage,
    clientFactory: (settings) => makeClient(settings, calls),
    randomUUIDImpl: () => `playback-${++nextId}`
  });
  const first = await service.handleRpc("playback.open", { itemId: "movie" }, { targetId: "renderer-1" });
  // 不发 stop 直接对同一目标再开一个：旧会话必须被服务端停止（reportPlaybackStopped）。
  const second = await service.handleRpc("playback.open", { itemId: "movie" }, { targetId: "renderer-1" });
  assert.notEqual(first.playbackId, second.playbackId);
  assert.ok(calls.some((call) => call.method === "stopped"), "旧会话应已上报 Stopped");
  // 旧会话已从进度上报中消失（PLAYBACK_NOT_FOUND），新会话可正常上报。
  await assert.rejects(
    service.handleRpc("playback.progress", { playbackId: first.playbackId, positionTicks: 1000 }),
    { code: "PLAYBACK_NOT_FOUND" }
  );
  assert.equal(
    (await service.handleRpc("playback.progress", { playbackId: second.playbackId, positionTicks: 1000 })).positionTicks,
    1000
  );
});

test("Started 遥测挂起不会阻断实际起播", async () => {
  const config = { baseUrl: "https://emby.example", serverId: "server", userId: "user", username: "alice", deviceId: "device" };
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: (settings) => ({
      ...makeClient(settings, []),
      reportPlaybackStarted() { return new Promise(() => {}); }
    }),
    playbackEventTimeoutMs: 5,
    randomUUIDImpl: () => "started-timeout"
  });

  const opened = await service.handleRpc("playback.open", { itemId: "movie" });
  assert.equal(opened.playbackId, "started-timeout");
  assert.equal(opened.streamMode, "hls");
});

test("旧会话 Stopped 遥测挂起不会阻断同目标下一次起播", async () => {
  const config = { baseUrl: "https://emby.example", serverId: "server", userId: "user", username: "alice", deviceId: "device" };
  let nextId = 0;
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: (settings) => ({
      ...makeClient(settings, []),
      reportPlaybackStopped() { return new Promise(() => {}); }
    }),
    hlsProxyFactory: null,
    playbackEventTimeoutMs: 5,
    randomUUIDImpl: () => `replacement-${++nextId}`
  });

  const first = await service.handleRpc("playback.open", { itemId: "movie" }, { targetId: "renderer-1" });
  const second = await service.handleRpc("playback.open", { itemId: "movie" }, { targetId: "renderer-1" });
  assert.notEqual(second.playbackId, first.playbackId);
  await assert.rejects(
    service.handleRpc("playback.progress", { playbackId: first.playbackId, positionTicks: 1000 }),
    { code: "PLAYBACK_NOT_FOUND" }
  );
  assert.equal(
    (await service.handleRpc("playback.progress", { playbackId: second.playbackId, positionTicks: 1000 })).positionTicks,
    1000
  );
});

test("不同目标的播放会话互不影响：重新打开只停自己目标的旧会话", async () => {
  const config = { baseUrl: "https://emby.example", serverId: "server", userId: "user", username: "alice", deviceId: "device" };
  const storage = new FakeStorage(config, "token");
  const calls = [];
  let nextId = 0;
  const service = new EmbyService({
    storage,
    clientFactory: (settings) => makeClient(settings, calls),
    randomUUIDImpl: () => `playback-${++nextId}`
  });
  const a = await service.handleRpc("playback.open", { itemId: "movie" }, { targetId: "renderer-a" });
  const b = await service.handleRpc("playback.open", { itemId: "movie" }, { targetId: "renderer-b" });
  // 目标 a 重新打开，只应停掉 a 的旧会话，b 不受影响。
  await service.handleRpc("playback.open", { itemId: "movie" }, { targetId: "renderer-a" });
  await assert.rejects(
    service.handleRpc("playback.progress", { playbackId: a.playbackId, positionTicks: 500 }),
    { code: "PLAYBACK_NOT_FOUND" }
  );
  assert.equal(
    (await service.handleRpc("playback.progress", { playbackId: b.playbackId, positionTicks: 500 })).positionTicks,
    500
  );
});

test("disposeTarget 停止上报重试失败后本地回收会话，不再接受进度上报", async () => {
  const config = { baseUrl: "https://emby.example", serverId: "server", userId: "user", username: "alice", deviceId: "device" };
  const storage = new FakeStorage(config, "token");
  const service = new EmbyService({
    storage,
    clientFactory: (settings) => ({
      ...makeClient(settings, []),
      // 服务器离线：停止上报重试也失败。
      async reportPlaybackStopped() { throw new EmbyError("NETWORK_ERROR", "离线", { retryable: true }); }
    }),
    randomUUIDImpl: () => "dispose-playback"
  });
  const opened = await service.handleRpc("playback.open", { itemId: "movie" }, { targetId: "renderer-gone" });
  await service.disposeTarget("renderer-gone");
  // 僵尸会话已本地回收：迟到的进度上报不再命中（此前会命中 directSession 已销毁
  // 的残留会话，继续向服务端上报成僵尸 Playing）。
  await assert.rejects(
    service.handleRpc("playback.progress", { playbackId: opened.playbackId, positionTicks: 1000 }),
    { code: "PLAYBACK_NOT_FOUND" }
  );
});

test("登出清空磁盘首页缓存与内存态，且停止上报失败也能完成登出", async () => {
  const config = { baseUrl: "https://emby.example", serverId: "server", userId: "user", username: "alice", deviceId: "device" };
  const storage = new FakeStorage(config, "token", { at: 123, data: { views: [], resume: [], latest: [] } });
  const calls = [];
  const service = new EmbyService({
    storage,
    clientFactory: (settings) => ({
      ...makeClient(settings, calls),
      // 服务器离线：登出前的停止上报失败，不能阻断登出。
      async reportPlaybackStopped() { throw new EmbyError("NETWORK_ERROR", "离线", { retryable: true }); }
    }),
    randomUUIDImpl: () => "logout-playback"
  });
  await service.handleRpc("playback.open", { itemId: "movie" }, { targetId: "renderer-1" });
  const status = await service.handleRpc("auth.logout", {});
  assert.equal(status.connected, false);
  assert.ok(storage.homeCacheCleared >= 1, "登出应清空磁盘首页缓存");
  assert.ok(storage.deletedTokens.some((entry) => entry.serverId === "server"), "登出应删除 Token");
  // 登出后不应还能上报旧会话进度。
  await assert.rejects(
    service.handleRpc("playback.progress", { playbackId: "logout-playback", positionTicks: 1 }),
    (error) => error.code === "PLAYBACK_NOT_FOUND" || error.code === "NOT_CONNECTED"
  );
});

test("Emby 元数据请求超时会取消并自动重试一次", async () => {
  const config = {
    baseUrl: "https://emby.example",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  let viewAttempts = 0;
  let firstSignalAborted = false;
  const client = {
    imageUrl: () => "unused",
    getViews(_userId, { signal }) {
      viewAttempts += 1;
      if (viewAttempts > 1) return Promise.resolve({ Items: [] });
      return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => {
          firstSignalAborted = true;
          reject(signal.reason);
        }, { once: true });
      });
    },
    getResume() { return Promise.resolve({ Items: [] }); },
    getLatest() { return Promise.resolve([]); }
  };
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: () => client,
    metadataTimeoutMs: 10,
    metadataAttempts: 2
  });

  const home = await service.handleRpc("home.get");
  assert.deepEqual(home, { views: [], resume: [], latest: [] });
  assert.equal(viewAttempts, 2);
  assert.equal(firstSignalAborted, true);
});

test("Emby 首页单个接口失败时保留其他可用区域", async () => {
  const config = {
    baseUrl: "https://emby.example",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const failed = new EmbyError("SOURCE_UNAVAILABLE", "section failed");
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: () => ({
      imageUrl: () => "unused",
      async getViews() { throw failed; },
      async getResume() { throw failed; },
      async getLatest() { return [{ Id: "movie", Name: "仍可显示的电影", Type: "Movie" }]; }
    })
  });

  const home = await service.handleRpc("home.get");
  assert.deepEqual(home.views, []);
  assert.deepEqual(home.resume, []);
  assert.equal(home.latest[0].name, "仍可显示的电影");
});

test("Emby 冷启动先返回持久首页缓存，再静默刷新并更新快照", async () => {
  const now = 50_000_000;
  const config = {
    baseUrl: "https://emby.example",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const storage = new FakeStorage(config, "token", {
    at: now - 6 * 60 * 1000,
    data: {
      views: [],
      resume: [{ id: "cached", name: "上次看到这里", type: "Episode", progressPercent: 20, positionTicks: 200, played: false }],
      latest: []
    }
  });
  let networkCalls = 0;
  const service = new EmbyService({
    storage,
    now: () => now,
    clientFactory: () => ({
      imageUrl: () => "unused",
      async getViews() { networkCalls += 1; return { Items: [] }; },
      async getResume() { networkCalls += 1; return { Items: [] }; },
      async getLatest() {
        networkCalls += 1;
        return [{ Id: "fresh", Name: "刚刚添加", Type: "Movie" }];
      }
    })
  });

  const cached = await service.handleRpc("home.get");
  assert.equal(cached.cacheStatus, "stale");
  assert.equal(cached.resume[0].name, "上次看到这里");
  assert.equal(networkCalls, 0);

  const refreshed = await service.handleRpc("home.get", { refresh: true });
  assert.equal(refreshed.latest[0].name, "刚刚添加");
  assert.equal(networkCalls, 3);
  assert.equal(storage.savedHomeCaches.length, 1);
});

test("播放会话依次上报 started/progress/stopped 并清理 ActiveEncoding", async () => {
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const calls = [];
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: (settings) => makeClient(settings, calls),
    randomUUIDImpl: () => "playback-id"
  });

  const opened = await service.handleRpc("playback.open", {
    itemId: "movie",
    startPositionSeconds: 2.5
  }, { targetId: "target-1" });
  const { hlsProxyUrl, ...openedDto } = opened;
  assert.deepEqual(openedDto, {
    playbackId: "playback-id",
    itemId: "movie",
    mediaSourceId: "media-source",
    playSessionId: "play-session",
    streamMode: "hls",
    hlsUrl: "https://emby.example/emby/Videos/movie/master.m3u8?MediaSourceId=media-source",
    startPositionTicks: 25_000_000,
    subtitles: [],
    selectedSubtitleIndex: null,
    subtitleMode: "off",
    qualityLabel: "SD UNKNOWN",
    sourceKey: "sd|unknown#0"
  });
  // HLS 本地代理入口：随机端口 + randomUUID 秘密路径（randomUUIDImpl 已固定），
  // 目标 path+query 原样嵌入，token 不进 URL。
  const proxyUrl = new URL(hlsProxyUrl);
  assert.equal(proxyUrl.hostname, "127.0.0.1");
  assert.equal(proxyUrl.pathname, "/hls/playback-id/emby/Videos/movie/master.m3u8");
  assert.equal(proxyUrl.searchParams.get("MediaSourceId"), "media-source");
  assert.equal(proxyUrl.searchParams.has("token"), false);

  await service.handleRpc("playback.progress", {
    playbackId: "playback-id",
    positionSeconds: 12.5,
    isPaused: true,
    volumeLevel: 35,
    event: "pause"
  });
  const progress = calls.find((call) => call.method === "progress");
  assert.equal(progress.session.positionTicks, 125_000_000);
  assert.equal(progress.session.isPaused, true);
  assert.equal(progress.session.volumeLevel, 35);
  assert.equal(progress.session.eventName, "Pause");

  await service.handleRpc("playback.progress", {
    playbackId: "playback-id",
    positionSeconds: 12.75,
    isPaused: false,
    event: "play"
  });
  assert.equal(calls.filter((call) => call.method === "progress").at(-1).session.eventName, "Unpause");

  await service.handleRpc("playback.stop", { playbackId: "playback-id", positionSeconds: 13 });
  assert.deepEqual(calls.filter((call) => ["started", "progress", "stopped", "stopEncoding"].includes(call.method)).map((call) => call.method), [
    "started", "progress", "progress", "stopped", "stopEncoding"
  ]);
  assert.deepEqual(await service.handleRpc("playback.stop", { playbackId: "playback-id" }), {
    playbackId: "playback-id",
    stopped: false
  });
});

function makeFakeHlsProxy({ failStart = false } = {}) {
  return {
    started: false,
    closed: false,
    registrations: [],
    unregistered: [],
    async start() {
      if (failStart) throw new Error("listen EADDRINUSE");
      this.started = true;
    },
    register(info) {
      this.registrations.push(info);
      const secret = `proxy-secret-${this.registrations.length}`;
      return {
        secret,
        urlFor: (target) => {
          const url = new URL(target);
          return `http://127.0.0.1:43210/hls/${secret}${url.pathname}${url.search}`;
        }
      };
    },
    unregister(secret) { this.unregistered.push(secret); },
    async close() { this.closed = true; }
  };
}

test("HLS 本地代理：open 注册会话返回 hlsProxyUrl，stop 后 unregister，dispose 关闭代理", async () => {
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const calls = [];
  const fakeProxy = makeFakeHlsProxy();
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: (settings) => makeClient(settings, calls),
    hlsProxyFactory: () => fakeProxy,
    randomUUIDImpl: () => "playback-id"
  });

  const opened = await service.handleRpc("playback.open", { itemId: "movie" }, { targetId: "target-1" });
  assert.equal(fakeProxy.started, true);
  // pathPrefix 收口到该视频自己的 HLS 目录，且拼上了 baseUrl 的 /emby 子路径。
  assert.deepEqual(fakeProxy.registrations, [{
    token: "token",
    baseUrl: "https://emby.example/emby",
    pathPrefix: "/emby/Videos/movie/"
  }]);
  assert.equal(
    opened.hlsProxyUrl,
    "http://127.0.0.1:43210/hls/proxy-secret-1/emby/Videos/movie/master.m3u8?MediaSourceId=media-source"
  );
  // 降级通道保留：hlsUrl 照旧返回
  assert.equal(opened.hlsUrl, "https://emby.example/emby/Videos/movie/master.m3u8?MediaSourceId=media-source");

  await service.handleRpc("playback.stop", { playbackId: opened.playbackId });
  assert.deepEqual(fakeProxy.unregistered, ["proxy-secret-1"]);

  await service.dispose();
  assert.equal(fakeProxy.closed, true);
});

test("HLS 本地代理启动失败时降级为纯 hlsUrl 并记 warn，播放生命周期不受影响", async () => {
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const calls = [];
  const warnings = [];
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: (settings) => makeClient(settings, calls),
    hlsProxyFactory: () => makeFakeHlsProxy({ failStart: true }),
    logger: { warn: (message, detail) => warnings.push({ message, detail }) },
    randomUUIDImpl: () => "playback-id"
  });

  const opened = await service.handleRpc("playback.open", { itemId: "movie" }, { targetId: "target-1" });
  assert.equal(opened.streamMode, "hls");
  assert.equal(opened.hlsUrl, "https://emby.example/emby/Videos/movie/master.m3u8?MediaSourceId=media-source");
  assert.equal(opened.hlsProxyUrl, undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /本地媒体代理不可用/);
  assert.match(warnings[0].detail.message, /EADDRINUSE/);

  await service.handleRpc("playback.stop", { playbackId: opened.playbackId });
  assert.equal(calls.some((call) => call.method === "stopped"), true);
});

test("HLS 图形字幕切换重建 hlsUrl 时 hlsProxyUrl 同步更新且不重新注册", async () => {
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const calls = [];
  let playbackInfoCalls = 0;
  const fakeProxy = makeFakeHlsProxy();
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: (settings) => {
      const client = makeClient(settings, calls);
      client.getPlaybackInfo = async () => {
        playbackInfoCalls += 1;
        return {
          PlaySessionId: `ass-session-${playbackInfoCalls}`,
          MediaSources: [{
            Id: "media-source",
            SupportsTranscoding: true,
            DefaultSubtitleStreamIndex: 5,
            MediaStreams: [{
              Type: "Subtitle", Index: 5, Codec: "hdmv_pgs_subtitle", Language: "chi",
              IsTextSubtitleStream: false, IsDefault: true
            }]
          }]
        };
      };
      return client;
    },
    hlsProxyFactory: () => fakeProxy,
    randomUUIDImpl: () => "ass-playback"
  });

  const opened = await service.handleRpc("playback.open", { itemId: "movie" });
  assert.equal(opened.subtitleMode, "burn-in");
  assert.match(opened.hlsProxyUrl, /SubtitleStreamIndex=5/);

  const switched = await service.handleRpc("playback.subtitle.select", {
    playbackId: opened.playbackId,
    subtitleStreamIndex: null,
    positionTicks: 42_000_000
  });
  assert.equal(switched.restartRequired, true);
  assert.doesNotMatch(switched.hlsUrl, /SubtitleStreamIndex/);
  assert.ok(switched.hlsProxyUrl, "字幕切换后必须同步返回 hlsProxyUrl");
  assert.doesNotMatch(switched.hlsProxyUrl, /SubtitleStreamIndex/);
  assert.equal(
    switched.hlsProxyUrl,
    "http://127.0.0.1:43210/hls/proxy-secret-1/emby/Videos/movie/master.m3u8?MediaSourceId=media-source"
  );
  assert.equal(fakeProxy.registrations.length, 1, "字幕切换不重新注册代理会话");
  await service.handleRpc("playback.stop", { playbackId: opened.playbackId });
  assert.deepEqual(fakeProxy.unregistered, ["proxy-secret-1"]);
});

test("文字字幕通过 VTT RPC 即时切换，字幕索引随播放状态上报", async () => {
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const calls = [];
  let subtitleClient = null;
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: (settings) => {
      const client = makeClient(settings, calls);
      client.getPlaybackInfo = async () => ({
        PlaySessionId: "subtitle-session",
        MediaSources: [{
          Id: "media-source",
          SupportsTranscoding: true,
          DefaultSubtitleStreamIndex: 2,
          MediaStreams: [{
            Type: "Subtitle",
            Index: 2,
            Codec: "subrip",
            DisplayTitle: "简体中文",
            Language: "chi",
            IsTextSubtitleStream: true,
            IsDefault: true,
            IsExternal: true
          }]
        }]
      });
      subtitleClient = client;
      return client;
    },
    randomUUIDImpl: () => "subtitle-playback"
  });

  const opened = await service.handleRpc("playback.open", { itemId: "movie" });
  assert.equal(opened.subtitleMode, "external-vtt");
  assert.equal(opened.selectedSubtitleIndex, 2);
  assert.equal(opened.subtitles[0].label, "简体中文");
  assert.doesNotMatch(opened.hlsUrl, /SubtitleStreamIndex/);

  const loaded = await service.handleRpc("playback.subtitle.load", {
    playbackId: opened.playbackId,
    subtitleStreamIndex: 2
  });
  assert.match(loaded.data, /^WEBVTT/);
  const originalLoadResource = subtitleClient.loadResource;
  subtitleClient.loadResource = async () => ({ bytes: Uint8Array.of(0xff, 0xfe) });
  assert.equal((await service.handleRpc("playback.subtitle.load", {
    playbackId: opened.playbackId, subtitleStreamIndex: 2
  })).data, loaded.data, "同一播放会话重复选择应直接命中字幕缓存");
  service.playbacks.get(opened.playbackId).subtitleLoader.cache.clear();
  service.playbacks.get(opened.playbackId).subtitleFullLoader.cache.clear();
  await assert.rejects(
    service.handleRpc("playback.subtitle.load", {
      playbackId: opened.playbackId,
      subtitleStreamIndex: 2
    }),
    { code: "INVALID_SUBTITLE_ENCODING" }
  );
  subtitleClient.loadResource = originalLoadResource;

  const selected = await service.handleRpc("playback.subtitle.select", {
    playbackId: opened.playbackId,
    subtitleStreamIndex: null,
    positionTicks: 30_000_000
  });
  assert.equal(selected.restartRequired, false);
  assert.equal(selected.subtitleMode, "off");
  await service.handleRpc("playback.progress", {
    playbackId: opened.playbackId,
    positionTicks: 31_000_000
  });
  assert.equal(calls.filter((call) => call.method === "progress").at(-1).session.subtitleStreamIndex, null);
});

test("playback.open 随带字幕偏好时一次选好，不再依赖默认选择", async () => {
  const config = {
    baseUrl: "https://emby.example",
    serverId: "server",
    userId: "user",
    username: "name",
    deviceId: "device"
  };
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: (settings) => {
      const client = makeClient(settings, []);
      client.getPlaybackInfo = async () => ({
        PlaySessionId: "pref-session",
        MediaSources: [{
          Id: "media-source",
          SupportsTranscoding: true,
          DefaultSubtitleStreamIndex: 2,
          MediaStreams: [
            {
              Type: "Subtitle",
              Index: 2,
              Codec: "subrip",
              DisplayTitle: "简体中文",
              Language: "chi",
              IsTextSubtitleStream: true,
              IsDefault: true
            },
            {
              Type: "Subtitle",
              Index: 5,
              Codec: "subrip",
              DisplayTitle: "English (Forced)",
              Language: "eng",
              IsTextSubtitleStream: true,
              IsForced: true
            },
            {
              Type: "Subtitle",
              Index: 7,
              Codec: "subrip",
              DisplayTitle: "English",
              Language: "eng",
              IsTextSubtitleStream: true
            }
          ]
        }]
      });
      return client;
    },
    randomUUIDImpl: () => "pref-playback"
  });

  // 精确匹配（language+forced+hearingImpaired）优先于仅 language，且压过服务端
  // DefaultSubtitleStreamIndex（=2）。
  const forced = await service.handleRpc("playback.open", {
    itemId: "movie",
    subtitlePreference: { off: false, language: "eng", isForced: true, isHearingImpaired: false }
  });
  assert.equal(forced.selectedSubtitleIndex, 5);

  // 无旗标的 eng 精确命中 index 7（forced/hI 均为 false）。
  const plain = await service.handleRpc("playback.open", {
    itemId: "movie",
    subtitlePreference: { off: false, language: "eng" }
  });
  assert.equal(plain.selectedSubtitleIndex, 7);

  // 精确匹配不到时退化为仅 language 的第一条（chi 只有 index 2）。
  const fallback = await service.handleRpc("playback.open", {
    itemId: "movie",
    subtitlePreference: { off: false, language: "chi", isForced: true }
  });
  assert.equal(fallback.selectedSubtitleIndex, 2);

  // off 表示关字幕。
  const off = await service.handleRpc("playback.open", {
    itemId: "movie",
    subtitlePreference: { off: true }
  });
  assert.equal(off.selectedSubtitleIndex, null);
});

test("HLS 的图形字幕由 Emby Encode，关闭时停止旧转码并原位重启", async () => {
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const calls = [];
  let playbackInfoCalls = 0;
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: (settings) => {
      const client = makeClient(settings, calls);
      client.getPlaybackInfo = async (_itemId, _userId, options) => {
        playbackInfoCalls += 1;
        calls.push({ method: "playbackInfo", options });
        return {
          PlaySessionId: `ass-session-${playbackInfoCalls}`,
          MediaSources: [{
            Id: "media-source",
            SupportsTranscoding: true,
            DefaultSubtitleStreamIndex: 5,
            MediaStreams: [{
              Type: "Subtitle", Index: 5, Codec: "hdmv_pgs_subtitle", Language: "chi",
              IsTextSubtitleStream: false, IsDefault: true
            }]
          }]
        };
      };
      return client;
    },
    randomUUIDImpl: () => "ass-playback"
  });

  const opened = await service.handleRpc("playback.open", { itemId: "movie" });
  assert.equal(opened.streamMode, "hls");
  assert.equal(opened.subtitleMode, "burn-in");
  assert.match(opened.hlsUrl, /SubtitleStreamIndex=5/);
  assert.match(opened.hlsUrl, /SubtitleMethod=Encode/);

  const switched = await service.handleRpc("playback.subtitle.select", {
    playbackId: opened.playbackId,
    subtitleStreamIndex: null,
    positionTicks: 42_000_000
  });
  assert.equal(switched.restartRequired, true);
  assert.equal(switched.subtitleMode, "off");
  assert.equal(switched.startPositionTicks, 42_000_000);
  assert.equal(switched.playSessionId, "ass-session-2");
  assert.doesNotMatch(switched.hlsUrl, /SubtitleStreamIndex/);
  assert.deepEqual(calls.filter((call) => call.method === "playbackInfo").at(-1).options, {
    startTimeTicks: 42_000_000,
    subtitleStreamIndex: null,
    signal: undefined
  });
  const switchCalls = calls.slice(calls.findLastIndex((call) => call.method === "playbackInfo"));
  assert.deepEqual(switchCalls.map((call) => call.method), [
    "playbackInfo",
    "resource",
    "started",
    "stopped",
    "stopEncoding"
  ]);
  assert.equal(switchCalls.find((call) => call.method === "started").session.playSessionId, "ass-session-2");
  assert.equal(switchCalls.find((call) => call.method === "stopped").session.playSessionId, "ass-session-1");
});

test("HLS 图形字幕新会话预检失败时保留旧字幕和旧 PlaySession", async () => {
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const calls = [];
  let playbackInfoCalls = 0;
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: (settings) => {
      const client = makeClient(settings, calls);
      client.getPlaybackInfo = async () => {
        playbackInfoCalls += 1;
        return {
          PlaySessionId: `session-${playbackInfoCalls}`,
          MediaSources: [{
            Id: "source",
            SupportsTranscoding: true,
            DefaultSubtitleStreamIndex: 4,
            MediaStreams: [{
              Type: "Subtitle", Index: 4, Codec: "hdmv_pgs_subtitle",
              IsTextSubtitleStream: false, IsDefault: true
            }]
          }]
        };
      };
      client.loadResource = async (_url, options) => {
        calls.push({ method: "resource", options });
        throw new EmbyError("NETWORK_ERROR", "新字幕流预检失败", { retryable: true });
      };
      return client;
    },
    randomUUIDImpl: () => "transaction-playback"
  });

  const opened = await service.handleRpc("playback.open", { itemId: "movie" });
  await assert.rejects(
    service.handleRpc("playback.subtitle.select", {
      playbackId: opened.playbackId,
      subtitleStreamIndex: null,
      positionTicks: 20_000_000
    }),
    { code: "NETWORK_ERROR" }
  );
  await service.handleRpc("playback.progress", {
    playbackId: opened.playbackId,
    positionTicks: 21_000_000
  });
  const progress = calls.findLast((call) => call.method === "progress");
  assert.equal(progress.session.playSessionId, "session-1");
  assert.equal(progress.session.subtitleStreamIndex, 4);
  assert.equal(calls.findLast((call) => call.method === "stopEncoding").playSessionId, "session-2");
});

test("仅直连媒体只为 PGS 启动 FFmpeg，ASS 切为 WebVTT 后恢复 MP4 媒体桥", async () => {
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const calls = [];
  const created = [];
  let ffmpegDestroyed = false;
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: (settings) => {
      const client = makeClient(settings, calls);
      client.getPlaybackInfo = async () => ({
        PlaySessionId: "pgs-session",
        MediaSources: [{
          Id: "mp4-source",
          Container: "mp4",
          RunTimeTicks: 100_000_000,
          SupportsDirectPlay: true,
          SupportsDirectStream: true,
          SupportsTranscoding: false,
          DirectStreamUrl: "/Videos/movie/stream.mp4",
          DefaultSubtitleStreamIndex: 2,
          MediaStreams: [
            { Type: "Video", Index: 0, Codec: "h264" },
            { Type: "Audio", Index: 1, Codec: "aac" },
            {
              Type: "Subtitle", Index: 2, Codec: "hdmv_pgs_subtitle",
              Language: "chi", IsTextSubtitleStream: false, IsDefault: true
            },
            {
              Type: "Subtitle", Index: 3, Codec: "ass",
              Language: "jpn", IsTextSubtitleStream: true, IsExternal: false
            }
          ]
        }]
      });
      client.loadDirectRange = async (_url, options) => ({
        bytes: Uint8Array.of(1),
        start: options.start,
        end: options.start,
        total: 1,
        contentType: "video/mp4"
      });
      return client;
    },
    localHlsSessionFactory: (options) => {
      created.push({ kind: "local-hls", options });
      return {
        async warm({ startTimeSeconds }) { return { startSegmentIndex: 0, startTimeSeconds }; },
        async readResource() { return { encoding: "utf8", text: "#EXTM3U\n", contentType: "application/vnd.apple.mpegurl" }; },
        destroy() { ffmpegDestroyed = true; }
      };
    },
    interceptor: { register: registerMediaInterceptPort, toUrl: toMediaInterceptUrl },
    randomUUIDImpl: () => "pgs-playback"
  });

  const opened = await service.handleRpc("playback.open", { itemId: "movie" }, { mediaTransport: "intercept" });
  assert.equal(opened.streamMode, "local-hls");
  assert.equal(opened.subtitleMode, "burn-in");
  assert.equal(created[0].kind, "local-hls");
  assert.equal(created[0].options.subtitleTrack.index, 2);

  const selectedAss = await service.handleRpc("playback.subtitle.select", {
    playbackId: opened.playbackId,
    subtitleStreamIndex: 3,
    positionTicks: 40_000_000
  });
  assert.equal(selectedAss.streamMode, "direct-mp4");
  assert.match(selectedAss.directMediaUrl, /^https:\/\/agent-companion\.invalid\//);
  assert.equal(selectedAss.subtitleMode, "external-vtt");
  assert.equal(selectedAss.restartRequired, true);
  assert.equal(ffmpegDestroyed, true);
  const loadedAss = await service.handleRpc("playback.subtitle.load", {
    playbackId: opened.playbackId,
    subtitleStreamIndex: 3
  });
  assert.match(loadedAss.data, /^WEBVTT/);
  assert.match(loadedAss.data, /ASS 字幕/);

  const switched = await service.handleRpc("playback.subtitle.select", {
    playbackId: opened.playbackId,
    subtitleStreamIndex: null,
    positionTicks: 50_000_000
  });
  assert.equal(switched.streamMode, "direct-mp4");
  assert.equal(switched.restartRequired, false);
  assert.equal(created.length, 1);
  await service.dispose();
});

test("外挂 ASS 在 Node 内转换为 WebVTT，DeliveryUrl 不暴露给 Renderer", async () => {
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const resourceUrls = [];
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: (settings) => {
      const client = makeClient(settings, []);
      client.getPlaybackInfo = async () => ({
        PlaySessionId: "external-ass-session",
        MediaSources: [{
          Id: "direct-source",
          Container: "mp4",
          SupportsDirectPlay: true,
          SupportsDirectStream: true,
          SupportsTranscoding: false,
          DirectStreamUrl: "/Videos/movie/stream.mp4",
          MediaStreams: [
            { Type: "Video", Index: 0, Codec: "h264" },
            { Type: "Audio", Index: 1, Codec: "aac" },
            {
              Type: "Subtitle", Index: 2, Codec: "ass", IsTextSubtitleStream: true,
              IsExternal: true, DeliveryUrl: "/emby/private/subtitle.ass"
            }
          ]
        }]
      });
      client.loadDirectRange = async (_url, options) => ({
        bytes: Uint8Array.of(1),
        start: options.start,
        end: options.start,
        total: 1,
        contentType: "video/mp4"
      });
      client.loadResource = async (url) => {
        resourceUrls.push(String(url));
        if (String(url).includes("/Subtitles/")) {
          throw new EmbyError("NOT_FOUND", "标准字幕端点不可用");
        }
        return {
          bytes: new TextEncoder().encode(`[Script Info]
ScriptType: v4.00+

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,私有 ASS 字幕`)
        };
      };
      return client;
    },
    localHlsSessionFactory: () => { throw new Error("原生直放 + ASS 不应启动 FFmpeg"); },
    interceptor: { register: registerMediaInterceptPort, toUrl: toMediaInterceptUrl },
    randomUUIDImpl: () => "external-ass-playback"
  });

  const opened = await service.handleRpc("playback.open", { itemId: "movie" }, { mediaTransport: "intercept" });
  assert.doesNotMatch(JSON.stringify(opened), /DeliveryUrl|private\/subtitle/);
  const selected = await service.handleRpc("playback.subtitle.select", {
    playbackId: opened.playbackId,
    subtitleStreamIndex: 2,
    positionTicks: 10_000_000
  });
  assert.equal(selected.streamMode, "direct-mp4");
  assert.equal(selected.subtitleMode, "external-vtt");
  assert.equal(selected.restartRequired, false);
  const loaded = await service.handleRpc("playback.subtitle.load", {
    playbackId: opened.playbackId,
    subtitleStreamIndex: 2
  });
  assert.deepEqual(resourceUrls, [
    "https://emby.example/emby/private/subtitle.ass"
  ]);
  assert.match(loaded.data, /^WEBVTT/);
  assert.match(loaded.data, /私有 ASS 字幕/);
  await service.dispose();
});

test("仅支持直连的 MP4 优先返回原生拦截直放地址，失败时支持无感降级本地 HLS", async () => {
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const calls = [];
  let destroyed = false;
  const hlsFetches = [];
  const proxyRequests = [];
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: (settings) => {
      const client = makeClient(settings, calls);
      client.token = settings.token;
      client.deviceId = settings.deviceId;
      client.fetchImpl = async (url, options) => {
        proxyRequests.push({ url: String(url), options });
        return new Response(Uint8Array.of(0x66, 0x74, 0x79, 0x70), {
          status: 206,
          headers: {
            "Content-Type": "video/mp4",
            "Content-Length": "4",
            "Content-Range": "bytes 0-3/100",
            "Accept-Ranges": "bytes"
          }
        });
      };
      client.getPlaybackInfo = async () => ({
        PlaySessionId: "direct-session",
        MediaSources: [{
          Id: "direct-source",
          Container: "mp4",
          SupportsDirectPlay: true,
          SupportsDirectStream: true,
          SupportsTranscoding: false,
          DirectStreamUrl: "/Videos/movie/stream.mp4?Static=true",
          MediaStreams: [
            { Type: "Video", Index: 0, Codec: "h264" },
            { Type: "Audio", Index: 1, Codec: "aac" }
          ]
        }]
      });
      client.loadDirectRange = async (_url, options) => {
        calls.push({ method: "directRange", options });
        if (calls.filter((call) => call.method === "directRange").length === 1) {
          throw new EmbyError("DIRECT_URL_EXPIRED", "首次 CDN 签名已失效", {
            status: 403,
            retryable: true
          });
        }
        return { bytes: Uint8Array.of(1), start: options.start, end: options.start, total: 1 };
      };
      client.openDirectRangeStream = async (_url, options) => {
        calls.push({ method: "directStream", options });
        return {
          body: (async function* () { yield Uint8Array.of(1); })(),
          start: options.start,
          end: options.start,
          total: 1,
          contentType: "video/mp4",
          async cancel() {}
        };
      };
      return client;
    },
    localHlsSessionFactory: ({ readRange, openRangeStream }) => ({
      async readResource(resource, options) {
        hlsFetches.push({ resource, options });
        if (resource === "index.m3u8") {
          await readRange({ start: 0, end: 0, signal: options.signal });
          return { encoding: "utf8", text: "#EXTM3U\nseg_0.m4s\n", contentType: "application/vnd.apple.mpegurl" };
        }
        const stream = await openRangeStream({ start: 0, end: null, signal: options.signal });
        for await (const _chunk of stream.body) break;
        return { encoding: "base64", bytes: Uint8Array.of(1, 2, 3), contentType: "video/mp4" };
      },
      destroy() { destroyed = true; }
    }),
    randomUUIDImpl: () => "direct-playback",
    // 平台注入的媒体拦截（卡片里经 api.media.interceptor 拿到）。
    interceptor: { register: registerMediaInterceptPort, toUrl: toMediaInterceptUrl }
  });

  const opened = await service.handleRpc("playback.open", { itemId: "movie" }, { mediaTransport: "intercept" });
  const { directMediaUrl, ...openedDto } = opened;
  assert.deepEqual(openedDto, {
    playbackId: "direct-playback",
    itemId: "movie",
    mediaSourceId: "direct-source",
    playSessionId: "direct-session",
    streamMode: "direct-mp4",
    startPositionTicks: 0,
    subtitles: [],
    selectedSubtitleIndex: null,
    subtitleMode: "off",
    qualityLabel: "SD MP4 H264",
    sourceKey: "sd|mp4#0"
  });
  // 页面拿到的是拦截域名；CDP 拦截把它改写回已登记的 loopback 代理端口。
  assert.match(directMediaUrl, /^https:\/\/agent-companion\.invalid\/\d+\/hls\/direct-playback\/Videos\/movie\/stream\.mp4(\?Static=true)?$/);
  const directProxyUrl = resolveMediaInterceptUrl(directMediaUrl);
  const directProxy = new URL(directProxyUrl);
  assert.equal(directProxy.hostname, "127.0.0.1");
  assert.match(directProxy.pathname, /^\/hls\/direct-playback\/Videos\/movie\/stream\.mp4(\?Static=true)?$/);
  assert.equal(calls.some((call) => call.method === "started"), true);
  assert.equal(calls.some((call) => call.method === "stopEncoding"), false);

  const proxied = await fetch(directProxyUrl, { headers: { Range: "bytes=0-3" } });
  assert.equal(proxied.status, 206);
  assert.deepEqual(new Uint8Array(await proxied.arrayBuffer()), Uint8Array.of(0x66, 0x74, 0x79, 0x70));
  assert.equal(proxyRequests.length, 1);
  assert.equal(proxyRequests[0].options.headers.Range, "bytes=0-3");
  assert.equal(proxyRequests[0].options.headers["X-Emby-Token"], "token");
  assert.match(proxyRequests[0].options.headers["X-Emby-Authorization"], /DeviceId="device"/);

  // 原生直放失败时调用 playback.fallback 升级到本地 HLS，同一 playbackId 无感续播。
  const fallback = await service.handleRpc("playback.fallback", {
    playbackId: "direct-playback",
    positionTicks: 200_000_000
  });
  assert.equal(fallback.streamMode, "local-hls");
  assert.equal(fallback.startPositionTicks, 200_000_000);
  assert.match(fallback.hlsUrl, /^https:\/\/agent-companion\.local\/hls\/direct-playback\/index\.m3u8$/);
  assert.match(fallback.hlsProxyUrl, /^http:\/\/127\.0\.0\.1:\d+\/hls\/direct-playback\/local\/index\.m3u8$/);

  const controller = new AbortController();
  const manifest = await service.handleRpc("playback.hls.fetch", {
    playbackId: "direct-playback",
    resource: "index.m3u8"
  }, { signal: controller.signal });
  assert.equal(manifest.encoding, "utf8");
  assert.match(manifest.data, /#EXTM3U/);
  const rangeCalls = calls.filter((call) => call.method === "directRange");
  assert.equal(rangeCalls.length, 2);
  assert.ok(rangeCalls.every((call) => call.options.signal === controller.signal));
  assert.ok(rangeCalls.every((call) => call.options.resolvedUrl === null));
  const seg = await service.handleRpc("playback.hls.fetch", {
    playbackId: "direct-playback",
    resource: "seg_0.m4s"
  }, { signal: controller.signal });
  assert.equal(seg.encoding, "base64");
  assert.deepEqual([...Buffer.from(seg.data, "base64")], [1, 2, 3]);
  assert.equal(calls.find((call) => call.method === "directStream").options.signal, controller.signal);
  await service.handleRpc("playback.stop", { playbackId: "direct-playback" });
  assert.equal(destroyed, true);
  assert.equal(calls.some((call) => call.method === "stopEncoding"), false);
  await service.dispose();
});

test("仅支持直连的 MKV 交给本机 LocalHlsSession，不调用 Emby 转码", async () => {
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const calls = [];
  const ffmpegCalls = [];
  let destroyed = false;
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    hlsProxyFactory: null,
    clientFactory: (settings) => {
      const client = makeClient(settings, calls);
      client.getPlaybackInfo = async () => ({
        PlaySessionId: "ffmpeg-session",
        MediaSources: [{
          Id: "mkv-source",
          Container: "mkv",
          RunTimeTicks: 90_000_000,
          SupportsDirectPlay: true,
          SupportsDirectStream: true,
          SupportsTranscoding: false,
          DirectStreamUrl: "/Videos/movie/stream.mkv?api_key=must-be-removed",
          MediaStreams: [
            { Type: "Video", Codec: "h264" },
            { Type: "Audio", Codec: "aac" }
          ]
        }]
      });
      client.loadDirectRange = async (_url, options) => {
        calls.push({ method: "directRange", options });
        return {
          bytes: Uint8Array.of(1),
          start: options.start,
          end: options.start,
          total: 1,
          contentType: "video/x-matroska"
        };
      };
      client.openDirectRangeStream = async (_url, options) => {
        calls.push({ method: "directStream", options });
        return {
          body: (async function* () { yield Uint8Array.of(1); })(),
          start: options.start,
          end: options.start,
          total: 1,
          contentType: "video/x-matroska",
          resolvedUrl: "https://cdn.example/video.mkv"
        };
      };
      return client;
    },
    localHlsSessionFactory: (options) => {
      ffmpegCalls.push({ method: "create", options });
      return {
        async readResource(resource, readOptions) {
          ffmpegCalls.push({ method: "readResource", resource, options: readOptions });
          const stream = await options.openRangeStream({
            start: 0,
            end: null,
            signal: readOptions.signal
          });
          for await (const _chunk of stream.body) break;
          return resource === "index.m3u8"
            ? { encoding: "utf8", text: "#EXTM3U\nseg_0.m4s\n", contentType: "application/vnd.apple.mpegurl" }
            : { encoding: "base64", bytes: Uint8Array.of(1, 2), contentType: "video/mp4" };
        },
        destroy() { destroyed = true; }
      };
    },
    randomUUIDImpl: () => "ffmpeg-playback"
  });

  const opened = await service.handleRpc("playback.open", { itemId: "movie" });
  assert.deepEqual(opened, {
    playbackId: "ffmpeg-playback",
    itemId: "movie",
    mediaSourceId: "mkv-source",
    playSessionId: "ffmpeg-session",
    streamMode: "local-hls",
    hlsUrl: "https://agent-companion.local/hls/ffmpeg-playback/index.m3u8",
    startPositionTicks: 0,
    subtitles: [],
    selectedSubtitleIndex: null,
    subtitleMode: "off",
    qualityLabel: "SD MKV H264",
    sourceKey: "sd|mkv#0"
  });
  assert.equal(ffmpegCalls[0].options.durationSeconds, 9);
  assert.equal(ffmpegCalls[0].options.mediaSource.Container, "mkv");
  const controller = new AbortController();
  const playlist = await service.handleRpc(
    "playback.hls.fetch",
    { playbackId: opened.playbackId, resource: "index.m3u8" },
    { signal: controller.signal }
  );
  assert.match(playlist.data, /#EXTM3U/);
  assert.equal(calls.find((call) => call.method === "directStream").options.signal, controller.signal);
  assert.equal(calls.some((call) => call.method === "directRange"), false);
  await service.handleRpc("playback.stop", { playbackId: opened.playbackId });
  assert.equal(destroyed, true);
  assert.equal(calls.some((call) => call.method === "stopEncoding"), false);
});

test("图形字幕新长流被 CDN 持续拒绝时刷新地址并降级分块 Range，保留原 PlaySession", async () => {
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const calls = [];
  const created = [];
  const rangeAttempts = [];
  const streamAttempts = [];
  let failedReplacementDestroyed = 0;
  let warmCalls = 0;
  const mediaStreams = [
    { Type: "Video", Index: 0, Codec: "h264" },
    { Type: "Audio", Index: 1, Codec: "aac" },
    { Type: "Subtitle", Index: 2, Codec: "hdmv_pgs_subtitle", Language: "chi", IsTextSubtitleStream: false, IsExternal: false }
  ];
  const mediaSourceFor = (tag) => ({
    Id: "mp4-source",
    Container: "mp4",
    RunTimeTicks: 100_000_000,
    SupportsDirectPlay: true,
    SupportsDirectStream: true,
    SupportsTranscoding: false,
    DirectStreamUrl: `/Videos/movie/stream.mp4?tag=${tag}`,
    MediaStreams: mediaStreams
  });
  let playbackInfoCalls = 0;
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    hlsProxyFactory: null,
    clientFactory: (settings) => {
      const client = makeClient(settings, calls);
      client.getPlaybackInfo = async (itemId, userId, options) => {
        playbackInfoCalls += 1;
        calls.push({ method: "playbackInfo", itemId, userId, options });
        return {
          PlaySessionId: playbackInfoCalls === 1 ? "session-v1" : "session-v2",
          MediaSources: [mediaSourceFor(playbackInfoCalls === 1 ? "v1" : "v2")]
        };
      };
      client.loadDirectRange = async (url, options) => {
        rangeAttempts.push({ url: String(url), resolvedUrl: options.resolvedUrl });
        return {
          bytes: Uint8Array.of(1),
          start: options.start,
          end: options.start,
          total: 1,
          contentType: "video/mp4",
          resolvedUrl: String(url).includes("tag=v1")
            ? "https://cdn.example/video-v1.mp4?expires=old"
            : "https://cdn.example/video-v2.mp4?expires=fresh"
        };
      };
      client.openDirectRangeStream = async (url, options) => {
        streamAttempts.push({ url: String(url), resolvedUrl: options.resolvedUrl });
        // 真实 CDN 会拒绝字幕新 FFmpeg 的第二条长 Range；即使 PlaybackInfo 已刷新也仍返回 403。
        throw new EmbyError("DIRECT_URL_EXPIRED", "媒体 CDN 地址已失效", { status: 403, retryable: true });
      };
      return client;
    },
    localHlsSessionFactory: (options) => {
      const entry = { options };
      created.push(entry);
      return {
        async readResource(resource, readOptions) {
          await options.readRange({ start: 0, end: 0, signal: readOptions.signal });
          return resource === "index.m3u8"
            ? { encoding: "utf8", text: "#EXTM3U\n", contentType: "application/vnd.apple.mpegurl" }
            : { encoding: "base64", bytes: Uint8Array.of(1), contentType: "video/mp4" };
        },
        async warm(warmOptions) {
          warmCalls += 1;
          if (options.openRangeStream) {
            const stream = await options.openRangeStream({ start: 0, end: null, signal: warmOptions.signal });
            for await (const _chunk of stream.body) break;
          } else {
            await options.readRange({ start: 0, end: 0, signal: warmOptions.signal });
          }
          return { startSegmentIndex: 0, startTimeSeconds: warmOptions.startTimeSeconds };
        },
        destroy() { failedReplacementDestroyed += 1; }
      };
    },
    randomUUIDImpl: () => "expired-playback"
  });

  const opened = await service.handleRpc("playback.open", { itemId: "movie" });
  assert.equal(opened.streamMode, "local-hls");
  assert.equal(opened.playSessionId, "session-v1");
  await service.handleRpc("playback.hls.fetch", { playbackId: opened.playbackId, resource: "index.m3u8" });
  assert.equal(rangeAttempts.length, 1);
  assert.equal(rangeAttempts[0].resolvedUrl, null);

  // 播放约 404 秒后切换图形字幕：烧录流重启时旧 CDN 地址已过期。
  const selected = await service.handleRpc("playback.subtitle.select", {
    playbackId: opened.playbackId,
    subtitleStreamIndex: 2,
    positionTicks: 4_040_000_000
  });
  assert.equal(selected.streamMode, "local-hls");
  assert.equal(selected.selectedSubtitleIndex, 2);

  // 长流依次尝试缓存 CDN、旧入口和刷新后的入口；都被拒绝后才降级有限分块读取。
  assert.equal(streamAttempts.length, 3);
  assert.equal(streamAttempts[0].resolvedUrl, "https://cdn.example/video-v1.mp4?expires=old");
  assert.match(streamAttempts[1].url, /tag=v1/);
  assert.equal(streamAttempts[1].resolvedUrl, null);
  assert.match(streamAttempts[2].url, /tag=v2/);
  assert.equal(streamAttempts[2].resolvedUrl, null);
  assert.equal(rangeAttempts.length, 2);
  assert.match(rangeAttempts[1].url, /tag=v2/);
  assert.equal(rangeAttempts[1].resolvedUrl, null);
  assert.equal(playbackInfoCalls, 2);
  const refreshCall = calls.filter((call) => call.method === "playbackInfo")[1];
  assert.equal(refreshCall.options.startTimeTicks, 4_040_000_000);
  // 第 0 个是初始会话，第 1 个（长流失败）和第 2 个（分块成功）是字幕替换尝试。
  assert.equal(created.length, 3);
  assert.equal(typeof created[1].options.openRangeStream, "function");
  assert.equal(created[2].options.openRangeStream, null);
  // 失败的替换会话 + 被替换掉的初始会话均被销毁。
  assert.equal(failedReplacementDestroyed, 2);
  assert.equal(warmCalls, 2);

  // 进度上报仍走开播时的 PlaySession，时间轴不因刷新而切换。
  await service.handleRpc("playback.progress", {
    playbackId: opened.playbackId,
    positionSeconds: 405
  });
  const progress = calls.filter((call) => call.method === "progress").at(-1);
  assert.equal(progress.session.playSessionId, "session-v1");
});

test("CDN 拒绝新旧媒体流共存时，停止旧流后重试图形字幕流初始化成功", async () => {
  // 与上一个用例同场景，但分块 Range 也一律 403（反盗连按“第二个读者”卡）：
  // 只有停掉旧流（第一位读者让出）之后才放行。
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  let oldStreamAlive = false;
  let oldDestroyed = false;
  let createdCount = 0;
  const mediaStreams = [
    { Type: "Video", Index: 0, Codec: "h264" },
    { Type: "Audio", Index: 1, Codec: "aac" },
    { Type: "Subtitle", Index: 2, Codec: "hdmv_pgs_subtitle", Language: "chi", IsTextSubtitleStream: false, IsExternal: false }
  ];
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    hlsProxyFactory: null,
    clientFactory: (settings) => {
      const client = makeClient(settings, []);
      client.getPlaybackInfo = async () => ({
        PlaySessionId: "session-v1",
        MediaSources: [{
          Id: "mp4-source",
          Container: "mp4",
          RunTimeTicks: 100_000_000,
          SupportsDirectPlay: true,
          SupportsDirectStream: true,
          SupportsTranscoding: false,
          DirectStreamUrl: "/Videos/movie/stream.mp4?tag=v1",
          MediaStreams: mediaStreams
        }]
      });
      client.loadDirectRange = async (_url, options) => {
        // 旧流还活着时，任何第二个读者（无论长流还是分块）都被 403；旧流销毁后放行。
        if (oldStreamAlive) {
          throw new EmbyError("DIRECT_URL_EXPIRED", "媒体 CDN 地址已失效", { status: 403, retryable: true });
        }
        return {
          bytes: Uint8Array.of(1),
          start: options.start,
          end: options.start,
          total: 1,
          contentType: "video/mp4",
          resolvedUrl: "https://cdn.example/video-v1.mp4?expires=fresh"
        };
      };
      client.openDirectRangeStream = async () => {
        throw new EmbyError("DIRECT_URL_EXPIRED", "媒体 CDN 地址已失效", { status: 403, retryable: true });
      };
      return client;
    },
    localHlsSessionFactory: (options) => {
      const isInitial = createdCount === 0;
      createdCount += 1;
      return {
        async warm(warmOptions) {
          if (options.openRangeStream) {
            const stream = await options.openRangeStream({ start: 0, end: null, signal: warmOptions.signal });
            for await (const _chunk of stream.body) break;
          } else {
            await options.readRange({ start: 0, end: 0, signal: warmOptions.signal });
          }
          return { startSegmentIndex: 0, startTimeSeconds: warmOptions.startTimeSeconds };
        },
        destroy() {
          if (isInitial) {
            oldStreamAlive = false;
            oldDestroyed = true;
          }
        }
      };
    },
    randomUUIDImpl: () => "coexist-playback"
  });

  const opened = await service.handleRpc("playback.open", { itemId: "movie" });
  assert.equal(opened.streamMode, "local-hls");
  oldStreamAlive = true; // 旧本地 HLS 会话正占用第一位读者

  const selected = await service.handleRpc("playback.subtitle.select", {
    playbackId: opened.playbackId,
    subtitleStreamIndex: 2,
    positionTicks: 4_040_000_000
  });
  // 长流与分块都被拒后，第三级「停旧流再试」成功，字幕切换完成。
  assert.equal(oldDestroyed, true);
  assert.equal(selected.streamMode, "local-hls");
  assert.equal(selected.selectedSubtitleIndex, 2);
});

test("停止转码失败时保留会话，登出会重试后再删除 Token", async () => {
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const calls = [];
  let stopAttempts = 0;
  const storage = new FakeStorage(config, "token");
  const service = new EmbyService({
    storage,
    clientFactory: (settings) => {
      const client = makeClient(settings, calls);
      client.stopActiveEncoding = async (playSessionId) => {
        stopAttempts += 1;
        calls.push({ method: "stopEncoding", playSessionId, attempt: stopAttempts });
        if (stopAttempts === 1) throw new EmbyError("NETWORK_ERROR", "temporary", { retryable: true });
      };
      return client;
    },
    randomUUIDImpl: () => "retry-playback"
  });

  await service.handleRpc("playback.open", { itemId: "movie" }, { targetId: "target-1" });
  const status = await service.handleRpc("auth.logout");

  assert.equal(stopAttempts, 2);
  assert.equal(status.connected, false);
  assert.deepEqual(storage.deletedTokens, [{ serverId: "server", userId: "user" }]);
});

const RESOURCE_CONFIG = { baseUrl: "https://emby.example", serverId: "server", userId: "user", username: "alice", deviceId: "device" };
const ISSUED_IMAGE = "https://emby.example/Items/episode/Images/Primary";
const MASTER = "https://emby.example/Videos/movie/master.m3u8?MediaSourceId=media-source";
// 合法清单里的分片可以不在 Videos/ 之下（反向代理、转码目录等）。
const MASTER_TEXT = [
  "#EXTM3U",
  "#EXT-X-MAP:URI=\"https://emby.example/Videos/movie/hls1/main/init.mp4\"",
  "#EXTINF:6,",
  "https://emby.example/Videos/movie/hls1/main/0.ts",
  "#EXTINF:6,",
  "https://emby.example/transcoding/abc/1.ts"
].join("\n");

function resourceService(calls, overrides = {}) {
  return new EmbyService({
    storage: new FakeStorage(RESOURCE_CONFIG, "token"),
    randomUUIDImpl: () => "resource-playback",
    clientFactory: (settings) => {
      const client = makeClient(settings, calls);
      return {
        ...client,
        async loadResource(url, options) {
          if (options.responseType === "text" && String(url).includes("master.m3u8")) {
            calls.push({ method: "resource", url, options });
            return { text: MASTER_TEXT, contentType: "application/vnd.apple.mpegurl", url };
          }
          return client.loadResource(url, options);
        },
        ...overrides
      };
    }
  });
}

test("resource.load 只允许图片/HLS，返回 base64 且把 bridge AbortSignal 原样传给 Client", async () => {
  const calls = [];
  const service = resourceService(calls);
  await service.handleRpc("home.get");
  const controller = new AbortController();
  const result = await service.handleRpc("resource.load", {
    url: ISSUED_IMAGE,
    resourceType: "image"
  }, { signal: controller.signal, requestId: "resource-1" });
  assert.deepEqual(result, {
    data: "AQID",
    encoding: "base64",
    contentType: "image/jpeg",
    url: ISSUED_IMAGE
  });
  assert.equal(calls.find((call) => call.method === "resource").options.signal, controller.signal);
  const opened = await service.handleRpc("playback.open", { itemId: "movie" });
  assert.equal(opened.hlsUrl, MASTER);
  await service.handleRpc("resource.load", { url: MASTER, resourceType: "hls", responseType: "text" });
  const segment = await service.handleRpc("resource.load", {
    url: "https://emby.example/Videos/movie/hls1/main/0.ts",
    resourceType: "hls"
  });
  assert.equal(segment.encoding, "base64");
  assert.equal(segment.data, "AQID");
  await assert.rejects(
    service.handleRpc("resource.load", {
      url: "https://emby.example/Users/1",
      resourceType: "json"
    }),
    (error) => error.code === "UNSUPPORTED_RESOURCE_TYPE"
  );
});

test("resource.load 在 binaryResponse 时直接返回字节，文本清单仍是 utf8", async () => {
  const service = resourceService([]);
  await service.handleRpc("home.get");
  const image = await service.handleRpc("resource.load", {
    url: ISSUED_IMAGE,
    resourceType: "image"
  }, { binaryResponse: true });
  assert.equal(image.encoding, "binary");
  assert.ok(image.data instanceof Uint8Array);
  assert.deepEqual([...image.data], [1, 2, 3]);
  assert.equal(image.contentType, "image/jpeg");
  await service.handleRpc("playback.open", { itemId: "movie" });
  const manifest = await service.handleRpc("resource.load", { url: MASTER, resourceType: "hls", responseType: "text" }, { binaryResponse: true });
  assert.equal(manifest.encoding, "utf8");
  assert.match(manifest.data, /^#EXTM3U/);
});

test("401 自动删除 Keychain Token、保留服务器和用户名用于重新登录", async () => {
  const config = {
    baseUrl: "https://emby.example",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const storage = new FakeStorage(config, "expired");
  const service = new EmbyService({
    storage,
    clientFactory: () => ({
      async getViews() { throw new EmbyError("UNAUTHORIZED", "expired", { status: 401 }); },
      async getResume() { return { Items: [] }; },
      async getLatest() { return []; }
    })
  });
  await assert.rejects(service.handleRpc("home.get"), { code: "UNAUTHORIZED" });
  assert.deepEqual(await service.handleRpc("connection.status"), {
    connected: false,
    baseUrl: "https://emby.example",
    username: "alice",
    serverId: "server",
    userId: "user"
  });
  assert.deepEqual(storage.deletedTokens, [{ serverId: "server", userId: "user" }]);
});

test("DTO 与进度换算处理缺失字段和边界", () => {
  const client = { imageUrl: () => "unused" };
  assert.equal(secondsToTicks(-1), 0);
  assert.equal(secondsToTicks(1.25), 12_500_000);
  assert.deepEqual(mapEmbyItem({ Id: "1" }, client), {
    id: "1",
    name: "未命名",
    type: "Video",
    progressPercent: 0,
    positionTicks: 0,
    played: false
  });
});

test("原生直放按容器和运行时能力探测判断，高码率直放不再被 40 Mbps 拦截", () => {
  assert.equal(mediaSourceSupportsRendererFmp4({
    Container: "mp4",
    MediaStreams: [
      { Type: "Video", Codec: "h264" },
      { Type: "Audio", Codec: "aac" }
    ]
  }), true);
  assert.equal(mediaSourceSupportsRendererFmp4({
    Container: "mkv",
    MediaStreams: [
      { Type: "Video", Codec: "h264" },
      { Type: "Audio", Codec: "aac" }
    ]
  }), false);
  assert.equal(mediaSourceSupportsRendererFmp4({
    Container: "mp4",
    MediaStreams: [
      { Type: "Video", Codec: "hevc" },
      { Type: "Audio", Codec: "aac" }
    ]
  }), false);
  assert.equal(mediaSourceSupportsRendererFmp4({
    Container: "mp4",
    MediaStreams: [
      { Type: "Video", Codec: "hevc" },
      { Type: "Audio", Codec: "aac" }
    ]
  }, { hevcMp4: true, aac: true }), true);
  assert.equal(mediaSourceSupportsRendererFmp4({
    Container: "mp4",
    MediaStreams: [
      { Type: "Video", Codec: "h264", BitDepth: 10 },
      { Type: "Audio", Codec: "aac" }
    ]
  }), false);
  assert.equal(mediaSourceSupportsRendererFmp4({
    Container: "mp4",
    MediaStreams: [
      { Type: "Video", Codec: "h264" },
      { Type: "Audio", Codec: "aac" },
      { Type: "Audio", Codec: "eac3" }
    ]
  }), false);
  // 原生直放不经 CDP Base64，95 Mbps H.264 MP4 可直接放行直放。
  assert.equal(mediaSourceSupportsRendererFmp4({
    Container: "mp4",
    Bitrate: 95_400_000,
    MediaStreams: [
      { Type: "Video", Codec: "h264", BitDepth: 8, BitRate: 94_998_420 },
      { Type: "Audio", Codec: "aac", BitRate: 317_000 }
    ]
  }), true);
});

test("不兼容 MP4 在进入 Renderer 前自动切换到本地 HLS", async () => {
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const calls = [];
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    hlsProxyFactory: null,
    clientFactory: (settings) => {
      const client = makeClient(settings, calls);
      client.getPlaybackInfo = async () => ({
        PlaySessionId: "hevc-session",
        MediaSources: [{
          Id: "hevc-source",
          Container: "mp4",
          RunTimeTicks: 10_000_000,
          SupportsDirectPlay: true,
          SupportsDirectStream: true,
          SupportsTranscoding: false,
          DirectStreamUrl: "/Videos/movie/stream.mp4",
          MediaStreams: [
            { Type: "Video", Index: 0, Codec: "hevc" },
            { Type: "Audio", Index: 1, Codec: "aac" },
            { Type: "Audio", Index: 2, Codec: "eac3" }
          ]
        }]
      });
      return client;
    },
    localHlsSessionFactory: () => ({ destroy() {} }),
    randomUUIDImpl: () => "hevc-playback"
  });

  const opened = await service.handleRpc("playback.open", { itemId: "movie" });
  assert.equal(opened.streamMode, "local-hls");
  await service.handleRpc("playback.stop", { playbackId: opened.playbackId });
});

test("95 Mbps H.264 MP4 在支持媒体拦截时原生直放；无拦截时交本地 HLS 限码率转码", async () => {
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const calls = [];
  let localHlsOptions = null;
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: (settings) => {
      const client = makeClient(settings, calls);
      client.getPlaybackInfo = async () => ({
        PlaySessionId: "concert-session",
        MediaSources: [{
          Id: "concert-4k",
          Name: "4K - 95 Mbps",
          Container: "mp4",
          Bitrate: 95_400_000,
          RunTimeTicks: 90_229_300_000,
          SupportsDirectPlay: true,
          SupportsDirectStream: true,
          SupportsTranscoding: false,
          DirectStreamUrl: "/Videos/concert/stream.mp4",
          MediaStreams: [
            { Type: "Video", Index: 0, Codec: "h264", Height: 2160, BitDepth: 8, BitRate: 94_998_420 },
            { Type: "Audio", Index: 1, Codec: "aac", BitRate: 317_000 }
          ]
        }]
      });
      client.openDirectRangeStream = async (_url, options) => ({
        body: (async function* () { yield Uint8Array.of(1); })(),
        start: options.start,
        end: options.start,
        total: 1,
        contentType: "video/mp4",
        async cancel() {}
      });
      return client;
    },
    localHlsSessionFactory: (options) => {
      localHlsOptions = options;
      return { destroy() {} };
    },
    interceptor: { register: registerMediaInterceptPort, toUrl: toMediaInterceptUrl },
    randomUUIDImpl: () => "concert-playback"
  });

  const directOpened = await service.handleRpc("playback.open", { itemId: "concert" }, { mediaTransport: "intercept" });
  assert.equal(directOpened.streamMode, "direct-mp4");
  assert.match(directOpened.directMediaUrl, /^https:\/\/agent-companion\.invalid\//);
  assert.equal(localHlsOptions, null, "原生直放时不启动本机 FFmpeg");
  await service.handleRpc("playback.stop", { playbackId: directOpened.playbackId });

  const localOpened = await service.handleRpc("playback.open", { itemId: "concert" });
  assert.equal(localOpened.streamMode, "local-hls");
  assert.equal(localHlsOptions.mediaSource.Id, "concert-4k");
  assert.equal(localHlsOptions.maxHeight, 1080);
  assert.equal(typeof localHlsOptions.openRangeStream, "function");
  await service.handleRpc("playback.stop", { playbackId: localOpened.playbackId });
  await service.dispose();
});

// ===== 多源选择（选源）=====

function multiSourceMediaSources() {
  // 模拟《七龙珠》一集的多版本：4K/1080p mkv 带字幕，720p mp4 无字幕。
  return [
    {
      Id: "src-4k", Container: "mkv", Name: "4K - 11 Mbps",
      SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: false,
      DirectStreamUrl: "/Videos/ep/stream.mkv?src=4k",
      MediaStreams: [
        { Type: "Video", Index: 0, Codec: "hevc", Height: 2160, BitRate: 11_000_000 },
        { Type: "Audio", Index: 1, Codec: "ac3" },
        { Type: "Subtitle", Index: 2, Codec: "ass", Language: "chi", IsTextSubtitleStream: false }
      ]
    },
    {
      Id: "src-1080", Container: "mkv", Name: "1080p - 34 Mbps",
      SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: false,
      DirectStreamUrl: "/Videos/ep/stream.mkv?src=1080",
      MediaStreams: [
        { Type: "Video", Index: 0, Codec: "h264", Height: 1080, BitRate: 34_000_000 },
        { Type: "Audio", Index: 1, Codec: "dts" },
        { Type: "Subtitle", Index: 2, Codec: "ass", Language: "chi", IsTextSubtitleStream: false }
      ]
    },
    {
      Id: "src-720", Container: "mp4", Name: "720p - 6 Mbps",
      SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: false,
      DirectStreamUrl: "/Videos/ep/stream.mp4?src=720",
      MediaStreams: [
        { Type: "Video", Index: 0, Codec: "h264", Height: 720, BitRate: 6_000_000 },
        { Type: "Audio", Index: 1, Codec: "aac" }
      ]
    }
  ];
}

test("pickMediaSource：默认选有字幕的最高画质源，忽略无字幕的 mp4", () => {
  const sources = multiSourceMediaSources();
  const { mediaSource, ordinal } = pickMediaSource(sources);
  assert.equal(mediaSource.Id, "src-4k", "应选 4K 带字幕源而非 720p mp4");
  assert.equal(ordinal, 0);
});

test("pickMediaSource：preferredSourceKey 命中时强制用指定源", () => {
  const sources = multiSourceMediaSources();
  const key = computeSourceKey(sources[1], 1); // 1080p mkv
  const { mediaSource } = pickMediaSource(sources, { preferredSourceKey: key });
  assert.equal(mediaSource.Id, "src-1080");
});

test("pickMediaSource：无字幕时仍直接选出最高画质的可播放源", () => {
  const noSubs = [{ Id: "x", Container: "mp4", SupportsDirectStream: true, DirectStreamUrl: "/a.mp4", MediaStreams: [{ Type: "Video", Index: 0, Codec: "h264", Height: 720 }] }];
  const { mediaSource } = pickMediaSource(noSubs);
  assert.equal(mediaSource?.Id, "x");
});

test("pickMediaSource：优先零转码直放；同等可直放或同等转码时选更低成本源", () => {
  const sources = [
    {
      Id: "h264-high", Container: "mp4", SupportsDirectStream: true,
      DirectStreamUrl: "/high.mp4", Bitrate: 35_600_000,
      MediaStreams: [
        { Type: "Video", Codec: "h264", Height: 2160, BitRate: 35_400_000, IsInterlaced: false },
        { Type: "Audio", Codec: "aac" }
      ]
    },
    {
      Id: "hevc-efficient", Container: "mp4", SupportsDirectStream: true,
      DirectStreamUrl: "/efficient.mp4", Bitrate: 10_500_000,
      MediaStreams: [
        { Type: "Video", Codec: "hevc", Height: 2232, BitRate: 10_300_000, IsInterlaced: false },
        { Type: "Audio", Codec: "aac" }
      ]
    }
  ];
  // 未探测到硬件 HEVC 解码时优先免转码 H.264 直放；支持 HEVC 直放时选码率更低的 HEVC。
  assert.equal(pickMediaSource(sources).mediaSource?.Id, "h264-high");
  assert.equal(
    pickMediaSource(sources, { capabilities: { hevcMp4: true, h264Mp4: true, aac: true } }).mediaSource?.Id,
    "hevc-efficient"
  );
  assert.equal(
    pickMediaSource(sources, { localFfmpegAvailable: false }).mediaSource?.Id,
    "h264-high",
    "没有 FFmpeg 时必须保留可直放版本"
  );
  assert.deepEqual(
    mapMediaSourceOptions(sources, { capabilities: { hevcMp4: true, h264Mp4: true, aac: true } }).map((option) => option.recommended),
    [false, true]
  );
});

test("pickMediaSource：同分辨率优先逐行源，避免仅按较低码率误选 1080i", () => {
  const sources = [
    {
      Id: "progressive", Container: "mkv", SupportsDirectStream: true,
      DirectStreamUrl: "/progressive.mkv", Bitrate: 31_500_000,
      MediaStreams: [{ Type: "Video", Codec: "h264", Height: 1080, BitRate: 31_500_000, IsInterlaced: false }]
    },
    {
      Id: "interlaced", Container: "mpegts", SupportsDirectStream: true,
      DirectStreamUrl: "/interlaced.ts", Bitrate: 26_600_000,
      MediaStreams: [{ Type: "Video", Codec: "h264", Height: 1080, BitRate: 26_600_000, IsInterlaced: true }]
    }
  ];
  assert.equal(pickMediaSource(sources).mediaSource?.Id, "progressive");
});

test("mapMediaSourceOption：产出稳定 key、可读 label 和是否有字幕", () => {
  const sources = multiSourceMediaSources();
  const options = mapMediaSourceOptions(sources);
  assert.equal(options.length, 3);
  assert.deepEqual(options.map((o) => o.sourceKey), ["4k|mkv#0", "1080p|mkv#1", "720p|mp4#2"]);
  assert.deepEqual(options.map((o) => o.hasSubtitles), [true, true, false]);
  assert.match(options[0].label, /4K/);
  assert.match(options[0].label, /MKV/);
});

function multiSourceService() {
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server", userId: "user", username: "alice", deviceId: "device"
  };
  const calls = [];
  const ffmpegCreations = [];
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    hlsProxyFactory: null,
    clientFactory: (settings) => {
      const client = makeClient(settings, calls);
      client.getPlaybackInfo = async (itemId, userId, options) => {
        calls.push({ method: "playbackInfo", itemId, options });
        return { PlaySessionId: "play-session", MediaSources: multiSourceMediaSources() };
      };
      client.getEpisodes = async () => ({ Items: [{ Id: "ep1", Name: "第一集", Type: "Episode", IndexNumber: 1 }] });
      client.getSeasons = async () => ({ Items: [{ Id: "season", Name: "第一季", Type: "Season", IndexNumber: 1 }] });
      return client;
    },
    ffmpegSessionFactory: (options) => {
      ffmpegCreations.push(options);
      return { destroy() {} };
    },
    randomUUIDImpl: () => "pb-multi"
  });
  return { service, calls, ffmpegCreations };
}

test("series.get 返回可选源列表 sourceOptions", async () => {
  const { service } = multiSourceService();
  const result = await service.handleRpc("series.get", { seriesId: "series" });
  assert.equal(Array.isArray(result.sourceOptions), true);
  assert.deepEqual(result.sourceOptions.map((o) => o.sourceKey), ["4k|mkv#0", "1080p|mkv#1", "720p|mp4#2"]);
});

test("playback.open 默认选中带字幕的 4K 源，字幕轨随之带出", async () => {
  const { service } = multiSourceService();
  const opened = await service.handleRpc("playback.open", { itemId: "ep1" });
  assert.equal(opened.mediaSourceId, "src-4k");
  assert.equal(opened.sourceKey, "4k|mkv#0");
  assert.equal(opened.subtitles.length, 1, "4K 源应带出 1 条字幕，字幕按钮才会显示");
});

test("4K HEVC + ASS 只转码音视频，文字字幕独立转换为 WebVTT，显式切 4K 放行原分辨率", async () => {
  const { service, ffmpegCreations } = multiSourceService();
  const opened = await service.handleRpc("playback.open", {
    itemId: "ep1",
    subtitlePreference: { off: false, language: "chi" }
  });
  assert.equal(opened.streamMode, "local-hls");
  assert.equal(opened.subtitleMode, "external-vtt");
  assert.equal(opened.selectedSubtitleIndex, 2);
  assert.equal(ffmpegCreations.length, 1);
  assert.equal(ffmpegCreations[0].maxHeight, 1080, "自动选中 4K 默认封顶 1080p 保流畅");
  assert.match(opened.qualityLabel, /→ 1080p/);
  assert.equal(ffmpegCreations[0].subtitleTrack, null);
  assert.equal(ffmpegCreations[0].subtitleData, null);

  const explicit4k = await service.handleRpc("playback.open", {
    itemId: "ep1",
    preferredSourceKey: "4k|mkv#0",
    subtitlePreference: { off: false, language: "chi" }
  });
  assert.equal(ffmpegCreations[1].maxHeight, null, "显式选择 4K 放行原分辨率");
  assert.doesNotMatch(explicit4k.qualityLabel, /→ 1080p/);

  const subtitle = await service.handleRpc("playback.subtitle.load", {
    playbackId: explicit4k.playbackId,
    subtitleStreamIndex: 2
  });
  assert.match(subtitle.data, /^WEBVTT/);
  assert.match(subtitle.data, /ASS 字幕/);
});

test("playback.open 按 preferredSourceKey 切到 1080p mkv 源", async () => {
  const { service } = multiSourceService();
  const opened = await service.handleRpc("playback.open", { itemId: "ep1", preferredSourceKey: "1080p|mkv#1" });
  assert.equal(opened.mediaSourceId, "src-1080");
  assert.equal(opened.sourceKey, "1080p|mkv#1");
  assert.equal(opened.subtitles.length, 1);
});

test("内嵌字幕先返回当前窗口，后台完整字幕完成后跳转直接复用", async () => {
  const config = { baseUrl: "https://emby.example", serverId: "server", userId: "user", deviceId: "device" };
  let finishFull;
  const full = new Promise((resolve) => { finishFull = resolve; });
  let windows = 0;
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: (settings) => {
      const client = makeClient(settings, []);
      client.getPlaybackInfo = async () => ({ PlaySessionId: "play", MediaSources: [{
        Id: "source", Container: "mkv", SupportsDirectStream: true, DirectStreamUrl: "/stream.mkv",
        MediaStreams: [{ Type: "Video", Index: 0, Codec: "hevc" },
          { Type: "Subtitle", Index: 2, Codec: "subrip", IsTextSubtitleStream: true }]
      }] });
      client.openDirectRangeStream = async () => { throw new Error("由测试窗口提取器接管"); };
      client.loadResource = () => full;
      return client;
    },
    ffmpegSessionFactory: () => ({ destroy() {} }),
    subtitleWindowImpl: async () => { windows++; return { data: "WEBVTT\n\n00:01:11.000 --> 00:01:13.000\n当前窗口\n", window: { from: 60, until: 120 } }; }
  });
  try {
    const opened = await service.openPlayback({ itemId: "item" });
    const first = await service.loadSubtitle({ playbackId: opened.playbackId, subtitleStreamIndex: 2, positionTicks: 900000000 });
    assert.deepEqual(first.window, { from: 60, until: 120 });
    assert.equal(windows, 1);
    finishFull({ bytes: new TextEncoder().encode("WEBVTT\n\n00:03:00.000 --> 00:03:03.000\n完整字幕\n") });
    await service.playbacks.get(opened.playbackId).subtitleFullLoader.active.promise;
    const next = await service.loadSubtitle({ playbackId: opened.playbackId, subtitleStreamIndex: 2, positionTicks: 1800000000 });
    assert.equal(next.window, undefined);
    assert.match(next.data, /完整字幕/);
    assert.equal(windows, 1, "完整字幕完成后不应再提取媒体窗口");
  } finally { finishFull({ bytes: new TextEncoder().encode("WEBVTT\n") }); await service.dispose(); }
});

test("本地媒体代理的上游分片半开时按 JS 层空闲超时中止，不再永久挂起", async () => {
  const config = { baseUrl: "https://emby.example/emby", serverId: "server", userId: "user", username: "alice", deviceId: "device" };
  const signals = [];
  // 发出一块后再无数据，且不理会 signal：模拟 Bun 编译版里 dispatcher.bodyTimeout 不生效。
  const fetchImpl = async (_url, options) => {
    signals.push(options.signal);
    let sent = false;
    return new Response(new ReadableStream({
      pull(controller) {
        if (sent) return new Promise(() => {});
        sent = true;
        controller.enqueue(Uint8Array.from([1, 2, 3]));
      }
    }, { highWaterMark: 0 }), { status: 200, headers: { "content-type": "video/mp2t" } });
  };
  let upstream = null;
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: (settings) => new EmbyClient({ ...settings, fetchImpl, streamIdleTimeoutMs: 50 }),
    hlsProxyFactory: (options) => {
      upstream = options.upstream;
      return makeFakeHlsProxy();
    }
  });
  await service.handleRpc("connection.status", {});
  const response = await upstream({
    url: "https://emby.example/emby/Videos/movie/hls1/main/0.ts",
    headers: { Accept: "*/*" },
    signal: new AbortController().signal
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "video/mp2t");
  const iterator = response.body[Symbol.asyncIterator]();
  assert.deepEqual([...(await iterator.next()).value], [1, 2, 3]);
  await assert.rejects(iterator.next(), { code: "STREAM_STALLED" });
  assert.equal(signals[0].aborted, true, "超时后应中止底层请求");
  await service.dispose();
});

test("同一目标换播时旧会话的字幕加载器与 stop 一样被回收", async () => {
  const config = { baseUrl: "https://emby.example", serverId: "server", userId: "user", username: "alice", deviceId: "device" };
  let nextId = 0;
  const service = new EmbyService({
    storage: new FakeStorage(config, "token"),
    clientFactory: (settings) => makeClient(settings, []),
    randomUUIDImpl: () => `playback-${++nextId}`
  });
  const first = await service.handleRpc("playback.open", { itemId: "movie" }, { targetId: "renderer-1" });
  const disposed = [];
  const session = service.playbacks.get(first.playbackId);
  session.subtitleLoader = { dispose: () => disposed.push("window"), cancel() {} };
  session.subtitleFullLoader = { dispose: () => disposed.push("full"), cancel() {} };
  await service.handleRpc("playback.open", { itemId: "movie" }, { targetId: "renderer-1" });
  assert.deepEqual(disposed.sort(), ["full", "window"]);
});

test("移除当前服务器时清空它的首页缓存（内存与磁盘），与登出一致", async () => {
  const serverA = { baseUrl: "https://a.example", serverId: "server-a", userId: "user-a", username: "alice", deviceId: "stable-device" };
  const serverB = { baseUrl: "https://b.example", serverId: "server-b", userId: "user-b", username: "bob", deviceId: "stable-device" };
  const storage = new MultiServerStorage(
    [serverA, serverB],
    embyServerKey(serverA),
    [[embyServerKey(serverA), "token-a"], [embyServerKey(serverB), "token-b"]]
  );
  // 磁盘缓存同一时刻只存一个服务器的数据，按 serverId/userId 匹配。
  storage.homeCache = { serverId: "server-a", userId: "user-a", snapshot: { at: Date.now(), data: { views: [], resume: [], latest: [] } } };
  storage.clearedHomeCache = 0;
  storage.loadHomeCache = async (serverId, userId) => (
    storage.homeCache?.serverId === serverId && storage.homeCache?.userId === userId ? storage.homeCache.snapshot : null
  );
  storage.saveHomeCache = async (serverId, userId, snapshot) => { storage.homeCache = { serverId, userId, snapshot }; };
  storage.clearHomeCache = async () => { storage.clearedHomeCache += 1; storage.homeCache = null; };
  const service = new EmbyService({ storage, clientFactory: (settings) => makeClient(settings, []) });

  const home = await service.handleRpc("home.get", {});
  assert.equal(home.cacheStatus, "fresh");
  // 移除非当前、也不在缓存里的服务器：不动当前服务器的缓存。
  await service.handleRpc("servers.remove", { serverKey: embyServerKey(serverB) });
  assert.equal(storage.clearedHomeCache, 0);
  assert.ok(service.homeCache, "当前服务器的内存缓存应保留");

  await service.handleRpc("servers.remove", { serverKey: embyServerKey(serverA) });
  assert.equal(storage.clearedHomeCache, 1, "移除当前服务器应清空磁盘首页缓存");
  assert.equal(service.homeCache, null);
  assert.equal(service.homeCacheKey, null);
});

test("本地媒体代理会话级缓存 302 CDN 重定向，跨源剥离认证头且 403 时自动重解析", async () => {
  const config = {
    baseUrl: "https://emby.example/emby",
    serverId: "server",
    userId: "user",
    username: "alice",
    deviceId: "device"
  };
  const originCalls = [];
  const cdnCalls = [];
  let cdnTokenVersion = 1;
  let expireFirstCachedHit = false;
  const service = new EmbyService({
    storage: new FakeStorage(config, "secret-token"),
    clientFactory: (settings) => {
      const client = makeClient(settings, []);
      client.token = settings.token;
      client.deviceId = settings.deviceId;
      client.dnsLookup = async () => [{ address: "93.184.216.34", family: 4 }];
      client.getPlaybackInfo = async () => ({
        PlaySessionId: "cdn-session",
        MediaSources: [{
          Id: "cdn-mp4",
          Container: "mp4",
          SupportsDirectPlay: true,
          SupportsDirectStream: true,
          SupportsTranscoding: false,
          DirectStreamUrl: "/Videos/movie/stream.mp4",
          MediaStreams: [
            { Type: "Video", Index: 0, Codec: "h264" },
            { Type: "Audio", Index: 1, Codec: "aac" }
          ]
        }]
      });
      client.fetchImpl = async (url, options) => {
        originCalls.push({ url: String(url), headers: { ...options.headers } });
        return new Response(null, {
          status: 302,
          headers: { Location: `https://cdn.example/video.mp4?sig=v${cdnTokenVersion}` }
        });
      };
      client.directStreamFetchImpl = async (url, options) => {
        cdnCalls.push({ url: String(url), headers: { ...options.headers } });
        if (expireFirstCachedHit && String(url).includes("sig=v1")) {
          cdnTokenVersion = 2;
          return new Response("expired", { status: 403 });
        }
        return new Response(Uint8Array.of(1, 2, 3, 4), {
          status: 206,
          headers: { "Content-Type": "video/mp4", "Content-Length": "4", "Content-Range": "bytes 0-3/100" }
        });
      };
      return client;
    },
    interceptor: { register: registerMediaInterceptPort, toUrl: toMediaInterceptUrl },
    randomUUIDImpl: () => "cdn-cache-playback"
  });
  try {
    const opened = await service.handleRpc("playback.open", { itemId: "movie" }, { mediaTransport: "intercept" });
    const proxyUrl = resolveMediaInterceptUrl(opened.directMediaUrl);

    // 第 1 次 Range 请求：Emby 源站返回 302 → CDN 206，且 CDN 请求不带任何 Emby Token。
    const r1 = await fetch(proxyUrl, { headers: { Range: "bytes=0-3" } });
    assert.equal(r1.status, 206);
    assert.equal(originCalls.length, 1);
    assert.equal(cdnCalls.length, 1);
    assert.equal(cdnCalls[0].headers["X-Emby-Token"], undefined);
    assert.equal(cdnCalls[0].headers["X-Emby-Authorization"], undefined);

    // 第 2 次 Range 请求：直接命中会话级 302 缓存，不再绕路 Emby 源站。
    const r2 = await fetch(proxyUrl, { headers: { Range: "bytes=4-7" } });
    assert.equal(r2.status, 206);
    assert.equal(originCalls.length, 1, "第二次 Range 命中 302 缓存，跳过 Emby 源站");
    assert.equal(cdnCalls.length, 2);

    // 第 3 次 Range 请求：模拟缓存签名过期返回 403 → 自动淘汰缓存并重走源站拿到 sig=v2。
    expireFirstCachedHit = true;
    const r3 = await fetch(proxyUrl, { headers: { Range: "bytes=8-11" } });
    assert.equal(r3.status, 206);
    assert.equal(originCalls.length, 2, "403 后重走 Emby 源站换新签名");
    assert.match(cdnCalls.at(-1).url, /sig=v2/);
  } finally {
    await service.dispose();
  }
});

test("R2-P1-01：resource.load 只放行本账号签发的封面与当前播放清单引用的资源，未签发的同源地址不发请求", async () => {
  const calls = [];
  const service = resourceService(calls);
  const rejectsUnauthorized = (url, resourceType, context) => assert.rejects(
    service.handleRpc("resource.load", { url, resourceType }, context),
    (error) => error.code === "UNSUPPORTED_RESOURCE_URL",
    `${resourceType} ${url}`
  );
  // 还没签发任何东西：哪怕路径长得像封面或 Videos/ 也不放行。
  await rejectsUnauthorized(ISSUED_IMAGE, "image");
  await rejectsUnauthorized("https://emby.example/Videos/movie/master.m3u8", "hls");
  await service.handleRpc("home.get");
  await service.handleRpc("playback.open", { itemId: "movie" }, { targetId: "renderer-1" });
  for (const [url, resourceType] of [
    ["https://emby.example/Users/user/Items?Recursive=true", "image"],
    ["https://emby.example/System/Info", "hls"],
    ["https://emby.example/Items/1/PlaybackInfo", "image"],
    // 路径里含 Videos/ 或图片片段但不是签发过的地址
    ["https://emby.example/Videos/other/stream.ts", "hls"],
    ["https://emby.example/emby/Users/1/Items/x/Images/Primary/../../../../System/Info", "image"],
    ["https://emby.example/Items/episode/Images/Primary/..%2f..%2f..%2fSystem%2fInfo", "image"],
    ["https://emby.example/Items/episode/Images\\Primary", "image"],
    ["https://emby.example/Videos/movie/hls1//main/0.ts", "hls"],
    // 清单里的分片要等清单加载过才登记
    ["https://emby.example/transcoding/abc/1.ts", "hls"]
  ]) await rejectsUnauthorized(url, resourceType);
  // 签发给 renderer-1 的播放资源，别的 target 不能用。
  await rejectsUnauthorized(MASTER, "hls", { targetId: "renderer-2" });
  assert.equal(calls.filter((call) => call.method === "resource").length, 0, "未授权的地址一律不发请求");

  await service.handleRpc("resource.load", { url: MASTER, resourceType: "hls", responseType: "text" }, { targetId: "renderer-1" });
  const outside = await service.handleRpc("resource.load", { url: "https://emby.example/transcoding/abc/1.ts", resourceType: "hls" }, { targetId: "renderer-1" });
  assert.equal(outside.data, "AQID", "清单引用的 Videos/ 之外的同源分片可以播放");
  const init = await service.handleRpc("resource.load", { url: "https://emby.example/Videos/movie/hls1/main/init.mp4", resourceType: "hls" }, { targetId: "renderer-1" });
  assert.equal(init.data, "AQID", "EXT-X-MAP 的初始化段也已登记");

  // 播放停止后，它的清单和分片立即失效。
  await service.handleRpc("playback.stop", { playbackId: "resource-playback" });
  await rejectsUnauthorized("https://emby.example/transcoding/abc/1.ts", "hls", { targetId: "renderer-1" });
  await rejectsUnauthorized(MASTER, "hls", { targetId: "renderer-1" });
});

test("R2-P1-01：重定向与最终地址按同一规则授权，未标类型的字节不当作媒体", async () => {
  const calls = [];
  let mode = "redirect";
  const service = resourceService(calls, {
    async loadResource(url, options) {
      calls.push({ method: "resource", url, options });
      if (options.responseType === "text") return { text: MASTER_TEXT, contentType: "application/vnd.apple.mpegurl", url };
      if (mode === "redirect") {
        // 真实 client 每一跳都调 authorize；这里模拟一跳重定向到同源的 JSON 接口。
        options.authorize("https://emby.example/System/Info");
        return { bytes: Uint8Array.of(1), contentType: "video/mp2t", contentTypeDeclared: true, url };
      }
      if (mode === "final-elsewhere") {
        return { bytes: Uint8Array.of(1), contentType: "video/mp2t", contentTypeDeclared: true, url: "https://emby.example/Users/user" };
      }
      if (mode === "untyped") {
        return { bytes: new TextEncoder().encode("{\"secret\":1}"), contentType: "application/octet-stream", contentTypeDeclared: false, url };
      }
      return { bytes: Uint8Array.of(7), contentType: "video/mp2t", contentTypeDeclared: true, url };
    }
  });
  await service.handleRpc("home.get");
  await service.handleRpc("playback.open", { itemId: "movie" });
  await service.handleRpc("resource.load", { url: MASTER, resourceType: "hls", responseType: "text" });
  const segment = { url: "https://emby.example/Videos/movie/hls1/main/0.ts", resourceType: "hls" };
  await assert.rejects(service.handleRpc("resource.load", segment), (error) => error.code === "UNSUPPORTED_RESOURCE_URL");
  mode = "final-elsewhere";
  await assert.rejects(service.handleRpc("resource.load", segment), (error) => error.code === "UNSUPPORTED_RESOURCE_URL");
  mode = "untyped";
  await assert.rejects(service.handleRpc("resource.load", segment), (error) => error.code === "UNEXPECTED_RESOURCE_RESPONSE");
  await assert.rejects(
    service.handleRpc("resource.load", { url: ISSUED_IMAGE, resourceType: "image" }),
    (error) => error.code === "UNEXPECTED_RESOURCE_RESPONSE"
  );
  mode = "ok";
  assert.deepEqual([...(await service.handleRpc("resource.load", segment, { binaryResponse: true })).data], [7]);
});

test("R2-P1-01：真实 EmbyClient 在每一跳重定向上执行授权，未授权的目标不发出请求", async () => {
  const requested = [];
  const client = new EmbyClient({
    baseUrl: "https://emby.example",
    deviceId: "device",
    token: "token",
    fetchImpl: async (url) => {
      requested.push(String(url));
      if (String(url).endsWith("/0.ts")) {
        return new Response(null, { status: 302, headers: { location: "/System/Info" } });
      }
      if (String(url).endsWith("/1.ts")) {
        return new Response(null, { status: 302, headers: { location: "/Videos/movie\\..\\..\\System/Info" } });
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
  });
  const authorize = (url) => {
    if (!new URL(url).pathname.startsWith("/Videos/movie/")) throw new EmbyError("UNSUPPORTED_RESOURCE_URL", "未授权");
  };
  await assert.rejects(
    client.loadResource("https://emby.example/Videos/movie/0.ts", { resourceType: "hls", authorize }),
    (error) => error.code === "UNSUPPORTED_RESOURCE_URL"
  );
  await assert.rejects(
    client.loadResource("https://emby.example/Videos/movie/1.ts", { resourceType: "hls", authorize }),
    (error) => error.code === "UNSAFE_REDIRECT"
  );
  assert.deepEqual(requested, ["https://emby.example/Videos/movie/0.ts", "https://emby.example/Videos/movie/1.ts"]);
  client.close?.();
});

test("resource.load 遇到同源的 JSON 响应时报错，正文不交给界面", async () => {
  const secretBody = JSON.stringify({ Name: "私有库", AccessToken: "leak" });
  let master = true;
  const service = resourceService([], {
    async loadResource(url, options) {
      if (master && options.responseType === "text") {
        master = false;
        return { text: MASTER_TEXT, contentType: "application/vnd.apple.mpegurl", url };
      }
      return options.responseType === "text"
        ? { text: secretBody, contentType: "application/json", url }
        : { bytes: new TextEncoder().encode(secretBody), contentType: "application/json; charset=utf-8", url };
    }
  });
  await service.handleRpc("home.get");
  await service.handleRpc("playback.open", { itemId: "movie" });
  await service.handleRpc("resource.load", { url: MASTER, resourceType: "hls", responseType: "text" });
  for (const params of [
    { url: ISSUED_IMAGE, resourceType: "image" },
    { url: "https://emby.example/Videos/movie/hls1/main/0.ts", resourceType: "hls" },
    { url: MASTER, resourceType: "hls" }
  ]) {
    await assert.rejects(
      service.handleRpc("resource.load", params, { binaryResponse: true }),
      (error) => error.code === "UNEXPECTED_RESOURCE_RESPONSE" && !String(error.message).includes("leak")
    );
  }
});

test("两个独立 EmbyService 实例共用 emby.json 并发登录不同服务器，两台都保留", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { EmbyStorage } = await import("../cards/emby/emby-storage.mjs");
  const directory = await mkdtemp(join(tmpdir(), "agent-companion-emby-two-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const secrets = new Map();
  const secretStore = {
    label: "测试凭证库",
    read: async (service, account) => secrets.get(`${service}/${account}`) ?? null,
    write: async (service, account, value) => { secrets.set(`${service}/${account}`, value); },
    delete: async (service, account) => secrets.delete(`${service}/${account}`)
  };
  const create = (serverId) => new EmbyService({
    storage: new EmbyStorage({ configPath: join(directory, "emby.json"), homeCachePath: join(directory, "home.json"), secretStore }),
    loginHostGuard: async () => {},
    hlsProxyFactory: null,
    ffmpegAvailable: false,
    clientFactory: () => ({
      async authenticate() {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { AccessToken: `token-${serverId}`, ServerId: serverId, User: { Id: "user" } };
      },
      close() {}
    })
  });
  const codexSide = create("server-a");
  const paseoSide = create("server-b");
  // 两边都先读到空列表，再同时登录。
  await Promise.all([codexSide.handleRpc("servers.list", {}), paseoSide.handleRpc("servers.list", {})]);
  await Promise.all([
    codexSide.handleRpc("auth.login", { baseUrl: "https://a.example", username: "alice", password: "pw" }),
    paseoSide.handleRpc("auth.login", { baseUrl: "https://b.example", username: "alice", password: "pw" })
  ]);
  const reader = new EmbyStorage({ configPath: join(directory, "emby.json"), secretStore });
  const state = await reader.loadState();
  assert.deepEqual(new Set(state.servers.map((entry) => entry.serverId)), new Set(["server-a", "server-b"]));
  const listed = await codexSide.handleRpc("servers.list", {});
  assert.equal(listed.servers.length, 2, "列表以磁盘为准，能看到另一个进程加的服务器");
});

async function sharedEmbyDirectory(t) {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { EmbyStorage } = await import("../cards/emby/emby-storage.mjs");
  const directory = await mkdtemp(join(tmpdir(), "agent-companion-emby-shared-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const secrets = new Map();
  const hooks = { beforeDelete: null };
  const secretStore = {
    label: "测试凭证库",
    read: async (service, account) => secrets.get(`${service}/${account}`) ?? null,
    write: async (service, account, value) => { secrets.set(`${service}/${account}`, value); },
    delete: async (service, account) => {
      await hooks.beforeDelete?.(service, account);
      return secrets.delete(`${service}/${account}`);
    }
  };
  const storage = () => new EmbyStorage({ configPath: join(directory, "emby.json"), homeCachePath: join(directory, "home.json"), secretStore });
  const token = () => [...secrets.entries()].find(([key]) => key.endsWith("/server:user"))?.[1] ?? null;
  return { secrets, hooks, storage, token };
}

function sameAccountService(shared, { tokens, clientOverrides = {} }) {
  let issued = 0;
  return new EmbyService({
    storage: shared.storage(),
    loginHostGuard: async () => {},
    hlsProxyFactory: null,
    ffmpegAvailable: false,
    clientFactory: (settings) => ({
      ...makeClient(settings, []),
      async authenticate() {
        return { AccessToken: tokens[issued++], ServerId: "server", User: { Id: "user" } };
      },
      close() {},
      ...clientOverrides
    })
  });
}

const LOGIN = { baseUrl: "https://emby.example", username: "alice", password: "pw" };

test("R2-P1-02：移除服务器与另一进程重新登录同一账号交错时，新凭证与新配置一起保留", async (t) => {
  const shared = await sharedEmbyDirectory(t);
  const remover = sameAccountService(shared, { tokens: ["token-old"] });
  const relogin = sameAccountService(shared, { tokens: ["token-new"] });
  await remover.handleRpc("auth.login", LOGIN);
  await relogin.handleRpc("servers.list", {});

  // 移除方删除凭证时停住，期间另一个进程重新登录同一账号。
  let releaseDelete;
  const deleteGate = new Promise((resolve) => { releaseDelete = resolve; });
  let deleteReached;
  const reached = new Promise((resolve) => { deleteReached = resolve; });
  shared.hooks.beforeDelete = async () => {
    shared.hooks.beforeDelete = null;
    deleteReached();
    await deleteGate;
  };
  const removing = remover.handleRpc("servers.remove", { serverKey: "server:user" });
  await reached;
  const loggingIn = relogin.handleRpc("auth.login", LOGIN);
  // 登录要么已完成（旧实现：锁外删凭证），要么在等锁（同一把锁里删凭证）。
  await Promise.race([loggingIn, new Promise((resolve) => setTimeout(resolve, 300))]);
  releaseDelete();
  await Promise.all([removing, loggingIn]);

  const state = await shared.storage().loadState();
  assert.deepEqual(state.servers.map((entry) => embyServerKey(entry)), ["server:user"], "重新登录的配置还在");
  assert.equal(shared.token(), "token-new", "重新登录得到的新凭证没有被移除方删掉");
  assert.equal((await relogin.handleRpc("connection.status")).connected, true);
});

test("R2-P1-02：旧会话收到 401 时只删除发起请求所用的那一代凭证", async (t) => {
  const shared = await sharedEmbyDirectory(t);
  let rotate = null;
  const stale = sameAccountService(shared, {
    tokens: ["token-old"],
    clientOverrides: {
      async getViews() {
        // 请求在路上时，另一个进程为同一账号重新登录，凭证库里已是新一代。
        await rotate?.();
        throw new EmbyError("UNAUTHORIZED", "expired", { status: 401 });
      }
    }
  });
  await stale.handleRpc("auth.login", LOGIN);
  const fresh = sameAccountService(shared, { tokens: ["token-new"] });
  rotate = () => fresh.handleRpc("auth.login", LOGIN);
  await assert.rejects(stale.handleRpc("home.get"), { code: "UNAUTHORIZED" });
  assert.equal(shared.token(), "token-new", "新一代凭证保留");
  assert.equal((await stale.handleRpc("connection.status")).connected, false, "旧会话自己断开");

  // 凭证仍是这一代时照常删除。
  rotate = null;
  const sameGeneration = sameAccountService(shared, {
    tokens: ["token-third"],
    clientOverrides: { async getViews() { throw new EmbyError("UNAUTHORIZED", "expired", { status: 401 }); } }
  });
  await sameGeneration.handleRpc("auth.login", LOGIN);
  await assert.rejects(sameGeneration.handleRpc("home.get"), { code: "UNAUTHORIZED" });
  assert.equal(shared.token(), null);
});

test("R2-P1-03：另一个进程添加第一台服务器后，本进程列表显示已连接，切换后可直接使用", async (t) => {
  const shared = await sharedEmbyDirectory(t);
  const local = sameAccountService(shared, { tokens: [] });
  const other = sameAccountService(shared, { tokens: ["token-other"] });
  // 本进程先读到空配置，另一个进程随后保存第一台有凭证的服务器。
  assert.deepEqual(await local.handleRpc("servers.list", {}), { servers: [] });
  await other.handleRpc("auth.login", LOGIN);

  const listed = await local.handleRpc("servers.list", {});
  assert.equal(listed.servers.length, 1);
  assert.equal(listed.servers[0].active, true);
  assert.equal(listed.servers[0].connected, true, "列表里的当前服务器就是本进程实际连着的");
  const status = await local.handleRpc("servers.switch", { serverKey: "server:user" });
  assert.equal(status.connected, true);
  const home = await local.handleRpc("home.get");
  assert.ok(Array.isArray(home.resume), "切换后能直接用");
});

test("R2-P1-03：servers.switch 遇到本地还没建立连接的同一 key 时重建连接", async (t) => {
  const shared = await sharedEmbyDirectory(t);
  const local = sameAccountService(shared, { tokens: [] });
  const other = sameAccountService(shared, { tokens: ["token-other"] });
  await local.handleRpc("connection.status");
  await other.handleRpc("auth.login", LOGIN);
  // 不先 list，直接切换到磁盘上已是 active 的这台。
  const status = await local.handleRpc("servers.switch", { serverKey: "server:user" });
  assert.equal(status.connected, true);
  assert.equal(status.serverId, "server");
});

test("R2-P1-05 回归：旧一代 disposeTarget 的停止上报晚于同一 targetId 新播放打开时，不会删掉新播放的归属", async () => {
  const { createService } = await import("../cards/emby/service.mjs");
  const config = { baseUrl: "https://emby.example", serverId: "server", userId: "user", username: "alice", deviceId: "device" };
  const storage = new FakeStorage(config, "token");
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let stopReports = 0;
  let nextId = 0;
  const engine = new EmbyService({
    storage,
    clientFactory: (settings) => ({
      ...makeClient(settings, []),
      // 旧一代的停止上报很慢。
      async reportPlaybackStopped() {
        stopReports += 1;
        if (stopReports === 1) await gate;
      }
    }),
    randomUUIDImpl: () => `playback-${++nextId}`
  });
  const card = createService({ embyService: engine, logger: { info() {}, warn() {}, error() {} } });
  const old = await card.methods["playback.open"]({ itemId: "movie" }, { targetId: "panel-1" });
  const disposing = card.disposeTarget("panel-1");
  await new Promise((resolve) => setImmediate(resolve));
  // 宽限期过后重连：同一 targetId 的新一代会话打开新播放。
  const fresh = await card.methods["playback.open"]({ itemId: "movie" }, { targetId: "panel-1" });
  assert.notEqual(fresh.playbackId, old.playbackId);
  release();
  await disposing;
  const progress = await card.methods["playback.progress"]({ playbackId: fresh.playbackId, positionTicks: 500 }, { targetId: "panel-1" });
  assert.equal(progress.positionTicks, 500, "新播放的归属仍在");
  await assert.rejects(
    card.methods["playback.progress"]({ playbackId: old.playbackId, positionTicks: 500 }, { targetId: "panel-1" }),
    { code: "PLAYBACK_NOT_FOUND" }
  );
  await card.dispose();
});
