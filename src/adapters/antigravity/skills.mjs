import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { sharedAgentsSkillsDir } from "../shared/skills.mjs";

/**
 * Antigravity 的 App 与 agy CLI 都读取共享的 ~/.agents/skills，优先复用它（与 Codex 同一份，按真实路径去重）；
 * 用户不想共用时可用 AGENT_COMPANION_ANTIGRAVITY_SKILLS_DIR 改到 Antigravity 自己的 ~/.gemini/config/skills。
 */
export async function resolveAntigravitySkillTargets({ home = homedir(), env = process.env } = {}) {
  const override = env.AGENT_COMPANION_ANTIGRAVITY_SKILLS_DIR;
  if (override === "gemini") return [{ root: join(home, ".gemini", "config", "skills"), label: "Antigravity 用户级 Skill（~/.gemini/config/skills）" }];
  if (override && isAbsolute(override)) return [{ root: override, label: "Antigravity Skill（AGENT_COMPANION_ANTIGRAVITY_SKILLS_DIR）" }];
  return [{ root: sharedAgentsSkillsDir({ home }), label: "Antigravity 共享 Skill（~/.agents/skills）" }];
}
