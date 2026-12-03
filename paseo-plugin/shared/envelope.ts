// 二进制 RPC 的信封：Paseo 只有「顶层 Uint8Array」能以二进制帧传输，嵌在对象里的字节会被拒绝，
// 所以把元数据（contentType、encoding、url 或错误）编码成 JSON 头，和正文字节拼成一个 Uint8Array：
//
//   [4 字节魔数 "ACB1"][4 字节大端头长度 N][N 字节 UTF-8 JSON 头][正文字节]
//
// 只用纯函数与 Uint8Array / DataView，两端（daemon 的 Node 与桌面、网页端）都能运行。

export const ENVELOPE_MAGIC = [0x41, 0x43, 0x42, 0x31] as const; // "ACB1"
const PREFIX_BYTES = 8;
const MAX_HEADER_BYTES = 64 * 1024;

export interface EnvelopeError {
  code: string;
  message: string;
  retryable: boolean;
}

export interface EnvelopeHeader {
  /** "utf8"：正文是 UTF-8 文本（HLS 清单）；"binary"：原样字节。 */
  encoding?: "utf8" | "binary";
  contentType?: string;
  url?: string;
  error?: EnvelopeError;
  /** 带 requestId 的请求还没完成：客户端带同一个 requestId 再取一次。 */
  pending?: boolean;
}

export interface DecodedEnvelope {
  header: EnvelopeHeader;
  body: Uint8Array;
}

function utf8Encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function utf8Decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

export function encodeEnvelope(header: EnvelopeHeader, body: Uint8Array = new Uint8Array(0)): Uint8Array {
  const headerBytes = utf8Encode(JSON.stringify(header));
  if (headerBytes.byteLength > MAX_HEADER_BYTES) throw new RangeError("信封头过大");
  const output = new Uint8Array(PREFIX_BYTES + headerBytes.byteLength + body.byteLength);
  output.set(ENVELOPE_MAGIC, 0);
  new DataView(output.buffer, output.byteOffset, output.byteLength).setUint32(4, headerBytes.byteLength, false);
  output.set(headerBytes, PREFIX_BYTES);
  output.set(body, PREFIX_BYTES + headerBytes.byteLength);
  return output;
}

/** 解开信封；正文是原数组上的视图，不复制。格式不对时抛 RangeError。 */
export function decodeEnvelope(bytes: Uint8Array): DecodedEnvelope {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < PREFIX_BYTES) throw new RangeError("信封长度不足");
  for (let index = 0; index < ENVELOPE_MAGIC.length; index += 1) {
    if (bytes[index] !== ENVELOPE_MAGIC[index]) throw new RangeError("信封魔数不匹配");
  }
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, false);
  if (length > MAX_HEADER_BYTES || PREFIX_BYTES + length > bytes.byteLength) throw new RangeError("信封头长度无效");
  const parsed: unknown = JSON.parse(utf8Decode(bytes.subarray(PREFIX_BYTES, PREFIX_BYTES + length)));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new RangeError("信封头不是对象");
  return { header: parsed as EnvelopeHeader, body: bytes.subarray(PREFIX_BYTES + length) };
}

/** 卡片服务的回包 → 信封。text 走 utf8，字节原样；base64（旧格式）解码后放进正文。 */
export function envelopeFromResult(result: unknown): Uint8Array {
  const value = (result ?? {}) as { data?: unknown; encoding?: unknown; contentType?: unknown; url?: unknown };
  const header: EnvelopeHeader = {};
  if (typeof value.contentType === "string") header.contentType = value.contentType;
  if (typeof value.url === "string") header.url = value.url;
  if (typeof value.data === "string" && value.encoding === "base64") {
    header.encoding = "binary";
    return encodeEnvelope(header, base64ToBytes(value.data));
  }
  if (typeof value.data === "string") {
    header.encoding = "utf8";
    return encodeEnvelope(header, utf8Encode(value.data));
  }
  if (value.data instanceof Uint8Array) {
    header.encoding = "binary";
    return encodeEnvelope(header, value.data);
  }
  if (value.data instanceof ArrayBuffer) {
    header.encoding = "binary";
    return encodeEnvelope(header, new Uint8Array(value.data));
  }
  throw new TypeError("卡片服务没有返回可传输的字节");
}

/** 带 requestId 的请求还没完成时，后台回一个只有 { pending: true } 头的信封。 */
export function isPendingEnvelope(bytes: Uint8Array): boolean {
  try {
    return decodeEnvelope(bytes).header.pending === true;
  } catch {
    return false;
  }
}

/**
 * 信封 → 卡片渲染层认得的回包（src/renderer/media/ui.mjs 的 responseBytes）：
 * 文本给 { data: string, encoding: "utf8" }，字节给 { data: Uint8Array, encoding: "binary" }。
 * 信封里带错误时抛出带 code / retryable 的 Error。
 */
export function resultFromEnvelope(bytes: Uint8Array): { data: string | Uint8Array; encoding: "utf8" | "binary"; contentType?: string; url?: string } {
  const { header, body } = decodeEnvelope(bytes);
  if (header.error) {
    throw Object.assign(new Error(header.error.message), { code: header.error.code, retryable: header.error.retryable === true });
  }
  const meta = {
    ...(header.contentType ? { contentType: header.contentType } : {}),
    ...(header.url ? { url: header.url } : {}),
  };
  if (header.encoding === "utf8") return { data: utf8Decode(body), encoding: "utf8", ...meta };
  return { data: body, encoding: "binary", ...meta };
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let index = 0; index < BASE64_ALPHABET.length; index += 1) table[BASE64_ALPHABET.charCodeAt(index)] = index;
  table["-".charCodeAt(0)] = 62;
  table["_".charCodeAt(0)] = 63;
  return table;
})();

/** 兼容旧格式（服务没开 binaryResponse 时的 base64 回包）。 */
export function base64ToBytes(text: string): Uint8Array {
  const clean = text.replace(/[\s=]/g, "");
  const output = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let offset = 0;
  for (let index = 0; index < clean.length; index += 1) {
    const code = clean.charCodeAt(index);
    const value = code < 128 ? BASE64_LOOKUP[code] : -1;
    if (value < 0) throw new RangeError("base64 字符无效");
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      output[offset] = (buffer >> bits) & 0xff;
      offset += 1;
    }
  }
  return output.subarray(0, offset);
}
