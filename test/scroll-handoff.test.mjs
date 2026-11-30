import assert from "node:assert/strict";
import test from "node:test";
import {
  createScrollHandoff,
  findInnerScrollers,
  findOuterScroller,
  forwardOuterWheel,
  normalizeWheelDeltaY,
  OUTER_SCROLLER_ATTR
} from "../src/renderer/shell/scroll-handoff.mjs";

function makeFakeEnv() {
  const styles = new WeakMap();
  const doc = {
    documentElement: { nodeType: 1 },
    body: { nodeType: 1 },
    defaultView: {
      getComputedStyle: (node) => styles.get(node) ?? { overflowY: "visible", position: "static" }
    }
  };
  const node = ({
    overflowY = "visible",
    position = "static",
    scrollTop = 0,
    clientHeight = 200,
    scrollHeight = 200,
    parentElement = null,
    parentNode = null,
    popover = false,
    attrs = []
  } = {}) => {
    const attrSet = new Set(attrs);
    if (popover) attrSet.add("popover");
    const el = {
      nodeType: 1,
      ownerDocument: doc,
      parentElement,
      parentNode: parentNode ?? parentElement,
      scrollTop,
      clientHeight,
      scrollHeight,
      hasAttribute: (name) => attrSet.has(name)
    };
    styles.set(el, { overflowY, position });
    return el;
  };
  return { doc, node };
}

function wheelEvent({ deltaY, deltaX = 0, deltaMode = 0, ctrlKey = false, path = [] }) {
  let prevented = false;
  return {
    deltaY, deltaX, deltaMode, ctrlKey,
    get defaultPrevented() { return prevented; },
    preventDefault() { prevented = true; },
    composedPath: () => path,
    target: path[0] ?? null
  };
}

test("normalizeWheelDeltaY 按像素、行和页换算纵向滚轮位移", () => {
  assert.equal(normalizeWheelDeltaY({ deltaY: 24, deltaMode: 0 }, 500), 24);
  assert.equal(normalizeWheelDeltaY({ deltaY: 3, deltaMode: 1 }, 500), 48);
  assert.equal(normalizeWheelDeltaY({ deltaY: 1, deltaMode: 2 }, 500), 500);
  assert.equal(normalizeWheelDeltaY({ deltaY: 0, deltaMode: 0 }, 500), 0);
});

test("findOuterScroller 只匹配带平台标记的滚动容器，绝不误抓未标记的宿主容器", () => {
  const { doc, node } = makeFakeEnv();
  const hostConversation = node({ overflowY: "auto", clientHeight: 800, scrollHeight: 4000, parentElement: doc.body });
  const outer = node({
    overflowY: "auto", clientHeight: 500, scrollHeight: 1200,
    parentElement: hostConversation, attrs: [OUTER_SCROLLER_ATTR]
  });
  const shadowHost = node({ overflowY: "visible", parentElement: outer });
  const shadowRoot = { nodeType: 11, host: shadowHost };
  const host = node({ overflowY: "visible", parentElement: null, parentNode: shadowRoot });
  assert.equal(findOuterScroller(host), outer);

  // 支持 Codex 适配器注入的 data-agent-companion-scroll-root 标记。
  const codexOuter = node({
    overflowY: "auto", clientHeight: 500, scrollHeight: 1200,
    parentElement: hostConversation, attrs: ["data-agent-companion-scroll-root"]
  });
  const codexHost = node({ overflowY: "visible", parentElement: codexOuter });
  assert.equal(findOuterScroller(codexHost), codexOuter);

  // 未带平台标记的宿主滚动容器必须返回 null，防止降级或宿主改版时误滚宿主对话流。
  const orphanHost = node({ overflowY: "visible", parentElement: hostConversation });
  assert.equal(findOuterScroller(orphanHost), null);
});

test("findInnerScrollers 收集内层整条滚动链并避开顶层 popover/fixed 浮层", () => {
  const { node } = makeFakeEnv();
  const content = node({ overflowY: "auto", clientHeight: 300, scrollHeight: 900 });
  const inner = node({ overflowY: "auto", clientHeight: 280, scrollHeight: 800, parentElement: content });
  const child = node({ parentElement: inner });
  assert.deepEqual(
    findInnerScrollers(wheelEvent({ deltaY: 20, path: [child, inner, content] }), content),
    { blocked: false, scrollers: [inner, content] }
  );

  const peek = node({ overflowY: "auto", position: "fixed", popover: true, clientHeight: 200, scrollHeight: 600, parentElement: content });
  const peekItem = node({ parentElement: peek });
  assert.deepEqual(
    findInnerScrollers(wheelEvent({ deltaY: 20, path: [peekItem, peek, content] }), content),
    { blocked: true, scrollers: [] }
  );
});

