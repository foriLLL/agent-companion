import { t3CodeDescriptor } from "./descriptor.mjs";
import { T3CodeSessions } from "./sessions.mjs";

// T3 Code 的看板宿主：只有描述符与会话数据源（只读本机 SQLite），CLI 与常驻服务共用。
export const t3CodeBoardHost = Object.freeze({
  descriptor: t3CodeDescriptor,
  createSessions: (options) => new T3CodeSessions(options)
});
