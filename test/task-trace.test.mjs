import assert from "node:assert/strict";
import test from "node:test";
import { buildTimelineLayout, packLaneSegments, turnOutcome } from "../cards/tasks/trace.mjs";
import { normalizeSessionTrace } from "../src/core/board/contracts.mjs";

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

test("turnStats：速度 = 输出 token ÷ 模型用时；token 没上报显示「—」并说明原因；第四格始终是速度", async () => {
  const { turnStats } = await import("../cards/tasks/trace.mjs");
  const t = (zh, _en, vars = {}) => zh.replace(/\{(\w+)\}/g, (_, key) => String(vars[key] ?? ""));
  const segments = [
    { kind: "think", lane: "model", start: 0, end: 4000 },
    { kind: "tool", lane: "shell", start: 4000, end: 10_000 },
    { kind: "reply", lane: "model", start: 10_000, end: 14_000 },
    { kind: "think", lane: "model", start: 14_000, end: null },
  ];
  const base = { start: 0, end: 20_000, ttftMs: null, segments };

  const ok = turnStats({ ...base, tokens: { output: 1200, reasoning: 300 } }, 20_000, t);
  assert.deepEqual(ok.map(([value, label]) => [value, label]), [["20s", "回合用时"], ["8.0s", "模型"], ["1.2k", "输出 token"], ["150/s", "token 速度"]]);
  assert.match(ok[3][3], /输出 token ÷ 模型用时/);
  assert.match(ok[3][3], /1200 ÷ 8\.0s ≈ 150/);
  assert.match(ok[0][3], /模型 8\.0s、工具 6\.0s/);

  const unknown = turnStats({ ...base, tokens: { output: null } }, 20_000, t);
  assert.deepEqual([unknown[2][0], unknown[3][0], unknown[3][1]], ["—", "—", "token 速度"]);
  assert.match(unknown[2][3], /没有上报输出 token/);
  assert.match(unknown[3][3], /无法计算：这个 provider 没有上报输出 token/);

  assert.equal(turnStats({ ...base }, 20_000, t)[2][0], "—", "没有 tokens 字段也是未上报");
  const zero = turnStats({ ...base, tokens: { output: 0 } }, 20_000, t);
  assert.deepEqual([zero[2][0], zero[3][0]], ["0", "—"]);
  assert.match(zero[3][3], /还没有输出 token/);
  const noModel = turnStats({ start: 0, end: 5000, segments: [], tokens: { output: 10 } }, 5000, t);
  assert.equal(noModel[1][0], "—", "没有模型段不能显示模型用时为零");
  assert.match(noModel[3][3], /还没有结束的模型段/);
  const ttft = turnStats({ ...base, ttftMs: 1500, tokens: { output: 10 } }, 20_000, t);
  assert.deepEqual([ttft[1][0], ttft[1][1]], ["1.5s", "首字"]);
});

test("turnOutcome：契约里的 completed 与旧数据源的 done 都显示为完成；failed / interrupted / stopped / stalled 各自区分", () => {
  assert.equal(turnOutcome("completed"), "done");
  assert.equal(turnOutcome("done"), "done");
  assert.equal(turnOutcome("failed"), "failed");
  assert.equal(turnOutcome("stopped"), "stopped");
  assert.equal(turnOutcome("stalled"), "stalled");
  assert.equal(turnOutcome("interrupted"), "interrupted");
  assert.equal(turnOutcome("weird"), "interrupted");
  // 三端数据源的成功回合（done）经契约归一后仍显示为完成，而不是中断。
  const trace = normalizeSessionTrace({ turns: [
    { start: 1, end: 2, status: "done", segments: [] },
    { start: 3, end: 4, status: "failed", segments: [] },
    { start: 5, end: 6, status: "stopped", segments: [] },
    { start: 7, end: 8, status: "interrupted", segments: [] }
  ] }, { threadId: "01a18216-3b02-7db0-b394-9543cce4d535" });
  assert.deepEqual(trace.turns.map((turn) => turnOutcome(turn.status)), ["done", "failed", "stopped", "interrupted"]);
});
