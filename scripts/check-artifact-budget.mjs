#!/usr/bin/env node
// 页面产物体积预算（设计文档 7.2「产物验收预算」）：超出任一上限时退出码为 1。
//
// 度量的都是真正送进页面的字节（UTF-8）：
// - Core + 单宿主 Adapter；默认配置冷启动的整页注入源码（每个宿主）；首次注入经 CDP 实际发送的字节
//   （当前文档执行一次 + 新文档代码段 + 配置段）；
// - 共享 HLS 资源；各内置卡片的 renderer.js；默认启用的卡片全部加载并开始 HLS 播放时页面里的代码总量；
// - 卡片里 hls.js 的副本数（应为 0：每个页面只按哈希加载一次共享资源）。
//
// 用法：node scripts/check-artifact-budget.mjs [--root <仓库目录>] [--json] [--no-assert]
// --root 可指向旧版本检出（单一平台 bundle、媒体卡自带 hls.js）做前后对比；需要先在那里生成过产物。
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const ROOT = resolve(option("--root", dirname(dirname(fileURLToPath(import.meta.url)))));
const JSON_OUTPUT = args.includes("--json");
const ASSERT = !args.includes("--no-assert");
const KB = 1024;

export const ARTIFACT_BUDGET = Object.freeze({
  coreWithAdapter: 250 * KB,
  coldStartInjection: 600 * KB,
  hlsAsset: 550 * KB,
  emby: 135 * KB,
  hongguo: 85 * KB,
  tasks: 110 * KB,
  usage: 30 * KB,
  todo: 15 * KB,
  allDefaultCardsWithHls: 1200 * KB,
  hlsCopiesInCards: 0
});
const HOSTS = ["codex", "antigravity", "t3-code"];
// hls.js 里稳定存在的错误信息（压缩后保留），用来数卡片产物里有没有自带一份。
const HLS_SIGNATURE = "Failed to find demuxer";

const bytes = (text) => Buffer.byteLength(text ?? "", "utf8");
const load = (path) => import(pathToFileURL(join(ROOT, path)).href);

const embedded = await load("src/renderer-embedded.generated.mjs");
const legacy = typeof embedded.RENDERER_SOURCE === "string";
const assets = legacy ? {} : (await load("src/renderer-assets.generated.mjs")).RENDERER_ASSETS;
const { buildInjectionSource } = await load("src/injection.mjs");
const { CardCatalog } = await load("src/platform/cards/catalog.mjs");
const { cardsArtifact } = await load("src/agent/session.mjs");
const catalog = new CardCatalog({ roots: [{ dir: join(ROOT, "cards"), source: "builtin" }], logger: { warn() {} } });
await catalog.load();
if (catalog.problems.length) throw new Error(`内置卡片缺少打包好的 renderer.js：先运行 npm run generate:renderer（${catalog.problems.map((problem) => problem.id ?? problem.dir).join("，")}）`);

const cardCode = {};
for (const id of ["tasks", "usage", "todo", "emby", "hongguo", "proxy"]) {
  cardCode[id] = await readFile(join(ROOT, "cards", id, "renderer.js"), "utf8").catch(() => "");
}
const hls = assets["media-hls"]?.source ?? "";

const perHost = {};
for (const host of HOSTS) {
  const artifact = cardsArtifact(catalog, host);
  const mount = buildInjectionSource("mount", { host, config: {}, artifact });
  const platform = legacy ? embedded.RENDERER_SOURCE : `${embedded.RENDERER_CORE.source}\n;${embedded.RENDERER_ADAPTERS[host].source}`;
  // 首次注入：当前文档执行一次整页代码 + 新文档登记一次代码段 + 一行配置段（旧版本是两份完整源码）。
  let firstInjection = bytes(mount) * 2;
  if (!legacy) {
    const { buildStaticSource, bootstrapSource } = await load("src/injection.mjs");
    firstInjection = bytes(mount) + bytes(buildStaticSource("mount", { artifact, config: {}, host })) + bytes(bootstrapSource("mount", { artifact, config: {}, host }));
  }
  const defaults = artifact.manifests.filter((manifest) => manifest.defaultEnabled);
  const allDefault = bytes(platform) + defaults.reduce((sum, manifest) => sum + bytes(artifact.renderers.get(manifest.id)?.code), 0) + bytes(hls);
  perHost[host] = {
    coreWithAdapter: bytes(platform),
    coldStartInjection: bytes(mount),
    firstInjectionCdpBytes: firstInjection,
    allDefaultCardsWithHls: allDefault,
    defaultCards: defaults.map(({ id }) => id)
  };
}

const measured = {
  legacy,
  core: legacy ? null : bytes(embedded.RENDERER_CORE.source),
  adapters: legacy ? null : Object.fromEntries(HOSTS.map((host) => [host, bytes(embedded.RENDERER_ADAPTERS[host].source)])),
  hlsAsset: legacy ? null : bytes(hls),
  cards: Object.fromEntries(Object.entries(cardCode).map(([id, code]) => [id, bytes(code)])),
  hlsCopiesInCards: Object.values(cardCode).filter((code) => code.includes(HLS_SIGNATURE)).length,
  perHost
};

const checks = [];
const check = (name, value, limit) => checks.push({ name, value, limit, ok: value !== null && value <= limit });
for (const host of HOSTS) {
  check(`Core + ${host} Adapter`, perHost[host].coreWithAdapter, ARTIFACT_BUDGET.coreWithAdapter);
  check(`默认冷启动注入源码（${host}）`, perHost[host].coldStartInjection, ARTIFACT_BUDGET.coldStartInjection);
  check(`全部默认卡加载并播放 HLS（${host}）`, perHost[host].allDefaultCardsWithHls, ARTIFACT_BUDGET.allDefaultCardsWithHls);
}
check("HLS 独立压缩资源", measured.hlsAsset, ARTIFACT_BUDGET.hlsAsset);
for (const id of ["emby", "hongguo", "tasks", "usage", "todo"]) check(`${id} renderer`, measured.cards[id], ARTIFACT_BUDGET[id]);
check("卡片产物里的 hls.js 副本", measured.hlsCopiesInCards, ARTIFACT_BUDGET.hlsCopiesInCards);
const failures = checks.filter((entry) => !entry.ok);

if (JSON_OUTPUT) {
  console.log(JSON.stringify({ root: ROOT, budget: ARTIFACT_BUDGET, measured, checks, failures: failures.map(({ name }) => name) }, null, 2));
} else {
  const kb = (value) => (value === null ? "—" : `${(value / KB).toFixed(1)} KB (${value} B)`);
  console.log(`check-artifact-budget · ${ROOT}${legacy ? "（旧版单一平台 bundle）" : ""}`);
  for (const entry of checks) {
    const shown = entry.name.includes("副本") ? String(entry.value) : kb(entry.value);
    const limit = entry.name.includes("副本") ? String(entry.limit) : `${(entry.limit / KB).toFixed(0)} KB`;
    console.log(`${entry.ok ? "PASS" : "FAIL"}  ${entry.name.padEnd(34)} ${shown.padStart(24)}  ≤ ${limit}`);
  }
  for (const host of HOSTS) console.log(`      首次注入经 CDP 发送（${host}）：${kb(perHost[host].firstInjectionCdpBytes)}`);
  console.log(failures.length ? `未达标 ${failures.length} 项` : "全部达标；每个页面的 HLS 加载次数 = 1（按哈希缓存，见 test/shared-hls.test.mjs 与 smoke-media-modules）");
}
if (ASSERT && failures.length) process.exitCode = 1;
