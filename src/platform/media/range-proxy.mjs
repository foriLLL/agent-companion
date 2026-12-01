import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { MediaError } from "./errors.mjs";

const INITIAL_RANGE_CHUNK_BYTES = 1024 * 1024;
const STREAM_RANGE_CHUNK_BYTES = 2 * 1024 * 1024;

function cancelled(cause) {
  return new MediaError("CANCELLED", "FFmpeg 媒体处理已取消", { cause });
}

function parseRangeHeader(value) {
  if (!value) return { start: 0, end: null, partial: false };
  const match = /^bytes=(\d+)-(\d*)$/i.exec(String(value).trim());
  if (!match) throw new MediaError("INVALID_RANGE", "FFmpeg 请求了无效的媒体 Range");
  const start = Number(match[1]);
  const end = match[2] === "" ? null : Number(match[2]);
  if (!Number.isSafeInteger(start) || start < 0 || (end !== null && (!Number.isSafeInteger(end) || end < start))) {
    throw new MediaError("INVALID_RANGE", "FFmpeg 请求了无效的媒体 Range");
  }
  return { start, end, partial: true };
}

function readableStreamFrom(iterable) {
  const iterator = iterable[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      await iterator.return?.(reason);
    }
  });
}

// 为本机 FFmpeg 进程提供 127.0.0.1 HTTP Range 代理桥：
// 凭据（X-Emby-Token）与 SSRF 校验全留在 Node/Bun 侧，不放进 FFmpeg 命令行参数；
// 支持持续流（openRangeStream）断流自动续接、分块 Range（readRange）双缓冲预取，
// 以及跨平台流级背压暂停（pause/resume），在无 SIGSTOP 的 Windows 上同样阻止 FFmpeg 失控满转。
export class RangeProxy {
  constructor({ readRange = null, openRangeStream = null, onError, randomUUIDImpl = randomUUID }) {
    if (typeof readRange !== "function" && typeof openRangeStream !== "function") {
      throw new TypeError("readRange 或 openRangeStream 必须至少提供一个");
    }
    this.readRange = readRange;
    this.openRangeStream = openRangeStream;
    this.onError = onError;
    this.secretPath = `/media/${randomUUIDImpl()}`;
    this.server = null;
    this.serverRuntime = null;
    this.url = null;
    this.controllers = new Set();
    this.paused = false;
    this.resumeWaiters = new Set();
  }

  pause() {
    this.paused = true;
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    for (const waiter of [...this.resumeWaiters]) waiter.resolve();
    this.resumeWaiters.clear();
  }

