import { actionError, defineCardActions } from "../actions/index.mjs";
import { agentBoardView, agentMutation, agentSessions, agentTaskDetail } from "./agent-view.mjs";

/**
 * 任务看板向上暴露的动作（Card Action 协议）。任务卡片经 api.board 声明这组动作，
 * `agent-companion board …` 与 `agent-companion action tasks …` 执行的都是同一份定义。
 * 写动作返回修改后的 revision 与任务摘要；读动作不写盘。
 * 全部返回（读与写）都经 agent-view.mjs 的严格白名单：Agent 拿不到原始推理、命令参数、路径或 token。
 */

const text = (zh, en) => ({ zh, en });
// 给了 --query 时不再把第一个位置值当成任务 id（`rename --query 词 新名`、`color --query 词 2`）。
const ref = { name: "ref", type: "ref", positional: true, skipWith: ["query"], description: text("任务 id、别名或唯一前缀", "Task id, alias or unique prefix") };
const query = { name: "query", type: "string", description: text("按名字 / 标题 / 分组匹配任务", "Match tasks by name / title / group") };

function refOrQuery(params) {
  if ((params.ref === undefined) === (params.query === undefined)) throw actionError("INVALID_ARGUMENT", "请给出任务 id 或 --query 二选一");
}

// 写动作的结果：revision、是否改动、操作细节，以及修改后的任务摘要（任务仍在看板上时），统一经白名单输出。
async function withTask(board, result) {
  if (!result.threadId || result.removed) return agentMutation(result);
  try {
    const { task } = await board.get(result.threadId);
    return agentMutation({ ...result, task });
  } catch (error) {
    if (error?.code === "NOT_FOUND") return agentMutation(result);
    throw error;
  }
}

function mutation(type, extra = () => ({})) {
  return async ({ board }, params) => {
    const { ifRevision, ref: target, query: match, ...rest } = params;
    const result = await board.mutate({ type, threadId: target, query: match, ...extra(rest) }, { ifRevision });
    return withTask(board, result);
  };
}

