// 单个会话的 Trace：模型（思考、回复、组织调用）与各类工具按泳道排在时间轴上。
// 进行中的最后一段随时间向右生长；回合之间的空闲时间折叠成固定宽度的间隔；
// 回合内超长的无事件静默区间默认压缩为波浪断口，支持点击单个断口或全局切换回线性比例。
import { createTranslator } from "../../sdk/renderer.mjs";
const TRACE_WAIT_MS = 20_000;
const TRACE_RETRY_MS = 3000;
const LIVE_TICK_MS = 250;
// 用户滚动/拖动后这么久内不重建 Trace，避免打断手势与惯性滚动。
const SCROLL_SETTLE_MS = 400;
const GAP_PX = 34;
// 超长静默区间波浪折叠参数：两端保留足够余量显示标题与耗时，中间压缩为 28px 波浪断口。
const FOLD_STUB_PX = 62;
const FOLD_WAVE_PX = 28;
const FOLD_TRIGGER_PX = FOLD_STUB_PX * 2 + FOLD_WAVE_PX + 24;
const FOLD_MIN_CLOSED_MS = 25_000;
const FOLD_MIN_LIVE_MS = 60_000;
// 段宽分档：太窄只留色块，稍窄只放图标，再宽放文字，足够宽再加秒数（进行中的段优先显示秒数）。
const ICON_MIN_PX = 22;
const LABEL_MIN_PX = 64;
const DURATION_MIN_PX = 120;
const AXIS_H = 28;
const BAR_H = 24;
const BAR_GAP = 4;
const ROW_PAD = 5;
const SUB_ROW_PITCH = BAR_H + BAR_GAP;
const MIN_SCALE = 6;
const MAX_SCALE = 40;
const ZOOM = 1.6;
// 刻度间隔候选（秒），按当前比例挑一个让刻度相距约 70px 的。
const TICK_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800];

const laneRowHeight = (rows) => ROW_PAD * 2 + rows * BAR_H + Math.max(0, rows - 1) * BAR_GAP;

// 同一泳道内并发重叠的段（如并行工具调用）按像素区间贪心排到不同子行，避免色块与文字叠在一起。
export function packLaneSegments(segments, toX, current) {
  const items = segments.map((segment, index) => {
    const left = toX(segment.start);
    const right = left + Math.max(toX(segment.end ?? current) - left, 2);
    return { segment, index, left, right };
  });
  items.sort((a, b) => a.left - b.left || b.right - a.right || a.index - b.index);
  const ends = [];
  const rowOfSegment = new Map();
  for (const item of items) {
    let row = ends.findIndex((end) => end <= item.left + 0.5);
    if (row === -1) {
      row = ends.length;
      ends.push(item.right);
    } else {
      ends[row] = item.right;
    }
    rowOfSegment.set(item.segment, row);
  }
  return { rows: Math.max(1, ends.length), rowOfSegment };
}

// 时间 → 横坐标（支持超长无事件静默区间波浪折叠）：
// 收集每个回合内全部段/计划步骤的起止边界，对相邻边界间无新事件发生且过长的区间，
// 保留两端线性余量，将中间压成固定宽度的波浪断口，确保跨泳道严格对齐。
export function buildTimelineLayout(turns, current, {
  scale = MIN_SCALE,
  fold = true,
  expandedBreaks = null,
  extraSegments = []
} = {}) {
  const blocks = [];
  const breaks = [];
  let hasFoldable = false;
  let x = 10;

  for (const turn of turns) {
    const turnStart = turn.start;
    const turnEnd = Math.max(turnStart, turn.end ?? current);
    const boundaries = new Set([turnStart, turnEnd]);
    for (const segment of turn.segments ?? []) {
      const s = Math.max(turnStart, Math.min(turnEnd, segment.start));
      const e = Math.max(turnStart, Math.min(turnEnd, segment.end ?? current));
      boundaries.add(s);
      boundaries.add(e);
    }
    for (const extra of extraSegments) {
      if (Number.isFinite(extra.start) && extra.start > turnStart && extra.start < turnEnd) boundaries.add(extra.start);
      const extraEnd = extra.end ?? current;
      if (Number.isFinite(extraEnd) && extraEnd > turnStart && extraEnd < turnEnd) boundaries.add(extraEnd);
    }
    const sorted = [...boundaries].sort((a, b) => a - b);
    const blockStartX = x;
    const pieces = [];

    if (sorted.length <= 1 || turnEnd <= turnStart) {
      pieces.push({ t0: turnStart, t1: turnEnd, x0: x, x1: x + 4, isBreak: false });
      x += 4;
    } else {
      for (let i = 0; i < sorted.length - 1; i += 1) {
        const a = sorted[i];
        const b = sorted[i + 1];
        const spanMs = b - a;
        if (spanMs <= 0) continue;
        const rawPx = (spanMs / 1000) * scale;
        const isLiveTail = turn.end === null && i === sorted.length - 2;
        const minMs = isLiveTail ? FOLD_MIN_LIVE_MS : FOLD_MIN_CLOSED_MS;
        const foldable = rawPx > FOLD_TRIGGER_PX && spanMs >= minMs;
        if (foldable) hasFoldable = true;
        const key = `${turnStart}:${a}:${isLiveTail ? "live" : b}`;
        const shouldFold = foldable && fold && !(expandedBreaks?.has(key));
        if (shouldFold) {
          const stubMs = (FOLD_STUB_PX / scale) * 1000;
          const cutStart = a + stubMs;
          const cutEnd = b - stubMs;
          pieces.push({ t0: a, t1: cutStart, x0: x, x1: x + FOLD_STUB_PX, isBreak: false });
          x += FOLD_STUB_PX;
          const centerX = x + FOLD_WAVE_PX / 2;
          const brk = {
            key,
            turnStart,
            t0: cutStart,
            t1: cutEnd,
            omittedMs: cutEnd - cutStart,
            x0: x,
            x1: x + FOLD_WAVE_PX,
            centerX,
            isLiveTail
          };
          breaks.push(brk);
          pieces.push({ t0: cutStart, t1: cutEnd, x0: x, x1: x + FOLD_WAVE_PX, isBreak: true });
          x += FOLD_WAVE_PX;
          pieces.push({ t0: cutEnd, t1: b, x0: x, x1: x + FOLD_STUB_PX, isBreak: false });
          x += FOLD_STUB_PX;
        } else {
          pieces.push({ t0: a, t1: b, x0: x, x1: x + rawPx, isBreak: false });
          x += rawPx;
        }
      }
      if (x - blockStartX < 4) {
        const extraPx = 4 - (x - blockStartX);
        if (pieces.length) pieces[pieces.length - 1].x1 += extraPx;
        x = blockStartX + 4;
      }
    }

    blocks.push({ turn, start: turnStart, end: turnEnd, x: blockStartX, endX: x, pieces });
    x += GAP_PX;
  }

  const width = Math.max(0, x - GAP_PX) + 64;
  const mapBlockTime = (block, ms, liveNow = null) => {
    if (ms <= block.start) return block.x;
    if (ms >= block.end) {
      if (liveNow !== null && block.turn.end === null && ms > block.end) {
        return block.endX + ((ms - block.end) / 1000) * scale;
      }
      return block.endX;
    }
    for (const piece of block.pieces) {
      if (ms <= piece.t1) {
        const span = piece.t1 - piece.t0;
        const ratio = span <= 0 ? 0 : Math.max(0, Math.min(1, (ms - piece.t0) / span));
        return piece.x0 + ratio * (piece.x1 - piece.x0);
      }
    }
    return block.endX;
  };
  const toX = (ms, liveNow = null) => {
    if (!blocks.length) return 10;
    const block = blocks.findLast((item) => ms >= item.start) ?? blocks[0];
    return mapBlockTime(block, ms, liveNow);
  };
  const widthAt = (liveNow) => {
    const last = blocks.at(-1);
    if (!last || last.turn.end !== null || liveNow <= last.end) return width;
    return mapBlockTime(last, liveNow, liveNow) + 64;
  };
  return { blocks, breaks, hasFoldable, width, scale, toX, widthAt };
}

