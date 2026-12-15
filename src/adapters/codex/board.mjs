import { sessionSourceFactory } from "../../core/host-contract.mjs";
import { resolveCodexSkillTargets } from "./skills.mjs";
import { codexDescriptor } from "./descriptor.mjs";
import { CodexSessions } from "./sessions.mjs";

// Codex 的控制面宿主：描述符、会话数据源与 Skill 安装目录（只读本机会话记录），CLI 与常驻服务共用。
export const codexBoardHost = Object.freeze({
  descriptor: codexDescriptor,
  resolveSkillTargets: resolveCodexSkillTargets,
  sessionSource: CodexSessions,
  createSessions: sessionSourceFactory(CodexSessions)
});
