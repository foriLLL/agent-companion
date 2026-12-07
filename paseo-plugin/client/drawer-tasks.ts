// 全局抽屉里原版任务看板卡片（cards/tasks/renderer.mjs）的数据源：把 Paseo 的实时 Agent 快照换成
// 卡片后台的看板格式（list / watch / remove / restore / rename / recolor …），卡片界面原样复用。
// 纯逻辑，不碰 DOM：只用插件客户端的 paseo.agents（订阅 + setMetadata）、composers 与 openScreen。
//
// - 只列前台 Agent：后台 helper、内部 Agent、已归档的不显示；
// - 状态：待审批 / 提问 → asking，进行中 → running，失败 → interrupted，完成 → idle（有未读结果时 unread），关闭 → stopped；
// - 两种习惯（插件设置 tasksAutoAdd）：默认「自动显示活跃会话」——所有前台 Agent 自动上看板，点 ✓ 写 HANDLED_KEY 移出，
//   之后有新动静（新消息、新的审批或结果）又回到看板；关掉后是「手动精选」——只列点「+ 加入看板」加入（ADDED_KEY）的会话，
//   直到点 ✓ 移出。两种模式下，当前打开的会话不在看板里时，原版卡片顶栏都会出现「+ 加入看板」；
// - 置顶（PIN_KEY）排在同档最前；其余按「加入看板」的先后稳定排列（boardTasks / boardOrderKey），点开、看过一个任务
//   （Paseo 清掉 requiresAttention / attentionTimestamp）不改变位置；改名、换颜色也写在 agent metadata 上，多端同步；
// - threads.current()：插件 API 只给 composers({ focused: true })（不带 agentId），按同一时刻 composers({ agentId }) 返回的
//   是同一个对象认出当前会话；路由 / 焦点信号（web.ts 提供）与低频轮询触发重新识别，变化时通知卡片；
// - 点任务优先 composers({ agentId }).focus() 切换左边对话（不收起抽屉、不中断播放、不清空侧栏筛选），兜底才打开跳转页；
// - 悬停任务的 Trace（rpc("trace")）：按需订阅那一个 Agent 的 timeline（client/trace-feed.ts），浮层关了稍后退订，dispose 全部退订；
// - subscribeBoard：看板内容（签名）变化时通知，侧栏工作区行的任务色条与抽屉看板读同一份 board()。
import { HANDLED_KEY, PIN_KEY } from "./tasks-model.ts";
import type { TraceAgentLike } from "./timeline-trace.ts";
import { createTraceFeeds, type TimelineHandleLike, type TraceFeeds } from "./trace-feed.ts";

export const TASK_NAME_KEY = "agent-companion.taskName";
export const TASK_COLOR_KEY = "agent-companion.taskColor";
/** 「+ 加入看板」显式加入的时间（手动精选模式只列这些；自动模式下加入同时清掉 HANDLED_KEY）。 */
export const ADDED_KEY = "agent-companion.boardAddedAt";
/** 与 Codex / Antigravity 适配器的看板颜色一致（下标即 metadata 里存的颜色）。 */
export const TASK_COLORS: readonly string[] = ["#3fb37f", "#3b8ff0", "#f08a36", "#ee6b8f", "#a07ae8", "#1fb0bc", "#e6b422", "#3f3ca8"];
/** 看板最多列这么多个；需要你处理的、进行中的、有未读结果的总是列出，其余按看板顺序（新加入的在前）截断。 */
export const BOARD_LIMIT = 40;
const PAGE_SIZE = 200;
const LIST_READY_WAIT_MS = 3_000;
/** 当前会话的兜底轮询间隔（路由 / 焦点信号之外，例如键盘切标签）。 */
export const CURRENT_POLL_MS = 1_500;

export interface PermissionLike {
  readonly kind?: string;
  readonly name?: string;
  readonly title?: string;
  readonly description?: string;
}

/** Paseo 的 Agent 快照（paseo.agents.list / agent_update 里的 agent）里用到的字段。 */
export interface RawAgent {
  readonly id: string;
  readonly title?: string | null;
  readonly status?: string;
  readonly requiresAttention?: boolean;
  readonly attentionReason?: string | null;
  readonly attentionTimestamp?: string | null;
  readonly archivedAt?: string | null;
  readonly background?: boolean;
  readonly internal?: boolean;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly lastUserMessageAt?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly cwd?: string | null;
  readonly pendingPermissions?: readonly PermissionLike[] | null;
  readonly lastError?: string | null;
  readonly workspaceId?: string | null;
  readonly model?: string | null;
  readonly parentAgentId?: string | null;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly backgroundWork?: { readonly count?: number } | null;
  readonly activeTurn?: TraceAgentLike["activeTurn"];
  readonly lastUsage?: TraceAgentLike["lastUsage"];
  readonly runtimeInfo?: TraceAgentLike["runtimeInfo"];
}

/** Paseo 派发子 Agent 时写在 labels 上的父 Agent id 键。 */
export const PARENT_AGENT_LABEL = "paseo.parent-agent-id";
const MAX_ANCESTOR_DEPTH = 16;

/** 取父 Agent id：优先读顶层 parentAgentId，再读 labels["paseo.parent-agent-id"]。 */
export function parentAgentIdOf(agent: Pick<RawAgent, "parentAgentId" | "labels">): string | null {
  if (typeof agent.parentAgentId === "string" && agent.parentAgentId) return agent.parentAgentId;
  const labeled = agent.labels?.[PARENT_AGENT_LABEL];
  return typeof labeled === "string" && labeled ? labeled : null;
}

