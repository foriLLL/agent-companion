import { sharedAgentsSkillsDir } from "../shared/skills.mjs";

/** Codex 的用户级 Skill 目录：~/.agents/skills/<name>/SKILL.md。 */
export async function resolveCodexSkillTargets({ home } = {}) {
  return [{ root: sharedAgentsSkillsDir({ home }), label: "Codex 用户级 Skill（~/.agents/skills）" }];
}
