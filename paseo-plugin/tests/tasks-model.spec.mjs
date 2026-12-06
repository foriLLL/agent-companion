import assert from "node:assert/strict";
import { test } from "node:test";
import { createTargetId } from "../client/ids.ts";
import {
  HANDLED_KEY,
  PIN_KEY,
  badgesFromCounts,
  compareTasks,
  isHandled,
  decideJump,
  nextInRotation,
  nextPendingAgent,
  taskGroup,
  workspaceBadges,
} from "../client/tasks-model.ts";

function agent(id, patch = {}) {
  return {
    id,
    status: "idle",
    requiresAttention: false,
    attentionReason: null,
    background: false,
    lastActivityAt: "2026-12-03T10:00:00.000Z",
    metadata: {},
    ...patch,
  };
}

test("分组：待处理 → 进行中 → 失败 → 已完成 → 其他", () => {
  assert.equal(taskGroup(agent("a", { requiresAttention: true, attentionReason: "permission", status: "running" })), "pending");
  assert.equal(taskGroup(agent("b", { status: "running" })), "running");
  assert.equal(taskGroup(agent("c", { status: "initializing" })), "running");
  assert.equal(taskGroup(agent("d", { status: "error" })), "failed");
  assert.equal(taskGroup(agent("e", { requiresAttention: true, attentionReason: "error" })), "failed");
  assert.equal(taskGroup(agent("f", { requiresAttention: true, attentionReason: "finished" })), "done");
  assert.equal(taskGroup(agent("g")), "done");
  assert.equal(taskGroup(agent("h", { status: "closed" })), "other");
});

test("标记已处理：之后没有新动静就归到其他，有新动静回到原分组", () => {
  const handled = agent("a", { status: "error", metadata: { [HANDLED_KEY]: "2026-12-03T11:00:00.000Z" } });
  assert.equal(isHandled(handled), true);
  assert.equal(taskGroup(handled), "other");
  const active = { ...handled, lastActivityAt: "2026-12-03T12:00:00.000Z" };
  assert.equal(isHandled(active), false);
  assert.equal(taskGroup(active), "failed");
  assert.equal(isHandled(agent("b", { metadata: { [HANDLED_KEY]: "not a date" } })), false);
});

test("排序：分组优先，组内置顶在前，再按创建时间（新建的在前），不看最近活动", () => {
  const list = [
    agent("old", { createdAt: "2026-12-01T00:00:00.000Z", lastActivityAt: "2026-12-05T00:00:00.000Z" }),
    agent("new", { createdAt: "2026-12-03T00:00:00.000Z" }),
    agent("pinned", { createdAt: "2026-11-01T00:00:00.000Z", metadata: { [PIN_KEY]: "2026-12-01T00:00:00.000Z" } }),
    agent("running", { status: "running" }),
    agent("pending", { requiresAttention: true, attentionReason: "permission" }),
  ];
  assert.deepEqual(list.sort(compareTasks).map((item) => item.id), ["pending", "running", "pinned", "new", "old"]);
});

test("跳到下一个待处理：按看板顺序轮转，跳过后台 agent", () => {
  const pending = (id, at) => agent(id, { requiresAttention: true, attentionReason: "permission", createdAt: at });
  const list = [
    pending("a", "2026-12-03T10:00:00.000Z"),
    pending("b", "2026-12-03T11:00:00.000Z"),
    agent("bg", { requiresAttention: true, attentionReason: "permission", background: true }),
    agent("idle"),
  ];
  assert.equal(nextPendingAgent(list, null).id, "b");
  assert.equal(nextPendingAgent(list, "b").id, "a");
  assert.equal(nextPendingAgent(list, "a").id, "b");
  assert.equal(nextPendingAgent(list, "gone").id, "b");
  assert.equal(nextPendingAgent([agent("idle")], null), null);
  assert.equal(nextInRotation([], "x"), null);
});

test("点击不跳序：点开刚完成的任务（Paseo 清掉 requiresAttention / attentionReason，并刷新 updatedAt = lastActivityAt）不换组、不换位置", () => {
  const at = (day, hour = 0) => `2026-12-0${day}T${String(hour).padStart(2, "0")}:00:00.000Z`;
  const before = [
    agent("asking", { requiresAttention: true, attentionReason: "permission", createdAt: at(1) }),
    agent("running", { status: "running", createdAt: at(2) }),
    agent("fresh", { requiresAttention: true, attentionReason: "finished", createdAt: at(3), lastActivityAt: at(3, 5) }),
    agent("read", { createdAt: at(4), lastActivityAt: at(4, 1) }),
    agent("older", { requiresAttention: true, attentionReason: "finished", createdAt: at(2), lastActivityAt: at(5) }),
    agent("pinned", { createdAt: at(1), metadata: { [PIN_KEY]: at(1) } }),
    agent("closed", { status: "closed", createdAt: at(3) }),
  ];
  const order = (list) => [...list].sort(compareTasks).map((item) => `${taskGroup(item)}:${item.id}`);
  const expected = order(before);
  // 依次点开每一个任务：Paseo 清掉「需要关注」，updatedAt（即 lastActivityAt）刷新到「现在」。
  let current = before;
  for (const clicked of before.map((item) => item.id)) {
    current = current.map((item) =>
      item.id === clicked && item.attentionReason !== "permission"
        ? { ...item, requiresAttention: false, attentionReason: null, lastActivityAt: "2026-12-06T12:00:00.000Z" }
        : item,
    );
    assert.deepEqual(order(current), expected, `点开 ${clicked} 后顺序不变`);
  }
  assert.deepEqual(expected, ["pending:asking", "running:running", "done:pinned", "done:read", "done:fresh", "done:older", "other:closed"]);
});

