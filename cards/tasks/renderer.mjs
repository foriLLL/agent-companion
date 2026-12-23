import { TRACE_STYLE, createTraceView } from "./trace.mjs";
import { MODIFIERS, createSwitcher, isMac, mergeRecent, modifierOf, orderByRecent, touchRecent } from "./switcher.mjs";
import { alertLevel, alertText, taskAlerts } from "./alerts.mjs";
import { DEFAULT_GROUP_VIEW, groupTasks, groupingMode, isGroupView, toggleCollapsed } from "./groups.mjs";
import { createTranslator } from "../../sdk/renderer.mjs";

// Companion 设置面板里本卡的一节。
export { settings } from "./settings.mjs";
export const titles = Object.freeze({ en: "Task Board" });

// 标题栏快捷键提示：随「快捷键切换看板会话」开关与修饰键（⌥ / ⌃）动态变化；关闭或非 macOS 时隐藏。
export function shortcutHintText({ enabled = true, key = "alt", mac = true, locale = "zh-CN" } = {}) {
  if (!enabled || !mac) return "";
  const mod = MODIFIERS[modifierOf(key)];
  return locale === "en" ? `${mod.symbol}Tab switch` : `${mod.symbol}Tab 切换任务`;
}

// 撤销一批移出时的放回顺序：每个 index 是在前面几个移出之后记下的，必须按移出的逆序（后移出的先放回）
// 才能各回原位；按 index 升序放回，后面的任务会被前面放回的挤错位置。entries 按移出顺序排列。
/**
 * 视图新旧判断（页面丢弃乱序迟到的旧视图）：
 * - 同一后台运行时（epoch）内 viewSeq 在投影开始时分配、严格递增，只按它判断（revision 可能因文件重置合法回退）；
 * - 换了运行时则按运行时开始时间（epochAt）比较，已被取代的旧运行时（retired）迟到的视图一律丢弃，
 *   包括旧运行时读到的 revision 0 空看板；
 * - 旧版后台没有 epoch：只能按 revision 丢弃回退的视图。
 */
export function isStaleBoardView(current, next, retired = new Set()) {
  if (!current || !next) return false;
  if (typeof next.epoch === "string" && typeof current.epoch === "string") {
    if (next.epoch === current.epoch) {
      return Number.isSafeInteger(next.viewSeq) && Number.isSafeInteger(current.viewSeq) && next.viewSeq <= current.viewSeq;
    }
    if (retired.has(next.epoch)) return true;
    return Number.isFinite(next.epochAt) && Number.isFinite(current.epochAt) && next.epochAt < current.epochAt;
  }
  return Number.isSafeInteger(next.revision) && Number.isSafeInteger(current.revision) && next.revision < current.revision;
}

export function undoRestoreOrder(entries) {
  return [...entries].reverse();
}

