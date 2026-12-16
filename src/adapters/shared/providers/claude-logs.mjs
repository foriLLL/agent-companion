import { readdir as fsReaddir, stat as fsStat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

// Claude Code 本机项目日志（<配置目录>/projects/<cwd 转写>/<会话 id>.jsonl）的定位与用量解析：
// 与宿主无关，只依赖 node: 内置模块。配置目录可能不止一个（CLAUDE_CONFIG_DIR 影子目录），由调用方给出候选列表。

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
const MAX_PROJECT_DIRS = 512;

export const isClaudeSessionId = (id) => typeof id === "string" && SESSION_ID.test(id);

/** 没有显式配置时 Claude Code 自己的配置目录：CLAUDE_CONFIG_DIR（绝对路径）→ ~/.claude。 */
export function defaultClaudeHome({ env = process.env, home = homedir() } = {}) {
  return env.CLAUDE_CONFIG_DIR && isAbsolute(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : join(home, ".claude");
}

/** Claude Code 按工作目录分的项目目录名：非字母数字一律换成 `-`（`/Users/a/b` → `-Users-a-b`）。 */
export function claudeProjectDirName(cwd) {
  return typeof cwd === "string" && cwd ? cwd.replace(/[^A-Za-z0-9]/g, "-") : null;
}

// 这些错误只说明「这个路径上没有这份日志」：ENAMETOOLONG 是超长工作目录直接拼出的路径超过了系统上限
// （Claude Code 自己会截短这类目录名），按没命中处理，回退到有限的目录扫描。
const MISSING = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG"]);

async function isFile(statImpl, path) {
  try { return (await statImpl(path)).isFile(); } catch (error) {
    if (MISSING.has(error?.code)) return false;
    throw error;
  }
}

/**
 * 会话 id 的项目日志路径：每个候选配置目录先按工作目录直接算出路径（一次 stat）；对不上（工作目录未知、
 * 超长路径被 Claude 改写过目录名）时才列一次 projects/，在最多 maxProjectDirs 个项目目录里逐个 stat 同名文件。
 * 不递归、不读文件内容。都找不到为 null；ENOENT 以外的 I/O 错误照常抛出。
 */
export async function findClaudeSessionLog(homes, { sessionId, cwd = null } = {}, { maxProjectDirs = MAX_PROJECT_DIRS, readdirImpl = fsReaddir, statImpl = fsStat } = {}) {
  if (!isClaudeSessionId(sessionId)) return null;
  const roots = [...new Set((Array.isArray(homes) ? homes : []).filter((home) => typeof home === "string" && isAbsolute(home)))].map((home) => join(home, "projects"));
  const file = `${sessionId}.jsonl`;
  const dirName = claudeProjectDirName(cwd);
  if (dirName) {
    for (const root of roots) {
      const direct = join(root, dirName, file);
      if (await isFile(statImpl, direct)) return direct;
    }
  }
  for (const root of roots) {
    let names;
    try { names = await readdirImpl(root); } catch (error) {
      if (MISSING.has(error?.code)) continue;
      throw error;
    }
    for (const name of names.slice(0, maxProjectDirs)) {
      if (name === dirName || name.startsWith(".")) continue;
      const candidate = join(root, name, file);
      if (await isFile(statImpl, candidate)) return candidate;
    }
  }
  return null;
}

const count = (value) => (Number.isFinite(value) && value >= 0 ? value : 0);

/**
 * Claude Code 项目日志的一行 → 一次模型响应的用量 `{ id, at, input, output, reasoning, sidechain }`；不是带用量的
 * assistant 消息或解析失败为 null。同一条消息（message.id）按内容块分多行写入，每行带同一份用量，调用方按 id 合并。
 * input 含缓存读写（这次请求的上下文规模，与 Codex 的 input_tokens 同一口径）；output 含思考 token，reasoning 是其中的思考部分。
 */
export function parseClaudeUsageLine(line) {
  if (typeof line !== "string" || !line.includes("\"usage\"")) return null;
  let record;
  try { record = JSON.parse(line); } catch { return null; }
  const message = record?.message;
  const usage = message?.usage;
  if (record?.type !== "assistant" || !usage || typeof usage !== "object") return null;
  const at = Date.parse(record.timestamp);
  if (!Number.isFinite(at)) return null;
  return {
    id: typeof message.id === "string" && message.id ? message.id : null,
    at,
    input: count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + count(usage.cache_read_input_tokens),
    output: count(usage.output_tokens),
    reasoning: count(usage.output_tokens_details?.thinking_tokens),
    sidechain: record.isSidechain === true
  };
}
