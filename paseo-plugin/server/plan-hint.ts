// 「长任务先列计划」：Codex 注入版改写 ~/.codex/AGENTS.md 与 config.toml；在 Paseo 里改成
// agent.open.before 只对本次打开追加一段系统提示，不碰任何全局文件，关掉开关即不再追加。
// Paseo 自己在输入框上方显示 agent 的 Tasks（计划工具），所以这里只要求用计划工具同步进度。

export const PLAN_HINT_MARKER = "<!-- agent-companion:plan-hint (paseo) -->";

export const PLAN_HINT_PROMPT = [
  PLAN_HINT_MARKER,
  "## 任务计划",
  "- 预计要 3 步以上或超过 5 分钟的任务，动手前先用你的计划 / 待办工具（如 update_plan、TodoWrite）列出完整计划：每步一句话，按执行顺序排列。",
  "- 每一步开始和完成时更新计划，同一时间只保留一个进行中的步骤；计划改变时同步调整，措辞保持稳定。",
  "- 只在实际完成后标记完成，不把计划进度当作验证通过；简单问答、一两步就能完成的任务不用列计划。",
].join("\n");

export interface OpenRequestLike {
  purpose: "interactive" | "history";
  background: boolean;
  appendSystemPrompt?: string[];
}

/** 返回追加了计划提示的新请求；不需要改动时返回 undefined（保持原请求）。 */
export function withPlanHint<Request extends OpenRequestLike>(request: Request, enabled: boolean): Request | undefined {
  if (!enabled || request.background || request.purpose !== "interactive") return undefined;
  const existing = request.appendSystemPrompt ?? [];
  if (existing.some((text) => text.includes(PLAN_HINT_MARKER))) return undefined;
  return { ...request, appendSystemPrompt: [...existing, PLAN_HINT_PROMPT] };
}
