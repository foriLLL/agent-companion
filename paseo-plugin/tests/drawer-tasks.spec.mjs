// 全局抽屉里原版任务看板的数据源（client/drawer-tasks.ts）：Paseo Agent → 原版看板任务；置顶 / 完成写 Agent metadata；
// 点任务优先 composers().focus() 切到左边对话，切不过去才打开跳转页；没有 Trace 浮层。
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BOARD_LIMIT,
  TASK_COLOR_KEY,
  TASK_NAME_KEY,
  boardTasks,
  createPaseoTaskSource,
  isHandledAgent,
  lastActivity,
  taskStatus,
} from "../client/drawer-tasks.ts";
import { HANDLED_KEY, PIN_KEY } from "../client/tasks-model.ts";

const iso = (minutes) => new Date(Date.UTC(2026, 11, 1, 12, 0) + minutes * 60_000).toISOString();

function raw(id, overrides = {}) {
  return { id, title: `Agent ${id}`, status: "idle", createdAt: iso(-60), updatedAt: iso(-60), cwd: "/Users/x/projects/shop", metadata: {}, ...overrides };
}

function fakeClient(agents, { composer = true } = {}) {
  const log = { metadata: [], focus: [], screens: [], released: 0, stopped: 0 };
  let updates = null;
  const client = {
    log,
    push: (update) => updates?.(update),
    paseo: {
      agents: {
        subscribe(handler) {
          updates = handler;
          return () => {
            log.stopped += 1;
          };
        },
        list: async () => ({ entries: agents.map((agent) => ({ agent })), pageInfo: { nextCursor: null }, subscription: { release: () => (log.released += 1) } }),
        ref: (id) => ({
          setMetadata: async (patch) => {
            log.metadata.push([id, patch]);
          },
        }),
      },
    },
    composers: ({ agentId }) => (composer ? [{ focus: async () => log.focus.push(agentId) }] : []),
    openScreen: (input) => log.screens.push(input),
  };
  return client;
}

test("映射：待审批 → asking（带审批摘要）；运行中 → running；失败 → interrupted；完成 → 未读 idle；后台 / 内部 / 归档不上看板", () => {
  assert.deepEqual(taskStatus(raw("a", { requiresAttention: true, attentionReason: "permission" })), { status: "asking", unread: true });
  assert.deepEqual(taskStatus(raw("a", { pendingPermissions: [{ kind: "tool", name: "Bash" }] })), { status: "asking", unread: true });
  assert.deepEqual(taskStatus(raw("a", { status: "running" })), { status: "running", unread: false });
  assert.deepEqual(taskStatus(raw("a", { status: "error", requiresAttention: true, attentionReason: "error" })), { status: "interrupted", unread: true });
  assert.deepEqual(taskStatus(raw("a", { requiresAttention: true, attentionReason: "finished" })), { status: "idle", unread: true });
  assert.deepEqual(taskStatus(raw("a", { status: "closed" })), { status: "stopped", unread: false });

  const tasks = boardTasks([
    raw("perm", { requiresAttention: true, attentionReason: "permission", attentionTimestamp: iso(-1), pendingPermissions: [{ kind: "tool", name: "Bash", title: "rm -rf dist" }] }),
    raw("question", { requiresAttention: true, attentionReason: "permission", pendingPermissions: [{ kind: "question", title: "用哪个数据库？" }] }),
    raw("bg", { background: true, status: "running" }),
    raw("internal", { internal: true }),
    raw("archived", { archivedAt: iso(-5) }),
    raw("err", { status: "error", lastError: "  boom\n  stack  " }),
  ]);
  assert.deepEqual(tasks.map((task) => task.threadId).sort(), ["err", "perm", "question"]);
  const perm = tasks.find((task) => task.threadId === "perm");
  assert.equal(perm.summary, "等你审批：rm -rf dist");
  assert.equal(perm.projectId, "/Users/x/projects/shop");
  assert.equal(perm.name, "Agent perm");
  assert.equal(tasks.find((task) => task.threadId === "question").summary, "在等你回答：用哪个数据库？");
  assert.equal(tasks.find((task) => task.threadId === "err").summary, "boom stack");
  assert.equal(boardTasks([raw("q", { requiresAttention: true, attentionReason: "permission", pendingPermissions: [{ kind: "question", title: "Which DB?" }] })], "en")[0].summary, "Question: Which DB?");
});

