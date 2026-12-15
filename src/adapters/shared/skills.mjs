import { homedir } from "node:os";
import { join } from "node:path";

// 跨工具共享的用户级 Skill 目录：Codex 读取它（https://developers.openai.com/codex/skills/），
// Antigravity 的 App 与 CLI 也读取它（https://antigravity.google/docs/customization-discovery/）。
export function sharedAgentsSkillsDir({ home = homedir() } = {}) {
  return join(home, ".agents", "skills");
}
