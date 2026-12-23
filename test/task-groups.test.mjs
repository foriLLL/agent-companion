// 任务看板分组视图的纯逻辑（cards/tasks/groups.mjs）。界面行为与三端版式在 scripts/smoke-task-groups.mjs。
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_GROUP_VIEW, groupTasks, groupingMode, isGroupView, toggleCollapsed } from "../cards/tasks/groups.mjs";
import { boardDisplayOrder, rankOf } from "../cards/tasks/renderer.mjs";

const task = (threadId, status, group = null, extra = {}) => ({ threadId, status, group, ...extra });
const shape = (tasks, options = {}) => groupTasks(boardDisplayOrder(tasks), { rankOf, ...options })
  .map(({ label, tasks: items }) => [label, items.map((item) => item.threadId)]);

test("有任务设了分组：待我处理 → 进行中 → 等待中 → 自定义 → 未分组，与任务自身状态无关", () => {
  assert.deepEqual(shape([
    task("none", "asking"), task("w", "asking", "等待中"), task("c", "running", "发布"), task("r", "idle", "进行中"), task("h", "idle", "待我处理")
  ]), [["待我处理", ["h"]], ["进行中", ["r"]], ["等待中", ["w"]], ["发布", ["c"]], ["未分组", ["none"]]]);
  assert.deepEqual(shape([task("a", "idle"), task("b", "idle", "In Progress"), task("c", "idle", "needs-attention"), task("d", "idle", "Blocked")], { locale: "en" }).map(([label]) => label),
    ["needs-attention", "In Progress", "Blocked", "Ungrouped"], "英文约定名不分大小写与连字符，显示仍用原名");
});

test("自定义分组之间：组内最急的在前 → 有置顶的在前 → 原有顺序", () => {
  assert.deepEqual(shape([
    task("a", "idle", "甲"), task("b", "idle", "乙", { pinned: true }), task("c", "running", "丙"), task("d", "idle", "丁"), task("e", "asking", "丁")
  ]).map(([label]) => label), ["丁", "丙", "乙", "甲"]);
  assert.deepEqual(shape([task("a", "idle", "甲"), task("b", "idle", "乙")]).map(([label]) => label), ["甲", "乙"]);
});

test("组内保持看板顺序（置顶 → 紧急度 → 原序）；已读不影响任何位置；每个任务恰好出现一次", () => {
  const tasks = [
    task("1", "idle", "g"), task("2", "running", "g"), task("3", "asking", "g", { unread: true }), task("4", "idle", "g", { pinned: true }), task("5", "idle"), task("6", "stopped", "h")
  ];
  assert.deepEqual(shape(tasks), [["g", ["4", "3", "2", "1"]], ["h", ["6"]], ["未分组", ["5"]]]);
  assert.deepEqual(shape(tasks.map((item) => ({ ...item, unread: false }))), shape(tasks));
  assert.deepEqual(shape(tasks).flatMap(([, ids]) => ids).sort(), ["1", "2", "3", "4", "5", "6"]);
});

test("都没设分组：按运行状态分，空组不出现，不认识的状态归「其他」；空白分组名等于没设", () => {
  const statuses = ["missing", "stopped", "idle", "running", "stalled", "asking", "archived", "interrupted", "brand-new"];
  const tasks = statuses.map((status) => task(status, status, "  "));
  assert.equal(groupingMode(tasks), "status");
  assert.deepEqual(shape(tasks), [
    ["待处理", ["stalled", "asking", "interrupted"]], ["进行中", ["running"]], ["空闲", ["idle"]], ["已停止", ["stopped"]], ["其他", ["missing", "archived", "brand-new"]]
  ]);
  assert.deepEqual(shape([task("a", "idle")], { locale: "en" }), [["Idle", ["a"]]]);
  // 「待处理」一节与看板的紧急档位、标题栏的待处理计数是同一个口径。
  for (const section of groupTasks(tasks)) assert.ok(section.tasks.every((item) => (rankOf(item) === 0) === (section.key === "status:human")));
  assert.equal(groupingMode([...tasks, task("x", "idle", "g")]), "group");
  assert.deepEqual(shape([]), []);
});

test("名叫「未分组」的自定义分组与真正没设分组的不共用折叠状态", () => {
  const sections = groupTasks([task("a", "idle", "未分组"), task("b", "idle")]);
  assert.deepEqual(sections.map(({ key, label }) => [key, label]), [["group:未分组", "未分组"], ["ungrouped", "未分组"]]);
});

test("存档：缺省平铺；坏数据不认；收起列表可增删且有上限", () => {
  assert.equal(DEFAULT_GROUP_VIEW.grouped, false);
  assert.equal(isGroupView(DEFAULT_GROUP_VIEW), true);
  for (const bad of [null, undefined, {}, { grouped: 1, collapsed: [] }, { grouped: true }, { grouped: true, collapsed: [1] }]) assert.equal(isGroupView(bad), false);
  assert.deepEqual(toggleCollapsed(["a"], "b"), ["a", "b"]);
  assert.deepEqual(toggleCollapsed(["a", "b"], "a"), ["b"]);
  const many = Array.from({ length: 150 }, (_, index) => `g${index}`).reduce(toggleCollapsed, []);
  assert.equal(many.length, 100);
  assert.equal(many.at(-1), "g149");
});
