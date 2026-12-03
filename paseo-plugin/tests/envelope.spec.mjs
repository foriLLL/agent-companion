import assert from "node:assert/strict";
import { test } from "node:test";
import {
  base64ToBytes,
  decodeEnvelope,
  encodeEnvelope,
  envelopeFromResult,
  resultFromEnvelope,
} from "../shared/envelope.ts";

test("信封：字节原样往返，正文是视图不复制", () => {
  const body = new Uint8Array([0, 1, 2, 250, 255]);
  const packed = encodeEnvelope({ encoding: "binary", contentType: "video/mp2t" }, body);
  assert.ok(packed instanceof Uint8Array);
  assert.deepEqual([...packed.subarray(0, 4)], [0x41, 0x43, 0x42, 0x31]);
  const { header, body: decoded } = decodeEnvelope(packed);
  assert.deepEqual(header, { encoding: "binary", contentType: "video/mp2t" });
  assert.deepEqual([...decoded], [...body]);
  assert.equal(decoded.buffer, packed.buffer);
});

test("信封：卡片服务的 utf8 / binary / Buffer / 旧 base64 回包都能转换", () => {
  const playlist = resultFromEnvelope(envelopeFromResult({ data: "#EXTM3U\n", encoding: "utf8", contentType: "application/vnd.apple.mpegurl", url: "https://x/a.m3u8" }));
  assert.deepEqual(playlist, { data: "#EXTM3U\n", encoding: "utf8", contentType: "application/vnd.apple.mpegurl", url: "https://x/a.m3u8" });

  const segment = resultFromEnvelope(envelopeFromResult({ data: new Uint8Array([9, 8, 7]), encoding: "binary", contentType: "video/mp2t" }));
  assert.equal(segment.encoding, "binary");
  assert.deepEqual([...segment.data], [9, 8, 7]);

  const buffer = resultFromEnvelope(envelopeFromResult({ data: Buffer.from([1, 2]), encoding: "binary" }));
  assert.deepEqual([...buffer.data], [1, 2]);

  const legacy = resultFromEnvelope(envelopeFromResult({ data: Buffer.from("hello").toString("base64"), encoding: "base64", contentType: "image/png" }));
  assert.equal(legacy.encoding, "binary");
  assert.equal(Buffer.from(legacy.data).toString(), "hello");
  assert.equal(legacy.contentType, "image/png");

  assert.throws(() => envelopeFromResult({ data: 42 }), TypeError);
});

test("信封：错误头还原成带 code / retryable 的 Error", () => {
  const packed = encodeEnvelope({ error: { code: "EMBY_NETWORK", message: "无法连接", retryable: true } });
  assert.throws(() => resultFromEnvelope(packed), (error) => error.code === "EMBY_NETWORK" && error.retryable === true && error.message === "无法连接");
});

test("信封：格式不对时拒绝", () => {
  assert.throws(() => decodeEnvelope(new Uint8Array(3)), RangeError);
  assert.throws(() => decodeEnvelope(new Uint8Array([1, 2, 3, 4, 0, 0, 0, 0])), RangeError);
  const bad = encodeEnvelope({});
  new DataView(bad.buffer).setUint32(4, 9999, false);
  assert.throws(() => decodeEnvelope(bad), RangeError);
});

test("base64 解码与 Node 一致（含 URL 安全字母表）", () => {
  const bytes = new Uint8Array(256).map((_, index) => index);
  assert.deepEqual([...base64ToBytes(Buffer.from(bytes).toString("base64"))], [...bytes]);
  assert.deepEqual([...base64ToBytes(Buffer.from(bytes).toString("base64url"))], [...bytes]);
  assert.throws(() => base64ToBytes("@@@@"), RangeError);
});
