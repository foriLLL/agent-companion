import { TodoStore } from "./todo-store.mjs";

// 只接受白名单里的字段；页面传来的多余字段一律视为参数错误。
function params(value, allowed) {
  if (value === undefined || value === null) value = {};
  if (typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !allowed.includes(key))) {
    throw Object.assign(new Error("参数无效"), { code: "RPC_INVALID_PARAMS" });
  }
  return value;
}

function guard(context) {
  if (context?.signal?.aborted) throw context.signal.reason;
}

/**
 * 待办卡片后台：数据存在本卡数据目录 card-data/todo/todo.json，三个宿主共用同一个文件。
 * 每个方法都返回最新的 { revision, items }，页面直接整体替换。
 */
export function createService({ card, store } = {}) {
  const todo = store ?? new TodoStore({ dataDir: card?.dataDir });
  const run = (allowed, operation) => async (value, context) => {
    guard(context);
    return operation(params(value, allowed));
  };
  return {
    methods: {
      list: run([], () => todo.list()),
      add: run(["text"], ({ text }) => todo.add(text)),
      update: run(["id", "text", "done"], ({ id, text, done }) => todo.update(id, { text, done })),
      remove: run(["id"], ({ id }) => todo.remove(id)),
      move: run(["id", "beforeId"], ({ id, beforeId = null }) => todo.move(id, beforeId)),
      clearDone: run([], () => todo.clearDone())
    }
  };
}