// 第二行旧文字淡出后移除。减少动效（animation:none）或卡片不可见时动画根本不会开始，animationend 永远等不到，
// 旧文字会一直叠在新文字上：这时直接移除。
export function retireLabel(label, view = globalThis) {
  label.classList.remove("in");
  label.classList.add("out");
  const drop = () => label.remove();
  const reduced = Boolean(view?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
  // getAnimations() 会先刷新样式，刚加上的 .out 动画能立即反映出来。
  if (reduced || (typeof label.getAnimations === "function" && label.getAnimations().length === 0)) {
    drop();
    return;
  }
  label.addEventListener("animationend", drop, { once: true });
  label.addEventListener("animationcancel", drop, { once: true });
}

// 长轮询：服务端在看板或会话记录变化时立即返回，没变化最多挂 20 秒，超时后立刻续订（没有盲区）；
// 只有出错才按指数退避重连。
const WATCH_WAIT_MS = 20_000;
const WATCH_RETRY_MS = 1000;
const WATCH_RETRY_MAX_MS = 30_000;
const DISCONNECTED_CODES = new Set(["RPC_TIMEOUT", "BRIDGE_UNAVAILABLE"]);
const UNDO_MS = 6000;
// 切换面板最多列出这么多个看板外的会话。
const MAX_OUTSIDE = 20;
// 悬停多久打开 Trace 浮层、离开多久关闭；离开后的宽限让鼠标能移进浮层里滚动和缩放。
const PEEK_OPEN_MS = 350;
const PEEK_CLOSE_MS = 220;
const PEEK_MAX_WIDTH = 720;
const PEEK_MIN_WIDTH = 420;
const SILENT_CODES = new Set(["ABORTED", "RPC_CANCELLED", "RPC_STALE_GENERATION", "CARD_DISABLED", "STATE_DISPOSED"]);
// 左侧状态图标。需要人处理的（提问、中断、无响应）排最前，没看过的会跳动提醒；
// 进行中的其次，已回复 / 已停止的放后面（没看过的新回复只靠图标摇晃提醒，不改位置）。
const STATUS = {
  asking: { label: "在等你回答", en: "Waiting for your reply", icon: "ask", human: true },
  interrupted: { label: "已中断，需要你处理", en: "Interrupted, needs attention", icon: "alert", human: true },
  stalled: { label: "长时间无响应，需要你看看", en: "Stalled, please check", icon: "alert", human: true },
  running: { label: "进行中", en: "Running", icon: "spin" },
  idle: { label: "已回复", en: "Replied", icon: "reply" },
  // 用户自己点停止：不算需要处理，与已回复同档（同档按加入顺序）。
  stopped: { label: "已停止", en: "Stopped", icon: "stopped" },
  archived: { label: "已归档", en: "Archived", icon: "gone" },
  missing: { label: "找不到记录", en: "Session not found", icon: "gone" }
};
// 看板的显示档位只看状态，不看 unread：点开 / 看过一个任务（seen、Paseo 清掉「需要关注」）只改未读提醒，
// 不能让它在眼前换位置。已回复与已停止同档：Paseo 里看过一个已关闭的会话，状态会从「已回复（未读）」变成「已停止」。
export function rankOf(task) {
  const status = STATUS[task.status];
  if (!status) return 3;
  if (status.human) return 0;
  if (task.status === "running") return 1;
  if (task.status === "idle" || task.status === "stopped") return 2;
  return 3;
}
// 「跳到下一个需要处理的」用的紧急程度（不影响看板顺序）：0 没看过的提问 / 中断，1 没看过的新回复，2 看过但还在等你的，3 其余。
export function urgencyOf(task) {
  const status = STATUS[task.status];
  if (status?.human) return task.unread ? 0 : 2;
  if ((task.status === "idle" || task.status === "stopped") && task.unread) return 1;
  return 3;
}
// 看板的显示顺序：按 rankOf 分档，同档保持后台给的顺序（Codex / Antigravity 是加入顺序，Paseo 是置顶 + 加入先后）。
// 看板置顶的任务固定在最前（各自仍按档位排），其余按档位分组。
export function boardDisplayOrder(tasks) {
  return tasks.map((task, index) => ({ task, index }))
    .sort((a, b) => Number(Boolean(b.task.pinned)) - Number(Boolean(a.task.pinned)) || rankOf(a.task) - rankOf(b.task) || a.index - b.index)
    .map(({ task }) => task);
}
// 把列表的子节点排成 nodes 的顺序，只动不在位的节点：没变的条目留在原地。
// 不能整体 replaceChildren：被移出再插回的条目会让浏览器对鼠标下的条目重新派发 pointerenter，
// 看板一刷新悬停计时就从头开始（流式更新频繁时浮层永远等不到）。
export function placeChildren(parent, nodes) {
  // 先摘掉不再需要的旧节点，免得它们挡在中间，把后面没变的条目也挤得挪一次。
  const keep = new Set(nodes);
  for (const child of [...parent.children]) if (!keep.has(child)) child.remove();
  nodes.forEach((node, index) => {
    const at = parent.children[index];
    if (at !== node) parent.insertBefore(node, at ?? null);
  });
}
// 「跳到下一个需要处理的」候选：按紧急程度分组（没看过的提问 / 中断 → 没看过的新回复 → 看过但还在等你的），组内按看板顺序。
export function waitingOrder(ordered) {
  return [0, 1, 2].flatMap((level) => ordered.filter((task) => urgencyOf(task) === level));
}
function statusLabel(task, locale = "zh-CN") {
  if (task.status === "idle" && task.unread) return locale === "en" ? "New unread reply" : "有新回复，还没看";
  if (task.status === "asking" && task.activity?.kind === "waitingApproval") {
    return locale === "en" ? "Waiting for approval" : "正在等待审批";
  }
  const info = STATUS[task.status];
  if (!info) return task.status;
  return locale === "en" ? info.en : info.label;
}
// 看板颜色名，与 threads.colors 下标一一对应。
const COLOR_NAMES = ["薄荷", "天空蓝", "杏橙", "樱粉", "薰衣草", "湖青", "柠檬黄", "深靛"];
const COLOR_NAMES_EN = ["Mint", "Sky", "Amber", "Rose", "Lavender", "Teal", "Lemon", "Indigo"];
const ICONS = {
  plus: '<path d="M8 3.2v9.6M3.2 8h9.6"/>',
  edit: '<path d="M10.8 3.1l2.1 2.1-6.9 6.9H3.9V10z"/>',
  done: '<path d="M3.5 8.3l2.9 2.9 6.1-6.5"/>',
  pin: '<path d="M9.6 2.6l3.8 3.8-1.6.5-2.3 2.3.3 2.6-1.2 1.2-2.4-2.4-2.9 2.9M6.2 10.6L3.8 8.2 5 7l2.6.3 2.3-2.3z"/>',
  color: '<circle cx="8" cy="8" r="5.1"/><circle cx="8" cy="8" r="1.8" fill="currentColor" stroke="none"/>',
  archive: '<path d="M2.8 3.6h10.4v2.6H2.8zM3.8 6.2v5.9a1 1 0 0 0 1 1h6.4a1 1 0 0 0 1-1V6.2M6.6 8.8h2.8"/>',
  group: '<path d="M2.6 3.6h6.2M5.2 6.6h8.2M2.6 9.8h6.2M5.2 12.8h8.2"/>',
  chevron: '<path d="M4.6 6.4L8 9.8l3.4-3.4"/>',
  parent: '<path d="M6.4 4.2L3.6 7l2.8 2.8M3.8 7h5.6a3.4 3.4 0 0 1 3.4 3.4v1.4"/>'
};
// 撤销提示里的会话名最多这么多字：长名字（比如整段首条消息）只留开头，动作本身始终看得见。
const TOAST_NAME_MAX = 10;
const clipName = (name) => {
  const chars = Array.from(String(name ?? "").replace(/\s+/g, " ").trim());
  return chars.length > TOAST_NAME_MAX ? `${chars.slice(0, TOAST_NAME_MAX).join("")}…` : chars.join("");
};
// 细线单色状态图标（主要用于 Option+Tab 切换面板与行内编辑器），去掉渐变填充与投影以贴合宿主原生风格。
const SPINNER_THIN = '<svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-opacity=".2" stroke-width="1.5"/><path class="arc" d="M8 2.5A5.5 5.5 0 0 1 13.5 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
// 标准 Lucide circle-alert（24×24 线框，14px），供卡片内联错误提示使用。
const NOTE_ALERT_ICON = '<svg class="note-ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>';
const icon = (name) => `<svg viewBox="0 0 16 16" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

// 看板与 Option+Tab 切换面板共用：颜色变量，以及条目的状态图标、名字、标签、第二行与计划进度条。
const TOKENS = `--text:color-mix(in srgb,currentColor 66%,transparent);--muted:var(--cc-card-fg-muted,color-mix(in srgb,currentColor 48%,transparent));
      --line:var(--cc-card-border,color-mix(in srgb,currentColor 9%,transparent));--line-strong:var(--cc-card-border-strong,color-mix(in srgb,currentColor 16%,transparent));
      --hover:var(--cc-card-hover,color-mix(in srgb,currentColor 4.5%,transparent));--active:var(--cc-card-active,color-mix(in srgb,currentColor 8%,transparent));
      --bar-track:var(--cc-bar-track,color-mix(in srgb,currentColor 9%,transparent));--bar-fill:var(--cc-bar-fill,color-mix(in srgb,currentColor 78%,transparent));
      --attention:var(--cc-warn,#9f4f0c);--danger:var(--cc-danger,#c42b25);--ok:var(--cc-ok,#238559);--running:var(--cc-card-accent,#2563eb);
      --urgent-dur:1.6s;--ease:cubic-bezier(.22,1,.36,1)`;
const ROW_STYLE = `
    .status{position:relative;z-index:2;display:grid;place-items:center;width:28px;height:28px;border-radius:8px;
      background:color-mix(in srgb,var(--task) 13%,transparent);color:var(--muted)}
    .status svg{display:block;overflow:visible;width:16px;height:16px}
    .status[data-icon=ask]{color:var(--attention)}
    .status[data-icon=alert]{color:var(--danger)}
    .status[data-icon=unread]{color:var(--running)}
    .status[data-icon=spin] .arc{transform-origin:10px 10px;animation:turn .95s linear infinite}
    .text{min-width:0}
    .title{display:flex;align-items:center;gap:6px;min-width:0}
    .name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
    .tag{flex:none;display:inline-flex;align-items:center;gap:3px;padding:0 5px;border-radius:5px;font-size:11px;font-weight:500;line-height:17px;
      color:var(--attention);background:color-mix(in srgb,var(--attention) 11%,transparent)}
    .tag[data-tone=danger]{color:var(--danger);background:color-mix(in srgb,var(--danger) 11%,transparent)}
    .meta{position:relative;display:block;height:var(--meta-h,18px);line-height:var(--meta-h,18px);margin-top:var(--meta-gap,2px);overflow:hidden;font-size:11.5px}
    .meta:empty{display:none}
    .label{position:absolute;inset:0 auto 0 0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text)}
    /* 进行中：文字整体压暗，一道亮带（文字本色）从左扫到右；用遮罩实现，深浅色主题都成立。
       内容变化时新文字从下方模糊浮入，旧文字向上淡出。 */
    .label.live{color:inherit;-webkit-mask-image:linear-gradient(90deg,rgba(0,0,0,.44) 38%,#000 50%,rgba(0,0,0,.44) 62%);
      mask-image:linear-gradient(90deg,rgba(0,0,0,.44) 38%,#000 50%,rgba(0,0,0,.44) 62%);-webkit-mask-size:280% 100%;mask-size:280% 100%;
      animation:sweep 2s linear infinite}
    .label.live.in{animation:roll-in .46s var(--ease) both,sweep 2s linear infinite}
    .label.in{animation:roll-in .46s var(--ease) both}
    .label.out{animation:roll-out .32s var(--ease) both}
    /* 计划进度：2.5px 细线分段，中性灰阶为主，进行中的那格明暗呼吸；右侧是完成数。 */
    .progress{display:flex;align-items:center;gap:7px;min-width:0}
    .progress-bar{flex:1;min-width:0;display:flex;gap:3px;height:2.5px}
    .progress-bar i{flex:1;min-width:2px;border-radius:99px;background:var(--bar-track)}
    .progress-bar i[data-status=completed],.progress-bar i[data-status=in_progress]{background:var(--bar-fill)}
    .progress-bar i[data-status=in_progress]{animation:breathe 1.8s ease-in-out infinite}
    .progress-count{flex:none;font-size:10.5px;line-height:1;color:var(--muted);font-variant-numeric:tabular-nums}
    .beacon{position:relative;display:inline-flex;align-items:center;justify-content:center;width:6px;height:6px;flex:none}
    .beacon-core{width:5.5px;height:5.5px;border-radius:999px;background:currentColor}
    .beacon-ring{position:absolute;inset:0;border-radius:999px;background:currentColor;pointer-events:none;
      animation:ripple-urgent var(--urgent-dur) cubic-bezier(0,0,.2,1) infinite;will-change:transform,opacity}
    .unread-dot{width:5.5px;height:5.5px;border-radius:999px;background:currentColor;flex:none;
      animation:unread-breathe 2.4s ease-in-out infinite;will-change:transform,opacity}
    .spin-glyph{display:inline-flex;align-items:center;flex:none}
    .spin-glyph .arc{transform-origin:8px 8px;animation:turn .95s linear infinite}
    @keyframes breathe{0%,100%{opacity:.35}50%{opacity:1}}
    @keyframes turn{to{transform:rotate(360deg)}}
    @keyframes ripple-urgent{0%{transform:scale(1);opacity:.72}60%,100%{transform:scale(2.9);opacity:0}}
    @keyframes unread-breathe{0%,100%{opacity:.48;transform:scale(.92)}50%{opacity:1;transform:scale(1.08)}}
    @keyframes sweep{from{-webkit-mask-position:100% 0;mask-position:100% 0}to{-webkit-mask-position:0 0;mask-position:0 0}}
    @keyframes roll-in{from{opacity:0;transform:translateY(70%);filter:blur(3px)}to{opacity:1;transform:none;filter:none}}
    @keyframes roll-out{from{opacity:1;transform:none;filter:none}to{opacity:0;transform:translateY(-70%);filter:blur(3px)}}`;

function ago(ms, now = Date.now(), locale = "zh-CN") {
  if (!Number.isFinite(ms)) return "";
  const minutes = Math.floor((now - ms) / 60_000);
  if (minutes < 1) return locale === "en" ? "now" : "刚刚";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
function agoFull(ms, now = Date.now(), locale = "zh-CN") {
  if (!Number.isFinite(ms)) return "";
  const minutes = Math.floor((now - ms) / 60_000);
  if (locale === "en") {
    if (minutes < 1) return "Just now";
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
  }
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}


// 看板只列用户加入的会话（settings.autoAdd 打开时后台把新开的会话自动加进来）；颜色与左侧会话条目呼应，点击后由平台定位、动画并打开。
// macOS 上按住 Option（settings.switcherKey 为 ctrl 时是 Control）连按 Tab 在看板会话之间切换，同一修饰键加 J 跳到需要你处理的会话；
// settings.switcher 为 false 时都关闭，settings.switcherAll 为 true 时切换面板也列出看板外最近打开的会话。
// 卡片里有视频在播时，任务需要你或完成会经平台提醒层弹出提醒（settings.alertAttention / alertDone）。
export function mount({ root, rpc, effects, signal, threads, isVisible, overlay, attention, settings, setHeader, storage, locale = "zh-CN" }) {
  const t = createTranslator(locale);
  const doc = root.ownerDocument;
  root.innerHTML = `<style>
    :host{display:block;${TOKENS};
      font-family:var(--cc-card-font,var(--hg-font-family,inherit));letter-spacing:-.006em;-webkit-font-smoothing:antialiased}
    *{box-sizing:border-box}
    .board{padding:10px calc(var(--cc-card-pad-x,13px) - 6px) 12px;font-size:12.5px;line-height:1.4}
    :host([data-has-slot-bar]) .board{padding-top:var(--cc-card-body-pad-top,8px)}
    :host([data-has-slot-bar]) header{display:none}
    header{display:flex;align-items:center;gap:6px;padding:0 8px 7px;min-height:22px}
    h2{flex:none;margin:0;font-size:var(--cc-section-title-size,13px);font-weight:var(--cc-section-title-weight,600);
      color:var(--cc-section-title-color,inherit);white-space:nowrap}
    .count{font-size:11px;color:var(--muted);font-variant-numeric:tabular-nums}
    .count:empty{display:none}
    .hint{flex:0 2 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;font-weight:400;color:var(--muted);opacity:.78}
    .hint:empty{display:none}
    /* 独立标题栏（宿主没有平台标题条）里的分组开关；有平台标题条时由 setHeader({ actions }) 画在摘要左侧。 */
    .group-toggle{flex:none;margin-left:auto;display:inline-flex;align-items:center;gap:4px;height:20px;padding:0 7px 0 6px;border-radius:6px;
      font-size:11px;line-height:1;white-space:nowrap;color:var(--muted);box-shadow:inset 0 0 0 .5px var(--line-strong);transition:background-color .14s ease,color .14s ease}
    .group-toggle svg{width:12px;height:12px}
    .group-toggle:hover{background:var(--hover);color:var(--cc-card-fg,CanvasText)}
    .group-toggle[aria-pressed=true]{background:var(--active);color:var(--cc-card-fg,CanvasText);font-weight:550}
    .group-toggle:focus-visible,.section-head:focus-visible{outline:2px solid var(--cc-card-focus,color-mix(in srgb,currentColor 35%,transparent));outline-offset:-1px}
    .group-toggle:not([hidden])+.chips{margin-left:2px}
    .chips{flex:0 1 auto;min-width:0;margin-left:auto;display:flex;align-items:center;gap:8px;overflow:hidden;font-size:11px;color:var(--muted);font-variant-numeric:tabular-nums}
    .chip{display:inline-flex;align-items:center;white-space:nowrap}
    .chip[data-kind=human]{color:var(--attention)}
    button{font:inherit;color:inherit;border:0;background:none;padding:0;cursor:pointer;letter-spacing:inherit}
    .add{display:flex;align-items:center;gap:7px;width:calc(100% - 8px);margin:0 4px 6px;padding:6px 9px;
      border:1px dashed var(--line-strong);border-radius:var(--cc-card-row-radius,8px);color:var(--muted);font-size:12px;text-align:left;
      transition:background-color .14s ease,color .14s ease,border-color .14s ease}
    .add:hover{background:var(--hover);color:inherit;border-color:var(--muted)}
    .add svg{flex:none}
    .add .title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .add b{font-weight:500;color:var(--text)}
    ul{list-style:none;margin:0;padding:0;display:grid;gap:2px}
    /* 分组视图：组头与条目同在一个列表里（条目节点在平铺与分组之间复用），一行小字 + 条数，不加底色。 */
    .section:not(:first-child){margin-top:6px}
    .section-head{display:flex;align-items:center;gap:5px;width:100%;height:24px;padding:0 9px 0 1px;border-radius:6px;
      font-size:11px;font-weight:550;line-height:1;text-align:left;color:var(--text);transition:background-color .12s ease,color .12s ease}
    .section-head:hover{background:var(--hover);color:inherit}
    .section-head svg{flex:none;width:11px;height:11px;color:var(--muted);transition:transform .16s var(--ease)}
    .section-head[aria-expanded=false] svg{transform:rotate(-90deg)}
    .section-name{min-width:0;line-height:1.4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .section-count{flex:none;font-weight:400;color:var(--muted);font-variant-numeric:tabular-nums}
    .section-alert{flex:none;margin-left:auto;font-weight:500;color:var(--attention)}
    /* 组头已经写了分组名，行内的同名小标签不再重复，把宽度让给任务名。 */
    ul[data-grouped] .group{display:none}
    /* 条目：左侧 3px 圆角竖条与侧栏标记粗细/样式完全一致；需要人处理且未读时，指示条与右侧状态圆点同速脉冲。 */
    .task{--task:#8b8d98;--row-pad-y:7.5px;--line1-h:19px;--meta-gap:2px;--meta-h:18px;--action-size:20px;
      position:relative;display:flex;align-items:stretch;border-radius:var(--cc-card-row-radius,8px);
      transition:background-color .12s ease}
    .task::before{content:"";position:absolute;left:3.5px;top:9px;height:16px;width:3px;border-radius:999px;
      background:var(--task);opacity:.82;transform-origin:center;pointer-events:none;
      transition:opacity .15s ease,height .15s ease,top .15s ease}
    .task:hover::before,.task:focus-within::before,.task[data-peek]::before{opacity:1;top:8px;height:calc(100% - 16px)}
    .task:hover,.task:focus-within,.task[data-peek]{background:var(--hover)}
    .task[data-tone=warn]::before{background:var(--attention);opacity:.94}
    .task[data-tone=danger]::before{background:var(--danger);opacity:.96}
    .task[data-tone=warn][data-urgent]{background:color-mix(in srgb,var(--attention) 4.5%,transparent)}
    .task[data-tone=warn][data-urgent]:hover,.task[data-tone=warn][data-urgent]:focus-within,.task[data-tone=warn][data-urgent][data-peek]{
      background:color-mix(in srgb,var(--attention) 8.5%,transparent)}
    .task[data-tone=danger][data-urgent]{background:color-mix(in srgb,var(--danger) 5%,transparent)}
    .task[data-tone=danger][data-urgent]:hover,.task[data-tone=danger][data-urgent]:focus-within,.task[data-tone=danger][data-urgent][data-peek]{
      background:color-mix(in srgb,var(--danger) 9%,transparent)}
    /* 待确认 / 已中断 / 没动静统一节奏的快速双拍脉冲（纯 GPU 合成，与右侧涟漪同周期，已读自动静止）。 */
    .task[data-urgent]::before{width:3.5px;animation:edge-urgent var(--urgent-dur) ease-in-out infinite;will-change:transform,opacity}
    .task[data-status=stopped]{opacity:.8}
    .task[data-status=archived],.task[data-status=missing]{opacity:.72}
    .main{flex:1;min-width:0;display:flex;flex-direction:column;padding:var(--row-pad-y) 9px var(--row-pad-y) 13px;text-align:left;border-radius:var(--cc-card-row-radius,8px)}
    .main:focus-visible{outline:2px solid var(--cc-card-focus,color-mix(in srgb,currentColor 35%,transparent));outline-offset:-2px}
${ROW_STYLE}
    /* 第一行三列网格：[标题] [右对齐 3 字状态] [固定 34px 右对齐时间]；无时间（如进行中）时状态跨到最右边缘，避免右侧悬空留白。 */
    .line1{display:grid;grid-template-columns:minmax(0,1fr) auto 34px;align-items:center;column-gap:7px;height:var(--line1-h)}
    .line1:has(.when:empty) .state{grid-column:2/-1}
    .when:empty{display:none}
    .main .name{font-size:12.5px;font-weight:450}
    .task[data-unread] .main .name,.task[data-tone] .main .name{font-weight:550}
    .state{display:inline-flex;align-items:center;justify-content:flex-end;gap:5px;font-size:11px;font-weight:500;line-height:1;white-space:nowrap}
    .state[data-tone=warn]{color:var(--attention)}
    .state[data-tone=warn-read]{color:var(--attention);font-weight:400}
    .state[data-tone=danger]{color:var(--danger)}
    .state[data-tone=accent]{color:var(--running)}
    .state[data-tone=muted]{color:var(--muted)}
    .state[data-tone=quiet]{color:var(--muted);font-weight:400}
    .when{text-align:right;font-size:11px;color:var(--muted);white-space:nowrap;font-variant-numeric:tabular-nums}
    .title{display:flex;align-items:center;gap:5px;min-width:0}
    .title .name{min-width:0}
    .group{flex:none;max-width:9em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 5px;border-radius:4px;
      font-size:10.5px;line-height:16px;color:var(--muted);box-shadow:inset 0 0 0 .5px var(--line-strong)}
    li[data-board-pinned] .name::before{content:"📌";font-size:10px;margin-right:3px;opacity:.7}
    .task[data-tone=danger] .meta .label{color:var(--danger)}
    .main .progress{margin-top:5px}
    /* 悬停操作放在第二行右侧：与行高变量联动定位，无底板无阴影，透明融入行背景，第一行标题/状态/时间纹丝不动。 */
    .actions{position:absolute;right:7px;top:calc(var(--row-pad-y) + var(--line1-h) + var(--meta-gap) + (var(--meta-h) - var(--action-size)) / 2);
      z-index:3;height:var(--action-size);display:inline-flex;align-items:center;gap:1px;
      background:transparent;opacity:0;pointer-events:none;transition:opacity .12s ease}
    .task:hover .actions,.task:focus-within .actions{opacity:1;pointer-events:auto}
    .task:hover .meta,.task:focus-within .meta{margin-right:66px}
    .task[data-pinnable]:hover .meta,.task[data-pinnable]:focus-within .meta{margin-right:88px}
    .icon{display:grid;place-items:center;width:var(--action-size);height:var(--action-size);border-radius:6px;color:var(--muted);transition:background-color .12s ease,color .12s ease}
    .icon:hover{color:currentColor;background:var(--active)}
    .icon[data-action=done]:hover{color:var(--ok);background:color-mix(in srgb,var(--ok) 12%,transparent)}
    .icon[data-action=pin][aria-pressed=true]{color:var(--cc-card-accent,currentColor)}
    .task[data-pinned] .actions .icon[data-action=pin]{opacity:1}
    .palette{flex:1;display:flex;align-items:center;justify-content:space-between;gap:4px;padding:10px 10px 10px 16px;min-height:46px}
    .palette button{width:18px;height:18px;border-radius:50%;background:var(--swatch);box-shadow:inset 0 0 0 1px rgba(0,0,0,.12);transition:transform .16s var(--ease)}
    .palette button:hover{transform:scale(1.16)}
    .palette button[aria-checked=true]{box-shadow:0 0 0 2px var(--cc-card-bg,Canvas),0 0 0 3.5px currentColor}
    .editor{flex:1;display:flex;align-items:center;padding:8px 10px 8px 13px;min-height:46px}
    input{width:100%;font:inherit;font-size:12.5px;font-weight:500;color:inherit;background:var(--cc-card-input-bg,transparent);border:1px solid var(--line-strong);
      border-radius:6px;padding:3px 7px;outline:none}
    input:focus{border-color:var(--cc-card-focus,currentColor)}
    .empty{margin:6px 10px;font-size:12px;line-height:1.55;color:var(--muted)}
    .note{display:flex;align-items:flex-start;gap:7px;margin:6px 8px 2px;padding:7px 9px;border-radius:9px;font-size:11.5px;line-height:1.45;
      color:var(--cc-card-fg,currentColor);background:color-mix(in srgb,currentColor 3.2%,transparent);border:1px solid var(--line)}
    .note-ico{flex:none;margin-top:1px;color:var(--danger)}
    .note-text{min-width:0;flex:1;overflow-wrap:anywhere}
    /* 撤销提示：与条目同一套浅底细边，底边细线随倒计时缩短。 */
    .toast{position:relative;display:flex;align-items:center;gap:8px;margin:8px 4px 0;padding:5px 6px 5px 10px;border-radius:8px;
      overflow:hidden;font-size:12px;color:var(--text);background:var(--hover);box-shadow:inset 0 0 0 1px var(--line);
      animation:toast-in .22s var(--ease) both}
    .toast::after{content:"";position:absolute;left:8px;right:8px;bottom:0;height:1.5px;border-radius:1px;
      background:color-mix(in srgb,currentColor 20%,transparent);transform-origin:left;animation:toast-drain ${UNDO_MS}ms linear both}
    .toast .glyph{flex:none;display:grid;place-items:center}
    .toast span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .toast button{flex:none;font-size:11.5px;font-weight:500;padding:2px 8px;border-radius:6px;color:inherit;
      background:var(--active);transition:opacity .12s ease}
    .toast button:hover{opacity:.82}
    .toast[data-kind="notice"] span{white-space:normal;overflow-wrap:anywhere}
    @keyframes toast-in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
    @keyframes toast-drain{from{transform:scaleX(1)}to{transform:scaleX(0)}}
    [hidden]{display:none!important}
    /* Trace 浮层放在顶层（popover），不受卡片宽度和裁剪限制，贴在看板左侧展开。 */
    .peek{position:fixed;inset:auto;margin:0;padding:14px 12px 12px;border:0;border-radius:var(--cc-card-radius,var(--hg-panel-radius,14px));overflow:auto;max-height:calc(100vh - 24px);
      color:inherit;background:var(--cc-card-bg,Canvas);font:inherit;font-size:13px;line-height:1.4;
      box-shadow:0 0 0 1px var(--cc-card-border,color-mix(in srgb,currentColor 14%,transparent)),0 12px 32px rgba(0,0,0,.14),0 2px 6px rgba(0,0,0,.05);
      opacity:0;transform:translateX(6px);transition:opacity .16s ease,transform .2s var(--ease),overlay .2s allow-discrete,display .2s allow-discrete}
    /* Windows 上换成 4px 细条；macOS 保持系统悬浮滚动条 */
    :host([data-companion-os=windows]) .peek::-webkit-scrollbar{width:4px}
    :host([data-companion-os=windows]) .peek::-webkit-scrollbar-thumb{background:color-mix(in srgb,currentColor 26%,transparent);border-radius:2px}
    :host([data-companion-os=windows]) .peek::-webkit-scrollbar-track{background:transparent}
    .peek:popover-open{opacity:1;transform:none}
    @starting-style{.peek:popover-open{opacity:0;transform:translateX(6px)}}
    /* 宿主的浮层层级不能用顶层（overlay.topLayer === false，如 Paseo 抽屉）：浮层留在卡片所在的层级里，fixed 定位到看板左侧，
       宿主的弹窗、命令面板、下拉菜单照常盖在它上面。 */
    .peek[data-inline]{display:none;z-index:50;-webkit-app-region:no-drag}
    .peek[data-inline][data-open]{display:block;opacity:1;transform:none}
    @starting-style{.peek[data-inline][data-open]{opacity:0;transform:translateX(6px)}}
${TRACE_STYLE}
    @keyframes ray{0%{opacity:1}100%{opacity:.18}}
    @keyframes edge-urgent{0%,100%{opacity:.42;transform:scaleY(.8)}14%{opacity:1;transform:scaleY(1.22)}28%{opacity:.45;transform:scaleY(.84)}44%{opacity:1;transform:scaleY(1.22)}60%{opacity:.42;transform:scaleY(.8)}}
    @media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
  </style><section class="board" aria-label="${t("任务看板", "Task Board")}">
    <header><h2>${t("任务看板", "Task Board")}</h2><span class="count"></span><span class="hint"></span><button type="button" class="group-toggle" hidden>${icon("group")}<span></span></button><span class="chips"></span></header>
    <button type="button" class="add" hidden>${icon("plus")}<span class="title">${t("加入当前会话 · ", "Pin current chat · ")}<b></b></span></button>
    <ul></ul>
    <div class="peek" popover="manual" aria-label="${t("会话 Trace", "Session Trace")}"></div>
    <p class="empty" hidden></p>
    <p class="note" hidden>${NOTE_ALERT_ICON}<span class="note-text"></span></p>
    <div class="toast" role="status" hidden><i class="glyph"></i><span></span><button type="button">${t("撤销", "Undo")}</button></div>
  </section>`;
  const count = root.querySelector(".count");
  const hint = root.querySelector(".hint");
  const chips = root.querySelector(".chips");
  const groupToggle = root.querySelector(".group-toggle");
  const addButton = root.querySelector(".add");
  const addTitle = addButton.querySelector("b");
  const list = root.querySelector("ul");
  const peek = root.querySelector(".peek");
  // 平台的浮层层级不在顶层时（Paseo：抽屉与浮层都在宿主弹窗之下），Trace 浮层不用 popover（顶层会盖住宿主弹窗）。
  const peekInline = overlay?.topLayer === false;
  if (peekInline) {
    peek.removeAttribute("popover");
    peek.setAttribute("data-inline", "");
  }
  const isPeekOpen = () => (peekInline ? peek.hasAttribute("data-open") : peek.matches(":popover-open"));
  const showPeek = () => { if (peekInline) peek.setAttribute("data-open", ""); else peek.showPopover(); };
  const hidePeek = () => { if (peekInline) peek.removeAttribute("data-open"); else peek.hidePopover(); };
  let trace = null;
  let peekTimer = null;
  let peekItem = null;
  const empty = root.querySelector(".empty");
  const note = root.querySelector(".note");
  const noteText = note.querySelector(".note-text");
  const toast = root.querySelector(".toast");
  const toastGlyph = toast.querySelector(".glyph");
  const toastText = toast.querySelector("span");
  const undoButton = toast.querySelector("button");
  const colors = threads?.colors ?? [];
  let board = null;
  // 分组视图是界面偏好：只存「是否分组、收起了哪些组」，读不到或存不进时按缺省（平铺）工作，不影响看板本身。
  let groupStore = null;
  let groupView = DEFAULT_GROUP_VIEW;
  try {
    groupStore = storage?.namespace?.("group-view", { version: 1, validate: isGroupView, inherit: true }) ?? null;
    groupView = groupStore?.read(DEFAULT_GROUP_VIEW).value ?? DEFAULT_GROUP_VIEW;
  } catch {
    groupStore = null;
    groupView = DEFAULT_GROUP_VIEW;
  }
  function setGroupView(patch) {
    groupView = { ...groupView, ...patch };
    // 键盘收起正在选颜色的任务所在的组时，色板随条目一起消失，状态也要清掉，否则会一直挡住 Trace 浮层。
    picking = null;
    // 存储错误由平台记录；本次切换照常生效。
    try { groupStore?.write(groupView); } catch {}
    render();
  }
  const toggleGrouped = () => setGroupView({ grouped: !groupView.grouped });
  let editing = null;
  let picking = null;
  const seeing = new Set();
  let undo = null;
  let cancelUndo = () => {};
  let loading = null;
  // 最近在 Codex 里打开过的会话（看板上的记 task.threadId，看板外的记侧栏 id），最近的在前；
  // 由后台存盘，后台服务重启、自动更新或页面刷新后接着用。visited 记下看板外会话打开时的标题和项目。
  let recent = [];
  const visited = new Map();
  const nav = doc.defaultView?.navigator;
  const mac = isMac(nav?.userAgentData?.platform ?? nav?.platform);
  let switcherOn = settings?.switcher !== false;
  let switcherKey = modifierOf(settings?.switcherKey);
  let switcherAll = settings?.switcherAll === true;
  let switcher = null;
  let autoAdd = settings?.autoAdd === true;
  const levelsOf = (value) => ({ attention: alertLevel(value, "alertAttention"), done: alertLevel(value, "alertDone") });
  let alertLevels = levelsOf(settings);
  // 已发出、还没撤回的提醒：会话 id → 提醒时的状态。状态一变（例如在 Codex 里回答了）就撤回。
  const alerted = new Map();
  // 只在看板持续同步期间比较前后两次快照；断开后重连的第一次只作基线，不补发错过的旧变化。
  let alertsArmed = false;

  function showNote(message) {
    noteText.textContent = message || "";
    note.hidden = !message;
  }
  function fail(error) {
    if (signal.aborted || SILENT_CODES.has(error?.code)) return;
    syncNote = false;
    showNote(error?.message || t("操作失败，请稍后重试", "Action failed. Please retry."));
  }
  // 同步（list/watch）失败的提示在下一次同步成功时自动清除；操作失败的提示留到下一次操作。
  let syncNote = false;
  function failSync(error) {
    // 收不到后台回包时，平台和后台都会自动重连；提示说明正在恢复，而不是一句「watch 请求超时」。
    fail(DISCONNECTED_CODES.has(error?.code) ? { code: error.code, message: t("与后台的连接中断，正在自动重连…", "Background connection lost, reconnecting…") } : error);
    syncNote = !note.hidden;
  }

  // 新建会话在本次运行中，侧栏条目用客户端临时 id；服务端给出别名，两个都认。
  const idsOf = (task) => [task.threadId, ...(task.aliases ?? [])];
  const taskFor = (id) => board?.tasks.find((task) => idsOf(task).includes(id));
  // 未自定义名字时：侧栏按会话 id 精确绑定的实时标题（Codex）优先；
  // 只能从窗口标题兜底的宿主（Antigravity，titleFallback: true）优先用后台摘要库里的真实标题，
  // 避免切页瞬间窗口标题滞后把上一个会话的名字盖到当前任务上。
  const liveTitle = (task) => idsOf(task).map((id) => threads?.title(id)).find(Boolean) ?? null;
  const displayName = (task) => task.customName
    ?? (threads?.titleFallback ? (task.suggestedName ?? liveTitle(task)) : (liveTitle(task) ?? task.suggestedName))
    ?? task.name;

  function renderHeader() {
    const current = threads?.current();
    const added = current && taskFor(current.id);
    addButton.hidden = !board || !current || added;
    addTitle.textContent = current?.title ?? t("未命名会话", "Untitled session");
    addButton.title = current?.title ?? "";
    const total = board?.tasks.length ?? 0;
    count.textContent = total ? String(total) : "";
    // 看板归档的任务不在列表里显示（经 CLI / Skill 管理），计数提示还在归档里的数量。
    if (board?.archivedCount) count.title = t("另有 {n} 个已归档任务", "{n} archived tasks not shown", { n: board.archivedCount });
    else count.removeAttribute("title");
    const hintText = overlay && threads ? shortcutHintText({ enabled: switcherOn, key: switcherKey, mac, locale }) : "";
    const hintTitle = hintText ? t(
      "按住 {key} 连按 Tab 快速切换任务（可在设置中修改）",
      "Hold {key} and press Tab to switch tasks (configurable in Settings)",
      { key: switcherKey === "ctrl" ? "Control" : "Option" }
    ) : "";
    hint.textContent = hintText;
    if (hintTitle) hint.title = hintTitle; else hint.removeAttribute("title");
    const running = board?.tasks.filter((task) => task.status === "running").length ?? 0;
    const human = board?.tasks.filter((task) => STATUS[task.status]?.human).length ?? 0;
    const nextChips = [
      human ? ["human", t("{n} 待处理", "{n} waiting", { n: human })] : null,
      running ? ["running", t("{n} 进行中", "{n} running", { n: running })] : null
    ].filter(Boolean);
    if (chips.dataset.value !== JSON.stringify(nextChips)) {
      chips.dataset.value = JSON.stringify(nextChips);
      chips.replaceChildren(...nextChips.map(([kind, text]) => {
        const chip = element("span", "chip", text);
        chip.dataset.kind = kind;
        return chip;
      }));
    }
    // 按钮直接写出这次会用哪种分法：有任务设了分组就按分组，都没设时按运行状态。空看板没有可分的，不显示。
    const byStatus = groupingMode(board?.tasks ?? []) === "status";
    const groupLabel = byStatus ? t("按状态", "By status") : t("按分组", "By group");
    const groupTitle = groupView.grouped ? t("恢复平铺列表", "Back to flat list")
      : byStatus ? t("按运行状态分组显示（还没有任务设置分组）", "Group tasks by run status (no task has a group yet)")
        : t("按任务分组显示", "Show tasks by group");
    groupToggle.hidden = !total;
    groupToggle.lastElementChild.textContent = groupLabel;
    groupToggle.title = groupTitle;
    groupToggle.setAttribute("aria-pressed", String(groupView.grouped));
    setHeader?.({
      actions: total ? [{ id: "group-view", icon: "group", label: groupLabel, title: groupTitle, active: groupView.grouped, onClick: toggleGrouped }] : [],
      title: total ? t("任务看板 {n}", "Task Board {n}", { n: total }) : t("任务看板", "Task Board"),
      hint: hintText,
      hintTitle,
      summary: nextChips.map(([, text]) => text).join(" · "),
      tone: human ? "warn" : ""
    });
    if (!threads) empty.textContent = t("任务看板需要在宿主注入模式下使用。", "Task Board requires injected mode.");
    else if (autoAdd) empty.textContent = t("还没有任务。新开的会话会自动加入看板，也可以把当前会话加进来。", "No tasks yet. New sessions will be pinned automatically, or pin the current chat.");
    else if (!current) empty.textContent = t("还没有任务。打开一个会话，就能把它加入看板。", "No tasks yet. Open a conversation to pin it here.");
    else empty.textContent = t("加入后会一直留在这里，做完点 ✓ 移出。", "Pinned tasks stay here until you click ✓ to remove them.");
    empty.hidden = Boolean(board?.tasks.length) && Boolean(threads);
  }

  function element(tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function colorToggle(button) {
    button.dataset.colorToggle = "";
    return button;
  }
  function iconButton(name, label, onClick) {
    const button = element("button", "icon");
    button.type = "button";
    button.dataset.action = name;
    button.title = label;
    button.setAttribute("aria-label", label);
    button.innerHTML = icon(name);
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", onClick);
    return button;
  }

  function renderEditor(task, item) {
    const editor = element("div", "editor");
    const input = doc.createElement("input");
    input.value = task.customName ?? "";
    input.placeholder = task.suggestedName ?? displayName(task);
    input.maxLength = 120;
    input.setAttribute("aria-label", t("任务名，留空则使用推荐名", "Task name (leave blank for default)"));
    let settled = false;
    const finish = (save) => {
      if (settled) return;
      settled = true;
      editing = null;
      if (save && input.value.trim() !== (task.customName ?? "")) void mutate("rename", { threadId: task.threadId, name: input.value.trim() || null });
      else render();
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") { event.preventDefault(); finish(true); }
      else if (event.key === "Escape") { event.preventDefault(); finish(false); }
    });
    input.addEventListener("blur", () => finish(true));
    editor.append(input);
    item.append(editor);
    queueMicrotask(() => { input.focus(); input.select(); });
  }

  // 项目在侧栏上的名字；拿不到时，路径形式的 id 取最后一段，不透明 id 不展示。
  function projectName(projectId) {
    if (!projectId) return "";
    return threads?.projectLabel?.(projectId) ?? (/[\\/]/.test(projectId) ? projectId.split(/[\\/]/).filter(Boolean).at(-1) ?? "" : "");
  }
  // 第二行：进行中同时显示此刻的活动与计划里正在做的那一步（两者独立，互不遮挡）；其余显示最后一句回复（提问时是问题本身）。
  // 切换面板没有右侧一栏，时间写在第二行开头；看板把时间放在标题行右侧（whenOf），第二行不再重复。
  function metaOf(task, { withTime = true } = {}) {
    if (task.status === "running") {
      const step = Number.isInteger(task.plan?.active) ? task.plan.steps[task.plan.active]?.text : null;
      const activity = task.activity?.label || t("思考中", "Thinking");
      return { live: true, text: step && step !== activity ? `${activity} · ${step}` : activity };
    }
    if (task.status === "archived" || task.status === "missing") return { text: statusLabel(task, locale) };
    const when = withTime ? ago(task.turnAt ?? task.updatedAt, Date.now(), locale) : "";
    if (task.status === "stopped") return { text: [when, t("已停止", "Stopped")].filter(Boolean).join(" · ") };
    if (task.status === "interrupted" || task.status === "stalled") {
      // 标题旁已有「已中断 / 没动静」标签；看板第二行改说需要你做什么。
      const text = !withTime ? statusLabel(task, locale) : task.status === "interrupted" ? t("已中断", "Interrupted") : t("长时间没有动静", "Stalled");
      return { text: [text, when].filter(Boolean).join(" · ") };
    }
    // 看板第二行不带时间，没有回复内容也拿不到项目名时写状态，不空出一行。
    return { text: [when, task.summary || projectName(task.projectId)].filter(Boolean).join(" · ") || statusLabel(task, locale) };
  }
  const BOARD_META = { withTime: false };
  // 看板标题行右侧的时间；进行中的第二行本身在实时变化，归档或找不到的没有可信时间，都不显示。
  const whenOf = (task) => (["running", "archived", "missing"].includes(task.status) ? "" : ago(task.turnAt ?? task.updatedAt, Date.now(), locale));
  const whenTitleOf = (task) => (["running", "archived", "missing"].includes(task.status) ? "" : agoFull(task.turnAt ?? task.updatedAt, Date.now(), locale));
  function tagOf(task) {
    if (!STATUS[task.status]?.human) return null;
    return task.status === "asking"
      ? { text: task.activity?.kind === "waitingApproval" ? t("待审批", "Approve") : task.unread ? t("待确认", "Confirm") : t("待回复", "Reply") }
      : { text: task.status === "stalled" ? t("没动静", "Stalled") : t("已中断", "Stopped"), tone: "danger" };
  }
  const iconOf = (task) => (task.status === "idle" && task.unread ? "unread" : STATUS[task.status]?.icon ?? "gone");

  // 看板行右侧的对齐状态单元：统一 3 字（待确认 / 待回复 / 已中断 / 没动静 / 进行中 / 新回复 / 已停止 / 已归档 / 找不到），
  // 去掉中间多余小图标，待确认与已中断/没动静使用同速涟漪圆点，已读后自动静止。
  function boardState(task) {
    const node = element("span", "state");
    node.dataset.icon = iconOf(task);
    node.title = statusLabel(task, locale);
    node.setAttribute("role", "img");
    node.setAttribute("aria-label", statusLabel(task, locale));
    const beacon = () => {
      const wrap = element("span", "beacon");
      wrap.setAttribute("aria-hidden", "true");
      wrap.append(element("i", "beacon-ring"), element("i", "beacon-core"));
      return wrap;
    };
    if (task.status === "asking") {
      node.dataset.tone = task.unread ? "warn" : "warn-read";
      if (task.unread) node.append(beacon());
      node.append(element("span", "state-text", tagOf(task).text));
    } else if (task.status === "interrupted" || task.status === "stalled") {
      node.dataset.tone = "danger";
      if (task.unread) node.append(beacon());
      node.append(element("span", "state-text", task.status === "stalled" ? t("没动静", "Stalled") : t("已中断", "Interrupted")));
    } else if (task.status === "running") {
      node.dataset.tone = "muted";
      const spin = element("span", "spin-glyph");
      spin.innerHTML = SPINNER_THIN;
      node.append(spin, element("span", "state-text", t("进行中", "Running")));
    } else if (task.status === "idle" && task.unread) {
      node.dataset.tone = "accent";
      const dot = element("i", "unread-dot");
      dot.setAttribute("aria-hidden", "true");
      node.append(dot, element("span", "state-text", t("新回复", "Unread")));
    } else if (task.status === "stopped") {
      node.dataset.tone = "quiet";
      node.append(element("span", "state-text", t("已停止", "Stopped")));
    } else if (task.status === "archived" || task.status === "missing") {
      node.dataset.tone = "quiet";
      node.append(element("span", "state-text", task.status === "archived" ? t("已归档", "Archived") : t("找不到", "Missing")));
    }
    return node;
  }

  function renderPalette(task) {
    const palette = element("div", "palette");
    palette.setAttribute("role", "radiogroup");
    palette.setAttribute("aria-label", t("任务颜色", "Task color"));
    const names = locale === "en" ? COLOR_NAMES_EN : COLOR_NAMES;
    colors.forEach((color, index) => {
      const swatch = element("button");
      swatch.type = "button";
      swatch.title = names[index] ?? "";
      swatch.setAttribute("role", "radio");
      swatch.setAttribute("aria-checked", String(task.color === index));
      swatch.style.setProperty("--swatch", color);
      swatch.addEventListener("click", () => {
        picking = null;
        if (task.color === index) render();
        else void mutate("recolor", { threadId: task.threadId, color: index });
      });
      palette.append(swatch);
    });
    return palette;
  }

  // 第二行的文字换了就从下方浮入，旧文字向上淡出；没换就原样保留，扫光动画不被打断。
  function setLabel(meta, { text, live }) {
    const current = meta.querySelector(".label:not(.out)");
    if (current?.textContent === text && current.classList.contains("live") === Boolean(live)) return;
    const label = element("span", `label${live ? " live" : ""}`, text);
    if (current) {
      retireLabel(current, doc.defaultView);
      label.classList.add("in");
    }
    for (const stale of meta.querySelectorAll(".label.out")) if (stale !== current) stale.remove();
    meta.append(label);
  }

  // 计划进度条：Codex 用自带 update_plan 列了计划才有；悬停列出全部步骤。
  const STEP_MARK = { completed: "✓", in_progress: "▶", pending: "○" };
  function progressStrip(plan) {
    const strip = element("span", "progress");
    const bar = element("span", "progress-bar");
    for (const step of plan.steps) {
      const cell = element("i");
      cell.dataset.status = step.status;
      bar.append(cell);
    }
    strip.append(bar, element("span", "progress-count", `${plan.completed}/${plan.total}`));
    strip.title = [
      t("计划 {done}/{total} 步{src}", "Plan {done}/{total}{src}", {
        done: plan.completed, total: plan.total,
        src: plan.source === "message" ? t(" · 助手进度消息", " · assistant progress") : ""
      }),
      ...plan.steps.map((step, index) => `${STEP_MARK[step.status] ?? "○"} ${index + 1}. ${step.text}`)
    ].join("\n");
    strip.setAttribute("role", "img");
    strip.setAttribute("aria-label", t("计划进度：完成 {done} 步，共 {total} 步", "Plan progress: {done} of {total} steps completed", { done: plan.completed, total: plan.total }));
    return strip;
  }
  // 计划变了只换进度条，不重建条目，第二行的扫光和浮层锚点都不受影响。
  function syncProgress(main, plan) {
    const current = main.querySelector(".progress");
    const sig = plan?.total ? JSON.stringify(plan.steps.map(({ text, status }) => [text, status])) : "";
    if ((current?.dataset.sig ?? "") === sig) return;
    const next = sig ? progressStrip(plan) : null;
    if (next) next.dataset.sig = sig;
    if (current && next) current.replaceWith(next);
    else if (current) current.remove();
    else if (next) main.append(next);
  }

  function renderTask(task) {
    const item = element("li", "task");
    item.dataset.status = task.status;
    item.dataset.id = task.threadId;
    if (colors[task.color]) item.style.setProperty("--task", colors[task.color]);
    if (task.status === "asking") item.dataset.tone = "warn";
    else if (task.status === "interrupted" || task.status === "stalled") item.dataset.tone = "danger";
    if (STATUS[task.status]?.human && task.unread) item.dataset.urgent = "";
    if (task.unread) item.dataset.unread = "";
    if (editing === task.threadId) {
      renderEditor(task, item);
      return item;
    }
    if (picking === task.threadId) {
      item.append(renderPalette(task));
      return item;
    }
    const main = element("button", "main");
    main.type = "button";
    main.title = t("在左侧定位并打开这个会话", "Reveal and open this conversation");
    const line1 = element("span", "line1");
    const whenNode = element("span", "when", whenOf(task));
    const whenTip = whenTitleOf(task);
    if (whenTip) whenNode.title = whenTip;
    // 用户自定义的看板分组与宿主项目归属无关，显示成名字后的小标签（与名字同占标题列）。
    const title = element("span", "title");
    title.append(element("span", "name", displayName(task)));
    if (task.group) title.append(element("span", "group", task.group));
    line1.append(title, boardState(task), whenNode);
    if (task.pinned) item.dataset.boardPinned = "";
    const meta = element("span", "meta");
    setLabel(meta, metaOf(task, BOARD_META));
    main.append(line1, meta);
    syncProgress(main, task.plan);
    const latest = () => taskFor(task.threadId) ?? task;
    main.addEventListener("click", () => { closePeek(); void reveal(latest(), item); });
    item.addEventListener("pointerenter", () => hoverPeek(latest(), item));
    item.addEventListener("pointerleave", schedulePeekClose);
    const actions = element("span", "actions");
    // 可选能力：宿主声明 threads.pinnable（如 Paseo）时行内多一个置顶 / 取消置顶，经 rpc("pin") 写回；Codex 注入版没有这个按钮。
    if (threads?.pinnable === true) {
      item.dataset.pinnable = "";
      if (task.pinned) item.dataset.pinned = "";
      const pin = iconButton("pin", task.pinned ? t("取消置顶", "Unpin") : t("置顶", "Pin to top"), () => {
        void mutate("pin", { threadId: task.threadId, pinned: !latest().pinned });
      });
      pin.setAttribute("aria-pressed", task.pinned ? "true" : "false");
      actions.append(pin);
    }
    actions.append(
      colorToggle(iconButton("color", t("换颜色", "Change color"), () => { picking = picking === task.threadId ? null : task.threadId; render(); })),
      iconButton("edit", t("改名", "Rename"), () => { picking = null; editing = task.threadId; render(); }),
      iconButton("done", t("完成，移出看板", "Mark done & remove"), () => { void complete(latest()); })
    );
    item.append(main, actions);
    return item;
  }

  // 组头：名称 + 条数，点击收起 / 展开。收起的组里有等人处理的任务时在右侧写出来，不会因为收起而漏看。
  function renderSection(section) {
    const item = element("li", "section");
    item.dataset.section = section.key;
    const head = element("button", "section-head");
    head.type = "button";
    head.innerHTML = icon("chevron");
    head.append(element("span", "section-name"), element("span", "section-count"), element("span", "section-alert"));
    head.addEventListener("click", () => setGroupView({ collapsed: toggleCollapsed(groupView.collapsed, section.key) }));
    item.append(head);
    return item;
  }
  function syncSection(item, { key, label, tasks }) {
    const open = !groupView.collapsed.includes(key);
    const human = open ? 0 : tasks.filter((task) => STATUS[task.status]?.human).length;
    const head = item.firstElementChild;
    head.setAttribute("aria-expanded", String(open));
    head.title = open ? t("收起「{name}」", 'Collapse "{name}"', { name: label }) : t("展开「{name}」", 'Expand "{name}"', { name: label });
    for (const [name, text] of [["name", label], ["count", String(tasks.length)], ["alert", human ? t("{n} 待处理", "{n} waiting", { n: human }) : ""]]) {
      const node = head.querySelector(`.section-${name}`);
      if (node.textContent !== text) node.textContent = text;
    }
    return open;
  }

  // 用户正停在某个任务的会话里，就当作已经看过这次结果。
  function markSeen() {
    const current = threads?.current();
    const task = current && taskFor(current.id);
    if (!task?.unread || !Number.isSafeInteger(task.turnAt) || seeing.has(task.threadId)) return;
    seeing.add(task.threadId);
    void mutate("seen", { threadId: task.threadId, at: task.turnAt }).finally(() => seeing.delete(task.threadId));
  }

  // 看板的显示顺序：需要处理的在前，同档按加入顺序；与 unread 无关，点任务、看过结果都不改变位置。
  const displayOrder = () => boardDisplayOrder(board.tasks);

  // 记一次最近打开；侧栏切换、点看板和快捷键切过去都会走到这里。顺序有变化才告诉后台存盘。
  function noteVisit() {
    const current = threads?.current();
    if (!current?.id) return;
    const task = taskFor(current.id);
    if (!task) {
      const previous = visited.get(current.id);
      visited.set(current.id, { title: current.title ?? previous?.title ?? null, projectId: current.projectId ?? previous?.projectId ?? null });
    }
    const id = task?.threadId ?? current.id;
    const next = touchRecent(recent, id);
    if (next === recent) return;
    recent = next;
    void rpc("visit", { threadId: id }).catch(() => {});
  }

  function render() {
    renderHeader();
    markSeen();
    noteVisit();
    if (!board || editing && root.activeElement?.tagName === "INPUT") return;
    const ordered = displayOrder();
    // 按条目复用节点：只有第二行变了就原地换文字，不重建条目，跳动、扫光和悬停状态都不被打断。
    const existing = new Map([...list.children].map((node) => [node.dataset.id, node]));
    const heads = new Map([...list.children].map((node) => [node.dataset.section, node]));
    const nodeOf = (task) => {
      // 分组标签与置顶标记在条目重建时才画：CLI / RPC 改了分组或置顶也要换节点，不能复用旧条目。
      const key = JSON.stringify([editing === task.threadId, picking === task.threadId, task.color, task.status, task.unread, displayName(task), tagOf(task),
        task.group ?? null, task.pinned === true]);
      const previous = existing.get(task.threadId);
      if (previous?.dataset.key === key) {
        const meta = previous.querySelector(".meta");
        if (meta) setLabel(meta, metaOf(task, BOARD_META));
        const when = previous.querySelector(".when");
        if (when) {
          const nextWhen = whenOf(task);
          if (when.textContent !== nextWhen) when.textContent = nextWhen;
          const nextWhenTip = whenTitleOf(task);
          if (when.title !== nextWhenTip) when.title = nextWhenTip;
        }
        const main = previous.querySelector(".main");
        if (main) syncProgress(main, task.plan);
        return previous;
      }
      const node = renderTask(task);
      node.dataset.key = key;
      return node;
    };
    const nodes = groupView.grouped ? groupTasks(ordered, { rankOf, locale }).flatMap((section) => {
      const head = heads.get(section.key) ?? renderSection(section);
      return syncSection(head, section) ? [head, ...section.tasks.map(nodeOf)] : [head];
    }) : ordered.map(nodeOf);
    list.toggleAttribute("data-grouped", groupView.grouped);
    placeChildren(list, nodes);
    // 条目重建后把浮层的锚点换到新节点上；任务已移出就关掉浮层。
    if (peekItem && !peekItem.isConnected) {
      const next = nodes.find((node) => node.dataset.id === peekItem.dataset.id);
      if (!next || editing || picking) closePeek();
      else { peekItem = next; next.setAttribute("data-peek", ""); }
    }
  }

  // 播放提醒：平台只在有视频播放时显示，pause 档先暂停再提醒。
  function raiseAlerts(previous, next) {
    if (!attention) return;
    for (const [id, status] of alerted) {
      if (next.tasks.find((task) => task.threadId === id)?.status === status) continue;
      alerted.delete(id);
      attention.dismiss(id);
    }
    for (const { kind, task } of taskAlerts(previous, next)) {
      const level = alertLevels[kind];
      if (level === "off") continue;
      const shown = attention.notify({
        key: task.threadId, tone: kind, title: displayName(task), text: alertText(task.status, locale) ?? statusLabel(task, locale),
        detail: typeof task.summary === "string" ? task.summary : "", color: colors[task.color] ?? "",
        pause: level === "pause", sticky: kind === "attention",
        action: { label: t("去处理", "Open"), run: () => { void reveal(task); } }
      });
      if (shown) alerted.set(task.threadId, task.status);
    }
  }

  const retiredEpochs = new Set();

  function accept(next) {
    if (signal.aborted || !next) return;
    if (isStaleBoardView(board, next, retiredEpochs)) return;
    if (board && typeof board.epoch === "string" && next.epoch !== board.epoch) retiredEpochs.add(board.epoch);
    const previous = alertsArmed ? board : null;
    board = next;
    alertsArmed = watching !== null;
    try { raiseAlerts(previous, next); } catch (error) { fail(error); }
    if (syncNote) {
      syncNote = false;
      showNote("");
    }
    threads?.setMarks(board.tasks.flatMap((task) => idsOf(task).map((id) => ({ id, color: task.color }))));
    render();
    switcher?.refresh();
    void reconcileArchived();
  }

  async function mutate(method, params) {
    try {
      const next = await rpc(method, params);
      showNote("");
      accept(next);
      return next;
    } catch (error) { fail(error); render(); return null; }
  }

  function refresh() {
    loading ??= rpc("list").then(accept, failSync).finally(() => { loading = null; });
    return loading;
  }

  // 卡片可见时保持一个长轮询；收起时断开，展开时重新连上。
  let watching = null;
  function startWatch() {
    if (watching || signal.aborted) return;
    const controller = new AbortController();
    watching = controller;
    void (async () => {
      let retryMs = WATCH_RETRY_MS;
      while (!controller.signal.aborted && !signal.aborted) {
        try {
          // 停过同步后的第一次请求不带 since，立即拿到当前看板作提醒基线（停止期间的旧变化不补发）；
          // 之后服务端挂起到有变化才返回，返回的变化都发生在同步期间，可以提醒。超时返回未变化的结果后立即续订。
          const since = alertsArmed ? board?.sig ?? null : null;
          const next = await rpc("watch", { since, waitMs: WATCH_WAIT_MS }, { signal: controller.signal, timeoutMs: WATCH_WAIT_MS + 15_000 });
          accept(next);
          retryMs = WATCH_RETRY_MS;
        } catch (error) {
          if (controller.signal.aborted || signal.aborted) break;
          failSync(error);
          await new Promise((resolve) => effects.timeout(resolve, retryMs));
          retryMs = Math.min(retryMs * 2, WATCH_RETRY_MAX_MS);
        }
      }
    })();
  }
  function stopWatch() {
    watching?.abort();
    watching = null;
    alertsArmed = false;
  }
  // 卡片可见时同步；收起后只要还有视频在播（或提醒没处理完）也继续同步，好及时提醒。
  const alertsOn = () => Boolean(attention) && (alertLevels.attention !== "off" || alertLevels.done !== "off");
  const shouldWatch = () => isVisible() || (alertsOn() && (attention.isPlaying() || attention.pending() > 0));
  function syncWatch() {
    if (shouldWatch()) startWatch();
    else stopWatch();
  }

  // 悬停在任务上一会儿，在看板左侧弹出这个会话的 Trace；鼠标移进浮层不关，离开后稍等再关。
  // peekTimer 同时用于「等着打开」和「等着关闭」；peekPending 记着正在等着打开的是哪个任务。
  let peekPending = null;
  function cancelPeek() { peekTimer?.(); peekTimer = null; peekPending = null; }
  function closePeek() {
    cancelPeek();
    peekItem?.removeAttribute("data-peek");
    peekItem = null;
    if (isPeekOpen()) hidePeek();
    trace?.setActive(false);
  }
  function schedulePeekClose() {
    cancelPeek();
    if (peekItem) peekTimer = effects.timeout(closePeek, PEEK_CLOSE_MS);
  }
  function placePeek(item) {
    const view = doc.defaultView;
    const card = root.host?.getBoundingClientRect?.() ?? item.getBoundingClientRect();
    const row = item.getBoundingClientRect();
    const room = card.left - 20;
    // 左侧放得下就贴在看板左边；放不下（窗口很窄）就盖在看板上方，宽度取窗口宽。
    const width = room >= PEEK_MIN_WIDTH ? Math.min(PEEK_MAX_WIDTH, room) : Math.min(PEEK_MAX_WIDTH, view.innerWidth - 24);
    const left = room >= PEEK_MIN_WIDTH ? card.left - 8 - width : Math.max(12, view.innerWidth - 12 - width);
    peek.style.width = `${width}px`;
    peek.style.left = `${left}px`;
    const height = peek.offsetHeight;
    peek.style.top = `${Math.max(12, Math.min(row.top - 14, view.innerHeight - 12 - height))}px`;
  }
  function openPeek(task, item) {
    if (!item.isConnected || editing || picking) return;
    peekItem?.removeAttribute("data-peek");
    peekItem = item;
    item.setAttribute("data-peek", "");
    // 先定宽再画：Trace 按可视宽度挑时间比例。
    if (!isPeekOpen()) showPeek();
    placePeek(item);
    trace.show(task.threadId, displayName(task));
    trace.setActive(true);
  }
  // 宿主没有会话 Trace（threads.trace === false，如 Paseo）时不弹悬停浮层。
  const peekEnabled = threads?.trace !== false;
  function hoverPeek(task, item) {
    if (!peekEnabled) return;
    const id = item.dataset.id;
    // 同一个任务又收到 pointerenter（条目被刷新重建、重新插入后浏览器会再派发一次）：接着原来的倒计时，不从头等。
    if (peekPending === id) return;
    cancelPeek();
    // 浮层已经开着时，在条目间移动直接切换，不再等待。
    if (peekItem && peekItem !== item) { openPeek(task, item); return; }
    if (peekItem === item) return;
    peekPending = id;
    peekTimer = effects.timeout(() => {
      peekTimer = null;
      peekPending = null;
      // 等待期间条目可能被重建：按 id 找现在的节点，并且鼠标还停在它上面才打开。
      const node = [...list.children].find((child) => child.dataset.id === id);
      if (node?.matches(":hover")) openPeek(taskFor(id) ?? task, node);
    }, PEEK_OPEN_MS);
  }

  // 打开前问一次后台「实际落点」：宿主可能把会话改道（T3 的子 Agent 会话没有侧栏入口，改开父会话）。
  // 后台说这个宿主从不改道（supported=false）后不再问；问不到时照原会话打开，行为与以前一致。
  let resolveOpenSupported = true;
  async function openTarget(task) {
    if (!resolveOpenSupported) return { target: task, fallback: null };
    let resolved = null;
    try { resolved = await rpc("resolveOpen", { threadId: task.threadId }); }
    catch { return { target: task, fallback: null }; }
    if (resolved?.supported === false) resolveOpenSupported = false;
    if (!resolved?.fallback || typeof resolved.threadId !== "string" || !resolved.threadId) return { target: task, fallback: null };
    const aliases = Array.isArray(resolved.aliases) ? resolved.aliases.filter((alias) => typeof alias === "string") : [];
    return { target: { threadId: resolved.threadId, aliases, projectId: task.projectId }, fallback: resolved.fallback };
  }

  // 改道打开后的轻提示：看板可见时用看板底部的提示条，抽屉收起（经快捷键切换打开）时用窗口上方的短提示。
  function noteOpenFallback() {
    const text = t("这是 subagent 会话，已打开父会话；子会话内容可在父会话里查看",
      "This is a subagent session — opened its parent instead; the subagent's work is shown there");
    if (!isVisible() && switcher) { switcher.flash(text); return; }
    showNotice(text, { glyph: "parent" });
  }

  // item 是看板里被点的条目，液流从它的图标流向侧栏；键盘切换没有起点，只保留侧栏落点高亮。
  async function reveal(task, item = null) {
    if (!threads) return;
    const { target, fallback } = await openTarget(task);
    if (signal.aborted) return;
    const ids = idsOf(target);
    const id = ids.find((item) => threads.has(item)) ?? target.threadId;
    // aliases：后台确认过的同一会话的其它写法（如 T3 本机环境的复合键）。侧栏折叠、目标行没渲染时 has() 都是 false，
    // 宿主据此仍能直接导航，不退化为「找不到」。
    const result = await threads.reveal(id, {
      source: item ? (item.querySelector(".state:not(:empty), .status") ?? item.querySelector(".name") ?? item) : null,
      projectId: target.projectId,
      aliases: ids.filter((alias) => alias !== id)
    });
    if (signal.aborted) return;
    if (result.ok) {
      if (fallback) noteOpenFallback();
      return;
    }
    // 侧栏里找不到（例如会话不在当前列表中）时，交给 Codex 深链打开（后台同样按落点改道）。
    try {
      const opened = await rpc("open", { threadId: task.threadId });
      if (!signal.aborted && opened?.fallback) noteOpenFallback();
    } catch (error) { fail(error); }
  }

  // undo：可撤销的一批操作。完成（移出）用后台给的撤销令牌放回原位；宿主归档带来的看板归档用 unarchive 放回，
  // 放回后控制面记下 keepArchived，以后不再自动归档。
  // glyph 是提示左侧的小图标（ICONS 里的名字）；连续两次提示时先收起再显示，让入场和倒计时线从头开始。
  function offerUndo(entries, text, { glyph = "done" } = {}) {
    cancelUndo();
    undo = { entries };
    toast.dataset.kind = "undo";
    undoButton.hidden = false;
    toastGlyph.innerHTML = icon(glyph);
    toastText.textContent = text;
    toast.title = text;
    toast.hidden = true;
    void toast.offsetWidth;
    toast.hidden = false;
    cancelUndo = effects.timeout(() => { undo = null; toast.hidden = true; }, UNDO_MS);
  }

  // 只读提示（没有撤销按钮），与撤销提示共用同一个提示条；它会顶掉还没到期的撤销提示。
  function showNotice(text, { glyph = "done" } = {}) {
    cancelUndo();
    undo = null;
    toast.dataset.kind = "notice";
    undoButton.hidden = true;
    toastGlyph.innerHTML = icon(glyph);
    toastText.textContent = text;
    toast.title = text;
    toast.hidden = true;
    void toast.offsetWidth;
    toast.hidden = false;
    cancelUndo = effects.timeout(() => { toast.hidden = true; }, UNDO_MS);
  }

  async function complete(task) {
    const next = await mutate("remove", { threadId: task.threadId });
    if (!next?.removed) return false;
    offerUndo([{ task: next.removed.task, token: next.removed.token }], t("已完成「{name}」", 'Completed "{name}"', { name: clipName(displayName(task)) }));
    return true;
  }

  // 会话在宿主里归档后，由后台的归档策略移进看板归档（可恢复，不删除）；同一会话的重复条目同样由后台归并。
  // 看到 archivePending 或视图的 reconcilePending 时请后台执行；同一份待归并状态只请求一次，避免后台无法归并时反复调用。
  // 只认宿主明确的 archived：missing 可能只是会话文件暂时找不到，不能据此归档。
  let reconciling = false;
  let reconciledKey = null;
  async function reconcileArchived() {
    const targets = board?.tasks.filter((task) => task.archivePending) ?? [];
    if ((!targets.length && board?.reconcilePending !== true) || reconciling) return;
    const key = JSON.stringify([board.epoch ?? null, board.revision, targets.map((task) => task.threadId), board.reconcilePending === true]);
    if (key === reconciledKey) return;
    reconciledKey = key;
    reconciling = true;
    let next = null;
    try { next = await mutate("reconcile", {}); }
    finally { reconciling = false; }
    // 失败（例如文件暂时被锁）时允许下一份视图再试一次。
    if (!next) reconciledKey = null;
    if (signal.aborted || !next?.archived?.length) return;
    const archived = targets.filter((task) => next.archived.includes(task.threadId));
    if (!archived.length) return;
    offerUndo(
      archived.map((task) => ({ task, unarchive: true })),
      archived.length === 1
        ? t("已归档「{name}」", 'Archived "{name}"', { name: clipName(displayName(archived[0])) })
        : t("已归档 {n} 个任务", "Archived {n} tasks", { n: archived.length }),
      { glyph: "archive" }
    );
  }

  // 撤销最近一批操作；看板提示条的按钮和切换面板里的 Z 共用。没有可撤销的返回 null，否则返回放回的任务。
  function undoLast() {
    if (!undo) return null;
    const { entries } = undo;
    undo = null;
    cancelUndo();
    toast.hidden = true;
    void (async () => {
      for (const entry of undoRestoreOrder(entries)) {
        await (entry.unarchive ? mutate("unarchive", { threadId: entry.task.threadId }) : mutate("restore", { token: entry.token }));
        if (signal.aborted) return;
      }
    })();
    return entries.map(({ task }) => task);
  }
  effects.listen(undoButton, "click", () => { undoLast(); });
  effects.listen(groupToggle, "click", toggleGrouped);
  effects.listen(addButton, "click", () => {
    const current = threads?.current();
    if (!current) return;
    addButton.hidden = true;
    void mutate("add", { threadId: current.id, title: current.title, projectId: current.projectId });
  });
  // 点在色板外面或按 Esc 关闭色板。
  effects.listen(doc, "pointerdown", (event) => {
    if (!picking || event.composedPath().some((node) => node?.classList?.contains("palette") || node?.dataset?.colorToggle !== undefined)) return;
    picking = null;
    render();
  });
  // 捕获阶段处理：Esc 在卡片或预览浮窗里按下时 preventDefault，这次 Esc 只关掉调色板 / 预览浮窗，
  // 宿主适配器看到 defaultPrevented 就不再收起整个弹层；焦点在宿主（如输入框）时不拦，Esc 照常归宿主。
  const inCard = (event) => event.composedPath().some((node) => node === root || node === peek);
  effects.listen(doc, "keydown", (event) => {
    if (event.key !== "Escape" || !picking) return;
    if (inCard(event)) event.preventDefault();
    picking = null;
    render();
  }, true);
  effects.listen(doc, "keydown", (event) => {
    if (event.key !== "Escape") return;
    if (isPeekOpen() && inCard(event)) event.preventDefault();
    closePeek();
  }, true);
  effects.listen(peek, "pointerenter", () => cancelPeek());
  effects.listen(peek, "pointerleave", () => schedulePeekClose());
  if (threads) effects.add(threads.subscribe(render));
  // 侧栏悬停「加入/移出任务看板」按钮：在 Codex 与 Antigravity 两侧的侧栏条目上与原生动作条同样式显示。
  threads?.setRowAction?.({
    state: (id) => taskFor(id)
      ? { active: true, title: t("移出任务看板", "Remove from Task Board"), label: t("移出任务看板", "Remove from Task Board") }
      : { active: false, title: t("加入任务看板", "Pin to Task Board"), label: t("加入任务看板", "Pin to Task Board") },
    onTrigger: ({ id, title, projectId }) => {
      const existing = taskFor(id);
      if (existing) void complete(existing);
      else void mutate("add", { threadId: id, title: title ?? threads?.title(id) ?? null, projectId: projectId ?? null });
    }
  });
  // 卡片收起时不必刷新状态；颜色标记与悬停按钮由平台在卸载时统一清理。
  effects.add(stopWatch);
  effects.add(() => threads?.setRowAction?.(null));
  effects.add(() => threads?.setMarks([]));
  trace = createTraceView({ rpc, effects, signal, threads, element, fail, isVisible, locale });
  peek.append(trace.root);
  effects.add(closePeek);
  // Trace 读到数据后浮层会变高，重新贴位置，避免超出窗口底部。
  const peekResize = new doc.defaultView.ResizeObserver(() => { if (peekItem?.isConnected) placePeek(peekItem); });
  peekResize.observe(peek);
  effects.add(() => peekResize.disconnect());
  // 看板外最近打开的会话（settings.switcherAll）：侧栏里看得到或本页打开时记下了标题的才列，最多 MAX_OUTSIDE 个。
  function outsideItems() {
    const items = [];
    for (const id of recent) {
      if (items.length >= MAX_OUTSIDE) break;
      if (taskFor(id)) continue;
      const seen = visited.get(id);
      const title = threads?.title(id) ?? seen?.title;
      if (title) items.push({ threadId: id, outside: true, title, projectId: seen?.projectId ?? null });
    }
    return items;
  }
  function switcherState(task) {
    const node = boardState(task);
    if (!node.classList.replace("state", "sw-state")) node.classList.add("sw-state");
    if (!node.childNodes.length) {
      node.dataset.tone = "quiet";
      node.append(element("span", "state-text", t("已回复", "Replied")));
    }
    return node;
  }
  function switcherText(task) {
    const text = element("span", "text");
    const title = element("span", "title");
    title.append(element("span", "name", displayName(task)));
    const stamp = whenOf(task);
    if (stamp) title.append(element("span", "when", stamp));
    const meta = element("span", "meta");
    setLabel(meta, metaOf(task, BOARD_META));
    text.append(title, meta);
    if (task.plan?.total) text.append(progressStrip(task.plan));
    return text;
  }
  function outsideRow(task, item) {
    item.dataset.outside = "";
    const status = element("span", "sw-state");
    status.dataset.tone = "quiet";
    status.append(element("span", "state-text", t("看板外", "Unpinned")));
    const text = element("span", "text");
    const title = element("span", "title");
    title.append(element("span", "name", task.title));
    const meta = element("span", "meta");
    setLabel(meta, { text: [projectName(task.projectId), t("不在看板", "Not on board")].filter(Boolean).join(" · ") });
    text.append(title, meta);
    item.append(status, text);
  }

  // 需要你处理的会话，按看板顺序：先是提问、中断、没动静且没看过的，再是有新结果没看的，最后是看过但还在等你的；当前会话除外。
  // 没看过的总是优先；都看过了就从当前会话往后轮一圈，免得三个以上还在等你时只在头两个之间来回。
  function nextWaiting() {
    if (!board) return null;
    const current = threads?.current();
    const here = current ? taskFor(current.id) : null;
    const waiting = waitingOrder(displayOrder());
    const fresh = waiting.find((task) => task !== here && urgencyOf(task) < 2);
    if (fresh) return fresh;
    const at = waiting.indexOf(here);
    return [...waiting.slice(at + 1), ...waiting.slice(0, Math.max(at, 0))][0] ?? null;
  }
  async function jumpToWaiting() {
    // 提醒弹着时等于点「去处理」。
    if (attention?.act?.()) return;
    closePeek();
    // 抽屉收起时看板可能没在同步，先拿一次最新状态。
    await refresh();
    if (signal.aborted) return;
    const task = nextWaiting();
    if (task) void reveal(task);
    else switcher?.flash(t("没有需要你处理的会话", "No tasks need your attention"));
  }
  const nameOf = (task) => displayName(task) ?? task.suggestedName ?? t("未命名会话", "Untitled session");

  // 快捷键：需要平台的顶层浮层（抽屉收起时也能弹出）和侧栏会话列表。
  if (overlay && threads) {
    switcher = createSwitcher({
      doc, overlay, effects, locale,
      style: `.panel{${TOKENS}}${ROW_STYLE}`,
      enabled: () => switcherOn,
      modifier: () => switcherKey,
      // 找不到记录的会话切过去也打不开，不列；侧栏里还有条目的除外（刚新建、还没发第一条消息的会话没有记录，但打得开）。
      items: () => {
        noteVisit();
        if (!board) return [];
        const tasks = displayOrder().filter((task) => task.status !== "missing" || idsOf(task).some((id) => threads.has(id)));
        return orderByRecent(switcherAll ? [...tasks, ...outsideItems()] : tasks, recent);
      },
      current: () => {
        const current = threads.current();
        if (!current) return null;
        return taskFor(current.id)?.threadId ?? (switcherAll ? current.id : null);
      },
      renderItem: (task, item) => {
        if (task.outside) { outsideRow(task, item); return; }
        if (colors[task.color]) item.style.setProperty("--task", colors[task.color]);
        item.append(switcherState(task), switcherText(task));
      },
      // Trace 浮层在页面顶层，开着会盖住切换面板，先收起。
      prepare: () => { closePeek(); void refresh(); },
      pick: (task) => { closePeek(); void reveal(task); },
      jump: () => { void jumpToWaiting(); },
      remove: (task) => {
        if (task.outside) { switcher.notice(t("这个会话不在看板上", "This session is not on the board")); return; }
        const name = nameOf(task);
        void complete(task).then((done) => { if (done) switcher.notice(t("已移出「{name}」，按 Z 撤销", 'Removed "{name}" — press Z to undo', { name })); });
      },
      undo: () => {
        const tasks = undoLast();
        switcher.notice(tasks
          ? t("已放回「{name}」{more}", 'Restored "{name}"{more}', {
            name: nameOf(tasks[0]),
            more: tasks.length > 1 ? t(" 等 {n} 个", " (+{n})", { n: tasks.length - 1 }) : ""
          })
          : t("没有可撤销的移出", "Nothing to undo"));
      }
    });
  }
  // 接上后台存下的最近打开顺序；本页这段时间里新记的排在前面。
  void rpc("recent").then((stored) => {
    if (signal.aborted || !Array.isArray(stored?.recent)) return;
    recent = mergeRecent(recent, stored.recent);
    switcher?.refresh();
  }, () => {});
  if (attention) attention.subscribe(() => { if (!signal.aborted) syncWatch(); });
  render();
  void refresh();
  syncWatch();
  return {
    updateSettings(next) {
      switcherOn = next?.switcher !== false;
      const key = modifierOf(next?.switcherKey);
      const all = next?.switcherAll === true;
      if (!switcherOn || key !== switcherKey || all !== switcherAll) switcher?.cancel();
      switcherKey = key;
      switcherAll = all;
      autoAdd = next?.autoAdd === true;
      renderHeader();
      alertLevels = levelsOf(next);
      syncWatch();
    },
    visibilityChanged({ visible }) {
      if (visible) void refresh();
      syncWatch();
      if (!visible) closePeek();
      trace.visibilityChanged(visible);
    },
    dispose() { root.replaceChildren(); }
  };
}
