import { createHash } from "node:crypto";
import { RENDERER_ADAPTERS, RENDERER_ARTIFACT_HASH, RENDERER_CORE } from "./renderer-embedded.generated.mjs";
import { RENDERER_ASSETS } from "./renderer-assets.generated.mjs";

export const INJECTION_VERSION = `0.0.1-platform-${RENDERER_ARTIFACT_HASH.slice(0, 16)}`;
export const HOST_ID = "agent-companion-root";
export const RAIL_ID = "agent-companion-rail";
export const BRIDGE_KEY = "__AGENT_COMPANION__";
const RENDERER_KEY = "__AGENT_COMPANION_RENDERER__";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/**
 * 注入产物：Renderer Core + 这个宿主的 Adapter（每个页面只加载一个）+ 宿主里全部卡片的 manifest 与界面代码，
 * 以及共享资源（media-hls 等，首次需要时才按哈希送进页面）。
 * hash 是产物身份：Core、Adapter、共享资源或卡片目录（manifest、界面代码）变化时才变，页面据此整体重建；
 * 只改配置不变，启用或关闭卡片也不变——没送过的卡片由页面按需拉取（rpc.load → resolveLoadCode）。
 * renderers：[{ id, hash, code }]，来自卡片目录（platform/cards/catalog.mjs）。host 缺省时（一次性卸载、测试）
 * 产物不绑定宿主，挂载时按 buildInjectionSource 的 host 选 Adapter。
 */
export function createInjectionArtifact({
  manifests = [], renderers = [], host = null, core = RENDERER_CORE, adapters = RENDERER_ADAPTERS, assets = RENDERER_ASSETS
} = {}) {
  const byId = new Map(renderers.map(({ id, hash, code }) => [id, Object.freeze({ id, hash, code })]));
  const listed = manifests.filter((manifest) => byId.has(manifest.id));
  const adapter = host ? adapters[host] ?? null : null;
  const assetMap = new Map(Object.entries(assets).map(([id, asset]) => [id, Object.freeze({ id, hash: asset.hash, source: asset.source })]));
  const hash = sha256(JSON.stringify([
    core.hash,
    host ? [host, adapter?.hash ?? null] : Object.entries(adapters).map(([id, item]) => [id, item.hash]),
    [...assetMap.values()].map(({ id, hash: assetHash }) => [id, assetHash]),
    listed,
    listed.map(({ id }) => byId.get(id).hash)
  ]));
  return Object.freeze({ hash, host, core, adapter, adapters, assets: assetMap, manifests: Object.freeze([...listed]), renderers: byId });
}

// 只有平台、没有卡片的产物：一次性卸载、旧入口和测试用。
export const PLATFORM_ARTIFACT = createInjectionArtifact();
export const ARTIFACT_HASH = PLATFORM_ARTIFACT.hash;

/** 配置里启用、产物里有界面代码的卡片；总开关关闭时一张也不送。 */
export function enabledRenderers(artifact, config = {}) {
  if (config?.enabled === false) return [];
  return artifact.manifests
    .filter((manifest) => {
      const raw = config?.cards?.[manifest.id];
      const enabled = typeof raw === "boolean" ? raw : typeof raw?.enabled === "boolean" ? raw.enabled : manifest.defaultEnabled;
      return enabled === true;
    })
    .map(({ id }) => artifact.renderers.get(id));
}

/** 首屏随整页注入的卡片：已启用且 lifecycle.start 为 immediate；first-visible 卡片等卡片区第一次可见时再按需拉取。 */
export function immediateRenderers(artifact, config = {}) {
  const immediate = new Set(artifact.manifests.filter((manifest) => manifest.lifecycle?.start !== "first-visible").map(({ id }) => id));
  return enabledRenderers(artifact, config).filter((renderer) => immediate.has(renderer.id));
}

/**
 * 把一张卡片的 renderer.js 包成在页面里执行的代码：卡片代码里的 __companionDefine 指向平台的登记函数，
 * 卡片看不到也不需要页面全局。mode 为 register 时只登记（随整页注入、由 bootstrap 交给新运行时），
 * define 时交给正在运行的运行时挂载（页面已挂载后补送）。表达式的值是登记结果。
 */
export function cardDefineSource(renderer, { mode = "define" } = {}) {
  const method = mode === "register" ? "register" : "defineCard";
  const call = `globalThis.${RENDERER_KEY}.${method}(${JSON.stringify(renderer.id)}, ${JSON.stringify(renderer.hash)}, module)`;
  return `(() => {\nlet result = { status: "missing", id: ${JSON.stringify(renderer.id)} };\n`
    + `(function (__companionDefine) {\n${renderer.code}\n})(function (module) { result = ${call}; return result; });\n`
    + "return result;\n})()";
}

