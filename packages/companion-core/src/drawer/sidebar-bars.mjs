// Paseo 左侧侧栏工作区行的任务色条：与 Codex / Antigravity 侧栏一样，在行最左侧画 3px 圆角彩色竖条。
//
// 宿主适配铁律（同 src/renderer/adapters/codex-threads.mjs）：
// - 只认 Paseo 0.19 的稳定信号 data-testid="sidebar-workspace-row-<serverId>:<workspaceId>"
//   （buildWorkspaceTabPersistenceKey，serverId 即插件里的 host.id）；
// - 只给命中的行增删 data-companion-mark / data-companion-color 两个属性，样式全在插件自有的 <style> 里用 ::before 画，
//   不改行的内联 style / class，不撑高、不挤压文字（竖条落在行自带的 8px 左内边距里）；
// - React 重绘、虚拟列表回收会替换节点：有标记时用 MutationObserver 盯住新出现的行，下一帧补回；
// - set 清空、dispose 时撤掉全部属性、样式与观察器；页面上最后一个实例停止时再把所有残留（含旧版本插件留下的）扫干净。

export const SIDEBAR_ROW_PREFIX = "sidebar-workspace-row-";
export const SIDEBAR_ROW_SELECTOR = `[data-testid^="${SIDEBAR_ROW_PREFIX}"]`;
export const TAB_PREFIX = "workspace-tab-agent_";
export const TAB_SELECTOR = `[data-testid^="${TAB_PREFIX}"]`;
export const BAR_MARK_ATTR = "data-companion-mark";
export const BAR_COLOR_ATTR = "data-companion-color";
export const BAR_MARK = "task-bar";
export const TAB_MARK = "task-tab";
export const BAR_STYLE_ID_PREFIX = "agent-companion-sidebar-bars";
/** 一个工作区的竖条最多分这么多段（看板顺序的前几个任务）。 */
export const MAX_BAR_SEGMENTS = 4;
/** 竖条尺寸：与 Codex / Antigravity 侧栏一致的 3px 宽、两端圆角。 */
export const BAR_SIZE = Object.freeze({ width: 3, height: 16, multiHeight: 20, left: 2 });
const REGISTRY_KEY = "__agentCompanionSidebarBars";
const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const MARKED = `[${BAR_MARK_ATTR}="${BAR_MARK}"]`;
const TAB_MARKED = `[${BAR_MARK_ATTR}="${TAB_MARK}"]`;

/** 与侧栏行 data-testid 后缀一致的键。 */
export function sidebarRowKey(hostId, workspaceId) {
  return `${hostId}:${workspaceId}`;
}

/** 合法的颜色（#rgb / #rrggbb），最多 MAX_BAR_SEGMENTS 段，统一小写。 */
export function normalizeBarColors(colors) {
  if (!Array.isArray(colors)) return [];
  return colors.filter((color) => typeof color === "string" && HEX.test(color)).slice(0, MAX_BAR_SEGMENTS).map((color) => color.toLowerCase());
}

/** 写在 data-companion-color 上的值：颜色去掉 # 用 - 连接，样式表按它取颜色。 */
export function barColorToken(colors) {
  const valid = normalizeBarColors(colors);
  return valid.length ? valid.map((color) => color.slice(1)).join("-") : null;
}

/** 单个 Agent Tab 的颜色 token（合法 #rgb / #rrggbb 去 # 转小写，非法返回 null）。 */
export function tabColorToken(color) {
  return typeof color === "string" && HEX.test(color) ? color.toLowerCase().slice(1) : null;
}

function colorsOfToken(token) {
  return token.split("-").map((hex) => `#${hex}`);
}

/** 竖条背景：一个任务纯色；多个任务自上而下等分的硬边渐变。 */
export function barBackground(colors) {
  if (colors.length <= 1) return colors[0] ?? "transparent";
  const step = 100 / colors.length;
  const stops = colors.map((color, index) => `${color} ${+(index * step).toFixed(2)}% ${+((index + 1) * step).toFixed(2)}%`);
  return `linear-gradient(to bottom,${stops.join(",")})`;
}

