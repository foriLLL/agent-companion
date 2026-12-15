import { createHostRegistry, resolveSessionSourceFactory } from "../core/host-contract.mjs";
import { antigravityBoardHost } from "./antigravity/board.mjs";
import { codexBoardHost } from "./codex/board.mjs";
import { t3CodeBoardHost } from "./t3-code/board.mjs";

/**
 * 控制面宿主注册表（轻量）：每个宿主只登记描述符、会话数据源工厂与 Skill 安装目录解析。
 * 控制面 CLI（`agent-companion board` / `action` / `skills`）只经这里认识宿主，导入图里没有桌面进程控制、CDP 与页面产物；
 * 完整的宿主适配器（src/adapters/index.mjs）复用同一份 createSessions。
 */
export function validateBoardHost(entry) {
  if (!entry?.descriptor?.id) throw new TypeError("看板宿主需要描述符");
  if (entry.descriptor.capabilities?.sessions !== true || (typeof entry.createSessions !== "function" && typeof entry.sessionSource !== "function")) {
    throw Object.assign(new TypeError(`宿主 ${entry.descriptor.id} 没有会话数据源，不能作为看板宿主`), { code: "CAPABILITY_NOT_IMPLEMENTED" });
  }
  if (typeof entry.resolveSkillTargets !== "function") throw new TypeError(`宿主 ${entry.descriptor.id} 缺少 resolveSkillTargets`);
  // 与完整适配器注册同一条规则：声明的 sessionTrace / sessionPlan / sessionDiscovery 必须有数据源实现，
  // 校验对象与实际使用的工厂同源（类生成的工厂按类校验，手写工厂校验实际产出的实例）。
  const createSessions = resolveSessionSourceFactory(entry.descriptor, entry);
  return Object.freeze({
    id: entry.descriptor.id, descriptor: entry.descriptor, createSessions,
    ...(entry.sessionSource ? { sessionSource: entry.sessionSource } : {}), resolveSkillTargets: entry.resolveSkillTargets
  });
}

const registry = createHostRegistry({ validate: validateBoardHost });
registry.registerHost(codexBoardHost);
registry.registerHost(antigravityBoardHost);
registry.registerHost(t3CodeBoardHost);

export const listBoardHosts = () => registry.listHosts();
export const getBoardHost = (id) => registry.getHost(id);
export const requireBoardHost = (id) => registry.requireHost(id);