/** 共享资源送进页面执行的代码：资源入口里的 __companionAsset 把导出值交给平台登记（按哈希）。 */
export function assetDefineSource(asset) {
  const call = `globalThis.${RENDERER_KEY}.defineAsset(${JSON.stringify(asset.id)}, ${JSON.stringify(asset.hash)}, value)`;
  return `(() => {\nlet result = { status: "missing", id: ${JSON.stringify(asset.id)} };\n`
    + `(function (__companionAsset) {\n${asset.source}\n})(function (value) { result = ${call}; return result; });\n`
    + "return result;\n})()";
}

/**
 * 页面按需拉取代码（rpc.load）时的解析：只认产物里预构建、已登记的卡片与共享资源，其它一律返回 null（bridge 据此拒绝，
 * 不执行任何东西）。
 * - 卡片：请求必须带着页面拿到的卡片哈希（hash）与注入产物版本（artifact），两者都与当前产物一致才执行——旧运行时
 *   按 id 拉不到新产物里的同名卡片；给了 config 时卡片还必须在当前配置里启用（关闭的卡片不运行任何代码）；
 * - 共享资源：哈希一致才执行。
 */
export function resolveLoadCode(artifact, { kind, id, hash, artifact: artifactHash } = {}, { config = null } = {}) {
  if (kind === "card") {
    const renderer = artifact.renderers.get(id);
    if (!renderer || !artifact.manifests.some((manifest) => manifest.id === id)) return null;
    if (hash !== renderer.hash || artifactHash !== artifact.hash) return null;
    if (config && !enabledRenderers(artifact, config).some((entry) => entry.id === id)) return null;
    return cardDefineSource(renderer);
  }
  if (kind === "asset") {
    const asset = artifact.assets.get(id);
    return asset && asset.hash === hash ? assetDefineSource(asset) : null;
  }
  return null;
}

/** Core + 当前宿主的 Adapter（卸载只需要 Core）。 */
export function platformSource(artifact, host = artifact.host) {
  const adapter = artifact.adapter ?? (host ? artifact.adapters[host] ?? null : null);
  return adapter ? `${artifact.core.source}\n;${adapter.source}` : artifact.core.source;
}

/** 挂载时交给页面的启动参数（不含任何代码）。 */
export function bootstrapValue(action, { artifact = PLATFORM_ARTIFACT, config = {}, host } = {}) {
  return {
    action, config, ...(typeof host === "string" ? { host } : {}), artifactHash: artifact.hash, version: INJECTION_VERSION,
    ...(action === "mount" ? {
      manifests: artifact.manifests,
      // 每张卡片当前产物里的界面哈希：页面按需拉取时带上它与 artifactHash，后台核对后才执行。
      cards: Object.fromEntries(artifact.manifests.map(({ id }) => [id, artifact.renderers.get(id)?.hash ?? null])),
      assets: Object.fromEntries([...artifact.assets.values()].map(({ id, hash }) => [id, hash]))
    } : {})
  };
}

/** 页面里调用入口的那一小段：启动参数随配置变化，代码不变。 */
export function bootstrapSource(action, options = {}) {
  return `globalThis.${RENDERER_KEY}.bootstrap(${JSON.stringify(bootstrapValue(action, options))})`;
}

/**
 * 整页注入代码：Core + 当前宿主 Adapter + 首屏卡片（register）+ 启动调用。
 * 注入身份只由构建产物决定，配置更新走 runtime.applyConfig，不重建业务实例。
 * options：{ config, host, artifact, deferCards }；旧调用方可直接把配置作为 options 传入。
 * deferCards 为 false 时送全部已启用卡片（一次性注入：没有常驻 bridge 可供按需拉取）。
 */
export function buildInjectionSource(action = "mount", options = {}) {
  if (!["mount", "unmount"].includes(action)) throw new TypeError(`不支持的注入动作：${action}`);
  const artifact = options.artifact ?? PLATFORM_ARTIFACT;
  const config = options.config ?? options;
  const host = typeof options.host === "string" ? options.host : artifact.host ?? undefined;
  return `${buildStaticSource(action, { artifact, config, host, deferCards: options.deferCards })}\n;${bootstrapSource(action, { artifact, config, host })}`;
}

/** 整页注入里与配置无关的部分（Core + Adapter + 首屏卡片），新文档脚本按产物登记一次即可。 */
export function buildStaticSource(action = "mount", { artifact = PLATFORM_ARTIFACT, config = {}, host = artifact.host ?? undefined, deferCards = true } = {}) {
  if (action !== "mount") return platformSource(artifact, null);
  const renderers = deferCards === false ? enabledRenderers(artifact, config) : immediateRenderers(artifact, config);
  const cards = renderers.map((renderer) => `;${cardDefineSource(renderer, { mode: "register" })}\n`).join("");
  return `${platformSource(artifact, host)}\n${cards}`;
}

export function buildConfigUpdateSource(config) {
  return `globalThis[${JSON.stringify(BRIDGE_KEY)}]?.runtime?.applyConfig(${JSON.stringify(config)})`;
}
