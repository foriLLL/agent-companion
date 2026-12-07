// 全局抽屉里原版任务看板的数据源（client/drawer-tasks.ts）：Paseo Agent → 原版看板任务；置顶 / 完成写 Agent metadata；
// 点任务优先 composers().focus() 切到左边对话，切不过去才打开跳转页；悬停 Trace 按需订阅 timeline（见 trace.spec.mjs）。
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ADDED_KEY,
  BOARD_LIMIT,
  TASK_COLOR_KEY,
  TASK_NAME_KEY,
  boardOrderKey,
  boardTasks,
  createPaseoTaskSource,
  isAddedAgent,
  isHandledAgent,
  isOnBoard,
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

test("排序与截断：置顶在前，然后按加入看板的先后（ADDED_KEY，没有就是创建时间，新的在前），与最近活动无关；重要任务不被截断", () => {
  const tasks = boardTasks([
    raw("b-old", { createdAt: iso(-50), lastUserMessageAt: iso(-1), attentionTimestamp: iso(-1) }),
    raw("a-new", { createdAt: iso(-5) }),
    raw("c-readded", { createdAt: iso(-500), metadata: { [ADDED_KEY]: iso(-2) } }),
    raw("pinned", { createdAt: iso(-90), metadata: { [PIN_KEY]: iso(-1) } }),
  ]);
  assert.deepEqual(tasks.map((task) => task.threadId), ["pinned", "c-readded", "a-new", "b-old"]);
  assert.equal(tasks[0].pinned, true);
  assert.equal(boardOrderKey(raw("x", { createdAt: iso(-7) })), Date.parse(iso(-7)));
  assert.equal(boardOrderKey(raw("x", { createdAt: iso(-7), metadata: { [ADDED_KEY]: iso(-3) } })), Date.parse(iso(-3)));

  const many = Array.from({ length: BOARD_LIMIT + 10 }, (_, index) => raw(`idle-${index}`, { createdAt: iso(-index) }));
  many.push(raw("ask", { requiresAttention: true, attentionReason: "permission", createdAt: iso(-999) }));
  const limited = boardTasks(many);
  assert.equal(limited.length, BOARD_LIMIT);
  assert.ok(limited.some((task) => task.threadId === "ask"), "最旧的待审批任务也保留");
});

