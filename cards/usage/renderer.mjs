// 额度卡片：消费统一 QuotaSnapshot（core/quota.mjs），零宿主分支。
// 宿主适配器在页面提供 ctx.host.quota() 时优先读取页面侧额度，否则（或页面快照声明 fallback: "backend" 时）通过后台 RPC（status）读取。
import { createTranslator } from "../../sdk/renderer.mjs";
import { brandIconMarkup, normalizeBrand, providerBrand } from "./brand-icons.mjs";

export const titles = Object.freeze({ en: "Usage" });

const POLL_MS = 60_000;
const TICK_MS = 30_000;
// 取消、实例替换和卡片关闭都不是需要提示用户的失败。
const SILENT_CODES = new Set(["ABORTED", "RPC_CANCELLED", "RPC_STALE_GENERATION", "CARD_DISABLED"]);
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const WEEKDAYS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function windowLabel(minutes, locale = "zh-CN") {
  const en = locale === "en";
  if (!Number.isFinite(minutes) || minutes <= 0) return en ? "Quota" : "额度";
  if (minutes === 300) return en ? "5h" : "5 小时";
  if (minutes === 10_080) return en ? "Weekly" : "每周";
  if (minutes >= 40_320 && minutes <= 44_640) return en ? "Monthly" : "每月";
  if (minutes % 1440 === 0) return en ? `${minutes / 1440}d` : `${minutes / 1440} 天`;
  if (minutes % 60 === 0) return en ? `${minutes / 60}h` : `${minutes / 60} 小时`;
  return en ? `${minutes}m` : `${minutes} 分钟`;
}

export function resetText(resetsAt, now = Date.now(), locale = "zh-CN") {
  if (!Number.isFinite(resetsAt)) return "";
  const en = locale === "en";
  const at = new Date(resetsAt * 1000);
  const minutes = Math.max(0, Math.round((at.getTime() - now) / 60_000));
  if (minutes < 1) return en ? "Resets soon" : "即将重置";
  if (minutes < 60) return en ? `Resets in ${minutes}m` : `${minutes} 分钟后重置`;
  if (minutes < 24 * 60) {
    const rest = minutes % 60;
    return en
      ? `Resets in ${Math.floor(minutes / 60)}h${rest ? ` ${rest}m` : ""}`
      : `${Math.floor(minutes / 60)} 小时${rest ? ` ${rest} 分` : ""}后重置`;
  }
  const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  return en
    ? `Resets ${WEEKDAYS_EN[at.getDay()]} ${at.getMonth() + 1}/${at.getDate()} ${time}`
    : `${at.getMonth() + 1}/${at.getDate()} ${WEEKDAYS[at.getDay()]} ${time} 重置`;
}

export function remainingTone(remaining) {
  if (remaining === null) return "off";
  if (remaining > 50) return "ok";
  if (remaining > 20) return "warn";
  return "bad";
}

// 进度条填充色随剩余比例连续过渡：100% 绿 → 50% 琥珀 → 0% 红，在 oklch 里混合，中间色不发灰。
// 端点是进度条专用的浅色调（--bar-good / --bar-mid / --bar-low），不用文字语义色——那些为了文字对比度调得很深。
export function remainingColor(remaining) {
  if (remaining === null || !Number.isFinite(remaining)) return null;
  const value = Math.max(0, Math.min(100, remaining));
  const weight = (n) => `${Math.round(n * 10) / 10}%`;
  return value >= 50
    ? `color-mix(in oklch, var(--bar-good) ${weight((value - 50) * 2)}, var(--bar-mid))`
    : `color-mix(in oklch, var(--bar-mid) ${weight(value * 2)}, var(--bar-low))`;
}

// 同一组里短窗口在前（5h → 日 → 周 → 月），不知道长度的排最后，同长度保持原顺序。
export function byWindowLength(items, lengthOf) {
  const length = (item) => {
    const value = lengthOf(item);
    return Number.isFinite(value) && value > 0 ? value : Number.POSITIVE_INFINITY;
  };
  return items.map((item, index) => ({ item, index }))
    .sort((a, b) => length(a.item) - length(b.item) || a.index - b.index)
    .map(({ item }) => item);
}

