import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

// Codex 本机会话记录（rollout JSONL）的定位与 token 记录解析：Codex 宿主与 T3 Code 的 Codex Driver 共用，
// 只依赖 node: 内置模块，不含任何宿主逻辑。

export const isZstdPath = (filePath) => typeof filePath === "string" && filePath.endsWith(".jsonl.zst");
export const isRolloutName = (name) => name.startsWith("rollout-") && (name.endsWith(".jsonl") || name.endsWith(".jsonl.zst"));

export function defaultCodexHome({ env = process.env, home = homedir() } = {}) {
  return env.CODEX_HOME && isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : join(home, ".codex");
}

// UUIDv7 前 48 位是毫秒时间戳，对应 sessions/YYYY/MM/DD 的本地日期目录。
export function threadCreatedAt(id) {
  const hex = String(id).replaceAll("-", "").slice(0, 12);
  if (!/^[0-9a-f]{12}$/i.test(hex)) return null;
  const ms = Number.parseInt(hex, 16);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

const pad = (value) => String(value).padStart(2, "0");
export function dayDir(root, ms) {
  const date = new Date(ms);
  return join(root, String(date.getFullYear()), pad(date.getMonth() + 1), pad(date.getDate()));
}

/** 一个目录里 id 对应的 rollout（未压缩优先）；目录不存在或读不了时为 null。 */
export async function findRolloutIn(directory, id) {
  try {
    const names = await readdir(directory);
    const plain = `-${id}.jsonl`;
    const compressed = `-${id}.jsonl.zst`;
    const name = names.find((entry) => entry.startsWith("rollout-") && entry.endsWith(plain))
      ?? names.find((entry) => entry.startsWith("rollout-") && entry.endsWith(compressed));
    return name ? join(directory, name) : null;
  } catch { return null; }
}

/** 按日期倒序逐层找 id 的 rollout（最多 depth 层子目录）。 */
export async function walkRollouts(directory, id, depth) {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); } catch { return null; }
  const plain = `-${id}.jsonl`;
  const compressed = `-${id}.jsonl.zst`;
  let compressedMatch = null;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith("rollout-")) continue;
    if (entry.name.endsWith(plain)) return join(directory, entry.name);
    if (!compressedMatch && entry.name.endsWith(compressed)) compressedMatch = join(directory, entry.name);
  }
  if (compressedMatch) return compressedMatch;
  if (depth === 0) return null;
  for (const entry of entries.filter((item) => item.isDirectory()).sort((a, b) => b.name.localeCompare(a.name))) {
    const found = await walkRollouts(join(directory, entry.name), id, depth - 1);
    if (found) return found;
  }
  return null;
}

/**
 * id 的 rollout 路径：先按 UUIDv7 的创建日期看前后三天的日期目录（各一次 readdir），再看 archived_sessions（扁平目录），
 * 都没有且允许时才逐层遍历 sessions/（walk: false 时跳过，交给调用方按负缓存节流）。找不到为 null。
 */
export async function findCodexRollout(codexHome, id, { archived = true, walk = true, walkDepth = 3 } = {}) {
  const sessions = join(codexHome, "sessions");
  const created = threadCreatedAt(id);
  if (created) {
    for (const offset of [0, -86_400_000, 86_400_000]) {
      const found = await findRolloutIn(dayDir(sessions, created + offset), id);
      if (found) return found;
    }
  }
  if (archived) {
    const found = await findRolloutIn(join(codexHome, "archived_sessions"), id);
    if (found) return found;
  }
  return walk ? walkRollouts(sessions, id, walkDepth) : null;
}

const count = (value) => (Number.isFinite(value) && value >= 0 ? value : null);

/**
 * 一行 token_count 事件 → `{ at, contextWindow, last, total }`；不是 token_count 或解析失败为 null。
 * - last：这一次模型响应的用量 `{ input, output, reasoning }`（input 含缓存命中的部分，即这次请求的上下文规模），
 *   只有速率额度更新、没有用量时为 null；
 * - total：会话累计 total_tokens（同一次响应重复写入的 token_count 累计值不变，调用方据此去重）。
 */
export function parseCodexTokenCount(line) {
  if (typeof line !== "string" || !line.includes("\"token_count\"")) return null;
  let record;
  try { record = JSON.parse(line); } catch { return null; }
  if (record?.type !== "event_msg" || record.payload?.type !== "token_count") return null;
  const info = record.payload.info;
  const at = Date.parse(record.timestamp);
  const last = info?.last_token_usage;
  return {
    at: Number.isFinite(at) ? at : null,
    contextWindow: count(info?.model_context_window),
    total: count(info?.total_token_usage?.total_tokens),
    last: last && typeof last === "object"
      ? { input: count(last.input_tokens), output: count(last.output_tokens) ?? 0, reasoning: count(last.reasoning_output_tokens) ?? 0 }
      : null
  };
}