test("点击不跳序：点开需要关注的 Agent（Paseo 清掉 requiresAttention / attentionReason / attentionTimestamp，刷新 updatedAt）后看板顺序完全不变", async () => {
  const agents = [
    raw("asking", { createdAt: iso(-10), requiresAttention: true, attentionReason: "permission", attentionTimestamp: iso(-1), pendingPermissions: [{ kind: "question", title: "Q" }] }),
    raw("finished", { createdAt: iso(-40), requiresAttention: true, attentionReason: "finished", attentionTimestamp: iso(-2), lastUserMessageAt: iso(-30) }),
    raw("closed-finished", { status: "closed", createdAt: iso(-20), requiresAttention: true, attentionReason: "finished", attentionTimestamp: iso(-3) }),
    raw("failed", { status: "error", createdAt: iso(-30), requiresAttention: true, attentionReason: "error", attentionTimestamp: iso(-4) }),
    raw("running", { status: "running", createdAt: iso(-50) }),
    raw("read", { createdAt: iso(-25) }),
    raw("pinned", { createdAt: iso(-90), metadata: { [PIN_KEY]: iso(-80) } }),
  ];
  const client = fakeClient(agents);
  const source = createPaseoTaskSource(client, { currentPollMs: 0 });
  await source.rpc("list");
  const ids = () => source.board().tasks.map((task) => task.threadId);
  const before = ids();
  assert.deepEqual(before, ["pinned", "asking", "closed-finished", "read", "failed", "finished", "running"]);
  assert.equal(source.board().tasks.find((task) => task.threadId === "finished").unread, true);
  for (const agent of agents) {
    // 点开 = Paseo 的 clear_agent_attention：需要关注的标记与时间清空，updatedAt 刷新（审批要你点了才算处理，不清）。
    if (agent.attentionReason === "permission") continue;
    client.push({ kind: "upsert", agent: { ...agent, requiresAttention: false, attentionReason: null, attentionTimestamp: null, updatedAt: iso(5) } });
    await source.rpc("seen", { threadId: agent.id });
    assert.deepEqual(ids(), before, `点开 ${agent.id} 后顺序不变`);
  }
  const after = Object.fromEntries(source.board().tasks.map((task) => [task.threadId, [task.status, task.unread]]));
  assert.deepEqual(after.finished, ["idle", false], "未读提醒随点开消失");
  assert.deepEqual(after["closed-finished"], ["stopped", false], "已关闭的会话看过后从「已回复」变成「已停止」，位置照旧");
  source.dispose();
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
  await assert.rejects(source.rpc("trace", { threadId: "a" }), (error) => error.code === "TRACE_UNAVAILABLE", "宿主没有 timeline 时 Trace 报不可用");
  await assert.rejects(source.rpc("trace", { threadId: "a", since: 3 }), (error) => error.code === "BAD_REQUEST");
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
  assert.equal(source.threads.trace, true, "任务行悬停弹出会话 Trace");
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

// ── 实机问题回归（Paseo 0.19.2）─────────────────────────────────────────────

/**
 * 按 Paseo 0.19.2 web 端 OwnedSubscription（@getpaseo/client connection/owned.js 的 observe）写的假订阅：
 * ready 解析为 fetch_agents_response 的 payload；subscribe() 同步把同一份快照对象重放给后来的观察者，再补发缓冲的增量；
 * 插件 API 的 agents.list({ subscribe }) 返回 { ...await ready, subscription }（浅拷贝，entries 是同一个数组）。
 */
function ownedSubscription(payload, { replay = true } = {}) {
  const observers = new Set();
  let snapshot = payload;
  return {
    subscriptionId: payload.subscriptionId,
    ready: Promise.resolve(payload),
    released: 0,
    subscribe(observer) {
      observers.add(observer);
      if (replay && snapshot) observer.snapshot(snapshot);
      return () => observers.delete(observer);
    },
    release() {
      this.released += 1;
      return Promise.resolve();
    },
    /** 断线重连后的新快照：新的 requestId、新的 entries 数组。 */
    reconnect(next) {
      snapshot = next;
      for (const observer of observers) observer.snapshot(next);
    },
  };
}

function realProtocolClient(agents, options = {}) {
  const log = { metadata: [], lists: [] };
  let updates = null;
  const payload = {
    requestId: "req-1",
    subscriptionId: "sub-1",
    // 真实条目是 { agent, project }。
    entries: agents.map((agent) => ({ agent, project: { projectKey: "p", projectName: "shop", checkout: { cwd: agent.cwd } } })),
    pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
  };
  const subscription = ownedSubscription(payload, options);
  const client = {
    log,
    subscription,
    push: (update) => updates?.(update),
    paseo: {
      agents: {
        subscribe(handler) {
          updates = handler;
          return () => {};
        },
        list: async (input) => {
          log.lists.push(input);
          const ready = await subscription.ready;
          return { ...ready, subscription };
        },
        ref: (id) => ({
          setMetadata: async (patch) => {
            log.metadata.push([id, patch]);
          },
        }),
      },
    },
    composers: () => [],
    openScreen: () => {},
  };
  return client;
}

test("实机回归 #1：0.19.2 真实协议（{agent, project} 条目、订阅同步重放同一份快照）首屏即列出全部前台 Agent，重放不重复对账", async () => {
  const agents = ["a", "b", "c", "d", "e", "f", "g"].map((id, index) => raw(id, { status: index % 2 ? "running" : "idle", lastUserMessageAt: iso(-index) }));
  const client = realProtocolClient(agents);
  const source = createPaseoTaskSource(client, { listReadyWaitMs: 1_000 });
  const board = await source.rpc("list");
  assert.equal(board.tasks.length, 7, "首份快照就是全部 7 个，不等 agent_update");
  assert.equal(board.revision, 1, "订阅重放的是同一份快照：只对账一次");
  // list 返回之后、订阅重放之前到的增量不丢（重放被认出来跳过，不会用旧快照覆盖新状态）。
  client.push({ kind: "upsert", agent: raw("h", { status: "running" }) });
  assert.equal(source.board().tasks.length, 8);
  // 断线重连：新的快照照常全量对账。
  client.subscription.reconnect({ requestId: "req-2", subscriptionId: "sub-2", entries: [{ agent: raw("a") }], pageInfo: { nextCursor: null } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(source.board().tasks.map((task) => task.threadId), ["a"]);
  source.dispose();
  assert.equal(client.subscription.released, 1);
});

test("实机回归 #1：订阅对象不重放快照（其他宿主版本）时，首屏仍用 list 的返回值列出全部 Agent", async () => {
  const client = realProtocolClient([raw("a"), raw("b"), raw("c")], { replay: false });
  const source = createPaseoTaskSource(client, { listReadyWaitMs: 1_000 });
  const board = await source.rpc("list");
  assert.deepEqual(board.tasks.map((task) => task.threadId).sort(), ["a", "b", "c"]);
  source.dispose();
});

test("实机回归 #1：首屏为空的真实原因——7 个 Agent 都带 08:11 的 handledAt（点过 ✓）；只有之后又有动静的回到看板", () => {
  const handled = (minutes) => ({ [HANDLED_KEY]: iso(minutes) });
  // 与实机 metadata 同构：handledAt 在 08:11（这里 -20 分钟），其中一个在之后（-5 分钟）收到新消息。
  const agents = [
    raw("router", { status: "running", createdAt: iso(-3000), lastUserMessageAt: iso(-25), metadata: handled(-20) }),
    raw("handoff1", { createdAt: iso(-2000), lastUserMessageAt: iso(-300), metadata: handled(-20) }),
    raw("handoff2", { createdAt: iso(-2000), lastUserMessageAt: iso(-60), metadata: handled(-20) }),
    raw("closed", { status: "closed", createdAt: iso(-4000), lastUserMessageAt: iso(-1000), metadata: handled(-20) }),
    raw("agy", { createdAt: iso(-1500), lastUserMessageAt: iso(-200), metadata: handled(-20) }),
  ];
  assert.equal(boardTasks(agents).length, 0, "全部移出过、之后没动静：看板为空（不是协议问题）");
  agents[0] = { ...agents[0], lastUserMessageAt: iso(-5) };
  assert.deepEqual(boardTasks(agents).map((task) => task.threadId), ["router"], "发消息后只有这一个回来");
});

/** composers 的假实现：与 0.19.2 一样，同一时刻 { focused: true } 与 { agentId } 对同一个会话返回同一个对象。 */
function withComposers(client, initial) {
  const composers = new Map();
  const composerFor = (id) => {
    if (!composers.has(id)) composers.set(id, { focus: async () => (state.focused = id) });
    return composers.get(id);
  };
  const state = { focused: initial, calls: 0 };
  client.composers = (selector) => {
    state.calls += 1;
    const id = "agentId" in selector ? selector.agentId : state.focused;
    return id ? [composerFor(id)] : [];
  };
  return state;
}

test("实机回归 #2：threads.current() 认出当前打开的会话（composers 同一对象），切换时通知卡片；焦点信号与轮询都会重新识别", async () => {
  const client = realProtocolClient([raw("a", { title: "修复看板" }), raw("b"), raw("bg", { background: true })]);
  const focus = withComposers(client, "a");
  let signal = null;
  const source = createPaseoTaskSource(client, {
    listReadyWaitMs: 1_000,
    currentPollMs: 0,
    focusSignals: (listener) => {
      signal = listener;
      return () => (signal = null);
    },
  });
  await source.rpc("list");
  let renders = 0;
  const stop = source.threads.subscribe(() => (renders += 1));
  assert.deepEqual(source.threads.current(), { id: "a", title: "修复看板", projectId: "/Users/x/projects/shop" });
  assert.equal(typeof signal, "function", "卡片挂着时监听焦点信号");
  focus.focused = "b";
  signal();
  assert.equal(source.threads.current().id, "b");
  assert.equal(renders, 1, "当前会话变了才通知");
  signal();
  assert.equal(renders, 1, "没变不通知");
  focus.focused = "bg";
  signal();
  assert.equal(source.threads.current(), null, "后台 Agent 不算可加入的当前会话");
  focus.focused = null;
  signal();
  assert.equal(source.threads.current(), null);
  // 点看板里的任务切过去后立即重新识别。
  await source.rpc("open", { threadId: "a" });
  assert.equal(source.threads.current().id, "a");
  stop();
  assert.equal(signal, null, "卡片卸载后不再监听");
  source.dispose();
});

test("实机回归 #2：卡片挂着时按 currentPollMs 轮询当前会话（键盘切标签等没有页面信号的情况）", async () => {
  const client = realProtocolClient([raw("a"), raw("b")]);
  const focus = withComposers(client, "a");
  const source = createPaseoTaskSource(client, { listReadyWaitMs: 1_000, currentPollMs: 5 });
  await source.rpc("list");
  let renders = 0;
  const stop = source.threads.subscribe(() => (renders += 1));
  assert.equal(source.threads.current().id, "a");
  focus.focused = "b";
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(source.threads.current().id, "b");
  assert.ok(renders >= 1);
  stop();
  const calls = focus.calls;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(focus.calls, calls, "卡片卸载后停止轮询");
  source.dispose();
});

test("实机回归 #2：「+ 加入看板」——移出过的当前会话不在看板时 current() 不在 board 里；add 清 HANDLED_KEY、写 ADDED_KEY，立即回到看板", async () => {
  const client = realProtocolClient([raw("a", { metadata: { [HANDLED_KEY]: iso(10) } }), raw("b")]);
  withComposers(client, "a");
  const source = createPaseoTaskSource(client, { listReadyWaitMs: 1_000, currentPollMs: 0 });
  const before = await source.rpc("list");
  const stop = source.threads.subscribe(() => {});
  assert.equal(source.threads.current().id, "a");
  assert.equal(before.tasks.some((task) => task.threadId === "a"), false, "原版卡片据此显示「+ 加入当前会话」");
  const after = await source.rpc("add", { threadId: "a", title: "x", projectId: null });
  assert.equal(after.tasks.some((task) => task.threadId === "a"), true);
  const [id, patch] = client.log.metadata.at(-1);
  assert.equal(id, "a");
  assert.equal(patch[HANDLED_KEY], null);
  assert.ok(Number.isFinite(Date.parse(patch[ADDED_KEY])));
  await assert.rejects(source.rpc("add", { threadId: "nope" }), (error) => error.code === "NOT_FOUND");
  await assert.rejects(source.rpc("add", {}), (error) => error.code === "BAD_REQUEST");
  stop();
  source.dispose();
});

test("实机回归 #2：tasksAutoAdd 关（手动精选）只列加入过的；✓ 移出即消失、撤销放回；setAutoAdd 立即切换", async () => {
  const client = realProtocolClient([raw("auto", { status: "running" }), raw("picked")]);
  withComposers(client, "picked");
  const source = createPaseoTaskSource(client, { listReadyWaitMs: 1_000, autoAdd: false, currentPollMs: 0 });
  assert.deepEqual((await source.rpc("list")).tasks, [], "手动精选：没加入过的（哪怕在运行）都不列");
  await source.rpc("add", { threadId: "picked" });
  assert.deepEqual(source.board().tasks.map((task) => task.threadId), ["picked"]);
  const removed = await source.rpc("remove", { threadId: "picked" });
  assert.deepEqual(removed.tasks, []);
  await source.rpc("restore", { task: removed.removed.task, index: 0 });
  assert.deepEqual(source.board().tasks.map((task) => task.threadId), ["picked"], "撤销：加入标记还在，放回看板");
  source.setAutoAdd(true);
  assert.deepEqual(source.board().tasks.map((task) => task.threadId).sort(), ["auto", "picked"]);
  source.setAutoAdd(false);
  assert.deepEqual(source.board().tasks.map((task) => task.threadId), ["picked"]);
  source.dispose();
});

test("isOnBoard：自动模式看移出后有没有新动静，加入后再移出以移出为准；手动模式只看加入是否晚于移出", () => {
  const agent = (metadata, extra = {}) => raw("x", { lastUserMessageAt: iso(0), metadata, ...extra });
  assert.equal(isOnBoard(agent({})), true);
  assert.equal(isOnBoard(agent({}), false), false);
  assert.equal(isOnBoard(agent({ [HANDLED_KEY]: iso(1) })), false);
  assert.equal(isOnBoard(agent({ [HANDLED_KEY]: iso(-1) })), true, "移出后又有新动静");
  assert.equal(isOnBoard(agent({ [HANDLED_KEY]: iso(-1) }), false), false, "手动模式不因新动静自动回来");
  assert.equal(isAddedAgent(agent({ [ADDED_KEY]: iso(2), [HANDLED_KEY]: iso(1) })), true);
  assert.equal(isAddedAgent(agent({ [ADDED_KEY]: iso(1), [HANDLED_KEY]: iso(2) })), false);
  assert.equal(isOnBoard(agent({ [ADDED_KEY]: iso(1), [HANDLED_KEY]: iso(2) }), false), false);
  assert.equal(isOnBoard(agent({ [ADDED_KEY]: iso(2) }, { background: true })), false, "后台 Agent 永不上看板");
  assert.equal(isOnBoard(agent({ [ADDED_KEY]: iso(2) }, { archivedAt: iso(3) }), false), false);
});

test("子 Agent 状态聚合：父任务 idle 但派发了运行中 / 待审批子 Agent（或后台命令）时，看板保持进行中 / 待确认并显示子任务状态", () => {
  const parent = raw("parent-1", {
    title: "新链路上线->优化知识采集->评测",
    status: "idle",
    metadata: { [ADDED_KEY]: iso(1) },
  });
  const childRunning = raw("child-1", {
    title: "[BOE发版] ecam-agent Web 部署 MR !60",
    status: "running",
    labels: { "paseo.parent-agent-id": "parent-1" },
  });
  const childRunning2 = raw("child-2", {
    title: "单元测试",
    status: "running",
    parentAgentId: "parent-1",
  });
  const grandchildRunning = raw("grandchild-1", {
    title: "深层子任务",
    status: "running",
    labels: { "paseo.parent-agent-id": "child-idle" },
  });
  const childIdle = raw("child-idle", {
    title: "中间协调者",
    status: "idle",
    labels: { "paseo.parent-agent-id": "parent-1" },
  });
  const childArchived = raw("child-arch", {
    title: "已归档子任务",
    status: "running",
    archivedAt: iso(2),
    labels: { "paseo.parent-agent-id": "parent-1" },
  });

  // 单个运行中子 Agent：手动精选模式只显示父任务，父任务保持 running，activity 带子任务标题。
  let board = boardTasks([parent, childRunning], "zh-CN", false);
  assert.equal(board.length, 1);
  assert.equal(board[0].status, "running");
  assert.equal(board[0].activity, "子任务运行中 · [BOE发版] ecam-agent Web 部署 MR !60");

  // 多个运行中子 Agent：显示计数。
  board = boardTasks([parent, childRunning, childRunning2], "zh-CN", false);
  assert.equal(board[0].status, "running");
  assert.equal(board[0].activity, "2 个子任务运行中");

  // 多层嵌套（孙子 Agent 在跑）：一样归到父任务。
  board = boardTasks([parent, childIdle, grandchildRunning], "zh-CN", false);
  assert.equal(board[0].status, "running");
  assert.equal(board[0].activity, "子任务运行中 · 深层子任务");

  // 已归档子 Agent 不计入。
  board = boardTasks([parent, childArchived], "zh-CN", false);
  assert.equal(board[0].status, "idle");
  assert.equal(board[0].activity, null);

  // 子 Agent 卡在审批：父任务直接提升为 asking + 未读，摘要带审批内容，防止漏审。
  const childAsking = raw("child-ask", {
    title: "部署脚本",
    status: "idle",
    requiresAttention: true,
    attentionReason: "permission",
    pendingPermissions: [{ title: "执行 rm -rf" }],
    labels: { "paseo.parent-agent-id": "parent-1" },
  });
  board = boardTasks([parent, childRunning, childAsking], "zh-CN", false);
  assert.equal(board[0].status, "asking");
  assert.equal(board[0].unread, true);
  assert.equal(board[0].summary, "子任务等你审批：执行 rm -rf");

  // 后台命令（backgroundWork.count > 0）：父任务 idle 时同样保持 running。
  const parentWithBg = { ...parent, backgroundWork: { count: 2 } };
  board = boardTasks([parentWithBg], "zh-CN", false);
  assert.equal(board[0].status, "running");
  assert.equal(board[0].activity, "2 个后台任务运行中");

  // 循环父指针保护：不死循环。
  const loopA = raw("loop-a", { status: "idle", parentAgentId: "loop-b", metadata: { [ADDED_KEY]: iso(1) } });
  const loopB = raw("loop-b", { status: "running", parentAgentId: "loop-a" });
  board = boardTasks([loopA, loopB], "zh-CN", false);
  assert.equal(board[0].status, "running");
});
