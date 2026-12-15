import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { generateCardRegistry } from "./generate-card-registry.mjs";
import { buildCardRenderer } from "../src/platform/cards/build.mjs";

const exec = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * 页面产物（全部生产压缩，source map 不进页面）：
 * - renderer-core：src/renderer/entry.mjs（Card Runtime、Shell、设置页、平台 RPC，不含任何宿主与卡片）；
 * - renderer-adapter-<宿主>：src/adapters/<宿主>/renderer-bundle.mjs，每个页面只加载当前宿主这一个；
 *   以上写入 src/renderer-embedded.generated.mjs；
 * - media-hls：src/renderer/media/hls-asset.mjs（hls.js），共享资源，首次播放时才按哈希送进页面，
 *   写入 src/renderer-assets.generated.mjs；
 * - 内置卡片：cards/<id>/renderer.mjs → cards/<id>/renderer.js（压缩），和用户安装的卡片是同一种包。
 * 同时刷新内置卡片的 manifest 快照 src/card-registry.mjs。
 */
export const RENDERER_BUNDLES = Object.freeze({
  core: "src/renderer/entry.mjs",
  adapters: Object.freeze({
    codex: "src/adapters/codex/renderer-bundle.mjs",
    antigravity: "src/adapters/antigravity/renderer-bundle.mjs",
    "t3-code": "src/adapters/t3-code/renderer-bundle.mjs"
  }),
  assets: Object.freeze({ "media-hls": "src/renderer/media/hls-asset.mjs" })
});

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

async function bundle(bun, repoRoot, entry, temporary) {
  const output = join(temporary, `${sha256(entry).slice(0, 12)}.js`);
  await exec(bun, ["build", join(repoRoot, entry), "--target=browser", "--format=iife", "--minify", "--outfile", output], { cwd: repoRoot, maxBuffer: 32 * 1024 * 1024 });
  const source = (await readFile(output, "utf8")).trim();
  return Object.freeze({ hash: sha256(source), source });
}

/** 打包并压缩 Core、各宿主 Adapter 与共享资源，写入 <repoRoot>/src 下的两个生成模块。返回各产物。 */
export async function buildRendererModules({ repoRoot = root, bunExecutable = join(repoRoot, "node_modules", "bun", "bin", "bun.exe") } = {}) {
  const temporary = await mkdtemp(join(tmpdir(), "companion-renderer-build-"));
  try {
    const core = await bundle(bunExecutable, repoRoot, RENDERER_BUNDLES.core, temporary);
    const adapters = {};
    for (const [host, entry] of Object.entries(RENDERER_BUNDLES.adapters)) adapters[host] = await bundle(bunExecutable, repoRoot, entry, temporary);
    const assets = {};
    for (const [id, entry] of Object.entries(RENDERER_BUNDLES.assets)) assets[id] = await bundle(bunExecutable, repoRoot, entry, temporary);
    // 产物身份覆盖 Core、全部 Adapter 与共享资源：任一变化，注入版本随之变化。
    const hash = sha256(JSON.stringify([core.hash, Object.entries(adapters).map(([host, item]) => [host, item.hash]), Object.entries(assets).map(([id, item]) => [id, item.hash])]));
    const header = "// 构建产物；由 npm run generate:renderer 更新，请勿手改。\n";
    await writeFile(join(repoRoot, "src/renderer-embedded.generated.mjs"), `${header}export const RENDERER_ARTIFACT_HASH = ${JSON.stringify(hash)};\n`
      + `export const RENDERER_CORE = ${JSON.stringify(core)};\nexport const RENDERER_ADAPTERS = ${JSON.stringify(adapters)};\n`);
    await writeFile(join(repoRoot, "src/renderer-assets.generated.mjs"), `${header}export const RENDERER_ASSETS = ${JSON.stringify(assets)};\n`);
    return { hash, core, adapters, assets };
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

export async function generateRenderer({ repoRoot = root, requireEntries = true } = {}) {
  const bun = join(repoRoot, "node_modules", "bun", "bin", "bun.exe");
  const registry = await generateCardRegistry({ cardsDir: join(repoRoot, "cards"), outDir: join(repoRoot, "src"), requireEntries });
  {
    const { hash, core, adapters, assets } = await buildRendererModules({ repoRoot, bunExecutable: bun });
    const cards = [];
    for (const card of registry.cards) {
      if (!card.entries.renderer) continue;
      const built = await buildCardRenderer({ dir: card.directory, bunExecutable: bun, header: `${card.manifest.title}（内置卡片）的界面，由 npm run generate:renderer 从 renderer.mjs 打包生成，请勿手改。` });
      cards.push({ id: card.manifest.id, bytes: built.bytes });
    }
    const size = (item) => Buffer.byteLength(item.source);
    return {
      hash,
      core: size(core),
      adapters: Object.fromEntries(Object.entries(adapters).map(([host, item]) => [host, size(item)])),
      assets: Object.fromEntries(Object.entries(assets).map(([id, item]) => [id, size(item)])),
      cards
    };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await generateRenderer({ requireEntries: !process.argv.includes("--allow-missing") });
  const kb = (bytes) => `${Math.round(bytes / 1024)}KB`;
  console.log(`Renderer built: ${result.hash.slice(0, 16)}；core ${kb(result.core)}；`
    + `adapters ${Object.entries(result.adapters).map(([host, bytes]) => `${host} ${kb(bytes)}`).join("，")}；`
    + `assets ${Object.entries(result.assets).map(([id, bytes]) => `${id} ${kb(bytes)}`).join("，")}；`
    + `卡片：${result.cards.map(({ id, bytes }) => `${id} ${kb(bytes)}`).join("，")}`);
}
