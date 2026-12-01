// 快捷键在任务看板的会话之间切换，手感照 macOS ⌘Tab：按住 Option（可改成 Control）连按 Tab 选择，松开切过去；
// 快速点按不弹面板，直接回到上一个会话。Shift+Tab 与方向键反向，数字键直达，Esc 取消；
// 面板里按 W 把选中的会话移出看板、Z 撤销。同一个修饰键加 J 直接跳到需要你处理的会话。
// 顺序按最近在 Codex 里打开的先后；面板放在平台的顶层浮层里，卡片抽屉收起时也能弹出。
// 只在 macOS 上启用：Linux 桌面环境自己占用 Alt+Tab 切窗口，Ctrl+Tab 又是 Codex 的切换标签页。

import { createTranslator } from "../../sdk/renderer.mjs";

// 按住超过这么久才弹出面板，快速点按时不闪一下。
export const SHOW_DELAY_MS = 150;
const MAX_RECENT = 100;
// 修饰键 → 事件上的字段与按键提示里的符号。
export const MODIFIERS = Object.freeze({ alt: { field: "altKey", symbol: "⌥" }, ctrl: { field: "ctrlKey", symbol: "⌃" } });
export const modifierOf = (value) => (value === "ctrl" ? "ctrl" : "alt");

export const isMac = (platform) => /mac|darwin/i.test(String(platform ?? ""));

/** 记一次打开：移到最前，去重并限长。没变化时返回原数组。 */
export function touchRecent(recent, id) {
  if (!id || recent[0] === id) return recent;
  return [id, ...recent.filter((item) => item !== id)].slice(0, MAX_RECENT);
}

/** 合并两份最近记录：first 里的在前（本页刚记下的），second 里其余的按原顺序接在后面。 */
export function mergeRecent(first, second) {
  const seen = new Set(first);
  return [...first, ...second.filter((id) => typeof id === "string" && !seen.has(id) && seen.add(id))].slice(0, MAX_RECENT);
}

/** 最近打开过的在前（越近越前），没打开过的按传入的看板顺序排在后面。 */
export function orderByRecent(tasks, recent) {
  const rank = new Map(recent.map((id, index) => [id, index]));
  return tasks.map((task, index) => ({ task, index, rank: rank.get(task.threadId) ?? Infinity }))
    .sort((a, b) => (a.rank === b.rank ? a.index - b.index : a.rank - b.rank))
    .map(({ task }) => task);
}

const held = (event, modifier) => Boolean(event[MODIFIERS[modifier].field]);
// 只按了选定的修饰键（可再加 Shift）：带 ⌘ 或另一个修饰键的组合、输入法组字中的按键都不算。
const clean = (event, modifier) => held(event, modifier) && !event.metaKey && !event[MODIFIERS[modifier === "alt" ? "ctrl" : "alt"].field] && !event.isComposing;
const isTrigger = (event, modifier) => (event.key === "Tab" || event.code === "Tab") && clean(event, modifier);
// 按物理键位认 J：按住 Option 时 event.key 是 ∆ 之类的特殊字符。
const isJump = (event, modifier) => event.code === "KeyJ" && !event.shiftKey && clean(event, modifier);

/**
 * 按键状态机，不碰 DOM。phase：idle（没按）→ held（按住修饰键、面板还没弹出）→ open（面板已弹出）。
 * keydown / keyup 返回 true 表示这次按键归切换器处理，调用方要拦下，不再交给 Codex。
 * items() 给出按最近使用排好的条目；current() 给出当前会话对应的条目 id（不在列表里为 null）。
 * modifier() 返回 "alt" | "ctrl"；jump() 处理「修饰键 + J」；remove(item) / undo() 处理面板里的 W / Z，返回是否生效。
 */