test("排序与截断：置顶在前，然后最近活动在前；重要任务不被截断", () => {
  const tasks = boardTasks([
    raw("old", { lastUserMessageAt: iso(-50) }),
    raw("new", { lastUserMessageAt: iso(-5) }),
    raw("pinned", { lastUserMessageAt: iso(-90), metadata: { [PIN_KEY]: iso(-1) } }),
  ]);
  assert.deepEqual(tasks.map((task) => task.threadId), ["pinned", "new", "old"]);
  assert.equal(tasks[0].pinned, true);

  const many = Array.from({ length: BOARD_LIMIT + 10 }, (_, index) => raw(`idle-${index}`, { lastUserMessageAt: iso(-index) }));
  many.push(raw("ask", { requiresAttention: true, attentionReason: "permission", createdAt: iso(-999) }));
  const limited = boardTasks(many);
  assert.equal(limited.length, BOARD_LIMIT);
  assert.ok(limited.some((task) => task.threadId === "ask"), "最旧的待审批任务也保留");
});

test("「完成」只隐藏到下一次动静：updatedAt 变化（写 metadata 会刷新它）不算新动静", () => {
  const handled = raw("a", { lastUserMessageAt: iso(-10), metadata: { [HANDLED_KEY]: iso(-5) }, updatedAt: iso(0) });
  assert.equal(lastActivity(handled), Date.parse(iso(-10)));
  assert.equal(isHandledAgent(handled), true);
  assert.equal(isHandledAgent({ ...handled, attentionTimestamp: iso(-1) }), false, "之后又需要处理：回到看板");
  assert.equal(isHandledAgent({ ...handled, lastUserMessageAt: iso(-1) }), false, "之后又发了消息：回到看板");
});

test("自定义名称与颜色来自 metadata；颜色越界时按 id 稳定取色", () => {
  const [task] = boardTasks([raw("a", { metadata: { [TASK_NAME_KEY]: "  我的任务 ", [TASK_COLOR_KEY]: 3 } })]);
  assert.equal(task.customName, "我的任务");
  assert.equal(task.color, 3);
  const [a] = boardTasks([raw("same", { metadata: { [TASK_COLOR_KEY]: 99 } })]);
  const [b] = boardTasks([raw("same")]);
  assert.equal(a.color, b.color);
});

test("rpc：list 等首份快照；remove 写 HANDLED_KEY 并返回撤销信息；restore 清掉；rename / recolor 写 metadata 并校验", async () => {
  const client = fakeClient([raw("a", { status: "running" }), raw("b", { requiresAttention: true, attentionReason: "finished", attentionTimestamp: iso(-3) })]);
  const source = createPaseoTaskSource(client, { jumpScreenId: "jump" });
  const listed = await source.rpc("list");
  assert.deepEqual(listed.tasks.map((task) => task.threadId).sort(), ["a", "b"]);

  const removed = await source.rpc("remove", { threadId: "b" });
  assert.equal(client.log.metadata[0][0], "b");
  assert.equal(typeof client.log.metadata[0][1][HANDLED_KEY], "string");
  assert.equal(removed.removed.task.threadId, "b");
  assert.deepEqual(removed.tasks.map((task) => task.threadId), ["a"], "本地立即合并，看板马上移出");
  const restored = await source.rpc("restore", { task: removed.removed.task, index: removed.removed.index });
  assert.deepEqual(client.log.metadata[1], ["b", { [HANDLED_KEY]: null }]);
  assert.deepEqual(restored.tasks.map((task) => task.threadId).sort(), ["a", "b"]);

  await source.rpc("rename", { threadId: "a", name: "  新名字  " });
  assert.deepEqual(client.log.metadata[2], ["a", { [TASK_NAME_KEY]: "新名字" }]);
  await source.rpc("rename", { threadId: "a", name: "" });
  assert.deepEqual(client.log.metadata[3], ["a", { [TASK_NAME_KEY]: null }], "清空名称恢复默认");
  await source.rpc("recolor", { threadId: "a", color: 2 });
  assert.deepEqual(client.log.metadata[4], ["a", { [TASK_COLOR_KEY]: 2 }]);
  await assert.rejects(source.rpc("recolor", { threadId: "a", color: 42 }), (error) => error.code === "BAD_REQUEST");
  await assert.rejects(source.rpc("remove", {}), (error) => error.code === "BAD_REQUEST");
  await assert.rejects(source.rpc("trace", { threadId: "a" }), (error) => error.code === "CARD_DISABLED");
  await assert.rejects(source.rpc("bogus"), (error) => error.code === "RPC_UNKNOWN_METHOD");
  assert.deepEqual(await source.rpc("recent"), { recent: [] });
  source.dispose();
  await assert.rejects(source.rpc("list"), (error) => error.code === "CARD_DISABLED");
  assert.equal(client.log.stopped, 1);
  assert.equal(client.log.released, 1);
});

