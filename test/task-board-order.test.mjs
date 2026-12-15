// 看板显示顺序（cards/tasks/renderer.mjs，Codex / Antigravity 注入版与 Paseo 抽屉共用）：点开、看过一个任务
// （seen 把 unread: true → false、Paseo 清掉「需要关注」）只改未读提醒，不能让任务在眼前换位置。
import assert from "node:assert/strict";
import test from "node:test";
import { boardDisplayOrder, isStaleBoardView, rankOf, urgencyOf, waitingOrder } from "../cards/tasks/renderer.mjs";

const ids = (tasks) => tasks.map((task) => task.threadId);
/** 模拟一次「点开 / 看过」：只把这个任务的 unread 置 false，后台给的顺序不变（seen 只改 seenAt）。 */
const see = (tasks, threadId) => tasks.map((task) => (task.threadId === threadId ? { ...task, unread: false } : task));

// Codex：后台按加入顺序给出；状态覆盖提问、中断、无响应、进行中、已回复、已停止、归档、找不到。
const CODEX = [
  { threadId: "c-idle-new", status: "idle", unread: true },
  { threadId: "c-run", status: "running", unread: false },
  { threadId: "c-ask-new", status: "asking", unread: true },
  { threadId: "c-idle-old", status: "idle", unread: false },
  { threadId: "c-stalled", status: "stalled", unread: true },
  { threadId: "c-archived", status: "archived", unread: false },
  { threadId: "c-ask-old", status: "asking", unread: false },
  { threadId: "c-stop-new", status: "stopped", unread: true },
  { threadId: "c-missing", status: "missing", unread: false },
  { threadId: "c-int", status: "interrupted", unread: true },
];

// Antigravity：同一张卡片，状态集合相同、来源是 Antigravity 会话（加入顺序由它的后台给出）。
const ANTIGRAVITY = [
  { threadId: "g-run", status: "running", unread: false },
  { threadId: "g-done-new", status: "idle", unread: true },
  { threadId: "g-ask-new", status: "asking", unread: true },
  { threadId: "g-done-old", status: "idle", unread: false },
  { threadId: "g-stop-new", status: "stopped", unread: true },
  { threadId: "g-int-new", status: "interrupted", unread: true },
];

test("rankOf 只看状态：同一状态 unread 真假的档位相同；需要处理 → 进行中 → 已回复 / 已停止 → 其余", () => {
  for (const status of ["asking", "interrupted", "stalled", "running", "idle", "stopped", "archived", "missing", "unknown"]) {
    assert.equal(rankOf({ status, unread: true }), rankOf({ status, unread: false }), status);
  }
  assert.equal(rankOf({ status: "asking" }), 0);
  assert.equal(rankOf({ status: "interrupted" }), 0);
  assert.equal(rankOf({ status: "running" }), 1);
  assert.equal(rankOf({ status: "idle" }), 2);
  assert.equal(rankOf({ status: "stopped" }), 2, "已回复与已停止同档：Paseo 看过一个已关闭的会话会从已回复变成已停止");
  assert.equal(rankOf({ status: "archived" }), 3);
  assert.equal(rankOf({ status: "nope" }), 3);
});

test("boardDisplayOrder：按档位分组，同档保持后台给的顺序", () => {
  assert.deepEqual(ids(boardDisplayOrder(CODEX)), [
    "c-ask-new", "c-stalled", "c-ask-old", "c-int",
    "c-run",
    "c-idle-new", "c-idle-old", "c-stop-new",
    "c-archived", "c-missing",
  ]);
  assert.deepEqual(ids(CODEX), ids(CODEX.map((task) => task)), "不改动传入的数组");
});

test("boardDisplayOrder：看板置顶的任务固定在最前，置顶组内仍按档位排", () => {
  const pinned = CODEX.map((task) => (["c-missing", "c-run"].includes(task.threadId) ? { ...task, pinned: true } : task));
  assert.deepEqual(ids(boardDisplayOrder(pinned)).slice(0, 3), ["c-run", "c-missing", "c-ask-new"]);
});

