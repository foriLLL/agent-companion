import { isSafeSessionId } from "../../core/host-contract.mjs";

/**
 * T3 Code 渲染侧会话定位与侧栏标记适配器：
 * - 真实 T3 侧栏 DOM 结构为 `<li data-thread-item="${envId}:${threadId}"><div role="button" data-sidebar-row="${envId}:${threadId}">`；
 *   项目分组行、草稿行、`settled:more`、`<projectKey>:more` 也带 `data-sidebar-row`，只识别 `li[data-thread-item]` 且排除 `:more`；
 * - 按第一个 `:` 拆分 `envId` 与 `threadId`（兼容 `thread:delegated-task:...` 等自身含 `:` 的长 ID）；
 * - 会话身份全链路用环境复合键 `${envId}:${threadId}`：路由、侧栏索引、悬停动作、颜色标记与 RPC 都带环境，
 *   只有后台确认属于本机环境时才归一为裸线程 id（后台把本机复合键列为别名，看板两种写法都认）。
 *   远端环境的同名线程因此绝不会被当成本机线程读取；没有环境信息的裸 id 只匹配同样没有环境的侧栏行；
 * - 路由自动识别两种形态（不写死）：
 *   · hash 路由（当前 T3 用 TanStack hash history）：当前会话在 `location.hash` 里，形如 `#/${envId}/${threadId}`，
 *     pathname 里的 `/threads/<env>/<thread>` 是启动时留下的旧会话、不会再变，此时一律以 hash 为准；
 *   · pathname 路由（旧版 T3）：`/threads/${envId}/${threadId}`；
 *   hash 以 `#/` 开头即判为 hash 路由；hash 为空时再看宿主 TanStack history 的 `createHref` 是否生成 `#/` 链接。
 * - 跳转只用会话自己的环境（绝不从当前页面或最近见过的行猜环境）：
 *   · hash 路由：设置 `location.hash = "#/<env>/<thread>"`（与 T3 自己的会话链接同形，宿主 hash history 监听 popstate 后完成切换），
 *     随后确认侧栏当前行确实切到目标；没切过去（设置失败、路由没响应）就点击目标侧栏行兜底；
 *   · pathname 路由（旧版兼容）：TanStack `history.pushState({ __TSR_index, key, __TSR_key })` + `popstate`，失败兜底点击侧栏行；
 * - 支持侧栏任务色条标记、落点脉冲与避让 T3 原生行按钮（Snooze / Settle / Wake / Un-settle）的悬停「加入/移出看板」按钮。
 */
