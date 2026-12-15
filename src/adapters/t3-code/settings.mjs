import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultT3CodeDataDir } from "./sessions.mjs";

// T3 Code 写入的额度授权：只认这两个明确值，其余（缺省、拼写不认识、类型不对）一律是 unknown，按未授权处理。
const USAGE_ACCESS = new Set(["allowed", "denied"]);

/**
 * Provider 实例自己配置的 Home（T3 Code 写在 `config.homePath`；兼容旧的 `homePath` / `settings.homePath`）。
 * 严格区分「字段缺失」与「字段值无效」：
 * - 按 config → 顶层 → settings 的顺序找第一个带 homePath 字段的位置；都没有：`{ kind: "default" }`（该 Driver 的默认 Home）；
 * - 找到的字段是非空字符串：`{ kind: "configured", value }`（是否为有效绝对路径由使用方判定，绝不悄悄退回默认 Home）；
 * - 找到的字段是 `""`、空白、`null` 或非字符串：立即 `{ kind: "invalid" }`——不再去看后面的旧字段，也不退回默认 Home。
 */
function homeOf(entry) {
  const candidates = [entry.config, entry, entry.settings];
  for (const holder of candidates) {
    if (!holder || typeof holder !== "object" || !Object.hasOwn(holder, "homePath")) continue;
    const value = holder.homePath;
    return typeof value === "string" && value.trim() ? { kind: "configured", value: value.trim() } : { kind: "invalid" };
  }
  return { kind: "default" };
}

/**
 * 读取 T3 Code 的非敏感设置（~/.t3/userdata/settings.json）里的 Provider 实例（含已停用的）。
 * 返回 `{ state, providers }`：state 为 ok / missing（还没生成设置文件）/ error（读不了或不是有效 JSON），
 * 调用方据此如实降级，不把「没配置」「读失败」「全部停用」混成同一种空列表。严禁触碰 ~/.t3/userdata/secrets/。
 * 每个 provider 的 usageAccess 只会是 allowed / denied / unknown；home 见 homeOf。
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
    const access = typeof entry.usageAccess === "string" ? entry.usageAccess.trim().toLowerCase() : "";
    const usageAccess = USAGE_ACCESS.has(access) ? access : "unknown";
    const home = homeOf(entry);
    providers.push({
      id,
      driver,
      enabled: entry.enabled !== false,
      displayName: typeof entry.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim() : null,
      usageAccess,
      home,
      // Provider 实例自己配置的 Home（例如 Claude 的配置目录、Codex 的 CODEX_HOME），Skill 安装与额度读取按它定位；不是凭证。
      ...(home.kind === "configured" ? { homePath: home.value } : {})
    });
  }
  return { state: "ok", providers };
}

/** 已启用的 Provider 实例（Skill 安装用）；没有配置、读取失败时为空列表。 */
export async function readT3EnabledProviders(options = {}) {
  const { providers } = await readT3ProviderSettings(options);
  return providers.filter((provider) => provider.enabled).map(({ enabled, ...provider }) => provider);
}
