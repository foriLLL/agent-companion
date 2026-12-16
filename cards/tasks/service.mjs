import { rpcError } from "../../sdk/service.mjs";

// 任务看板卡片的后台服务：只做 RPC 参数校验、调用平台的看板控制面（api.board，TaskBoardController）与旧接口适配。
// 看板存储、跨进程事务、会话投影、实时刷新与新会话发现全部在控制面里；这里不碰文件、也不认识任何宿主。

function params(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !allowed.includes(key))) {
    throw rpcError("RPC_INVALID_PARAMS", "参数无效");
  }
  return value;
}

// 控制面的参数错误对页面统一报 RPC_INVALID_PARAMS；其余错误码（TASK_BOARD_FULL、REVISION_CONFLICT 等）原样透传。
function toRpcError(error) {
  if (typeof error?.code !== "string") return error;
  const code = ["INVALID_ID", "INVALID_ARGUMENT"].includes(error.code) ? "RPC_INVALID_PARAMS" : error.code;
  return rpcError(code, error.message);
}

async function guard(operation) {
  try { return await operation(); } catch (error) { throw toRpcError(error); }
}

// 「长任务先列计划」开关：只在配置里明确给出 planHint 且宿主具备 planHint 能力时才写入，从没碰过开关的配置不读不写。
// 任务看板或整个 Companion 被停用时也删掉提示。
function wantPlanHint(config) {
  const value = config?.cards?.tasks?.settings?.planHint;
  if (typeof value !== "boolean") return null;
  return value && config?.enabled !== false && config?.cards?.tasks?.enabled !== false;
}

// 「新会话自动加入看板」开关：缺省关闭；任务看板或整个 Companion 被停用时也停止。
function wantAutoAdd(config) {
  return config?.cards?.tasks?.settings?.autoAdd === true && config?.enabled !== false && config?.cards?.tasks?.enabled !== false;
}

