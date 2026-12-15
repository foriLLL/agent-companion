import { codexDescriptor } from "./descriptor.mjs";
import { CodexSessions } from "./sessions.mjs";

// Codex 的看板宿主：只有描述符与会话数据源（只读本机会话记录），CLI 与常驻服务共用。
export const codexBoardHost = Object.freeze({
  descriptor: codexDescriptor,
  createSessions: (options) => new CodexSessions(options)
});