const LANES = [
  { id: "plan", name: "计划", en: "Plan", icon: '<path d="M7 4.5h6M7 8h6M7 11.5h6"/><path d="M2.8 4.6l.9.9 1.6-1.8M2.8 8.1l.9.9 1.6-1.8"/><circle cx="3.9" cy="11.5" r=".8"/>' },
  { id: "model", name: "模型", en: "Model", icon: '<path d="M8 1.8c.35 3 1.7 4.35 4.7 4.7-3 .35-4.35 1.7-4.7 4.7-.35-3-1.7-4.35-4.7-4.7 3-.35 4.35-1.7 4.7-4.7z"/>' },
  { id: "shell", name: "命令", en: "Shell", icon: '<path d="M3 5l3 3-3 3M8 11h5"/>' },
  // 读取 / 搜索 / 网络：Paseo 版按统一的工具类型分泳道时才会出现（Codex 版只用命令、文件、子代理、你、其它）。
  { id: "read", name: "读取", en: "Read", icon: '<path d="M4 2.5h5.5L12 5v8.5H4z"/><path d="M9.5 2.5V5H12M6 8h4M6 10.5h4"/>' },
  { id: "edit", name: "文件", en: "Files", icon: '<path d="M10.6 3.2l2.2 2.2-7 7H3.6v-2.2z"/>' },
  { id: "search", name: "搜索", en: "Search", icon: '<circle cx="7" cy="7" r="3.6"/><path d="M9.7 9.7l3.3 3.3"/>' },
  { id: "web", name: "网络", en: "Web", icon: '<circle cx="8" cy="8" r="5.5"/><path d="M2.5 8h11M8 2.5c1.6 1.6 2.3 3.4 2.3 5.5S9.6 11.9 8 13.5C6.4 11.9 5.7 10.1 5.7 8S6.4 4.1 8 2.5z"/>' },
  { id: "agent", name: "子代理", en: "Agents", icon: '<circle cx="5.5" cy="6" r="2"/><circle cx="11" cy="6" r="2"/><path d="M2.5 13c.4-2 1.6-3 3-3s2.6 1 3 3M8 13c.4-2 1.6-3 3-3s2.6 1 3 3"/>' },
  { id: "you", name: "你", en: "You", icon: '<circle cx="8" cy="5.5" r="2.5"/><path d="M3.5 13.5c.6-2.5 2.3-3.8 4.5-3.8s3.9 1.3 4.5 3.8"/>' },
  { id: "other", name: "其它", en: "Other", icon: '<circle cx="3.8" cy="8" r="1.2" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none"/><circle cx="12.2" cy="8" r="1.2" fill="currentColor" stroke="none"/>' }
];
const KIND_LABEL = {
  think: ["思考", "Thinking"],
  reply: ["回复", "Reply"],
  call: ["组织调用", "Tool call"],
  tool: ["工具", "Tool"],
  step: ["计划步骤", "Plan step"]
};
// 计划区最多显示的进度说明条数（没列计划时的推断）。
const MAX_NOTES = 8;
const glyph = (body, size = 14) => `<svg viewBox="0 0 16 16" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const WAVE_GLYPH = '<svg viewBox="0 0 14 10" width="11" height="8" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M1 3.3c1.5-1.6 3-1.6 4.5 0s3 1.6 4.5 0 2-1.2 3-.2"/><path d="M1 7.1c1.5-1.6 3-1.6 4.5 0s3 1.6 4.5 0 2-1.2 3-.2"/></svg>';
const WAVE_CUT_SVG = '<svg class="seg-wave-cut" viewBox="0 0 18 26" preserveAspectRatio="none" aria-hidden="true"><path class="seg-wave-fill" d="M5.5,0 C9.5,5.5 2.5,11 6.5,16.5 C9.5,20.5 5.5,23.5 6.5,26 L12.5,26 C11.5,23.5 15.5,20.5 12.5,16.5 C8.5,11 15.5,5.5 11.5,0 Z"/><path class="seg-wave-edge" d="M5.5,0 C9.5,5.5 2.5,11 6.5,16.5 C9.5,20.5 5.5,23.5 6.5,26"/><path class="seg-wave-edge" d="M11.5,0 C15.5,5.5 8.5,11 12.5,16.5 C15.5,20.5 11.5,23.5 12.5,26"/></svg>';
const SEGMENT_ICONS = {
  think: '<path d="M8 2.5c.3 2.6 1.5 3.7 4 4-2.5.3-3.7 1.4-4 4-.3-2.6-1.5-3.7-4-4 2.5-.3 3.7-1.4 4-4z"/>',
  // 闭合圆角对话气泡：左下角圆弧与左侧竖边完整闭合。
  reply: '<path d="M3 4.5A1.5 1.5 0 0 1 4.5 3h7A1.5 1.5 0 0 1 13 4.5v5A1.5 1.5 0 0 1 11.5 11H7.4l-2.9 2.3V11A1.5 1.5 0 0 1 3 9.5Z"/>',
  call: '<path d="M5.6 4.5 2.4 8l3.2 3.5M10.4 4.5 13.6 8l-3.2 3.5"/>',
  failed: '<path d="M5 5l6 6M11 5l-6 6"/>',
  done: '<path d="M3.5 8.4l2.8 2.8 6.2-6.4"/>',
  stopped: '<rect x="5" y="5" width="6" height="6" rx="1" fill="currentColor" stroke="none"/>',
  pending: '<circle cx="8" cy="8" r="4.4"/>',
  // 进行中但回合已经停下（在等你回答、被中断）：半实心圆，不转。
  paused: '<circle cx="8" cy="8" r="4.4"/><path d="M8 3.6a4.4 4.4 0 0 1 0 8.8z" fill="currentColor" stroke="none"/>',
  note: '<circle cx="8" cy="8" r="2" fill="currentColor" stroke="none"/>'
};
// 八道光芒依次点亮，与看板列表里进行中的图标一致。
const SPINNER = Array.from({ length: 8 }, (_, index) => {
  const angle = (index * Math.PI) / 4;
  const point = (radius) => `${(8 + Math.sin(angle) * radius).toFixed(2)} ${(8 - Math.cos(angle) * radius).toFixed(2)}`;
  return `<path class="ray" d="M${point(2.6)}L${point(5.8)}" style="animation-delay:${index * 100 - 800}ms"/>`;
}).join("");

export const TRACE_STYLE = `
  .trace{display:grid;gap:9px}
  .trace-body{display:contents}
  .trace-head{display:flex;align-items:center;gap:8px;min-width:0;padding:0 2px}
  .trace-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;font-size:14px;letter-spacing:-.01em}
  .trace-model{flex:none;padding:1px 6px;border-radius:6px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:17px;
    color:var(--muted);background:color-mix(in srgb,currentColor 4.5%,transparent);box-shadow:inset 0 0 0 1px var(--line)}
  .trace-live{flex:none;margin-left:auto;display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:500;
    font-variant-numeric:tabular-nums;color:var(--running);background:color-mix(in srgb,var(--running) 11%,transparent);
    box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--running) 22%,transparent)}
  .trace-live[data-tone=done]{color:var(--ok);background:color-mix(in srgb,var(--ok) 11%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ok) 24%,transparent)}
  .trace-live[data-tone=human]{color:var(--attention);background:color-mix(in srgb,var(--attention) 12%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--attention) 24%,transparent)}
  .trace-live[data-tone=idle]{color:var(--muted);background:color-mix(in srgb,currentColor 5%,transparent);box-shadow:inset 0 0 0 1px var(--line)}
  .trace-live[data-tone=danger]{color:var(--danger);background:color-mix(in srgb,var(--danger) 10%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--danger) 24%,transparent)}
  .trace-live svg .ray,.seg-bar svg .ray,.plan-mark svg .ray{opacity:.18;animation:ray .8s linear infinite}
  .stats{position:relative;display:grid;grid-template-columns:repeat(4,1fr);border-radius:10px;
    background:color-mix(in srgb,currentColor 2.6%,transparent);box-shadow:inset 0 0 0 1px var(--line)}
  .stat{min-width:0;padding:7px 10px;box-shadow:-1px 0 0 var(--line)}
  .stat:first-child{box-shadow:none;border-radius:10px 0 0 10px}
  .stat:last-child{border-radius:0 10px 10px 0}
  .stat b{display:block;font-size:14px;font-weight:600;line-height:1.3;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .stat span{display:block;font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .stat{cursor:help}
  .stat:focus-visible{outline:2px solid var(--running);outline-offset:-2px}
  .stat:hover,.stat:focus-visible{background:color-mix(in srgb,currentColor 3.5%,transparent)}
  .stat-tip{display:none;position:absolute;z-index:5;top:calc(100% + 5px);inset-inline:0;pointer-events:none;
    padding:6px 10px;border-radius:8px;font-size:11.5px;line-height:1.45;overflow-wrap:anywhere;
    background:var(--cc-card-bg,Canvas);box-shadow:0 0 0 1px var(--line),0 4px 12px rgba(0,0,0,.12)}
  .stat:focus-visible .stat-tip,.stats:not(:has(:focus-visible)) .stat:hover .stat-tip{display:block}
  .tl{display:grid;grid-template-columns:auto 1fr;border-radius:10px;box-shadow:inset 0 0 0 1px var(--line);overflow:hidden}
  .tl-labels{display:grid;grid-auto-rows:34px;grid-template-rows:28px;box-shadow:1px 0 0 var(--line);z-index:1}
  .tl-controls{display:flex;align-items:center;gap:4px;padding:0 7px;background:color-mix(in srgb,currentColor 2.2%,transparent);box-shadow:inset 0 -1px 0 var(--line)}
  .tl-zoom{display:flex;border-radius:6px;background:var(--cc-card-bg,Canvas);box-shadow:inset 0 0 0 1px var(--line);overflow:hidden}
  .tl-zoom button{width:21px;height:19px;font-size:12px;line-height:1;color:var(--muted);transition:color .12s ease,background-color .12s ease}
  .tl-zoom button:hover{color:inherit;background:var(--hover)}
  .tl-zoom button+button{box-shadow:-1px 0 0 var(--line)}
  .tl-fold{margin-left:auto;display:inline-flex;align-items:center;justify-content:center;height:19px;padding:0 5px;border-radius:6px;
    color:var(--muted);background:var(--cc-card-bg,Canvas);box-shadow:inset 0 0 0 1px var(--line);transition:color .12s ease,background-color .12s ease}
  .tl-fold:hover{color:inherit;background:var(--hover)}
  .tl-fold[aria-pressed=true]{color:var(--running);background:color-mix(in srgb,var(--running) 10%,var(--cc-card-bg,Canvas));
    box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--running) 28%,transparent)}
  .tl-lane{display:flex;align-items:flex-start;gap:7px;min-width:0;padding:5px 9px 5px 7px;box-shadow:inset 0 1px 0 color-mix(in srgb,currentColor 6%,transparent)}
  .tl-lane:nth-child(2){box-shadow:none}
  .tl-tile{--tile-tone:currentColor;flex:none;display:grid;place-items:center;width:24px;height:24px;border-radius:7px;color:var(--tile-tone);
    background:color-mix(in srgb,var(--tile-tone) 8%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--tile-tone) 16%,transparent)}
  .tl-lane[data-lane=model] .tl-tile{--tile-tone:#6366f1}
  .tl-lane[data-lane=plan] .tl-tile{--tile-tone:#10b981}
  .tl-lane[data-lane=edit] .tl-tile{--tile-tone:#d97706}
  .tl-lane[data-lane=read] .tl-tile{--tile-tone:#0891b2}
  .tl-lane[data-lane=search] .tl-tile{--tile-tone:#0d9488}
  .tl-lane[data-lane=web] .tl-tile{--tile-tone:#2563eb}
  .tl-lane[data-lane=agent] .tl-tile{--tile-tone:#8b5cf6}
  .tl-lane[data-lane=you] .tl-tile{--tile-tone:var(--attention)}
  .tl-lane[data-lane=shell] .tl-tile,.tl-lane[data-lane=other] .tl-tile{color:var(--text);background:color-mix(in srgb,currentColor 4.5%,transparent);box-shadow:inset 0 0 0 1px var(--line)}
  .tl-name{display:flex;flex-direction:column;min-width:0;padding-top:1px;line-height:1.18}
  .tl-name b{font-size:12px;font-weight:500;white-space:nowrap}
  .tl-name span{font-size:10.5px;color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}
  .tl-scroll{position:relative;overflow-x:auto;overflow-y:hidden;scrollbar-width:thin}
  /* Windows 上换成下面的 4px 细条（scrollbar-width 不是 auto 时 Chromium 不用 ::-webkit-scrollbar）；macOS 保持系统悬浮滚动条 */
  :host([data-companion-os=windows]) :is(.tl-scroll,.plan-list){scrollbar-width:auto}
  .tl-scroll::-webkit-scrollbar{height:4px}
  .plan-list::-webkit-scrollbar{width:4px}
  .tl-scroll::-webkit-scrollbar-thumb,.plan-list::-webkit-scrollbar-thumb{background:color-mix(in srgb,currentColor 26%,transparent);border-radius:2px}
  .tl-scroll::-webkit-scrollbar-track,.plan-list::-webkit-scrollbar-track{background:transparent}
  .tl-track{position:relative;display:grid;grid-auto-rows:34px;grid-template-rows:28px;min-width:100%}
  .tl-axis{position:relative;font-size:10.5px;color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap;
    background:color-mix(in srgb,currentColor 2.2%,transparent);box-shadow:inset 0 -1px 0 var(--line)}
  .tl-axis>span{position:absolute;top:7px;transform:translateX(-50%)}
  .tl-axis .gap-label{transform:translateX(-50%);color:color-mix(in srgb,currentColor 38%,transparent)}
  .tl-axis .now{top:5px;transform:translateX(-100%);padding:1px 7px;border-radius:999px;font-weight:500;color:var(--running);background:color-mix(in srgb,var(--running) 12%,transparent)}
  .tl-axis .wave-pill{position:absolute;z-index:1;top:4px;transform:translateX(-50%);display:inline-flex;align-items:center;gap:4px;height:20px;padding:0 7px;
    border:0;border-radius:999px;font:inherit;font-size:10.5px;font-weight:500;line-height:1;color:var(--muted);background:var(--cc-card-bg,Canvas);
    box-shadow:inset 0 0 0 1px var(--line),0 1px 2px rgba(0,0,0,.04);cursor:pointer;transition:color .12s ease,box-shadow .12s ease,background-color .12s ease}
  .tl-axis .wave-pill svg{flex:none}
  .tl-axis .wave-pill:hover{color:inherit;background:color-mix(in srgb,var(--running) 7%,var(--cc-card-bg,Canvas));
    box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--running) 42%,transparent)}
  .tl-row{position:relative;box-shadow:inset 0 1px 0 color-mix(in srgb,currentColor 6%,transparent)}
  .tl-row:nth-child(2){box-shadow:none}
  .tl-grid{position:absolute;top:28px;bottom:0;border-left:1px dashed color-mix(in srgb,currentColor 8%,transparent);pointer-events:none}
  .tl-gap{position:absolute;top:28px;bottom:0;background:repeating-linear-gradient(135deg,color-mix(in srgb,currentColor 4%,transparent) 0 4px,transparent 4px 8px);pointer-events:none}
  .tl-wave-band{position:absolute;top:28px;bottom:0;width:24px;pointer-events:none;
    background:linear-gradient(90deg,transparent 0%,color-mix(in srgb,currentColor 3.5%,transparent) 28%,color-mix(in srgb,currentColor 3.5%,transparent) 72%,transparent 100%)}
  .tl-link{position:absolute;border-left:1px dashed color-mix(in srgb,currentColor 18%,transparent);pointer-events:none}
  .seg-bar{--tone:#64748b;position:absolute;top:5px;height:24px;min-width:2px;display:flex;align-items:center;gap:5px;padding:0 7px;overflow:hidden;
    border-radius:7px;font-size:11.5px;font-weight:500;white-space:nowrap;color:color-mix(in srgb,var(--tone) 82%,currentColor);
    background:color-mix(in srgb,var(--tone) 12.5%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--tone) 26%,transparent);
    transition:box-shadow .12s ease,background-color .12s ease}
  .seg-bar:hover{z-index:4;box-shadow:inset 0 0 0 1.2px color-mix(in srgb,var(--tone) 54%,transparent),0 2px 6px rgba(0,0,0,.07)}
  .seg-bar[data-narrow]{padding:0}
  .seg-bar[data-icon-only]{justify-content:center;padding:0}
  .seg-bar[data-icon-only] .seg-text{display:none}
  .seg-bar[data-compact] .seg-dur{display:none}
  .seg-bar[data-narrow]>*{display:none}
  .seg-bar svg{flex:none}
  .seg-bar .seg-text{min-width:0;overflow:hidden;text-overflow:ellipsis}
  .seg-bar .seg-dur{flex:none;margin-left:auto;padding-left:3px;font-size:11px;opacity:.7;font-variant-numeric:tabular-nums}
  .seg-bar .seg-wave-cut{position:absolute;top:-1px;width:18px;height:26px;pointer-events:none;z-index:2}
  .seg-bar .seg-wave-fill{fill:var(--cc-card-bg,Canvas)}
  .seg-bar .seg-wave-edge{fill:none;stroke:color-mix(in srgb,var(--tone) 46%,transparent);stroke-width:1.25}
  .seg-bar[data-kind=think]{--tone:#8b5cf6}
  .seg-bar[data-kind=reply]{--tone:#3b82f6}
  .seg-bar[data-kind=call]{--tone:#0ea5e9}
  .seg-bar[data-kind=tool]{--tone:#64748b;color:color-mix(in srgb,currentColor 80%,transparent);background:color-mix(in srgb,currentColor 5.5%,transparent);
    box-shadow:inset 0 0 0 1px color-mix(in srgb,currentColor 13%,transparent)}
  .seg-bar[data-kind=tool]:hover{box-shadow:inset 0 0 0 1.2px color-mix(in srgb,currentColor 28%,transparent),0 2px 6px rgba(0,0,0,.07)}
  .seg-bar[data-kind=tool] .seg-wave-edge{stroke:color-mix(in srgb,currentColor 24%,transparent)}
  .seg-bar[data-lane=you]{--tone:var(--attention);color:var(--attention)}
  .seg-bar[data-failed]{--tone:var(--danger);color:var(--danger);background:color-mix(in srgb,var(--danger) 11%,transparent);
    box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--danger) 30%,transparent)}
  .seg-bar[data-live]{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--tone) 36%,transparent),inset -2.5px 0 0 var(--tone)}
  .needs{position:absolute;top:6px;display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:550;white-space:nowrap;
    color:color-mix(in srgb,var(--attention) 76%,currentColor);background:color-mix(in srgb,var(--attention) 11%,var(--cc-card-bg,Canvas));
    box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--attention) 26%,transparent)}
  .turn-end{position:absolute;top:8px;display:grid;place-items:center;width:18px;height:18px;border-radius:50%;color:var(--muted);
    background:color-mix(in srgb,currentColor 6%,transparent);box-shadow:inset 0 0 0 1px var(--line)}
  .turn-end[data-status=done]{color:var(--ok);background:color-mix(in srgb,var(--ok) 13%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ok) 30%,transparent)}
  .turn-end[data-status=interrupted],.turn-end[data-status=stalled],.turn-end[data-status=failed]{color:var(--danger);background:color-mix(in srgb,var(--danger) 10%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--danger) 28%,transparent)}
  .trace-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:16px;padding:0 3px;font-size:11.5px;color:var(--muted)}
  .trace-foot-detail{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .trace-foot[data-active] .trace-foot-detail{color:inherit;font-weight:500}
  .trace-foot-meta{flex:none;font-size:11px;font-variant-numeric:tabular-nums;opacity:.8}
  .trace-empty{margin:4px 6px;font-size:12.5px;line-height:1.55;color:var(--muted)}
  .plan{display:grid;gap:3px;padding:7px 10px;border-radius:10px;
    background:color-mix(in srgb,currentColor 2.6%,transparent);box-shadow:inset 0 0 0 1px var(--line)}
  .plan-head{display:flex;align-items:baseline;gap:8px;min-width:0;font-variant-numeric:tabular-nums}
  .plan-head b{flex:none;font-size:12px;font-weight:600}
  .plan-head span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;color:var(--muted)}
  .plan-head .plan-elapsed{flex:none;margin-left:auto}
  .plan-list{list-style:none;margin:0;padding:0;display:grid;max-height:156px;overflow:auto;scrollbar-width:thin}
  .plan-step{display:grid;grid-template-columns:16px minmax(0,1fr) auto;column-gap:7px;align-items:center;min-height:22px;font-size:12px}
  .plan-mark{display:grid;place-items:center;color:var(--muted)}
  .plan-step[data-status=completed] .plan-mark{color:var(--ok)}
  .plan-step[data-status=in_progress] .plan-mark{color:var(--running)}
  .plan-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .plan-step[data-status=completed] .plan-text{color:var(--text)}
  .plan-step[data-status=pending] .plan-text{color:var(--muted)}
  .plan-step[data-status=in_progress] .plan-text{font-weight:500}
  .plan-dur{font-size:11px;color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}
  .plan-note{margin:1px 0 0;font-size:11.5px;line-height:1.5;color:var(--muted)}
  .seg-bar[data-kind=step]{--tone:#10b981}
  .seg-bar[data-kind=step][data-live]{--tone:var(--running)}
  .seg-bar[data-kind=step][data-paused]{--tone:var(--attention)}
`;

function seconds(ms) {
  if (!Number.isFinite(ms)) return "";
  const total = ms / 1000;
  if (total < 10) return `${total.toFixed(1)}s`;
  if (total < 60) return `${Math.round(total)}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${String(Math.round(total % 60)).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
const compact = (value) => (value >= 10_000 ? `${Math.round(value / 1000)}k` : value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value));
const clock = (ms) => new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const clockSec = (ms) => new Date(ms).toLocaleTimeString("zh-CN", { hour12: false });

/**
 * 统计条的四格：[显示值, 标签, key, 悬停说明]。悬停说明写清口径，算不出来时写原因。
 * - 输出 token：tokens.output 为 null / 缺失表示宿主没有上报（如 Paseo 里经 ACP 接入的 Antigravity），显示「—」而不是 0。
 * - token 速度 = 本回合输出 token ÷ 模型用时；模型用时是模型泳道（思考 + 回复）已结束段的时长并集（重叠只算一次），不含工具与等你。
 */
/**
 * 回合结束状态 → 展示用的结果（标题、图标与样式共用）：completed（契约值）与 done（旧数据源）是成功，
 * failed 失败，interrupted 中断，stopped 你停止的，stalled 长时间没有进展；未知取值按中断显示。
 */
export function turnOutcome(status) {
  if (status === "completed" || status === "done") return "done";
  if (status === "failed" || status === "stopped" || status === "stalled") return status;
  return "interrupted";
}

/** 一组段的时长并集（毫秒）：重叠部分只算一次（例如补出的「准备…」段与相邻段相接或重叠时不重复计入模型用时）。 */
export function unionMs(segments) {
  const spans = segments.map((segment) => [segment.start, segment.end])
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let from = -Infinity;
  let to = -Infinity;
  for (const [start, end] of spans) {
    if (start > to) { if (to > from) total += to - from; from = start; to = end; }
    else to = Math.max(to, end);
  }
  if (to > from) total += to - from;
  return total;
}

export function turnStats(turn, current, t) {
  const tokens = turn.tokens ?? {};
  const output = Number.isFinite(tokens.output) ? Math.max(0, tokens.output) : null;
  const reasoning = Number.isFinite(tokens.reasoning) ? tokens.reasoning : 0;
  const closed = turn.segments.filter((segment) => segment.end !== null);
  const modelSegments = closed.filter((segment) => segment.lane === "model");
  const busy = unionMs(modelSegments);
  const modelTime = modelSegments.length ? seconds(busy) : "—";
  const toolMs = closed.filter((segment) => segment.kind === "tool").reduce((sum, segment) => sum + segment.end - segment.start, 0);
  const running = turn.end === null;
  const elapsed = (turn.end ?? current) - turn.start;
  const speed = output && busy > 0 ? Math.round((output * 1000) / busy) : null;
  const approx = t("历史回合的段起点按相邻事件推算，是近似值。", "Segment starts in past turns are inferred, so this is approximate.");

  const elapsedHint = [
    running ? t("本回合到现在的用时", "Elapsed time so far in this turn") : t("本回合从开始到结束的用时", "Total turn duration"),
    t("其中模型 {model}、工具 {tool}（并行的工具时间会重叠计算）。", "Model {model}, tools {tool} (parallel tools overlap).", { model: modelTime, tool: seconds(toolMs) || "0s" }),
  ].join("。");
  const second = Number.isFinite(turn.ttftMs)
    ? [seconds(turn.ttftMs), t("首字", "TTFT"), null, t("首字（TTFT）：从回合开始到模型输出第一个 token 的时间。", "Time from turn start to the first output token.")]
    : [modelTime, t("模型", "Model"), null, t("模型用时：模型泳道里思考与回复段的时长之和，不含工具与等你。", "Model time: sum of thinking and reply segments, excluding tools and waiting.")];
  const outputCell = output === null
    ? ["—", t("输出 token", "Output"), null, t("这个 provider 没有上报输出 token（如 Paseo 里经 ACP 接入的 Antigravity），无法统计。", "This provider does not report output tokens (e.g. Antigravity over ACP in Paseo).")]
    : [compact(output), t("输出 token", "Output"), null, t("本回合输出 {out} token，其中推理 {reason}。", "{out} output tokens this turn ({reason} reasoning).", { out: output, reason: reasoning })];
  const formula = t("token 速度 = 本回合输出 token ÷ 模型用时（思考 + 回复，不含工具与等你）。", "Speed = output tokens ÷ model time (thinking + reply; excludes tools and waiting).");
  let speedHint;
  if (speed !== null) speedHint = `${formula}${t("现在是 {out} ÷ {busy} ≈ {speed} token/s。", " Now {out} ÷ {busy} ≈ {speed} tok/s.", { out: output, busy: seconds(busy), speed })}${approx}`;
  else if (output === null) speedHint = `${formula}${t("无法计算：这个 provider 没有上报输出 token。", " Unavailable: the provider does not report output tokens.")}`;
  else if (output === 0) speedHint = `${formula}${t("无法计算：本回合还没有输出 token。", " Unavailable: no output tokens yet.")}`;
  else speedHint = `${formula}${t("无法计算：还没有结束的模型段。", " Unavailable: no finished model segment yet.")}`;
  return [
    [seconds(elapsed), t("回合用时", "Turn"), "elapsed", elapsedHint],
    second,
    outputCell,
    [speed === null ? "—" : `${speed}/s`, t("token 速度", "Speed"), null, speedHint],
  ];
}

export function createTraceView({ rpc, effects, signal, threads, element, fail, isVisible, locale = "zh-CN" }) {
  const t = createTranslator(locale);
  const kindText = (kind) => (KIND_LABEL[kind] ? t(KIND_LABEL[kind][0], KIND_LABEL[kind][1]) : kind);
  const root = element("div", "trace");
  let threadId = null;
  let threadTitle = null;
  let data = null;
  let receivedAt = 0;
  let scale = null;
  let foldEnabled = true;
  const expandedBreaks = new Set();
  let loop = null;
  let active = false;
  let live = [];
  let liveTimer = null;
  let layout = null;
  let interactedAt = -Infinity;
  let redrawTimer = null;

  function stopLoop() {
    loop?.abort();
    loop = null;
  }
  // 当前会话的长轮询：会话记录一变就返回新的 Trace。
  function startLoop() {
    if (loop || !threadId || !active || signal.aborted) return;
    const controller = new AbortController();
    const id = threadId;
    loop = controller;
    void (async () => {
      let since = null;
      while (!controller.signal.aborted && !signal.aborted) {
        try {
          const next = await rpc("trace", { threadId: id, since, waitMs: since ? TRACE_WAIT_MS : 0 }, { signal: controller.signal, timeoutMs: TRACE_WAIT_MS + 15_000 });
          if (controller.signal.aborted) break;
          // 服务端只在超时后才返回未变化的结果；万一立即返回，也歇一下再连，避免空转。
          const unchanged = since !== null && next.sig === since;
          since = next.sig;
          if (next.sig !== data?.sig || next.threadId !== data?.threadId) accept(next);
          if (unchanged) await new Promise((resolve) => effects.timeout(resolve, TRACE_RETRY_MS));
        } catch (error) {
          if (controller.signal.aborted || signal.aborted) break;
          fail(error);
          await new Promise((resolve) => effects.timeout(resolve, TRACE_RETRY_MS));
        }
      }
    })();
  }

  function accept(next) {
    if (next.threadId !== data?.threadId) {
      scale = null;
      expandedBreaks.clear();
    }
    data = next;
    // 用服务端时钟与本地时钟的差来推算「现在」，避免两边时钟不一致时进行中的段抖动。
    receivedAt = Date.now() - next.now;
    drawWhenSettled();
  }
  // 新数据会整体重建时间轴；用户正在滚动时先攒着，停下后再画最新的一份。
  function drawWhenSettled() {
    const wait = interactedAt + SCROLL_SETTLE_MS - performance.now();
    if (wait <= 0) { draw(); return; }
    redrawTimer?.();
    redrawTimer = effects.timeout(() => { redrawTimer = null; drawWhenSettled(); }, wait);
  }
  const now = () => Date.now() - receivedAt;

  function chooseScale(turns, viewport) {
    const last = turns.at(-1);
    const span = Math.max(((last.end ?? now()) - last.start) / 1000, 45);
    // 让最近一个回合正好铺满可视宽度；之后进行中的段按这个比例继续向右长。
    // 但至少 6px/秒，保证十来秒的段能写下文字和秒数；放不下就横向滚动，默认跟着最新的一段。
    return Math.min(Math.max((viewport - 56) / span, MIN_SCALE), MAX_SCALE);
  }

  function lanesOf(turns, withPlan) {
    const used = new Set(withPlan ? ["plan", "model"] : ["model"]);
    for (const turn of turns) for (const segment of turn.segments) used.add(segment.lane);
    if (turns.some((turn) => turn.asking)) used.add("you");
    return LANES.filter((lane) => used.has(lane.id));
  }

  function statOf(turn) {
    return turnStats(turn, now(), t);
  }
  // 时间轴重画时只更新统计格里的文字，保留鼠标命中位置和键盘焦点。
  const head = element("div", "trace-head");
  const stats = element("div", "stats");
  const body = element("div", "trace-body");

  function segmentTitle(segment, current) {
    const duration = (segment.end ?? current) - segment.start;
    const kind = kindText(segment.kind);
    const parts = [segment.kind === "tool" ? segment.label : kind, seconds(duration)];
    if (segment.kind !== "tool" && segment.label && segment.label !== kind && segment.label !== KIND_LABEL[segment.kind]?.[0]) parts.push(segment.label);
    if (segment.tokens) parts.push(
      t("输出 {n} token", "{n} output tok", { n: segment.tokens.output }),
      segment.tokens.reasoning ? t("推理 {n}", "{n} reasoning", { n: segment.tokens.reasoning }) : "",
      segment.tokens.perSecond ? `${segment.tokens.perSecond} tok/s` : ""
    );
    if (segment.failed) parts.push(t("失败", "Failed"));
    return parts.filter(Boolean).join(" · ");
  }

  function segmentText(segment) {
    if (segment.kind === "step") return segment.label;
    if (segment.end === null) return segment.lane === "you" ? t("等你回答", "Waiting for you") : segment.label;
    if (segment.kind === "tool") return segment.label;
    if (segment.kind === "reply") return segment.label;
    if (segment.kind === "call") return segment.tokens ? `${compact(segment.tokens.output)} tok` : t("组织调用", "Tool call");
    return segment.tokens ? t("思考 · {n} tok", "Thinking · {n} tok", { n: compact(segment.tokens.output) }) : t("思考", "Thinking");
  }

  function paintSegment(bar, segment, current, liveNow = null) {
    const left = layout.toX(segment.start, liveNow);
    const segEnd = segment.end ?? current;
    const width = Math.max(layout.toX(segEnd, liveNow) - left, 2);
    bar.style.left = `${left}px`;
    bar.style.width = `${width}px`;
    const isLive = segment.end === null;
    bar.toggleAttribute("data-narrow", width < ICON_MIN_PX);
    bar.toggleAttribute("data-icon-only", width < (isLive ? 40 : LABEL_MIN_PX));
    bar.toggleAttribute("data-compact", width < (isLive ? 40 : DURATION_MIN_PX));
    bar.title = segmentTitle(segment, current);
    const duration = bar.querySelector(".seg-dur");
    if (duration) duration.textContent = seconds(segEnd - segment.start);

    // 跨越波浪断口的段：叠加与本段同色描边的双波浪断口，并把左侧文本限制在第一道波浪前，避免裁字。
    const crossing = layout.breaks.filter((brk) => segment.start < brk.t0 && segEnd > brk.t1);
    const textNode = bar.querySelector(".seg-text");
    if (textNode) {
      if (crossing.length > 0) {
        const firstOffset = Math.max(0, crossing[0].centerX - left - 11);
        const maxText = Math.max(0, firstOffset - 23);
        textNode.style.maxWidth = `${maxText}px`;
        textNode.style.display = maxText < 14 ? "none" : "";
      } else {
        textNode.style.maxWidth = "";
        textNode.style.display = "";
      }
    }
    const existingCuts = bar.querySelectorAll(".seg-wave-cut");
    if (existingCuts.length !== crossing.length) {
      for (const cut of existingCuts) cut.remove();
      for (const brk of crossing) {
        const holder = element("span", "");
        holder.innerHTML = WAVE_CUT_SVG;
        const cut = holder.firstElementChild;
        cut.style.left = `${Math.round(brk.centerX - left - 9)}px`;
        bar.append(cut);
      }
    } else {
      crossing.forEach((brk, idx) => {
        existingCuts[idx].style.left = `${Math.round(brk.centerX - left - 9)}px`;
      });
    }
  }

  // 计划泳道：有起点的步骤画成段。进行中的步骤在回合进行时随时间生长，回合停下后止于回合结束。
  function planSegments(plan, lastTurn) {
    if (!plan?.steps?.length) return [];
    const running = lastTurn.end === null;
    return plan.steps.flatMap((step, index) => {
      if (!Number.isFinite(step.startedAt)) return [];
      const open = step.status === "in_progress";
      const end = open ? (running ? null : Math.max(step.startedAt, lastTurn.end)) : (step.endedAt ?? null);
      if (end !== null && !Number.isFinite(end)) return [];
      // 和别的步骤一起被标成完成、用时不详的，不画零长度的段。
      if (step.estimated && end !== null && end - step.startedAt < 1000) return [];
      return [{ kind: "step", lane: "plan", start: step.startedAt, end, label: `${index + 1}. ${step.text}`, paused: open && !running }];
    });
  }

  // 计划区：结构化步骤、状态与每步用时；没列计划时，退回本回合的进度说明（推断）。
  function planSection(plan, lastTurn, current) {
    const running = lastTurn.end === null;
    const box = element("div", "plan");
    const list = element("ol", "plan-list");
    const row = (status, icon, text, duration) => {
      const item = element("li", "plan-step");
      item.dataset.status = status;
      const mark = element("span", "plan-mark");
      mark.innerHTML = glyph(icon, 12);
      const label = element("span", "plan-text", text);
      label.title = text;
      const time = element("span", "plan-dur", duration);
      item.append(mark, label, time);
      list.append(item);
      return time;
    };
    if (plan?.steps?.length) {
      const done = plan.steps.filter((step) => step.status === "completed").length;
      const stopAt = running ? current : lastTurn.end;
      const finished = done === plan.steps.length;
      const lastEnd = Math.max(...plan.steps.map((step) => step.endedAt ?? -Infinity));
      const head = element("div", "plan-head");
      if (plan.source === "message") head.title = t("来源：助手结构化进度消息；状态由模型报告，不代表验证通过", "Source: structured assistant progress message (self-reported)");
      const elapsed = element("span", "plan-elapsed", t(finished ? "共用 {dur}" : "已用 {dur}", finished ? "Total {dur}" : "Elapsed {dur}", { dur: seconds((finished ? lastEnd : stopAt) - plan.startedAt) }));
      head.append(element("b", "", t("计划", "Plan")), element("span", "", finished ? t("{done} 步全部完成", "All {done} steps done", { done }) : t("第 {cur}/{total} 步", "Step {cur}/{total}", { cur: Math.min(done + 1, plan.steps.length), total: plan.steps.length })), elapsed);
      if (running && !finished) live.push({ kind: "since", node: elapsed, start: plan.startedAt, prefix: t("已用 ", "Elapsed ") });
      plan.steps.forEach((step, index) => {
        const open = step.status === "in_progress";
        const icon = step.status === "completed" ? SEGMENT_ICONS.done : open ? (running ? SPINNER : SEGMENT_ICONS.paused) : SEGMENT_ICONS.pending;
        const end = open ? stopAt : step.endedAt;
        const span = Number.isFinite(step.startedAt) && Number.isFinite(end) ? Math.max(0, end - step.startedAt) : null;
        // 推断出的起点：不足 1 秒说明是和别的步骤一起标成完成的，单步用时不详，不显示；否则写「约」。
        const duration = span === null || (step.estimated && span < 1000) ? "" : `${step.estimated ? t("约 ", "~") : ""}${seconds(span)}`;
        const time = row(step.status, icon, `${index + 1}. ${step.text}`, duration);
        if (step.estimated) time.title = t("没有单独标记这一步开始，用时按前一步完成时刻推断", "Start time inferred from previous step completion");
        if (open && running && Number.isFinite(step.startedAt)) live.push({ kind: "since", node: time, start: step.startedAt, prefix: "" });
      });
      box.append(head, list);
      if (plan.explanation) box.append(element("p", "plan-note", plan.explanation));
      return box;
    }
    const notes = (lastTurn.notes ?? []).slice(-MAX_NOTES);
    if (!notes.length) return null;
    const head = element("div", "plan-head");
    head.append(element("b", "", t("进展", "Progress")), element("span", "", t("未列计划，按进度说明推断", "Inferred from progress updates")));
    box.dataset.inferred = "";
    notes.forEach((note, index) => {
      const next = notes[index + 1]?.at ?? (running ? null : lastTurn.end);
      const last = index === notes.length - 1;
      const status = last && running ? "in_progress" : "completed";
      const time = row(status, last && running ? SPINNER : SEGMENT_ICONS.note, note.text, next === null ? seconds(current - note.at) : seconds(Math.max(0, next - note.at)));
      if (next === null) live.push({ kind: "since", node: time, start: note.at, prefix: "" });
    });
    box.append(head, list);
    return box;
  }

  function draw() {
    if (!active) return;
    live = [];
    if (!threadId) {
      root.replaceChildren(element("p", "trace-empty", t(
        "把鼠标停在看板的任务上，这里会显示它的 Trace：思考、回复、工具调用各用了多久、输出了多少 token。",
        "Hover over a task on the board to view its live Trace: thinking, replies, tool calls, and token speed."
      )));
      return;
    }
    if (!data || data.threadId !== threadId) {
      root.replaceChildren(element("p", "trace-empty", t("正在读取会话记录…", "Loading session trace…")));
      return;
    }
    const turns = data.turns ?? [];
    const title = threadTitle ?? threads?.title(threadId) ?? t("会话", "Session");
    if (!turns.length) {
      root.replaceChildren(element("p", "trace-empty", t("「{title}」最近没有可展示的回合。", 'No recent turns to show for "{title}".', { title })));
      return;
    }
    const scroller = root.querySelector(".tl-scroll");
    const pinned = !scroller || scroller.scrollLeft + scroller.clientWidth >= scroller.scrollWidth - 24;
    // 旧容器替换后脱离文档，scrollLeft 会读成 0，必须在替换前记下。
    const previousLeft = scroller?.scrollLeft ?? 0;
    // 可视宽度 = 卡片宽减去左侧泳道名一栏。
    const viewport = Math.max(root.getBoundingClientRect().width - 96, 160);
    scale ??= chooseScale(turns, viewport);
    const current = now();
    const lastTurn = turns.at(-1);
    const steps = planSegments(data.plan, lastTurn);
    layout = buildTimelineLayout(turns, current, {
      scale,
      fold: foldEnabled,
      expandedBreaks,
      extraSegments: steps
    });
    const lanes = lanesOf(turns, steps.length > 0);

    head.replaceChildren(element("span", "trace-title", title));
    if (data.model) head.append(element("span", "trace-model", data.model));
    head.title = t("最近 {n} 个回合", "Last {n} turns", { n: turns.length });
    const status = element("span", "trace-live");
    if (lastTurn.end === null) {
      const open = lastTurn.segments.findLast((segment) => segment.end === null);
      if (lastTurn.asking) { status.dataset.tone = "human"; status.textContent = t("▲ 需要你", "▲ Needs you"); }
      else {
        status.innerHTML = glyph(SPINNER, 11);
        const text = element("span", "", "");
        status.append(text);
        live.push({ kind: "status", node: text, segment: open, label: open?.kind === "tool" ? t("工具运行", "Running tool") : open ? kindText(open.kind) ?? t("进行中", "Running") : t("进行中", "Running") });
      }
    } else if (lastTurn.asking) { status.dataset.tone = "human"; status.textContent = t("▲ 需要你", "▲ Needs you"); }
    else {
      const outcome = turnOutcome(lastTurn.status);
      const time = clock(lastTurn.end);
      if (outcome === "done") {
        status.dataset.tone = "done";
        status.innerHTML = glyph(SEGMENT_ICONS.done, 11);
        status.append(element("span", "", t("已完成 · {time}", "Done · {time}", { time })));
      } else if (outcome === "stopped") {
        status.dataset.tone = "idle";
        status.textContent = t("已停止 · {time}", "Stopped · {time}", { time });
      } else {
        status.dataset.tone = "danger";
        status.textContent = outcome === "failed" ? t("已失败 · {time}", "Failed · {time}", { time })
          : outcome === "stalled" ? t("没动静 · {time}", "Stalled · {time}", { time }) : t("已中断 · {time}", "Interrupted · {time}", { time });
      }
    }
    head.append(status);

    for (const [index, [value, label, key, hint]] of statOf(lastTurn).entries()) {
      let cell = stats.children[index];
      if (!cell) {
        cell = element("div", "stat");
        cell.tabIndex = 0;
        const tip = element("div", "stat-tip");
        tip.id = `stat-tip-${index}`;
        tip.setAttribute("role", "tooltip");
        cell.setAttribute("aria-describedby", tip.id);
        cell.append(element("b"), element("span"), tip);
        stats.append(cell);
      }
      const [strong, name, tip] = cell.children;
      strong.textContent = value;
      name.textContent = label;
      tip.textContent = hint;
      if (key === "elapsed" && lastTurn.end === null) live.push({ kind: "elapsed", node: strong, turn: lastTurn });
    }

    const labels = element("div", "tl-labels");
    const controls = element("div", "tl-controls");
    const zoom = element("span", "tl-zoom");
    for (const [text, factor, label] of [["−", 1 / ZOOM, t("缩小", "Zoom out")], ["+", ZOOM, t("放大", "Zoom in")]]) {
      const button = element("button", "", text);
      button.type = "button";
      button.title = label;
      button.setAttribute("aria-label", label);
      button.addEventListener("click", () => {
        scale = Math.min(Math.max(scale * factor, 0.3), MAX_SCALE * 2);
        draw();
      });
      zoom.append(button);
    }
    controls.append(zoom);
    if (layout.hasFoldable || !foldEnabled) {
      const foldButton = element("button", "tl-fold");
      foldButton.type = "button";
      foldButton.setAttribute("aria-pressed", String(foldEnabled));
      const foldLabel = foldEnabled
        ? t("已开启长段波浪折叠，点击切换为线性展开", "Long idle folding on — click for linear scale")
        : t("已关闭长段折叠，点击开启波浪折叠", "Linear scale — click to fold long idle spans");
      foldButton.title = foldLabel;
      foldButton.setAttribute("aria-label", foldLabel);
      foldButton.innerHTML = WAVE_GLYPH;
      foldButton.addEventListener("click", () => {
        foldEnabled = !foldEnabled;
        expandedBreaks.clear();
        draw();
      });
      controls.append(foldButton);
    }
    labels.append(controls);

    for (const lane of lanes) {
      const row = element("div", "tl-lane");
      row.dataset.lane = lane.id;
      const tile = element("span", "tl-tile");
      tile.innerHTML = glyph(lane.icon, 13);
      const name = element("span", "tl-name");
      const count = turns.reduce((sum, turn) => sum + turn.segments.filter((segment) => segment.lane === lane.id && segment.kind === "tool").length, 0);
      name.append(element("b", "", t(lane.name, lane.en)));
      if (lane.id === "plan") name.append(element("span", "", t("{done}/{total} 步", "{done}/{total}", { done: data.plan.steps.filter((step) => step.status === "completed").length, total: data.plan.steps.length })));
      else if (lane.id !== "model" && lane.id !== "you") name.append(element("span", "", t("{n} 次", "{n}x", { n: count })));
      if (lane.id === "model" && data.model) row.title = data.model;
      row.append(tile, name);
      labels.append(row);
    }

    const scrollBox = element("div", "tl-scroll");
    // 只记用户输入（滚轮/触控板、拖滚动条）；跟随最新进度时的程序滚动不算。
    const markInteraction = (event) => {
      if (event.type !== "pointermove" || event.buttons) interactedAt = performance.now();
    };
    for (const type of ["wheel", "pointerdown", "pointermove"]) scrollBox.addEventListener(type, markInteraction, { passive: true });
    const track = element("div", "tl-track");
    track.style.width = `${layout.width}px`;
    const axis = element("div", "tl-axis");
    track.append(axis);
    const rowOf = new Map(lanes.map((lane) => {
      const row = element("div", "tl-row");
      track.append(row);
      return [lane.id, row];
    }));
    const laneRows = new Map();
    const subRowOf = new Map();
    for (const lane of lanes) {
      const list = lane.id === "plan" ? steps : turns.flatMap((turn) => turn.segments.filter((segment) => segment.lane === lane.id));
      const packed = packLaneSegments(list, layout.toX, current);
      laneRows.set(lane.id, packed.rows);
      for (const [segment, row] of packed.rowOfSegment) subRowOf.set(segment, row);
    }
    const laneHeight = new Map(lanes.map((lane) => [lane.id, laneRowHeight(laneRows.get(lane.id) ?? 1)]));
    const laneTop = new Map();
    let laneY = AXIS_H;
    for (const lane of lanes) {
      laneTop.set(lane.id, laneY);
      laneY += laneHeight.get(lane.id);
    }
    const templateRows = `${AXIS_H}px ${lanes.map((lane) => `${laneHeight.get(lane.id)}px`).join(" ")}`;
    labels.style.gridTemplateRows = templateRows;
    track.style.gridTemplateRows = templateRows;

    // 刻度与波浪断口：按比例挑间隔，刻度自动避让波浪胶囊以免重叠。
    const step = TICK_STEPS.find((value) => value * scale >= 70) ?? TICK_STEPS.at(-1);
    layout.blocks.forEach((block, index) => {
      const start = element("span", "", clock(block.start));
      start.style.left = `${block.x}px`;
      start.style.transform = "none";
      axis.append(start);
      const blockBreaks = layout.breaks.filter((brk) => brk.turnStart === block.start);
      let lastTickX = block.x + 42;
      for (let offset = step; block.start + offset * 1000 < block.end - step * 300; offset += step) {
        const ms = block.start + offset * 1000;
        if (blockBreaks.some((brk) => ms >= brk.t0 - 1500 && ms <= brk.t1 + 1500)) continue;
        const tickX = layout.toX(ms);
        if (tickX - lastTickX < 54) continue;
        if (blockBreaks.some((brk) => Math.abs(tickX - brk.centerX) < 58)) continue;
        lastTickX = tickX;
        const tick = element("span", "", `+${seconds(offset * 1000)}`);
        tick.style.left = `${tickX}px`;
        axis.append(tick);
        const line = element("span", "tl-grid");
        line.style.left = `${tickX}px`;
        track.append(line);
      }
      for (const brk of blockBreaks) {
        const pill = element("button", "wave-pill");
        pill.type = "button";
        pill.style.left = `${brk.centerX}px`;
        pill.innerHTML = WAVE_GLYPH;
        pill.append(element("span", "", seconds(brk.omittedMs)));
        pill.title = t(
          "折叠静默区间 {dur}（+{from} → +{to}），点击展开",
          "Folded idle gap {dur} (+{from} → +{to}) — click to expand",
          { dur: seconds(brk.omittedMs), from: seconds(brk.t0 - block.start), to: seconds(brk.t1 - block.start) }
        );
        pill.addEventListener("click", () => {
          expandedBreaks.add(brk.key);
          draw();
        });
        axis.append(pill);
        const band = element("span", "tl-wave-band");
        band.style.left = `${brk.centerX - 12}px`;
        track.append(band);
      }
      const next = layout.blocks[index + 1];
      if (next) {
        const gapX = block.endX + 4;
        const gap = element("span", "tl-gap");
        gap.style.left = `${gapX}px`;
        gap.style.width = `${GAP_PX - 8}px`;
        track.append(gap);
        const idle = element("span", "gap-label", "⋯");
        idle.style.left = `${gapX + (GAP_PX - 8) / 2}px`;
        idle.title = t("空闲 {dur}", "Idle {dur}", { dur: seconds(next.start - block.end) });
        axis.append(idle);
      }
    });
    if (lastTurn.end === null) {
      const pill = element("span", "now", t("现在", "Now"));
      pill.style.left = `${layout.toX(current) + 2}px`;
      axis.append(pill);
      live.push({ kind: "now", node: pill });
    }

    const defaultFootHint = layout.breaks.length > 0
      ? t("悬停时间段查看详情，点击「≈」可展开折叠区间", 'Hover any span for details; click "≈" to expand folded gaps')
      : t("悬停时间段查看完整耗时与说明", "Hover any span for duration and details");
    const footMetaText = layout.breaks.length > 0
      ? t("已折叠 {n} 处长段", "{n} folded", { n: layout.breaks.length })
      : (layout.hasFoldable ? t("已线性展开", "Linear scale") : "");
    const foot = element("div", "trace-foot");
    const footDetail = element("span", "trace-foot-detail", defaultFootHint);
    const footMeta = element("span", "trace-foot-meta", footMetaText);
    foot.append(footDetail, footMeta);

    const addBar = (segment) => {
      const row = rowOf.get(segment.lane) ?? rowOf.get("model");
      const subRow = subRowOf.get(segment) ?? 0;
      const bar = element("span", "seg-bar");
      bar.dataset.kind = segment.kind;
      bar.dataset.lane = segment.lane;
      bar.style.top = `${ROW_PAD + subRow * SUB_ROW_PITCH}px`;
      if (segment.failed) bar.dataset.failed = "";
      if (segment.paused) bar.dataset.paused = "";
      if (segment.end === null) bar.dataset.live = "";
      const icon = segment.end === null ? SPINNER : segment.failed ? SEGMENT_ICONS.failed : segment.paused ? SEGMENT_ICONS.paused
        : SEGMENT_ICONS[segment.kind === "step" ? "done" : segment.kind] ?? SEGMENT_ICONS.call;
      bar.innerHTML = glyph(segment.kind === "tool" && !segment.failed && segment.end !== null ? (LANES.find((lane) => lane.id === segment.lane)?.icon ?? icon) : icon, 11);
      bar.append(element("span", "seg-text", segmentText(segment)), element("span", "seg-dur", ""));
      paintSegment(bar, segment, current);
      bar.addEventListener("pointerenter", () => {
        foot.dataset.active = "";
        footDetail.textContent = bar.title;
      });
      bar.addEventListener("pointerleave", () => {
        delete foot.dataset.active;
        footDetail.textContent = defaultFootHint;
      });
      row.append(bar);
      if (segment.end === null) live.push({ kind: "bar", node: bar, segment });
      // 模型把活交给工具：从模型泳道到工具泳道画一道虚线。
      if (segment.kind === "tool" && laneTop.has(segment.lane) && laneTop.has("model")) {
        const fromY = laneTop.get("model") + laneHeight.get("model") - ROW_PAD;
        const toY = laneTop.get(segment.lane) + ROW_PAD + subRow * SUB_ROW_PITCH;
        if (toY > fromY) {
          const link = element("span", "tl-link");
          link.style.left = `${layout.toX(segment.start)}px`;
          link.style.top = `${fromY}px`;
          link.style.height = `${toY - fromY}px`;
          track.append(link);
        }
      }
    };
    for (const segment of steps) addBar(segment);
    for (const turn of turns) {
      for (const segment of turn.segments) addBar(segment);
      const endX = layout.toX(turn.end ?? current);
      if (turn.asking) {
        // 右边缘对齐回合结束，不越过回合间隔压到下一回合上。
        const needs = element("span", "needs", t("▲ 需要你", "▲ Needs you"));
        needs.style.left = `${endX}px`;
        needs.style.transform = "translateX(-100%)";
        needs.title = turn.end === null ? t("在等你回答", "Waiting for your reply") : t("回合以提问结束 · {time}", "Turn ended asking you · {time}", { time: clockSec(turn.end) });
        rowOf.get("you").append(needs);
      } else if (turn.end !== null) {
        const end = element("span", "turn-end");
        const outcome = turnOutcome(turn.status);
        end.dataset.status = outcome;
        const label = { done: t("完成", "Done"), stopped: t("你停止了这个回合", "Stopped by you"), failed: t("失败", "Failed"),
          stalled: t("长时间没有进展", "Stalled"), interrupted: t("中断", "Interrupted") }[outcome];
        end.title = `${label} · ${clockSec(turn.end)}`;
        end.innerHTML = glyph(SEGMENT_ICONS[outcome === "done" || outcome === "stopped" ? outcome : "failed"], 10);
        end.style.left = `${endX + 4}px`;
        rowOf.get("model").append(end);
      }
    }
    scrollBox.append(track);
    const timeline = element("div", "tl");
    timeline.append(labels, scrollBox);
    const plan = planSection(data.plan, lastTurn, current);
    body.replaceChildren(...[plan, timeline, foot].filter(Boolean));
    if (stats.parentNode !== root) root.replaceChildren(head, stats, body);
    // 停在最右边时跟随最新进度；用户往回翻看时不打扰。
    if (pinned) scrollBox.scrollLeft = scrollBox.scrollWidth;
    else scrollBox.scrollLeft = previousLeft;
    syncTicker();
  }

  // 进行中：每 250ms 只更新正在生长的那一段、「现在」标记和计时，不重建 DOM，保留既有波浪断口位置。
  function tick() {
    if (!live.length || !layout || !data) return;
    const current = now();
    const lastTurn = data.turns.at(-1);
    const scroller = root.querySelector(".tl-scroll");
    const pinned = scroller && scroller.scrollLeft + scroller.clientWidth >= scroller.scrollWidth - 24;
    const track = root.querySelector(".tl-track");
    if (track) track.style.width = `${layout.widthAt(current)}px`;
    for (const item of live) {
      if (item.kind === "bar") paintSegment(item.node, item.segment, current, current);
      else if (item.kind === "now") item.node.style.left = `${layout.toX(current, current) + 2}px`;
      else if (item.kind === "elapsed") item.node.textContent = seconds(current - item.turn.start);
      else if (item.kind === "status") item.node.textContent = `${item.label} ${seconds(current - (item.segment?.start ?? lastTurn.start))}`;
      else if (item.kind === "since") item.node.textContent = `${item.prefix}${seconds(current - item.start)}`;
    }
    if (pinned) scroller.scrollLeft = scroller.scrollWidth;
  }
  function syncTicker() {
    const want = active && live.length > 0 && isVisible();
    if (want && !liveTimer) liveTimer = effects.interval(tick, LIVE_TICK_MS);
    else if (!want && liveTimer) { liveTimer(); liveTimer = null; }
    if (want) tick();
  }

  // 切换到看板上指向的会话；同一会话只更新标题，不重连。
  function show(id, title = null) {
    threadTitle = title;
    if (id === threadId) return;
    threadId = id;
    stopLoop();
    draw();
    startLoop();
  }

  effects.add(() => { stopLoop(); liveTimer?.(); redrawTimer?.(); });
  return {
    root,
    show,
    setActive(next) {
      if (active === next) return;
      active = next;
      if (active) { draw(); startLoop(); } else { stopLoop(); syncTicker(); }
    },
    visibilityChanged(visible) {
      if (!active) return;
      if (visible) startLoop(); else stopLoop();
      syncTicker();
    }
  };
}