// 圆环下的短写法：「1h48m 后」「12/1 04:08」；完整说法放在 title 里。
export function shortResetText(resetsAt, now = Date.now(), locale = "zh-CN") {
  if (!Number.isFinite(resetsAt)) return "";
  const en = locale === "en";
  const at = new Date(resetsAt * 1000);
  const minutes = Math.max(0, Math.round((at.getTime() - now) / 60_000));
  if (minutes < 1) return en ? "Soon" : "即将重置";
  if (minutes < 60) return en ? `in ${minutes}m` : `${minutes}m 后`;
  if (minutes < 24 * 60) {
    const rest = minutes % 60;
    return en ? `in ${Math.floor(minutes / 60)}h${rest ? `${rest}m` : ""}` : `${Math.floor(minutes / 60)}h${rest ? `${rest}m` : ""} 后`;
  }
  return `${at.getMonth() + 1}/${at.getDate()} ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

// 单条进度条的副文案：不可用 / 100% 未使用；其余（含 0% 已用完）优先展示重置时间，只有在拿不到重置时间时才对 0% 兜底显示「已用完」。
export function barResetText(item, now = Date.now(), { compact = false, locale = "zh-CN" } = {}) {
  const t = createTranslator(locale);
  const remaining = item?.disabled ? null : item?.remaining;
  if (item?.disabled) return t("不可用", "Unavailable");
  if (remaining === 100) return t("未使用", "Unused");
  const reset = compact ? shortResetText(item?.resetsAt, now, locale) : resetText(item?.resetsAt, now, locale);
  if (reset) return reset;
  return remaining === 0 ? t("已用完", "Depleted") : "";
}

function agoText(fetchedAt, now = Date.now(), locale = "zh-CN") {
  const en = locale === "en";
  const minutes = Math.floor((now - fetchedAt) / 60_000);
  if (en) return minutes < 1 ? "Just now" : minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`;
  return minutes < 1 ? "刚刚更新" : minutes < 60 ? `${minutes} 分钟前更新` : `${Math.floor(minutes / 60)} 小时前更新`;
}

// QuotaSnapshot 的一个 provider → 一组窗口。windowSeconds 给出时按语言生成窗口名（label 作为补充说明），
// 否则直接用宿主给的 label。剩余百分比 0..100（或 null），重置时间转成秒（界面的时间函数按秒计）。
function providerSection(provider, { titled, locale }) {
  const windows = Array.isArray(provider?.windows) ? provider.windows : [];
  if (!windows.length) return null;
  return {
    title: titled && typeof provider.title === "string" ? provider.title : "",
    plan: titled && typeof provider.plan === "string" ? provider.plan.trim() : "",
    icon: normalizeBrand(provider.iconKey) || providerBrand(provider.id),
    items: byWindowLength(windows, (window) => window.windowSeconds).map((window) => {
      const named = Number.isFinite(window?.windowSeconds) && window.windowSeconds > 0;
      return {
        label: named ? windowLabel(window.windowSeconds / 60, locale) : String(window?.label ?? ""),
        hint: named && typeof window.label === "string" ? window.label : "",
        remaining: Number.isFinite(window?.remainingPercent) ? Math.round(Math.min(100, Math.max(0, window.remainingPercent))) : null,
        resetsAt: Number.isFinite(window?.resetsAtMs) ? window.resetsAtMs / 1000 : null,
        disabled: false
      };
    })
  };
}

/**
 * QuotaSnapshot → 界面数据：能读到的 provider 各成一组窗口；已关闭读取的合并列出名称，其余失败分别展示原因。
 * hostId：与宿主同名的 provider（例如 Codex 宿主自己的 Codex 额度）不再显示组标题。
 */