test("多层嵌套内层滚动容器：中层仍可滚时不提前刹停或接力外层", () => {
  const { doc, node } = makeFakeEnv();
  const outer = node({ overflowY: "auto", clientHeight: 500, scrollHeight: 1400, scrollTop: 100, parentElement: doc.body, attrs: [OUTER_SCROLLER_ATTR] });
  const host = node({ parentElement: outer });
  const content = node({ overflowY: "auto", clientHeight: 400, scrollHeight: 900, scrollTop: 100, parentElement: host });
  const nested = node({ overflowY: "auto", clientHeight: 180, scrollHeight: 400, scrollTop: 220, parentElement: content });
  const leaf = node({ parentElement: nested });
  let clock = 1000;
  const handoff = createScrollHandoff({ pauseMs: 180, now: () => clock });

  // 最内层 nested 已到底，但中间层 content 还有余量 → 必须放行给浏览器原生处理，不抢走给 outer。
  const e1 = wheelEvent({ deltaY: 30, path: [leaf, nested, content] });
  assert.equal(handoff.handleWheel(e1, { boundary: content, host }), "inner");
  assert.equal(e1.defaultPrevented, false);
  assert.equal(outer.scrollTop, 100);

  // 两层都到底后，才开始刹停与停顿后接力。
  content.scrollTop = 500;
  clock += 16;
  const e2 = wheelEvent({ deltaY: 30, path: [leaf, nested, content] });
  assert.equal(handoff.handleWheel(e2, { boundary: content, host }), "brake");
  assert.equal(e2.defaultPrevented, true);
  assert.equal(outer.scrollTop, 100);

  clock += 210;
  const e3 = wheelEvent({ deltaY: 40, path: [leaf, nested, content] });
  assert.equal(handoff.handleWheel(e3, { boundary: content, host }), "handoff");
  assert.equal(outer.scrollTop, 140);
});

test("边界停顿 + 二次续滑：同一波惯性撞边刹停，停顿超 180ms 或起手就在边界即接力外层", () => {
  const { doc, node } = makeFakeEnv();
  const outer = node({ overflowY: "auto", clientHeight: 500, scrollHeight: 1400, scrollTop: 100, parentElement: doc.body, attrs: [OUTER_SCROLLER_ATTR] });
  const host = node({ parentElement: outer });
  const content = node({ overflowY: "auto", clientHeight: 400, scrollHeight: 1000, scrollTop: 550, parentElement: host });
  let clock = 1000;
  const brakes = [];
  const handoffs = [];
  const handoff = createScrollHandoff({
    pauseMs: 180,
    now: () => clock,
    onEdgeBrake: (slot, dir) => brakes.push([slot, dir]),
    onHandoff: (slot, target, dir) => handoffs.push([slot, target, dir])
  });

  // 1) 内层还能滚：放行给浏览器原生滚动，不接管外层。
  const e1 = wheelEvent({ deltaY: 50, path: [content] });
  assert.equal(handoff.handleWheel(e1, { boundary: content, host, slot: "hg" }), "inner");
  assert.equal(e1.defaultPrevented, false);
  assert.equal(outer.scrollTop, 100);

  // 2) 内层滚到底（scrollTop = 600），16ms 后同一波惯性继续到来 → 原地刹停，绝不顶走外层。
  content.scrollTop = 600;
  clock += 16;
  const e2 = wheelEvent({ deltaY: 30, path: [content] });
  assert.equal(handoff.handleWheel(e2, { boundary: content, host, slot: "hg" }), "brake");
  assert.equal(e2.defaultPrevented, true);
  assert.equal(outer.scrollTop, 100);
  assert.deepEqual(brakes, [["hg", 1]]);

  // 3) 停顿超过 180ms 后再次下滑 → 丝滑接力给外层容器。
  clock += 210;
  const e3 = wheelEvent({ deltaY: 45, path: [content] });
  assert.equal(handoff.handleWheel(e3, { boundary: content, host, slot: "hg" }), "handoff");
  assert.equal(e3.defaultPrevented, true);
  assert.equal(outer.scrollTop, 145);

  // 4) 同一轮解锁态后续帧持续接力外层。
  clock += 16;
  const e4 = wheelEvent({ deltaY: 35, path: [content] });
  assert.equal(handoff.handleWheel(e4, { boundary: content, host, slot: "hg" }), "handoff");
  assert.equal(outer.scrollTop, 180);
  assert.equal(handoffs.length, 2);

  // 5) 反向起手时若已在顶边界（之前未向上滚过），第一下立刻穿透到外层，不需等停顿。
  content.scrollTop = 0;
  clock += 16;
  const e5 = wheelEvent({ deltaY: -40, path: [content] });
  assert.equal(handoff.handleWheel(e5, { boundary: content, host, slot: "hg" }), "handoff");
  assert.equal(outer.scrollTop, 140);
});

