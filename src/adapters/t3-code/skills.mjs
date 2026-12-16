import { homedir } from "node:os";
import { join } from "node:path";
import { sharedAgentsSkillsDir } from "../shared/skills.mjs";
import { claudeProviderHome, driverFamily, readT3EnabledProviders } from "./settings.mjs";

/**
 * T3 Code 本身不读 Skill，按实际启用的 Provider Driver 解析：
 * - Codex Driver 复用 Codex 的 ~/.agents/skills；
 * - Claude Driver 用该实例配置的 Claude Home（homePath → CLAUDE_CONFIG_DIR → ~/.claude）下的 skills/
 *   （与 T3 的 ClaudeSkills 发现逻辑一致）；
 * - 其它 Driver 的发现机制未经验证，不伪造目录，只报告跳过原因。
 * 只读 T3 的非敏感 settings.json，不碰 secrets/。
 */
export async function resolveT3CodeSkillTargets({ home = homedir(), env = process.env, dataDir, readProviders = readT3EnabledProviders } = {}) {
  const providers = await readProviders({ home, env, dataDir });
  const targets = [];
  const skipped = [];
  for (const provider of providers) {
    const family = driverFamily(provider.driver);
    if (family === "codex") {
      targets.push({ root: sharedAgentsSkillsDir({ home }), label: `T3 Code · ${provider.displayName ?? provider.id}（Codex Driver，~/.agents/skills）` });
    } else if (family === "claude") {
      // 显式配置了但无效的 Home（空值、非字符串）：不知道是哪个配置目录，跳过而不是退回默认目录。
      const claudeHome = claudeProviderHome(provider, { home, env });
      if (!claudeHome) {
        skipped.push({ provider: provider.id, driver: provider.driver, reason: "这个 Provider 配置的 Home 无效，未安装" });
        continue;
      }
      targets.push({ root: join(claudeHome, "skills"), label: `T3 Code · ${provider.displayName ?? provider.id}（Claude Driver）` });
    } else {
      skipped.push({ provider: provider.id, driver: provider.driver, reason: "这个 Provider 的 Skill 发现机制未经验证，未安装" });
    }
  }
  if (providers.length === 0) skipped.push({ provider: null, driver: null, reason: "T3 Code 没有已启用的 Provider（或还没生成 settings.json）" });
  return Object.assign(targets, { skipped });
}
