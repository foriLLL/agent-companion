// openhongguo 运行时（index.js + dist/wasm_exec.js + dist/openhongguo.wasm）随 server.mjs 一起分发：
// 构建时把这些文件 brotli 压缩后写进下面的占位串，运行时按内容哈希解到数据目录再从那里加载。
//
// 为什么不按插件目录找：Paseo 以 eval 执行插件后台，没有 import.meta.url / __dirname，后台上下文里
// 也拿不到插件目录；构建期写死绝对路径的话，插件目录一搬家（例如从 worktree 装回主仓库）就会
// 加载旧目录的代码或找不到 wasm。内嵌后产物不含任何构建机路径，放在哪里都能用。
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, normalize, sep } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { companionDataDir, withFileLock } from "../../../sdk/service.mjs";

// 构建脚本把它替换成 JSON 文本：{ version, hash, files: { "<相对路径>": "<base64(brotli)>" } }。
const PAYLOAD_JSON = "__OPENHONGGUO_RUNTIME_PAYLOAD__";
const COMPLETE_MARKER = ".agent-companion-complete";

let payloadCache;

function payload() {
  if (payloadCache !== undefined) return payloadCache;
  try {
    const parsed = JSON.parse(PAYLOAD_JSON);
    payloadCache = parsed && typeof parsed.hash === "string" && parsed.files ? parsed : null;
  } catch {
    payloadCache = null;
  }
  return payloadCache;
}

/** 内嵌运行时的版本与内容哈希；构建时没有 openhongguo 依赖则为 null。 */
export function embeddedHongguoRuntime() {
  const value = payload();
  return value ? { version: value.version, hash: value.hash, files: Object.keys(value.files) } : null;
}

export function defaultHongguoRuntimeBase() {
  return join(companionDataDir(), "paseo", "openhongguo");
}

function safeRelative(path) {
  const normalized = normalize(path);
  if (!normalized || normalized.startsWith("..") || normalized.startsWith(sep) || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`运行时文件路径无效：${path}`);
  }
  return normalized;
}

// 每项是 [内嵌清单里的键（POSIX 路径）, 本机文件系统路径, 内容]。
function decodedFiles(value) {
  return Object.entries(value.files)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, encoded]) => [key, safeRelative(key), brotliDecompressSync(Buffer.from(encoded, "base64"))]);
}

// 与构建时同一种摘要：清单键 + NUL + 内容，按键排序。键用构建时的 POSIX 写法（dist/wasm_exec.js），
// 不能用 normalize 后的本机路径：Windows 上会变成 dist\wasm_exec.js，摘要就永远对不上。
function digestOf(entries) {
  const digest = createHash("sha256");
  for (const [key, , bytes] of entries) digest.update(key).update("\0").update(bytes);
  return digest.digest("hex").slice(0, 16);
}

// 完整 = 标记与哈希一致，且内嵌清单里的每个文件都在、内容摘要与内嵌哈希一致。
// 只看标记和 index.js 的话，丢了 wasm / wasm_exec.js 的坏缓存会被永久复用。
async function isComplete(dir, value) {
  try {
    if ((await readFile(join(dir, COMPLETE_MARKER), "utf8")).trim() !== value.hash) return false;
    const entries = [];
    for (const key of Object.keys(value.files).sort((a, b) => a.localeCompare(b))) {
      const path = safeRelative(key);
      entries.push([key, path, await readFile(join(dir, path))]);
    }
    return digestOf(entries) === value.hash;
  } catch {
    return false;
  }
}

/**
 * 把内嵌的运行时解到 <baseDir>/<version>-<hash>/（已存在且完整时直接复用），返回该目录。
 * 先写到临时目录再改名，多个进程同时解压也不会读到写了一半的文件。缓存损坏需要修复时按哈希加跨进程锁串行：
 * 不会有两个修复者互相删掉对方刚发布的目录；改名只在「目标已存在」时才进入替换流程，其它错误照常抛出。
 */
export async function ensureHongguoRuntime({ baseDir = defaultHongguoRuntimeBase() } = {}) {
  const value = payload();
  if (!value) {
    throw Object.assign(new Error("这份构建没有内嵌红果运行时（构建时缺少 openhongguo 依赖）"), { code: "SDK_UNAVAILABLE" });
  }
  const dir = join(baseDir, `${value.version}-${value.hash}`);
  if (await isComplete(dir, value)) return dir;
  await mkdir(baseDir, { recursive: true, mode: 0o700 });
  await withFileLock(dir, async () => {
    // 等锁期间别的进程可能已经修好。
    if (await isComplete(dir, value)) return;
    const temporary = join(baseDir, `.tmp-${process.pid}-${randomUUID()}`);
    try {
      const entries = decodedFiles(value);
      if (digestOf(entries) !== value.hash) throw new Error("红果运行时内容校验失败");
      for (const [, path, bytes] of entries) {
        const target = join(temporary, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes, { mode: 0o644 });
      }
      await writeFile(join(temporary, COMPLETE_MARKER), value.hash);
      try {
        await rename(temporary, dir);
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes(error?.code) || !existsSync(dir)) throw error;
        // 目标是持锁前就存在的坏目录（上面已确认不完整）：换掉它。
        await rm(dir, { recursive: true, force: true });
        await rename(temporary, dir);
      }
    } finally {
      await rm(temporary, { recursive: true, force: true }).catch(() => {});
    }
  }, {
    timeoutMs: 60_000,
    onTimeout: () => Object.assign(new Error("红果运行时正被其他进程解压，请稍后重试"), { code: "SDK_BUSY", retryable: true })
  });
  return dir;
}
