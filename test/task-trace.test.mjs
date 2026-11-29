import assert from "node:assert/strict";
import test from "node:test";
import { buildTimelineLayout, packLaneSegments } from "../cards/tasks/trace.mjs";

const toX = (ms) => ms / 100; // 10px/秒

test("顺次不重叠的段留在同一子行", () => {
  const a = { start: 0, end: 1000 };
  const b = { start: 1000, end: 2500 };
  const c = { start: 3000, end: 4000 };
  const packed = packLaneSegments([a, b, c], toX, 5000);
  assert.equal(packed.rows, 1);
  assert.equal(packed.rowOfSegment.get(a), 0);
  assert.equal(packed.rowOfSegment.get(b), 0);
  assert.equal(packed.rowOfSegment.get(c), 0);
});

test("并发重叠的段分排到不同子行，结束后复用空出的子行", () => {
  const a = { start: 1000, end: 5000 };
  const b = { start: 1200, end: 4800 };
  const c = { start: 1500, end: 2500 };
  const d = { start: 2600, end: 4000 }; // c 结束后空出第 2 行，d 复用
  const packed = packLaneSegments([a, b, c, d], toX, 6000);
  assert.equal(packed.rows, 3);
  assert.equal(packed.rowOfSegment.get(a), 0);
  assert.equal(packed.rowOfSegment.get(b), 1);
  assert.equal(packed.rowOfSegment.get(c), 2);
  assert.equal(packed.rowOfSegment.get(d), 2);
});

test("同时发起的零时长段和进行中的并发段互不重叠", () => {
  const z1 = { start: 1000, end: 1000 };
  const z2 = { start: 1000, end: 1000 };
  const packedZero = packLaneSegments([z1, z2], toX, 2000);
  assert.equal(packedZero.rows, 2);
  assert.notEqual(packedZero.rowOfSegment.get(z1), packedZero.rowOfSegment.get(z2));

  const live1 = { start: 1000, end: null };
  const live2 = { start: 1200, end: null };
  const packedLive = packLaneSegments([live1, live2], toX, 3000);
  assert.equal(packedLive.rows, 2);
  assert.notEqual(packedLive.rowOfSegment.get(live1), packedLive.rowOfSegment.get(live2));
});

test("buildTimelineLayout：短区间保持线性，超长无事件静默区间自动波浪折叠且跨泳道对齐", () => {
  const s = 1000;
  const turns = [{
    start: 0,
    end: 200 * s,
    segments: [
      { lane: "model", kind: "call", start: 0, end: 10 * s },
      // 10s -> 190s 之间（180s）同时有模型段与长命令段跨越，无其它边界事件，应折叠成同一处波浪断口
      { lane: "model", kind: "reply", start: 10 * s, end: 190 * s },
      { lane: "shell", kind: "tool", start: 12 * s, end: 188 * s },
      { lane: "model", kind: "call", start: 190 * s, end: 200 * s }
    ]
  }];

  const folded = buildTimelineLayout(turns, 200 * s, { scale: 6, fold: true });
  const linear = buildTimelineLayout(turns, 200 * s, { scale: 6, fold: false });

  assert.equal(folded.hasFoldable, true);
  assert.equal(folded.breaks.length, 1);
  assert.ok(folded.width < linear.width - 700, "180s 静默长段应被明显压缩");

  // 跨泳道同步：同一时间戳在两泳道上映射到同一个 x，且单调递增
  const brk = folded.breaks[0];
  assert.ok(brk.t0 > 12 * s && brk.t1 < 188 * s, "两端保留完整线性余量");
  assert.ok(folded.toX(10 * s) < folded.toX(12 * s));
  assert.ok(folded.toX(12 * s) < brk.x0);
  assert.ok(brk.x1 < folded.toX(188 * s));
  assert.ok(folded.toX(188 * s) < folded.toX(190 * s));

  // 点击单个断口展开后恢复线性宽度
  const expanded = buildTimelineLayout(turns, 200 * s, {
    scale: 6,
    fold: true,
    expandedBreaks: new Set([brk.key])
  });
  assert.equal(expanded.breaks.length, 0);
  assert.equal(expanded.hasFoldable, true);
  assert.equal(expanded.width, linear.width);
});

test("buildTimelineLayout：进行中的段在 tick 推进时保持向右平滑生长", () => {
  const s = 1000;
  const turns = [{
    start: 0,
    end: null,
    segments: [
      { lane: "model", kind: "think", start: 0, end: 12 * s },
      { lane: "model", kind: "think", start: 12 * s, end: null }
    ]
  }];
  // 18s 活跃段不折叠
  const shortLive = buildTimelineLayout(turns, 30 * s, { scale: 8, fold: true });
  assert.equal(shortLive.breaks.length, 0);
  assert.ok(shortLive.toX(32 * s, 32 * s) > shortLive.toX(30 * s, 30 * s));

  // 120s 超长活跃段会折叠既有静默区间，但 tick 推进时右端仍继续向右生长
  const longLive = buildTimelineLayout(turns, 132 * s, { scale: 6, fold: true });
  assert.equal(longLive.breaks.length, 1);
  assert.equal(longLive.breaks[0].isLiveTail, true);
  const atDraw = longLive.toX(132 * s, 132 * s);
  const afterTick = longLive.toX(134 * s, 134 * s);
  assert.ok(afterTick > atDraw, "折叠后活跃尾段仍随 tick 继续向右生长");
  assert.ok(longLive.widthAt(134 * s) > longLive.widthAt(132 * s));
});