  #waitIfPaused(signal) {
    if (!this.paused) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(signal.reason ?? cancelled());
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.resumeWaiters.delete(entry);
        reject(signal.reason ?? cancelled());
      };
      const entry = {
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }
      };
      this.resumeWaiters.add(entry);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async start() {
    if (this.server) return this.url;
    // Bun 对 node:http ServerResponse 的大文件持续写入存在字节偏移：同一 MKV
    // 在 Node 下 FFmpeg 从 4372 继续解析，在 Bun 下会从 4369 继续，导致 Cues
    // 失效并顺序扫描整部文件。发布二进制运行在 Bun，必须使用原生 Bun.serve。
    if (process.versions?.bun && typeof globalThis.Bun?.serve === "function") {
      const server = globalThis.Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 60,
        fetch: (request, activeServer) => this.#handleBun(request, activeServer),
        error: (error) => {
          this.onError?.(error);
          return new Response(null, { status: 502 });
        }
      });
      this.server = server;
      this.serverRuntime = "bun";
      this.url = `http://127.0.0.1:${server.port}${this.secretPath}`;
      return this.url;
    }
    const server = createServer((request, response) => {
      void this.#handle(request, response);
    });
    server.requestTimeout = 0;
    server.on("clientError", (_error, socket) => socket.destroy());
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new MediaError("FFMPEG_PROXY_FAILED", "无法启动 FFmpeg 本机媒体桥");
    }
    this.server = server;
    this.serverRuntime = "node";
    this.url = `http://127.0.0.1:${address.port}${this.secretPath}`;
    return this.url;
  }

  async close() {
    this.resume();
    for (const controller of this.controllers) controller.abort(cancelled());
    this.controllers.clear();
    const server = this.server;
    this.server = null;
    this.serverRuntime = null;
    this.url = null;
    if (!server) return;
    if (typeof server.stop === "function") {
      server.stop(true);
      return;
    }
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
  }

  async #handle(request, response) {
    const controller = new AbortController();
    this.controllers.add(controller);
    const abort = () => controller.abort(cancelled());
    request.once("aborted", abort);
    response.once("close", () => {
      if (!response.writableEnded) abort();
    });
    try {
      const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
      if (requestUrl.pathname !== this.secretPath || !["GET", "HEAD"].includes(request.method ?? "")) {
        response.writeHead(404).end();
        return;
      }
      const requested = parseRangeHeader(request.headers.range);
      if (this.openRangeStream) {
        await this.#pipeRangeStream(request, response, requested, controller.signal);
        return;
      }
      await this.#waitIfPaused(controller.signal);
      const firstEnd = requested.end === null
        ? requested.start + INITIAL_RANGE_CHUNK_BYTES - 1
        : Math.min(requested.end, requested.start + INITIAL_RANGE_CHUNK_BYTES - 1);
      const first = await this.readRange({
        start: requested.start,
        end: firstEnd,
        signal: controller.signal
      });
      const total = Number.isSafeInteger(first.total) ? first.total : null;
      if (requested.partial && total !== null && requested.start >= total) {
        response.writeHead(416, { "Content-Range": `bytes */${total}` }).end();
        return;
      }
      const finalEnd = requested.end === null
        ? (total === null ? null : total - 1)
        : (total === null ? requested.end : Math.min(requested.end, total - 1));
      const headers = {
        "Accept-Ranges": "bytes",
        "Content-Type": first.contentType || "application/octet-stream",
        "Cache-Control": "no-store"
      };
      if (requested.partial && total !== null && finalEnd !== null) {
        headers["Content-Range"] = `bytes ${requested.start}-${finalEnd}/${total}`;
        headers["Content-Length"] = String(Math.max(0, finalEnd - requested.start + 1));
      } else if (!requested.partial && total !== null) {
        headers["Content-Length"] = String(total);
      }
      response.writeHead(requested.partial ? 206 : 200, headers);
      if (request.method === "HEAD") {
        response.end();
        return;
      }

      if (!(first.bytes instanceof Uint8Array) || first.bytes.byteLength === 0) {
        response.end();
        return;
      }
      // FFmpeg 断开时 drain 永远不会来；带上 signal，连接关闭（controller 被 abort）就结束等待。
      if (!response.write(Buffer.from(first.bytes))) await once(response, "drain", { signal: controller.signal });
      let offset = first.end + 1;
      if (finalEnd !== null && offset > finalEnd) {
        response.end();
        return;
      }

      const fetchChunk = (chunkStart) => {
        const chunkEnd = finalEnd === null
          ? chunkStart + STREAM_RANGE_CHUNK_BYTES - 1
          : Math.min(finalEnd, chunkStart + STREAM_RANGE_CHUNK_BYTES - 1);
        return this.readRange({ start: chunkStart, end: chunkEnd, signal: controller.signal });
      };

      // 首块之后进入顺序流阶段：切到 2 MB 分块并保留至多 1 块预取，把公网 RTT 与 FFmpeg 编解码重叠。
      let pending = null;
      try {
        await this.#waitIfPaused(controller.signal);
        pending = fetchChunk(offset);
        pending.catch(() => {});
        while (!controller.signal.aborted) {
          const result = await pending;
          pending = null;
          const bytes = result.bytes;
          if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) break;
          offset = result.end + 1;
          const hasMore = finalEnd === null || offset <= finalEnd;
          if (hasMore && !this.paused && !controller.signal.aborted) {
            pending = fetchChunk(offset);
            pending.catch(() => {});
          }
          if (!response.write(Buffer.from(bytes))) await once(response, "drain", { signal: controller.signal });
          if (!hasMore) break;
          if (!pending) {
            await this.#waitIfPaused(controller.signal);
            pending = fetchChunk(offset);
            pending.catch(() => {});
          }
        }
      } finally {
        pending?.catch?.(() => {});
      }
      response.end();
    } catch (error) {
      // FFmpeg 自己断开连接（探测时的输入 seek、seek 时停掉旧进程）是常态，不算播放失败。
      if (!controller.signal.aborted && !["CANCELLED", "ABORTED"].includes(error?.code)) this.onError?.(error);
      if (!response.headersSent) {
        response.writeHead(error?.code === "INVALID_RANGE" ? 416 : 502);
        response.end();
      } else {
        response.destroy(error instanceof Error ? error : undefined);
      }
    } finally {
      request.off("aborted", abort);
      this.controllers.delete(controller);
    }
  }

  async #handleBun(request, server) {
    const controller = new AbortController();
    this.controllers.add(controller);
    // Bun 的 Request.signal.reason 是 code=20 的 DOMException；统一包装成业务层
    // CANCELLED，FFmpeg 主动关闭旧 Range 以 seek 时不能把它升级成播放失败。
    const abort = () => controller.abort(cancelled(request.signal.reason));
    request.signal.addEventListener("abort", abort, { once: true });
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      request.signal.removeEventListener("abort", abort);
      this.controllers.delete(controller);
    };
    try {
      const requestUrl = new URL(request.url);
      if (requestUrl.pathname !== this.secretPath || !["GET", "HEAD"].includes(request.method)) {
        cleanup();
        return new Response(null, { status: 404 });
      }
      const requested = parseRangeHeader(request.headers.get("range"));
      // 播放器暂停或前端缓冲充足时，FFmpeg 会因背压暂时停止读取输入。
      // Bun 的服务级 idleTimeout 也作用于流式响应；合法媒体请求必须允许长期静默，
      // 否则恢复播放时输入连接已经被关闭，FFmpeg 会把媒体误判为提前结束。
      server.timeout(request, 0);
      return this.openRangeStream
        ? await this.#bunStreamResponse(request, requested, controller.signal, cleanup)
        : await this.#bunChunkedResponse(request, requested, controller.signal, cleanup);
    } catch (error) {
      cleanup();
      if (!["CANCELLED", "ABORTED"].includes(error?.code)) this.onError?.(error);
      return new Response(null, { status: error?.code === "INVALID_RANGE" ? 416 : 502 });
    }
  }

  async #bunStreamResponse(request, requested, signal, cleanup) {
    await this.#waitIfPaused(signal);
    const first = await this.openRangeStream({
      start: requested.start,
      end: request.method === "HEAD" ? requested.start : requested.end,
      signal
    });
    const total = Number.isSafeInteger(first.total) ? first.total : null;
    const finalEnd = requested.end === null
      ? (total === null ? null : total - 1)
      : (total === null ? requested.end : Math.min(requested.end, total - 1));
    const headers = {
      "Accept-Ranges": "bytes",
      "Content-Type": first.contentType || "application/octet-stream",
      "Cache-Control": "no-store"
    };
    if (requested.partial) {
      const responseEnd = finalEnd ?? first.end;
      headers["Content-Range"] = `bytes ${requested.start}-${responseEnd}/${total ?? "*"}`;
      if (Number.isSafeInteger(responseEnd)) {
        headers["Content-Length"] = String(Math.max(0, responseEnd - requested.start + 1));
      }
    } else if (total !== null) {
      headers["Content-Length"] = String(total);
    }
    if (request.method === "HEAD") {
      await first.cancel?.();
      cleanup();
      return new Response(null, { status: requested.partial ? 206 : 200, headers });
    }

    const owner = this;
    const body = readableStreamFrom((async function* () {
      let active = first;
      let offset = requested.start;
      let retries = 0;
      const cancelActive = async (reason) => {
        const current = active;
        active = null;
        await current?.cancel?.(reason);
      };
      try {
        while (!signal.aborted) {
          let received = 0;
          const iterator = active.body[Symbol.asyncIterator]();
          try {
            while (!signal.aborted) {
              await owner.#waitIfPaused(signal);
              const next = await iterator.next();
              if (next.done) break;
              let chunk = Buffer.from(next.value);
              if (finalEnd !== null) {
                const remaining = finalEnd - offset + 1;
                if (remaining <= 0) break;
                if (chunk.length > remaining) chunk = chunk.subarray(0, remaining);
              }
              if (chunk.length === 0) continue;
              offset += chunk.length;
              received += chunk.length;
              yield chunk;
              if (finalEnd !== null && offset > finalEnd) break;
            }
          } catch (error) {
            if (signal.aborted) throw cancelled(error);
            await cancelActive(error);
            if (received > 0) retries = 0;
            else if (++retries > 2) throw error;
            await owner.#waitIfPaused(signal);
            active = await owner.openRangeStream({ start: offset, end: finalEnd, signal });
            continue;
          }
          await cancelActive();
          if (finalEnd !== null && offset > finalEnd) return;
          if (received === 0) {
            throw new MediaError("MEDIA_STREAM_TRUNCATED", "媒体 CDN 流提前结束", { retryable: true });
          }
          retries = 0;
          await owner.#waitIfPaused(signal);
          active = await owner.openRangeStream({ start: offset, end: finalEnd, signal });
        }
        throw signal.reason ?? cancelled();
      } catch (error) {
        if (!["CANCELLED", "ABORTED"].includes(error?.code)) owner.onError?.(error);
        throw error;
      } finally {
        await cancelActive();
        cleanup();
      }
    })());
    return new Response(body, { status: requested.partial ? 206 : 200, headers });
  }

  async #bunChunkedResponse(request, requested, signal, cleanup) {
    await this.#waitIfPaused(signal);
    const firstEnd = requested.end === null
      ? requested.start + INITIAL_RANGE_CHUNK_BYTES - 1
      : Math.min(requested.end, requested.start + INITIAL_RANGE_CHUNK_BYTES - 1);
    const first = await this.readRange({ start: requested.start, end: firstEnd, signal });
    const total = Number.isSafeInteger(first.total) ? first.total : null;
    const finalEnd = requested.end === null
      ? (total === null ? null : total - 1)
      : (total === null ? requested.end : Math.min(requested.end, total - 1));
    const headers = {
      "Accept-Ranges": "bytes",
      "Content-Type": first.contentType || "application/octet-stream",
      "Cache-Control": "no-store"
    };
    if (requested.partial && total !== null && finalEnd !== null) {
      headers["Content-Range"] = `bytes ${requested.start}-${finalEnd}/${total}`;
      headers["Content-Length"] = String(Math.max(0, finalEnd - requested.start + 1));
    } else if (!requested.partial && total !== null) {
      headers["Content-Length"] = String(total);
    }
    if (request.method === "HEAD") {
      cleanup();
      return new Response(null, { status: requested.partial ? 206 : 200, headers });
    }

    const owner = this;
    const body = readableStreamFrom((async function* () {
      let pending = null;
      const fetchChunk = (chunkStart) => {
        const chunkEnd = finalEnd === null
          ? chunkStart + STREAM_RANGE_CHUNK_BYTES - 1
          : Math.min(finalEnd, chunkStart + STREAM_RANGE_CHUNK_BYTES - 1);
        return owner.readRange({ start: chunkStart, end: chunkEnd, signal });
      };
      try {
        if (!(first.bytes instanceof Uint8Array) || first.bytes.byteLength === 0) return;
        yield Buffer.from(first.bytes);
        let offset = first.end + 1;
        if (finalEnd !== null && offset > finalEnd) return;
        await owner.#waitIfPaused(signal);
        pending = fetchChunk(offset);
        pending.catch(() => {});
        while (!signal.aborted) {
          const result = await pending;
          pending = null;
          const bytes = result.bytes;
          if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return;
          offset = result.end + 1;
          const hasMore = finalEnd === null || offset <= finalEnd;
          if (hasMore && !owner.paused && !signal.aborted) {
            pending = fetchChunk(offset);
            pending.catch(() => {});
          }
          yield Buffer.from(bytes);
          if (!hasMore) return;
          if (!pending) {
            await owner.#waitIfPaused(signal);
            pending = fetchChunk(offset);
            pending.catch(() => {});
          }
        }
        throw signal.reason ?? cancelled();
      } catch (error) {
        if (!["CANCELLED", "ABORTED"].includes(error?.code)) owner.onError?.(error);
        throw error;
      } finally {
        pending?.catch?.(() => {});
        cleanup();
      }
    })());
    return new Response(body, { status: requested.partial ? 206 : 200, headers });
  }

  async #pipeRangeStream(request, response, requested, signal) {
    let offset = requested.start;
    let finalEnd = requested.end;
    let total = null;
    let headersSent = false;
    let retries = 0;
    let active = null;

    const cancelActive = async (reason) => {
      if (!active) return;
      const current = active;
      active = null;
      await current.cancel?.(reason);
    };
    const writeHeaders = (stream) => {
      total = Number.isSafeInteger(stream.total) ? stream.total : null;
      if (finalEnd === null && total !== null) finalEnd = total - 1;
      const headers = {
        "Accept-Ranges": "bytes",
        "Content-Type": stream.contentType || "application/octet-stream",
        "Cache-Control": "no-store"
      };
      if (requested.partial) {
        const responseEnd = finalEnd ?? stream.end;
        headers["Content-Range"] = `bytes ${requested.start}-${responseEnd}/${total ?? "*"}`;
        if (Number.isSafeInteger(responseEnd)) {
          headers["Content-Length"] = String(Math.max(0, responseEnd - requested.start + 1));
        }
      } else if (total !== null) {
        headers["Content-Length"] = String(total);
      }
      response.writeHead(requested.partial ? 206 : 200, headers);
      headersSent = true;
    };

    try {
      while (!signal.aborted) {
        await this.#waitIfPaused(signal);
        const streamEnd = request.method === "HEAD" ? offset : finalEnd;
        active = await this.openRangeStream({
          start: offset,
          end: streamEnd,
          signal
        });
        if (!headersSent) writeHeaders(active);
        if (request.method === "HEAD") {
          await cancelActive();
          response.end();
          return;
        }

        let received = 0;
        const iterator = active.body[Symbol.asyncIterator]();
        try {
          while (!signal.aborted) {
            await this.#waitIfPaused(signal);
            const next = await iterator.next();
            if (next.done) break;
            let chunk = Buffer.from(next.value);
            if (finalEnd !== null) {
              const remaining = finalEnd - offset + 1;
              if (remaining <= 0) break;
              if (chunk.length > remaining) chunk = chunk.subarray(0, remaining);
            }
            if (chunk.length === 0) continue;
            if (!response.write(chunk)) await once(response, "drain", { signal });
            offset += chunk.length;
            received += chunk.length;
            if (finalEnd !== null && offset > finalEnd) break;
          }
        } catch (error) {
          if (signal.aborted) throw signal.reason ?? cancelled(error);
          await cancelActive(error);
          // 只有“毫无进展”的重连才消耗重试预算；只要本次断流前收到过数据，
          // 就说明链路仍在推进，重置预算，避免长视频在偶发抖动后被误判为耗尽重试而放弃。
          if (received > 0) {
            retries = 0;
          } else {
            retries += 1;
            if (retries > 2) throw error;
          }
          continue;
        }
        await cancelActive();

        if (finalEnd !== null && offset > finalEnd) {
          response.end();
          return;
        }
        if (received === 0) {
          throw new MediaError("MEDIA_STREAM_TRUNCATED", "媒体 CDN 流提前结束", { retryable: true });
        }
        retries = 0;
      }
      throw signal.reason ?? cancelled();
    } finally {
      await cancelActive();
    }
  }
}