test("watch：签名变化立即返回；没变化时等增量或超时；取消时报 ABORTED", async () => {
  const client = fakeClient([raw("a")]);
  const source = createPaseoTaskSource(client);
  const board = await source.rpc("list");
  const pending = source.rpc("watch", { since: board.sig, waitMs: 5_000 });
  client.push({ kind: "upsert", agent: raw("b", { status: "running" }) });
  const next = await pending;
  assert.notEqual(next.sig, board.sig);
  assert.ok(next.tasks.some((task) => task.threadId === "b"));
  assert.equal((await source.rpc("watch", { since: "stale", waitMs: 5_000 })).sig, next.sig, "签名过期立即返回");
  const timeout = await source.rpc("watch", { since: next.sig, waitMs: 5 });
  assert.equal(timeout.sig, next.sig);
  const controller = new AbortController();
  const aborted = source.rpc("watch", { since: next.sig, waitMs: 5_000 }, { signal: controller.signal });
  controller.abort();
  await assert.rejects(aborted, (error) => error.code === "ABORTED");
  client.push({ kind: "remove", agentId: "b" });
  assert.equal(source.board().tasks.some((task) => task.threadId === "b"), false);
  source.dispose();
});

test("点任务 / 去处理：优先 composers({agentId}).focus() 切到左边对话（不关抽屉、不打开页面）；没有 composer 才打开跳转页", async () => {
  const client = fakeClient([raw("a")]);
  const source = createPaseoTaskSource(client, { jumpScreenId: "jump" });
  assert.deepEqual(await source.threads.reveal("a"), { ok: true });
  assert.deepEqual(await source.rpc("open", { threadId: "a" }), { ok: true });
  assert.equal(await source.focusAgent("a"), true);
  assert.deepEqual(client.log.focus, ["a", "a", "a"]);
  assert.deepEqual(client.log.screens, []);
  assert.equal(source.threads.trace, false, "没有会话 Trace 浮层");
  assert.equal(source.threads.current(), null);
  assert.equal(source.threads.projectLabel("/Users/x/projects/shop"), "shop");
  source.dispose();

  const bare = fakeClient([raw("a")], { composer: false });
  const fallback = createPaseoTaskSource(bare, { jumpScreenId: "jump" });
  assert.deepEqual(await fallback.threads.reveal("a"), { ok: false }, "reveal 只切对话，不跳页面");
  assert.equal(await fallback.focusAgent("a"), true);
  assert.equal(bare.log.screens.length, 1);
  assert.equal(bare.log.screens[0].screenId, "jump");
  assert.equal(bare.log.screens[0].params.agentId, "a");
  assert.equal(typeof bare.log.screens[0].params.nonce, "string");
  fallback.dispose();
});

test("同步：先订阅增量再 list；首份快照之前到的增量不丢；分页取完", async () => {
  const log = { lists: [] };
  let updates = null;
  let resolveFirst;
  const client = {
    paseo: {
      agents: {
        subscribe: (handler) => {
          updates = handler;
          return () => {};
        },
        list: (options) => {
          log.lists.push(options);
          if (!options.page?.cursor) return new Promise((resolve) => (resolveFirst = resolve));
          return Promise.resolve({ entries: [{ agent: raw("p2") }], pageInfo: { nextCursor: null } });
        },
        ref: () => ({ setMetadata: async () => {} }),
      },
    },
    composers: () => [],
    openScreen: () => {},
  };
  const source = createPaseoTaskSource(client, { listReadyWaitMs: 1_000 });
  updates({ kind: "upsert", agent: raw("early", { status: "running" }) });
  resolveFirst({ entries: [{ agent: raw("p1") }], pageInfo: { nextCursor: "c2" }, subscription: null });
  const board = await source.rpc("list");
  assert.deepEqual(board.tasks.map((task) => task.threadId).sort(), ["early", "p1", "p2"]);
  assert.deepEqual(log.lists[0], { subscribe: {}, page: { limit: log.lists[0].page.limit } });
  assert.equal(log.lists[1].page.cursor, "c2");
  source.dispose();
});

