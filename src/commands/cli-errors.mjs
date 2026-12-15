import { BOARD_ERROR_CODES } from "../core/board/contracts.mjs";

/**
 * 控制面 CLI（board / action / skills）对外的错误输出：只认白名单里的错误码，其余一律 INTERNAL_ERROR + 固定说明；
 * 消息去掉本机绝对路径、SQL 语句与过长内容，候选项只留标识与名字。宿主数据源的底层异常（例如 sqlite3 子进程报错带着
 * 库文件路径与完整 SQL）绝不原样出现在 stdout / stderr 上。
 */

export const PUBLIC_ERROR_CODES = Object.freeze([...BOARD_ERROR_CODES, "CARD_DISABLED", "LOCK_RELEASE_FAILED"]);

const MESSAGE_LIMIT = 300;
const CANDIDATE_LIMIT = 20;
const CANDIDATE_TEXT_LIMIT = 200;
const CANDIDATE_FIELDS = Object.freeze(["threadId", "name", "id", "displayName", "exists", "archived"]);
const GENERIC_MESSAGE = "操作没有完成（内部错误，诊断信息已省略）";
// 至少两段的绝对路径（POSIX、Windows 盘符 / UNC、file: URL、~/）；单段的 `/` 不算（例如「1/2」「0-7」）。
const PATH_PATTERN = /(?:file:\/\/\/?|~)?(?:[A-Za-z]:)?(?:[\\/]{1,2}[^\s\\/"'`<>|，。；：（）()]+){2,}/g;
const SQL_PATTERN = /\b(?:SELECT|INSERT|UPDATE|DELETE|PRAGMA|WITH|CREATE|DROP)\b[\s\S]*/i;

/** 去掉消息里的本机路径与 SQL，压成一行并限长。 */
export function redactMessage(message) {
  if (typeof message !== "string" || !message.trim()) return GENERIC_MESSAGE;
  const text = message.replace(SQL_PATTERN, "<sql>").replace(PATH_PATTERN, "<path>").replace(/\s+/g, " ").trim();
  return text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT - 1)}…` : text;
}

function publicCandidate(candidate) {
  if (!candidate || typeof candidate !== "object") return null;
  const entry = {};
  for (const key of CANDIDATE_FIELDS) {
    const value = candidate[key];
    if (typeof value === "boolean") entry[key] = value;
    else if (typeof value === "string") entry[key] = redactMessage(value).slice(0, CANDIDATE_TEXT_LIMIT);
    else if (value === null && (key === "name" || key === "displayName")) entry[key] = null;
  }
  return Object.keys(entry).length ? entry : null;
}

/**
 * 统一的错误载荷：`{ code, message, candidates?, revision? }`。codes 是额外允许对外的错误码（例如 skills 命令的）。
 */
export function errorPayload(error, { codes = [] } = {}) {
  const known = typeof error?.code === "string" && (PUBLIC_ERROR_CODES.includes(error.code) || codes.includes(error.code));
  if (!known) return { code: "INTERNAL_ERROR", message: GENERIC_MESSAGE };
  const candidates = Array.isArray(error.candidates) ? error.candidates.slice(0, CANDIDATE_LIMIT).map(publicCandidate).filter(Boolean) : null;
  return {
    code: error.code,
    message: redactMessage(error.message),
    ...(candidates?.length ? { candidates } : {}),
    ...(Number.isSafeInteger(error.revision) ? { revision: error.revision } : {})
  };
}
