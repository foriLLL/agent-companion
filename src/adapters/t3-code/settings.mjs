import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultT3CodeDataDir } from "./sessions.mjs";

/**
 * 读取 T3 Code 的非敏感设置（~/.t3/userdata/settings.json）里的 Provider 实例（含已停用的）。
 * 返回 `{ state, providers }`：state 为 ok / missing（还没生成设置文件）/ error（读不了或不是有效 JSON），
 * 调用方据此如实降级，不把「没配置」「读失败」「全部停用」混成同一种空列表。严禁触碰 ~/.t3/userdata/secrets/。
 */
export async function readT3ProviderSettings({ dataDir, home = homedir(), env = process.env, readFileImpl = readFile } = {}) {
  const settingsPath = join(dataDir ?? defaultT3CodeDataDir({ env, home }), "settings.json");
  let raw;
  try {
    raw = await readFileImpl(settingsPath, "utf8");
  } catch (error) {
    return { state: error?.code === "ENOENT" ? "missing" : "error", providers: [] };
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return { state: "error", providers: [] }; }
  const instances = parsed?.providerInstances;
  if (instances === undefined) return { state: "ok", providers: [] };
  if (!instances || typeof instances !== "object" || Array.isArray(instances)) return { state: "error", providers: [] };
  const providers = [];
  for (const [id, entry] of Object.entries(instances)) {
    if (!entry || typeof entry !== "object") continue;
    const driver = String(entry.driver ?? id).trim();
    const usageAccess = String(entry.usageAccess ?? "allowed").trim().toLowerCase();
    const homePath = entry.homePath ?? entry.settings?.homePath;
    providers.push({
      id,
      driver,
      enabled: entry.enabled !== false,
      displayName: typeof entry.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim() : null,
      usageAccess,
      // Provider 实例自己配置的 Home（例如 Claude 的配置目录、Codex 的 CODEX_HOME），Skill 安装与额度读取按它定位；不是凭证。
      ...(typeof homePath === "string" && homePath.trim() ? { homePath: homePath.trim() } : {})
    });
  }
  return { state: "ok", providers };
}

/** 已启用的 Provider 实例（Skill 安装用）；没有配置、读取失败时为空列表。 */
export async function readT3EnabledProviders(options = {}) {
  const { providers } = await readT3ProviderSettings(options);
  return providers.filter((provider) => provider.enabled).map(({ enabled, ...provider }) => provider);
}