/** 样式表：侧栏工作区竖条规则 + 顶部 Agent Tab 底部细条与微光规则 + 各颜色变量规则。 */
export function sidebarBarsCss(tokens, tabTokens = []) {
  const lines = [];
  const rowList = [...new Set(tokens)].sort();
  const tabList = [...new Set(tabTokens)].sort();
  if (rowList.length) {
    lines.push(
      `${MARKED}::before{content:"";position:absolute;left:${BAR_SIZE.left}px;top:50%;width:${BAR_SIZE.width}px;height:var(--agent-companion-bar-h,${BAR_SIZE.height}px);`
        + "border-radius:999px;transform:translateY(-50%);pointer-events:none;z-index:2;background:var(--agent-companion-bar,transparent);opacity:.82;"
        + "transition:opacity .15s ease,height .15s ease}",
      `${MARKED}:hover::before,${MARKED}[aria-selected="true"]::before{opacity:1}`,
      `@media (prefers-reduced-motion:reduce){${MARKED}::before{transition:none}}`
    );
    for (const token of rowList) {
      const colors = colorsOfToken(token);
      const height = colors.length > 1 ? `;--agent-companion-bar-h:${BAR_SIZE.multiHeight}px` : "";
      lines.push(`${MARKED}[${BAR_COLOR_ATTR}="${token}"]{--agent-companion-bar:${barBackground(colors)}${height}}`);
    }
  }
  if (tabList.length) {
    lines.push(
      `${TAB_MARKED}{position:relative;background-image:linear-gradient(to top,color-mix(in srgb,var(--agent-companion-tab) 15%,transparent),color-mix(in srgb,var(--agent-companion-tab) 4%,transparent) 68%,transparent)}`,
      `${TAB_MARKED}:hover,${TAB_MARKED}[aria-selected="true"]{background-image:linear-gradient(to top,color-mix(in srgb,var(--agent-companion-tab) 22%,transparent),color-mix(in srgb,var(--agent-companion-tab) 8%,transparent) 72%,transparent)}`,
      `${TAB_MARKED}::after{content:"";position:absolute;left:7px;right:7px;bottom:1px;height:2px;border-radius:999px;pointer-events:none;z-index:2;`
        + "background:var(--agent-companion-tab,transparent);opacity:.82;transition:opacity .15s ease,left .15s ease,right .15s ease}",
      `${TAB_MARKED}:hover::after,${TAB_MARKED}[aria-selected="true"]::after{opacity:1;left:5px;right:5px}`,
      `@media (prefers-reduced-motion:reduce){${TAB_MARKED}::after{transition:none}}`
    );
    for (const token of tabList) {
      lines.push(`${TAB_MARKED}[${BAR_COLOR_ATTR}="${token}"]{--agent-companion-tab:#${token}}`);
    }
  }
  return lines.join("\n");
}

function clearRow(row) {
  row.removeAttribute(BAR_MARK_ATTR);
  row.removeAttribute(BAR_COLOR_ATTR);
}

/** 扫掉页面上所有侧栏竖条与 Tab 标记和样式（页面上已经没有活着的实例时）。 */
function sweep(doc) {
  for (const row of doc.querySelectorAll(`[${BAR_MARK_ATTR}="${BAR_MARK}"]`)) clearRow(row);
  for (const tab of doc.querySelectorAll(`[${BAR_MARK_ATTR}="${TAB_MARK}"]`)) clearRow(tab);
  for (const style of doc.querySelectorAll(`style[id^="${BAR_STYLE_ID_PREFIX}"]`)) style.remove();
}

/**
 * 建一个竖条绘制器（每个 host 的插件实例一个；不同 host 的行键不同，互不干扰）。
 * set(key, colors)：key 为 sidebarRowKey(hostId, workspaceId)，colors 为看板顺序的任务颜色；空数组 / null 撤掉。
 */