export function quotaView(snapshot, { hostId = null, locale = "zh-CN" } = {}) {
  const providers = Array.isArray(snapshot?.providers) ? snapshot.providers : [];
  const usable = providers.filter((provider) => provider?.state === "ok");
  const failed = providers.filter((provider) => provider?.state !== "ok");
  const titled = providers.length > 1 || usable.some((provider) => provider.id !== hostId);
  const sections = usable.map((provider) => providerSection(provider, { titled, locale })).filter(Boolean);
  const notes = [];
  const denied = [];
  for (const provider of failed) {
    if (provider.state === "denied") {
      denied.push(provider.title || provider.id);
      continue;
    }
    const reason = provider.message || stateText(provider.state, locale);
    const name = providers.length > 1 && (provider.title || provider.id);
    notes.push({
      text: name ? name + (locale === "en" ? ": " : "：") + reason : reason,
      tone: provider.state === "error" ? "warn" : ""
    });
  }
  if (denied.length) {
    const names = denied.join(locale === "en" ? ", " : "、");
    notes.push({ text: locale === "en" ? `Usage access off: ${names}` : `已关闭额度读取：${names}`, tone: "" });
  }
  const single = usable.length === 1 && !titled ? usable[0] : null;
  const ok = usable.length > 0 || (providers.length > 0 && failed.every((provider) => provider.state !== "error"));
  // 已用完额度按 provider / 额度族各自说明：只有能读到的都用完了才是全局「无法继续使用」；
  // 一个 provider（或一族窗口）用完、其它还有余量时，只在说明里点名用完的那个。
  const limited = usable.filter((provider) => provider.limitReached === true);
  const limitReached = limited.length > 0 && limited.length === usable.length;
  const limitNotes = limitReached ? [] : limited.map((provider) => ({
    text: locale === "en" ? `${provider.title}: quota reached until reset` : `${provider.title}：额度已用完，重置前不可用`,
    tone: "bad"
  }));
  return {
    ok,
    stale: snapshot?.stale === true,
    error: ok ? (snapshot?.stale ? usable.map((provider) => provider.message).find(Boolean) ?? null : null) : notes.map((entry) => entry.text).join("\n") || null,
    fetchedAt: Number.isFinite(snapshot?.fetchedAt) ? snapshot.fetchedAt : null,
    plan: single?.plan ?? null,
    limitReached,
    credits: single && Number.isFinite(single.credits) ? single.credits : null,
    notes: [...limitNotes, ...notes],
    sections
  };
}

function stateText(state, locale) {
  const en = locale === "en";
  if (state === "unavailable") return en ? "No usage source available" : "暂时没有可读的额度来源";
  return en ? "Failed to load usage" : "额度读取失败";
}

// 兼容旧调用：QuotaSnapshot 直接整理成分组。
export function usageSections(snapshot, locale = "zh-CN", hostId = null) {
  return quotaView(snapshot, { hostId, locale }).sections;
}

// 多分组或 3 个及以上窗口用紧凑两列细条省空间；1~2 个无分组窗口（如 Codex）用全宽横向细条。
export function shouldUseCompactGrid(sections) {
  const count = sections.reduce((sum, section) => sum + (section.items?.length ?? 0), 0);
  return count >= 3 || sections.some((section) => Boolean(section.title));
}
export const shouldUseRings = shouldUseCompactGrid;

// 读取失败（RPC 或宿主接口出错）后要显示的数据：手里有过成功的额度就继续显示并标记 stale。
// 连续失败时上一份已经是 ok:false + stale:true，仍要保持 stale，不能让旧的额度条看起来像是最新的。
export function failedUsageData(previous, message, locale = "zh-CN") {
  return {
    ...(previous?.ok || previous?.stale ? previous : { sections: [], notes: [] }),
    ok: false,
    stale: Boolean(previous?.ok || previous?.stale),
    error: message || (locale === "en" ? "Failed to load. Please retry." : "读取失败，请稍后重试")
  };
}

const REFRESH_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.2 8a5.2 5.2 0 1 1-1.3-3.45"/><path d="M13.2 2.8v2.3h-2.3"/></svg>';

/**
 * 读一份 QuotaSnapshot：宿主在页面提供 quota() 时先读页面；页面快照声明 fallback: "backend"（页面这次读不到，
 * 宿主另有后台额度来源）时改问后台。后台也读失败时退回页面给出的原因，不把两边的错误混在一起。
 */
export async function readQuota({ host, rpc, force = false, locale = "zh-CN" }) {
  const viaRpc = () => rpc("status", force ? { force: true } : {});
  if (typeof host?.quota !== "function") return viaRpc();
  const snapshot = await host.quota({ force, locale });
  if (snapshot?.fallback !== "backend" || typeof rpc !== "function") return snapshot;
  const { fallback: _ignored, ...pageResult } = snapshot;
  try { return await viaRpc(); }
  catch (error) {
    if (SILENT_CODES.has(error?.code)) throw error;
    return pageResult;
  }
}

