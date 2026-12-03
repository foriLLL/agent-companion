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
import { companionDataDir } from "../../../sdk/service.mjs";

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

async function isComplete(dir, hash) {
  try {
    return (await readFile(join(dir, COMPLETE_MARKER), "utf8")).trim() === hash && existsSync(join(dir, "index.js"));
  } catch {
    return false;
  }
}

/**
 * 把内嵌的运行时解到 <baseDir>/<version>-<hash>/（已存在且完整时直接复用），返回该目录。
 * 先写到临时目录再改名，多个进程同时解压也不会读到写了一半的文件。
 */
export async function ensureHongguoRuntime({ baseDir = defaultHongguoRuntimeBase() } = {}) {
  const value = payload();
  if (!value) {
    throw Object.assign(new Error("这份构建没有内嵌红果运行时（构建时缺少 openhongguo 依赖）"), { code: "SDK_UNAVAILABLE" });
  }
  const dir = join(baseDir, `${value.version}-${value.hash}`);
  if (await isComplete(dir, value.hash)) return dir;
  await mkdir(baseDir, { recursive: true, mode: 0o700 });
  const temporary = join(baseDir, `.tmp-${process.pid}-${randomUUID()}`);
  try {
    const digest = createHash("sha256");
    for (const [relative, encoded] of Object.entries(value.files).sort(([a], [b]) => a.localeCompare(b))) {
      const bytes = brotliDecompressSync(Buffer.from(encoded, "base64"));
      digest.update(relative).update("\0").update(bytes);
      const target = join(temporary, safeRelative(relative));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes, { mode: 0o644 });
    }
    const actual = digest.digest("hex").slice(0, 16);
    if (actual !== value.hash) throw new Error("红果运行时内容校验失败");
    await writeFile(join(temporary, COMPLETE_MARKER), value.hash);
    try {
      await rename(temporary, dir);
    } catch (error) {
      // 另一个进程已经解好：确认完整后用它的。
      if (!(await isComplete(dir, value.hash))) {
        await rm(dir, { recursive: true, force: true });
        await rename(temporary, dir);
      }
    }
  } finally {
    await rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
  return dir;
}
