import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultT3CodeDataDir } from "./sessions.mjs";

/**
 * 读取 T3 Code 的非敏感设置（~/.t3/userdata/settings.json），解析已启用的 Provider 实例列表。
 * 严禁触碰 ~/.t3/userdata/secrets/。
 */
export async function readT3EnabledProviders({ dataDir, home = homedir(), env = process.env, readFileImpl = readFile } = {}) {
  const settingsPath = join(dataDir ?? defaultT3CodeDataDir({ env, home }), "settings.json");
  let raw;
  try {
    raw = await readFileImpl(settingsPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const instances = parsed?.providerInstances;
  if (!instances || typeof instances !== "object" || Array.isArray(instances)) return [];
  const providers = [];
  for (const [id, entry] of Object.entries(instances)) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.enabled === false) continue;
    const driver = String(entry.driver ?? id).trim();
    const usageAccess = String(entry.usageAccess ?? "allowed").trim().toLowerCase();
    const homePath = entry.homePath ?? entry.settings?.homePath;
    providers.push({
      id,
      driver,
      displayName: typeof entry.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim() : null,
      usageAccess,
      // Provider 实例自己配置的 Home（例如 Claude 的配置目录），Skill 安装按它定位；不是凭证。
      ...(typeof homePath === "string" && homePath.trim() ? { homePath: homePath.trim() } : {})
    });
  }
  return providers;
}