export function mount({ root, rpc, effects, signal, host, setHeader, isVisible, locale = "zh-CN" }) {
  const t = createTranslator(locale);
  const useHostQuota = typeof host?.quota === "function";
  const quotaTitle = host?.quotaTitle;
  const headerTitle = quotaTitle && typeof quotaTitle.zh === "string" && typeof quotaTitle.en === "string"
    ? t(quotaTitle.zh, quotaTitle.en)
    : t("额度", "Usage");
  setHeader?.({ title: headerTitle });
  root.innerHTML = `<style>
    :host{display:block;--text:var(--cc-card-fg-muted,color-mix(in srgb,currentColor 52%,transparent));
      --secondary:color-mix(in srgb,currentColor 72%,transparent);
      --line:var(--cc-card-border,color-mix(in srgb,currentColor 9%,transparent));
      --hover:var(--cc-card-hover,color-mix(in srgb,currentColor 5%,transparent));
      --bar-track:var(--cc-bar-track,color-mix(in srgb,currentColor 9%,transparent));
      --bar-fill:var(--cc-bar-fill,color-mix(in srgb,currentColor 78%,transparent));
      --warn:var(--cc-warn,#9f4f0c);--danger:var(--cc-danger,#c42b25);
      --bar-good:var(--cc-bar-good,light-dark(#36ad74,#3aa572));--bar-mid:var(--cc-bar-mid,light-dark(#e09a2a,#cf9238));
      --bar-low:var(--cc-bar-low,light-dark(#e0514c,#d05550));
      font-family:var(--cc-card-font,var(--hg-font-family,inherit));letter-spacing:-.006em;-webkit-font-smoothing:antialiased}
    *{box-sizing:border-box}
    .wrap{padding:12px var(--cc-card-pad-x,13px) 14px;display:flex;flex-direction:column;gap:10px;font-size:12px;line-height:1.35}
    :host([data-has-slot-bar]) .wrap{padding-top:var(--cc-card-body-pad-top,8px)}
    :host([data-has-slot-bar]) .head{display:none}
    .head{display:flex;align-items:center;gap:6px;min-height:22px}
    .head strong{font-size:var(--cc-section-title-size,13px);font-weight:var(--cc-section-title-weight,600);
      color:var(--cc-section-title-color,inherit)}
    .plan,.tag{flex:none;font-size:10px;font-weight:500;line-height:15px;padding:0 5px;border-radius:4px;
      color:var(--text);background:color-mix(in srgb,currentColor 7%,transparent);white-space:nowrap}
    .plan:empty{display:none}
    .ago{margin-left:auto;font-size:10.5px;color:var(--text);font-variant-numeric:tabular-nums}
    .refresh{flex:none;display:grid;place-items:center;width:22px;height:22px;padding:0;border:0;border-radius:6px;
      background:transparent;color:var(--text);cursor:pointer;transition:background-color .14s,color .14s}
    .refresh:hover:not(:disabled){background:var(--hover);color:inherit}
    .refresh:focus-visible{outline:2px solid var(--cc-card-focus,color-mix(in srgb,currentColor 30%,transparent));outline-offset:1px}
    .refresh:disabled{opacity:.5;cursor:default}
    .refresh svg{display:block;width:13px;height:13px;fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round}
    .refresh[data-busy] svg{animation:spin .75s linear infinite}
    @keyframes spin{to{transform:rotate(360deg)}}
    .sections{display:flex;flex-direction:column;gap:10px}
    .section{display:flex;flex-direction:column;gap:5px;min-width:0}
    .title{display:flex;align-items:center;gap:5px;min-width:0;font-size:11px;font-weight:500;color:var(--text);white-space:nowrap}
    .title-text{min-width:0;overflow:hidden;text-overflow:ellipsis}
    .logo{flex:none;display:grid;place-items:center;width:14px;height:14px;color:var(--cc-card-fg,currentColor)}
    .logo svg,.logo img{display:block;width:14px;height:14px}
    .title:empty{display:none}
    .grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 12px}
    .bar{--tone:var(--bar-fill);--pct-color:inherit;display:flex;flex-direction:column;gap:4px;min-width:0}
    .bar[data-tone=warn]{--tone:var(--warn);--pct-color:var(--warn)}
    .bar[data-tone=bad]{--tone:var(--danger);--pct-color:var(--danger)}
    .bar[data-tone=off]{--tone:var(--bar-track);--pct-color:var(--text)}
    .bar-head{display:flex;align-items:baseline;gap:5px;font-size:11.5px;min-width:0}
    .bar-name{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--secondary);font-weight:450}
    .bar-reset{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10.5px;color:var(--text);font-variant-numeric:tabular-nums}
    .bar-pct{flex:none;margin-left:auto;font-size:11.5px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--pct-color)}
    .bar-track{height:3px;border-radius:999px;background:var(--bar-track);overflow:hidden}
    .bar-fill{height:100%;border-radius:inherit;background:var(--fill,var(--tone));transition:width .26s ease,background-color .26s ease}
    .notes{display:grid;gap:4px}
    .notes:empty{display:none}
    .note{min-width:0;font-size:11.5px;line-height:1.45;color:var(--text);overflow-wrap:anywhere}
    .note[data-tone=warn],.note[data-tone=bad]{display:flex;align-items:flex-start;gap:7px;padding:7px 9px;border-radius:9px;
      color:var(--cc-card-fg,currentColor);background:color-mix(in srgb,currentColor 3.2%,transparent);border:1px solid var(--line)}
    .note-ico{flex:none;width:14px;height:14px;margin-top:1px;fill:none;stroke:currentColor;stroke-width:1.85;stroke-linecap:round;stroke-linejoin:round}
    .note[data-tone=warn] .note-ico{color:var(--warn)}
    .note[data-tone=bad] .note-ico{color:var(--danger)}
    .note-text{min-width:0;flex:1}
    @media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
  </style><div class="wrap">
    <div class="head"><strong>${headerTitle}</strong><span class="plan"></span><span class="ago" role="status">${t("正在读取额度…", "Loading usage…")}</span>
      <button type="button" class="refresh" aria-label="${t("刷新额度", "Refresh usage")}" title="${t("刷新", "Refresh")}">${REFRESH_ICON}</button></div>
    <div class="sections"></div>
    <div class="notes"></div>
  </div>`;
  const plan = root.querySelector(".plan");
  const ago = root.querySelector(".ago");
  const list = root.querySelector(".sections");
  const notes = root.querySelector(".notes");
  const button = root.querySelector("button");
  const doc = root.ownerDocument;
  const el = (tag, cls, text) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };
  let data = null;
  let pending = null;

  function bar(item, now, compact = false) {
    const node = el("div", "bar");
    const remaining = item.disabled ? null : item.remaining;
    node.dataset.tone = item.disabled ? "off" : remainingTone(remaining);
    const reset = barResetText(item, now, { compact, locale });
    const head = el("div", "bar-head");
    head.append(el("span", "bar-name", item.label), el("span", "bar-reset", reset),
      el("span", "bar-pct", item.disabled || remaining === null ? "—" : `${remaining}%`));
    const track = el("div", "bar-track");
    const fill = el("div", "bar-fill");
    fill.style.width = `${Math.max(0, Math.min(100, remaining ?? 0))}%`;
    const color = item.disabled ? null : remainingColor(remaining);
    if (color) fill.style.setProperty("--fill", color);
    track.append(fill);
    node.append(head, track);
    const full = item.disabled ? t("不可用", "Unavailable") : remaining === null ? t("未知", "Unknown") : t("剩余 {n}%", "{n}% remaining", { n: remaining });
    node.title = [item.label + (item.hint ? t("（{hint}）", " ({hint})", { hint: item.hint }) : ""), full, remaining === 100 ? "" : resetText(item.resetsAt, now, locale)].filter(Boolean).join(" · ");
    return node;
  }

  function render() {
    if (!data) return;
    const now = Date.now();
    plan.textContent = data.plan ?? "";
    ago.textContent = data.fetchedAt && (data.ok || data.stale) ? agoText(data.fetchedAt, now, locale) : "";
    const sections = data.sections ?? [];
    const compact = shouldUseCompactGrid(sections);
    list.dataset.layout = compact ? "grid" : "bars";
    if (compact) {
      list.replaceChildren(...sections.map((section) => {
        const node = el("div", "section");
        const grid = el("div", "grid");
        grid.append(...section.items.map((item) => bar(item, now, true)));
        const title = el("div", "title");
        const markup = brandIconMarkup(section.icon);
        if (markup) {
          const logo = el("span", "logo");
          logo.innerHTML = markup; // 只来自 brand-icons.mjs 的内置常量
          title.append(logo);
        }
        title.append(el("span", "title-text", section.title));
        if (section.plan) title.append(el("span", "tag", section.plan));
        node.append(title, grid);
        return node;
      }));
    } else {
      list.replaceChildren(...sections.flatMap((section) => section.items.map((item) => bar(item, now, false))));
    }
    notes.replaceChildren();
    let hasWarning = false;
    function addNote(text, tone = "") {
      if (!text) return;
      const note = el("div", "note");
      note.dataset.tone = tone;
      if (tone === "warn") hasWarning = true;
      if (tone === "warn" || tone === "bad") {
        const iconWrap = el("span", "note-ico-wrap");
        iconWrap.setAttribute("aria-hidden", "true");
        iconWrap.innerHTML = tone === "bad"
          ? '<svg class="note-ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>'
          : '<svg class="note-ico" viewBox="0 0 24 24"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';
        note.append(iconWrap);
      }
      note.append(el("span", "note-text", text));
      notes.append(note);
    }
    if (data.limitReached) addNote(t("已用完额度，重置前无法继续使用", "Quota reached. Wait for reset to continue."), "bad");
    if (data.credits != null) addNote(t("积分余额 {n}", "Credits: {n}", { n: Math.floor(data.credits).toLocaleString() }));
    for (const extra of data.notes) addNote(extra.text, extra.tone);
    if (data.stale) addNote(t("刷新失败，显示的是上次结果：{err}", "Refresh failed, showing cached data: {err}", { err: data.error }), "warn");
    else if (!data.ok && !data.notes.length) addNote(data.error, "warn");
    if (data.ok && !sections.length && !notes.childElementCount) addNote(t("这个账号没有返回额度窗口", "No usage windows returned for this account"));
    const items = sections.flatMap((section) => section.items).filter((item) => !item.disabled && item.remaining !== null);
    const collapsedSummary = data.limitReached
      ? t("已用完额度", "Quota reached")
      : items.slice(0, 2).map((item) => `${item.label} ${item.remaining}%`).join(" · ");
    const updatedLabel = ago.textContent || (pending ? t("正在读取…", "Loading…") : "");
    syncSlotHeader(updatedLabel, collapsedSummary, data.limitReached ? "danger" : hasWarning ? "warn" : "");
  }

  function syncSlotHeader(expandedSummary, collapsedSummary = null, collapsedTone = "") {
    setHeader?.({
      title: headerTitle,
      hint: data?.plan ?? "",
      summary: expandedSummary,
      collapsedSummary,
      tone: "",
      collapsedTone,
      collapsedOnly: false,
      action: {
        icon: "refresh",
        label: t("刷新额度", "Refresh usage"),
        title: t("刷新", "Refresh"),
        busy: Boolean(pending),
        disabled: Boolean(pending),
        onClick: () => { void refresh(true); }
      }
    });
  }

  function refresh(force = false) {
    if (pending) return pending;
    button.disabled = true;
    button.setAttribute("data-busy", "");
    pending = (async () => {
      try {
        // 页面额度（宿主提供 ctx.host.quota）与后台额度（RPC status）都是 QuotaSnapshot。
        const snapshot = await readQuota({ host: useHostQuota ? host : null, rpc, force, locale });
        if (signal.aborted) return;
        data = quotaView(snapshot, { hostId: host?.id ?? null, locale });
        render();
      } catch (error) {
        if (signal.aborted || SILENT_CODES.has(error?.code)) return;
        data = failedUsageData(data, error?.message, locale);
        render();
      } finally {
        pending = null;
        if (!signal.aborted) {
          button.disabled = false;
          button.removeAttribute("data-busy");
          render();
        }
      }
    })();
    syncSlotHeader(data ? (ago.textContent || t("刷新中…", "Refreshing…")) : t("正在读取额度…", "Loading usage…"), null, "");
    return pending;
  }

  effects.listen(button, "click", () => { void refresh(true); });
  // Codex：后台有 5 分钟缓存；Antigravity：不带 force 时取它自己的缓存。每分钟问一次，倒计时文字每 30 秒重算。
  // 卡片不可见（收起、抽屉关闭）时不轮询；重新可见时 visibilityChanged 立即刷新一次。
  effects.interval(() => { if (typeof isVisible !== "function" || isVisible()) void refresh(); }, POLL_MS);
  effects.interval(render, TICK_MS);
  void refresh();
  return {
    visibilityChanged({ visible }) { if (visible) void refresh(); },
    dispose() { root.replaceChildren(); }
  };
}
