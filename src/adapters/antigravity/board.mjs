import { sessionSourceFactory } from "../../core/host-contract.mjs";
import { resolveAntigravitySkillTargets } from "./skills.mjs";
import { antigravityDescriptor } from "./descriptor.mjs";
import { AntigravitySessions } from "./sessions.mjs";

// Antigravity 的控制面宿主：描述符、会话数据源与 Skill 安装目录（只读本机摘要库），CLI 与常驻服务共用。
export const antigravityBoardHost = Object.freeze({
  descriptor: antigravityDescriptor,
  resolveSkillTargets: resolveAntigravitySkillTargets,
  sessionSource: AntigravitySessions,
  createSessions: sessionSourceFactory(AntigravitySessions)
});