/** api：平台注入的运行时接口（Card API v2）。board 必需；planHint 只在宿主支持时出现。 */
export function createService({ board, planHint = null } = {}) {
  if (!board) throw new TypeError("任务看板需要平台提供看板控制面（api.board）");
  let hint = null;
  let hintApplied = null;

  const view = (signal) => board.list({ signal });

  // 修改单个任务：任务已不在看板上（例如另一个窗口刚移走）时安静地返回当前看板。
  async function change(command, signal) {
    return guard(async () => {
      try { await board.mutate(command); }
      catch (error) { if (error?.code !== "NOT_FOUND") throw error; }
      return view(signal);
    });
  }

  return {
    // 平台在启动和配置变化时调用；只在期望值变化时改写文件，失败的下次配置变化再试。
    async applyConfig(config) {
      if (wantAutoAdd(config)) void board.startDiscovery();
      else board.stopDiscovery();
      if (!planHint) return;
      const want = wantPlanHint(config);
      if (want === null || want === hintApplied) return;
      hint ??= planHint.create();
      await hint.set(want);
      hintApplied = want;
    },
    dispose() {
      board.stopDiscovery();
    },
    methods: {
      async list(input, { signal }) {
        const { archived = false } = params(input, ["archived"]);
        if (typeof archived !== "boolean") throw rpcError("RPC_INVALID_PARAMS", "archived 无效");
        return guard(() => board.list({ archived, signal }));
      },
      // 实时刷新：内容与 since 不同就立即返回，否则等到看板文件或会话记录变化再返回。
      async watch(input, { signal }) {
        const { since = null, waitMs = 20_000 } = params(input, ["since", "waitMs"]);
        return guard(() => board.watch({ since, waitMs, signal }));
      },
      // 单个会话的 Trace，长轮询：since 与当前签名不同立即返回，否则等会话记录变化或超时。
      async trace(input, { signal }) {
        const { threadId, since = null, waitMs = 0 } = params(input, ["threadId", "since", "waitMs"]);
        return guard(() => board.trace(threadId, { since, waitMs, signal }));
      },
      async add(input, { signal }) {
        const { threadId, title = null, projectId = null } = params(input, ["threadId", "title", "projectId"]);
        if (title !== null && typeof title !== "string") throw rpcError("RPC_INVALID_PARAMS", "标题无效");
        return guard(async () => {
          await board.mutate({ type: "add", threadId, title, projectId });
          return view(signal);
        });
      },
      // 最近打开过的会话，越近越前（Option+Tab 的顺序）；后台服务重启、页面重新注入后仍在。
      async recent(input, { signal } = {}) {
        params(input, []);
        const recent = await board.recent();
        signal?.throwIfAborted();
        return { recent };
      },
      // 记一次打开：id 原样保存（看板任务的 id，或侧栏里不在看板上的会话），已在最前时不写盘。
      async visit(input) {
        const { threadId } = params(input, ["threadId"]);
        return guard(async () => ({ recent: await board.visit(threadId) }));
      },
      // name 为空时回到宿主标题。只改看板，不改宿主会话名。
      async rename(input, { signal }) {
        const { threadId, name } = params(input, ["threadId", "name"]);
        if (name !== null && typeof name !== "string") throw rpcError("RPC_INVALID_PARAMS", "名字无效");
        return change({ type: "rename", threadId, name }, signal);
      },
      async recolor(input, { signal }) {
        const { threadId, color } = params(input, ["threadId", "color"]);
        return change({ type: "color", threadId, color }, signal);
      },
      async group(input, { signal }) {
        const { threadId, group } = params(input, ["threadId", "group"]);
        return change({ type: "group", threadId, group: group ?? null }, signal);
      },
      async pin(input, { signal }) {
        const { threadId, pinned = true } = params(input, ["threadId", "pinned"]);
        if (typeof pinned !== "boolean") throw rpcError("RPC_INVALID_PARAMS", "pinned 无效");
        return change({ type: "pin", threadId, pinned }, signal);
      },
      // 用户看过这个会话；已读水位只会往后推，避免旧轮询覆盖新的已读时间。
      async seen(input, { signal }) {
        const { threadId, at } = params(input, ["threadId", "at"]);
        return change({ type: "read", threadId, at }, signal);
      },
      async archive(input, { signal }) {
        return change({ type: "archive", threadId: params(input, ["threadId"]).threadId }, signal);
      },
      async unarchive(input, { signal }) {
        return change({ type: "unarchive", threadId: params(input, ["threadId"]).threadId }, signal);
      },
      async close(input, { signal }) {
        return change({ type: "close", threadId: params(input, ["threadId"]).threadId }, signal);
      },
      // 完成：移出看板（不删除宿主会话），返回撤销令牌；任务已不在看板上时 removed 为 null。
      async remove(input, { signal }) {
        const { threadId } = params(input, ["threadId"]);
        return guard(async () => {
          let removed = null;
          try { removed = (await board.mutate({ type: "remove", threadId })).removed ?? null; }
          catch (error) { if (error?.code !== "NOT_FOUND") throw error; }
          return { ...(await view(signal)), removed };
        });
      },
      // 撤销「完成」：按撤销令牌放回原位置，保留原颜色、名字与分组。
      async restore(input, { signal }) {
        const { token } = params(input, ["token"]);
        return guard(async () => {
          await board.mutate({ type: "restore", token });
          return view(signal);
        });
      },
      // 归档策略：宿主已归档的任务移进看板归档（可恢复），同一会话的重复条目合并。由页面在看到 archivePending
      // 或视图的 reconcilePending 时调用；控制面按准备阶段的 revision 提交，期间看板被改过就重新计算。
      async reconcile(input, { signal }) {
        params(input, []);
        return guard(async () => {
          const result = await board.mutate({ type: "reconcile" });
          return { ...(await view(signal)), archived: result.archived ?? [] };
        });
      },
      async open(input) {
        const { threadId } = params(input, ["threadId"]);
        return guard(() => board.open(threadId));
      },
      // 打开前先问落点（只读）：宿主可能把会话改道到别处（如 T3 的子 Agent 会话改开父会话）。
      // supported=false 表示这个宿主从不改道，页面以后不必再问。
      async resolveOpen(input) {
        const { threadId } = params(input, ["threadId"]);
        if (board.supports?.openFallback !== true || typeof board.resolveOpen !== "function") return { supported: false, fallback: null };
        return guard(async () => ({ supported: true, ...(await board.resolveOpen(threadId)) }));
      }
    }
  };
}
