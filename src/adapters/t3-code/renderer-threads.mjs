import { isSafeSessionId } from "../../core/host-contract.mjs";

/**
 * T3 Code 渲染侧会话定位与侧栏标记适配器：
 * - 从 `location.pathname` 解析 `/threads/<envId>/<threadId>`（以及侧栏 `[data-sidebar-row][aria-current="page"]`）；
 * - 跳转优先走 TanStack Router 的 `history.pushState({ __TSR_index, key, __TSR_key })` + `PopStateEvent("popstate")` 无刷新导航，
 *   兜底点击匹配侧栏项 `[data-sidebar-row]` / `[data-thread-item]`；
 * - 支持侧栏任务色条标记、落点脉冲与悬停「加入/移出看板」按钮。
 */
export function createT3CodeThreads({ document, onError } = {}) {
  const window = document.defaultView;
  const COLORS = Object.freeze(["#3fb37f", "#3b8ff0", "#f08a36", "#ee6b8f", "#a07ae8", "#1fb0bc", "#e6b422", "#3f3ca8"]);
  const ROUTE_WITH_ENV = /^\/threads\/([^/?#]+)\/([^/?#]+)(?:[/?#]|$)/;
  const ROUTE_SINGLE = /^\/threads\/([^/?#]+)(?:[/?#]|$)/;
  const MARK = "data-agent-companion-task";
  const INSET = "data-agent-companion-task-inset";
  const LANDING = "data-agent-companion-task-landing";
  const ACTION_MARK = "data-agent-companion-row-action";
  const STYLE_ID = "agent-companion-thread-marks";
  const MAX_ROW_HEIGHT = 72;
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
  let lastEnvId = null;
  let lastPath = String(window?.location?.pathname ?? "");
  let lastRawTitle = String(document.title ?? "");
  let titleOwnerPath = lastPath;
  let notifiedKey = `${lastPath}\u0000${lastRawTitle}`;

  function safeDecode(segment) {
    try { return decodeURIComponent(segment); } catch { return segment; }
  }

  function parseThreadRoute(pathname) {
    const raw = String(pathname ?? "");
    const withEnv = ROUTE_WITH_ENV.exec(raw);
    if (withEnv) {
      const envId = safeDecode(withEnv[1]);
      const id = safeDecode(withEnv[2]);
      if (isSafeSessionId(id)) return { envId, id };
    }
    const single = ROUTE_SINGLE.exec(raw);
    if (single) {
      const id = safeDecode(single[1]);
      if (isSafeSessionId(id)) return { envId: null, id };
    }
    return null;
  }

  function extractRowInfo(row) {
    if (!row || typeof row.getAttribute !== "function") return null;
    const link = row.tagName === "A" ? row : row.querySelector?.('a[href*="/threads/"]');
    const href = link?.getAttribute?.("href") ?? "";
    const fromHref = href ? parseThreadRoute(href.replace(/^https?:\/\/[^/]+/, "")) : null;
    const directId = row.getAttribute("data-thread-id")
      || row.getAttribute("data-sidebar-row-id")
      || row.getAttribute("data-thread-item")
      || row.getAttribute("data-sidebar-row");
    const id = (directId && isSafeSessionId(directId) ? directId : null) ?? fromHref?.id ?? null;
    if (!id) return null;
    const envId = row.getAttribute("data-env-id") || fromHref?.envId || null;
    if (envId) lastEnvId = envId;
    const projectId = row.getAttribute("data-project-id")
      || row.closest?.("[data-project-id]")?.getAttribute?.("data-project-id")
      || null;
    return { row, id, envId, href: href || null, projectId };
  }

  function rows() {
    if (typeof document.querySelectorAll !== "function") return [];
    const found = [];
    const seen = new Set();
    const push = (info) => {
      if (!info || seen.has(info.row)) return;
      seen.add(info.row);
      found.push(info);
    };
    for (const row of document.querySelectorAll("[data-sidebar-row], [data-thread-item]")) {
      push(extractRowInfo(row));
    }
    if (found.length) return found;
    for (const link of document.querySelectorAll('a[href*="/threads/"]')) {
      const row = link.closest?.("[data-sidebar-row], [data-thread-item]") ?? link.parentElement ?? link;
      const height = row?.getBoundingClientRect?.().height ?? 0;
      if (height === 0 || height <= MAX_ROW_HEIGHT) push(extractRowInfo(row));
    }
    return found;
  }

  function rowEntryFor(target) {
    const el = target?.nodeType === 1 ? target : target?.parentElement;
    if (!el) return null;
    const row = el.closest?.("[data-sidebar-row], [data-thread-item]");
    if (row) return extractRowInfo(row);
    const link = el.closest?.('a[href*="/threads/"]');
    if (link) {
      const parent = link.parentElement ?? link;
      const height = parent?.getBoundingClientRect?.().height ?? 0;
      if (height === 0 || height <= MAX_ROW_HEIGHT) return extractRowInfo(parent);
    }
    return null;
  }

  function rowTitleOf(row) {
    if (!row) return null;
    const aria = row.getAttribute?.("aria-label")?.trim()
      || row.querySelector?.('a[href*="/threads/"][aria-label]')?.getAttribute("aria-label")?.trim();
    if (aria) return aria.slice(0, 200);
    const truncate = row.querySelector?.('[data-thread-title], [class*="truncate"]')?.textContent?.trim();
    if (truncate) return truncate.slice(0, 200);
    const clone = row.cloneNode?.(true);
    if (!clone) return row.textContent?.replace(/\s+/g, " ").trim().slice(0, 200) || null;
    for (const node of clone.querySelectorAll?.(`[${ACTION_MARK}], button`) ?? []) node.remove();
    return clone.textContent?.replace(/\s+/g, " ").trim().slice(0, 200) || null;
  }

  function syncRoute() {
    const path = String(window?.location?.pathname ?? "");
    const parsed = parseThreadRoute(path);
    if (parsed?.envId) lastEnvId = parsed.envId;
    const raw = String(document.title ?? "");
    if (raw !== lastRawTitle) {
      lastRawTitle = raw;
      titleOwnerPath = path;
    }
    if (path !== lastPath) lastPath = path;
  }

  function activeSidebarEntry() {
    if (typeof document.querySelector !== "function") return null;
    const active = document.querySelector('[data-sidebar-row][aria-current="page"], [data-thread-item][aria-current="page"]');
    return active ? extractRowInfo(active) : null;
  }

  function currentId() {
    syncRoute();
    const fromRoute = parseThreadRoute(lastPath);
    if (fromRoute?.id) return fromRoute.id;
    return activeSidebarEntry()?.id ?? null;
  }

  function currentTitle() {
    syncRoute();
    const active = activeSidebarEntry();
    const fromRow = active ? rowTitleOf(active.row) : null;
    if (fromRow) return fromRow;
    if (titleOwnerPath !== lastPath) return null;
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
      `[${ACTION_MARK}="fallback"]{position:absolute;right:6px;top:50%;transform:translateY(-50%);z-index:10;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:var(--sidebar-accent,color-mix(in srgb,currentColor 8%,transparent));color:inherit;cursor:pointer;opacity:0;transition:opacity .12s ease,background-color .12s ease}`,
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

  function mountHoverAction(entry) {
    if (!rowAction || !entry?.row?.isConnected) return;
    const { row, id, projectId } = entry;
    const actionsBox = row.querySelector?.('[data-sidebar-row-actions], [data-slot="row-actions"]') ?? null;
    const refButton = actionsBox
      ? [...actionsBox.querySelectorAll("button")].find((btn) => !btn.hasAttribute(ACTION_MARK)) ?? null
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
          rowAction.onTrigger?.({ id: hoveredId, title: rowTitleOf(hoveredRow), projectId: hoveredRow.getAttribute?.("data-project-id") || projectId || null });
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
    } else {
      button.className = "";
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
        if (records.some((record) => {
          if (record.target?.hasAttribute?.(ACTION_MARK)) return false;
          if (record.type === "childList" && [...record.addedNodes, ...record.removedNodes].every((node) => node?.hasAttribute?.(ACTION_MARK))) return false;
          return record.type === "attributes" || record.addedNodes.length || record.removedNodes.length;
        })) scheduleMarks();
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-sidebar-row", "data-thread-id", "data-thread-item", "aria-current", "href"]
      });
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
    const key = `${lastPath}\u0000${lastRawTitle}\u0000${active}`;
    if (key === notifiedKey) return;
    notifiedKey = key;
    notify();
  };

  const syncWatch = () => {
    if (!disposed && listeners.size && !timer) {
      timer = window?.setInterval?.(check, 400) ?? 0;
      window?.addEventListener?.("popstate", check);
    } else if ((disposed || !listeners.size) && timer) {
      window?.clearInterval?.(timer);
      timer = 0;
      window?.removeEventListener?.("popstate", check);
    }
  };

  function resolveEnvId(id) {
    const row = rows().find((item) => item.id === id);
    if (row?.envId) return row.envId;
    const fromPath = parseThreadRoute(window?.location?.pathname);
    if (fromPath?.envId) return fromPath.envId;
    const anyRowEnv = rows().find((item) => item.envId)?.envId;
    return lastEnvId || anyRowEnv || null;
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
      return isSafeSessionId(id);
    },
    title(id) {
      if (!isSafeSessionId(id)) return null;
      const entry = rows().find((item) => item.id === id);
      if (entry) {
        const label = rowTitleOf(entry.row);
        if (label) return label;
      }
      return id === currentId() ? currentTitle() : null;
    },
    projectLabel(projectId) {
      if (!projectId || typeof document.querySelectorAll !== "function") return null;
      for (const node of document.querySelectorAll("[data-project-id], [data-workspace-root]")) {
        if (node.getAttribute("data-project-id") === projectId || node.getAttribute("data-workspace-root") === projectId) {
          const label = node.getAttribute("data-project-label") || node.getAttribute("aria-label") || node.textContent?.trim();
          if (label) return label.slice(0, 120);
        }
      }
      return null;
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
    async reveal(id) {
      if (disposed || !isSafeSessionId(id)) return { ok: false, reason: "invalid" };
      try {
        if (currentId() !== id) {
          const entry = rows().find((item) => item.id === id);
          const envId = resolveEnvId(id);
          const targetPath = entry?.href && entry.href.startsWith("/")
            ? entry.href
            : envId
              ? `/threads/${encodeURIComponent(envId)}/${encodeURIComponent(id)}`
              : null;
          if (targetPath && typeof window?.history?.pushState === "function" && typeof window?.PopStateEvent === "function") {
            navigateHistory(targetPath);
          } else if (entry?.row) {
            const clickable = entry.row.querySelector?.('a[href*="/threads/"], button') ?? entry.row;
            clickable.click?.();
          } else {
            return { ok: false, reason: "missing" };
          }
        }
        check();
        if (marks.has(id)) { try { land(id); } catch (error) { try { onError?.(error); } catch {} } }
        return { ok: true };
      } catch (error) {
        // history 导航失败时兜底点击侧栏行
        const entry = rows().find((item) => item.id === id);
        if (entry?.row) {
          try {
            (entry.row.querySelector?.('a[href*="/threads/"], button') ?? entry.row).click?.();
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
