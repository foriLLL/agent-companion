import { createTranslator } from "../../sdk/renderer.mjs";

export const titles = Object.freeze({ en: "To-do" });

// 取消、实例替换和卡片关闭都不是需要提示用户的失败。
const SILENT_CODES = new Set(["ABORTED", "RPC_CANCELLED", "RPC_STALE_GENERATION", "CARD_DISABLED"]);
const MAX_TEXT = 500;
const CHECK = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 8.4 6.8 11 12 5.4"/></svg>';
const PLUS = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6"/></svg>';
const CROSS = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>';
const GRIP = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="6" cy="4" r="1"/><circle cx="10" cy="4" r="1"/><circle cx="6" cy="8" r="1"/><circle cx="10" cy="8" r="1"/><circle cx="6" cy="12" r="1"/><circle cx="10" cy="12" r="1"/></svg>';

/**
 * 待办：一个扁平清单，全部数据在后台（三个宿主共用一个文件）。
 * 每次操作都用后台返回的最新清单整体重绘；卡片重新可见或窗口回到前台时重读一次，不轮询。
 */
export function mount({ root, rpc, effects, signal, setHeader, locale = "zh-CN" }) {
  const t = createTranslator(locale);
  const doc = root.ownerDocument;
  const title = t("待办", "To-do");
  setHeader?.({ title });
  root.innerHTML = `<style>
    :host{display:block;--muted:var(--cc-card-fg-muted,color-mix(in srgb,currentColor 52%,transparent));
      --line-strong:var(--cc-card-border-strong,color-mix(in srgb,currentColor 16%,transparent));
      --hover:var(--cc-card-hover,color-mix(in srgb,currentColor 4.5%,transparent));
      --accent:var(--cc-card-accent,#2563eb);--focus:var(--cc-card-focus,color-mix(in srgb,currentColor 35%,transparent));
      --radius:var(--cc-card-row-radius,8px);
      font-family:var(--cc-card-font,inherit);letter-spacing:-.006em;-webkit-font-smoothing:antialiased}
    *{box-sizing:border-box}
    .wrap{padding:10px calc(var(--cc-card-pad-x,13px) - 6px) 12px;font-size:12.5px;line-height:18px}
    :host([data-has-slot-bar]) .wrap{padding-top:var(--cc-card-body-pad-top,8px)}
    :host([data-has-slot-bar]) header{display:none}
    header{display:flex;align-items:center;gap:6px;padding:0 8px 7px;min-height:22px}
    h2{margin:0;font-size:var(--cc-section-title-size,13px);font-weight:var(--cc-section-title-weight,600);color:var(--cc-section-title-color,inherit)}
    .count{font-size:11px;color:var(--muted);font-variant-numeric:tabular-nums}
    button{font:inherit;color:inherit;border:0;background:none;padding:0;cursor:pointer;letter-spacing:inherit}
    button:focus-visible,.text:focus-visible{outline:2px solid var(--focus);outline-offset:-2px;border-radius:5px}
    svg{display:block;width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round}
    ul{list-style:none;margin:0;padding:0;display:grid;gap:1px}
    /* 行与任务看板条目同一套：8px 圆角、悬停底色；勾选框列对齐标题栏的折叠箭头，文字列对齐标题文字。 */
    li,.add{position:relative;display:flex;align-items:flex-start;gap:5.5px;min-height:30px;padding:0 5px 0 3.5px;
      border-radius:var(--radius);transition:background-color .12s ease}
    li:hover,li:focus-within,.add:hover:not(:focus-within){background:var(--hover)}
    li[data-dragging]{opacity:.45}
    li[data-drop=before]{box-shadow:inset 0 1.5px 0 var(--accent)}
    li[data-drop=after]{box-shadow:inset 0 -1.5px 0 var(--accent)}
    .check,.plus{flex:none;display:grid;place-items:center;width:14px;height:14px;margin-top:8px}
    .check{border:1.2px solid color-mix(in srgb,var(--muted) 62%,transparent);border-radius:50%;color:transparent;
      transition:border-color .12s ease,background-color .12s ease}
    .check:hover{border-color:var(--muted)}
    .check svg{width:10px;height:10px;stroke-width:2}
    li[data-done] .check{background:var(--accent);border-color:var(--accent);color:var(--cc-card-bg,#fff)}
    .plus{color:var(--muted)}
    .plus svg{width:13px;height:13px}
    .text,input{flex:1;min-width:0;padding:6px 0;font:inherit;line-height:18px;color:inherit;letter-spacing:inherit}
    .text{overflow-wrap:anywhere;cursor:text}
    li[data-done] .text{color:var(--muted);text-decoration:line-through;text-decoration-color:color-mix(in srgb,currentColor 45%,transparent)}
    /* 输入：无边框透明底，聚焦时只有一条 1px 的宿主 ring 细线。 */
    input{margin:0;border:0;border-radius:0;background:none;outline:0}
    input:focus{box-shadow:inset 0 -1px 0 color-mix(in srgb,var(--focus) 60%,transparent)}
    input::placeholder{color:var(--muted);opacity:1}
    .add:hover input::placeholder{color:var(--cc-card-fg-secondary,var(--muted))}
    .add:focus-within .plus{color:inherit}
    .grip,.del{flex:none;display:grid;place-items:center;height:18px;margin-top:6px;color:var(--muted);opacity:0;transition:opacity .12s ease}
    .grip{width:12px;cursor:grab}
    .grip svg{width:12px;height:12px;fill:currentColor;stroke:none}
    .del{width:18px;border-radius:5px}
    .del svg{width:12px;height:12px}
    li:hover .grip{opacity:.55}
    li:hover .del,.del:focus-visible{opacity:1}
    .del:hover{background:var(--hover);color:var(--cc-danger,#c42b25)}
    .foot{display:flex;align-items:center;justify-content:space-between;margin-top:2px;padding:0 5px 0 23px;min-height:22px;
      font-size:11px;color:var(--muted);font-variant-numeric:tabular-nums}
    .foot button{padding:1px 5px;margin-right:-5px;border-radius:5px;transition:background-color .12s ease,color .12s ease}
    .foot button:hover{background:var(--hover);color:var(--cc-card-fg,currentColor)}
    .notice{margin:2px 0 0;padding:0 5px 0 23px;font-size:11px;color:var(--cc-warn,#9f4f0c)}
    [hidden]{display:none!important}
    @media (prefers-reduced-motion:reduce){*{transition:none!important}}
  </style><div class="wrap"><header><h2></h2><span class="count"></span></header>
    <ul class="open"></ul>
    <label class="add"><span class="plus">${PLUS}</span><input class="new" type="text" enterkeyhint="done" autocomplete="off" spellcheck="false"></label>
    <ul class="done"></ul>
    <div class="foot" hidden><span class="done-count"></span><button type="button" class="clear"></button></div>
    <p class="notice" role="status" hidden></p></div>`;
  const $ = (selector) => root.querySelector(selector);
  const input = $(".new");
  const body = $(".wrap");
  const openList = $(".open");
  const doneList = $(".done");
  const foot = $(".foot");
  const doneCount = $(".done-count");
  const clear = $(".clear");
  const notice = $(".notice");
  const count = $(".count");
  const idleHint = t("添加待办", "Add a to-do");
  $("h2").textContent = title;
  input.placeholder = idleHint;
  input.maxLength = MAX_TEXT;
  clear.textContent = t("清除已完成", "Clear completed");

  let items = [];
  let revision = -1;
  let loaded = false;
  let editing = null;
  let dragId = null;
  let queue = Promise.resolve();

  function say(text = "") {
    notice.textContent = text;
    notice.hidden = !text;
  }

  function accept(result) {
    if (signal.aborted || !result || !Array.isArray(result.items)) return;
    // 并发的旧回包（例如重读晚于一次修改返回）不覆盖新数据。
    if (Number.isSafeInteger(result.revision) && result.revision < revision) return;
    revision = result.revision;
    items = result.items;
    loaded = true;
    render();
  }

  function fail(error) {
    if (signal.aborted || SILENT_CODES.has(error?.code)) return;
    say(error?.code === "FILE_LOCKED"
      ? t("待办正被另一处修改，请稍后再试", "To-dos are being saved elsewhere. Try again.")
      : t("操作失败：{msg}", "Failed: {msg}", { msg: error?.message || t("后台服务出错", "Background service error") }));
  }

  // 修改按顺序一条条发：后一条看到的一定是前一条写完的结果。
  function call(method, params) {
    say();
    const run = queue.then(() => rpc(method, params)).then(accept, fail);
    queue = run;
    return run;
  }

  function reload() {
    if (!signal.aborted) void call("list");
  }

  function element(tag, className, html) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (html) node.innerHTML = html;
    return node;
  }

  function render() {
    // 正在编辑时不重绘，避免冲掉输入框；结束编辑后会补一次。
    if (editing) return;
    const active = root.activeElement;
    const focusRow = active?.closest?.("li")?.dataset.id;
    const focusPart = active?.className;
    const open = items.filter((item) => !item.done).length;
    const done = items.length - open;
    openList.replaceChildren(...items.filter((item) => !item.done).map(row));
    doneList.replaceChildren(...items.filter((item) => item.done).map(row));
    foot.hidden = done === 0;
    doneCount.textContent = t("已完成 {n}", "{n} completed", { n: done });
    count.textContent = open ? String(open) : "";
    // 与任务看板一致：标题后直接跟未完成数；全部完成时不显示数字，只在右侧给一个弱化的完成态。
    setHeader?.({ title: open ? `${title} ${open}` : title, summary: loaded && items.length && !open ? t("全部完成", "All done") : "" });
    if (focusRow) body.querySelector(`li[data-id="${focusRow}"] .${focusPart?.split(" ")[0] || "check"}`)?.focus();
  }

  function row(item) {
    const li = element("li");
    li.dataset.id = item.id;
    li.draggable = true;
    if (item.done) li.dataset.done = "";
    const grip = element("span", "grip", GRIP);
    grip.title = t("拖动排序（Alt+↑/↓）", "Drag to reorder (Alt+↑/↓)");
    const check = element("button", "check", CHECK);
    check.type = "button";
    check.setAttribute("role", "checkbox");
    check.setAttribute("aria-checked", String(item.done));
    check.setAttribute("aria-label", item.text);
    const text = element("span", "text");
    text.textContent = item.text;
    text.tabIndex = 0;
    text.title = t("点击编辑", "Click to edit");
    const del = element("button", "del", CROSS);
    del.type = "button";
    del.setAttribute("aria-label", t("删除", "Delete"));
    del.title = t("删除", "Delete");
    li.append(check, text, grip, del);
    return li;
  }

  function startEdit(li) {
    const item = items.find((entry) => entry.id === li.dataset.id);
    if (!item || editing) return;
    const field = element("input", "edit");
    field.type = "text";
    field.value = item.text;
    field.maxLength = MAX_TEXT;
    field.spellcheck = false;
    editing = { id: item.id, field };
    li.draggable = false;
    li.querySelector(".text").replaceWith(field);
    field.focus();
    field.select();
  }

  function finishEdit(save) {
    if (!editing) return;
    const { id, field } = editing;
    editing = null;
    const value = field.value.replace(/\s+/g, " ").trim();
    const item = items.find((entry) => entry.id === id);
    // 清空等同于取消：删除请用 × 按钮，避免误删。先在本地换上新文字，后台回包再整体校正。
    if (save && item && value && value !== item.text) {
      items = items.map((entry) => (entry === item ? { ...entry, text: value } : entry));
      void call("update", { id, text: value });
    }
    render();
    body.querySelector(`li[data-id="${id}"] .text`)?.focus();
  }

  // 把 id 挪到同组相邻位置：offset -1 上移、+1 下移。
  function nudge(id, offset) {
    const index = items.findIndex((entry) => entry.id === id);
    const item = items[index];
    const neighbor = items[index + offset];
    if (!item || !neighbor || neighbor.done !== item.done) return;
    const beforeId = offset < 0 ? neighbor.id : (items[index + 2]?.done === item.done ? items[index + 2].id : null);
    void call("move", { id, beforeId });
  }

  // 新增行：回车保存后留在输入态，方便连续添加；Esc 清空并退出，失焦也退出（已输入的文字保留）。
  effects.listen(input, "keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      input.value = "";
      input.blur();
      return;
    }
    if (event.key !== "Enter") return;
    event.preventDefault();
    const value = input.value.replace(/\s+/g, " ").trim();
    if (!value) return;
    input.value = "";
    void call("add", { text: value });
  });
  effects.listen(input, "focus", () => { input.placeholder = t("输入后回车保存，Esc 退出", "Type, then Enter to save · Esc to exit"); });
  effects.listen(input, "blur", () => { input.placeholder = idleHint; });

  const rowOf = (node) => node?.closest?.("li[data-id]");
  effects.listen(body, "click", (event) => {
    const li = rowOf(event.target);
    if (!li || editing) return;
    const { id } = li.dataset;
    if (event.target.closest(".check")) void call("update", { id, done: !li.hasAttribute("data-done") });
    else if (event.target.closest(".del")) void call("remove", { id });
    else if (event.target.closest(".text")) startEdit(li);
  });

  effects.listen(body, "keydown", (event) => {
    if (event.isComposing || event.target === input) return;
    if (editing && event.target === editing.field) {
      if (event.key === "Enter") { event.preventDefault(); finishEdit(true); }
      else if (event.key === "Escape") { event.preventDefault(); finishEdit(false); }
      return;
    }
    const li = rowOf(event.target);
    if (!li) return;
    if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      nudge(li.dataset.id, event.key === "ArrowUp" ? -1 : 1);
    } else if (event.key === "Enter" && event.target.classList.contains("text")) {
      event.preventDefault();
      startEdit(li);
    }
  });

  effects.listen(body, "focusout", (event) => {
    if (editing && event.target === editing.field) finishEdit(true);
  });

  // 拖拽排序（HTML5 DnD，只在本卡 ShadowRoot 内）：落在目标行上半部插到它前面，下半部插到它后面。
  const clearDrop = () => body.querySelectorAll("[data-drop]").forEach((node) => node.removeAttribute("data-drop"));
  const dropSide = (li, event) => {
    const box = li.getBoundingClientRect();
    return event.clientY < box.top + box.height / 2 ? "before" : "after";
  };
  effects.listen(body, "dragstart", (event) => {
    const li = rowOf(event.target);
    if (!li || editing) { event.preventDefault(); return; }
    dragId = li.dataset.id;
    li.dataset.dragging = "";
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", li.querySelector(".text")?.textContent ?? "");
  });
  effects.listen(body, "dragover", (event) => {
    const li = rowOf(event.target);
    if (!dragId || !li) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const side = li.dataset.id === dragId ? "" : dropSide(li, event);
    if (li.dataset.drop === side) return;
    clearDrop();
    if (side) li.dataset.drop = side;
  });
  effects.listen(body, "dragleave", (event) => {
    if (!body.contains(event.relatedTarget)) clearDrop();
  });
  effects.listen(body, "drop", (event) => {
    const li = rowOf(event.target);
    const id = dragId;
    clearDrop();
    if (!id || !li || li.dataset.id === id) return;
    event.preventDefault();
    const side = dropSide(li, event);
    const beforeId = side === "before" ? li.dataset.id : (li.nextElementSibling?.dataset.id ?? null);
    if (beforeId === id) return;
    void call("move", { id, beforeId });
  });
  effects.listen(body, "dragend", () => {
    dragId = null;
    clearDrop();
    body.querySelector("[data-dragging]")?.removeAttribute("data-dragging");
  });

  effects.listen(clear, "click", () => { void call("clearDone"); });
  // 其它宿主改过之后，这里回到前台就能看到：只在窗口获得焦点时重读，不轮询。
  if (doc.defaultView) effects.listen(doc.defaultView, "focus", reload);
  reload();
  return {
    visibilityChanged({ visible }) { if (visible) reload(); },
    dispose() { root.replaceChildren(); }
  };
}
