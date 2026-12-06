// 任务视图的纯逻辑：只读 Paseo 的 agent / workspace 快照，不解析任何 rollout 或数据库。
// 不依赖 React 与 SDK 运行时，可以直接在 Node 里测试。

export type TaskGroupKey = "pending" | "running" | "failed" | "done" | "other";
export const TASK_GROUP_ORDER: readonly TaskGroupKey[] = ["pending", "running", "failed", "done", "other"];

/** 插件写在 agent metadata 上的键（Paseo 自己不读）。 */
export const PIN_KEY = "agent-companion.pinnedAt";
export const HANDLED_KEY = "agent-companion.handledAt";

export interface TaskAgentLike {
  readonly id: string;
  readonly status: "initializing" | "idle" | "running" | "error" | "closed";
  readonly requiresAttention: boolean;
  readonly attentionReason: "finished" | "error" | "permission" | null;
  readonly background: boolean;
  readonly lastActivityAt: string;
  /** 创建时间：分组内的稳定顺序（lastActivityAt 就是 updatedAt，点开 Agent 清掉「需要关注」也会刷新它）。 */
  readonly createdAt?: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface TaskWorkspaceLike {
  readonly indicator: "needs_input" | "failed" | "running" | "attention" | "done";
}

function timeOf(value: unknown): number {
  if (typeof value !== "string") return Number.NaN;
  return Date.parse(value);
}

export function isPinned(agent: Pick<TaskAgentLike, "metadata">): boolean {
  return typeof agent.metadata[PIN_KEY] === "string";
}

/** 「标记已处理」之后又有新动静的 agent 重新出现在原分组里。 */
export function isHandled(agent: Pick<TaskAgentLike, "metadata" | "lastActivityAt">): boolean {
  const handled = timeOf(agent.metadata[HANDLED_KEY]);
  if (!Number.isFinite(handled)) return false;
  const activity = timeOf(agent.lastActivityAt);
  return !Number.isFinite(activity) || handled >= activity;
}

/** 后台 helper agent 在 Paseo 里不出现在列表和提醒中，任务视图也不显示。 */
export function isTaskAgent(agent: Pick<TaskAgentLike, "background">): boolean {
  return !agent.background;
}

export function taskGroup(agent: TaskAgentLike): TaskGroupKey {
  if (agent.requiresAttention && agent.attentionReason === "permission") return "pending";
  if (agent.status === "running" || agent.status === "initializing") return "running";
  if (agent.status === "error" || (agent.requiresAttention && agent.attentionReason === "error")) {
    return isHandled(agent) ? "other" : "failed";
  }
  if (agent.status === "closed" || isHandled(agent)) return "other";
  return "done";
}

export function groupRank(key: TaskGroupKey): number {
  return TASK_GROUP_ORDER.indexOf(key);
}

/**
 * 排序：分组顺序 → 置顶 → 新建的在前。useAgents 按这个顺序首次出现的分组排列分组。
 * 组内不按 lastActivityAt：插件快照里它等于 updatedAt，用户点开一个刚完成的 Agent（Paseo 清掉 requiresAttention /
 * attentionTimestamp）、写 metadata 都会刷新它，任务会在眼前跳到最上面。「完成」分组也不看 requiresAttention /
 * attentionReason: finished，点开一个刚完成的任务不换组、不换位置。
 */
export function compareTasks(left: TaskAgentLike, right: TaskAgentLike): number {
  const rank = groupRank(taskGroup(left)) - groupRank(taskGroup(right));
  if (rank !== 0) return rank;
  const pinned = Number(isPinned(right)) - Number(isPinned(left));
  if (pinned !== 0) return pinned;
  const created = (timeOf(right.createdAt) || 0) - (timeOf(left.createdAt) || 0);
  if (created !== 0) return created;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/** 轮转：从上次选中的下一个开始；上次的不在列表里时从头开始。keyOf 默认用 id（跨 host 时传 ref.key）。 */
export function nextInRotation<Item extends { readonly id: string }>(
  items: readonly Item[],
  lastKey: string | null,
  keyOf: (item: Item) => string = (item) => item.id,
): Item | null {
  if (items.length === 0) return null;
  const index = lastKey ? items.findIndex((item) => keyOf(item) === lastKey) : -1;
  return items[(index + 1) % items.length] ?? items[0];
}

export interface JumpInput<Ref extends { readonly id: string; readonly key: string }> {
  /** 本次命令的 nonce；与 handledNonce 相同说明已经处理过。 */
  readonly nonce: string;
  readonly handledNonce: string | null;
  readonly navigationAvailable: boolean;
  /** 设置还在读取时为 null。 */
  readonly tasksEnabled: boolean | null;
  /** 设置文件内容无效（SDK 的 invalid 状态）：单独提示，不当作「还在读取」一直等。 */
  readonly settingsInvalid?: boolean;
  readonly pending: readonly Ref[];
  readonly lastKey: string | null;
  /** 从收到这个 nonce 起过了多久；列表在冷启动、重连时可能晚到。 */
  readonly elapsedMs: number;
  readonly graceMs: number;
  /**
   * 宽限期后先显示「暂无待处理」，但在这个时长内本次命令仍未结束：慢连接下晚到的快照里有待处理 Agent 时照样跳转。
   * 缺省等于 graceMs（不额外等待）。
   */
  readonly lateMs?: number;
}

export type JumpDecision<Ref> =
  | { readonly action: "idle" }
  /** retryAfterMs：多久后需要再判断一次（宽限期到点）；null 表示等数据到达即可，不需要定时器。 */
  | { readonly action: "wait"; readonly retryAfterMs: number | null }
  | { readonly action: "unsupported" }
  | { readonly action: "disabled" }
  | { readonly action: "invalid" }
  /** final=false：先显示「暂无待处理」，本次命令仍可被晚到的快照触发跳转。 */
  | { readonly action: "none"; readonly final: boolean }
  | { readonly action: "jump"; readonly target: Ref };

/**
 * 「跳到下一个待处理」这一次该做什么。只有 jump（导航成功）、final 的 none、disabled、invalid、unsupported
 * 才算处理完这个 nonce；wait 时等列表或设置到达再判断。
 */
export function decideJump<Ref extends { readonly id: string; readonly key: string }>(input: JumpInput<Ref>): JumpDecision<Ref> {
  if (input.handledNonce === input.nonce) return { action: "idle" };
  if (!input.navigationAvailable) return { action: "unsupported" };
  if (input.settingsInvalid) return { action: "invalid" };
  if (input.tasksEnabled === null) return { action: "wait", retryAfterMs: null };
  if (!input.tasksEnabled) return { action: "disabled" };
  const lateMs = Math.max(input.graceMs, input.lateMs ?? input.graceMs);
  const target = nextInRotation(input.pending, input.lastKey, (ref) => ref.key);
  if (target) return input.elapsedMs < lateMs ? { action: "jump", target } : { action: "none", final: true };
  if (input.elapsedMs < input.graceMs) return { action: "wait", retryAfterMs: input.graceMs - input.elapsedMs };
  return { action: "none", final: input.elapsedMs >= lateMs };
}

export function isPendingAgent(agent: TaskAgentLike): boolean {
  return isTaskAgent(agent) && taskGroup(agent) === "pending";
}

/** 「跳到下一个待处理」：在待处理的 agent 里按看板顺序从上次跳转的下一个开始轮转。 */
export function nextPendingAgent<Agent extends TaskAgentLike>(agents: readonly Agent[], lastJumpedId: string | null): Agent | null {
  return nextInRotation(agents.filter(isPendingAgent).sort(compareTasks), lastJumpedId);
}

export type BadgeKind = "permission" | "needsInput" | "failed";

export interface BadgeCounts {
  /** 等你审批 / 回答的 Agent 数。 */
  readonly permission: number;
  /** 出错且没有标记已处理的 Agent 数。 */
  readonly failed: number;
  readonly indicator: TaskWorkspaceLike["indicator"] | null;
}

/** 工作区行徽标：只在有值得说的状态时返回；完成 / 空闲不出徽标。 */
export function badgesFromCounts(counts: BadgeCounts): BadgeKind[] {
  const badges: BadgeKind[] = [];
  if (counts.permission > 0) badges.push("permission");
  else if (counts.indicator === "needs_input") badges.push("needsInput");
  if (counts.failed > 0 || counts.indicator === "failed") badges.push("failed");
  return badges;
}

export function isPermissionAgent(agent: TaskAgentLike): boolean {
  return isTaskAgent(agent) && agent.requiresAttention && agent.attentionReason === "permission";
}

export function isFailedAgent(agent: TaskAgentLike): boolean {
  return isTaskAgent(agent) && taskGroup(agent) === "failed";
}

export function workspaceBadges(workspace: TaskWorkspaceLike | null, agents: readonly TaskAgentLike[]): BadgeKind[] {
  return badgesFromCounts({
    permission: agents.filter(isPermissionAgent).length,
    failed: agents.filter(isFailedAgent).length,
    indicator: workspace?.indicator ?? null,
  });
}
