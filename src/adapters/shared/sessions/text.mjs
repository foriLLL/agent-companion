// 三个宿主会话数据源共用的纯文本 / 时间辅助（不认识任何具体宿主）：具体适配器只经这里共享，互不引用。

// 运行中的会话超过这么久没有任何进展，视为「长时间没有进展」（stalled）。
export { STALLED_AFTER_MS } from "../../../core/board/contracts.mjs";

const LINE_LIMIT = 80;

// 最后一个非空行（去掉收尾的标点装饰）以问号结束，视为在等用户回答。
export function endsWithQuestion(text) {
  if (typeof text !== "string") return false;
  const line = text.trimEnd().split("\n").at(-1).replace(/[\s*_`'"’”」』)）\]】~～。.!！:：]+$/u, "");
  return /[?？]$/u.test(line);
}

// 取第一行有内容的文字，去掉 Markdown 记号并截短。
export function firstLine(text, limit = LINE_LIMIT) {
  if (typeof text !== "string") return null;
  const line = text.split("\n").map((item) => item.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[`*_#>]+/g, "").replace(/^\s*[-•]\s*/, "").trim()).find(Boolean);
  if (!line) return null;
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}
