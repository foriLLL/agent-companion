// 平台标题条的通用动作按钮（setHeader({ actions })）。真实布局、键盘与三端版式在 scripts/smoke-task-groups.mjs。
import assert from "node:assert/strict";
import test from "node:test";
import { createCardShell } from "../src/renderer/shell/card-shell.mjs";

/** 只实现外框用到的 DOM；事件与浏览器一样从目标冒泡到祖先，stopPropagation 生效。 */
class El {
  constructor(tag, doc) {
    Object.assign(this, { tagName: tag.toUpperCase(), ownerDocument: doc, children: [], dataset: {}, attributes: new Map(), listeners: new Map(),
      parentNode: null, hidden: false, disabled: false, className: "", id: "", text: "", scrollTop: 0 });
    this.style = { setProperty() {}, removeProperty() {} };
  }
  set textContent(value) { this.replaceChildren(); this.text = String(value); }
  get textContent() { return this.text + this.children.map((child) => child.textContent).join(""); }
  set innerHTML(value) { this.replaceChildren(); this.text = ""; this.html = value; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  append(...nodes) { for (const node of nodes) this.insertBefore(node, null); }
  insertBefore(node, anchor) {
    node.remove();
    this.children.splice(anchor ? this.children.indexOf(anchor) : this.children.length, 0, node);
    node.parentNode = this;
  }
  replaceChildren(...nodes) { for (const child of [...this.children]) child.remove(); this.append(...nodes); }
  remove() { if (this.parentNode) { this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null; } }
  contains(node) { return this === node || this.children.some((child) => child.contains(node)); }
  addEventListener(type, listener) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
  removeEventListener(type, listener) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter((item) => item !== listener)); }
  click() {
    let stopped = false;
    const event = { type: "click", target: this, stopPropagation() { stopped = true; }, preventDefault() {} };
    for (let node = this; node && !stopped; node = node.parentNode) for (const listener of node.listeners.get("click") ?? []) listener(event);
  }
  attachShadow() { return new El("#shadow", this.ownerDocument); }
  getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
}
const walk = (node) => [node, ...node.children.flatMap(walk)];
const byClass = (node, name) => walk(node).filter((item) => item.className === name);

function setup(t) {
  const doc = { createElement: (tag) => new El(tag, doc), addEventListener() {}, removeEventListener() {} };
  doc.body = doc.createElement("body");
  const shell = createCardShell({ document: doc });
  t.after(() => shell.dispose());
  const layout = { height: "content", minHeight: 0, scroll: "outer", collapsible: true };
  const slot = shell.add({ id: "any-card", title: "任意卡片", layout }, () => {});
  const [head] = byClass(slot.outer, "slot-head");
  const [bar] = byClass(slot.outer, "slot-bar");
  const [summary] = byClass(slot.outer, "slot-summary");
  return { shell, slot, head, bar, summary, layout, buttons: () => byClass(slot.outer, "slot-toggle") };
}

test("动作按钮在标题条之外、摘要左侧；点击只触发自己的回调，不折叠卡片", (t) => {
  const { slot, head, bar, summary, buttons } = setup(t);
  let clicks = 0;
  slot.setHeader({ summary: "2 进行中", actions: [{ id: "x", label: "切换", title: "切换显示方式", active: false, onClick: () => { clicks += 1; } }] });
  const [button] = buttons();
  assert.equal(bar.contains(button), false, "button 不嵌在 button 里");
  assert.ok(head.children.indexOf(button.parentNode) < head.children.indexOf(summary));
  assert.deepEqual([button.type, button.textContent, button.getAttribute("aria-label"), button.title, button.getAttribute("aria-pressed")],
    ["button", "切换", "切换", "切换显示方式", "false"]);
  button.click();
  assert.deepEqual([clicks, slot.collapsed], [1, false]);
  summary.click();
  assert.equal(slot.collapsed, true, "摘要仍可点开合，且只触发一次");
  bar.click();
  assert.equal(slot.collapsed, false);
  assert.equal(bar.getAttribute("aria-describedby"), summary.id);
});

test("重复更新复用同一个按钮节点；没带 actions 的更新不影响按钮；回调换成最新的", (t) => {
  const { slot, buttons } = setup(t);
  const seen = [];
  const header = (active) => ({ actions: [{ id: "x", label: "切换", active, onClick: () => seen.push(active) }] });
  slot.setHeader(header(false));
  const [button] = buttons();
  slot.setHeader(header(true));
  slot.setHeader({ summary: "新摘要" });
  assert.deepEqual(buttons(), [button]);
  assert.equal(button.getAttribute("aria-pressed"), "true");
  button.click();
  assert.deepEqual(seen, [true]);
  slot.setHeader({ actions: [{ id: "x", label: "切换", disabled: true, onClick() {} }] });
  assert.deepEqual([button.disabled, button.getAttribute("aria-pressed")], [true, null], "没给 active 的是普通按钮");
});

test("撤下按钮后标题条恢复原结构；无效描述符被忽略，最多 3 个，顺序按传入", (t) => {
  const { slot, head, bar, summary, buttons } = setup(t);
  const before = [...head.children];
  const item = (id, extra = {}) => ({ id, label: id, onClick() {}, ...extra });
  slot.setHeader({ actions: [item("a"), null, { id: "bad" }, item("a"), item("b", { label: " " }), item("c"), item("d"), item("e")] });
  assert.deepEqual(buttons().map((node) => node.dataset.action), ["a", "c", "d"]);
  slot.setHeader({ actions: [item("d"), item("a")] });
  assert.deepEqual(buttons().map((node) => node.dataset.action), ["d", "a"]);
  for (const empty of [[], null, "x"]) {
    slot.setHeader({ actions: [item("a")] });
    slot.setHeader({ actions: empty });
    assert.deepEqual([buttons().length, summary.parentNode, head.dataset.actions, bar.hasAttribute("aria-describedby")], [0, bar, undefined, false]);
    assert.deepEqual(head.children, before);
  }
  assert.doesNotThrow(() => { slot.setHeader({ actions: [item("a", { onClick() { throw new Error("卡片出错"); } })] }); buttons()[0].click(); });
});

test("没有平台标题条的卡片（collapsible: false）传 actions 是空操作", (t) => {
  const { shell, layout } = setup(t);
  const slot = shell.add({ id: "plain", title: "无标题条", layout: { ...layout, collapsible: false } }, () => {});
  assert.doesNotThrow(() => slot.setHeader({ actions: [{ id: "x", label: "x", onClick() {} }] }));
  assert.equal(byClass(slot.outer, "slot-toggle").length, 0);
});
