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

/**
 * 安全错误模板：消息里出现任何路径或 SQL 迹象时，整条消息换成按错误码写死的说明，不做「挖掉路径、留下其余」的
 * 局部替换——路径里有空格、引号或 Windows 盘符时，局部替换可能只挖掉一半（`<path> Bar/settings.json`）。
 */
const SAFE_TEMPLATES = Object.freeze({
  UNKNOWN_HOST: "未知宿主",
  INVALID_ID: "会话 id 不合法",
  NOT_FOUND: "没有找到对应的任务或会话",
  AMBIGUOUS_TASK: "匹配到多个任务，请给出更完整的 id",
  REVISION_CONFLICT: "看板已被其他操作更新，请重新读取后再试",
  BOARD_CORRUPT: "看板文件已损坏，已停止写入；请检查看板文件或从备份恢复",
  FILE_LOCKED: "文件正被其他进程写入，请稍后重试",
  UNSUPPORTED: "当前宿主不支持这个操作",
  INVALID_ARGUMENT: "参数无效",
  TASK_BOARD_FULL: "看板已满，请先移出一些任务",
  ARCHIVE_FULL: "看板归档已满",
  BOARD_TOO_LARGE: "看板文件过大",
  CARD_DISABLED: "卡片没有启用",
  LOCK_RELEASE_FAILED: "释放文件锁失败：请检查文件权限或占用",
  SKILLS_MANIFEST_CORRUPT: "Skill 安装清单已损坏，已停止修改",
  SKILL_TARGET_UNSAFE: "Skill 目标目录不安全（符号链接、不在受管目录下或被替换），已拒绝写入"
});
const templateOf = (code) => SAFE_TEMPLATES[code] ?? `操作没有完成（${code}）`;

// 路径段：不含空白、分隔符、引号与常见的中文标点。中间段允许含空格（后面紧跟分隔符时才算，例如 `/Users/Foo Bar/x`）。
const SEG = String.raw`[^\s\\/"'\`<>|，。；：（）()]+`;
const SPACED = `${SEG}(?: ${SEG})*`;
// 至少两段的绝对路径（POSIX、Windows 盘符 / UNC、file: URL、~/）；单段的 `/` 不算（例如「1/2」「0-7」）。
const PATH_PATTERN = new RegExp(String.raw`(?:file:\/\/\/?|~)?(?:[A-Za-z]:)?(?:[\\/]{1,2}${SPACED}(?=[\\/]))+[\\/]{1,2}${SEG}`, "g");
// 引号括起来的路径：整段（含空格）换掉，保留引号。
const QUOTED_PATH = /(["'`])(?:file:\/\/\/?|~|[A-Za-z]:)?[\\/][^"'`\n]*\1/g;
// 任何路径迹象（宽松）：绝对路径开头、盘符、UNC、file:、~/。用来决定是否改用安全模板。
const PATH_HINT = /(?:^|[\s"'`(（「“=:：,，])(?:file:|~[\\/]|[A-Za-z]:[\\/]|\\\\[^\s\\]|\/[^\s/])/;
const SQL_PATTERN = /\b(?:SELECT|INSERT|UPDATE|DELETE|PRAGMA|WITH|CREATE|DROP)\b[\s\S]*/i;

/** 消息里是否带着本机路径或 SQL 的迹象。 */
export function containsSensitive(message) {
  return typeof message === "string" && (PATH_HINT.test(message) || SQL_PATTERN.test(message));
}

/** 去掉消息里的本机路径与 SQL，压成一行并限长（候选项名字等短文本用；错误消息本身优先走安全模板）。 */
export function redactMessage(message) {
  if (typeof message !== "string" || !message.trim()) return GENERIC_MESSAGE;
  const text = message.replace(SQL_PATTERN, "<sql>").replace(QUOTED_PATH, "$1<path>$1").replace(PATH_PATTERN, "<path>").replace(/\s+/g, " ").trim();
  return text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT - 1)}…` : text;
}

/** 对外的错误消息：没有路径与 SQL 迹象时原样（压成一行、限长）；有任何迹象时整条换成按错误码写死的安全模板。 */
export function publicMessage(code, message) {
  if (typeof message !== "string" || !message.trim()) return templateOf(code);
  if (containsSensitive(message)) return templateOf(code);
  const text = message.replace(/\s+/g, " ").trim();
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
    message: publicMessage(error.code, error.message),
    ...(candidates?.length ? { candidates } : {}),
    ...(Number.isSafeInteger(error.revision) ? { revision: error.revision } : {})
  };
}
