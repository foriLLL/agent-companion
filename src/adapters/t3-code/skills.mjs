import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { sharedAgentsSkillsDir } from "../shared/skills.mjs";
import { readT3EnabledProviders } from "./settings.mjs";

const isCodexDriver = (driver) => /^(codex|openai|chatgpt)(?:$|[-_:])/i.test(driver);
const isClaudeDriver = (driver) => /^claude/i.test(driver);

function expandHome(path, home) {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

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
    if (isCodexDriver(provider.driver)) {
      targets.push({ root: sharedAgentsSkillsDir({ home }), label: `T3 Code · ${provider.displayName ?? provider.id}（Codex Driver，~/.agents/skills）` });
    } else if (isClaudeDriver(provider.driver)) {
      // 显式配置了但无效的 Home（空值、非字符串）：不知道是哪个配置目录，跳过而不是退回默认目录。
      if (provider.home?.kind === "invalid") {
        skipped.push({ provider: provider.id, driver: provider.driver, reason: "这个 Provider 配置的 Home 无效，未安装" });
        continue;
      }
      const configured = typeof provider.homePath === "string" && provider.homePath.trim() ? resolve(expandHome(provider.homePath.trim(), home)) : null;
      const fromEnv = env.CLAUDE_CONFIG_DIR && isAbsolute(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : null;
      targets.push({ root: join(configured ?? fromEnv ?? join(home, ".claude"), "skills"), label: `T3 Code · ${provider.displayName ?? provider.id}（Claude Driver）` });
    } else {
      skipped.push({ provider: provider.id, driver: provider.driver, reason: "这个 Provider 的 Skill 发现机制未经验证，未安装" });
    }
  }
  if (providers.length === 0) skipped.push({ provider: null, driver: null, reason: "T3 Code 没有已启用的 Provider（或还没生成 settings.json）" });
  return Object.assign(targets, { skipped });
}
