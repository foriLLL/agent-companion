import { getRendererHost, listRendererHosts } from "../../adapters/renderer.mjs";
import { completeCardOrder } from "../../platform/config/runtime-config.mjs";
import { createTranslator, localizeTitle } from "../platform/i18n.mjs";

// agent 拒绝重启时返回机器原因码，这里只展示对用户有意义的说明；{app} 换成当前宿主名。
const RESTART_REFUSALS = {
  busy: ["后台正在处理其他操作，请稍后再试", "Background service is busy. Please try again later."],
  "rate-limited": ["操作过于频繁，请稍后再试", "Too many requests. Please try again later."],
  "not-running": ["{app} 未运行", "{app} is not running"],
  "multiple-instances": ["检测到多个 {app} 实例", "Multiple {app} instances detected"],
  "foreign-debug": ["当前 {app} 由其他工具以调试模式启动", "{app} was launched in debug mode by another tool"],
  unknown: ["无法确认当前 {app} 进程", "Unable to identify the current {app} process"],
  stopped: ["后台服务正在停止", "Background service is stopping"],
  error: ["后台服务出错", "Background service error"],
  "native-helper-missing": ["缺少原生助手，请手动退出并重新打开 {app}", "Native helper is missing. Please quit and reopen {app} manually."]
};

// 这些错误表示请求根本没有得到后台回音，可能是连接断了。
const NO_REPLY_CODES = new Set(["BRIDGE_UNAVAILABLE", "RPC_TIMEOUT", "TIMEOUT"]);

// 图标沿用 Codex 顶栏规格，确认槽与折叠指示采用标准 Lucide 24×24 线框路径，颜色继承 currentColor。
const ICONS = {
  close: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 4.5 7 7m0-7-7 7"/></svg>',
  grip: '<svg viewBox="0 0 16 16" aria-hidden="true"><g class="dots"><circle cx="6" cy="4" r="1.05"/><circle cx="10" cy="4" r="1.05"/><circle cx="6" cy="8" r="1.05"/><circle cx="10" cy="8" r="1.05"/><circle cx="6" cy="12" r="1.05"/><circle cx="10" cy="12" r="1.05"/></g></svg>',
  refresh: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.46-3.54M13 3v2.5h-2.5"/></svg>',
  restart: '<svg class="cc-lucide" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>',
  file: '<svg class="cc-lucide" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 13h4"/><path d="M10 17h4"/></svg>',
  trash: '<svg class="cc-lucide" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>',
  chevron: '<svg class="cc-lucide cc-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>'
};

