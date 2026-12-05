import assert from "node:assert/strict";
import { test } from "node:test";
import { AttentionHub, agentLabel, alertLevelFor, permissionEvent, turnEvent } from "../server/attention.ts";
import { DEFAULT_SETTINGS } from "../shared/contracts.ts";

const AT = new Date("2026-12-03T10:00:00.000Z");
const agent = { id: "agent-1234567890", workspaceId: "ws-1", title: "重构播放器", background: false };

function createHub(settings = DEFAULT_SETTINGS, { notifyFails = false } = {}) {
  const notifications = [];
  const broadcasts = [];
  const hub = new AttentionHub({
    getSettings: () => settings,
    notify: async (input) => {
      if (notifyFails) throw new Error("offline");
      notifications.push(input);
      return { status: "sent", notificationId: `n${notifications.length}` };
    },
    broadcast: (event) => {
      broadcasts.push(event);
      return 2;
    },
    now: () => AT,
    log: () => {},
  });
  return { hub, notifications, broadcasts };
}

test("事件：审批 / 提问 / 计划各有文案，后台 agent 不提醒", () => {
  const tool = permissionEvent(agent, { id: "r1", kind: "tool", name: "Bash", title: "运行 npm test" }, AT);
  assert.equal(tool.id, "perm:agent-1234567890:r1");
  assert.equal(tool.kind, "permission");
  assert.equal(tool.body, "等你审批：运行 npm test");
  assert.equal(tool.title, "重构播放器");
  assert.equal(tool.at, AT.toISOString());

  assert.equal(permissionEvent(agent, { id: "r2", kind: "question", name: "ask" }, AT).kind, "question");
  assert.match(permissionEvent(agent, { id: "r3", kind: "plan", name: "plan" }, AT).body, /^等你确认计划/);
  assert.equal(permissionEvent({ ...agent, background: true }, { id: "r4", kind: "tool", name: "x" }, AT), null);
  assert.equal(agentLabel({ id: "abcdef0123456789", title: null }), "Agent abcdef01");
});

test("事件：回合结束区分完成 / 失败，取消的回合不提醒", () => {
  assert.equal(turnEvent(agent, "turn-1", { kind: "completed" }, AT).body, "已完成");
  const failed = turnEvent(agent, "turn-2", { kind: "failed", error: { message: "rate limited" } }, AT);
  assert.equal(failed.kind, "failed");
  assert.equal(failed.body, "失败：rate limited");
  assert.equal(turnEvent(agent, "turn-3", { kind: "canceled", reason: "user" }, AT), null);
  assert.equal(turnEvent({ ...agent, background: true }, "turn-4", { kind: "completed" }, AT), null);
});

test("级别：任务关闭时一律不提醒；审批与完成各用自己的级别", () => {
  assert.equal(alertLevelFor(DEFAULT_SETTINGS, "permission"), "pause");
  assert.equal(alertLevelFor(DEFAULT_SETTINGS, "question"), "pause");
  assert.equal(alertLevelFor(DEFAULT_SETTINGS, "done"), "notify");
  assert.equal(alertLevelFor({ ...DEFAULT_SETTINGS, alertDone: "off" }, "failed"), "off");
  assert.equal(alertLevelFor({ ...DEFAULT_SETTINGS, tasks: false }, "permission"), "off");
});

test("投递：先推给播放面板（pause 级别带暂停），再发可跳转到 agent 的系统通知", async () => {
  const { hub, notifications, broadcasts } = createHub();
  const result = await hub.onPermission(agent, { id: "r1", kind: "tool", name: "Bash" });
  assert.deepEqual(result, { level: "pause", delivered: 2, notification: "sent" });
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].pause, true);
  assert.deepEqual(notifications[0], {
    title: "重构播放器",
    body: "等你审批：Bash",
    key: "perm:agent-1234567890:r1",
    open: { type: "agent", agentId: "agent-1234567890" },
    data: { agentId: "agent-1234567890", kind: "permission" },
  });

  const done = await hub.onTurnAfter(agent, "t1", { kind: "completed" });
  assert.equal(done.level, "notify");
  assert.equal(broadcasts[1].pause, false, "notify 级别只提醒不暂停");
});

