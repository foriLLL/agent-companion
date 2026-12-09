#!/usr/bin/env node
// 构建 npm 包 @agent-companion/core（packages/companion-core）：
//   dist/server.mjs   Emby 后台服务、本机 Codex 额度、计划提示文案等（target=node）
//   dist/web.mjs      原版卡片外壳 + 额度 / 任务看板 / Emby 卡片界面 + 媒体库 + hls.js（target=browser）
// 这个包只给 Paseo 插件（独立仓库 foriLLL/paseo-agent-companion）用；Codex 注入版直接引用源码，不消费产物。
//
// 用法：
//   node scripts/build-paseo-core.mjs                       构建到 packages/companion-core/dist（npm pack / publish 前自动执行）
//   node scripts/build-paseo-core.mjs --materialize <dir>   把完整的包（package.json、dist、types、README、LICENSE）
//                                                           写到 <dir>，供插件仓库本地联调（<插件>/node_modules/@agent-companion/core）
//
// 为什么要打包：Paseo 编译插件时只放行插件目录内的文件和依赖包，卡片源码散在本仓库各处，
// 所以把要复用的源码打成一个自包含的包；产物不压缩，保留模块路径注释，方便插件审核时阅读。
// 产物里不能有构建机路径：Paseo 以 eval 执行插件后台，路径也毫无意义。
import { execFile } from "node:child_process";
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { findBunExecutable } from "../src/platform/cards/build.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const PACKAGE_DIR = join(repoRoot, "packages", "companion-core");
export const DIST_DIR = join(PACKAGE_DIR, "dist");
const BUILD_PLACEHOLDER = "\"__COMPANION_CORE_BUILD_JSON__\"";
// Bun 给打包进来的 CommonJS 依赖（undici 等）生成的 require 垫片。Paseo 把插件后台再打成 CommonJS、
// 用 eval 执行，import.meta.url 为空，createRequire(undefined) 会在加载时直接抛错；改成优先用
// Paseo 传进来的 require（node: 内置模块由它解析），直接在 Node 里 import 产物时仍走 createRequire。
const BUN_REQUIRE_SHIM = "var __require = /* @__PURE__ */ createRequire(import.meta.url);";
const PASEO_REQUIRE_SHIM = "var __require = typeof require === \"function\" ? require : createRequire(import.meta.url);";

async function bundle(bun, entry, outfile, target) {
  await execFileAsync(bun, ["build", entry, `--target=${target}`, "--format=esm", "--outfile", outfile], {
    cwd: PACKAGE_DIR, maxBuffer: 64 * 1024 * 1024, windowsHide: true
  });
}

/** 删掉旧的链接或目录；链接只删链接本身，不跟随到目标（Windows junction 同理）。 */
async function removeEntry(path) {
  const info = await lstat(path).catch(() => null);
  if (!info) return;
  if (info.isSymbolicLink()) await unlink(path).catch(() => rm(path, { recursive: true, force: true }));
  else await rm(path, { recursive: true, force: true });
}

/** 去掉产物里构建机的绝对路径（Bun 会把依赖的 __filename 写成绝对路径，undici 只用它补全错误堆栈）。 */
function stripRepoRoot(text) {
  let out = text;
  for (const prefix of new Set([`${repoRoot}${sep}`, JSON.stringify(`${repoRoot}${sep}`).slice(1, -1)])) {
    out = out.split(prefix).join("");
  }
  return out;
}

/**
 * 打进产物的第三方包（按产物里残留的 node_modules/<包名> 路径认出，如 hls.js、undici）的许可证全文，
 * 写成 dist/THIRD-PARTY-LICENSES.txt：Apache-2.0 / MIT 都要求随分发附上许可证，打包后原文件不在了。
 */