test("触控板惯性衰减到极慢后迅速二次重拨可提前解锁；行滚轮（deltaMode=1）不误触发像素阈值", () => {
  const { doc, node } = makeFakeEnv();
  const outer = node({ overflowY: "auto", clientHeight: 500, scrollHeight: 1400, scrollTop: 0, parentElement: doc.body, attrs: [OUTER_SCROLLER_ATTR] });
  const host = node({ parentElement: outer });
  const content = node({ overflowY: "auto", clientHeight: 400, scrollHeight: 1000, scrollTop: 580, parentElement: host });
  let clock = 500;
  const handoff = createScrollHandoff({ pauseMs: 180, now: () => clock });

  assert.equal(handoff.handleWheel(wheelEvent({ deltaY: 20, path: [content] }), { boundary: content, host }), "inner");
  content.scrollTop = 600;
  clock += 16;
  assert.equal(handoff.handleWheel(wheelEvent({ deltaY: 12, path: [content] }), { boundary: content, host }), "brake");
  clock += 16;
  assert.equal(handoff.handleWheel(wheelEvent({ deltaY: 3, path: [content] }), { boundary: content, host }), "brake");
  clock += 40;
  // 行模式（deltaMode = 1）不触发像素模式的惯性衰减重拨分支，继续刹停。
  assert.equal(handoff.handleWheel(wheelEvent({ deltaY: 3, deltaMode: 1, path: [content] }), { boundary: content, host }), "brake");
  assert.equal(outer.scrollTop, 0);
  clock += 40;
  // 像素模式（deltaMode = 0）惯性衰减到 3px 后用户再次用力下滑（36px）→ 直接接力外层。
  assert.equal(handoff.handleWheel(wheelEvent({ deltaY: 36, deltaMode: 0, path: [content] }), { boundary: content, host }), "handoff");
  assert.equal(outer.scrollTop, 36);
});

test("外层滚到底时仍拦下事件防止透传宿主；横向滚动与捏合缩放保持放行", () => {
  const { doc, node } = makeFakeEnv();
  const outer = node({ overflowY: "auto", clientHeight: 500, scrollHeight: 900, scrollTop: 400, parentElement: doc.body, attrs: [OUTER_SCROLLER_ATTR] });
  const host = node({ parentElement: outer });
  const content = node({ overflowY: "auto", clientHeight: 400, scrollHeight: 900, scrollTop: 500, parentElement: host });
  const handoff = createScrollHandoff({ now: () => 2000 });

  const horiz = wheelEvent({ deltaX: 40, deltaY: 5, path: [content] });
  assert.equal(handoff.handleWheel(horiz, { boundary: content, host }), "ignored");
  assert.equal(horiz.defaultPrevented, false);

  const pinch = wheelEvent({ deltaY: 20, ctrlKey: true, path: [content] });
  assert.equal(handoff.handleWheel(pinch, { boundary: content, host }), "ignored");
  assert.equal(pinch.defaultPrevented, false);

  const atOuterEnd = wheelEvent({ deltaY: 30, path: [content] });
  assert.equal(handoff.handleWheel(atOuterEnd, { boundary: content, host }), "boundary-end");
  assert.equal(atOuterEnd.defaultPrevented, true);
  assert.equal(outer.scrollTop, 400);
});

test("forwardOuterWheel 在标题条或点点条上滚动时直接驱动外层，到边界仍拦截避免透传宿主", () => {
  const { doc, node } = makeFakeEnv();
  const outer = node({ overflowY: "auto", clientHeight: 500, scrollHeight: 1200, scrollTop: 50, parentElement: doc.body, attrs: [OUTER_SCROLLER_ATTR] });
  const host = node({ parentElement: outer });
  const ev = wheelEvent({ deltaY: 80, path: [host] });
  assert.equal(forwardOuterWheel(ev, host), true);
  assert.equal(ev.defaultPrevented, true);
  assert.equal(outer.scrollTop, 130);

  // 已在顶边界继续向上滚时，同样 preventDefault 防止滚轮穿透到宿主。
  outer.scrollTop = 0;
  const atTop = wheelEvent({ deltaY: -40, path: [host] });
  assert.equal(forwardOuterWheel(atTop, host), true);
  assert.equal(atTop.defaultPrevented, true);
  assert.equal(outer.scrollTop, 0);
});