export function createT3CodeThreads({ document, onError } = {}) {
  const window = document.defaultView;
  const COLORS = Object.freeze(["#3fb37f", "#3b8ff0", "#f08a36", "#ee6b8f", "#a07ae8", "#1fb0bc", "#e6b422", "#3f3ca8"]);
  const ROUTE_WITH_ENV = /^\/threads\/([^/?#]+)\/([^/?#]+)(?:[/?#]|$)/;
  const ROUTE_SINGLE = /^\/threads\/([^/?#]+)(?:[/?#]|$)/;
  // T3 当前路由表里的会话路由是 `/$environmentId/$threadId`；同样两段的静态路由（设置页、草稿、项目、关联线程等）
  // 优先级高于它，第一段命中这些保留字时不是会话。
  const ROUTE_ENV_THREAD = /^\/([^/?#]+)\/([^/?#]+)\/?(?:[?#]|$)/;
  const RESERVED_SEGMENTS = new Set([
    "threads", "settings", "draft", "projects", "linked", "issues", "pull-requests", "workflows", "usage",
    "welcome", "pair", "new", "connect", "connect-agent", "approve-agent", "guest", "_chat"
  ]);
  // hash 导航后等宿主路由把侧栏当前行切到目标的最长时间；真机一般几十毫秒。
  const NAV_CONFIRM_MS = 1200;
  const NAV_POLL_MS = 40;
  const MARK = "data-agent-companion-task";
  const INSET = "data-agent-companion-task-inset";
  const LANDING = "data-agent-companion-task-landing";
  const ACTION_MARK = "data-agent-companion-row-action";
  const STYLE_ID = "agent-companion-thread-marks";
  const ICON_ADD = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.25" y="2.5" width="4.5" height="11" rx="1.2"/><rect x="9.25" y="2.5" width="4.5" height="5.2" rx="1.2"/><path d="M11.5 10.2v3.3M9.85 11.85h3.3"/></svg>';
  const ICON_ACTIVE = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.25" y="2.5" width="4.5" height="11" rx="1.2"/><rect x="9.25" y="2.5" width="4.5" height="5.2" rx="1.2"/><path d="m9.55 11.9 1.35 1.35 2.75-2.85"/></svg>';

  const listeners = new Set();
  const marks = new Map();
  let rowAction = null;
  let hoveredRow = null;
  let hoveredId = null;
  let hoveredProjectId = null;
  let hoverButton = null;
  let hoverListenersBound = false;
  let observer = null;
  let frame = 0;
  let styled = false;
  let disposed = false;
  let timer = 0;
  // 见过一次 hash 路由就记住：宿主是 hash history，之后 hash 临时为空也不退回 pathname 导航。
  let hashRouting = false;

  function safeDecode(segment) {
    try { return decodeURIComponent(segment); } catch { return segment; }
  }

  /**
   * 读当前路由：`#/...` 开头的 hash 才是 hash 路由（`#assistant-citation=...` 这类页内锚点不是）；
   * hash 路由下 pathname 是过期的旧会话，绝不参与判断。返回的 key 同时编码模式，用于变化检测与标题归属。
   */
  function readRoute() {
    const hash = String(window?.location?.hash ?? "");
    if (hash.startsWith("#/")) {
      hashRouting = true;
      const path = hash.slice(1);
      return { mode: "hash", path, key: `#${path}` };
    }
    const path = String(window?.location?.pathname ?? "");
    return { mode: "path", path, key: path };
  }

  let lastRoute = readRoute();
  let lastRawTitle = String(document.title ?? "");
  let titleOwnerRoute = lastRoute.key;
  let notifiedKey = `${lastRoute.key}\u0000${lastRawTitle}`;

  const ENV_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
  // 环境 + 线程 → 看板用的会话键：有环境时一律是复合键，没有环境时才是裸线程 id。
  const keyOf = (envId, threadId) => (envId ? `${envId}:${threadId}` : threadId);

  function identity(envId, threadId) {
    if (!isSafeSessionId(threadId)) return null;
    if (envId !== null && !ENV_ID.test(envId)) return null;
    const id = keyOf(envId, threadId);
    return isSafeSessionId(id) ? { envId, threadId, id } : null;
  }

  function parseThreadRoute(pathname, mode = "path") {
    const raw = String(pathname ?? "");
    const withEnv = ROUTE_WITH_ENV.exec(raw);
    if (withEnv) {
      const found = identity(safeDecode(withEnv[1]), safeDecode(withEnv[2]));
      if (found) return found;
    }
    const single = ROUTE_SINGLE.exec(raw);
    if (single) return identity(null, safeDecode(single[1]));
    // 两段式 `/<env>/<thread>` 只在 hash 路由里认：pathname 可能是 file:// 等真实路径。
    const envThread = mode === "hash" ? ROUTE_ENV_THREAD.exec(raw) : null;
    if (envThread && !RESERVED_SEGMENTS.has(safeDecode(envThread[1]).toLowerCase())) {
      return identity(safeDecode(envThread[1]), safeDecode(envThread[2]));
    }
    return null;
  }

  // hash 为空时（例如冷启动还没导航过）判断宿主是不是 hash history：TanStack history 的 createHref 在 hash 模式下生成 `#/...`。
  function usesHashRouting() {
    if (readRoute().mode === "hash" || hashRouting) return true;
    try {
      const href = window?.__TSR_ROUTER__?.history?.createHref?.("/");
      if (typeof href === "string" && href.includes("#/")) {
        hashRouting = true;
        return true;
      }
    } catch {}
    return false;
  }

  /**
   * 拆解 T3 复合键 `${environmentId}:${threadId}`：
   * 显式过滤 `:more` 结尾；仅按第一个 `:` 切分，保留 `thread:delegated-task:...` 等自身含 `:` 的完整线程 ID。
   */
  function parseCompositeKey(raw) {
    if (typeof raw !== "string") return null;
    const value = raw.trim();
    if (!value || value.endsWith(":more")) return null;
    const colon = value.indexOf(":");
    if (colon > 0) return identity(value.slice(0, colon), value.slice(colon + 1));
    return identity(null, value);
  }

  function extractRowInfo(node) {
    if (!node || typeof node.getAttribute !== "function") return null;
    const item = node.tagName === "LI" && node.hasAttribute?.("data-thread-item")
      ? node
      : node.closest?.("li[data-thread-item]") ?? null;
    if (!item) return null;
    const rawItem = item.getAttribute("data-thread-item") ?? "";
    if (!rawItem || rawItem.endsWith(":more")) return null;

    const row = (node !== item && node.hasAttribute?.("data-sidebar-row") ? node : null)
      ?? item.querySelector?.("[data-sidebar-row]")
      ?? item;
    const rawRow = row !== item ? (row.getAttribute("data-sidebar-row") ?? "") : "";
    if (rawRow.endsWith(":more")) return null;

    const parsed = parseCompositeKey(rawItem) ?? (rawRow ? parseCompositeKey(rawRow) : null);
    if (!parsed) return null;
    const { envId, threadId, id } = parsed;

    const projectId = row.getAttribute("data-project-id")
      || item.getAttribute("data-project-id")
      || row.closest?.("[data-project-id]")?.getAttribute?.("data-project-id")
      || null;
    return { item, row, id, envId, threadId, projectId };
  }

  function rows() {
    if (typeof document.querySelectorAll !== "function") return [];
    const found = [];
    const seen = new Set();
    for (const item of document.querySelectorAll("li[data-thread-item]")) {
      const info = extractRowInfo(item);
      if (!info || seen.has(info.row)) continue;
      seen.add(info.row);
      found.push(info);
    }
    return found;
  }

  // 侧栏索引：会话键 → 侧栏行、项目 id / 工作区路径 → 项目名。一次同步调用（例如看板一次渲染里对每个任务的
  // has / title / projectLabel）共用同一次侧栏扫描，不再对每个任务重复扫描；下一个微任务作废，DOM 变化后自然重建。
  let sidebarCache = null;
  function sidebarIndex() {
    if (!sidebarCache) {
      const threadsByKey = new Map();
      for (const entry of rows()) if (!threadsByKey.has(entry.id)) threadsByKey.set(entry.id, entry);
      const projects = new Map();
      if (typeof document.querySelectorAll === "function") {
        for (const node of document.querySelectorAll("[data-project-id], [data-workspace-root]")) {
          const label = node.getAttribute("data-project-label") || node.getAttribute("aria-label") || node.textContent?.trim();
          if (!label) continue;
          for (const key of [node.getAttribute("data-project-id"), node.getAttribute("data-workspace-root")]) {
            if (key && !projects.has(key)) projects.set(key, label.slice(0, 120));
          }
        }
      }
      sidebarCache = { threads: threadsByKey, projects };
      queueMicrotask(() => { sidebarCache = null; });
    }
    return sidebarCache;
  }
  const rowIndex = () => sidebarIndex().threads;

  function rowEntryFor(target) {
    const el = target?.nodeType === 1 ? target : target?.parentElement;
    if (!el) return null;
    const item = el.closest?.("li[data-thread-item]");
    if (!item) return null;
    return extractRowInfo(item);
  }

  function rowTitleOf(row) {
    if (!row) return null;
    const truncate = row.querySelector?.('[data-thread-title], [class*="truncate"]')?.textContent?.trim();
    if (truncate) return truncate.slice(0, 200);
    const aria = row.getAttribute?.("aria-label")?.trim();
    if (aria) return aria.slice(0, 200);
    const clone = row.cloneNode?.(true);
    if (!clone) return row.textContent?.replace(/\s+/g, " ").trim().slice(0, 200) || null;
    for (const node of clone.querySelectorAll?.(`[${ACTION_MARK}], button`) ?? []) node.remove();
    return clone.textContent?.replace(/\s+/g, " ").trim().slice(0, 200) || null;
  }

  function syncRoute() {
    const route = readRoute();
    const raw = String(document.title ?? "");
    if (raw !== lastRawTitle) {
      lastRawTitle = raw;
      titleOwnerRoute = route.key;
    }
    lastRoute = route;
  }

  function activeSidebarEntry() {
    if (typeof document.querySelector !== "function") return null;
    const active = document.querySelector('li[data-thread-item] [data-sidebar-row][aria-current="page"], li[data-thread-item][aria-current="page"]');
    return active ? extractRowInfo(active) : null;
  }

  function currentId() {
    syncRoute();
    const fromRoute = parseThreadRoute(lastRoute.path, lastRoute.mode);
    if (fromRoute?.id) return fromRoute.id;
    return activeSidebarEntry()?.id ?? null;
  }

  function currentTitle() {
    syncRoute();
    const active = activeSidebarEntry();
    const fromRow = active ? rowTitleOf(active.row) : null;
    if (fromRow) return fromRow;
    if (titleOwnerRoute !== lastRoute.key) return null;
    const stripped = lastRawTitle.replace(/\s*[-·—]\s*T3 Code(?:\s*\(Nightly\))?\s*$/i, "").trim();
    return stripped && !/^T3 Code(?:\s*\(Nightly\))?$/i.test(stripped) ? stripped.slice(0, 200) : null;
  }

  function ensureStyle() {
    styled = true;
    if (document.getElementById?.(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    const leftGlow = "linear-gradient(90deg,color-mix(in srgb,var(--agent-companion-task) var(--agent-companion-glow-1),transparent) 0%,color-mix(in srgb,var(--agent-companion-task) var(--agent-companion-glow-2),transparent) 28%,transparent 56%)";
    style.textContent = [
      "@property --agent-companion-tint{syntax:'<color>';inherits:false;initial-value:transparent}",
      ...COLORS.map((color, index) => `[${MARK}="${index}"]{--agent-companion-task:${color}}`),
      `[${MARK}]{--agent-companion-glow-1:14%;--agent-companion-glow-2:5%;position:relative;background-image:${leftGlow}!important}`,
      `:is(html.dark,[data-theme="dark"]) [${MARK}]{--agent-companion-glow-1:19%;--agent-companion-glow-2:7%}`,
      `@media (prefers-color-scheme:dark){:root:not(.light):not([data-theme="light"]) [${MARK}]{--agent-companion-glow-1:19%;--agent-companion-glow-2:7%}}`,
      `[${MARK}]::after{content:"";position:absolute;left:5px;top:50%;width:3px;height:16px;border-radius:999px;transform:translateY(-50%);pointer-events:none;z-index:2;background:var(--agent-companion-task);opacity:.82;transition:opacity .15s ease,height .15s ease}`,
      `[${MARK}]:hover::after,[${MARK}][aria-current="page"]::after,[${MARK}][data-active="true"]::after{opacity:1;height:19px}`,
      `[${MARK}][${INSET}="true"]{padding-left:18px!important}`,
      `[${MARK}][${INSET}="true"]::after{left:5px}`,
      `[${MARK}][${LANDING}]{background-image:linear-gradient(var(--agent-companion-tint),var(--agent-companion-tint)),${leftGlow}!important;animation:agent-companion-task-land .7s ease-out}`,
      "@keyframes agent-companion-task-land{0%{--agent-companion-tint:color-mix(in srgb,var(--agent-companion-task) 26%,transparent)}100%{--agent-companion-tint:transparent}}",
      `[${ACTION_MARK}]{flex:none;pointer-events:auto!important;color:var(--muted-foreground,currentColor)}`,
      `[${ACTION_MARK}]:hover{color:var(--foreground,currentColor)}`,
      `[${ACTION_MARK}][data-active="true"]{color:var(--agent-companion-task,currentColor)}`,
      `[${ACTION_MARK}="native"]{display:inline-flex;align-items:center;justify-content:center;padding:0 5px;border:0;border-radius:6px;background:transparent;cursor:pointer}`,
      `[${ACTION_MARK}="fallback"]{position:absolute;right:var(--agent-companion-action-right,6px);top:var(--agent-companion-action-top,50%);transform:var(--agent-companion-action-transform,translateY(-50%));z-index:10;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:var(--sidebar-accent,color-mix(in srgb,currentColor 8%,transparent));color:inherit;cursor:pointer;opacity:0;transition:opacity .12s ease,background-color .12s ease}`,
      `*:hover>[${ACTION_MARK}="fallback"],*:focus-within>[${ACTION_MARK}="fallback"],[${ACTION_MARK}="fallback"]:hover,[${ACTION_MARK}="fallback"]:focus-visible{opacity:1}`,
      `[${ACTION_MARK}="fallback"]:hover{background:color-mix(in srgb,currentColor 14%,transparent)}`,
      `@media (prefers-reduced-motion:reduce){[${MARK}]::after,[${ACTION_MARK}="fallback"]{transition:none}[${MARK}][${LANDING}]{animation:none}}`
    ].join("\n");
    (document.head ?? document.documentElement)?.append(style);
  }

  function clearHoverAction() {
    hoverButton?.remove();
    hoverButton = null;
    hoveredRow = null;
    hoveredId = null;
    hoveredProjectId = null;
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
    const iconKey = active ? "active" : "add";
    if (button.dataset.icon !== iconKey) {
      button.dataset.icon = iconKey;
      button.innerHTML = active ? ICON_ACTIVE : ICON_ADD;
    }
  }

  /**
   * 适配 T3 真实侧栏行原生悬停按钮（Snooze / Settle / Discard / Wake / Un-settle）：
   * - 若原生按钮位于 flex 动作容器内且按钮本身非 absolute，插在第一个原生按钮左侧（mode: "native"）；
   * - 若原生按钮是单颗 absolute 定位（如 Wake / Un-settle）或无容器，在 fallback 模式下计算右侧留白避开原生按钮。
   */
  function findNativeActionAnchor(row) {
    const explicitBox = row.querySelector?.('[data-sidebar-row-actions], [data-slot="row-actions"]') ?? null;
    if (explicitBox) {
      const refButton = [...explicitBox.querySelectorAll("button")].find((btn) => !btn.hasAttribute(ACTION_MARK)) ?? null;
      if (refButton) return { mode: "native", refButton, nativeButtons: [refButton] };
    }
    const nativeButtons = [...(row.querySelectorAll?.("button") ?? [])].filter((btn) => !btn.hasAttribute(ACTION_MARK));
    if (!nativeButtons.length) return { mode: "fallback", refButton: null, nativeButtons };

    for (const btn of nativeButtons) {
      const parent = btn.parentElement;
      if (!parent || parent === row) continue;
      const parentStyle = window?.getComputedStyle?.(parent);
      const btnStyle = window?.getComputedStyle?.(btn);
      const parentIsFlex = parentStyle?.display === "flex" || parentStyle?.display === "inline-flex";
      const btnIsAbsolute = btnStyle?.position === "absolute" || btnStyle?.position === "fixed";
      // T3 活跃行把 Snooze / Settle 放在同一个 `absolute right-0 flex items-stretch` <span> 里，
      // 里面的按钮本身是静态流；插在第一个原生按钮之前可自然并排且同步显隐。
      if (parentIsFlex && !btnIsAbsolute) {
        const siblings = [...parent.children].filter((child) => !child.hasAttribute?.(ACTION_MARK));
        const looksLikeActionGroup = siblings.every((child) => child.tagName === "BUTTON" || Boolean(child.querySelector?.("button")));
        if (looksLikeActionGroup) {
          return { mode: "native", refButton: btn, nativeButtons };
        }
      }
    }
    return { mode: "fallback", refButton: null, nativeButtons };
  }

  function computeFallbackPosition(row, nativeButtons) {
    const rowRect = row.getBoundingClientRect?.();
    let rightOffset = 6;
    if (nativeButtons.length > 0) {
      let minLeft = Infinity;
      for (const btn of nativeButtons) {
        const rect = btn.getBoundingClientRect?.();
        if (rect && rect.width > 0 && rowRect && rect.left >= rowRect.left + rowRect.width * 0.4) {
          if (rect.left < minLeft) minLeft = rect.left;
        }
      }
      if (Number.isFinite(minLeft) && rowRect && rowRect.right > minLeft) {
        rightOffset = Math.max(6, Math.round(rowRect.right - minLeft) + 4);
      } else {
        rightOffset = Math.max(34, nativeButtons.length * 26 + 8);
      }
    }
    const isCardRow = row.getAttribute?.("data-testid") === "sidebar-row-card"
      || (rowRect && rowRect.height > 44);
    return {
      right: `${rightOffset}px`,
      top: isCardRow ? "6px" : "50%",
      transform: isCardRow ? "none" : "translateY(-50%)"
    };
  }

  function mountHoverAction(entry) {
    if (!rowAction || !entry?.row?.isConnected) return;
    const { row, id, projectId } = entry;
    const { mode, refButton, nativeButtons } = findNativeActionAnchor(row);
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
          // hoveredId 是带环境的会话键：后台确认是本机环境才归一，远端线程不会被当成本机同名线程加入。
          rowAction.onTrigger?.({
            id: hoveredId,
            title: rowTitleOf(hoveredRow),
            projectId: hoveredRow.getAttribute?.("data-project-id") || hoveredProjectId || null
          });
        } catch (error) { try { onError?.(error); } catch {} }
      });
      hoverButton = button;
    }
    button.setAttribute(ACTION_MARK, mode);
    if (mode === "native" && refButton) {
      button.className = refButton.className;
      button.style.removeProperty("--agent-companion-action-right");
      button.style.removeProperty("--agent-companion-action-top");
      button.style.removeProperty("--agent-companion-action-transform");
      if (button.parentElement !== refButton.parentElement || button.nextElementSibling !== refButton) {
        refButton.before(button);
      }
    } else {
      button.className = "";
      const pos = computeFallbackPosition(row, nativeButtons);
      button.style.setProperty("--agent-companion-action-right", pos.right);
      button.style.setProperty("--agent-companion-action-top", pos.top);
      button.style.setProperty("--agent-companion-action-transform", pos.transform);
      if (button.parentElement !== row) row.append(button);
    }
    hoveredRow = row;
    hoveredId = id;
    hoveredProjectId = projectId;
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
    mountHoverAction(entry);
  };

  const onPointerOut = (event) => {
    if (!hoveredRow) return;
    const related = event.relatedTarget;
    if (related && hoveredRow.contains?.(related)) return;
    clearHoverAction();
  };

  function syncHoverListeners() {
    const needed = !disposed && Boolean(rowAction);
    if (needed && !hoverListenersBound) {
      hoverListenersBound = true;
      document.addEventListener?.("pointerover", onPointerOver, true);
      document.addEventListener?.("pointerout", onPointerOut, true);
      document.addEventListener?.("focusin", onPointerOver, true);
    } else if (!needed && hoverListenersBound) {
      hoverListenersBound = false;
      document.removeEventListener?.("pointerover", onPointerOver, true);
      document.removeEventListener?.("pointerout", onPointerOut, true);
      document.removeEventListener?.("focusin", onPointerOver, true);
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
              const padLeft = Number.parseFloat(window?.getComputedStyle?.(row)?.paddingLeft) || 0;
              if (padLeft < 18) row.setAttribute(INSET, "true");
            }
          }
        }
      }
      if (hoveredRow && hoveredId) {
        if (hoveredRow.isConnected) {
          const entry = extractRowInfo(hoveredRow);
          if (entry) mountHoverAction(entry);
        } else {
          clearHoverAction();
        }
      }
    } catch (error) { try { onError?.(error); } catch {} }
  }

  const scheduleMarks = () => {
    if (frame || disposed) return;
    if (typeof window?.requestAnimationFrame === "function") frame = window.requestAnimationFrame(applyMarks);
    else applyMarks();
  };

  function syncObserver() {
    const needed = !disposed && (marks.size > 0 || Boolean(rowAction));
    if (needed && !observer && typeof window?.MutationObserver === "function" && document.documentElement) {
      observer = new window.MutationObserver((records) => {
        const sidebar = document.querySelector?.('[data-slot="sidebar"]') ?? null;
        if (records.some((record) => {
          if (record.target?.hasAttribute?.(ACTION_MARK)) return false;
          if (record.type === "childList" && [...record.addedNodes, ...record.removedNodes].every((node) => node?.hasAttribute?.(ACTION_MARK))) return false;
          if (sidebar && !sidebar.contains(record.target) && !record.target.contains?.(sidebar)) return false;
          return record.type === "attributes" || record.addedNodes.length || record.removedNodes.length;
        })) scheduleMarks();
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-sidebar-row", "data-thread-item", "aria-current"]
      });
    } else if (!needed && observer) {
      observer.disconnect();
      observer = null;
    }
  }

  function land(id) {
    const entry = rowIndex().get(id);
    if (!entry || !entry.row.hasAttribute(MARK)) return;
    entry.row.removeAttribute(LANDING);
    void entry.row.offsetWidth;
    entry.row.setAttribute(LANDING, "");
    window?.setTimeout?.(() => entry.row.removeAttribute(LANDING), 800);
  }

  const notify = () => {
    for (const listener of [...listeners]) {
      try { listener(); } catch (error) { try { onError?.(error); } catch {} }
    }
  };

  const check = () => {
    syncRoute();
    const active = activeSidebarEntry()?.id ?? "";
    const key = `${lastRoute.key}\u0000${lastRawTitle}\u0000${active}`;
    if (key === notifiedKey) return;
    notifiedKey = key;
    notify();
  };

  const syncWatch = () => {
    if (!disposed && listeners.size && !timer) {
      timer = window?.setInterval?.(check, 400) ?? 0;
      window?.addEventListener?.("popstate", check);
      window?.addEventListener?.("hashchange", check);
    } else if ((disposed || !listeners.size) && timer) {
      window?.clearInterval?.(timer);
      timer = 0;
      window?.removeEventListener?.("popstate", check);
      window?.removeEventListener?.("hashchange", check);
    }
  };

  // T3 自己的会话链接同形：`#/<env>/<thread>`，两段都 encodeURIComponent（线程 id 自身可能含 `:`、`%`）。
  const hashFor = (target) => `#/${encodeURIComponent(target.envId)}/${encodeURIComponent(target.threadId)}`;

  // 用全局 setTimeout：浏览器里它就是页面自己的定时器；单测里 window 替身的 setTimeout 往往是不会触发的桩。
  const delay = (ms) => new Promise((resolve) => globalThis.setTimeout(resolve, ms));

  // 宿主路由把侧栏当前行（aria-current="page"）切到目标即视为切换成功。
  async function confirmActive(key) {
    const deadline = Date.now() + NAV_CONFIRM_MS;
    for (;;) {
      if (disposed) return false;
      if (activeSidebarEntry()?.id === key) return true;
      if (Date.now() >= deadline) return false;
      await delay(NAV_POLL_MS);
    }
  }

  /**
   * hash 路由导航：设置 location.hash，宿主 hash history 收到 popstate / hashchange 后自己完成路由切换，
   * 不伪造 TanStack 的 history state，也不碰 pathname。返回 hash 是否已落到目标（同步可知）。
   */
  function navigateHash(target) {
    window.location.hash = hashFor(target);
    const route = readRoute();
    return route.mode === "hash" && parseThreadRoute(route.path, "hash")?.id === target.id;
  }

  function navigateHistory(targetPath) {
    syncRoute();
    const state = window.history.state ?? {};
    const index = (Number.isInteger(state.__TSR_index) ? state.__TSR_index : 0) + 1;
    const key = Math.random().toString(36).slice(2, 10);
    window.history.pushState({ __TSR_index: index, key, __TSR_key: key }, "", targetPath);
    window.dispatchEvent(new window.PopStateEvent("popstate", { state: window.history.state }));
  }

  return Object.freeze({
    colors: COLORS,
    titleFallback: true,
    current() {
      const id = currentId();
      if (!id) return null;
      const active = activeSidebarEntry();
      return { id, title: currentTitle(), projectId: active?.projectId ?? null };
    },
    has(id) {
      if (!isSafeSessionId(id)) return false;
      if (currentId() === id) return true;
      return rowIndex().has(id);
    },
    title(id) {
      if (!isSafeSessionId(id)) return null;
      const entry = rowIndex().get(id);
      if (entry) {
        const label = rowTitleOf(entry.row);
        if (label) return label;
      }
      return id === currentId() ? currentTitle() : null;
    },
    projectLabel(projectId) {
      if (typeof projectId !== "string" || !projectId) return null;
      return sidebarIndex().projects.get(projectId) ?? null;
    },
    subscribe(listener) {
      if (disposed || typeof listener !== "function") return () => {};
      listeners.add(listener);
      syncWatch();
      return () => { listeners.delete(listener); syncWatch(); };
    },
    setMarks(entries = []) {
      if (disposed) return;
      marks.clear();
      for (const { id, color } of entries) {
        if (isSafeSessionId(id) && Number.isInteger(color) && color >= 0 && color < COLORS.length) marks.set(id, color);
      }
      if (marks.size) ensureStyle();
      applyMarks();
      syncObserver();
    },
    setRowAction(action = null) {
      if (disposed) return;
      rowAction = action && typeof action.onTrigger === "function" ? action : null;
      if (rowAction) ensureStyle();
      syncHoverListeners();
      syncObserver();
      if (rowAction && hoveredRow?.isConnected && hoveredId) updateHoverButtonState(hoverButton, hoveredId);
    },
    /**
     * 跳到会话。aliases 是看板条目里后台确认过的同一线程的其它写法（本机环境的复合键 `${envId}:${threadId}`）：
     * 裸线程 id 自己没有环境时，只从这些别名里取同一线程的环境来导航——侧栏折叠、目标行没渲染时照样无刷新跳转，
     * 不退化为 missing；绝不从当前页面或其它行猜环境。
     */
    async reveal(id, { aliases = [] } = {}) {
      if (disposed || !isSafeSessionId(id)) return { ok: false, reason: "invalid" };
      let target = parseCompositeKey(id);
      if (!target) return { ok: false, reason: "invalid" };
      if (!target.envId && Array.isArray(aliases)) {
        for (const alias of aliases) {
          if (alias === id || !isSafeSessionId(alias)) continue;
          const parsed = parseCompositeKey(alias);
          if (parsed?.envId && parsed.threadId === target.threadId) { target = parsed; break; }
        }
      }
      const key = target.id;
      const rowFor = () => rowIndex().get(key) ?? rowIndex().get(id) ?? null;
      try {
        const here = currentId();
        if (here !== key && target.envId && usesHashRouting()) {
          // hash 路由：设 hash → 确认侧栏当前行切到目标；设置失败或路由没响应就点目标侧栏行兜底。
          // 目标行没渲染（侧栏折叠）时无从确认，hash 已落到目标就算成功。
          let landed = false;
          let navError = null;
          try { landed = navigateHash(target); } catch (error) { navError = error; }
          const confirmed = landed && rowFor() ? await confirmActive(key) : landed;
          if (disposed) return { ok: false, reason: "invalid" };
          if (!confirmed) {
            const entry = rowFor();
            if (!entry?.row) {
              if (navError) { try { onError?.(navError); } catch {} }
              return { ok: false, reason: "error" };
            }
            entry.row.click?.();
          }
        } else if (here !== key) {
          const entry = rowFor();
          // 只用会话键自己带的环境：裸线程 id 没有环境信息，只能点同样没有环境的那一行，绝不从当前页面或其它行猜环境。
          const targetPath = target.envId
            ? `/threads/${encodeURIComponent(target.envId)}/${encodeURIComponent(target.threadId)}`
            : null;
          if (targetPath && typeof window?.history?.pushState === "function" && typeof window?.PopStateEvent === "function") {
            navigateHistory(targetPath);
          } else if (entry?.row) {
            entry.row.click?.();
          } else {
            return { ok: false, reason: "missing" };
          }
        }
        check();
        const landing = marks.has(key) ? key : marks.has(id) ? id : null;
        if (landing) { try { land(landing); } catch (error) { try { onError?.(error); } catch {} } }
        return { ok: true };
      } catch (error) {
        // history 导航失败时兜底点击侧栏行（点击行容器本身，避免误触行内 Settle/Snooze 按钮）
        const entry = rowIndex().get(key) ?? rowIndex().get(id);
        if (entry?.row) {
          try {
            entry.row.click?.();
            check();
            return { ok: true };
          } catch {}
        }
        try { onError?.(error); } catch {}
        return { ok: false, reason: "error" };
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      syncWatch();
      if (frame) window?.cancelAnimationFrame?.(frame);
      marks.clear();
      rowAction = null;
      syncHoverListeners();
      syncObserver();
      if (!styled) return;
      for (const row of document.querySelectorAll?.(`[${MARK}], [${INSET}], [${LANDING}]`) ?? []) {
        row.removeAttribute(MARK);
        row.removeAttribute(INSET);
        row.removeAttribute(LANDING);
      }
      for (const node of document.querySelectorAll?.(`[${ACTION_MARK}]`) ?? []) node.remove();
      document.getElementById?.(STYLE_ID)?.remove();
    }
  });
}
