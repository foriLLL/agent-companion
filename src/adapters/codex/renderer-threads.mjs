/**
 * Codex 左侧会话列表的定位、标记与指向动画。只依赖 Codex 自带的 data-app-action-*
 * 自动化属性；原生节点上只增删自有的 data-agent-companion-task 属性，不改 style/class。
 * 属性缺失（Codex 改版）时一律降级为「找不到」，由调用方回退到深链打开。
 * 工厂函数保持自包含，冒烟脚本以 toString() 注入独立浏览器验证。
 */
export function createCodexThreads({ document, onError } = {}) {
  const window = document.defaultView;
  const ATTR = {
    row: "data-app-action-sidebar-thread-row",
    id: "data-app-action-sidebar-thread-id",
    kind: "data-app-action-sidebar-thread-kind",
    active: "data-app-action-sidebar-thread-active",
    title: "data-app-action-sidebar-thread-title",
    scroll: "data-app-action-sidebar-scroll",
    projectList: "data-app-action-sidebar-project-list-id",
    projectRow: "data-app-action-sidebar-project-row",
    projectId: "data-app-action-sidebar-project-id",
    projectCollapsed: "data-app-action-sidebar-project-collapsed",
    projectLabel: "data-app-action-sidebar-project-label",
    showAll: "data-app-action-sidebar-project-show-all",
    showAllToggle: "data-app-action-sidebar-project-show-all-toggle",
    section: "data-app-action-sidebar-section",
    sectionCollapsed: "data-app-action-sidebar-section-collapsed",
    sectionToggle: "data-app-action-sidebar-section-toggle"
  };
  const MARK = "data-agent-companion-task";
  const INSET = "data-agent-companion-task-inset";
  const LANDING = "data-agent-companion-task-landing";
  const ACTION_MARK = "data-agent-companion-row-action";
  const STYLE_ID = "agent-companion-thread-marks";
  const FLOW_CLASS = "agent-companion-thread-flow";
  const SIDEBAR_ID = "app-shell-sidebar";
  // 薄荷、天空蓝、杏橙、樱粉、薰衣草、湖青、柠檬黄、深靛；顺序即看板分配颜色的顺序。
  const COLORS = Object.freeze(["#3fb37f", "#3b8ff0", "#f08a36", "#ee6b8f", "#a07ae8", "#1fb0bc", "#e6b422", "#3f3ca8"]);
  const ICON_ADD = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.25" y="2.5" width="4.5" height="11" rx="1.2"/><rect x="9.25" y="2.5" width="4.5" height="5.2" rx="1.2"/><path d="M11.5 10.2v3.3M9.85 11.85h3.3"/></svg>';
  const ICON_ACTIVE = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.25" y="2.5" width="4.5" height="11" rx="1.2"/><rect x="9.25" y="2.5" width="4.5" height="5.2" rx="1.2"/><path d="m9.55 11.9 1.35 1.35 2.75-2.85"/></svg>';
  const THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/;
  const EXPAND_ATTEMPTS = 8;
  const marks = new Map();
  const listeners = new Set();
  let rowAction = null;
  let hoveredRow = null;
  let hoveredId = null;
  let hoverButton = null;
  let hoverListenersBound = false;
  let observer = null;
  let frame = 0;
  let signature = "";
  let disposed = false;

  const report = (error) => { try { onError?.(error); } catch {} };
  const css = (value) => (window.CSS?.escape ? window.CSS.escape(value) : String(value).replace(/["\\]/g, "\\$&"));
  const nextFrame = () => new Promise((resolve) => window.requestAnimationFrame(() => resolve()));

  // 侧栏 id 形如 local:<会话 id> 或 local:<hostId>:<会话 id>；只认本机会话。
  function parseId(value) {
    if (typeof value !== "string" || !value.startsWith("local:")) return null;
    const id = value.slice(value.lastIndexOf(":") + 1);
    return THREAD_ID.test(id) ? id : null;
  }
  function rowId(row) {
    if (row.getAttribute(ATTR.kind) === "remote") return null;
    return parseId(row.getAttribute(ATTR.id));
  }
  function rows() { return Array.from(document.querySelectorAll(`[${ATTR.row}]`)); }
  function rowFor(id) { return rows().find((row) => rowId(row) === id) ?? null; }
  function titleOf(row) {
    const title = row.getAttribute(ATTR.title) || row.querySelector("[data-thread-title]")?.textContent || "";
    return title.trim().slice(0, 200) || null;
  }
  function describe(row) {
    const id = rowId(row);
    if (!id) return null;
    return { id, title: titleOf(row), projectId: row.closest(`[${ATTR.projectList}]`)?.getAttribute(ATTR.projectList) || null };
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    const leftGlow = "linear-gradient(90deg,color-mix(in srgb,var(--agent-companion-task) var(--agent-companion-glow-1),transparent) 0%,color-mix(in srgb,var(--agent-companion-task) var(--agent-companion-glow-2),transparent) 28%,transparent 56%)";
    style.textContent = [
      // 注册为颜色类型，落点高亮才能平滑过渡回原生透明。
      "@property --agent-companion-tint{syntax:'<color>';inherits:false;initial-value:transparent}",
      ...COLORS.map((color, index) => `[${MARK}="${index}"]{--agent-companion-task:${color}}`),
      // 左侧 3px 圆角竖条（与右侧任务看板 .task::before 粗细/圆角/透明度一致）+ 左侧渐隐微光晕，右侧完全透明不干扰原生选中态与悬停动作条。
      `[${MARK}]{--agent-companion-glow-1:14%;--agent-companion-glow-2:5%;position:relative;background-image:${leftGlow}!important}`,
      `:is(html.dark,[data-theme="dark"]) [${MARK}]{--agent-companion-glow-1:19%;--agent-companion-glow-2:7%}`,
      `@media (prefers-color-scheme:dark){:root:not(.light):not([data-theme="light"]) [${MARK}]{--agent-companion-glow-1:19%;--agent-companion-glow-2:7%}}`,
      `[${MARK}]::after{content:"";position:absolute;left:5px;top:50%;width:3px;height:16px;border-radius:999px;transform:translateY(-50%);pointer-events:none;z-index:2;background:var(--agent-companion-task);opacity:.82;transition:opacity .15s ease,height .15s ease}`,
      `[${MARK}]:hover::after,[${MARK}][${ATTR.active}="true"]::after{opacity:1;height:19px}`,
      `[${MARK}][${INSET}="true"]{padding-left:18px!important}`,
      `[${MARK}][${INSET}="true"]::after{left:5px}`,
      `[${MARK}][${LANDING}]{background-image:linear-gradient(var(--agent-companion-tint),var(--agent-companion-tint)),${leftGlow}!important;animation:agent-companion-task-land .7s ease-out}`,
      "@keyframes agent-companion-task-land{0%{--agent-companion-tint:color-mix(in srgb,var(--agent-companion-task) 26%,transparent)}100%{--agent-companion-tint:transparent}}",
      `[${ACTION_MARK}]{flex:none;pointer-events:auto!important;color:var(--agent-companion-action-color,currentColor)!important}`,
      `[${ACTION_MARK}] svg{opacity:var(--agent-companion-action-opacity,1)}`,
      `[${ACTION_MARK}]:hover{color:var(--color-token-text-primary,currentColor)!important}`,
      `[${ACTION_MARK}]:hover svg{opacity:1}`,
      `[${ACTION_MARK}][data-active="true"]{color:var(--agent-companion-task,currentColor)!important}`,
      `[${ACTION_MARK}][data-active="true"] svg{opacity:1}`,
      `[${ACTION_MARK}="fallback"]{position:absolute;right:6px;top:50%;transform:translateY(-50%);z-index:10;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:var(--color-token-list-hover-background,color-mix(in srgb,currentColor 8%,transparent));color:inherit;cursor:pointer;opacity:0;transition:opacity .12s ease,background-color .12s ease}`,
      `*:hover>[${ACTION_MARK}="fallback"],*:focus-within>[${ACTION_MARK}="fallback"],[${ACTION_MARK}="fallback"]:hover,[${ACTION_MARK}="fallback"]:focus-visible{opacity:1}`,
      `[${ACTION_MARK}="fallback"]:hover{background:color-mix(in srgb,currentColor 14%,transparent)}`,
      `.${FLOW_CLASS}{position:fixed;inset:0;pointer-events:none;z-index:2147483646}`,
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
  function findNativeActionButton(row) {
    const rowRect = row.getBoundingClientRect();
    const candidates = [...row.querySelectorAll("button")].filter((button) =>
      !button.hasAttribute(ACTION_MARK)
      && !button.hasAttribute("data-interactive-row-button")
      && button.querySelector("svg")
      && !button.textContent.trim()
    );
    if (!candidates.length) return null;
    // 优先取位于条目右半边的原生悬停图标按钮（Pin / Archive / More），避开左侧状态或置顶图标。
    const trailing = candidates.filter((button) => {
      const rect = button.getBoundingClientRect();
      return rect.width > 0 && rect.left >= rowRect.left + rowRect.width * 0.45;
    });
    const pool = trailing.length ? trailing : candidates;
    pool.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
    for (const button of pool) {
      const parent = button.parentElement;
      if (!parent) continue;
      const display = window.getComputedStyle(parent).display;
      if (display === "flex" || display === "inline-flex") return button;
    }
    return pool[0] ?? null;
  }
  // 照抄同行原生动作按钮里实际绘制的 SVG 颜色与透明度，避免原生把浅灰色写在 <svg> 上导致我们的图标偏深。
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
    const refButton = findNativeActionButton(row);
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
        if (!rowAction || !hoveredRow?.isConnected) return;
        const info = describe(hoveredRow);
        if (!info) return;
        try { rowAction.onTrigger?.(info); } catch (error) { report(error); }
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
    const el = event.target?.nodeType === 1 ? event.target : event.target?.parentElement;
    const row = el?.closest?.(`[${ATTR.row}]`) ?? null;
    const id = row ? rowId(row) : null;
    if (!row || !id) return;
    if (hoveredRow === row && hoveredId === id && hoverButton?.isConnected) {
      updateHoverButtonState(hoverButton, id);
      return;
    }
    mountHoverAction(row, id);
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

  // 一次扫描侧栏，标记和快照共用；侧栏条目数 × 标记数的重复查询放在每帧里不划算。
  function applyMarks(all) {
    for (const row of all) {
      const color = marks.get(rowId(row));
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
            const titleEl = row.querySelector("[data-thread-title]");
            const titleGap = titleEl ? titleEl.getBoundingClientRect().left - row.getBoundingClientRect().left : padLeft;
            if (padLeft < 18 && titleGap < 18) row.setAttribute(INSET, "true");
          }
        }
      }
    }
    if (hoveredRow && hoveredId) {
      if (hoveredRow.isConnected) mountHoverAction(hoveredRow, hoveredId);
      else clearHoverAction();
    }
  }

  function snapshot(all) {
    const current = all.find((row) => row.getAttribute(ATTR.active) === "true");
    const byId = new Map();
    for (const row of all) {
      const id = rowId(row);
      if (id && marks.has(id) && !byId.has(id)) byId.set(id, row);
    }
    const parts = [current ? `${rowId(current)}\u0000${titleOf(current)}` : ""];
    for (const id of marks.keys()) {
      const row = byId.get(id);
      parts.push(`${id}\u0000${row ? titleOf(row) : ""}`);
    }
    return parts.join("\u0001");
  }

  function flush() {
    frame = 0;
    if (disposed) return;
    try {
      const all = rows();
      applyMarks(all);
      const next = snapshot(all);
      if (next === signature) return;
      signature = next;
      for (const listener of listeners) {
        try { listener(); } catch (error) { report(error); }
      }
    } catch (error) { report(error); }
  }
  const schedule = () => { if (!frame && !disposed) frame = window.requestAnimationFrame(flush); };
  // Codex 输出回复时正文区会持续变动：只处理会话条目相关的变化——条目属性（已按 attributeFilter 过滤）、
  // 条目内部的变动、新增 / 移除了条目（含整块侧栏被替换）；有侧栏容器时还要求落在侧栏里（或替换了侧栏）。
  const ROW_SELECTOR = `[${ATTR.row}]`;
  const touchesRows = (node) => node?.nodeType === 1 && Boolean(node.matches?.(ROW_SELECTOR) || node.querySelector?.(ROW_SELECTOR));
  const isRowMutation = (record) => {
    if (record.type === "attributes") return true;
    const target = record.target?.nodeType === 1 ? record.target : record.target?.parentElement;
    if (target?.closest?.(ROW_SELECTOR)) return true;
    return record.type === "childList" && ([...record.addedNodes].some(touchesRows) || [...record.removedNodes].some(touchesRows));
  };
  function onMutations(records) {
    const external = records.filter((record) => {
      if (record.target?.hasAttribute?.(ACTION_MARK)) return false;
      if (record.type === "childList" && [...record.addedNodes, ...record.removedNodes].every((node) => node?.hasAttribute?.(ACTION_MARK))) return false;
      return true;
    });
    if (!external.length) return;
    const sidebar = document.getElementById(SIDEBAR_ID);
    if (sidebar && !external.some((record) => sidebar.contains(record.target) || record.target.contains(sidebar))) return;
    if (!external.some(isRowMutation)) return;
    schedule();
  }

  // 只在有订阅、标记或悬停动作时观察侧栏；React 重绘会替换节点，标记在下一帧补回。
  function syncObserver() {
    const needed = !disposed && (listeners.size > 0 || marks.size > 0 || Boolean(rowAction));
    if (needed && !observer) {
      observer = new window.MutationObserver(onMutations);
      observer.observe(document.documentElement, {
        childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: [ATTR.id, ATTR.active, ATTR.title]
      });
      schedule();
    } else if (!needed && observer) {
      observer.disconnect();
      observer = null;
    }
  }

  async function waitFor(find, timeoutMs) {
    const deadline = window.performance.now() + timeoutMs;
    for (;;) {
      const found = find();
      if (found || disposed || window.performance.now() >= deadline) return found ?? null;
      await nextFrame();
    }
  }

  // 依次展开可能藏着该会话的项目、「显示全部」与折叠分区；每步之后重新查找。
  function nextExpansion(projectId) {
    if (projectId) {
      const project = document.querySelector(`[${ATTR.projectRow}][${ATTR.projectId}="${css(projectId)}"][${ATTR.projectCollapsed}="true"]`);
      if (project) return project;
      const list = document.querySelector(`[${ATTR.projectList}="${css(projectId)}"][${ATTR.showAll}="false"]`);
      const toggle = list?.querySelector(`[${ATTR.showAllToggle}]`);
      if (toggle) return toggle;
    }
    const section = document.querySelector(`[${ATTR.section}][${ATTR.sectionCollapsed}="true"]`);
    if (section) return section.querySelector(`[${ATTR.sectionToggle}]`) ?? section;
    if (!projectId) {
      const project = document.querySelector(`[${ATTR.projectRow}][${ATTR.projectCollapsed}="true"]`);
      if (project) return project;
    }
    return document.querySelector(`[${ATTR.showAll}="false"] [${ATTR.showAllToggle}]`);
  }

  async function locate(id, projectId) {
    let row = rowFor(id);
    const tried = new Set();
    for (let attempt = 0; !row && attempt < EXPAND_ATTEMPTS; attempt += 1) {
      const expansion = nextExpansion(projectId);
      if (!expansion || tried.has(expansion)) break;
      tried.add(expansion);
      expansion.click();
      row = await waitFor(() => rowFor(id), 600);
    }
    return row;
  }

  function isVisible(row) {
    const rect = row.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    const container = row.closest(`[${ATTR.scroll}]`)?.getBoundingClientRect()
      ?? { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth };
    return rect.top >= container.top - 1 && rect.bottom <= container.bottom + 1 && rect.left < container.right && rect.right > container.left;
  }

  // 平滑滚动结束（连续两帧位置不变且完整可见）后才开始动画。
  async function scrollIntoView(row) {
    if (!isVisible(row)) row.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" });
    let last = null;
    let stable = 0;
    await waitFor(() => {
      const top = row.getBoundingClientRect().top;
      stable = last !== null && Math.abs(top - last) < 0.5 ? stable + 1 : 0;
      last = top;
      return row.isConnected && isVisible(row) && stable >= 2;
    }, 1200);
  }

  function reducedMotion() {
    try { return window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { return false; }
  }

  // 一股液流沿弧线从看板流向侧栏条目：头粗尾细的形状每帧按贝塞尔曲线算成一个多边形，
  // 不用模糊滤镜（铺满窗口的滤镜每帧都要整屏重算，会明显掉帧）。
  // 液流头部到达条目时返回，调用方此时就打开会话。打开会话时 Codex 主线程会忙上一阵，
  // 所以到达之后的铺开与淡出只用 transform/opacity，交给合成器播放，不随主线程卡住。
  async function flow(from, row, color) {
    const to = row.getBoundingClientRect();
    if (!from?.width || !to.width) return;
    const SVG = "http://www.w3.org/2000/svg";
    const start = { x: from.left + from.width / 2, y: from.top + from.height / 2 };
    const end = { x: to.left + Math.min(28, to.width / 2), y: to.top + to.height / 2 };
    const control = { x: (start.x + end.x) / 2, y: Math.max(16, Math.min(start.y, end.y) - Math.min(140, Math.abs(start.x - end.x) * 0.22)) };
    const radius = Number.parseFloat(window.getComputedStyle(row).borderTopLeftRadius) || 8;
    const DURATION = 200;
    const TAIL = 0.5;
    const HEAD = 15;
    const SAMPLES = 16;
    const at = (t) => {
      const u = 1 - t;
      return { x: u * u * start.x + 2 * u * t * control.x + t * t * end.x, y: u * u * start.y + 2 * u * t * control.y + t * t * end.y };
    };
    const normal = (t) => {
      const dx = 2 * (1 - t) * (control.x - start.x) + 2 * t * (end.x - control.x);
      const dy = 2 * (1 - t) * (control.y - start.y) + 2 * t * (end.y - control.y);
      const length = Math.hypot(dx, dy) || 1;
      return { x: -dy / length, y: dx / length };
    };
    const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
    const layer = document.createElement("div");
    layer.className = FLOW_CLASS;
    layer.setAttribute("aria-hidden", "true");
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("width", "100%");
    svg.setAttribute("height", "100%");
    svg.style.cssText = "position:absolute;inset:0;overflow:visible";
    const body = document.createElementNS(SVG, "path");
    const head = document.createElementNS(SVG, "circle");
    for (const node of [body, head]) node.setAttribute("fill", color);
    svg.append(body, head);
    svg.style.willChange = "opacity";
    // 落点：直接按条目大小铺好，从落点处一个水滴大小缩放展开。
    const pool = document.createElement("div");
    pool.style.cssText = `position:absolute;left:${to.left}px;top:${to.top}px;width:${to.width}px;height:${to.height}px;border-radius:${radius}px;`
      + `background:${color};transform-origin:${end.x - to.left}px ${end.y - to.top}px;transform:scale(0);will-change:transform`;
    layer.append(svg, pool);
    layer.style.opacity = "0.82";
    document.documentElement.append(layer);

    // 尾端从 0 宽渐变到头部宽度，尾长为曲线的一半；到终点后整体淡出、落点铺开。
    function draw(progress) {
      const front = Math.min(1, progress);
      const back = Math.max(0, progress - TAIL);
      const left = [];
      const right = [];
      for (let index = 0; index <= SAMPLES; index += 1) {
        const ratio = index / SAMPLES;
        const t = back + (front - back) * ratio;
        const point = at(t);
        const offset = normal(t);
        const half = (HEAD / 2) * (0.1 + 0.9 * ratio ** 1.5);
        left.push(`${(point.x + offset.x * half).toFixed(1)} ${(point.y + offset.y * half).toFixed(1)}`);
        right.push(`${(point.x - offset.x * half).toFixed(1)} ${(point.y - offset.y * half).toFixed(1)}`);
      }
      body.setAttribute("d", `M ${left.join(" L ")} L ${right.reverse().join(" L ")} Z`);
      const tip = at(front);
      head.setAttribute("cx", tip.x.toFixed(1));
      head.setAttribute("cy", tip.y.toFixed(1));
      head.setAttribute("r", String(HEAD / 2));
    }

    let arrive;
    const arrived = new Promise((resolve) => { arrive = resolve; });
    const began = window.performance.now();
    function land() {
      const drop = Math.min(1, 22 / to.width);
      pool.animate([{ transform: `scale(${drop},${Math.min(1, 22 / to.height)})` }, { transform: "scale(1)" }],
        { duration: 220, easing: "cubic-bezier(.3,0,.2,1)", fill: "both" });
      svg.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: "ease-out", fill: "both" });
      layer.animate([{ opacity: 0.82 }, { opacity: 0.82, offset: 0.3 }, { opacity: 0 }], { duration: 360, easing: "ease-out", fill: "both" })
        .finished.catch(() => {}).finally(() => layer.remove());
      // 等两帧让合成器接手这些动画，再交还调用方去打开会话。
      window.requestAnimationFrame(() => window.requestAnimationFrame(arrive));
    }
    const step = (now) => {
      if (disposed || !layer.isConnected) { arrive(); return; }
      const elapsed = Math.min(1, (now - began) / DURATION);
      const progress = ease(elapsed);
      draw(progress);
      if (progress >= 1) land();
      else window.requestAnimationFrame(step);
    };
    draw(0);
    window.requestAnimationFrame(step);
    await arrived;
  }

  function land(row) {
    row.removeAttribute(LANDING);
    // 强制回流后再加属性，连续点击同一条目时动画能重新播放。
    void row.offsetWidth;
    row.setAttribute(LANDING, "");
    window.setTimeout(() => row.removeAttribute(LANDING), 800);
  }

  function activate(row) {
    if (row.getAttribute(ATTR.active) === "true") return;
    (row.querySelector("a[href], [data-interactive-row-link]") ?? row).click();
  }

  return Object.freeze({
    colors: COLORS,
    current() {
      const row = rows().find((item) => item.getAttribute(ATTR.active) === "true");
      return row ? describe(row) : null;
    },
    has(id) { return Boolean(rowFor(id)); },
    title(id) {
      const row = rowFor(id);
      return row ? titleOf(row) : null;
    },
    // 项目在侧栏上显示的名字；projectId 在 Codex 里是不透明 id，不适合直接展示。
    projectLabel(projectId) {
      if (!projectId) return null;
      const row = document.querySelector(`[${ATTR.projectRow}][${ATTR.projectId}="${css(projectId)}"]`);
      return row?.getAttribute(ATTR.projectLabel)?.trim() || null;
    },
    subscribe(listener) {
      if (disposed || typeof listener !== "function") return () => {};
      listeners.add(listener);
      syncObserver();
      return () => { listeners.delete(listener); syncObserver(); };
    },
    // entries: [{ id, color }]，color 为 COLORS 下标；整体替换上一次的标记。
    setMarks(entries = []) {
      if (disposed) return;
      marks.clear();
      for (const { id, color } of entries) {
        if (THREAD_ID.test(id ?? "") && Number.isInteger(color) && color >= 0 && color < COLORS.length) marks.set(id, color);
      }
      if (marks.size) ensureStyle();
      applyMarks(rows());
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
    async reveal(id, { source, projectId } = {}) {
      if (disposed || !THREAD_ID.test(id ?? "")) return { ok: false, reason: "invalid" };
      // 展开项目会改动侧栏，看板可能随之重绘、替换掉起点节点；先记下起点位置备用。
      const origin = source?.getBoundingClientRect();
      try {
        let row = await locate(id, projectId);
        if (!row || disposed) return { ok: false, reason: "not-found" };
        await scrollIntoView(row);
        // 展开后 React 可能再重绘一次条目，换成当前节点。
        if (!row.isConnected) row = rowFor(id);
        if (!row || disposed) return { ok: false, reason: "detached" };
        const color = COLORS[marks.get(id)];
        const from = source?.isConnected ? source.getBoundingClientRect() : origin;
        if (from && color && !reducedMotion()) await flow(from, row, color);
        if (!row.isConnected || disposed) return { ok: false, reason: "detached" };
        land(row);
        activate(row);
        return { ok: true };
      } catch (error) {
        report(error);
        return { ok: false, reason: "error" };
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (frame) window.cancelAnimationFrame(frame);
      observer?.disconnect();
      observer = null;
      listeners.clear();
      marks.clear();
      rowAction = null;
      syncHoverListeners();
      for (const row of document.querySelectorAll(`[${MARK}], [${INSET}], [${LANDING}]`)) {
        row.removeAttribute(MARK);
        row.removeAttribute(INSET);
        row.removeAttribute(LANDING);
      }
      for (const node of document.querySelectorAll(`[${ACTION_MARK}]`)) node.remove();
      for (const node of document.querySelectorAll(`.${FLOW_CLASS}`)) node.remove();
      document.getElementById(STYLE_ID)?.remove();
    }
  });
}