async function thirdPartyLicenses(bundles) {
  const names = new Set();
  for (const text of bundles) {
    for (const match of text.matchAll(/node_modules\/((?:@[a-z0-9._-]+\/)?[a-z0-9._-]+)\//gi)) names.add(match[1]);
  }
  const sections = [];
  for (const name of [...names].sort()) {
    const dir = join(repoRoot, "node_modules", ...name.split("/"));
    const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    const file = (await readdir(dir)).find((entry) => /^licen[cs]e(\.(md|txt))?$/i.test(entry));
    if (!file) throw new Error(`${name} 打进了产物，但找不到它的许可证文件`);
    const text = (await readFile(join(dir, file), "utf8")).trim();
    sections.push(`${pkg.name} ${pkg.version} (${pkg.license ?? "see below"})\n${"=".repeat(72)}\n\n${text}\n`);
  }
  return `This package bundles the following third-party code.\n\n${sections.join("\n\n")}`;
}

/** 把 dist 构建到 outDir（先在旁边的临时目录里组装，完成后整体换上，构建失败不会留下半个目录）。 */
async function buildDist(bun, outDir) {
  await mkdir(dirname(outDir), { recursive: true });
  const staging = await mkdtemp(join(dirname(outDir), ".companion-core-dist-"));
  try {
    const serverOut = join(staging, "server.mjs");
    const webOut = join(staging, "web.mjs");
    await bundle(bun, "./src/server.mjs", serverOut, "node");
    await bundle(bun, "./src/web.mjs", webOut, "browser");
    const manifest = JSON.parse(await readFile(join(PACKAGE_DIR, "package.json"), "utf8"));
    const info = { version: manifest.version, builtAt: new Date().toISOString() };
    let server = await readFile(serverOut, "utf8");
    if (!server.includes(BUILD_PLACEHOLDER)) throw new Error("server.mjs 里没有构建信息占位串");
    server = server.replace(BUILD_PLACEHOLDER, () => JSON.stringify(JSON.stringify(info)));
    if (server.includes(BUN_REQUIRE_SHIM)) server = server.replace(BUN_REQUIRE_SHIM, PASEO_REQUIRE_SHIM);
    else if (/createRequire\(import\.meta\.url\)/.test(server)) throw new Error("server.mjs 的 require 垫片格式变了，需要更新 build-paseo-core.mjs");
    server = stripRepoRoot(server);
    if (server.includes(repoRoot)) throw new Error("server.mjs 不能包含构建机的绝对路径");
    if (/openhongguo|hongguo-sdk-client/.test(server)) throw new Error("server.mjs 不能包含红果代码（公开的 Paseo 插件不带红果）");
    // 「跟随 Codex 启动代理」等只属于 Codex 注入版的额度服务包装不能打进来（核心只用 cards/usage/codex-usage.mjs）。
    if (/cards\/usage\/service\.mjs|launch\?\.proxy/.test(server)) throw new Error("server.mjs 不能包含 Codex 注入版的启动代理逻辑");
    await writeFile(serverOut, server);
    const web = await readFile(webOut, "utf8");
    if (/import\.meta|from "node:|createRequire/.test(web)) throw new Error("web.mjs 不能依赖 Node 或 import.meta（会被 Paseo 判为客户端引用 Node 模块）");
    if (web.includes(repoRoot)) throw new Error("web.mjs 不能包含构建机的绝对路径");
    if (/cards\/hongguo\//.test(web)) throw new Error("web.mjs 不能包含红果卡片");
    // Codex / Antigravity 注入版专用的设置面板（含「通过代理启动」等）在 Paseo 抽屉里用不到，不能打进来。
    const codexOnly = web.match(/src\/renderer\/shell\/settings-panel\.mjs|src\/platform\/config\/runtime-config\.mjs|src\/codex-plan-hint-text\.mjs/);
    if (codexOnly) throw new Error(`web.mjs 不能包含只属于 Codex 注入版的模块：${codexOnly[0]}`);
    await writeFile(join(staging, "THIRD-PARTY-LICENSES.txt"), await thirdPartyLicenses([server, web]));
    await removeEntry(outDir);
    await rename(staging, outDir);
    // mkdtemp 建的是 0700；换成普通目录的权限。
    await chmod(outDir, 0o755);
    return info;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

/** 构建到 packages/companion-core/dist。 */
export async function buildPaseoCore({ bunExecutable } = {}) {
  const bun = bunExecutable ?? findBunExecutable();
  if (!bun) throw new Error("找不到 Bun：先在仓库根目录 npm ci --include=dev（devDependencies 里有 bun），或设置 AGENT_COMPANION_BUN");
  const info = await buildDist(bun, DIST_DIR);
  return {
    packageDir: PACKAGE_DIR,
    serverOut: join(DIST_DIR, "server.mjs"),
    webOut: join(DIST_DIR, "web.mjs"),
    version: info.version,
  };
}

/**
 * 构建并把完整的包实体化到 targetDir（真实目录，不是 symlink / junction）：插件仓库本地联调用，
 * 内容与 npm pack 出来的包一致（package.json 去掉 scripts）。
 */
export async function materializePaseoCore(targetDir, options = {}) {
  const result = await buildPaseoCore(options);
  await mkdir(dirname(targetDir), { recursive: true });
  const staging = await mkdtemp(join(dirname(targetDir), ".companion-core-"));
  try {
    await cp(DIST_DIR, join(staging, "dist"), { recursive: true });
    await cp(join(PACKAGE_DIR, "types"), join(staging, "types"), { recursive: true });
    await cp(join(PACKAGE_DIR, "README.md"), join(staging, "README.md"));
    await cp(join(repoRoot, "LICENSE"), join(staging, "LICENSE"));
    const { scripts: _scripts, devDependencies: _dev, ...published } = JSON.parse(await readFile(join(PACKAGE_DIR, "package.json"), "utf8"));
    await writeFile(join(staging, "package.json"), `${JSON.stringify(published, null, 2)}\n`);
    await removeEntry(targetDir);
    await rename(staging, targetDir);
    await chmod(targetDir, 0o755);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  return { ...result, packageDir: targetDir };
}

function parseArgs(argv) {
  const index = argv.indexOf("--materialize");
  if (index === -1) return { materialize: null };
  const target = argv[index + 1];
  if (!target) throw new Error("--materialize 需要目标目录");
  return { materialize: isAbsolute(target) ? target : resolve(process.cwd(), target) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  Promise.resolve()
    .then(() => parseArgs(process.argv.slice(2)))
    .then(({ materialize }) => (materialize ? materializePaseoCore(materialize) : buildPaseoCore()))
    .then((result) => {
      console.error(`[build-paseo-core] @agent-companion/core ${result.version} → ${relative(process.cwd(), result.packageDir) || "."}`);
    }, (error) => {
      console.error(`[build-paseo-core] ${error?.stderr || error?.message || error}`);
      process.exitCode = 1;
    });
}
