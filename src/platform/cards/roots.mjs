import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { companionDataDir } from "../paths.mjs";

// 卡片目录的位置（不读任何卡片）：内置卡片在仓库 cards/ 或单文件后端同级的 cards/，用户卡片在数据目录 cards/。
// 控制面 CLI 与卡片目录（catalog.mjs）共用，本模块只依赖路径计算。

export const MANIFEST_ENTRY = "manifest.json";
export const ACTIONS_ENTRY = "actions.mjs";

export function builtinCardsDir({ env = process.env, execPath = process.execPath, moduleUrl = import.meta.url } = {}) {
  if (env.AGENT_COMPANION_BUILTIN_CARDS) return env.AGENT_COMPANION_BUILTIN_CARDS;
  // bun --compile 的单文件后端：模块位于虚拟文件系统，内置卡片随包放在可执行文件同级的 cards/。
  if (/\$bunfs|~BUN/.test(moduleUrl)) return join(dirname(execPath), "cards");
  return fileURLToPath(new URL("../../../cards/", moduleUrl));
}

export function userCardsDir({ dataDir, env = process.env, ...options } = {}) {
  if (env.AGENT_COMPANION_CARDS_DIR) return env.AGENT_COMPANION_CARDS_DIR;
  return join(dataDir ?? companionDataDir(undefined, { env, ...options }), "cards");
}

export function defaultCardRoots(options = {}) {
  return [
    { dir: builtinCardsDir(options), source: "builtin" },
    { dir: userCardsDir(options), source: "user" }
  ];
}