for (const [name, tasks] of [["Codex", CODEX], ["Antigravity", ANTIGRAVITY]]) {
  test(`${name}：逐个点开每个未读任务（unread: true → false），看板顺序完全不变`, () => {
    const before = ids(boardDisplayOrder(tasks));
    let current = tasks;
    for (const task of tasks.filter((item) => item.unread)) {
      current = see(current, task.threadId);
      assert.deepEqual(ids(boardDisplayOrder(current)), before, `点开 ${task.threadId} 后顺序不变`);
    }
    assert.ok(current.every((task) => !task.unread), "全部看过");
  });

  test(`${name}：任意顺序点开、来回切换未读（标未读 / 看过），顺序都不变`, () => {
    const before = ids(boardDisplayOrder(tasks));
    let current = tasks;
    for (const task of [...tasks].reverse()) {
      current = current.map((item) => (item.threadId === task.threadId ? { ...item, unread: !item.unread } : item));
      assert.deepEqual(ids(boardDisplayOrder(current)), before, `切换 ${task.threadId} 的未读后顺序不变`);
    }
  });
}

test("Paseo：点开一个刚回复完的已关闭会话（已回复·未读 → 已停止·已读），位置不变", () => {
  const tasks = [
    { threadId: "p-ask", status: "asking", unread: true },
    { threadId: "p-run", status: "running", unread: false },
    { threadId: "p-a", status: "stopped", unread: false },
    { threadId: "p-done", status: "idle", unread: true },
    { threadId: "p-b", status: "idle", unread: false },
  ];
  const before = ids(boardDisplayOrder(tasks));
  const after = tasks.map((task) => (task.threadId === "p-done" ? { ...task, status: "stopped", unread: false } : task));
  assert.deepEqual(ids(boardDisplayOrder(after)), before);
});

test("urgencyOf / waitingOrder：「下一个需要处理的」仍按未读优先，但只影响跳转目标，不影响看板顺序", () => {
  assert.equal(urgencyOf({ status: "asking", unread: true }), 0);
  assert.equal(urgencyOf({ status: "interrupted", unread: true }), 0);
  assert.equal(urgencyOf({ status: "idle", unread: true }), 1);
  assert.equal(urgencyOf({ status: "stopped", unread: true }), 1);
  assert.equal(urgencyOf({ status: "asking", unread: false }), 2);
  assert.equal(urgencyOf({ status: "idle", unread: false }), 3);
  assert.equal(urgencyOf({ status: "running", unread: true }), 3);

  const ordered = boardDisplayOrder(CODEX);
  assert.deepEqual(ids(waitingOrder(ordered)), [
    "c-ask-new", "c-stalled", "c-int",
    "c-idle-new", "c-stop-new",
    "c-ask-old",
  ]);
  assert.deepEqual(ids(ordered), ids(boardDisplayOrder(CODEX)), "waitingOrder 不改看板顺序");
});

test("isStaleBoardView：同一运行时只按 viewSeq；换运行时按 epochAt，被取代的旧运行时迟到的视图（含 revision 0）一律丢弃", () => {
  const view = (epoch, epochAt, viewSeq, revision) => ({ epoch, epochAt, viewSeq, revision });
  const current = view("e1", 1000, 5, 7);
  assert.equal(isStaleBoardView(null, current), false, "还没有视图时什么都接受");
  assert.equal(isStaleBoardView(current, view("e1", 1000, 4, 9)), true, "同 epoch 的旧投影即使 revision 更大也丢弃");
  assert.equal(isStaleBoardView(current, view("e1", 1000, 5, 7)), true, "同一个视图重复送达不重复处理");
  assert.equal(isStaleBoardView(current, view("e1", 1000, 6, 0)), false, "同 epoch 更新的投影：文件被重置后的 revision 0 也接受");
  const retired = new Set(["e0"]);
  assert.equal(isStaleBoardView(current, view("e0", 2000, 99, 0), retired), true, "已被取代的旧运行时迟到的 revision 0 视图丢弃");
  assert.equal(isStaleBoardView(current, view("e9", 500, 1, 7)), true, "更早开始的运行时（epochAt 更小）的视图丢弃");
  assert.equal(isStaleBoardView(current, view("e2", 3000, 1, 7)), false, "后台重启后的新运行时：viewSeq 从头计数也接受");
  assert.equal(isStaleBoardView({ revision: 7 }, { revision: 6 }), true, "旧版后台没有 epoch：按 revision 丢弃回退");
  assert.equal(isStaleBoardView({ revision: 7 }, { revision: 8 }), false);
});
