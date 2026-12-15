import { BOARD_ERROR_CODES } from "../core/board/contracts.mjs";

/**
 * 控制面 CLI（board / action / skills）对外的错误输出：只认白名单里的错误码，其余一律 INTERNAL_ERROR + 固定说明；
 * 外部异常（包着底层原因、带系统调用 / 路径 / 子进程输出字段的错误）一律用按错误码写死的安全模板；
 * 消息里有任何路径或 SQL 迹象同样整条换成模板；候选项只留标识与名字，名字里有路径迹象时整个字段隐藏。
 * 宿主数据源的底层异常（例如 sqlite3 子进程报错带着库文件路径与完整 SQL）绝不原样出现在 stdout / stderr 上。
 */

export const PUBLIC_ERROR_CODES = Object.freeze([...BOARD_ERROR_CODES, "CARD_DISABLED", "LOCK_RELEASE_FAILED"]);

const MESSAGE_LIMIT = 300;
const CANDIDATE_LIMIT = 20;
const CANDIDATE_TEXT_LIMIT = 200;
const CANDIDATE_FIELDS = Object.freeze(["threadId", "name", "id", "displayName", "exists", "archived"]);
const GENERIC_MESSAGE = "操作没有完成（内部错误，诊断信息已省略）";
// 候选项文本里有路径 / SQL 迹象时整个字段换成它：带空格的路径在哪里结束无从判断，局部替换可能漏掉后半段。
const REDACTED_FIELD = "<redacted>";
// 这些字段说明错误来自系统调用、子进程或包装了底层异常：消息不是我们写的，不对外。
const EXTERNAL_FIELDS = Object.freeze(["cause", "path", "dest", "syscall", "errno", "stderr", "stdout", "sql", "address"]);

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
  SKILL_TARGET_UNSAFE: "Skill 目标目录不安全（符号链接、不在受管目录下或被替换），已拒绝写入",
  SKILL_ENTRY_FAILED: "受管 CLI 入口没能删除或恢复（文件被占用或没有权限），登记已保留，请稍后重试"
});
const templateOf = (code) => SAFE_TEMPLATES[code] ?? `操作没有完成（${code}）`;

// 路径开头之前的边界：字符串开头，或任何不是 ASCII 字母数字、`_`、`.`、`-`、分隔符的字符——空白、标点、引号、
// 方括号以及中文等非 ASCII 字符（「看/Users/…」「[C:\…]」都算），而「1/2」「and/or」不算。
const BOUNDARY = String.raw`(?:^|[^A-Za-z0-9_.\-\\/])`;
// 路径开头：file: URL、~/、盘符、UNC、绝对路径。
const START = String.raw`(?:file:|~[\\/]|[A-Za-z]:[\\/]|\\\\[^\s\\]|\/[^\s/])`;
// 任何路径迹象（宽松）：用来决定是否改用安全模板 / 隐藏整个字段。
const PATH_HINT = new RegExp(`${BOUNDARY}${START}`);
// 第一处路径的开头（捕获组 1 之前是边界字符）。
const PATH_START = new RegExp(`(${BOUNDARY})${START}`);
// 成对符号（引号、方括号、括号、书名号）整段括起来的路径：整段（含空格）换掉，保留两侧符号。
const DELIMITED_PATH = /(["'`\[(（「“])((?:file:|~[\\/]|[A-Za-z]:[\\/]|\\\\|\/)[^\n"'`\]\)）」”]*)(["'`\])）」”])/g;
const PAIRS = Object.freeze({ "\"": "\"", "'": "'", "`": "`", "[": "]", "(": ")", "（": "）", "「": "」", "“": "”" });
const SQL_PATTERN = /\b(?:SELECT|INSERT|UPDATE|DELETE|PRAGMA|WITH|CREATE|DROP)\b[\s\S]*/i;

/** 消息里是否带着本机路径或 SQL 的迹象。 */
export function containsSensitive(message) {
  return typeof message === "string" && (PATH_HINT.test(message) || SQL_PATTERN.test(message));
}

/**
 * 去掉消息里的本机路径与 SQL，压成一行并限长（错误消息本身走安全模板，候选项字段整段隐藏；这是给其它短文本用的）：
 * - 成对符号整段括起来的路径（`"C:\Program Files\x"`、`[C:\Program Files\x]`）整段换成 `<path>`，保留两侧符号；
 * - 其余路径无从判断在哪里结束（可能含空格、紧跟中文），从路径开头起到末尾全部去掉，绝不留下后半段。
 */
export function redactMessage(message) {
  if (typeof message !== "string" || !message.trim()) return GENERIC_MESSAGE;
  let text = message.replace(SQL_PATTERN, "<sql>")
    .replace(DELIMITED_PATH, (whole, open, _body, close) => (PAIRS[open] === close ? `${open}<path>${close}` : whole));
  const match = PATH_START.exec(text);
  if (match) text = `${text.slice(0, match.index + match[1].length)}<path>`;
  text = text.replace(/\s+/g, " ").trim();
  return text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT - 1)}…` : text;
}

/** 外部异常：包着底层原因，或带系统调用 / 路径 / 子进程输出等字段——消息不是我们写的，对外只用安全模板。 */
export function isExternalError(error) {
  return Boolean(error) && typeof error === "object" && EXTERNAL_FIELDS.some((key) => error[key] !== undefined && error[key] !== null);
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
    // 有路径 / SQL 迹象的文本整个字段隐藏（标识字段本身不会有，名字可能有）。
    else if (typeof value === "string") entry[key] = containsSensitive(value) ? REDACTED_FIELD : value.replace(/\s+/g, " ").trim().slice(0, CANDIDATE_TEXT_LIMIT);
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
    message: isExternalError(error) ? templateOf(error.code) : publicMessage(error.code, error.message),
    ...(candidates?.length ? { candidates } : {}),
    ...(Number.isSafeInteger(error.revision) ? { revision: error.revision } : {})
  };
}