function backgroundWorkCount(agent: Pick<RawAgent, "backgroundWork">): number {
  const count = agent.backgroundWork?.count;
  return typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

export type BoardStatus = "asking" | "interrupted" | "running" | "idle" | "stopped";

export interface BoardTask {
  readonly threadId: string;
  readonly aliases: readonly string[];
  readonly status: BoardStatus;
  readonly unread: boolean;
  readonly turnAt: number | null;
  readonly updatedAt: number | null;
  readonly name: string;
  readonly suggestedName: string | null;
  readonly customName: string | null;
  readonly summary: string;
  readonly projectId: string | null;
  readonly color: number;
  readonly plan: null;
  readonly activity: string | null;
  readonly pinned: boolean;
  /** Agent 所在的工作区（侧栏工作区行的任务色条按它归组；原版卡片不读）。 */
  readonly workspaceId: string | null;
}

export interface Board {
  readonly tasks: readonly BoardTask[];
  readonly revision: number;
  readonly sig: string;
}

/** 写成别名，避免小写泛型参数被客户端 DOM 审计当成标签。 */
type Outcome = unknown;
type Done = boolean;
type AgentId = string;

function time(value: unknown): number {
  return typeof value === "string" ? Date.parse(value) : Number.NaN;
}

/**
 * 最近一次「有动静」：用户发消息、Agent 需要你处理或给出结果。不用 updatedAt——写 metadata 也会刷新它，
 * 标记已处理后会立即又冒出来。
 */
export function lastActivity(agent: RawAgent): number {
  const values = [time(agent.lastUserMessageAt), time(agent.attentionTimestamp), time(agent.createdAt)].filter(Number.isFinite);
  return values.length ? Math.max(...values) : 0;
}

export function isBoardAgent(agent: RawAgent): boolean {
  return !agent.background && !agent.internal && !agent.archivedAt;
}

/**
 * 看板里的稳定位置：点「+ 加入看板」的时间（ADDED_KEY），没点过就是 Agent 的创建时间。
 * 不用 lastActivity：其中的 attentionTimestamp 在用户点开 Agent 时会被 Paseo 清空，任务会在眼前往下掉；
 * 也不用 updatedAt / lastActivityAt（写 metadata、清掉「需要关注」都会刷新）。
 */
export function boardOrderKey(agent: RawAgent): number {
  const added = time(agent.metadata?.[ADDED_KEY]);
  if (Number.isFinite(added)) return added;
  const created = time(agent.createdAt);
  return Number.isFinite(created) ? created : 0;
}

/** 「完成，移出看板」之后没有新动静。 */
export function isHandledAgent(agent: RawAgent): boolean {
  const handled = time(agent.metadata?.[HANDLED_KEY]);
  return Number.isFinite(handled) && handled >= lastActivity(agent);
}

/** 点过「+ 加入看板」，且之后没有再点 ✓ 移出。 */
export function isAddedAgent(agent: RawAgent): boolean {
  const added = time(agent.metadata?.[ADDED_KEY]);
  if (!Number.isFinite(added)) return false;
  const handled = time(agent.metadata?.[HANDLED_KEY]);
  return !Number.isFinite(handled) || handled < added;
}

/**
 * 是否列在看板上。autoAdd（默认）：未移出（或移出后又有新动静）的前台 Agent；
 * 手动精选：只有点「+ 加入看板」加入、还没移出的。
 */
export function isOnBoard(agent: RawAgent, autoAdd = true): boolean {
  if (!isBoardAgent(agent)) return false;
  return autoAdd ? !isHandledAgent(agent) || isAddedAgent(agent) : isAddedAgent(agent);
}

export function taskStatus(agent: RawAgent): { status: BoardStatus; unread: boolean } {
  const permission = (agent.requiresAttention && agent.attentionReason === "permission") || (agent.pendingPermissions?.length ?? 0) > 0;
  if (permission) return { status: "asking", unread: true };
  if (agent.status === "running" || agent.status === "initializing") return { status: "running", unread: false };
  if (agent.status === "error" || agent.attentionReason === "error") return { status: "interrupted", unread: Boolean(agent.requiresAttention) };
  const finished = Boolean(agent.requiresAttention) && agent.attentionReason === "finished";
  if (agent.status === "closed" && !finished) return { status: "stopped", unread: false };
  return { status: "idle", unread: finished };
}

/** 任务显示名称：优先读 metadata 里的自定义重命名（TASK_NAME_KEY），没有再回退到原始 agent.title。 */
export function taskDisplayName(agent: { readonly title?: string | null; readonly metadata?: Readonly<Record<string, unknown>> | null }): string | null {
  const custom = agent.metadata?.[TASK_NAME_KEY];
  if (typeof custom === "string" && custom.trim()) return custom.trim();
  if (typeof agent.title === "string" && agent.title.trim()) return agent.title.trim();
  return null;
}

/** 工作区路径 → 末尾目录名，作副标题兜底。 */
export function projectBasename(projectId: string | null | undefined): string | null {
  if (typeof projectId !== "string" || !projectId) return null;
  return projectId.split(/[\\/]/).filter(Boolean).at(-1) ?? null;
}

/** 看板显示档位：与 cards/tasks/renderer.mjs 的 rankOf 完全一致（需要处理 → 进行中 → 已回复/已停止，不看 unread）。 */
export function boardTaskRank(task: Pick<BoardTask, "status">): number {
  if (task.status === "asking" || task.status === "interrupted") return 0;
  if (task.status === "running") return 1;
  if (task.status === "idle" || task.status === "stopped") return 2;
  return 3;
}

/** 按看板显示档位稳定排序（与桌面端抽屉看板一致），同档保持 boardTasks 的置顶 / 加入顺序。 */
export function boardDisplayTasks(tasks: readonly BoardTask[]): BoardTask[] {
  return tasks
    .map((task, index) => ({ task, index }))
    .sort((left, right) => boardTaskRank(left.task) - boardTaskRank(right.task) || left.index - right.index)
    .map(({ task }) => task);
}

/** 任务颜色（TASK_COLORS 的下标）：metadata 里存的颜色，没存过按 id 哈希。看板、侧栏色条、任务视图共用。 */
export function taskColorIndex(agent: { readonly id: string; readonly metadata?: Readonly<Record<string, unknown>> | null }): number {
  const stored = agent.metadata?.[TASK_COLOR_KEY];
  if (typeof stored === "number" && Number.isInteger(stored) && stored >= 0 && stored < TASK_COLORS.length) return stored;
  let hash = 0;
  for (const char of agent.id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % TASK_COLORS.length;
}

function summaryOf(agent: RawAgent, status: BoardStatus, locale: string): string {
  const en = locale.toLowerCase().startsWith("en");
  if (status === "asking") {
    const request = agent.pendingPermissions?.[0];
    const subject = (request?.title || request?.description || request?.name || "").trim();
    if (!subject) return "";
    if (request?.kind === "question") return en ? `Question: ${subject}` : `在等你回答：${subject}`;
    return en ? `Approval: ${subject}` : `等你审批：${subject}`;
  }
  if (status === "interrupted" && typeof agent.lastError === "string") return agent.lastError.replace(/\s+/g, " ").trim().slice(0, 160);
  return "";
}

function subagentAskingSummary(children: readonly RawAgent[], locale: string): string {
  const en = locale.toLowerCase().startsWith("en");
  if (children.length > 1) return en ? `${children.length} subagents need you` : `${children.length} 个子任务等你处理`;
  const child = children[0];
  const request = child.pendingPermissions?.[0];
  const subject = (request?.title || request?.description || request?.name || "").trim();
  if (subject) {
    if (request?.kind === "question") return en ? `Subagent question: ${subject}` : `子任务等你回答：${subject}`;
    return en ? `Subagent approval: ${subject}` : `子任务等你审批：${subject}`;
  }
  const name = taskDisplayName(child);
  if (name) return en ? `Subagent needs you: ${name}` : `子任务等你处理：${name}`;
  return en ? "Subagent needs your attention" : "子任务等你处理";
}

function subagentRunningActivity(children: readonly RawAgent[], locale: string): string {
  const en = locale.toLowerCase().startsWith("en");
  if (children.length > 1) return en ? `${children.length} subagents running` : `${children.length} 个子任务运行中`;
  const name = taskDisplayName(children[0]);
  if (name) return en ? `Subagent running · ${name}` : `子任务运行中 · ${name}`;
  return en ? "1 subagent running" : "1 个子任务运行中";
}

function backgroundWorkActivity(count: number, locale: string): string {
  const en = locale.toLowerCase().startsWith("en");
  return en ? `${count} background task${count > 1 ? "s" : ""} running` : `${count} 个后台任务运行中`;
}

/** 按 parentAgentId / labels["paseo.parent-agent-id"] 把所有未归档的后代子 Agent 归到每个祖先节点下（支持多层嵌套与防环）。 */
function groupDescendantsByAncestor(all: readonly RawAgent[]): Map<AgentId, RawAgent[]> {
  const byId = new Map<AgentId, RawAgent>();
  for (const agent of all) byId.set(agent.id, agent);
  const grouped = new Map<AgentId, RawAgent[]>();
  for (const agent of all) {
    if (agent.archivedAt) continue;
    let parentId = parentAgentIdOf(agent);
    if (!parentId) continue;
    const seen = new Set<AgentId>([agent.id]);
    for (let depth = 0; parentId && depth < MAX_ANCESTOR_DEPTH && !seen.has(parentId); depth += 1) {
      seen.add(parentId);
      let list = grouped.get(parentId);
      if (!list) {
        list = [];
        grouped.set(parentId, list);
      }
      list.push(agent);
      const parent = byId.get(parentId);
      parentId = parent ? parentAgentIdOf(parent) : null;
    }
  }
  return grouped;
}

/**
 * 看板任务：过滤、映射、排序并截断。顺序只取决于置顶与加入看板的先后（新加入的在前，见 boardOrderKey），
 * 不取决于未读、需要关注这类点开就会变的状态。卡片自己再按状态分档（需要处理 → 进行中 → 已回复），同档保持这里的顺序。
 * 子 Agent 聚合：父任务本身 idle 但派发了运行中 / 待审批的子 Agent（或后台命令）时，看板保持进行中 / 待确认，
 * 并在第二行显示子任务状态。
 */
export function boardTasks(agents: Iterable<RawAgent>, locale = "zh-CN", autoAdd = true): BoardTask[] {
  const all = [...agents];
  const descendantsByAncestor = groupDescendantsByAncestor(all);
  const tasks: (BoardTask & { order: number; pinnedAt: number; added: boolean })[] = [];
  for (const agent of all) {
    if (!isOnBoard(agent, autoAdd)) continue;
    const own = taskStatus(agent);
    let status = own.status;
    let unread = own.unread;
    let summary = summaryOf(agent, own.status, locale);
    let activity: string | null = null;
    const descendants = descendantsByAncestor.get(agent.id) ?? [];
    if (own.status !== "asking" && own.status !== "interrupted") {
      const askingChildren = descendants.filter((child) => taskStatus(child).status === "asking");
      if (askingChildren.length > 0) {
        status = "asking";
        unread = true;
        summary = subagentAskingSummary(askingChildren, locale);
      } else {
        const runningChildren = descendants.filter((child) => taskStatus(child).status === "running");
        const bgCount = backgroundWorkCount(agent) + descendants.reduce((sum, child) => sum + backgroundWorkCount(child), 0);
        if (runningChildren.length > 0) {
          status = "running";
          unread = false;
          activity = subagentRunningActivity(runningChildren, locale);
        } else if (own.status !== "running" && bgCount > 0) {
          status = "running";
          unread = false;
          activity = backgroundWorkActivity(bgCount, locale);
        }
      }
    }
    const title = typeof agent.title === "string" && agent.title.trim() ? agent.title.trim() : null;
    const customName = agent.metadata?.[TASK_NAME_KEY];
    const turnActivity = lastActivity(agent);
    const updated = time(agent.updatedAt);
    const pinnedAt = time(agent.metadata?.[PIN_KEY]);
    tasks.push({
      threadId: agent.id,
      aliases: [],
      status,
      unread,
      turnAt: turnActivity || null,
      updatedAt: Number.isFinite(updated) ? updated : turnActivity || null,
      name: title ?? `Agent ${agent.id.slice(0, 8)}`,
      suggestedName: title,
      customName: typeof customName === "string" && customName.trim() ? customName.trim() : null,
      summary,
      projectId: typeof agent.cwd === "string" && agent.cwd ? agent.cwd : null,
      color: taskColorIndex(agent),
      plan: null,
      activity,
      pinned: Number.isFinite(pinnedAt),
      workspaceId: typeof agent.workspaceId === "string" && agent.workspaceId ? agent.workspaceId : null,
      order: boardOrderKey(agent),
      pinnedAt: Number.isFinite(pinnedAt) ? pinnedAt : 0,
      added: isAddedAgent(agent),
    });
  }
  tasks.sort((left, right) =>
    Number(right.pinned) - Number(left.pinned)
    || right.pinnedAt - left.pinnedAt
    || right.order - left.order
    || (left.threadId < right.threadId ? -1 : 1));
  // 你亲手加入的也总是列出，不被「最近活动」截断。
  const important = (task: (typeof tasks)[number]) =>
    task.status === "asking" || task.status === "interrupted" || task.status === "running" || task.unread || task.pinned || task.added;
  let rest = Math.max(0, BOARD_LIMIT - tasks.filter(important).length);
  return tasks
    .filter((task) => important(task) || rest-- > 0)
    .map(({ order: _order, pinnedAt: _pinnedAt, added: _added, ...task }) => task);
}

export function boardSignature(tasks: readonly BoardTask[]): string {
  return JSON.stringify(tasks.map((task) => [task.threadId, task.status, task.unread, task.turnAt, task.name, task.customName, task.summary, task.activity, task.color, task.pinned, task.workspaceId]));
}

/** createPaseoTaskSource 用到的那部分插件客户端（测试里用假的）。 */
export interface TaskSourceClient {
  readonly paseo: {
    readonly agents: {
      list(options: { subscribe?: {}; page?: { limit: number; cursor?: string } }): Promise<AgentPageLike & {
        subscription?: { release(): unknown; subscribe?(observer: { snapshot(page: AgentPageLike): void; update(message: unknown): void }): () => void } | null;
      }>;
      subscribe(handler: (update: AgentUpdateLike) => void): () => void;
      /** timeline：Trace 用（refetch + subscribe）；没有时悬停 Trace 报不可用。 */
      ref(agentId: string): { setMetadata(patch: Record<string, string | number | null>): Promise<Outcome>; readonly timeline?: TimelineHandleLike["timeline"] };
    };
  };
  /** { focused: true } 是当前聚焦的会话（Paseo 0.18.2+；返回的 composer 不带 agentId）；移动端纯展示时可省略。 */
  composers?(selector: { agentId: string } | { focused: true }): readonly { focus(): Promise<Outcome> }[];
  openScreen?(input: { screenId: string; params?: Record<string, string> }): void;
}

interface AgentPageLike {
  readonly entries: readonly unknown[];
  readonly pageInfo?: { readonly nextCursor?: string | null } | null;
}

type AgentUpdateLike = { kind: "upsert"; agent: RawAgent } | { kind: "remove"; agentId: string } | { kind: string };

export interface TaskSourceOptions {
  locale?: string;
  /** 兜底跳转页（JumpScreen）：带 agentId 时直接打开这个 Agent。 */
  jumpScreenId?: string;
  onError?(error: unknown): void;
  /** 只供测试缩短等待。 */
  listReadyWaitMs?: number;
  /** 读取失败后的重试退避基数（毫秒，指数增长，上限 RETRY_MAX_MS）；只供测试缩短。 */
  retryBaseMs?: number;
  /** 插件设置 tasksAutoAdd：true（默认）自动列出活跃会话；false 只列手动加入的。之后用 setAutoAdd 更新。 */
  autoAdd?: boolean;
  /**
   * 「当前会话可能变了」的信号（web.ts 用路由变化、点击、按键、窗口获得焦点实现）；返回取消函数。
   * 没给时只靠轮询与看板自身的变化。
   */
  focusSignals?(listener: () => void): () => void;
  /** 当前会话的兜底轮询间隔；0 关闭轮询（只供测试）。 */
  currentPollMs?: number;
  /** 只供测试：Trace 订阅的退订宽限、唤醒节流与时钟。 */
  traceLingerMs?: number;
  traceThrottleMs?: number;
  now?(): number;
}

/** 定时器句柄类型（写成别名：client/ 的 DOM 审计会把小写泛型参数当成 HTML 标签）。 */
type SetTimeoutFn = typeof setTimeout;
/** 首份快照 / 重连快照读取失败后的重试退避上限。 */
export const RETRY_MAX_MS = 30_000;

export interface TaskThreads {
  readonly colors: readonly string[];
  /** 任务行提供置顶 / 取消置顶（原版任务卡片的可选能力，经 rpc("pin") 写 PIN_KEY）。 */
  readonly pinnable: true;
  readonly titleFallback: false;
  /** 有会话 Trace：任务行悬停弹出 Trace 浮层（rpc("trace") 按需订阅 Agent timeline）。 */
  readonly trace: true;
  /** 当前在左边打开的会话（前台、未归档的 Agent）；没有时为 null。原版卡片据此显示「+ 加入看板」。 */
  current(): CurrentThread | null;
  title(id: string): string | null;
  has(id: string): boolean;
  projectLabel(projectId: string): string | null;
  reveal(id: string): Promise<{ ok: boolean }>;
  setMarks(): void;
  setRowAction(): void;
  subscribe(listener: () => void): () => void;
}

export interface CurrentThread {
  readonly id: string;
  readonly title: string | null;
  readonly projectId: string | null;
}

export interface PaseoTaskSource {
  rpc(method: string, params?: unknown, options?: { signal?: AbortSignal }): Promise<Outcome>;
  readonly threads: TaskThreads;
  /** 「去处理」：先切到这个 Agent 的对话，切不过去时打开跳转页。返回是否已处理。 */
  focusAgent(agentId: string): Promise<Done>;
  board(): Board;
  /** 插件设置 tasksAutoAdd 变化：立即按新模式重算看板。 */
  setAutoAdd(autoAdd: boolean): void;
  /** 重新识别当前会话；变了就通知卡片。 */
  refreshCurrent(): void;
  /** 看板内容（签名）变化时通知；返回取消函数。不触发当前会话轮询。 */
  subscribeBoard(listener: () => void): () => void;
  /** 当前挂着的 timeline 订阅数（诊断与测试）。 */
  traceSubscriptions(): number;
  dispose(): void;
}

function entryAgent(entry: unknown): RawAgent | null {
  if (!entry || typeof entry !== "object") return null;
  const value = "agent" in entry ? (entry as { agent: unknown }).agent : entry;
  return value && typeof value === "object" && typeof (value as RawAgent).id === "string" ? (value as RawAgent) : null;
}

function rpcError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * 「去处理」/ 点任务：先切到这个 Agent 的对话（composers().focus()，不收起抽屉、不打断播放），
 * 切不过去时打开跳转页（带 agentId）。不依赖任务订阅，提醒里也能直接用。返回是否已处理。
 */
export async function focusPaseoAgent(
  client: Pick<TaskSourceClient, "composers" | "openScreen">,
  agentId: string,
  options: { jumpScreenId?: string; onError?(error: unknown): void } = {},
): Promise<Done> {
  const report = (error: unknown) => {
    try {
      options.onError?.(error);
    } catch {
      // 上报失败不影响跳转。
    }
  };
  try {
    const composer = client.composers?.({ agentId })[0];
    if (composer) {
      await composer.focus();
      return true;
    }
  } catch (error) {
    report(error);
  }
  if (!options.jumpScreenId || !client.openScreen) return false;
  try {
    client.openScreen({ screenId: options.jumpScreenId, params: { agentId, nonce: String(Date.now()) } });
    return true;
  } catch (error) {
    report(error);
    return false;
  }
}

export function createPaseoTaskSource(client: TaskSourceClient, options: TaskSourceOptions = {}): PaseoTaskSource {
  const locale = options.locale ?? "zh-CN";
  const report = (error: unknown) => {
    try {
      options.onError?.(error);
    } catch {
      // 上报失败不影响看板。
    }
  };
  const agents = new Map<string, RawAgent>();
  let autoAdd = options.autoAdd !== false;
  let board: Board = { tasks: [], revision: 0, sig: boardSignature([]) };
  let ready = false;
  let stopped = false;
  const waiters = new Set<() => void>();
  const listeners = new Set<() => void>();
  const boardListeners = new Set<() => void>();
  const readyWaiters = new Set<() => void>();
  const traces: TraceFeeds = createTraceFeeds({
    ref: (agentId) => {
      const timeline = client.paseo.agents.ref(agentId).timeline;
      if (!timeline) throw rpcError("TRACE_UNAVAILABLE", locale.toLowerCase().startsWith("en") ? "This Paseo version has no agent timeline." : "当前 Paseo 不支持读取会话记录");
      return { timeline };
    },
    agent: (agentId) => agents.get(agentId) ?? null,
    locale: locale.toLowerCase().startsWith("en") ? "en" : "zh-CN",
    onError: report,
    lingerMs: options.traceLingerMs,
    throttleMs: options.traceThrottleMs,
    now: options.now,
  });

  // 当前会话：插件 API 的 composers({ focused: true }) 不带 agentId；同一时刻 composers({ agentId }) 对同一个会话
  // 返回同一个对象（Paseo 按会话状态缓存），据此认出是哪个 Agent。先比上一次认出的，变了才逐个比。
  let currentId: string | null = null;
  const composerOf = (selector: { agentId: string } | { focused: true }) => {
    try {
      return client.composers?.(selector)[0] ?? null;
    } catch {
      return null;
    }
  };
  // 轮询时聚焦的还是同一个 composer、Agent 列表也没变，就沿用上次的结果，不再逐个比对。
  let agentsVersion = 0;
  let memo: { focused: object; version: number; id: string | null } | null = null;
  const resolveCurrent = (): string | null => {
    const focused = composerOf({ focused: true });
    if (!focused) return null;
    if (memo && memo.focused === focused && memo.version === agentsVersion) return memo.id;
    // 以后的宿主若直接带上 agentId，就不必逐个比对。
    const direct = (focused as { agentId?: unknown }).agentId;
    let id: string | null = null;
    if (typeof direct === "string" && direct) id = agents.has(direct) ? direct : null;
    else {
      const same = (candidate: string) => composerOf({ agentId: candidate }) === focused;
      if (currentId && agents.has(currentId) && same(currentId)) id = currentId;
      else {
        for (const [candidate, agent] of agents) {
          if (candidate !== currentId && isBoardAgent(agent) && same(candidate)) {
            id = candidate;
            break;
          }
        }
      }
    }
    memo = { focused, version: agentsVersion, id };
    return id;
  };
  /** 重新识别当前会话，返回是否变了。 */
  const updateCurrent = (): boolean => {
    const next = stopped ? null : resolveCurrent();
    if (next === currentId) return false;
    currentId = next;
    return true;
  };
  const notify = () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        report(error);
      }
    }
  };

  const notifyBoard = () => {
    for (const listener of [...boardListeners]) {
      try {
        listener();
      } catch (error) {
        report(error);
      }
    }
  };

  const recompute = () => {
    agentsVersion += 1;
    const tasks = boardTasks(agents.values(), locale, autoAdd);
    const sig = boardSignature(tasks);
    const moved = listeners.size > 0 && updateCurrent();
    if (sig === board.sig) {
      board = { ...board, tasks };
      if (moved) notify();
      return;
    }
    board = { tasks, revision: board.revision + 1, sig };
    for (const wake of [...waiters]) wake();
    notify();
    notifyBoard();
  };
  const refreshCurrent = () => {
    if (!stopped && updateCurrent()) notify();
  };

  // 当前会话变化的触发：宿主给的路由 / 焦点信号（推迟一拍，等 Paseo 切完标签），加上卡片挂着时的低频轮询兜底。
  let stopSignals: (() => void) | null = null;
  let pollTimer: ReturnType<SetTimeoutFn> | null = null;
  const pollMs = options.currentPollMs ?? CURRENT_POLL_MS;
  const schedulePoll = () => {
    if (pollTimer || stopped || pollMs <= 0 || listeners.size === 0) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      refreshCurrent();
      schedulePoll();
    }, pollMs);
  };
  const watchCurrent = () => {
    if (stopped) return;
    if (!stopSignals && options.focusSignals) {
      try {
        stopSignals = options.focusSignals(refreshCurrent);
      } catch (error) {
        report(error);
      }
    }
    schedulePoll();
  };
  const unwatchCurrent = () => {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    const stop = stopSignals;
    stopSignals = null;
    try {
      stop?.();
    } catch (error) {
      report(error);
    }
  };
  const markReady = () => {
    if (ready) return;
    ready = true;
    for (const wake of [...readyWaiters]) wake();
    readyWaiters.clear();
  };

  // 与标题栏按钮的工作区同步同一套做法：先订阅增量，再带订阅 list；每一份快照（首次与重连后）都全量对账。
  // 读取失败（首次 list 或分页）时清掉本轮增量日志、记下失败并按指数退避重新 list 建立快照订阅。
  let journal: AgentUpdateLike[] | null = [];
  let failure: unknown = null;
  let attempt = 0;
  let retryTimer: ReturnType<SetTimeoutFn> | null = null;
  const applyUpdate = (target: Map<string, RawAgent>, update: AgentUpdateLike) => {
    if (update.kind === "upsert" && "agent" in update && update.agent?.id) target.set(update.agent.id, update.agent);
    else if (update.kind === "remove" && "agentId" in update) target.delete(update.agentId);
  };
  const stopUpdates = client.paseo.agents.subscribe((update) => {
    if (stopped) return;
    journal?.push(update);
    applyUpdate(agents, update);
    if (update.kind === "upsert" && "agent" in update && update.agent?.id) traces.agentChanged(update.agent.id);
    recompute();
  });
  let generation = 0;
  let release: { release(): unknown } | null = null;
  let stopSnapshots: (() => void) | null = null;
  const dropSubscription = () => {
    stopSnapshots?.();
    stopSnapshots = null;
    const current = release;
    release = null;
    void Promise.resolve(current?.release()).catch(() => undefined);
  };
  const failed = (error: unknown) => {
    if (stopped) return;
    report(error);
    failure = error;
    generation += 1;
    journal = null;
    dropSubscription();
    // 等首份快照的 list 立即得到失败结果，不再干等。
    for (const wake of [...readyWaiters]) wake();
    if (retryTimer) clearTimeout(retryTimer);
    const delay = Math.min(RETRY_MAX_MS, (options.retryBaseMs ?? 1_000) * 2 ** attempt);
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!stopped) startList();
    }, delay);
  };
  const reconcile = async (first: AgentPageLike) => {
    const mine = ++generation;
    const updates = journal ?? [];
    journal = updates;
    const next = new Map<string, RawAgent>();
    let page = first;
    for (;;) {
      for (const entry of page.entries) {
        const agent = entryAgent(entry);
        if (agent) next.set(agent.id, agent);
      }
      const cursor = page.pageInfo?.nextCursor;
      if (!cursor) break;
      page = await client.paseo.agents.list({ page: { limit: PAGE_SIZE, cursor } });
      if (stopped || mine !== generation) return;
    }
    if (stopped || mine !== generation) return;
    journal = null;
    for (const update of updates) applyUpdate(next, update);
    agents.clear();
    for (const [id, agent] of next) {
      agents.set(id, agent);
      traces.agentChanged(id);
    }
    failure = null;
    attempt = 0;
    const hadReady = ready;
    const prevSig = board.sig;
    recompute();
    markReady();
    // 首次快照（或失败恢复）恰好 0 条时，recompute 不会因 sig 变化触发通知，补发一次让订阅方结束加载/错误态。
    if (!hadReady && board.sig === prevSig) notifyBoard();
  };
  function startList() {
    journal = [];
    // 本轮 list 的首份快照沿用 list 发出后攒下的增量；之后的快照（重连）各自从空日志开始。
    let first = true;
    const onSnapshot = (snapshot: AgentPageLike) => {
      if (stopped) return;
      if (!first) journal = [];
      first = false;
      reconcile(snapshot).catch(failed);
    };
    client.paseo.agents
      .list({ subscribe: {}, page: { limit: PAGE_SIZE } })
      .then((result) => {
        if (stopped) {
          void result.subscription?.release();
          return;
        }
        release = result.subscription ?? null;
        // 首份快照就是 list 的返回值：直接对账，不依赖订阅对象把快照重放给后来的观察者。
        // （Paseo 0.19.2 的 OwnedSubscription.subscribe 会同步重放同一份快照，靠 entries / requestId 认出来跳过；
        // 之后的快照是断线重连后的新快照，照常全量对账。）
        const firstEntries = result.entries;
        const firstRequest = (result as { requestId?: unknown }).requestId;
        const replayed = (page: AgentPageLike) =>
          page === result || page.entries === firstEntries || (typeof firstRequest === "string" && (page as { requestId?: unknown }).requestId === firstRequest);
        onSnapshot(result);
        if (typeof result.subscription?.subscribe === "function") {
          stopSnapshots = result.subscription.subscribe({
            snapshot: (page) => {
              if (!replayed(page)) onSnapshot(page);
            },
            update: () => undefined,
          });
        }
      })
      .catch(failed);
  }
  startList();

  /** 还没拿到过任何快照且最近一次读取失败：看板不能当作「没有任务」。 */
  const unavailable = () =>
    !ready && failure !== null
      ? rpcError("TASKS_UNAVAILABLE", locale.toLowerCase().startsWith("en") ? "Couldn't load agents. Retrying…" : "读取 Agent 列表失败，正在重试…")
      : null;

  const waitReady = () =>
    ready
      ? Promise.resolve()
      : new Promise((resolve: (value?: unknown) => void) => {
          const timer = setTimeout(done, options.listReadyWaitMs ?? LIST_READY_WAIT_MS);
          function done() {
            clearTimeout(timer);
            readyWaiters.delete(done);
            resolve();
          }
          readyWaiters.add(done);
        });

  const watch = (since: unknown, waitMs: number, signal?: AbortSignal) =>
    new Promise((resolve: (value: Board) => void, reject: (error: Error) => void) => {
      const down = unavailable();
      if (down) {
        reject(down);
        return;
      }
      if (since === null || since === undefined || since !== board.sig) {
        resolve(board);
        return;
      }
      if (signal?.aborted) {
        reject(rpcError("ABORTED", "请求已取消"));
        return;
      }
      const cleanup = () => {
        clearTimeout(timer);
        waiters.delete(wake);
        signal?.removeEventListener("abort", abort);
      };
      const wake = () => {
        cleanup();
        resolve(board);
      };
      const abort = () => {
        cleanup();
        reject(rpcError("ABORTED", "请求已取消"));
      };
      const timer = setTimeout(wake, Math.max(0, Math.min(waitMs, 60_000)));
      waiters.add(wake);
      signal?.addEventListener("abort", abort, { once: true });
    });

  const setMetadata = async (agentId: string, patch: Record<string, string | number | null>) => {
    await client.paseo.agents.ref(agentId).setMetadata(patch);
    // 订阅稍后会带来同样的结果；先在本地合并，返回给卡片的看板立即反映这次修改。
    const agent = agents.get(agentId);
    if (agent) {
      const metadata: Record<string, unknown> = { ...(agent.metadata ?? {}) };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete metadata[key];
        else metadata[key] = value;
      }
      agents.set(agentId, { ...agent, metadata });
    }
    recompute();
  };

  const focusComposer = async (agentId: string): Promise<Done> => {
    try {
      const composer = client.composers?.({ agentId })[0];
      if (!composer) return false;
      await composer.focus();
      refreshCurrent();
      return true;
    } catch (error) {
      report(error);
      return false;
    }
  };
  const focusAgent = async (agentId: string) => {
    const done = await focusPaseoAgent(client, agentId, { jumpScreenId: options.jumpScreenId, onError: report });
    refreshCurrent();
    return done;
  };

  const threadId = (params: Record<string, unknown>): string => {
    const id = params.threadId;
    if (typeof id !== "string" || !id) throw rpcError("BAD_REQUEST", "缺少任务 id");
    return id;
  };

  async function rpc(method: string, params?: unknown, rpcOptions: { signal?: AbortSignal } = {}): Promise<Outcome> {
    if (stopped) throw rpcError("CARD_DISABLED", "任务看板已关闭");
    const input = asRecord(params);
    switch (method) {
      case "list": {
        await waitReady();
        const down = unavailable();
        if (down) throw down;
        return board;
      }
      case "watch":
        return watch(input.since ?? null, typeof input.waitMs === "number" ? input.waitMs : 20_000, rpcOptions.signal);
      case "remove": {
        const id = threadId(input);
        const index = board.tasks.findIndex((task) => task.threadId === id);
        const task = index >= 0 ? board.tasks[index] : null;
        await setMetadata(id, { [HANDLED_KEY]: new Date().toISOString() });
        return { ...board, removed: task ? { task, index } : null };
      }
      case "restore": {
        const task = asRecord(input.task);
        const id = typeof task.threadId === "string" ? task.threadId : "";
        if (!id) throw rpcError("BAD_REQUEST", "缺少任务 id");
        await setMetadata(id, { [HANDLED_KEY]: null });
        return board;
      }
      case "rename": {
        const name = typeof input.name === "string" && input.name.trim() ? input.name.trim().slice(0, 120) : null;
        await setMetadata(threadId(input), { [TASK_NAME_KEY]: name });
        return board;
      }
      case "pin": {
        if (typeof input.pinned !== "boolean") throw rpcError("BAD_REQUEST", "置顶参数无效");
        const pinned = input.pinned;
        await setMetadata(threadId(input), { [PIN_KEY]: pinned ? new Date().toISOString() : null });
        return board;
      }
      case "recolor": {
        const color = input.color;
        if (typeof color !== "number" || !Number.isInteger(color) || color < 0 || color >= TASK_COLORS.length) throw rpcError("BAD_REQUEST", "颜色无效");
        await setMetadata(threadId(input), { [TASK_COLOR_KEY]: color });
        return board;
      }
      case "add": {
        // 「+ 加入看板」：清掉移出标记并记下加入时间（手动精选模式只列这些）。
        const id = threadId(input);
        const agent = agents.get(id);
        if (!agent || !isBoardAgent(agent)) throw rpcError("NOT_FOUND", locale.toLowerCase().startsWith("en") ? "This agent can't be added." : "这个会话不能加入看板");
        await setMetadata(id, { [HANDLED_KEY]: null, [ADDED_KEY]: new Date().toISOString() });
        return board;
      }
      case "seen":
        // Paseo 自己在用户打开 Agent 时清掉「需要关注」。
        return board;
      case "visit":
        return { ok: true };
      case "recent":
        return { recent: [] };
      case "open": {
        const id = threadId(input);
        return { ok: await focusAgent(id) };
      }
      case "trace": {
        const id = threadId(input);
        if (input.since !== undefined && input.since !== null && typeof input.since !== "string") throw rpcError("BAD_REQUEST", "since 无效");
        const waitMs = typeof input.waitMs === "number" && Number.isFinite(input.waitMs) ? input.waitMs : 0;
        return traces.request(id, input.since ?? null, waitMs, rpcOptions.signal);
      }
      default:
        throw rpcError("RPC_UNKNOWN_METHOD", `任务看板不支持 ${method}`);
    }
  }

  const threads: TaskThreads = {
    colors: TASK_COLORS,
    pinnable: true,
    titleFallback: false,
    trace: true,
    current: () => {
      const agent = currentId ? agents.get(currentId) : undefined;
      if (!agent || !isBoardAgent(agent)) return null;
      const title = typeof agent.title === "string" && agent.title.trim() ? agent.title.trim() : null;
      return { id: agent.id, title, projectId: typeof agent.cwd === "string" && agent.cwd ? agent.cwd : null };
    },
    title: (id) => {
      const title = agents.get(id)?.title;
      return typeof title === "string" && title.trim() ? title.trim() : null;
    },
    has: (id) => agents.has(id),
    projectLabel: (projectId) => projectBasename(projectId),
    reveal: async (id) => ({ ok: await focusComposer(id) }),
    setMarks: () => undefined,
    setRowAction: () => undefined,
    subscribe(listener) {
      listeners.add(listener);
      updateCurrent();
      watchCurrent();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) unwatchCurrent();
      };
    },
  };

  return {
    rpc,
    threads,
    focusAgent,
    board: () => board,
    setAutoAdd(next) {
      if (stopped || next === autoAdd) return;
      autoAdd = next;
      recompute();
    },
    refreshCurrent,
    subscribeBoard(listener) {
      boardListeners.add(listener);
      return () => {
        boardListeners.delete(listener);
      };
    },
    traceSubscriptions: () => traces.size,
    dispose() {
      if (stopped) return;
      stopped = true;
      traces.dispose();
      unwatchCurrent();
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      stopUpdates();
      dropSubscription();
      for (const wake of [...waiters]) wake();
      for (const wake of [...readyWaiters]) wake();
      listeners.clear();
      boardListeners.clear();
    },
  };
}