export const boardActions = defineCardActions([
  {
    name: "list", kind: "read", requires: ["board"],
    summary: text("列出看板任务（含活动、计划、未读）", "List board tasks with activity, plan and unread state"),
    params: [
      { name: "archived", type: "boolean", description: text("列看板归档", "List archived tasks") },
      query
    ],
    run: async ({ board }, params) => agentBoardView(await board.list({ archived: params.archived === true, query: params.query ?? null }))
  },
  {
    name: "get", kind: "read", requires: ["board"],
    summary: text("查看一个任务的详情（可带泳道 Trace）", "Show one task, optionally with its trace"),
    params: [ref, query, { name: "trace", type: "boolean", description: text("附带最近回合的 Trace", "Include the recent trace") }],
    check: refOrQuery,
    run: async ({ board }, params) => agentTaskDetail(await board.get(params.ref ?? null, { query: params.query ?? null, trace: params.trace === true }))
  },
  {
    name: "sessions", kind: "read", requires: ["board"],
    summary: text("列出宿主里的会话及是否已在看板上", "List host sessions and whether they are on the board"),
    params: [query, { name: "limit", type: "integer", min: 1, max: 500 }],
    run: async ({ board }, params) => agentSessions(await board.sessions({ query: params.query ?? null, limit: params.limit ?? 50 }))
  },
  {
    name: "add", kind: "write", requires: ["board"],
    summary: text("把宿主里已有的会话加入看板", "Add an existing host session to the board"),
    params: [
      { name: "threadId", type: "ref", positional: true, required: true, description: text("完整会话 id", "Full session id") },
      { name: "title", type: "string", description: text("宿主还没有标题时用的名字", "Name used until the host provides a title") }
    ],
    async run({ board }, params) {
      // Agent 只能加入宿主里确实存在的会话（页面里新建会话的临时 id 由任务卡片自己处理）。
      const { session } = await board.session(params.threadId);
      if (session.status === "missing") throw actionError("NOT_FOUND", `宿主里找不到会话 ${params.threadId}`);
      return withTask(board, await board.mutate({ type: "add", threadId: params.threadId, title: params.title ?? null }, { ifRevision: params.ifRevision }));
    }
  },
  {
    name: "rename", kind: "write", requires: ["board"],
    summary: text("修改看板上的任务标题（--reset 恢复宿主标题）", "Rename a task on the board (--reset restores the host title)"),
    params: [ref, { name: "name", type: "string", positional: true }, query, { name: "reset", type: "boolean" }],
    check(params) {
      refOrQuery(params);
      if ((params.name === undefined) === (params.reset !== true)) throw actionError("INVALID_ARGUMENT", "请给出新名字或 --reset 二选一");
    },
    run: mutation("rename", ({ name, reset }) => ({ name: reset ? null : name }))
  },
  {
    name: "archive", kind: "write", requires: ["board"],
    summary: text("归档任务（保留标题、分组、颜色与位置）", "Archive a task, keeping its name, group, color and position"),
    params: [ref, query], check: refOrQuery, run: mutation("archive")
  },
  {
    name: "unarchive", kind: "write", requires: ["board"],
    summary: text("把归档的任务放回活跃看板", "Move an archived task back to the active board"),
    params: [ref, query], check: refOrQuery, run: mutation("unarchive")
  },
  {
    name: "remove", kind: "write", requires: ["board"],
    summary: text("从看板移除（不删除宿主会话），返回撤销令牌", "Remove from the board (keeps the host session); returns an undo token"),
    params: [ref, query], check: refOrQuery, run: mutation("remove")
  },
  {
    name: "restore", kind: "write", requires: ["board"],
    summary: text("用撤销令牌放回移除的任务", "Restore a removed task with its undo token"),
    params: [{ name: "token", type: "string", positional: true, required: true }],
    run: async ({ board }, params) => withTask(board, await board.mutate({ type: "restore", token: params.token }, { ifRevision: params.ifRevision }))
  },
  {
    name: "group", kind: "write", requires: ["board"],
    summary: text("设置看板分组（--reset 清除）", "Set the board group (--reset clears it)"),
    params: [ref, { name: "group", type: "string", positional: true }, query, { name: "reset", type: "boolean" }],
    check(params) {
      refOrQuery(params);
      if ((params.group === undefined) === (params.reset !== true)) throw actionError("INVALID_ARGUMENT", "请给出分组名或 --reset 二选一");
    },
    run: mutation("group", ({ group, reset }) => ({ group: reset ? null : group }))
  },
  {
    name: "color", kind: "write", requires: ["board"],
    summary: text("设置颜色索引 0–7", "Set the color index 0–7"),
    params: [ref, { name: "color", type: "integer", positional: true, required: true, min: 0, max: 7 }, query],
    check: refOrQuery,
    run: mutation("color", ({ color }) => ({ color }))
  },
  {
    name: "read", kind: "write", requires: ["board"],
    summary: text("标记已读到最近已观察的回合（不代替审批）", "Mark read up to the latest observed turn (does not approve anything)"),
    params: [ref, query], check: refOrQuery, run: mutation("read")
  },
  {
    name: "close", kind: "write", requires: ["board"],
    summary: text("原子地标记已读并归档", "Mark read and archive atomically"),
    params: [ref, query], check: refOrQuery, run: mutation("close")
  },
  {
    name: "pin", kind: "write", requires: ["board"],
    summary: text("看板置顶（--off 取消），与宿主侧栏无关", "Pin to the top of the board (--off to unpin); independent of the host sidebar"),
    params: [ref, query, { name: "off", type: "boolean" }],
    check: refOrQuery,
    run: mutation("pin", ({ off }) => ({ pinned: off !== true }))
  }
]);