test("R[04] 首次 list 失败：看板报 TASKS_UNAVAILABLE（不当作没有任务），按退避重试成功后恢复；失败期间不攒增量日志", async () => {
  const lists = [];
  const errors = [];
  let updates = null;
  let fail = true;
  const client = {
    paseo: {
      agents: {
        subscribe: (handler) => {
          updates = handler;
          return () => {};
        },
        list: (options) => {
          lists.push(options);
          if (fail) return Promise.reject(new Error("daemon not ready"));
          return Promise.resolve({ entries: [{ agent: raw("a1") }], pageInfo: { nextCursor: null }, subscription: null });
        },
        ref: () => ({ setMetadata: async () => {} }),
      },
    },
    composers: () => [],
    openScreen: () => {},
  };
  const source = createPaseoTaskSource(client, { retryBaseMs: 5, listReadyWaitMs: 1_000, onError: (error) => errors.push(error) });
  await assert.rejects(source.rpc("list"), (error) => error.code === "TASKS_UNAVAILABLE", "首次失败不返回空看板");
  assert.equal(errors.length, 1);
  updates({ kind: "upsert", agent: raw("during-outage", { status: "running" }) });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(lists.length >= 2, "失败后自动重试");
  fail = false;
  await new Promise((resolve) => setTimeout(resolve, 120));
  const board = await source.rpc("list");
  assert.deepEqual(board.tasks.map((task) => task.threadId), ["a1"], "重试成功后看板恢复，以新快照为准（失败期间的增量没有被攒下来重放）");
  const retries = lists.length;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(lists.length, retries, "成功后不再重试");
  source.dispose();
});

test("R[04] 分页失败：丢弃本轮快照与日志并重试，成功后用完整的新快照", async () => {
  const lists = [];
  let pageFails = 1;
  const client = {
    paseo: {
      agents: {
        subscribe: () => () => {},
        list: (options) => {
          lists.push(options);
          if (!options.page?.cursor) return Promise.resolve({ entries: [{ agent: raw("p1") }], pageInfo: { nextCursor: "c2" }, subscription: null });
          if (pageFails-- > 0) return Promise.reject(new Error("page 2 timeout"));
          return Promise.resolve({ entries: [{ agent: raw("p2") }], pageInfo: { nextCursor: null } });
        },
        ref: () => ({ setMetadata: async () => {} }),
      },
    },
    composers: () => [],
    openScreen: () => {},
  };
  const source = createPaseoTaskSource(client, { retryBaseMs: 5, listReadyWaitMs: 1_000, onError: () => {} });
  await assert.rejects(source.rpc("list"), (error) => error.code === "TASKS_UNAVAILABLE");
  await new Promise((resolve) => setTimeout(resolve, 60));
  const board = await source.rpc("list");
  assert.deepEqual(board.tasks.map((task) => task.threadId).sort(), ["p1", "p2"]);
  assert.equal(lists.filter((options) => !options.page?.cursor).length, 2, "重新带订阅 list 一次");
  source.dispose();
});

test("R[07] 置顶：threads.pinnable 告诉原版任务行显示置顶按钮；pin 写 / 清 PIN_KEY 并校验参数", async () => {
  const client = fakeClient([raw("a")]);
  const source = createPaseoTaskSource(client, {});
  assert.equal(source.threads.pinnable, true);
  await source.rpc("list");
  await source.rpc("pin", { threadId: "a", pinned: true });
  await source.rpc("pin", { threadId: "a", pinned: false });
  assert.equal(client.log.metadata.length, 2);
  assert.equal(client.log.metadata[0][0], "a");
  assert.equal(typeof client.log.metadata[0][1][PIN_KEY], "string");
  assert.ok(!Number.isNaN(Date.parse(client.log.metadata[0][1][PIN_KEY])));
  assert.deepEqual(client.log.metadata[1], ["a", { [PIN_KEY]: null }]);
  await assert.rejects(source.rpc("pin", { threadId: "", pinned: true }));
  await assert.rejects(source.rpc("pin", { threadId: "a", pinned: "yes" }));
  source.dispose();
});