export function createSwitchController({
  items, current = () => null, pick, prepare = () => {}, schedule, onChange = () => {}, enabled = () => true, platform,
  modifier = () => "alt", jump = null, remove = null, undo = null
}) {
  const mac = isMac(platform);
  let phase = "idle";
  let list = [];
  let selected = null;
  let holding = "alt";
  let cancelShow = null;
  const wrap = (index) => ((index % list.length) + list.length) % list.length;
  const indexOf = (id = selected) => list.findIndex((task) => task.threadId === id);

  function reset() {
    cancelShow?.();
    cancelShow = null;
    const was = phase;
    phase = "idle";
    list = [];
    selected = null;
    if (was !== "idle") onChange();
  }
  function show() {
    if (phase !== "held") return;
    cancelShow?.();
    cancelShow = null;
    phase = "open";
  }
  function start(direction, mod) {
    const next = items();
    if (!next.length) return false;
    list = next;
    holding = mod;
    // 当前会话在列表里就从它的后一个（反向为前一个）开始；不在列表里，正向从最近的一个、反向从最后一个开始。
    const here = indexOf(current());
    selected = list[wrap((here >= 0 ? here : direction > 0 ? -1 : 0) + direction)].threadId;
    phase = "held";
    cancelShow = schedule(() => { cancelShow = null; show(); onChange(); }, SHOW_DELAY_MS);
    // 抽屉收起时看板不实时同步，先用已有数据显示，同时请卡片刷新一次。
    prepare();
    onChange();
    return true;
  }
  function commit() {
    const task = list[indexOf()];
    reset();
    if (task) pick(task);
  }

  return {
    get phase() { return phase; },
    get list() { return list; },
    get selected() { return selected; },
    get modifier() { return phase === "idle" ? modifierOf(modifier()) : holding; },
    keydown(event) {
      if (phase === "idle") {
        if (!mac || !enabled()) return false;
        const mod = modifierOf(modifier());
        if (isTrigger(event, mod)) return start(event.shiftKey ? -1 : 1, mod);
        if (!jump || !isJump(event, mod)) return false;
        // 按住不放的自动重复只拦下，不连跳。
        if (!event.repeat) jump();
        return true;
      }
      // 松开修饰键时漏了 keyup（例如焦点短暂离开），下一次按键补上。
      if (!held(event, holding)) { commit(); return true; }
      const digit = /^Digit([1-9])$/.exec(event.code ?? "");
      if (digit) {
        const task = list[Number(digit[1]) - 1];
        if (task) { selected = task.threadId; commit(); }
        return true;
      }
      const delta = event.key === "Tab" ? (event.shiftKey ? -1 : 1)
        : event.key === "ArrowDown" || event.key === "ArrowRight" ? 1
          : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
      if (delta) {
        selected = list[wrap(indexOf() + delta)].threadId;
        show();
        onChange();
      } else if (event.key === "Enter") commit();
      else if (event.key === "Escape") reset();
      // 移出与撤销只在看得见面板时生效，免得盲按误删。
      else if (phase === "open" && !event.repeat && event.code === "KeyW") { const task = list[indexOf()]; if (task) remove?.(task); }
      else if (phase === "open" && !event.repeat && event.code === "KeyZ") undo?.();
      // 其余按键也一律拦下：按住 Option 时敲字母会在输入框里打出特殊字符。
      return true;
    },
    keyup(event) {
      if (phase === "idle") return false;
      if (!held(event, holding)) commit();
      return true;
    },
    cancel: reset,
    hover(id) {
      if (phase !== "open" || id === selected || indexOf(id) < 0) return;
      selected = id;
      onChange();
    },
    choose(id) {
      if (phase === "idle" || indexOf(id) < 0) return;
      selected = id;
      commit();
    },
    // 面板开着时看板数据更新：顺序保持不动，只换条目内容；新加入的排到最后，被移出的去掉。
    refresh() {
      if (phase === "idle") return;
      const fresh = items();
      const byId = new Map(fresh.map((task) => [task.threadId, task]));
      const at = Math.max(0, indexOf());
      const next = list.map((task) => byId.get(task.threadId)).filter(Boolean);
      const kept = new Set(next.map((task) => task.threadId));
      for (const task of fresh) if (!kept.has(task.threadId)) next.push(task);
      if (!next.length) { reset(); return; }
      list = next;
      if (indexOf() < 0) selected = list[Math.min(at, list.length - 1)].threadId;
      onChange();
    }
  };
}

