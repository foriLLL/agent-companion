/**
 * Antigravity 的会话定位：当前会话取自地址 `/c/<会话 id>`，打开会话走 Hub 自己的路由（TanStack Router，
 * 浏览器 history）。
 *
 * 侧栏颜色标记：会话条目按稳定程度分两级找——侧栏条目里的自动化属性 `[data-sidebar-row-id] [data-cascade-id]`
 * （值即会话 id；正文区的对话容器也带 data-cascade-id，但不在侧栏条目里，不能单用它），
 * 再退到指向 `/c/<会话 id>` 的链接所在的、高度像一行条目的元素。只在条目上加 `data-agent-companion-task`，
 * 由自己的样式表画左侧竖条与左侧渐隐微光晕，不覆盖原生选中态与悬停背景；React 重绘替换节点后下一帧补回。
 * 悬停条目时在原生 `.agy-row-actions` 动作条里插入「加入/移出看板」按钮（找不到动作条时退到右侧悬停按钮）。
 */
export function createAntigravityThreads({ document, onError } = {}) {
  const window = document.defaultView;
  // 与 Codex 版同一套看板颜色，顺序即分配颜色的顺序。
  const COLORS = Object.freeze(["#3fb37f", "#3b8ff0", "#f08a36", "#ee6b8f", "#a07ae8", "#1fb0bc", "#e6b422", "#3f3ca8"]);
  const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const ROUTE = /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i;
  const MARK = "data-agent-companion-task";
  const INSET = "data-agent-companion-task-inset";
  const LANDING = "data-agent-companion-task-landing";
  const ACTION_MARK = "data-agent-companion-row-action";
  const STYLE_ID = "agent-companion-thread-marks";
  const ROW_ATTR = "data-cascade-id";
  const MAX_ROW_HEIGHT = 72;
  const LINK = /^\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
  const ICON_ADD = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.25" y="2.5" width="4.5" height="11" rx="1.2"/><rect x="9.25" y="2.5" width="4.5" height="5.2" rx="1.2"/><path d="M11.5 10.2v3.3M9.85 11.85h3.3"/></svg>';
  const ICON_ACTIVE = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.25" y="2.5" width="4.5" height="11" rx="1.2"/><rect x="9.25" y="2.5" width="4.5" height="5.2" rx="1.2"/><path d="m9.55 11.9 1.35 1.35 2.75-2.85"/></svg>';
  const listeners = new Set();
  const marks = new Map();
  let rowAction = null;
  let hoveredRow = null;
  let hoveredId = null;
  let hoverButton = null;
  let hoverListenersBound = false;
  let observer = null;
  let frame = 0;
  let styled = false;
  let disposed = false;
  let timer = 0;
  let lastPath = window.location.pathname;
  let lastRawTitle = String(document.title ?? "");
  // 这份 document.title 最初是在哪个 pathname 下看到的：切页后 Antigravity 先改地址、
  // 稍后才更新窗口标题，在标题真正变成新值之前不能把上一个会话的标题套给当前会话。
  let titleOwnerPath = lastPath;
  let notifiedKey = `${lastPath}\u0000${lastRawTitle}`;

  function syncRoute() {
    const path = window.location.pathname;
    const raw = String(document.title ?? "");
    if (raw !== lastRawTitle) {
      lastRawTitle = raw;
      titleOwnerPath = path;
    }
    if (path !== lastPath) lastPath = path;
  }

  const currentId = () => ROUTE.exec(window.location.pathname)?.[1]?.toLowerCase() ?? null;
  // 会话页的窗口标题是「会话标题 - 项目 - Antigravity」；没有项目时是「会话标题 - Antigravity」。
  // 标题本身可能带 " - "，所以只从右边剥掉固定的后缀和项目名。
  const currentTitle = () => {
    syncRoute();
    if (titleOwnerPath !== lastPath) return null;
    const parts = lastRawTitle.split(" - ");
    if (parts.length < 2 || parts.at(-1).trim() !== "Antigravity") return null;
    const rest = parts.slice(0, -1);
    const title = (rest.length > 1 ? rest.slice(0, -1) : rest).join(" - ").trim();
    return title && title !== "Antigravity" ? title.slice(0, 200) : null;
  };

  // 侧栏会话条目：[{ row, id }]。第一级没有命中时才退到链接。
  function rows() {
    const found = [];
    for (const row of document.querySelectorAll(`[data-sidebar-row-id] [${ROW_ATTR}]`)) {
      const id = row.getAttribute(ROW_ATTR);
      if (CONVERSATION_ID.test(id ?? "")) found.push({ row, id: id.toLowerCase() });
    }
    if (found.length) return found;
    for (const link of document.querySelectorAll('a[href^="/c/"]')) {
      const id = LINK.exec(link.getAttribute("href") ?? "")?.[1];
      const row = link.parentElement;
      // 几何兜底：只认一行高的条目，避免把整块正文区当成会话条目。
      const height = row?.getBoundingClientRect().height ?? 0;
      if (id && row && height > 0 && height <= MAX_ROW_HEIGHT) found.push({ row, id: id.toLowerCase() });
    }
    return found;
  }
  function rowEntryFor(target) {
    const el = target?.nodeType === 1 ? target : target?.parentElement;
    if (!el) return null;
    const byAttr = el.closest?.(`[data-sidebar-row-id] [${ROW_ATTR}]`);
    if (byAttr) {
      const id = byAttr.getAttribute(ROW_ATTR);
      if (CONVERSATION_ID.test(id ?? "")) return { row: byAttr, id: id.toLowerCase() };
    }
    const link = el.closest?.('a[href^="/c/"]') ?? el.parentElement?.querySelector?.(':scope > a[href^="/c/"]');
    const id = link ? LINK.exec(link.getAttribute("href") ?? "")?.[1] : null;
    const row = link?.parentElement ?? null;
    const height = row?.getBoundingClientRect().height ?? 0;
    if (id && row && height > 0 && height <= MAX_ROW_HEIGHT) return { row, id: id.toLowerCase() };
    return null;
  }
  function rowTitleOf(row) {
    const fromAria = row.querySelector('a[href^="/c/"][aria-label]')?.getAttribute("aria-label")?.trim();
    if (fromAria) return fromAria.slice(0, 200);
    const truncate = row.querySelector('[class*="truncate"]')?.textContent?.trim();
    if (truncate) return truncate.slice(0, 200);
    const clone = row.cloneNode(true);
    for (const node of clone.querySelectorAll(`.agy-row-actions, [${ACTION_MARK}]`)) node.remove();
    return clone.textContent?.replace(/\s+/g, " ").trim().slice(0, 200) || null;
  }
  function ensureStyle() {
    styled = true;
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    const leftGlow = "linear-gradient(90deg,color-mix(in srgb,var(--agent-companion-task) var(--agent-companion-glow-1),transparent) 0%,color-mix(in srgb,var(--agent-companion-task) var(--agent-companion-glow-2),transparent) 28%,transparent 56%)";
    style.textContent = [
      "@property --agent-companion-tint{syntax:'<color>';inherits:false;initial-value:transparent}",
      ...COLORS.map((color, index) => `[${MARK}="${index}"]{--agent-companion-task:${color}}`),
      // 左侧 3px 圆角竖条（与右侧任务看板 .task::before 粗细/圆角/透明度一致）+ 左侧渐隐微光晕，右侧完全透明不干扰原生选中态与悬停动作条。
      `[${MARK}]{--agent-companion-glow-1:14%;--agent-companion-glow-2:5%;position:relative;background-image:${leftGlow}!important}`,
      `:is(html.dark,[data-theme="dark"]) [${MARK}]{--agent-companion-glow-1:19%;--agent-companion-glow-2:7%}`,
      `@media (prefers-color-scheme:dark){:root:not(.light):not([data-theme="light"]) [${MARK}]{--agent-companion-glow-1:19%;--agent-companion-glow-2:7%}}`,
      `[${MARK}]::after{content:"";position:absolute;left:5px;top:50%;width:3px;height:16px;border-radius:999px;transform:translateY(-50%);pointer-events:none;z-index:2;background:var(--agent-companion-task);opacity:.82;transition:opacity .15s ease,height .15s ease}`,
      `[${MARK}]:hover::after,[${MARK}][aria-current="page"]::after,[${MARK}][data-active="true"]::after{opacity:1;height:19px}`,
      `[${MARK}][${INSET}="true"]{padding-left:18px!important}`,
      `[${MARK}][${INSET}="true"]::after{left:5px}`,
      `[${MARK}][${LANDING}]{background-image:linear-gradient(var(--agent-companion-tint),var(--agent-companion-tint)),${leftGlow}!important;animation:agent-companion-task-land .7s ease-out}`,
      "@keyframes agent-companion-task-land{0%{--agent-companion-tint:color-mix(in srgb,var(--agent-companion-task) 26%,transparent)}100%{--agent-companion-tint:transparent}}",
      `[${ACTION_MARK}]{flex:none;pointer-events:auto!important;color:var(--agent-companion-action-color,currentColor)!important}`,
      `[${ACTION_MARK}] svg{opacity:var(--agent-companion-action-opacity,1)}`,
      `[${ACTION_MARK}]:hover{color:var(--foreground,currentColor)!important}`,
      `[${ACTION_MARK}]:hover svg{opacity:1}`,
      `[${ACTION_MARK}][data-active="true"]{color:var(--agent-companion-task,currentColor)!important}`,
      `[${ACTION_MARK}][data-active="true"] svg{opacity:1}`,
      `[${ACTION_MARK}="fallback"]{position:absolute;right:6px;top:50%;transform:translateY(-50%);z-index:10;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:var(--sidebar-muted,color-mix(in srgb,currentColor 8%,transparent));color:inherit;cursor:pointer;opacity:0;transition:opacity .12s ease,background-color .12s ease}`,
      `*:hover>[${ACTION_MARK}="fallback"],*:focus-within>[${ACTION_MARK}="fallback"],[${ACTION_MARK}="fallback"]:hover,[${ACTION_MARK}="fallback"]:focus-visible{opacity:1}`,
      `[${ACTION_MARK}="fallback"]:hover{background:color-mix(in srgb,currentColor 14%,transparent)}`,
      `@media (prefers-reduced-motion:reduce){[${MARK}]::after,[${ACTION_MARK}="fallback"]{transition:none}[${MARK}][${LANDING}]{animation:none}}`
    ].join("\n");
    (document.head ?? document.documentElement).append(style);
  }
  function clearHoverAction() {
    hoverButton?.remove();
    hoverButton = null;
    hoveredRow = null;
    hoveredId = null;
  }
  function updateHoverButtonState(button, id) {
    if (!button || !rowAction || !id) return;
    const info = rowAction.state?.(id) ?? { active: false, title: "加入任务看板", label: "加入任务看板" };
    const active = Boolean(info.active);
    const label = info.label || (active ? "移出任务看板" : "加入任务看板");
    button.dataset.active = String(active);
    button.title = info.title || label;
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", String(active));
    const svg = active ? ICON_ACTIVE : ICON_ADD;
    if (button.dataset.icon !== (active ? "active" : "add")) {
      button.dataset.icon = active ? "active" : "add";
      button.innerHTML = svg;
    }
  }
  function syncHoverButtonPaint(button, refButton) {
    const icon = refButton?.querySelector("svg");
    if (!icon) {
      button.style.removeProperty("--agent-companion-action-color");
      button.style.removeProperty("--agent-companion-action-opacity");
      return;
    }
    const shape = icon.querySelector("path,rect,circle,line,polyline,polygon");
    const buttonStyle = window.getComputedStyle(refButton);
    const iconStyle = window.getComputedStyle(icon);
    const shapeStyle = shape ? window.getComputedStyle(shape) : iconStyle;
    const explicitFill = shape?.getAttribute("fill") || icon.getAttribute("fill");
    const color = [
      shapeStyle.stroke,
      explicitFill && explicitFill !== "none" ? shapeStyle.fill : "",
      iconStyle.color,
      buttonStyle.color
    ].find((value) => value && value !== "none" && value !== "transparent" && value !== "rgba(0, 0, 0, 0)") ?? "";
    const alpha = [buttonStyle.opacity, iconStyle.opacity, shapeStyle.opacity]
      .map((value) => Number.parseFloat(value))
      .filter((value) => Number.isFinite(value))
      .reduce((product, value) => product * value, 1);
    if (color) button.style.setProperty("--agent-companion-action-color", color);
    else button.style.removeProperty("--agent-companion-action-color");
    if (alpha < 0.999) button.style.setProperty("--agent-companion-action-opacity", String(Math.max(0.1, Number(alpha.toFixed(3)))));
    else button.style.removeProperty("--agent-companion-action-opacity");
  }
  function mountHoverAction(row, id) {
    if (!rowAction || !row?.isConnected) return;
    const actionsBox = row.querySelector(".agy-row-actions")
      ?? row.querySelector('[data-testid="conversation-archive-button"], [data-testid="conversation-pin-button"]')?.parentElement
      ?? null;
    const refButton = actionsBox
      ? [...actionsBox.querySelectorAll("button")].find((button) => !button.hasAttribute(ACTION_MARK)) ?? null
      : null;
    const mode = refButton ? "native" : "fallback";
    const button = hoverButton ?? document.createElement("button");
    if (!hoverButton) {
      button.type = "button";
      const stop = (event) => { event.stopPropagation(); };
      button.addEventListener("pointerdown", stop);
      button.addEventListener("mousedown", stop);
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!rowAction || !hoveredId || !hoveredRow?.isConnected) return;
        try {
          rowAction.onTrigger?.({ id: hoveredId, title: rowTitleOf(hoveredRow), projectId: null });
        } catch (error) { try { onError?.(error); } catch {} }
      });
      hoverButton = button;
    }
    button.setAttribute(ACTION_MARK, mode);
    if (refButton) {
      button.className = refButton.className;
      if (button.parentElement !== refButton.parentElement || button.nextElementSibling !== refButton) {
        refButton.before(button);
      }
      syncHoverButtonPaint(button, refButton);
    } else {
      button.className = "";
      syncHoverButtonPaint(button, null);
      if (button.parentElement !== row) row.append(button);
    }
    hoveredRow = row;
    hoveredId = id;
    updateHoverButtonState(button, id);
  }
  const onPointerOver = (event) => {
    if (disposed || !rowAction) return;
    const entry = rowEntryFor(event.target);
    if (!entry) return;
    if (hoveredRow === entry.row && hoveredId === entry.id && hoverButton?.isConnected) {
      updateHoverButtonState(hoverButton, entry.id);
      return;
    }
    mountHoverAction(entry.row, entry.id);
  };
  const onPointerOut = (event) => {
    if (!hoveredRow) return;
    const related = event.relatedTarget;
    if (related && hoveredRow.contains(related)) return;
    clearHoverAction();
  };
  function syncHoverListeners() {
    const needed = !disposed && Boolean(rowAction);
    if (needed && !hoverListenersBound) {
      hoverListenersBound = true;
      document.addEventListener("pointerover", onPointerOver, true);
      document.addEventListener("pointerout", onPointerOut, true);
      document.addEventListener("focusin", onPointerOver, true);
    } else if (!needed && hoverListenersBound) {
      hoverListenersBound = false;
      document.removeEventListener("pointerover", onPointerOver, true);
      document.removeEventListener("pointerout", onPointerOut, true);
      document.removeEventListener("focusin", onPointerOver, true);
      clearHoverAction();
    }
  }
  function applyMarks() {
    frame = 0;
    if (disposed) return;
    try {
      for (const { row, id } of rows()) {
        const color = marks.get(id);
        const value = color === undefined ? null : String(color);
        if (row.getAttribute(MARK) !== value) {
          if (value === null) {
            row.removeAttribute(MARK);
            row.removeAttribute(INSET);
          } else {
            const hadInset = row.hasAttribute(INSET);
            row.setAttribute(MARK, value);
            if (!hadInset) {
              const padLeft = Number.parseFloat(window.getComputedStyle(row).paddingLeft) || 0;
              if (padLeft < 18) row.setAttribute(INSET, "true");
            }
          }
        }
      }
      if (hoveredRow && hoveredId) {
        if (hoveredRow.isConnected) mountHoverAction(hoveredRow, hoveredId);
        else clearHoverAction();
      }
    } catch (error) { try { onError?.(error); } catch {} }
  }
  const scheduleMarks = () => { if (!frame && !disposed) frame = window.requestAnimationFrame(applyMarks); };
  // 有标记时才观察；回复输出期间正文区一直在变，只理会会话条目相关的记录（条目属性、条目内部变动、
  // 新增 / 移除了条目或会话链接），按帧合并。正文区的流式输出不再每次唤醒一帧。
  const ROW_SELECTOR = `[data-sidebar-row-id], [${ROW_ATTR}], a[href^="/c/"]`;
  const touchesRows = (node) => node?.nodeType === 1 && Boolean(node.matches?.(ROW_SELECTOR) || node.querySelector?.(ROW_SELECTOR));
  function syncObserver() {
    const needed = !disposed && (marks.size > 0 || Boolean(rowAction));
    if (needed && !observer) {
      observer = new window.MutationObserver((records) => {
        if (records.some((record) => {
          if (record.target?.hasAttribute?.(ACTION_MARK)) return false;
          if (record.type === "childList" && [...record.addedNodes, ...record.removedNodes].every((node) => node?.hasAttribute?.(ACTION_MARK))) return false;
          if (record.type === "attributes") return true;
          const target = record.target?.nodeType === 1 ? record.target : record.target?.parentElement;
          if (target?.closest?.("[data-sidebar-row-id]")) return true;
          return [...record.addedNodes].some(touchesRows) || [...record.removedNodes].some(touchesRows);
        })) scheduleMarks();
      });
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: [ROW_ATTR, "href"] });
    } else if (!needed && observer) {
      observer.disconnect();
      observer = null;
    }
  }
  function land(id) {
    const entry = rows().find((item) => item.id === id && item.row.hasAttribute(MARK));
    if (!entry) return;
    entry.row.removeAttribute(LANDING);
    void entry.row.offsetWidth;
    entry.row.setAttribute(LANDING, "");
    window.setTimeout(() => entry.row.removeAttribute(LANDING), 800);
  }

  const notify = () => {
    for (const listener of [...listeners]) {
      try { listener(); } catch (error) { try { onError?.(error); } catch {} }
    }
  };
  // Hub 用 pushState 切页，没有可订阅的事件；不去改写 history，低频比对地址与窗口标题即可。
  const check = () => {
    syncRoute();
    const key = `${lastPath}\u0000${lastRawTitle}`;
    if (key === notifiedKey) return;
    notifiedKey = key;
    notify();
  };
  const syncWatch = () => {
    if (!disposed && listeners.size && !timer) {
      timer = window.setInterval(check, 400);
      window.addEventListener("popstate", check);
    } else if ((disposed || !listeners.size) && timer) {
      window.clearInterval(timer);
      timer = 0;
      window.removeEventListener("popstate", check);
    }
  };

  // 补一条带 __TSR_index 的历史记录再发 popstate，路由当成一次前进导航处理，不刷新页面。
  function navigate(id) {
    // 切页前先记下旧路由对应的窗口标题，避免 popstate 同步触发 render 时误用旧标题。
    syncRoute();
    const state = window.history.state ?? {};
    const index = (Number.isInteger(state.__TSR_index) ? state.__TSR_index : 0) + 1;
    const key = Math.random().toString(36).slice(2, 10);
    window.history.pushState({ __TSR_index: index, key, __TSR_key: key }, "", `/c/${id}`);
    window.dispatchEvent(new window.PopStateEvent("popstate", { state: window.history.state }));
  }

  return Object.freeze({
    colors: COLORS,
    // 窗口标题异步更新且无会话 id 绑定，仅在后台摘要还没有标题时作兜底，不覆盖后台给出的真实标题。
    titleFallback: true,
    current() {
      const id = currentId();
      return id ? { id, title: currentTitle(), projectId: null } : null;
    },
    // 会话不需要在侧栏可见也能直接打开，合法的会话 id 都算「找得到」。
    has(id) { return CONVERSATION_ID.test(id ?? ""); },
    // 只知道当前打开的会话的标题；其它会话的名字由后台从会话摘要里补。
    title(id) { return id && id.toLowerCase() === currentId() ? currentTitle() : null; },
    projectLabel() { return null; },
    subscribe(listener) {
      if (disposed || typeof listener !== "function") return () => {};
      listeners.add(listener);
      syncWatch();
      return () => { listeners.delete(listener); syncWatch(); };
    },
    // entries: [{ id, color }]，color 为 COLORS 下标；整体替换上一次的标记。
    setMarks(entries = []) {
      if (disposed) return;
      marks.clear();
      for (const { id, color } of entries) {
        if (CONVERSATION_ID.test(id ?? "") && Number.isInteger(color) && color >= 0 && color < COLORS.length) marks.set(id.toLowerCase(), color);
      }
      if (marks.size) ensureStyle();
      applyMarks();
      syncObserver();
    },
    // 侧栏悬停动作按钮：{ state(id) => { active, title, label }, onTrigger({ id, title, projectId }) }；传 null 清除。
    setRowAction(action = null) {
      if (disposed) return;
      rowAction = action && typeof action.onTrigger === "function" ? action : null;
      if (rowAction) ensureStyle();
      syncHoverListeners();
      syncObserver();
      if (rowAction && hoveredRow?.isConnected && hoveredId) updateHoverButtonState(hoverButton, hoveredId);
    },
    async reveal(id) {
      if (disposed || !CONVERSATION_ID.test(id ?? "")) return { ok: false, reason: "invalid" };
      try {
        if (currentId() !== id.toLowerCase()) navigate(id.toLowerCase());
        check();
        // 落点闪一下只是点缀，失败不影响跳转结果。
        if (marks.has(id.toLowerCase())) { try { land(id.toLowerCase()); } catch (error) { try { onError?.(error); } catch {} } }
        return { ok: true };
      } catch (error) {
        try { onError?.(error); } catch {}
        return { ok: false, reason: "error" };
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      syncWatch();
      if (frame) window.cancelAnimationFrame(frame);
      marks.clear();
      rowAction = null;
      syncHoverListeners();
      syncObserver();
      // 从没画过标记或悬停按钮就不碰页面。
      if (!styled) return;
      for (const row of document.querySelectorAll(`[${MARK}], [${INSET}], [${LANDING}]`)) {
        row.removeAttribute(MARK);
        row.removeAttribute(INSET);
        row.removeAttribute(LANDING);
      }
      for (const node of document.querySelectorAll(`[${ACTION_MARK}]`)) node.remove();
      document.getElementById(STYLE_ID)?.remove();
    }
  });
}