test("工作区徽标：待审批优先于等待输入，出错单独一枚；后台 agent 不算", () => {
  assert.deepEqual(badgesFromCounts({ permission: 0, failed: 0, indicator: "done" }), []);
  assert.deepEqual(badgesFromCounts({ permission: 2, failed: 0, indicator: "needs_input" }), ["permission"]);
  assert.deepEqual(badgesFromCounts({ permission: 0, failed: 0, indicator: "needs_input" }), ["needsInput"]);
  assert.deepEqual(badgesFromCounts({ permission: 0, failed: 1, indicator: "running" }), ["failed"]);
  assert.deepEqual(badgesFromCounts({ permission: 0, failed: 0, indicator: "failed" }), ["failed"]);
  assert.deepEqual(
    workspaceBadges({ indicator: "attention" }, [
      agent("bg", { requiresAttention: true, attentionReason: "permission", background: true }),
      agent("err", { status: "error" }),
    ]),
    ["failed"],
  );
});

test("targetId：符合后台校验的格式，且彼此不同", () => {
  const id = createTargetId();
  assert.match(id, /^[A-Za-z0-9_-]{8,64}$/);
  assert.notEqual(createTargetId(), id);
  assert.equal(createTargetId(() => 0, () => 36), "t100000000000000000");
});

test("跳转决策：按 ref.key 轮转（同 id 不同 host 不混淆），空列表在宽限期内等待，只有结论才消费 nonce", () => {
  const ref = (hostId, id) => ({ id, hostId, key: JSON.stringify([hostId, id]) });
  const base = { nonce: "n1", handledNonce: null, navigationAvailable: true, tasksEnabled: true, lastKey: null, elapsedMs: 0, graceMs: 3000 };
  const pending = [ref("h1", "same"), ref("h1", "b")];
  assert.deepEqual(decideJump({ ...base, pending }), { action: "jump", target: pending[0] });
  assert.deepEqual(decideJump({ ...base, pending, lastKey: pending[0].key }), { action: "jump", target: pending[1] });
  assert.deepEqual(decideJump({ ...base, pending, lastKey: ref("h2", "same").key }), { action: "jump", target: pending[0] }, "另一台 host 的同 id 不算上次的位置");
  assert.deepEqual(decideJump({ ...base, pending: [] }), { action: "wait", retryAfterMs: 3000 });
  assert.deepEqual(decideJump({ ...base, pending: [], elapsedMs: 3000 }), { action: "none", final: true });
  assert.deepEqual(decideJump({ ...base, pending, tasksEnabled: false }), { action: "disabled" });
  assert.deepEqual(decideJump({ ...base, pending, tasksEnabled: null }), { action: "wait", retryAfterMs: null });
  assert.deepEqual(decideJump({ ...base, pending, navigationAvailable: false }), { action: "unsupported" });
  assert.deepEqual(decideJump({ ...base, pending, handledNonce: "n1" }), { action: "idle" });
});

test("R2-P2-04：设置无效时单独给出结论、不进入等待；显示「暂无」后晚到窗口内的快照仍会跳转", () => {
  const ref = (hostId, id) => ({ id, hostId, key: JSON.stringify([hostId, id]) });
  const base = { nonce: "n1", handledNonce: null, navigationAvailable: true, tasksEnabled: null, lastKey: null, elapsedMs: 10_000, graceMs: 3000, lateMs: 30_000 };
  assert.deepEqual(decideJump({ ...base, settingsInvalid: true, pending: [] }), { action: "invalid" }, "invalid 不再被当成「还在读取」");
  const ready = { ...base, tasksEnabled: true };
  assert.deepEqual(decideJump({ ...ready, pending: [], elapsedMs: 1000 }), { action: "wait", retryAfterMs: 2000 });
  assert.deepEqual(decideJump({ ...ready, pending: [], elapsedMs: 4000 }), { action: "none", final: false }, "宽限期后先显示暂无，但不消费命令");
  const late = [ref("h1", "late")];
  assert.deepEqual(decideJump({ ...ready, pending: late, elapsedMs: 4000 }), { action: "jump", target: late[0] }, "第 4 秒晚到的待处理 Agent 仍会跳转");
  assert.deepEqual(decideJump({ ...ready, pending: [], elapsedMs: 30_000 }), { action: "none", final: true });
  assert.deepEqual(decideJump({ ...ready, pending: late, elapsedMs: 31_000 }), { action: "none", final: true }, "超过晚到窗口不再自动跳");
});