const PANEL_STYLE = `
  .backdrop{position:fixed;inset:0;pointer-events:auto}
  .backdrop[hidden]{display:none}
  .panel{position:fixed;left:50%;top:46%;width:min(468px,calc(100vw - 48px));max-height:min(560px,calc(100vh - 96px));
    display:flex;flex-direction:column;padding:0;border-radius:min(var(--cc-card-radius,var(--hg-panel-radius,16px)),16px);overflow:hidden;transform:translate(-50%,-50%);
    color:var(--cc-card-fg,var(--color-token-text-primary,CanvasText));
    background:var(--cc-card-bg,var(--color-token-dropdown-background,Canvas));
    box-shadow:0 0 0 .5px var(--cc-card-border,var(--color-token-border-heavy,color-mix(in srgb,currentColor 14%,transparent))),0 18px 50px rgba(0,0,0,.22),0 3px 10px rgba(0,0,0,.08);
    font-family:var(--cc-card-font,var(--hg-font-family,-apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif));font-size:13px;line-height:1.4;
    letter-spacing:-.006em;-webkit-font-smoothing:antialiased;-webkit-app-region:no-drag;animation:pop .16s var(--ease) both}
  .panel *,.flash{box-sizing:border-box}
  ul{position:relative;min-height:0;list-style:none;margin:0;padding:6px;display:grid;gap:2px;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin}
  /* 方案 3（看板同源）：内缩居中圆头色条不碰圆角 + 左侧紧凑居中状态列 + 纯中性选中底 + 右侧键帽反白。 */
  .item{--task:#8b8d98;position:relative;display:grid;grid-template-columns:var(--sw-state-w,40px) minmax(0,1fr) auto;column-gap:10px;align-items:center;
    padding:8px 10px 8px 14px;border-radius:var(--cc-card-row-radius,8px);cursor:default}
  .item::before{content:"";position:absolute;left:5px;top:50%;width:3px;height:16px;transform:translateY(-50%);border-radius:999px;
    background:var(--task);opacity:.62;pointer-events:none;transition:opacity .12s ease,height .12s ease}
  .item[data-outside]::before{opacity:.28}
  .item:hover:not([aria-selected=true]){background:var(--hover)}
  .item[aria-selected=true]{background:var(--active)}
  .item[aria-selected=true]::before{opacity:1;height:22px}
  .item[aria-selected=true] .name{font-weight:600}
  .sw-state{align-self:center;min-height:17px;max-width:100%;min-width:0;display:inline-flex;align-items:center;gap:4px;font-size:11px;font-weight:500;line-height:1;white-space:nowrap;color:var(--muted)}
  .sw-state .state-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .sw-state[data-tone=warn]{color:var(--attention)}
  .sw-state[data-tone=warn-read]{color:var(--attention);font-weight:400}
  .sw-state[data-tone=danger]{color:var(--danger)}
  .sw-state[data-tone=accent]{color:var(--running)}
  .sw-state[data-tone=quiet]{color:var(--muted);font-weight:400}
  .item .title{display:flex;align-items:center;gap:8px;min-width:0}
  .item .name{flex:1;min-width:0}
  .item .when{flex:none;font-size:11px;color:var(--muted);white-space:nowrap;font-variant-numeric:tabular-nums}
  .item .progress{margin-top:6px}
  .key{align-self:center;min-width:20px;height:20px;padding:0 5px;border-radius:5.5px;font:500 10.5px/20px ui-monospace,SFMono-Regular,Menlo,monospace;
    text-align:center;color:var(--muted);box-shadow:inset 0 0 0 1px var(--line)}
  .item[aria-selected=true] .key{background:var(--cc-card-fg,var(--color-token-text-primary,CanvasText));
    color:var(--cc-card-bg,var(--color-token-dropdown-background,Canvas));box-shadow:none}
  footer{display:flex;flex-wrap:wrap;justify-content:center;column-gap:14px;row-gap:2px;padding:7px 10px;border-top:1px solid var(--line);
    background:color-mix(in srgb,currentColor 2.8%,transparent);font-size:11.5px;color:var(--muted);white-space:nowrap}
  footer .notice{color:var(--text);white-space:normal;text-align:center}
  kbd{font:inherit;font-weight:600;color:var(--cc-card-fg,var(--color-token-text-primary,CanvasText))}
  .flash{position:fixed;left:50%;top:18%;max-width:calc(100vw - 48px);display:inline-flex;align-items:center;gap:7px;padding:7px 14px;border-radius:999px;transform:translateX(-50%);
    color:var(--cc-card-fg,var(--color-token-text-primary,CanvasText));
    background:var(--cc-card-bg,var(--color-token-dropdown-background,Canvas));
    box-shadow:0 0 0 .5px var(--cc-card-border,var(--color-token-border-heavy,color-mix(in srgb,currentColor 14%,transparent))),0 12px 32px rgba(0,0,0,.18),0 2px 8px rgba(0,0,0,.06);
    font:500 12.5px/1.4 var(--cc-card-font,var(--hg-font-family,-apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif));pointer-events:none;animation:drop .18s var(--ease,cubic-bezier(.22,1,.36,1)) both}
  .flash::before{content:"";width:6px;height:6px;border-radius:50%;flex:none;background:var(--muted,color-mix(in srgb,currentColor 45%,transparent))}
  .flash[hidden]{display:none}
  @keyframes pop{from{opacity:0;transform:translate(-50%,-50%) scale(.97)}}
  @keyframes drop{from{opacity:0;transform:translate(-50%,-6px)}}
  @media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
`;
const FLASH_MS = 1600;

