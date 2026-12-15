import { sessionSourceFactory } from "../../core/host-contract.mjs";
import { resolveT3CodeSkillTargets } from "./skills.mjs";
import { t3CodeDescriptor } from "./descriptor.mjs";
import { T3CodeSessions } from "./sessions.mjs";

// T3 Code 的控制面宿主：描述符、会话数据源与 Skill 安装目录（只读本机 SQLite），CLI 与常驻服务共用。
export const t3CodeBoardHost = Object.freeze({
  descriptor: t3CodeDescriptor,
  resolveSkillTargets: resolveT3CodeSkillTargets,
  sessionSource: T3CodeSessions,
  createSessions: sessionSourceFactory(T3CodeSessions)
});
