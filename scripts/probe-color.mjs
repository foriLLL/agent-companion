// 使用已登录 Emby 的实际片源验证本机 HDR/DV 色彩链路与 LocalHlsSession；不向服务端上报观看进度。
// node scripts/probe-color.mjs <itemId> <sourceOrdinal> [startSeconds] [output.mp4]
import { writeFile } from "node:fs/promises";
import { EmbyStorage } from "../cards/emby/emby-storage.mjs";
import { EmbyClient, sanitizeDirectStreamUrl } from "../cards/emby/emby-client.mjs";
import { DEFAULT_HLS_SEGMENT_SECONDS, LocalHlsSession } from "../src/platform/media/local-hls-session.mjs";
import { videoColorInfo } from "../src/platform/media/video-color.mjs";

const [itemId, ordinalArg, startArg = "60", output = "/tmp/agent-companion-color-probe.mp4"] = process.argv.slice(2);
if (!itemId || !/^\d+$/.test(ordinalArg ?? "")) throw new Error("用法：node scripts/probe-color.mjs <itemId> <sourceOrdinal> [startSeconds] [output.mp4]");
const storage = new EmbyStorage();
const config = await storage.loadConfig();
if (!config) throw new Error("请先登录 Emby");
const token = await storage.readToken(config.serverId, config.userId);
const client = new EmbyClient({ ...config, token });
let session;
try {
  const signal = AbortSignal.timeout(90_000);
  const info = await client.getPlaybackInfo(itemId, config.userId, { signal });
  const mediaSource = info.MediaSources?.[Number(ordinalArg)];
  if (!mediaSource?.DirectStreamUrl) throw new Error("该片源没有本机处理所需的直连地址");
  const directUrl = sanitizeDirectStreamUrl(client.baseUrl, mediaSource.DirectStreamUrl);
  let resolvedUrl = null;
  const readRange = async (options) => {
    const result = await client.loadDirectRange(directUrl, { ...options, resolvedUrl });
    if (result.resolvedUrl) resolvedUrl = result.resolvedUrl;
    return result;
  };
  const openRangeStream = async (options) => {
    const result = await client.openDirectRangeStream(directUrl, { ...options, resolvedUrl });
    if (result.resolvedUrl) resolvedUrl = result.resolvedUrl;
    return result;
  };
  const startSeconds = Math.max(0, Number(startArg) || 0);
  const startIndex = Math.floor(startSeconds / DEFAULT_HLS_SEGMENT_SECONDS);
  session = new LocalHlsSession({
    mediaSource,
    readRange,
    openRangeStream,
    durationSeconds: Number(mediaSource.RunTimeTicks) / 10_000_000,
    initialStartTimeSeconds: startSeconds
  });
  const started = Date.now();
  await session.readResource("index.m3u8", { signal });
  const init = await session.readResource("init.mp4", { signal });
  const chunks = [Buffer.from(init.bytes)];
  let totalBytes = chunks[0].length;
  let fetched = 0;
  for (let offset = 0; offset < 3 && totalBytes < 24 * 1024 * 1024; offset += 1) {
    const seg = await session.readResource(`seg_${startIndex + offset}.m4s`, { signal });
    const chunk = Buffer.from(seg.bytes);
    chunks.push(chunk);
    totalBytes += chunk.length;
    fetched += 1;
  }
  if (!fetched) throw new Error("未生成可播放分片");
  await writeFile(output, Buffer.concat(chunks), { mode: 0o600 });
  const beforeSeek = Date.now();
  const seekIndex = startIndex + Math.round(30 / DEFAULT_HLS_SEGMENT_SECONDS);
  const seekSeg = await session.readResource(`seg_${seekIndex}.m4s`, { signal });
  if (!seekSeg.bytes?.byteLength) throw new Error("seek 后没有媒体分片");
  console.log(JSON.stringify({
    color: videoColorInfo(mediaSource),
    output,
    bytes: totalBytes,
    firstSegmentsMs: beforeSeek - started,
    seekMs: Date.now() - beforeSeek,
    startIndex,
    seekIndex
  }));
} finally {
  session?.destroy();
  client.close();
}