test("去重：同一审批 / 同一回合只处理一次；force 用于测试提醒", async () => {
  const { hub, notifications } = createHub();
  const request = { id: "r1", kind: "tool", name: "Bash" };
  assert.ok(await hub.onPermission(agent, request));
  assert.equal(await hub.onPermission(agent, request), null);
  assert.ok(await hub.onTurnAfter(agent, "t1", { kind: "completed" }));
  assert.equal(await hub.onTurnAfter(agent, "t1", { kind: "completed" }), null);
  assert.equal(notifications.length, 2);

  const event = { id: "test:1", kind: "permission", agentId: "a", workspaceId: null, title: "t", body: "b", pause: false, at: AT.toISOString() };
  assert.ok(await hub.deliver(event, { force: true }));
  assert.ok(await hub.deliver(event, { force: true }));
  assert.equal(notifications.length, 4);
});

test("去重表有上限，超出后淘汰最早的记录", async () => {
  const notifications = [];
  const hub = new AttentionHub({
    getSettings: () => DEFAULT_SETTINGS,
    notify: async (input) => (notifications.push(input), { status: "sent", notificationId: "n" }),
    broadcast: () => 0,
    dedupeLimit: 2,
  });
  for (const id of ["r1", "r2", "r3"]) await hub.onPermission(agent, { id, kind: "tool", name: "x" });
  assert.ok(await hub.onPermission(agent, { id: "r1", kind: "tool", name: "x" }), "r1 已被淘汰，可以再次提醒");
  assert.equal(await hub.onPermission(agent, { id: "r3", kind: "tool", name: "x" }), null);
});

test("关闭提醒时既不广播也不发通知；通知失败不影响面板暂停", async () => {
  const off = createHub({ ...DEFAULT_SETTINGS, alertAttention: "off" });
  assert.deepEqual(await off.hub.onPermission(agent, { id: "r1", kind: "tool", name: "x" }), { level: "off", delivered: 0, notification: "skipped" });
  assert.equal(off.broadcasts.length + off.notifications.length, 0);

  const failing = createHub(DEFAULT_SETTINGS, { notifyFails: true });
  const result = await failing.hub.onPermission(agent, { id: "r1", kind: "tool", name: "x" });
  assert.deepEqual(result, { level: "pause", delivered: 2, notification: "failed" });
  assert.equal(failing.broadcasts.length, 1);
});

test("AttentionFeed：companion.attention 订阅者各收一份；退订后不再收；单个推送失败不影响其它；dispose 后不再登记", async () => {
  const { AttentionFeed } = await import("../server/attention.ts");
  const feed = new AttentionFeed();
  const a = [];
  const b = [];
  const stopA = feed.add((event) => a.push(event.id));
  feed.add((event) => b.push(event.id));
  feed.add(() => {
    throw new Error("断开的订阅");
  });
  feed.add(async () => {
    throw new Error("异步失败");
  });
  const event = permissionEvent(agent, { id: "r1", kind: "tool", name: "Bash", title: "rm" }, AT);
  assert.equal(feed.broadcast(event), 3, "同步抛错的订阅不计数");
  stopA();
  feed.broadcast({ ...event, id: "second" });
  assert.deepEqual(a, [event.id]);
  assert.deepEqual(b, [event.id, "second"]);
  assert.equal(feed.size, 3);
  feed.dispose();
  assert.equal(feed.size, 0);
  assert.equal(feed.broadcast(event), 0);
  const late = feed.add(() => assert.fail("dispose 后不应再推送"));
  late();
  assert.equal(feed.size, 0);
});
