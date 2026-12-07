// 看板刷新时列表节点的摆放（cards/tasks/renderer.mjs placeChildren）：没变的条目不能被移出再插回。
// 浏览器会对鼠标下被重新插入的条目再派发一次 pointerenter，悬停 Trace 的倒计时就会从头开始；
// 流式更新频繁时（每几百毫秒刷新一次）浮层永远打不开。
import assert from "node:assert/strict";
import test from "node:test";
import { placeChildren } from "../cards/tasks/renderer.mjs";

/** 只实现 placeChildren 用到的那几个 DOM 接口，并记下每一次插入。 */
function fakeList(names) {
  const inserted = [];
  const parent = {
    children: [],
    insertBefore(node, ref) {
      const from = parent.children.indexOf(node);
      if (from >= 0) parent.children.splice(from, 1);
      const at = ref ? parent.children.indexOf(ref) : parent.children.length;
      parent.children.splice(at, 0, node);
      node.parent = parent;
      inserted.push(node.name);
    }
  };
  const node = (name) => ({ name, remove() { const at = parent.children.indexOf(this); if (at >= 0) parent.children.splice(at, 1); } });
  parent.children.push(...names.map(node));
  return { parent, inserted, node, names: () => parent.children.map((child) => child.name) };
}

test("placeChildren: same nodes in the same order touch nothing", () => {
  const list = fakeList(["a", "b", "c"]);
  placeChildren(list.parent, [...list.parent.children]);
  assert.deepEqual(list.inserted, []);
  assert.deepEqual(list.names(), ["a", "b", "c"]);
});

test("placeChildren: a rebuilt row is swapped in place; neighbours are not re-inserted", () => {
  const list = fakeList(["a", "b", "c", "d"]);
  const [a, , c, d] = list.parent.children;
  placeChildren(list.parent, [a, list.node("b2"), c, d]);
  assert.deepEqual(list.inserted, ["b2"]);
  assert.deepEqual(list.names(), ["a", "b2", "c", "d"]);
});

test("placeChildren: removed and added tasks only insert the new node", () => {
  const list = fakeList(["a", "b", "c"]);
  const [a, , c] = list.parent.children;
  placeChildren(list.parent, [list.node("n"), a, c]);
  assert.deepEqual(list.inserted, ["n"]);
  assert.deepEqual(list.names(), ["n", "a", "c"]);
});

test("placeChildren: a task moving up only moves that task", () => {
  const list = fakeList(["a", "b", "c", "d"]);
  const [a, b, c, d] = list.parent.children;
  placeChildren(list.parent, [d, a, b, c]);
  assert.deepEqual(list.inserted, ["d"]);
  assert.deepEqual(list.names(), ["d", "a", "b", "c"]);
});

test("placeChildren: empty list and clearing", () => {
  const list = fakeList([]);
  const x = list.node("x");
  placeChildren(list.parent, [x]);
  assert.deepEqual(list.names(), ["x"]);
  placeChildren(list.parent, []);
  assert.deepEqual(list.names(), []);
});