// 平台设置只读写 RPC；运行时配置仍由 watcher 推送，不能在这里直接改卡片。
// platform 缺省取页面 navigator，测试显式传入。
// connection 来自 rpc-client：断开时说明正在自动恢复，恢复后自动重新读取，不用手动点重试。
// cardSettings：[{ id, title, settings }]，settings 是卡片 renderer 导出的 settings(kit)，见 cardSection。
export function createSettingsPanel({ document: doc, call, connection, onClose = () => {}, onUpdateStatus = () => {}, platform, cardSettings = [], cardTitles = null, locale = "zh-CN", host: initialHost = null }) {
  const t = createTranslator(locale);
  const titleMap = new Map(cardTitles ?? []);
  const cardDisplayTitle = (card) => localizeTitle({ title: card?.title, titles: card?.titles ?? titleMap.get(card?.id) }, locale);
  const DISCONNECTED_MESSAGE = t("后台连接已断开，正在自动恢复…", "Background connection lost, reconnecting…");
  const nav = doc.defaultView?.navigator;
  const mac = /mac|darwin/i.test(String(platform ?? nav?.userAgentData?.platform ?? nav?.platform ?? ""));
  const element = doc.createElement("section");
  element.className = "cc-settings";
  element.hidden = true;
  element.setAttribute("role", "region");
  element.setAttribute("aria-label", t("Companion 设置", "Companion Settings"));
  let config = null;
  let catalog = [];
  let busy = false;
  let destroyed = false;
  let confirming = false;
  // 卡片设置里正开着的确认框（同一时间只有一个）。
  let activeConfirmation = null;
  // Linux 由应用菜单入口加载卡片，不能自动重开或重启宿主。
  let menuReopen = false;
  const resolveHostInfo = (candidate) => {
    if (candidate && typeof candidate === "object" && typeof candidate.id === "string") {
      const registered = getRendererHost(candidate.id)?.descriptor;
      return {
        ...(registered ?? {}),
        ...candidate,
        capabilities: candidate.capabilities ?? registered?.capabilities ?? {},
        planHint: candidate.planHint ?? registered?.planHint ?? null
      };
    }
    if (typeof candidate === "string" && candidate) {
      return getRendererHost(candidate)?.descriptor ?? { id: candidate, displayName: candidate, capabilities: {} };
    }
    return null;
  };
  let hostInfo = resolveHostInfo(initialHost) ?? listRendererHosts()[0]?.descriptor ?? { id: "", displayName: "", capabilities: {} };
  const hostName = () => hostInfo?.displayName || t("宿主应用", "Host App");
  const hostCapabilities = () => hostInfo?.capabilities ?? {};
  const hostPlanHint = () => hostInfo?.planHint ?? null;
  let busyFocus = null;
  // 恢复连接时如果还有请求在途，等它结束后再重新读取。
  let reloadPending = false;
  let autoReloaded = false;
  let updateStatus = null;
  let updatePoll = null;
  const listeners = [];
  const controls = [];
  const rows = new Map();

  function node(tag, text, className) {
    const value = doc.createElement(tag);
    if (text) value.textContent = text;
    if (className) value.className = className;
    return value;
  }
  function listen(target, type, callback) {
    target.addEventListener(type, callback);
    listeners.push(() => target.removeEventListener(type, callback));
  }
  function control(value, disabled = () => false) {
    controls.push({ value, disabled });
    return value;
  }
  function button(text, callback, label, className) {
    const value = node("button", text, className);
    value.type = "button";
    if (label) value.setAttribute("aria-label", label);
    listen(value, "click", callback);
    return value;
  }
  function section(title) {
    const value = node("fieldset");
    const group = node("div", null, "cc-group");
    value.append(node("legend", title), group);
    element.append(value);
    return group;
  }
  // 原生 checkbox 保留键盘与表单语义，外观按 Codex 开关绘制。hint 可以是文字或现成的 small 节点。
  function checkbox(parent, title, key, patch, hint, disabled) {
    const label = node("label", null, "cc-settings-row");
    const input = control(node("input"), disabled);
    input.type = "checkbox";
    input.className = "cc-switch";
    input.setAttribute("role", "switch");
    input.dataset.setting = key;
    const text = node("span", title);
    if (hint) text.append(typeof hint === "string" ? node("small", hint) : hint);
    label.append(text, input);
    parent.append(label);
    listen(input, "change", () => { const value = patch(input.checked); if (value) void save(value); });
    return input;
  }

  // 几档单选，外观同「显示方式」的分段控件；原生 radio 保留键盘与表单语义。返回 值 → input，.row 是整行。
  function choice(parent, title, hint, key, options, patch, disabled) {
    const row = node("div", null, "cc-settings-row");
    const text = node("span", title);
    if (hint) text.append(typeof hint === "string" ? node("small", hint) : hint);
    const group = node("div", null, "cc-seg cc-seg-inline");
    group.setAttribute("role", "radiogroup");
    group.setAttribute("aria-label", title);
    const inputs = new Map();
    for (const [value, label] of options) {
      const wrap = node("label");
      const input = control(node("input"), disabled);
      input.type = "radio";
      input.name = `companion-${key}`;
      input.value = value;
      input.dataset.setting = key;
      wrap.append(input, node("span", label));
      group.append(wrap);
      inputs.set(value, input);
      listen(input, "change", () => {
        if (!input.checked) return;
        const next = patch(value);
        if (next) void save(next);
      });
    }
    row.append(text, group);
    parent.append(row);
    inputs.row = row;
    return inputs;
  }

  const copyTimers = new Set();
  function iconSpan(name, tone = "") {
    const span = node("span", null, "cc-confirm-ico");
    if (tone) span.dataset.tone = tone;
    span.setAttribute("aria-hidden", "true");
    span.innerHTML = ICONS[name] ?? "";
    return span;
  }
  function confirmHead(iconName, titleText, tone = "") {
    const head = node("div", null, "cc-confirm-head");
    head.append(iconSpan(iconName, tone), node("strong", titleText));
    return head;
  }
  function summaryRow(text) {
    const summary = node("summary");
    const arrow = node("span", null, "cc-chev-wrap");
    arrow.setAttribute("aria-hidden", "true");
    arrow.innerHTML = ICONS.chevron;
    summary.append(node("span", text), arrow);
    return summary;
  }
  async function copyCommandText(text, btn, defaultLabel) {
    if (!text || destroyed) return;
    let copied = false;
    try {
      const writeText = doc.defaultView?.navigator?.clipboard?.writeText;
      if (typeof writeText === "function") {
        await writeText.call(doc.defaultView.navigator.clipboard, text);
        copied = true;
      }
    } catch {}
    if (!copied && typeof doc.execCommand === "function") {
      // 临时 textarea 留在设置面板自身子树内，绝不向宿主 document.body 插入节点或抢走宿主焦点。
      const area = node("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.setAttribute("tabindex", "-1");
      area.style.position = "fixed";
      area.style.opacity = "0";
      area.style.pointerEvents = "none";
      element.append(area);
      try {
        area.focus?.({ preventScroll: true });
        area.select?.();
        copied = doc.execCommand("copy") === true;
      } catch {}
      area.remove();
      btn.focus?.({ preventScroll: true });
    }
    if (destroyed) return;
    if (!copied) {
      showMessage(t("无法访问剪贴板，请手动选中命令复制", "Clipboard unavailable. Select and copy the command manually."), true);
      return;
    }
    btn.textContent = t("已复制", "Copied");
    btn.dataset.copied = "true";
    showMessage(t("已复制命令到剪贴板", "Command copied to clipboard"));
    const timer = setTimeout(() => {
      copyTimers.delete(timer);
      if (destroyed) return;
      btn.textContent = defaultLabel;
      delete btn.dataset.copied;
    }, 1600);
    copyTimers.add(timer);
  }
  function appendFormattedText(parent, text) {
    // 仅支持行内 `code` 与 **粗体**，全部用 textContent 写入，绝不拼 innerHTML。
    const pattern = /(`[^`]+`|\*\*[^*]+\*\*)/g;
    let cursor = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      if (match.index > cursor) parent.append(node("span", text.slice(cursor, match.index)));
      const token = match[0];
      if (token.startsWith("`")) parent.append(node("code", token.slice(1, -1), "cc-inline-code"));
      else parent.append(node("strong", token.slice(2, -2)));
      cursor = pattern.lastIndex;
    }
    if (cursor < text.length) parent.append(node("span", text.slice(cursor)));
  }
  function renderReleaseNotes(container, raw) {
    container.replaceChildren();
    if (!raw) return;
    const entries = [];
    let currentItem = null;
    for (const rawLine of raw.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) { currentItem = null; continue; }
      if (/^#{1,3}\s+/.test(trimmed)) {
        currentItem = null;
        const heading = trimmed.replace(/^#{1,3}\s+/, "").trim();
        // 跳过单纯版本号标题（如 ## 0.5.4 或 ## 0.5.4 - 2026-11-29），避免和卡片头部重复。
        if (/^v?\d+\.\d+\.\d+(?:\s*[-–—]\s*\d{4}-\d{2}-\d{2})?$/.test(heading)) continue;
        entries.push({ type: "heading", text: heading });
        continue;
      }
      const bullet = /^[-*•]\s+(.*)$/.exec(trimmed);
      if (bullet) {
        currentItem = { type: "bullet", text: bullet[1].trim() };
        entries.push(currentItem);
      } else if (currentItem?.type === "bullet") {
        // 合并 CHANGELOG 折行：中文接中文不额外插空格，ASCII 词间补空格。
        const joiner = /[A-Za-z0-9`)]$/.test(currentItem.text) && /^[A-Za-z0-9`(]/.test(trimmed) ? " " : "";
        currentItem.text += joiner + trimmed;
      } else {
        entries.push({ type: "text", text: trimmed });
      }
    }
    let list = null;
    for (const entry of entries) {
      if (entry.type === "bullet") {
        if (!list) { list = node("ul", null, "cc-notes-list"); container.append(list); }
        const li = node("li");
        const prefix = /^([^`：:]{1,16}：)(.*)$/.exec(entry.text);
        if (prefix) {
          li.append(node("strong", prefix[1].slice(0, -1)), node("span", "："));
          appendFormattedText(li, prefix[2].trimStart());
        } else {
          appendFormattedText(li, entry.text);
        }
        list.append(li);
      } else {
        list = null;
        const p = node("p", null, entry.type === "heading" ? "cc-notes-heading" : "cc-notes-p");
        appendFormattedText(p, entry.text);
        container.append(p);
      }
    }
  }

  // 需要用户确认才能保存的改动（例如改写宿主的全局文件）用的确认框。同一时间只开一个：
  // 打开时收起其它确认框；Esc、关闭面板、任何一次保存或配置刷新都会取消它。
  function confirmationBox({ label, className, onCancel = () => {} } = {}) {
    const box = node("div", null, className ? `cc-settings-confirm ${className}` : "cc-settings-confirm");
    box.hidden = true;
    box.setAttribute("role", "group");
    if (label) box.setAttribute("aria-label", label);
    const handle = Object.freeze({
      element: box,
      isOpen: () => !box.hidden,
      open(focusTarget) {
        if (destroyed || element.hidden) return;
        if (confirming) cancelConfirmation();
        if (activeConfirmation && activeConfirmation !== handle) activeConfirmation.cancel(false);
        activeConfirmation = handle;
        box.hidden = false;
        focusTarget?.focus();
      },
      cancel(restoreFocus = true) {
        if (activeConfirmation === handle) activeConfirmation = null;
        box.hidden = true;
        onCancel(restoreFocus && !element.hidden && !destroyed);
      }
    });
    return handle;
  }

  // 卡片自己的设置：renderer 导出 settings(kit) 的卡片各占一节，标题取 manifest，卡片不在目录里时整节隐藏。
  // kit 只提供与面板一致的控件、本卡设置的读写（一律写进 cards.<id>.settings）和宿主信息；
  // 控件的 data-setting 自动加上「<id>-」前缀；卡片未启用时由各控件的 disabled 判断禁用。
  // settings(kit) 返回 { render() }，每次读到或保存配置后调用。卡片代码出错只影响它自己这一节。
  function cardSection({ id, title, titles, settings: contribute }) {
    const group = section(localizeTitle({ title, titles }, locale));
    const fieldset = group.parentNode;
    fieldset.dataset.cardSettings = id;
    const firstControl = controls.length;
    const failure = node("p", null, "cc-settings-note cc-settings-error");
    failure.hidden = true;
    const fail = (error) => {
      failure.textContent = t("设置加载失败：{msg}", "Failed to load settings: {msg}", { msg: error?.message || String(error) });
      failure.hidden = false;
      group.append(failure);
    };
    const ready = () => !busy && Boolean(config) && !destroyed && !element.hidden;
    const scoped = (patch) => (patch ? { cards: { [id]: { settings: patch } } } : null);
    // 先确认面板可写再让卡片算补丁：卡片可能借这一步弹确认框。
    const guarded = (patch) => (value) => (busy || !config || destroyed ? null : scoped(patch(value)));
    const kit = Object.freeze({
      id, group, mac, node, locale, t,
      host: () => hostInfo?.id ?? "",
      hostName,
      capabilities: hostCapabilities,
      planHint: hostPlanHint,
      settings: () => config?.cards?.[id]?.settings ?? {},
      enabled: () => Boolean(config) && (config.cards?.[id]?.enabled ?? catalog.find(card => card.id === id)?.defaultEnabled) !== false,
      isOpen: () => !destroyed && !element.hidden,
      ready,
      save: (patch) => (ready() && patch ? save(scoped(patch)) : Promise.resolve()),
      checkbox: (parent, label, key, patch, hint, disabled) => checkbox(parent, label, `${id}-${key}`, guarded(patch), hint, disabled),
      choice: (parent, label, hint, key, options, patch, disabled) => choice(parent, label, hint, `${id}-${key}`, options, guarded(patch), disabled),
      button: (text, callback, { label, className, disabled } = {}) => control(button(text, callback, label, className), disabled),
      control,
      confirmHead,
      confirmation: confirmationBox
    });
    let contribution = null;
    try { contribution = contribute(kit) ?? null; } catch (error) { fail(error); }
    const owned = controls.slice(firstControl);
    return {
      fieldset,
      render() {
        fieldset.hidden = !config || !catalog.some(card => card.id === id);
        if (fieldset.hidden || !contribution?.render) return;
        try { contribution.render(); } catch (error) { fail(error); }
      },
      remove() {
        fieldset.remove();
        for (const item of owned) controls.splice(controls.indexOf(item), 1);
      }
    };
  }
  function addCard(entry) {
    if (destroyed || typeof entry?.settings !== "function") return;
    if (activeConfirmation && cardSections.get(entry.id)?.fieldset.contains(activeConfirmation.element)) activeConfirmation.cancel(false);
    cardSections.get(entry.id)?.remove();
    const item = cardSection(entry);
    element.insertBefore(item.fieldset, proxySection.parentNode);
    cardSections.set(entry.id, item);
    item.render();
    for (const owned of controls) owned.value.disabled = busy || !config || owned.disabled();
  }

  const style = node("style");
  // 颜色优先取宿主设计变量（随明暗切换），缺失时回退到 currentColor 混色；更新与确认槽一律使用纯中性细边。
  style.textContent = `
    .cc-settings { --fg:var(--cc-card-fg,var(--color-token-text-primary,currentColor));
      --fg2:var(--color-token-text-secondary,color-mix(in srgb,currentColor 65%,transparent));
      --fg3:var(--cc-card-fg-muted,var(--color-token-text-tertiary,color-mix(in srgb,currentColor 50%,transparent)));
      --line:var(--color-token-border,var(--cc-card-border,color-mix(in srgb,currentColor 9%,transparent)));
      --line2:var(--color-token-border-heavy,var(--cc-card-border-strong,color-mix(in srgb,currentColor 15%,transparent)));
      --inset:color-mix(in srgb,currentColor 2.8%,transparent);
      --inset-strong:color-mix(in srgb,currentColor 5.5%,transparent);
      --hover:var(--cc-card-hover,var(--color-token-list-hover-background,color-mix(in srgb,currentColor 6%,transparent)));
      --surface:var(--color-token-main-surface-primary,var(--cc-card-bg,Canvas));
      --accent:var(--cc-card-accent,var(--switch-track-color-checked,#3a83f7));
      --ok:var(--cc-ok,#238559);
      --warn:var(--cc-warn,#c76916);
      --danger:var(--cc-danger,#cf3832);
      --focus:var(--cc-card-focus,var(--color-token-focus-border,#3a83f7));
      --ease:var(--cubic-move,cubic-bezier(.65,0,.35,1));
      box-sizing:border-box;min-width:0;width:100%;margin:0 0 var(--cc-card-gap,12px);padding:14px 14px 12px;
      border:0;border-radius:var(--cc-card-radius,var(--hg-panel-radius,20px));
      background:var(--cc-card-surface,var(--hg-card-bg,var(--cc-card-bg,var(--surface))));color:var(--cc-card-fg,var(--fg));
      font:13px/1.45 var(--cc-card-font,var(--hg-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif));overflow-wrap:anywhere;
      box-shadow:var(--cc-card-shadow,var(--hg-panel-shadow,var(--elevation-prominent,0 0 0 .5px var(--line2),0 3px 7.5px #0000000a,0 0 20px #0000000d))); }
    .cc-settings *, .cc-settings *::before, .cc-settings *::after { box-sizing:border-box; }
    .cc-settings [hidden], .cc-settings[hidden] { display:none !important; }
    .cc-settings svg { width:16px;height:16px;flex:none;fill:none;stroke:currentColor;stroke-width:1.15;
      stroke-linecap:round;stroke-linejoin:round; }
    .cc-settings svg.cc-lucide { width:14px;height:14px;stroke-width:1.85; }
    .cc-settings svg .dots { fill:currentColor;stroke:none; }
    .cc-settings header { display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 2px 2px; }
    .cc-settings h2 { margin:0;font-size:var(--cc-section-title-size,13px);font-weight:var(--cc-section-title-weight,600);
      color:var(--cc-section-title-color,var(--fg));letter-spacing:-.01em; }
    .cc-settings fieldset { min-width:0;margin:12px 0 0;padding:0;border:0; }
    .cc-settings legend { float:left;width:100%;padding:0 2px;margin:0 0 5px;font-size:11.5px;font-weight:500;color:var(--fg3); }
    .cc-settings legend + * { clear:both; }
    .cc-group { border:1px solid var(--line);border-radius:10px;background:var(--surface);overflow:hidden; }
    .cc-group > * + *, .cc-list > * + * { border-top:1px solid var(--line); }
    .cc-settings-row { display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:38px;
      padding:7px 11px;min-width:0; }
    .cc-settings-row > span { flex:1;min-width:0; }
    .cc-settings-row small { display:block;margin-top:1px;font-size:11.5px;color:var(--fg3); }
    .cc-switch { appearance:none;-webkit-appearance:none;position:relative;flex:none;margin:0;cursor:pointer;
      width:var(--switch-track-width,30px);height:var(--switch-track-height,17px);border-radius:999px;
      background:var(--switch-track-color,color-mix(in srgb,currentColor 30%,transparent));
      transition:background-color .15s ease; }
    .cc-switch::before { content:"";position:absolute;top:2px;left:2px;
      width:calc(var(--switch-track-height,17px) - 4px);height:calc(var(--switch-track-height,17px) - 4px);border-radius:50%;
      background:var(--switch-thumb-color,var(--surface));
      box-shadow:var(--switch-thumb-shadow,0 1px 2px rgba(0,0,0,.22),0 0 0 .5px color-mix(in srgb,currentColor 18%,transparent));
      transition:transform .2s var(--ease); }
    .cc-switch:checked { background:var(--switch-track-color-checked,var(--fg)); }
    .cc-switch:checked::before { transform:translateX(calc(var(--switch-track-width,30px) - var(--switch-track-height,17px))); }
    .cc-list[data-off] .cc-settings-card { opacity:.45; }
    .cc-settings-card { position:relative;display:flex;align-items:center;min-width:0;background:var(--surface);
      transition:transform .2s var(--ease),opacity .15s linear; }
    .cc-settings-card .cc-settings-row { flex:1;padding-left:2px; }
    .cc-settings-card[data-dragging] { z-index:1;transition:none;border-radius:10px;
      box-shadow:0 8px 24px rgba(0,0,0,.14),0 0 0 1px var(--line2); }
    .cc-list[data-sorting] .cc-settings-card { border-top-color:transparent; }
    .cc-list[data-settling] .cc-settings-card { transition:none; }
    .cc-list[data-sorting] { user-select:none; }
    .cc-handle { display:flex;align-items:center;justify-content:center;flex:none;width:28px;height:40px;margin-left:4px;
      padding:0;border:0;border-radius:8px;background:transparent;color:var(--fg3);cursor:grab;touch-action:none; }
    .cc-handle:hover:not(:disabled) { color:var(--fg2);background:transparent; }
    .cc-list[data-sorting] .cc-handle { cursor:grabbing; }
    .cc-seg { display:grid;grid-template-columns:1fr 1fr;gap:2px;padding:2px;margin:0;border-radius:10px;
      background:var(--color-background-segmented-form-track,color-mix(in srgb,currentColor 7%,transparent)); }
    .cc-seg.cc-seg-3 { grid-template-columns:repeat(3,1fr); }
    .cc-fieldset-seg .cc-group { border:0;background:transparent;border-radius:0; }
    .cc-seg label { position:relative;display:flex;align-items:center;justify-content:center;min-height:28px;
      padding:4px 8px;border-radius:8px;color:var(--fg2);cursor:pointer;transition:background-color .15s,color .15s; }
    .cc-seg label:hover { color:var(--fg); }
    .cc-seg label:has(input:checked) { color:var(--fg);font-weight:500;
      background:var(--color-background-segmented-form-selected,var(--surface));
      box-shadow:var(--shadow-mode-toggle-selected,0 2px 4px -1px #00000014),0 0 0 .5px var(--line); }
    .cc-seg label:has(input:focus-visible) { outline:2px solid var(--focus);outline-offset:1px; }
    .cc-seg input { position:absolute;inset:0;margin:0;opacity:0;cursor:pointer; }
    .cc-seg-inline { flex:none;grid-template-columns:repeat(3,auto); }
    .cc-seg-inline label { min-height:24px;padding:2px 10px;font-size:12px; }
    .cc-seg-inline label:has(input:disabled) { cursor:default;opacity:.5; }
    .cc-settings input[type="text"] { width:72px;height:28px;padding:0 8px;border:1px solid var(--color-token-input-border,var(--line2));
      border-radius:8px;color:inherit;background:transparent;font:inherit;text-align:center;font-variant-numeric:tabular-nums; }
    .cc-settings input[type="text"]:focus { outline:none;border-color:var(--focus);box-shadow:0 0 0 3px color-mix(in srgb,var(--focus) 22%,transparent); }
    .cc-settings input[aria-invalid="true"] { border-color:#e5484d; }
    .cc-settings button { display:inline-flex;align-items:center;justify-content:center;gap:6px;flex:none;height:28px;
      padding:0 10px;border:1px solid var(--line2);border-radius:8px;background:var(--surface);color:inherit;
      font:inherit;font-size:12px;font-weight:500;cursor:pointer;transition:background-color .15s; }
    .cc-settings button:hover:not(:disabled) { background:var(--hover); }
    .cc-settings button.cc-ghost { width:28px;padding:0;border-color:transparent;background:transparent;color:var(--fg3); }
    .cc-settings button.cc-ghost:hover:not(:disabled) { color:var(--fg); }
    .cc-settings button.cc-primary { border-color:transparent;background:var(--cc-card-fg,var(--color-token-text-primary,CanvasText));color:var(--surface); }
    .cc-settings button.cc-primary:hover:not(:disabled) { background:var(--cc-card-fg,var(--color-token-text-primary,CanvasText));opacity:.86; }
    .cc-settings button.cc-handle { width:28px;height:40px;padding:0;border:0;background:transparent;color:var(--fg3); }
    .cc-settings button.cc-handle:hover:not(:disabled) { background:transparent;color:var(--fg2); }
    .cc-settings :disabled { opacity:.5;cursor:default; }
    .cc-settings .cc-switch:disabled { opacity:.6; }
    .cc-settings :focus-visible { outline:2px solid var(--focus);outline-offset:2px; }
    .cc-settings p { margin:0;font-size:12px;color:var(--fg2); }
    .cc-settings-inline { display:flex;align-items:center;gap:6px; }
    .cc-settings .cc-settings-note { padding:8px 12px;color:var(--fg3); }
    .cc-settings-actions { display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:6px;padding:8px 12px; }
    .cc-settings-actions p { margin-right:auto; }
    .cc-settings-error { padding:0 12px 8px;color:#e5484d !important; }
    .cc-settings-message { min-height:18px;margin:10px 2px 0 !important;color:var(--fg3) !important; }
    .cc-settings-message[role="alert"] { color:#e5484d !important; }
    .cc-retry { margin:6px 2px 0; }
    .cc-settings-confirm { margin:0;padding:10px 12px 11px;border:0;border-top:1px solid var(--line);border-radius:0;
      background:var(--inset); }
    .cc-confirm-head { display:flex;align-items:center;gap:7px;margin:0 0 5px; }
    .cc-confirm-head strong { font-size:12.5px;font-weight:600;color:var(--fg);line-height:1.35; }
    .cc-confirm-ico { display:inline-flex;align-items:center;flex:none;color:var(--fg3); }
    .cc-confirm-ico[data-tone="warn"] { color:var(--warn); }
    .cc-confirm-ico[data-tone="danger"] { color:var(--danger); }
    .cc-settings-confirm p { font-size:12px;line-height:1.5;color:var(--fg2); }
    .cc-settings-confirm .cc-settings-actions { padding:8px 0 0; }
    .cc-settings-confirm button { height:24px;padding:0 9px;border-radius:7px;font-size:12px; }
    .cc-settings-confirm p + p { margin-top:7px; }
    .cc-settings-confirm details { margin-top:8px;border:1px solid var(--line);border-radius:8px;background:var(--surface);overflow:hidden; }
    .cc-settings-confirm summary { cursor:pointer;padding:6px 10px;font-size:11.5px;color:var(--fg2); }
    .cc-settings-confirm summary:hover { background:var(--hover);color:var(--fg); }
    .cc-settings-confirm pre { margin:0;padding:8px 10px;border-top:1px solid var(--line);background:transparent;
      white-space:pre-wrap;overflow-wrap:anywhere;font:11px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--fg2); }
    .cc-plugin-row { min-height:36px;padding:7px 12px;gap:10px; }
    .cc-plugin-row > span { display:flex;flex-direction:column;min-width:0; }
    .cc-plugin-row > span > span { font-size:13px;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis; }
    .cc-plugin-row small { margin-top:1px;font-size:11px;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis; }
    .cc-plugin-row button { height:24px;padding:0 9px;border-radius:7px;font-size:12px;color:var(--fg2); }
    .cc-plugin-row button[data-danger]:hover:not(:disabled) { color:var(--danger);border-color:color-mix(in srgb,var(--danger) 32%,transparent);
      background:color-mix(in srgb,var(--danger) 7%,transparent); }
    .cc-plugin-row[data-confirming] button { opacity:0;pointer-events:none; }
    .cc-plugin-confirm .cc-confirm-head { margin-bottom:4px; }
    .cc-plugin-confirm-bar { display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 8px;margin-top:8px; }
    .cc-plugin-confirm-actions { display:flex;align-items:center;gap:6px;margin-left:auto; }
    .cc-plugin-confirm button.cc-primary[data-danger] { background:#cf222e;color:#fff; }
    .cc-plugin-confirm button.cc-primary[data-danger]:hover:not(:disabled) { background:#cf222e;opacity:.88; }
    .cc-settings-purge { display:inline-flex;align-items:center;gap:5px;margin:0;font-size:11.5px;color:var(--fg3);cursor:pointer;user-select:none; }
    .cc-settings-purge:hover { color:var(--fg2); }
    .cc-settings-purge input { appearance:none;-webkit-appearance:none;position:relative;flex:none;width:13px;height:13px;margin:0;
      border:1px solid var(--line2);border-radius:3.5px;background:var(--surface);cursor:pointer;transition:background-color .12s,border-color .12s; }
    .cc-settings-purge input:checked { background:var(--fg);border-color:var(--fg); }
    .cc-settings-purge input:checked::after { content:"";position:absolute;left:3.5px;top:1px;width:3.5px;height:6.5px;
      border:solid var(--surface);border-width:0 1.5px 1.5px 0;transform:rotate(45deg); }
    .cc-status { display:flex;align-items:center;gap:8px;padding:8px 8px 8px 12px;min-height:40px; }
    .cc-status p { flex:1;min-width:0;color:var(--fg);font-size:13px; }
    .cc-status p::before { content:"";display:inline-block;width:6.5px;height:6.5px;margin:0 7px 1px 0;border-radius:50%;
      background:var(--fg3);vertical-align:middle; }
    .cc-status[data-state="ok"] p::before { background:var(--ok); }
    .cc-status[data-state="bad"] p::before { background:var(--danger); }
    .cc-status[data-state="new"] p::before { background:var(--accent); }
    .cc-status[data-state="busy"] p::before { background:var(--accent);animation:cc-pulse 1.8s ease-in-out infinite; }
    @keyframes cc-pulse { 0%,100% { opacity:.38; } 50% { opacity:1; } }
    .cc-ver-pill { display:inline-flex;align-items:center;margin-left:5px;padding:0 6px;border-radius:999px;font-size:11px;font-weight:500;
      line-height:17px;vertical-align:1px;background:var(--inset-strong);color:var(--fg2);font-variant-numeric:tabular-nums; }
    .cc-settings dl { display:grid;grid-template-columns:auto minmax(0,1fr);gap:6px 12px;margin:0;padding:10px 12px;font-size:12px; }
    .cc-settings dl:empty { display:none; }
    .cc-settings dt { color:var(--fg3); } .cc-settings dd { margin:0;text-align:right;overflow-wrap:anywhere;font-variant-numeric:tabular-nums; }
    .cc-cmd-card { padding:10px 12px;display:grid;gap:7px;background:var(--inset); }
    .cc-cmd-head { display:flex;align-items:center;justify-content:space-between;gap:8px; }
    .cc-cmd-title { display:inline-flex;align-items:center;gap:6px;min-width:0;font-size:12px;font-weight:600;color:var(--fg); }
    .cc-mini-badge { padding:1px 6px;border-radius:999px;font-size:10.5px;font-weight:500;background:var(--inset-strong);color:var(--fg2);white-space:nowrap; }
    .cc-code-box { margin:0;padding:8px 10px;border:1px solid var(--line);border-radius:9px;background:var(--surface);
      font:11px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--fg);white-space:pre-wrap;overflow-wrap:anywhere;user-select:text; }
    .cc-cmd-desc { margin:0;font-size:11.5px;line-height:1.45;color:var(--fg2); }
    .cc-settings button.cc-copy { height:22px;padding:0 8px;border-radius:6px;font-size:11px; }
    .cc-settings button.cc-copy[data-copied="true"] { color:var(--ok);border-color:color-mix(in srgb,var(--ok) 35%,transparent); }
    .cc-clean-details summary { list-style:none;display:flex;align-items:center;justify-content:space-between;gap:8px;
      padding:8px 12px;font-size:12px;font-weight:500;color:var(--fg2);cursor:pointer;user-select:none; }
    .cc-clean-details summary::-webkit-details-marker { display:none; }
    .cc-clean-details summary:hover { background:var(--hover);color:var(--fg); }
    .cc-chev-wrap { display:inline-flex;align-items:center;color:var(--fg3); }
    .cc-chev { transition:transform .16s ease; }
    .cc-clean-details[open] > summary .cc-chev { transform:rotate(90deg); }
    .cc-source-fallback-body { padding:2px 12px 10px;display:grid;gap:6px; }
    .cc-source-fallback-actions { display:flex;justify-content:flex-end; }
    .cc-update-notes-body { max-height:200px;overflow:auto;scrollbar-width:thin;padding:2px 12px 11px;display:grid;gap:6px; }
    /* Windows 上换成下面的 4px 细条（scrollbar-width 不是 auto 时 Chromium 不用 ::-webkit-scrollbar）；macOS 保持系统悬浮滚动条 */
    :host([data-companion-os=windows]) .cc-update-notes-body { scrollbar-width:auto; }
    .cc-update-notes-body::-webkit-scrollbar { width:4px; }
    .cc-update-notes-body::-webkit-scrollbar-thumb { background:color-mix(in srgb,currentColor 26%,transparent);border-radius:2px; }
    .cc-update-notes-body::-webkit-scrollbar-track { background:transparent; }
    .cc-notes-list { list-style:none;margin:0;padding:0;display:grid;gap:6px; }
    .cc-notes-list li { position:relative;padding-left:11px;font-size:12px;line-height:1.5;color:var(--fg2); }
    .cc-notes-list li::before { content:"";position:absolute;left:0;top:7px;width:4px;height:4px;border-radius:50%;background:var(--fg3);opacity:.7; }
    .cc-notes-list strong { color:var(--fg);font-weight:600; }
    .cc-notes-heading { margin:2px 0 0;font-size:12px;font-weight:600;color:var(--fg); }
    .cc-notes-p { margin:0;font-size:12px;line-height:1.5;color:var(--fg2); }
    .cc-inline-code { font:11px/1.3 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;padding:1px 4px;border-radius:4px;background:var(--inset-strong);color:var(--fg); }
    .cc-settings fieldset[data-attention] .cc-group { border-color:var(--line2); }
    .cc-settings fieldset[data-attention] .cc-status p { font-weight:600; }
    @media (prefers-reduced-motion:reduce) { .cc-settings *, .cc-settings *::before, .cc-settings *::after { transition:none !important; animation:none !important; } }
  `;
  const header = node("header");
  const closeButton = button("", close, t("关闭 Companion 设置", "Close Companion Settings"), "cc-ghost");
  closeButton.innerHTML = ICONS.close;
  closeButton.title = t("关闭", "Close");
  header.append(node("h2", t("Companion 设置", "Companion Settings")), closeButton);
  element.append(style, header);

  const general = section(t("卡片", "Cards"));
  const enabled = checkbox(general, t("启用卡片", "Enable cards"), "enabled", value => ({ enabled: value }));
  const cardList = node("div", null, "cc-list");
  general.append(cardList);
  // 自己安装的插件：显示来源，可以卸载（内置卡片只能关闭）。没有装插件时整节隐藏。
  const pluginSection = section(t("插件", "Plugins"));
  const pluginList = node("div", null, "cc-list");
  pluginSection.append(pluginList);
  const pluginRows = new Map();
  let removalTarget = null;
  const removal = confirmationBox({ label: t("确认卸载插件", "Confirm plugin uninstall"), className: "cc-plugin-confirm", onCancel(restoreFocus) {
    const target = removalTarget;
    removalTarget = null;
    if (target) pluginRows.get(target.id)?.element.removeAttribute("data-confirming");
    if (restoreFocus) pluginRows.get(target?.id)?.button.focus();
  } });
  const removalIcon = iconSpan("trash", "danger");
  const removalTitle = node("strong");
  const removalHead = node("div", null, "cc-confirm-head");
  removalHead.append(removalIcon, removalTitle);
  const removalText = node("p");
  const purgeLabel = node("label", null, "cc-settings-purge");
  const purgeInput = control(node("input"));
  purgeInput.type = "checkbox";
  purgeInput.dataset.setting = "plugin-purge";
  purgeLabel.append(purgeInput, node("span", t("同时删除数据", "Also delete saved data")));
  const cancelRemoval = control(button(t("取消", "Cancel"), () => removal.cancel()));
  const confirmRemoval = control(button(t("卸载", "Uninstall"), () => { void uninstall(); }, null, "cc-primary"));
  const removalBar = node("div", null, "cc-plugin-confirm-bar");
  const removalActions = node("div", null, "cc-plugin-confirm-actions");
  removalActions.append(cancelRemoval, confirmRemoval);
  removalBar.append(purgeLabel, removalActions);
  removal.element.append(removalHead, removalText, removalBar);
  pluginSection.append(removal.element);
  const placementSection = section(t("显示方式", "Placement"));
  placementSection.parentNode.className = "cc-fieldset-seg";
  placementSection.className = "cc-seg";
  const placements = new Map();
  for (const [value, title] of [["standalone-button", t("独立按钮", "Drawer")], ["inline-in-summary", t("摘要下方", "In Summary")]]) {
    const label = node("label");
    const input = control(node("input"));
    input.type = "radio";
    input.name = "companion-placement";
    input.value = value;
    input.dataset.setting = "placement";
    label.append(input, node("span", title));
    placementSection.append(label);
    placements.set(value, input);
    listen(input, "change", () => { if (input.checked) void save({ placement: value }); });
  }
  const localeSection = section(t("语言", "Language"));
  localeSection.parentNode.className = "cc-fieldset-seg";
  localeSection.className = "cc-seg cc-seg-3";
  const locales = new Map();
  for (const [value, title] of [["auto", t("自动", "Auto")], ["zh-CN", "简体中文"], ["en", "English"]]) {
    const label = node("label");
    const input = control(node("input"));
    input.type = "radio";
    input.name = "companion-locale";
    input.value = value;
    input.dataset.setting = "locale";
    label.append(input, node("span", title));
    localeSection.append(label);
    locales.set(value, input);
    listen(input, "change", () => { if (input.checked) void save({ locale: value }); });
  }
  // id → 卡片设置节；之后送到页面的卡片经 addCard 补进来，位置固定在「启动」之前。
  const cardSections = new Map();
  for (const entry of cardSettings) cardSections.set(entry.id, cardSection(entry));
  const proxySection = section(t("启动", "Launch"));
  const proxyEnabled = checkbox(proxySection, t("通过代理启动", "Launch with proxy"), "proxy-enabled", value => ({ launch: { proxy: { enabled: value } } }));
  const portForm = node("form", null, "cc-settings-row");
  const portLabel = node("label", null, "cc-settings-inline");
  const portInput = control(node("input"));
  // 文本输入保留原始内容，避免 number 输入把小数/指数悄悄规范化为合法端口。
  portInput.type = "text";
  portInput.inputMode = "numeric";
  portInput.dataset.setting = "proxy-port";
  portInput.setAttribute("aria-describedby", "companion-port-error");
  portLabel.append(portInput);
  const savePort = control(node("button", t("保存端口", "Save")));
  savePort.type = "submit";
  portForm.append(node("span", t("代理端口", "Proxy port")), portLabel, savePort);
  const portError = node("p", null, "cc-settings-error");
  portError.id = "companion-port-error";
  portError.setAttribute("role", "alert");
  portError.hidden = true;
  listen(portInput, "input", () => {
    portError.hidden = true;
    portInput.removeAttribute("aria-invalid");
  });
  listen(portForm, "submit", event => {
    event.preventDefault();
    if (busy || !config || destroyed) return;
    const raw = portInput.value.trim();
    const port = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isInteger(port) || port < 1 || port > 65535) {
      portError.textContent = t("端口须为 1–65535 的整数", "Port must be an integer between 1 and 65535");
      portError.hidden = false;
      portInput.setAttribute("aria-invalid", "true");
      portInput.focus();
      return;
    }
    void save({ launch: { proxy: { port } } });
  });
  const restartButton = control(button(t("立即重启 {app}", "Restart {app}", { app: hostName() }), () => {
    if (busy || !config || destroyed) return;
    activeConfirmation?.cancel(false);
    if (menuReopen) {
      showMessage(t("请退出 {app} 后从应用菜单重新打开，新的代理设置即可生效", "Quit {app} and reopen it from the app menu to apply the new proxy settings.", { app: hostName() }));
      return;
    }
    confirming = true;
    confirmation.hidden = false;
    cancelRestart.focus();
  }));
  const confirmation = node("div", null, "cc-settings-confirm");
  confirmation.hidden = true;
  confirmation.setAttribute("role", "group");
  confirmation.setAttribute("aria-label", t("确认重启 {app}", "Confirm restarting {app}", { app: hostName() }));
  const confirmationTitle = node("strong", t("确认重启 {app}？", "Restart {app}?", { app: hostName() }));
  const confirmationHead = node("div", null, "cc-confirm-head");
  confirmationHead.append(iconSpan("restart", "warn"), confirmationTitle);
  const confirmRestart = control(button(t("确认重启", "Restart"), () => { void restart(); }, null, "cc-primary"));
  const cancelRestart = control(button(t("取消", "Cancel"), cancelConfirmation));
  const restartActions = node("div", null, "cc-settings-actions");
  restartActions.append(cancelRestart, confirmRestart);
  const confirmationText = node("p", t("将正常退出并重新打开 {app}，未保存的输入可能丢失", "{app} will quit and reopen gracefully. Unsaved input may be lost.", { app: hostName() }));
  confirmation.append(confirmationHead, confirmationText, restartActions);
  const restartRow = node("div", null, "cc-settings-actions");
  const restartHint = node("p", t("修改代理后需重启 {app} 生效", "Restart {app} to apply proxy changes", { app: hostName() }));
  restartRow.append(restartHint, restartButton);
  proxySection.append(portForm, portError, restartRow, confirmation);
  const autoSection = section(t("自动加载", "Auto-load"));
  const autoRelaunchHint = node("small", t("刚打开的 {app} 会自动重开一次以加载卡片", "Freshly opened {app} instances reopen once to load cards", { app: hostName() }));
  const autoRelaunch = checkbox(autoSection, t("打开应用时自动加载", "Auto-load on app launch"), "auto-relaunch", value => ({ agent: { autoRelaunch: value } }),
    autoRelaunchHint);
  // 更新：Homebrew 安装可以自动或一键更新；macOS 源码安装主推 Homebrew 迁移命令，原源码命令折叠在下方；其它方式给命令或 Release 地址。
  const updateSection = section(t("更新", "Updates"));
  const updateRow = node("div", null, "cc-status");
  const updateText = node("p");
  const checkUpdateButton = control(button(t("检查更新", "Check"), () => { void checkForUpdates(); }),
    () => ["checking", "updating", "waiting-restart", "restarting"].includes(updateStatus?.phase));
  updateRow.append(updateText, checkUpdateButton);
  updateSection.append(updateRow);
  const autoUpdateHint = node("small", t("有新版本时自动安装并重启后台服务，不会重启 {app}；视频播放中会等播完再生效", "Automatically install new releases and restart the background service without restarting {app} (waits if media is playing)", { app: hostName() }));
  const autoUpdate = checkbox(updateSection, t("自动更新", "Auto-update"), "auto-update", value => ({ updates: { auto: value } }),
    autoUpdateHint);
  const updateActions = node("div", null, "cc-settings-actions");
  const updateHint = node("p");
  const applyUpdateButton = control(button(t("立即更新", "Update now"), () => { void startUpdate(); }, null, "cc-primary"),
    () => !updateStatus?.canApply || !updateStatus.available || updateStatus.phase !== "idle" || Boolean(updateStatus.pending));
  updateActions.append(updateHint, applyUpdateButton);
  let primaryCopyText = "";
  let sourceCopyText = "";
  const updateCommandCard = node("div", null, "cc-cmd-card cc-update-command");
  const updateCommandHead = node("div", null, "cc-cmd-head");
  const updateCommandTitle = node("span", null, "cc-cmd-title");
  const updateCommandBadge = node("span", t("后续自动更新", "Auto-updates"), "cc-mini-badge");
  const copyCmdLabel = t("复制命令", "Copy");
  const updateCommandCopy = button(copyCmdLabel, () => { void copyCommandText(primaryCopyText, updateCommandCopy, copyCmdLabel); }, null, "cc-copy");
  updateCommandHead.append(updateCommandTitle, updateCommandCopy);
  const updateCommandCode = node("pre", null, "cc-code-box");
  const updateCommandDesc = node("p", null, "cc-cmd-desc");
  updateCommandCard.append(updateCommandHead, updateCommandCode, updateCommandDesc);
  const sourceFallback = node("details", null, "cc-clean-details cc-source-fallback");
  const sourceFallbackBody = node("div", null, "cc-source-fallback-body");
  const sourceFallbackCode = node("pre", null, "cc-code-box");
  const copySourceLabel = t("复制源码命令", "Copy source command");
  const sourceFallbackCopy = button(copySourceLabel, () => { void copyCommandText(sourceCopyText, sourceFallbackCopy, copySourceLabel); }, null, "cc-copy");
  const sourceFallbackActions = node("div", null, "cc-source-fallback-actions");
  sourceFallbackActions.append(sourceFallbackCopy);
  sourceFallbackBody.append(sourceFallbackCode, sourceFallbackActions);
  sourceFallback.append(summaryRow(t("仍从源码手动更新", "Update from source instead")), sourceFallbackBody);
  const updateNotes = node("details", null, "cc-clean-details cc-update-notes");
  const updateNotesBody = node("div", null, "cc-update-notes-body");
  updateNotes.append(summaryRow(t("更新内容", "Release notes")), updateNotesBody);
  updateSection.append(updateActions, updateCommandCard, sourceFallback, updateNotes);
  const statusSection = section(t("状态", "Status"));
  const statusRow = node("div", null, "cc-status");
  const statusText = node("p");
  const statusDetails = node("dl");
  const refresh = control(button("", () => { void refreshStatus(); }, t("刷新状态", "Refresh status"), "cc-ghost"));
  refresh.innerHTML = ICONS.refresh;
  refresh.title = t("刷新状态", "Refresh status");
  statusRow.append(statusText, refresh);
  statusSection.append(statusRow, statusDetails);
  const message = node("p", null, "cc-settings-message");
  message.setAttribute("role", "status");
  message.setAttribute("aria-live", "polite");
  const retry = button(t("重试", "Retry"), () => { void load(); }, null, "cc-retry");
  retry.hidden = true;
  element.append(message, retry);

  function showMessage(text = "", error = false) {
    message.textContent = text;
    message.setAttribute("role", error ? "alert" : "status");
    retry.hidden = !error;
  }
  function setBusy(value) {
    if (value && !busy) {
      const focused = element.getRootNode().activeElement;
      busyFocus = element.contains(focused) ? focused : null;
    }
    busy = value;
    element.setAttribute("aria-busy", String(value));
    for (const item of controls) item.value.disabled = value || !config || item.disabled();
    retry.disabled = value;
    if (!value && reloadPending && !destroyed && !element.hidden) {
      reloadPending = false;
      Promise.resolve().then(load);
    }
    if (!value) {
      const focused = element.getRootNode().activeElement;
      // 禁用原生输入会让浏览器失焦；仅当用户未移到其他控件时恢复。
      if (!element.hidden && busyFocus?.isConnected && (!focused || focused === doc.body || focused === busyFocus)) {
        busyFocus.focus({ preventScroll: true });
      }
      busyFocus = null;
    }
  }
  function knownOrder() {
    return completeCardOrder(config.order, catalog, Object.keys(config.cards ?? {}));
  }
  // 只重排可见卡片，未知卡片保留原槽位，避免旧版本配置被打乱。
  function moveCardTo(id, target) {
    if (busy || !config || destroyed) return;
    const order = knownOrder();
    const visible = order.filter(key => rows.has(key));
    const from = visible.indexOf(id);
    if (from < 0 || target < 0 || target >= visible.length || target === from) return;
    visible.splice(from, 1);
    visible.splice(target, 0, id);
    let next = 0;
    void save({ order: order.map(key => rows.has(key) ? visible[next++] : key) });
  }
  let drag = null;
  function endDrag(commit) {
    if (!drag) return;
    const { id, row, list, rects, from, dy } = drag;
    const target = commit ? drag.target : from;
    drag = null;
    // 先无动画地落到新 DOM 位置，再让被拖行从松手处滑入槽位，避免等待保存时闪回原位。
    cardList.setAttribute("data-settling", "");
    if (target !== from) cardList.insertBefore(row.element, list[target + (target > from ? 1 : 0)]?.element ?? null);
    for (const item of list) item.element.style.transform = "";
    row.element.removeAttribute("data-dragging");
    cardList.removeAttribute("data-sorting");
    const residual = rects[from].top + dy - row.element.getBoundingClientRect().top;
    row.element.style.transform = `translateY(${residual}px)`;
    void row.element.offsetHeight;
    cardList.removeAttribute("data-settling");
    row.element.style.transform = "";
    if (target !== from) moveCardTo(id, target);
  }
  // 指针拖动只做视觉位移；松手后一次性保存，失败时由 renderConfig 还原顺序。
  function startDrag(id, event) {
    if (busy || !config || destroyed || drag || event.button !== 0) return;
    const row = rows.get(id);
    const list = [...rows.values()].sort((a, b) => a.index - b.index);
    const rects = list.map(item => item.element.getBoundingClientRect());
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag = { id, row, list, rects, from: row.index, target: row.index, startY: event.clientY, dy: 0 };
    row.element.setAttribute("data-dragging", "");
    cardList.setAttribute("data-sorting", "");
  }
  function moveDrag(event) {
    if (!drag) return;
    const { row, list, rects, from } = drag;
    const top = rects[0].top, bottom = rects.at(-1).bottom, own = rects[from];
    const dy = Math.max(top - own.top, Math.min(bottom - own.bottom, event.clientY - drag.startY));
    const center = own.top + own.height / 2 + dy;
    let target = from;
    while (target < list.length - 1 && center > rects[target + 1].top + rects[target + 1].height / 2) target++;
    while (target > 0 && center < rects[target - 1].top + rects[target - 1].height / 2) target--;
    drag.target = target;
    drag.dy = dy;
    row.element.style.transform = `translateY(${dy}px)`;
    for (const [index, item] of list.entries()) {
      if (item === row) continue;
      const shift = index > from && index <= target ? -own.height : index < from && index >= target ? own.height : 0;
      item.element.style.transform = shift ? `translateY(${shift}px)` : "";
    }
  }
  function renderConfig(resetPort = true) {
    activeConfirmation?.cancel(false);
    enabled.checked = config.enabled;
    if (config.enabled) cardList.removeAttribute("data-off");
    else cardList.setAttribute("data-off", "");
    for (const [value, input] of placements) input.checked = value === config.placement;
    const currentLocale = config.locale === "zh-CN" || config.locale === "en" ? config.locale : "auto";
    for (const [value, input] of locales) input.checked = value === currentLocale;
    proxyEnabled.checked = config.launch?.proxy?.enabled ?? false;
    const caps = hostCapabilities();
    placementSection.parentNode.hidden = !caps.placement;
    proxySection.parentNode.hidden = caps.proxyLaunch === false;
    restartButton.textContent = t("立即重启 {app}", "Restart {app}", { app: hostName() });
    confirmation.setAttribute("aria-label", t("确认重启 {app}", "Confirm restarting {app}", { app: hostName() }));
    confirmationTitle.textContent = t("确认重启 {app}？", "Restart {app}?", { app: hostName() });
    confirmationText.textContent = t("将正常退出并重新打开 {app}，未保存的输入可能丢失", "{app} will quit and reopen gracefully. Unsaved input may be lost.", { app: hostName() });
    restartHint.textContent = t("修改代理后需重启 {app} 生效", "Restart {app} to apply proxy changes", { app: hostName() });
    autoSection.parentElement.hidden = menuReopen || caps.autoRelaunch === false;
    autoRelaunchHint.textContent = t("刚打开的 {app} 会自动重开一次以加载卡片", "Freshly opened {app} instances reopen once to load cards", { app: hostName() });
    autoUpdateHint.textContent = t("有新版本时自动安装并重启后台服务，不会重启 {app}；视频播放中会等播完再生效", "Automatically install new releases and restart the background service without restarting {app} (waits if media is playing)", { app: hostName() });
    for (const item of cardSections.values()) item.render();
    autoRelaunch.checked = config.agent?.autoRelaunch ?? true;
    autoUpdate.checked = config.updates?.auto !== false;
    if (resetPort) {
      portInput.value = String(config.launch?.proxy?.port ?? 7890);
      portError.hidden = true;
      portInput.removeAttribute("aria-invalid");
    }
    // 更新复用行节点，避免每次保存后丢失键盘焦点；catalog 标题只作为文本插入。
    endDrag(false);
    for (const [id, row] of rows) {
      if (catalog.some(card => card.id === id)) continue;
      row.element.remove();
      rows.delete(id);
      for (const input of row.controls) controls.splice(controls.findIndex(item => item.value === input), 1);
    }
    const order = knownOrder().filter(id => catalog.some(card => card.id === id));
    for (const [index, id] of order.entries()) {
      const card = catalog.find(item => item.id === id);
      const cardTitle = cardDisplayTitle(card);
      let row = rows.get(id);
      if (!row) {
        const outer = node("div", null, "cc-settings-card");
        outer.dataset.cardSetting = id;
        const handle = control(button("", () => {}, null, "cc-handle"));
        handle.innerHTML = ICONS.grip;
        handle.title = t("拖动调整顺序（也可用 ↑ ↓ 键）", "Drag to reorder (or use ↑ ↓ keys)");
        listen(handle, "pointerdown", event => startDrag(id, event));
        listen(handle, "pointermove", moveDrag);
        listen(handle, "pointerup", () => endDrag(true));
        listen(handle, "pointercancel", () => endDrag(false));
        listen(handle, "keydown", event => {
          const delta = { ArrowUp: -1, ArrowDown: 1 }[event.key];
          if (!delta) return;
          event.preventDefault();
          moveCardTo(id, rows.get(id).index + delta);
        });
        outer.append(handle);
        const input = checkbox(outer, cardTitle, `card-${id}`, value => ({ cards: { [id]: { enabled: value } } }));
        row = { element: outer, input, handle, title: input.parentNode.children[0], controls: [handle, input] };
        rows.set(id, row);
      }
      row.index = index;
      row.input.checked = config.cards?.[id]?.enabled ?? card.defaultEnabled;
      row.title.textContent = cardTitle;
      row.handle.setAttribute("aria-label", t("调整 {title} 的顺序", "Reorder {title}", { title: cardTitle }));
      if (cardList.children[index] !== row.element) {
        const focused = element.getRootNode().activeElement;
        cardList.insertBefore(row.element, cardList.children[index] ?? null);
        if (!element.hidden && row.element.contains(focused)) focused.focus({ preventScroll: true });
      }
    }
    renderPlugins();
  }
  // 深层本机路径只保留最后两段，悬停 title 看完整来源，避免窄面板里折成多行。
  function compactOriginPath(from) {
    if (!from) return from;
    const isLocalPath = from.startsWith("/") || from.startsWith("~/") || from.startsWith("~\\")
      || /^[A-Za-z]:[\\/]/.test(from) || from.startsWith("\\\\");
    if (!isLocalPath) return from;
    const sep = from.includes("\\") && !from.includes("/") ? "\\" : "/";
    const parts = from.split(/[\\/]+/).filter(Boolean);
    if (parts.length <= 3) return from;
    return `…${sep}${parts.slice(-2).join(sep)}`;
  }
  function pluginOrigin(plugin = {}, { compact = false } = {}) {
    const raw = typeof plugin.from === "string" && plugin.from ? plugin.from : "";
    const from = compact ? compactOriginPath(raw) : raw;
    const text = plugin.kind === "link"
      ? t("开发链接 → {from}", "Linked → {from}", { from })
      : from ? t("安装自 {from}", "Installed from {from}", { from }) : t("手动放进卡片目录", "Added manually to cards folder");
    return plugin.overridesBuiltin ? t("{text} · 覆盖内置版本", "{text} · Overrides built-in", { text }) : text;
  }
  // 行节点按 id 复用，保存其它设置后不丢焦点；来源与标题只作为文本插入。
  function renderPlugins() {
    const plugins = catalog.filter(card => card.source === "user");
    pluginSection.parentNode.hidden = plugins.length === 0;
    for (const [id, row] of pluginRows) {
      if (plugins.some(card => card.id === id)) continue;
      row.element.remove();
      pluginRows.delete(id);
      controls.splice(controls.findIndex(item => item.value === row.button), 1);
    }
    for (const [index, card] of plugins.entries()) {
      const cardTitle = cardDisplayTitle(card);
      let row = pluginRows.get(card.id);
      if (!row) {
        const rowElement = node("div", null, "cc-settings-row cc-plugin-row");
        rowElement.dataset.plugin = card.id;
        const text = node("span");
        const name = node("span");
        const origin = node("small");
        text.append(name, origin);
        const action = control(button("", () => askRemoval(card.id)));
        rowElement.append(text, action);
        row = { element: rowElement, name, origin, button: action };
        pluginRows.set(card.id, row);
      }
      const restores = card.plugin?.overridesBuiltin === true;
      const fullOrigin = pluginOrigin(card.plugin);
      row.name.textContent = cardTitle;
      row.origin.textContent = pluginOrigin(card.plugin, { compact: true });
      row.origin.title = fullOrigin;
      const actionLabel = restores ? t("恢复内置版本", "Restore built-in") : t("卸载", "Uninstall");
      row.button.textContent = actionLabel;
      row.button.setAttribute("aria-label", `${actionLabel} ${cardTitle}`);
      if (restores) row.button.removeAttribute("data-danger");
      else row.button.setAttribute("data-danger", "");
      if (pluginList.children[index] !== row.element) pluginList.insertBefore(row.element, pluginList.children[index] ?? null);
    }
  }
  function askRemoval(id) {
    if (busy || !config || destroyed) return;
    const card = catalog.find(item => item.id === id && item.source === "user");
    if (!card) return;
    const cardTitle = cardDisplayTitle(card);
    if (removalTarget) pluginRows.get(removalTarget.id)?.element.removeAttribute("data-confirming");
    removalTarget = card;
    const restores = card.plugin?.overridesBuiltin === true;
    const linked = card.plugin?.kind === "link";
    removalIcon.innerHTML = restores ? ICONS.restart : ICONS.trash;
    removalIcon.dataset.tone = restores ? "warn" : "danger";
    removalTitle.textContent = restores
      ? t("恢复内置「{title}」", 'Restore built-in "{title}"', { title: cardTitle })
      : linked ? t("删除「{title}」开发链接", 'Unlink "{title}"', { title: cardTitle })
        : t("卸载「{title}」", 'Uninstall "{title}"', { title: cardTitle });
    removalText.textContent = restores
      ? t("删除你安装的「{title}」，恢复使用内置版本？", 'Remove your installed "{title}" and restore the built-in version?', { title: cardTitle })
      : linked ? t("删除「{title}」的开发链接？源码目录不会被删除。", 'Remove the dev link for "{title}"? The source folder will not be deleted.', { title: cardTitle })
        : t("卸载「{title}」？会删除它的插件目录。", 'Uninstall "{title}"? Its plugin directory will be deleted.', { title: cardTitle });
    confirmRemoval.textContent = restores ? t("恢复内置版本", "Restore built-in") : linked ? t("删除链接", "Unlink") : t("卸载", "Uninstall");
    if (restores) confirmRemoval.removeAttribute("data-danger");
    else confirmRemoval.setAttribute("data-danger", "");
    purgeInput.checked = false;
    pluginRows.get(card.id)?.element.setAttribute("data-confirming", "");
    removal.open(cancelRemoval);
  }
  // 卸载后重新读取设置；后台随即换上不含这张卡片的页面，抽屉与设置页保持打开。
  async function uninstall() {
    const card = removalTarget;
    if (!card || !removal.isOpen() || busy || !config || destroyed) return;
    const cardTitle = cardDisplayTitle(card);
    const purgeData = purgeInput.checked;
    setBusy(true);
    showMessage(t("正在卸载 {title}…", "Uninstalling {title}…", { title: cardTitle }));
    try {
      const result = await call("companion.cards.remove", { id: card.id, purgeData });
      if (destroyed) return;
      removal.cancel(false);
      await readSettings(result?.restoresBuiltin
        ? t("已恢复内置的 {title}", "Restored built-in {title}", { title: cardTitle })
        : t("已卸载 {title}", "Uninstalled {title}", { title: cardTitle }));
    } catch (error) {
      if (destroyed) return;
      showMessage(errorMessage(error), true);
      await recoverAfter(error);
    } finally { if (!destroyed) setBusy(false); }
  }
  function renderStatus(agent) {
    statusDetails.replaceChildren();
    menuReopen = agent?.reopen === "menu";
    autoSection.parentElement.hidden = menuReopen || hostCapabilities().autoRelaunch === false;
    if (agent?.available !== true) {
      statusText.textContent = t("后台服务未运行", "Background service stopped");
      statusRow.dataset.state = "bad";
      return;
    }
    statusText.textContent = t("后台服务运行中", "Background service running");
    statusRow.dataset.state = "ok";
    const hostId = hostInfo?.id ?? "";
    const hostStatus = agent.hostStatus ?? agent.hosts?.[hostId] ?? (hostId ? agent[hostId] : null) ?? {};
    const connectionState = hostStatus.attached
      ? t("已连接", "Connected")
      : hostStatus.running === true
        ? t("等待连接", "Waiting")
        : hostStatus.running === false
          ? t("未运行", "Not running")
          : t("未连接", "Disconnected");
    const lastEvent = hostStatus.lastEvent ?? (agent.hostStatus ? null : agent.lastEvent ?? null);
    const hasNativeHelper = !menuReopen && typeof agent.nativeHelper === "string";
    const details = [
      [t("版本", "Version"), agent.version],
      [hostName(), connectionState],
      [t("调试端口", "Debug port"), hostStatus.port],
      [t("代理端口", "Proxy port"), hostStatus.proxyPort],
      [t("原生助手", "Native helper"), hasNativeHelper ? (agent.nativeHelper === "ok" ? t("正常", "OK") : t("缺失", "Missing")) : null],
      [t("最近事件", "Last event"), lastEvent ? `${lastEvent.event} · ${new Date(lastEvent.at).toLocaleTimeString()}` : (hostStatus.running !== undefined ? t("无", "None") : null)]
    ];
    for (const [label, value] of details) {
      if (value === null || value === undefined) continue;
      statusDetails.append(node("dt", label), node("dd", String(value)));
    }
  }
  const UPDATE_BUSY = ["checking", "updating", "waiting-restart", "restarting"];
  // 有新版本、正在更新或刚更新完时，「更新」整组提到面板最上面并换成强调色；平时留在「状态」上方。
  // 移动节点会让组内按钮失焦（比如点「检查更新」后整组上移），移完把焦点还回去。
  function placeUpdate(attention) {
    const fieldset = updateSection.parentNode;
    if (attention) fieldset.dataset.attention = attention; else delete fieldset.dataset.attention;
    const anchor = attention ? general.parentNode : statusSection.parentNode;
    if (fieldset.nextSibling === anchor) return;
    const focused = element.getRootNode?.().activeElement;
    const refocus = focused && fieldset.contains(focused) ? focused : null;
    element.insertBefore(fieldset, anchor);
    refocus?.focus({ preventScroll: true });
  }
  function setUpdateHeading(label, version = "", suffix = "") {
    updateText.replaceChildren();
    updateText.append(node("span", version ? `${label} ` : label));
    if (version) updateText.append(node("span", version, "cc-ver-pill"));
    if (suffix) updateText.append(node("span", suffix));
  }
  function renderUpdate(status) {
    updateStatus = status && status.supported !== false && typeof status.current === "string" ? status : null;
    updateSection.parentElement.hidden = !updateStatus;
    onUpdateStatus(updateStatus);
    if (!updateStatus) { placeUpdate(""); return; }
    const { current, latest, notice, pending, phase, error, canApply, available, command, brewCommand, releasesUrl, lastCheckAt } = updateStatus;
    const installing = Boolean(pending) || (phase !== "checking" && UPDATE_BUSY.includes(phase));
    placeUpdate(notice ? "updated" : available || installing ? "new" : "");
    let label = t("已是最新版本 {version}", "Up to date ({version})", { version: current });
    let versionPill = "";
    let state = "ok";
    if (notice) { label = t("已更新到", "Updated to"); versionPill = notice.to; }
    else if (phase === "restarting") { label = t("正在重启后台服务…", "Restarting background service…"); state = "busy"; }
    else if (pending) { label = t("{version} 已装好，卡片里的视频播放结束后自动生效", "{version} installed; will apply when media playback stops", { version: pending.version }); state = "busy"; }
    else if (phase === "updating") { label = t("正在更新到 {version}…", "Updating to {version}…", { version: latest?.version ?? t("新版本", "latest") }); state = "busy"; }
    else if (phase === "checking") { label = t("正在检查更新…", "Checking for updates…"); state = ""; }
    else if (available) { label = t("发现新版本", "Update available"); versionPill = latest.version; state = "new"; }
    else if (error) { label = error.message; state = "bad"; }
    else if (!lastCheckAt) { label = t("当前版本 {version}", "Version {version}", { version: current }); state = ""; }
    const suffix = error && (available || notice) ? t("（{msg}）", " ({msg})", { msg: error.message }) : "";
    setUpdateHeading(label, versionPill, suffix);
    if (state) updateRow.dataset.state = state; else delete updateRow.dataset.state;
    autoUpdate.parentNode.hidden = !canApply;
    autoUpdate.checked = config?.updates?.auto !== false;
    const checked = lastCheckAt ? t("上次检查 {time}", "Checked {time}", { time: new Date(lastCheckAt).toLocaleString([], { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) }) : "";
    const showApply = canApply && available && phase === "idle" && !pending;
    applyUpdateButton.hidden = !showApply;
    const channelHint = canApply ? t("通过 Homebrew 更新", "Managed by Homebrew")
      : available ? (brewCommand ? t("当前 {version} · 源码安装", "Current {version} · Source install", { version: current }) : t("这种安装方式需要手动更新", "Manual update required")) : "";
    updateHint.textContent = [channelHint, checked].filter(Boolean).join(" · ");
    updateActions.hidden = !updateHint.textContent && !showApply;
    const showManual = !canApply && available;
    updateCommandCard.hidden = !showManual;
    sourceFallback.hidden = !(showManual && brewCommand && command);
    if (showManual) {
      updateCommandTitle.replaceChildren();
      if (brewCommand) {
        updateCommandTitle.append(node("span", t("改用 Homebrew 安装", "Switch to Homebrew")), updateCommandBadge);
        primaryCopyText = brewCommand;
        updateCommandCode.textContent = brewCommand;
        updateCommandCopy.hidden = false;
        updateCommandDesc.textContent = t("粘贴到终端执行即可切换并自动接管后台服务，现有设置与数据完整保留。", "Run this in Terminal to migrate to Homebrew with automatic updates. Existing settings and data are preserved.");
        updateCommandDesc.hidden = false;
        if (command) {
          sourceCopyText = command;
          sourceFallbackCode.textContent = command;
        }
      } else if (command) {
        updateCommandTitle.append(node("span", t("在终端执行", "Run in Terminal")));
        primaryCopyText = command;
        updateCommandCode.textContent = command;
        updateCommandCopy.hidden = false;
        updateCommandDesc.hidden = true;
      } else {
        updateCommandTitle.append(node("span", t("到 Release 页面下载", "Download from Releases")));
        primaryCopyText = releasesUrl ?? "";
        updateCommandCode.textContent = releasesUrl ?? "";
        updateCommandCopy.hidden = !primaryCopyText;
        updateCommandDesc.hidden = true;
      }
    } else {
      primaryCopyText = "";
      sourceCopyText = "";
    }
    const notes = (notice?.notes || (available ? latest?.notes : "") || "").trim();
    renderReleaseNotes(updateNotesBody, notes);
    updateNotes.hidden = !notes;
    if (notice && notes) updateNotes.open = true;
    for (const item of controls) item.value.disabled = busy || !config || item.disabled();
    // 正在检查、升级或等待重启时轮询，直到状态落定；后台重启后整个面板会随新注入重建。
    clearTimeout(updatePoll);
    updatePoll = UPDATE_BUSY.includes(phase) || pending ? setTimeout(() => { void pollUpdate(); }, 3000) : null;
  }
  async function pollUpdate() {
    updatePoll = null;
    if (destroyed || element.hidden) return;
    try { renderUpdate(await call("companion.update.status", {})); } catch {
      if (!destroyed && !element.hidden) updatePoll = setTimeout(() => { void pollUpdate(); }, 3000);
    }
  }
  async function checkForUpdates() {
    if (busy || destroyed) return;
    setBusy(true);
    showMessage(t("正在检查更新…", "Checking for updates…"));
    try {
      const status = await call("companion.update.check", {});
      if (destroyed) return;
      renderUpdate(status);
      showMessage(status.error ? "" : status.available ? t("发现新版本 {version}", "Update {version} available", { version: status.latest.version }) : t("已是最新版本", "Already up to date"));
    } catch (error) { if (!destroyed) showMessage(errorMessage(error), true); }
    finally { if (!destroyed) setBusy(false); }
  }
  async function startUpdate() {
    if (busy || destroyed || !updateStatus?.canApply) return;
    setBusy(true);
    try {
      const status = await call("companion.update.apply", {});
      if (destroyed) return;
      renderUpdate(status);
      showMessage(t("正在后台更新，完成后自动重启后台服务", "Updating in background. Service will restart automatically."));
    } catch (error) { if (!destroyed) showMessage(errorMessage(error), true); }
    finally { if (!destroyed) setBusy(false); }
  }
  function acceptConfig(value) {
    if (!Number.isSafeInteger(value?.revision) || value.revision < 0) throw new Error(t("设置响应缺少有效版本，请重试", "Invalid config revision. Please retry."));
    config = value;
  }
  function errorMessage(error) {
    if (connection?.isConnected() === false && NO_REPLY_CODES.has(error?.code)) return DISCONNECTED_MESSAGE;
    if (error?.code === "BRIDGE_UNAVAILABLE") return t("后台连接不可用，请重试", "Background connection unavailable. Please retry.");
    if (["RPC_TIMEOUT", "TIMEOUT"].includes(error?.code)) return t("请求超时，请重试", "Request timed out. Please retry.");
    return error?.message || t("请求失败，请重试", "Request failed. Please retry.");
  }
  async function readSettings(notice = "") {
    const [settings, status, update] = await Promise.allSettled([
      call("companion.settings.get", {}), call("companion.agent.status", {}), call("companion.update.status", {})
    ]);
    if (destroyed) return;
    if (settings.status === "fulfilled") {
      acceptConfig(settings.value.config);
      catalog = settings.value.catalog;
      const nextHost = resolveHostInfo(settings.value.hostInfo ?? settings.value.host);
      if (nextHost) hostInfo = nextHost;
      renderConfig();
    } else config = null;
    renderUpdate(update.status === "fulfilled" ? update.value : null);
    // 打开设置即算看过「已更新」提示；本次面板里仍然显示，下次不再标红点。
    if (updateStatus?.notice) void call("companion.update.acknowledge", {}).then(next => { if (!destroyed) onUpdateStatus(next); }, () => {});
    if (status.status === "fulfilled") renderStatus(status.value);
    else { statusText.textContent = t("状态读取失败", "Failed to load status"); statusRow.dataset.state = "bad"; statusDetails.replaceChildren(); }
    if (settings.status === "rejected") throw settings.reason;
    if (status.status === "rejected") {
      showMessage([notice, errorMessage(status.reason)].filter(Boolean).join(t("；", "; ")), true);
      return;
    }
    showMessage(notice);
  }
  // 请求没有回音时先确认链路：后台已经恢复（请求是在断开期间发出、丢在了旧连接上）就自动再读一次；
  // 仍然断开就提示正在恢复，等连接恢复事件再读。自动重读只做一次，读成功后才重置，避免慢服务下反复重试。
  async function recoverAfter(error) {
    if (!connection || !NO_REPLY_CODES.has(error?.code)) return;
    const alive = await connection.check();
    if (destroyed || element.hidden) return;
    if (!alive) { showMessage(DISCONNECTED_MESSAGE, true); return; }
    if (autoReloaded) return;
    autoReloaded = true;
    reloadPending = true;
  }
  async function load(notice = "") {
    if (busy || destroyed) return;
    setBusy(true);
    showMessage(t("正在读取…", "Loading…"));
    try {
      await readSettings(typeof notice === "string" ? notice : "");
      autoReloaded = false;
    } catch (error) {
      if (destroyed) return;
      showMessage(errorMessage(error), true);
      await recoverAfter(error);
    } finally { if (!destroyed) setBusy(false); }
  }
  async function refreshStatus() {
    if (busy || destroyed) return;
    setBusy(true);
    showMessage(t("正在读取…", "Loading…"));
    try {
      const status = await call("companion.agent.status", {});
      if (!destroyed) { renderStatus(status); showMessage(); }
    } catch (error) {
      if (!destroyed) {
        statusText.textContent = t("状态读取失败", "Failed to load status");
        statusRow.dataset.state = "bad";
        statusDetails.replaceChildren();
        showMessage(errorMessage(error), true);
      }
    } finally { if (!destroyed) setBusy(false); }
  }
  async function save(patch) {
    if (busy || !config || destroyed) return;
    activeConfirmation?.cancel(false);
    setBusy(true);
    showMessage(t("正在保存…", "Saving…"));
    try {
      const result = await call("companion.settings.patch", { expectedRevision: config.revision, patch });
      if (destroyed) return;
      acceptConfig(result.config);
      renderConfig(patch.launch?.proxy?.port !== undefined);
      showMessage(t("已保存", "Saved"));
    } catch (error) {
      if (destroyed) return;
      if (error?.code === "CONFIG_CONFLICT") {
        config = null;
        try { await readSettings(t("配置已在别处修改，已刷新", "Settings changed elsewhere and were refreshed")); }
        catch (refreshError) { if (!destroyed) showMessage(errorMessage(refreshError), true); }
      } else {
        renderConfig(false);
        // 超时可能已写成功；重试先读取，不重放修改。
        config = null;
        showMessage(errorMessage(error), true);
        await recoverAfter(error);
      }
    } finally { if (!destroyed) setBusy(false); }
  }
  function cancelConfirmation() {
    confirming = false;
    confirmation.hidden = true;
    if (!element.hidden && !destroyed) restartButton.focus();
  }
  async function restart() {
    if (!confirming || busy || !config || destroyed) return;
    setBusy(true);
    showMessage(t("正在请求重启…", "Requesting restart…"));
    try {
      const result = await call("companion.codex.restart", { reason: "settings" });
      if (destroyed) return;
      if (!result.accepted) {
        const pair = RESTART_REFUSALS[result.reason] ?? ["请求未接受", "Request was rejected"];
        throw new Error(t("无法重启 {app}：{reason}", "Unable to restart {app}: {reason}", {
          app: hostName(),
          reason: t(pair[0], pair[1], { app: hostName() })
        }));
      }
      showMessage(t("已请求重启 {app}", "Restart requested for {app}", { app: hostName() }));
    } catch (error) { if (!destroyed) showMessage(errorMessage(error), true); }
    finally {
      if (!destroyed) {
        setBusy(false);
        cancelConfirmation();
      }
    }
  }
  function close() {
    if (destroyed || element.hidden) return;
    element.hidden = true;
    clearTimeout(updatePoll);
    updatePoll = null;
    activeConfirmation?.cancel(false);
    confirming = false;
    confirmation.hidden = true;
    onClose();
  }
  listen(element, "keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    if (drag) endDrag(false);
    else if (activeConfirmation && !busy) activeConfirmation.cancel();
    else if (confirming && !busy) cancelConfirmation();
    else close();
  });
  if (connection) {
    const unsubscribe = connection.subscribe((connected) => {
      if (destroyed || element.hidden) return;
      if (!connected) {
        if (!busy) showMessage(DISCONNECTED_MESSAGE, true);
        return;
      }
      if (busy) reloadPending = true;
      else void load();
    });
    listeners.push(unsubscribe);
  }
  setBusy(false);
  return {
    element,
    // notice：打开后显示的提示，例如页面因卸载插件重建后接着显示「已卸载 …」。
    open({ notice = "" } = {}) {
      if (destroyed || !element.hidden) return;
      element.hidden = false;
      closeButton.focus({ preventScroll: true });
      return load(notice);
    },
    close,
    addCard,
    setCardTitles(id, titles) {
      if (!id || !titles) return;
      titleMap.set(id, titles);
      if (config && !destroyed) renderConfig(false);
    },
    // 当前的提示文字（错误与进行中的提示不算），页面重建时带给新面板。
    notice: () => (busy || message.getAttribute("role") !== "status" ? "" : message.textContent),
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(updatePoll);
      for (const timer of copyTimers) clearTimeout(timer);
      copyTimers.clear();
      for (const cleanup of listeners) cleanup();
      element.remove();
    }
  };
}