export function createSidebarTaskBars({ document: doc, window: win = doc?.defaultView ?? globalThis, onError } = {}) {
  if (!doc?.body) throw new Error("没有 document.body");
  const registry = (win[REGISTRY_KEY] ??= { live: new Set(), sequence: 0 });
  // 页面上没有活着的实例：先扫掉上一版插件（热重载、异常退出）可能留下的标记与样式。
  if (registry.live.size === 0) sweep(doc);
  const styleId = `${BAR_STYLE_ID_PREFIX}-${++registry.sequence}`;
  const self = {};
  registry.live.add(self);

  const tokens = new Map();
  const tabTokens = new Map();
  const marked = new Set();
  const markedTabs = new Set();
  let style = null;
  let styleText = "";
  let observer = null;
  let frame = null;
  let disposed = false;
  const report = (error) => {
    try { onError?.(error); } catch { /* 上报失败不影响侧栏 */ }
  };

  const requestFrame = typeof win.requestAnimationFrame === "function"
    ? (callback) => ({ raf: win.requestAnimationFrame(callback) })
    : (callback) => ({ timer: setTimeout(callback, 16) });
  const cancelFrame = (handle) => {
    if (!handle) return;
    if ("raf" in handle) win.cancelAnimationFrame?.(handle.raf);
    else clearTimeout(handle.timer);
  };

  function syncStyle() {
    if (!tokens.size && !tabTokens.size) {
      style?.remove();
      style = null;
      styleText = "";
      return;
    }
    const text = sidebarBarsCss(tokens.values(), tabTokens.values());
    if (!style || !style.isConnected) {
      style = doc.getElementById(styleId) ?? doc.createElement("style");
      style.id = styleId;
      (doc.head ?? doc.documentElement).append(style);
      styleText = "";
    }
    if (text !== styleText) style.textContent = styleText = text;
  }

  function flush() {
    frame = null;
    if (disposed) return;
    try {
      const live = new Set();
      if (tokens.size) {
        for (const row of doc.querySelectorAll(SIDEBAR_ROW_SELECTOR)) {
          const key = (row.getAttribute("data-testid") ?? "").slice(SIDEBAR_ROW_PREFIX.length);
          const token = tokens.get(key);
          if (!token) continue;
          if (row.getAttribute(BAR_MARK_ATTR) !== BAR_MARK) row.setAttribute(BAR_MARK_ATTR, BAR_MARK);
          if (row.getAttribute(BAR_COLOR_ATTR) !== token) row.setAttribute(BAR_COLOR_ATTR, token);
          marked.add(row);
          live.add(row);
        }
      }
      // 只撤自己画过的：别的 host 的实例画的行不动。
      for (const row of [...marked]) {
        if (live.has(row)) continue;
        clearRow(row);
        marked.delete(row);
      }
      const liveTabs = new Set();
      if (tabTokens.size) {
        for (const tab of doc.querySelectorAll(TAB_SELECTOR)) {
          const id = (tab.getAttribute("data-testid") ?? "").slice(TAB_PREFIX.length);
          const token = tabTokens.get(id);
          if (!token) continue;
          if (tab.getAttribute(BAR_MARK_ATTR) !== TAB_MARK) tab.setAttribute(BAR_MARK_ATTR, TAB_MARK);
          if (tab.getAttribute(BAR_COLOR_ATTR) !== token) tab.setAttribute(BAR_COLOR_ATTR, token);
          markedTabs.add(tab);
          liveTabs.add(tab);
        }
      }
      for (const tab of [...markedTabs]) {
        if (liveTabs.has(tab)) continue;
        clearRow(tab);
        markedTabs.delete(tab);
      }
    } catch (error) {
      report(error);
    }
  }
  const schedule = () => {
    if (!frame && !disposed) frame = requestFrame(flush);
  };

  // 只有新出现（或换了 testid）的侧栏行 / Agent Tab 才需要补画；对话区流式输出之类的变化直接忽略。
  const touchesTargets = (record) => {
    if (record.type === "attributes") return true;
    for (const node of record.addedNodes ?? []) {
      if (node?.nodeType !== 1) continue;
      if (tokens.size && (node.matches?.(SIDEBAR_ROW_SELECTOR) || node.querySelector?.(SIDEBAR_ROW_SELECTOR))) return true;
      if (tabTokens.size && (node.matches?.(TAB_SELECTOR) || node.querySelector?.(TAB_SELECTOR))) return true;
    }
    return false;
  };
  function syncObserver() {
    const needed = !disposed && (tokens.size > 0 || tabTokens.size > 0);
    if (needed && !observer && typeof win.MutationObserver === "function") {
      observer = new win.MutationObserver((records) => {
        if (records.some(touchesTargets)) schedule();
      });
      observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-testid"] });
    } else if (!needed && observer) {
      observer.disconnect();
      observer = null;
    }
  }

  return {
    set(key, colors) {
      if (disposed || typeof key !== "string" || !key) return;
      const token = barColorToken(colors ?? []);
      if ((tokens.get(key) ?? null) === token) return;
      if (token) tokens.set(key, token);
      else tokens.delete(key);
      syncStyle();
      syncObserver();
      schedule();
    },
    /** 整批同步本 host 的 Agent Tab 颜色：entries 为 [agentId, "#rrggbb"]；不在表里的 Tab 自动撤掉。 */
    setTabs(entries) {
      if (disposed) return;
      const next = new Map();
      for (const [id, color] of entries ?? []) {
        if (typeof id !== "string" || !id) continue;
        const token = tabColorToken(color);
        if (token) next.set(id, token);
      }
      let same = next.size === tabTokens.size;
      if (same) {
        for (const [id, token] of next) {
          if (tabTokens.get(id) !== token) { same = false; break; }
        }
      }
      if (same) return;
      tabTokens.clear();
      for (const [id, token] of next) tabTokens.set(id, token);
      syncStyle();
      syncObserver();
      schedule();
    },
    /** 立即同步一次（测试与诊断；平时由下一帧合并处理）。 */
    flush() {
      cancelFrame(frame);
      flush();
    },
    get size() {
      return tokens.size;
    },
    get tabSize() {
      return tabTokens.size;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelFrame(frame);
      frame = null;
      tokens.clear();
      tabTokens.clear();
      syncObserver();
      for (const row of marked) clearRow(row);
      marked.clear();
      for (const tab of markedTabs) clearRow(tab);
      markedTabs.clear();
      syncStyle();
      doc.getElementById(styleId)?.remove();
      registry.live.delete(self);
      if (registry.live.size === 0) {
        sweep(doc);
        if (win[REGISTRY_KEY] === registry) delete win[REGISTRY_KEY];
      }
    }
  };
}
