import { antigravityDescriptor } from "./descriptor.mjs";
import { AntigravitySessions } from "./sessions.mjs";

// Antigravity 的看板宿主：只有描述符与会话数据源（只读本机摘要库），CLI 与常驻服务共用。
export const antigravityBoardHost = Object.freeze({
  descriptor: antigravityDescriptor,
  createSessions: (options) => new AntigravitySessions(options)
});
