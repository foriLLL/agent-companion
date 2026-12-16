import { createTranslator } from "../../sdk/renderer.mjs";

export const titles = Object.freeze({ en: "To-do" });

// 取消、实例替换和卡片关闭都不是需要提示用户的失败。
const SILENT_CODES = new Set(["ABORTED", "RPC_CANCELLED", "RPC_STALE_GENERATION", "CARD_DISABLED"]);
const MAX_TEXT = 500;
const CHECK = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 8.4 6.8 11 12 5.4"/></svg>';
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
      --line:var(--cc-card-border,color-mix(in srgb,currentColor 9%,transparent));
      --line-strong:var(--cc-card-border-strong,color-mix(in srgb,currentColor 15%,transparent));
      --hover:var(--cc-card-hover,color-mix(in srgb,currentColor 5%,transparent));
      --accent:var(--cc-card-accent,#2563eb);--focus:var(--cc-card-focus,color-mix(in srgb,currentColor 30%,transparent));
      --radius:var(--cc-card-row-radius,8px);
      font-family:var(--cc-card-font,inherit);letter-spacing:-.006em;-webkit-font-smoothing:antialiased}
    *{box-sizing:border-box}
    .wrap{padding:10px calc(var(--cc-card-pad-x,13px) - 6px) 10px;font-size:12.5px;line-height:1.4}
    :host([data-has-slot-bar]) .wrap{padding-top:2px}
    :host([data-has-slot-bar]) header{display:none}
    header{display:flex;align-items:center;gap:6px;padding:0 6px 7px;min-height:22px}
    h2{margin:0;font-size:var(--cc-section-title-size,13px);font-weight:var(--cc-section-title-weight,600);color:var(--cc-section-title-color,inherit)}
    .count{font-size:11px;color:var(--muted);font-variant-numeric:tabular-nums}
    button{font:inherit;color:inherit;border:0;background:none;padding:0;cursor:pointer;letter-spacing:inherit}
    button:focus-visible,input:focus-visible{outline:2px solid var(--focus);outline-offset:-1px}
    svg{display:block;width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
    input{font:inherit;color:inherit;letter-spacing:inherit;min-width:0;border-radius:var(--radius)}
    .new{display:block;width:calc(100% - 8px);margin:0 4px 4px;padding:6px 9px;border:1px solid var(--line-strong);
      background:var(--cc-card-input-bg,transparent);outline:0}
    .new:focus{border-color:var(--focus)}
    .new::placeholder{color:var(--muted)}
    ul{list-style:none;margin:0;padding:0;display:grid;gap:1px}
    li{position:relative;display:flex;align-items:center;gap:6px;min-height:30px;padding:0 4px 0 2px;border-radius:var(--radius);transition:background-color .12s}
    li:hover,li:focus-within{background:var(--hover)}
    li[data-dragging]{opacity:.45}
    li[data-drop=before]{box-shadow:inset 0 2px 0 var(--accent)}
    li[data-drop=after]{box-shadow:inset 0 -2px 0 var(--accent)}
    .grip{flex:none;width:12px;color:var(--muted);opacity:0;cursor:grab}
    .grip svg{width:12px;height:12px;fill:currentColor;stroke:none}
    li:hover .grip{opacity:.7}
    .check{flex:none;display:grid;place-items:center;width:16px;height:16px;border:1.3px solid var(--line-strong);border-radius:50%;color:transparent}
    .check:hover{border-color:var(--muted)}
    .check svg{width:12px;height:12px;stroke-width:2}
    li[data-done] .check{background:var(--accent);border-color:var(--accent);color:var(--cc-card-bg,#fff)}
    .text{flex:1;min-width:0;padding:6px 2px;overflow-wrap:anywhere;cursor:text}
    li[data-done] .text{color:var(--muted);text-decoration:line-through;text-decoration-color:color-mix(in srgb,currentColor 50%,transparent)}
    .edit{flex:1;margin:2px 0;padding:4px 6px;border:1px solid var(--focus);background:var(--cc-card-input-bg,transparent);outline:0}
    .del{flex:none;display:grid;place-items:center;width:22px;height:22px;border-radius:6px;color:var(--muted);opacity:0}
    li:hover .del,.del:focus-visible{opacity:1}
    .del:hover{background:var(--hover);color:var(--cc-danger,#c42b25)}
    .foot{display:flex;align-items:center;justify-content:space-between;padding:6px 6px 0;font-size:11px;color:var(--muted)}
    .foot button{padding:2px 6px;border-radius:6px}
    .foot button:hover{background:var(--hover);color:inherit}
    .empty,.notice{margin:0;padding:6px 6px 2px;font-size:11.5px;color:var(--muted)}
    .notice{color:var(--cc-warn,#9f4f0c)}
    [hidden]{display:none!important}
    @media (prefers-reduced-motion:reduce){*{transition:none!important}}
  </style><div class="wrap"><header><h2></h2><span class="count"></span></header>
    <input class="new" type="text" enterkeyhint="done" autocomplete="off" spellcheck="false">
    <ul></ul><p class="empty" hidden></p>
    <div class="foot" hidden><span class="done-count"></span><button type="button" class="clear"></button></div>
    <p class="notice" role="status" hidden></p></div>`;
  const $ = (selector) => root.querySelector(selector);
  const input = $(".new");
  const list = $("ul");
  const empty = $(".empty");
  const foot = $(".foot");
  const doneCount = $(".done-count");
  const clear = $(".clear");
  const notice = $(".notice");
  const count = $(".count");
  $("h2").textContent = title;
  input.placeholder = t("添加待办，回车保存", "Add a to-do, press Enter");
  input.maxLength = MAX_TEXT;
  clear.textContent = t("清除已完成", "Clear completed");
  empty.textContent = t("还没有待办。", "Nothing to do yet.");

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
    list.replaceChildren(...items.map(row));
    empty.hidden = !loaded || items.length > 0;
    foot.hidden = done === 0;
    doneCount.textContent = t("已完成 {n}", "{n} completed", { n: done });
    count.textContent = open ? String(open) : "";
    setHeader?.({ title, summary: loaded && items.length ? t("{n} 项未完成", "{n} open", { n: open }) : "" });
    if (focusRow) list.querySelector(`li[data-id="${focusRow}"] .${focusPart?.split(" ")[0] || "check"}`)?.focus();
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
    li.append(grip, check, text, del);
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
    list.querySelector(`li[data-id="${id}"] .text`)?.focus();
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

  effects.listen(input, "keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    const value = input.value.replace(/\s+/g, " ").trim();
    if (!value) return;
    input.value = "";
    void call("add", { text: value });
  });

  effects.listen(list, "click", (event) => {
    const li = event.target.closest("li");
    if (!li || editing) return;
    const { id } = li.dataset;
    if (event.target.closest(".check")) void call("update", { id, done: !li.hasAttribute("data-done") });
    else if (event.target.closest(".del")) void call("remove", { id });
    else if (event.target.closest(".text")) startEdit(li);
  });

  effects.listen(list, "keydown", (event) => {
    if (event.isComposing) return;
    if (editing && event.target === editing.field) {
      if (event.key === "Enter") { event.preventDefault(); finishEdit(true); }
      else if (event.key === "Escape") { event.preventDefault(); finishEdit(false); }
      return;
    }
    const li = event.target.closest("li");
    if (!li) return;
    if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      nudge(li.dataset.id, event.key === "ArrowUp" ? -1 : 1);
    } else if (event.key === "Enter" && event.target.classList.contains("text")) {
      event.preventDefault();
      startEdit(li);
    }
  });

  effects.listen(list, "focusout", (event) => {
    if (editing && event.target === editing.field) finishEdit(true);
  });

  // 拖拽排序（HTML5 DnD，只在本卡 ShadowRoot 内）：落在目标行上半部插到它前面，下半部插到它后面。
  const clearDrop = () => list.querySelectorAll("[data-drop]").forEach((node) => node.removeAttribute("data-drop"));
  const dropSide = (li, event) => {
    const box = li.getBoundingClientRect();
    return event.clientY < box.top + box.height / 2 ? "before" : "after";
  };
  effects.listen(list, "dragstart", (event) => {
    const li = event.target.closest?.("li");
    if (!li || editing) { event.preventDefault(); return; }
    dragId = li.dataset.id;
    li.dataset.dragging = "";
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", li.querySelector(".text")?.textContent ?? "");
  });
  effects.listen(list, "dragover", (event) => {
    const li = event.target.closest?.("li");
    if (!dragId || !li) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const side = li.dataset.id === dragId ? "" : dropSide(li, event);
    if (li.dataset.drop === side) return;
    clearDrop();
    if (side) li.dataset.drop = side;
  });
  effects.listen(list, "dragleave", (event) => {
    if (!list.contains(event.relatedTarget)) clearDrop();
  });
  effects.listen(list, "drop", (event) => {
    const li = event.target.closest?.("li");
    const id = dragId;
    clearDrop();
    if (!id || !li || li.dataset.id === id) return;
    event.preventDefault();
    const side = dropSide(li, event);
    const beforeId = side === "before" ? li.dataset.id : (li.nextElementSibling?.dataset.id ?? null);
    if (beforeId === id) return;
    void call("move", { id, beforeId });
  });
  effects.listen(list, "dragend", () => {
    dragId = null;
    clearDrop();
    list.querySelector("[data-dragging]")?.removeAttribute("data-dragging");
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