/**
 * 把状态机接到页面上：窗口捕获阶段监听按键（先于 Codex 自己的快捷键），面板画在 overlay.root 里。
 * style 是条目共用的样式（含 .panel 上要用的颜色变量）；renderItem(task, item) 往 li 里填条目内容。
 * 返回的 notice(text) 在面板底部临时换成一句说明（面板关闭即清除）；flash(text) 在窗口上方短暂提示一句。
 */
export function createSwitcher({ doc, overlay, effects, style = "", renderItem, platform, locale = "zh-CN", ...options }) {
  const t = createTranslator(locale);
  const view = doc.defaultView;
  const nav = view?.navigator;
  let panel = null;
  let shown = null;
  let notice = "";
  let stopFlash = null;
  const controller = createSwitchController({
    ...options, platform: platform ?? nav?.userAgentData?.platform ?? nav?.platform,
    schedule: (fn, ms) => effects.timeout(fn, ms), onChange: () => paint()
  });

  function build() {
    const root = overlay.root;
    const stateWidth = locale === "en" ? ".panel{--sw-state-w:60px}" : "";
    root.innerHTML = `<style>${style}${PANEL_STYLE}${stateWidth}</style><div class="backdrop" hidden>
      <div class="panel" role="listbox" aria-label="${t("切换看板会话", "Switch task sessions")}"><ul></ul><footer></footer></div></div>
      <div class="flash" role="status" hidden></div>`;
    const backdrop = root.querySelector(".backdrop");
    const list = root.querySelector("ul");
    // 点在面板外面取消；面板弹出时鼠标没动不改选中，真的移动了才跟着鼠标走。
    backdrop.addEventListener("pointerdown", (event) => { if (event.target === backdrop) controller.cancel(); });
    list.addEventListener("pointermove", (event) => {
      if (!event.movementX && !event.movementY) return;
      const item = event.target.closest?.(".item");
      if (item) controller.hover(item.dataset.id);
    });
    list.addEventListener("click", (event) => {
      const item = event.target.closest?.(".item");
      if (item) controller.choose(item.dataset.id);
    });
    return { backdrop, list, footer: root.querySelector("footer"), flash: root.querySelector(".flash") };
  }
  const ensure = () => {
    if (!panel?.backdrop.isConnected) { panel = build(); shown = null; }
    return panel;
  };

  function paintFooter() {
    const symbol = MODIFIERS[controller.modifier].symbol;
    const hints = notice ? [] : [
      [symbol, t(" 松开切换", " Release")],
      ["⇧Tab", t(" 反向", " Prev")],
      ["1–9", t(" 直达", " Jump")],
      ["W", t(" 移出看板", " Remove")],
      ["Esc", t(" 取消", " Cancel")]
    ];
    const signature = notice || hints.map(([key]) => key).join();
    if (panel.footer.dataset.signature === signature) return;
    panel.footer.dataset.signature = signature;
    panel.footer.replaceChildren(...(notice ? [Object.assign(doc.createElement("span"), { className: "notice", textContent: notice })]
      : hints.map(([key, text]) => {
        const span = doc.createElement("span");
        span.append(Object.assign(doc.createElement("kbd"), { textContent: key }), text);
        return span;
      })));
  }

  function paint() {
    if (controller.phase !== "open") {
      if (panel) panel.backdrop.hidden = true;
      shown = null;
      notice = "";
      return;
    }
    ensure();
    // 列表换了（刚弹出或看板数据更新）才重建条目；只换选中时原地改属性，转圈和扫光不被打断。
    if (shown !== controller.list) {
      shown = controller.list;
      panel.list.replaceChildren(...shown.map((task, index) => {
        const item = doc.createElement("li");
        item.className = "item";
        item.dataset.id = task.threadId;
        item.setAttribute("role", "option");
        renderItem(task, item);
        // 前 9 个标出数字键，按住修饰键再按数字直接切过去。
        const key = doc.createElement("span");
        key.className = "key";
        key.setAttribute("aria-hidden", "true");
        key.textContent = index < 9 ? String(index + 1) : "";
        if (index >= 9) key.hidden = true;
        item.append(key);
        return item;
      }));
      // 按当前列表里最宽的状态项收敛状态列宽：全为纯文字（如「已回复」）时只占 36px，避免右侧空出一大截。
      const hasSpin = Boolean(panel.list.querySelector(".sw-state .spin-glyph"));
      const hasDot = !hasSpin && Boolean(panel.list.querySelector(".sw-state .beacon, .sw-state .unread-dot"));
      panel.list.style.setProperty("--sw-state-w", hasSpin ? "52px" : hasDot ? "46px" : "36px");
    }
    for (const item of panel.list.children) item.setAttribute("aria-selected", String(item.dataset.id === controller.selected));
    paintFooter();
    panel.backdrop.hidden = false;
    // 只滚动列表自己，不用 scrollIntoView，免得连带滚动 Codex 页面。
    const item = panel.list.querySelector('[aria-selected="true"]');
    const box = panel.list;
    if (item && item.offsetTop < box.scrollTop) box.scrollTop = item.offsetTop;
    else if (item && item.offsetTop + item.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = item.offsetTop + item.offsetHeight - box.clientHeight;
  }

  const swallow = (event) => { event.preventDefault(); event.stopImmediatePropagation(); };
  effects.listen(view, "keydown", (event) => { if (controller.keydown(event)) swallow(event); }, true);
  effects.listen(view, "keyup", (event) => { if (controller.keyup(event)) swallow(event); }, true);
  // 窗口失焦（切到别的应用、弹出系统对话框）就取消，不在用户看不见的时候切走。
  effects.listen(view, "blur", () => controller.cancel());
  effects.add(() => { controller.cancel(); stopFlash?.(); });

  return {
    refresh: () => controller.refresh(),
    cancel: () => controller.cancel(),
    get phase() { return controller.phase; },
    notice(text) {
      if (controller.phase !== "open") return;
      notice = String(text ?? "");
      paintFooter();
    },
    flash(text) {
      const { flash } = ensure();
      stopFlash?.();
      flash.textContent = String(text ?? "");
      flash.hidden = false;
      stopFlash = effects.timeout(() => { stopFlash = null; flash.hidden = true; }, FLASH_MS);
    }
  };
}
