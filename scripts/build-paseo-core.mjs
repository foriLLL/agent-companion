#!/usr/bin/env node
// 构建 packages/companion-core 的产物，供 Paseo 插件（paseo-plugin/）以依赖包形式引用：
//   dist/server.mjs   红果 / Emby 后台服务（cards/*/…-service.mjs、sdk/media.mjs …），target=node
//   dist/web.mjs      红果 / Emby 卡片界面 + 媒体库 + hls.js，target=browser
//   openhongguo 运行时（index.js + wasm）brotli 压缩后内嵌进 server.mjs，运行时按内容哈希解到数据目录，
//   产物里不含任何构建机路径，插件目录搬到哪里都能用
//
// 为什么要打包：Paseo 编译插件时只放行插件目录内的文件和「依赖包」（解析到的真实路径不在插件
// 目录内、也不包含插件目录、且带同名 package.json），相对路径跨出插件目录一律报错。仓库根目录
// 包含 paseo-plugin/，不能整体当依赖；所以把要复用的源码打进这个独立的包里，源码仍只有一份。
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";
import { existsSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { findBunExecutable } from "../src/platform/cards/build.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageDir = join(repoRoot, "packages", "companion-core");
const distDir = join(packageDir, "dist");
const BUILD_PLACEHOLDER = "\"__COMPANION_CORE_BUILD_JSON__\"";
const RUNTIME_PLACEHOLDER = "\"__OPENHONGGUO_RUNTIME_PAYLOAD__\"";
const RUNTIME_FILES = ["index.js", "package.json", "dist/wasm_exec.js", "dist/openhongguo.wasm", "LICENSE", "GO_LICENSE"];
// Bun 给打包进来的 CommonJS 依赖（undici 等）生成的 require 垫片。Paseo 把插件后台再打成 CommonJS、
// 用 eval 执行，import.meta.url 为空，createRequire(undefined) 会在加载时直接抛错；改成优先用
// Paseo 传进来的 require（node: 内置模块由它解析），直接在 Node 里 import 产物时仍走 createRequire。
const BUN_REQUIRE_SHIM = "var __require = /* @__PURE__ */ createRequire(import.meta.url);";
const PASEO_REQUIRE_SHIM = "var __require = typeof require === \"function\" ? require : createRequire(import.meta.url);";

async function bundle(bun, entry, outfile, target) {
  await execFileAsync(bun, ["build", entry, `--target=${target}`, "--format=esm", "--outfile", outfile], {
    cwd: packageDir, maxBuffer: 64 * 1024 * 1024, windowsHide: true
  });
}

async function openhongguoPayload() {
  const source = join(repoRoot, "node_modules", "openhongguo");
  if (!existsSync(join(source, "index.js"))) {
    console.warn("[build-paseo-core] 仓库依赖里没有 openhongguo，红果卡片在插件里会提示运行时未配置（先在仓库根目录 npm install）");
    return null;
  }
  const { version } = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  const digest = createHash("sha256");
  const files = {};
  for (const relative of [...RUNTIME_FILES].sort((a, b) => a.localeCompare(b))) {
    const path = join(source, relative);
    if (!existsSync(path)) {
      if (relative.endsWith(".js") || relative.endsWith(".wasm")) throw new Error(`openhongguo 缺少 ${relative}`);
      continue;
    }
    const bytes = await readFile(path);
    digest.update(relative).update("\0").update(bytes);
    files[relative] = brotliCompressSync(bytes, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9 } }).toString("base64");
  }
  return { version, hash: digest.digest("hex").slice(0, 16), files };
}

export async function buildPaseoCore({ bunExecutable } = {}) {
  const bun = bunExecutable ?? findBunExecutable();
  if (!bun) throw new Error("找不到 Bun：先在仓库根目录 npm install（devDependencies 里有 bun），或设置 AGENT_COMPANION_BUN");
  await mkdir(distDir, { recursive: true });
  const serverOut = join(distDir, "server.mjs");
  const webOut = join(distDir, "web.mjs");
  await bundle(bun, "./src/server.mjs", serverOut, "node");
  await bundle(bun, "./src/web.mjs", webOut, "browser");
  // 旧版本拷出来的运行时目录不再使用。
  await rm(join(distDir, "openhongguo"), { recursive: true, force: true });
  const runtime = await openhongguoPayload();
  const { version } = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
  const info = { version, builtAt: new Date().toISOString(), openhongguo: runtime ? { version: runtime.version, hash: runtime.hash } : null };
  let server = await readFile(serverOut, "utf8");
  if (!server.includes(BUILD_PLACEHOLDER)) throw new Error("server.mjs 里没有构建信息占位串");
  if (!server.includes(RUNTIME_PLACEHOLDER)) throw new Error("server.mjs 里没有红果运行时占位串");
  server = server.replace(BUILD_PLACEHOLDER, () => JSON.stringify(JSON.stringify(info)));
  server = server.replace(RUNTIME_PLACEHOLDER, () => JSON.stringify(runtime ? JSON.stringify(runtime) : "null"));
  if (server.includes(BUN_REQUIRE_SHIM)) server = server.replace(BUN_REQUIRE_SHIM, PASEO_REQUIRE_SHIM);
  else if (/createRequire\(import\.meta\.url\)/.test(server)) throw new Error("server.mjs 的 require 垫片格式变了，需要更新 build-paseo-core.mjs");
  // Bun 会把依赖的 __filename 写成构建机上的绝对路径（undici 只用它补全错误堆栈），换成仓库内相对路径。
  for (const prefix of new Set([`${repoRoot}${sep}`, JSON.stringify(`${repoRoot}${sep}`).slice(1, -1)])) {
    server = server.split(prefix).join("");
  }
  if (server.includes(repoRoot)) throw new Error("server.mjs 不能包含构建机的绝对路径");
  await writeFile(serverOut, server);
  const web = await readFile(webOut, "utf8");
  if (/import\.meta|from "node:|createRequire/.test(web)) throw new Error("web.mjs 不能依赖 Node 或 import.meta（会被 Paseo 判为客户端引用 Node 模块）");
  return { serverOut, webOut, openhongguo: info.openhongguo };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildPaseoCore().then((result) => {
    console.log(`[build-paseo-core] ${result.serverOut}`);
    console.log(`[build-paseo-core] ${result.webOut}`);
    if (result.openhongguo) console.log(`[build-paseo-core] openhongguo ${result.openhongguo.version} (${result.openhongguo.hash}) 已内嵌`);
  }, (error) => {
    console.error(`[build-paseo-core] ${error?.stderr || error?.message || error}`);
    process.exitCode = 1;
  });
}
