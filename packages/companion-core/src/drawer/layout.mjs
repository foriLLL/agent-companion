// 全局抽屉的纯逻辑：宽度钳位、让位判定、偏好存档。不碰 DOM，可以直接在 Node 里测试。

export const DRAWER_MIN_WIDTH = 300;
export const DRAWER_MAX_WIDTH = 560;
export const DRAWER_DEFAULT_WIDTH = 380;
/** 宽屏让位的条件：窗口至少这么宽，且让出抽屉宽度后对话区还剩这么宽。 */
export const INSET_MIN_VIEWPORT = 900;
export const INSET_MIN_REMAINING = 560;
/** 浮层模式从桌面顶栏下方开始，不盖住顶栏按钮。 */
export const OVERLAY_TOP = 36;
/**
 * 抽屉与呼出条的层级：与 Paseo 的 #overlay-root（position:fixed; z-index:1，菜单 / Popover / Modal / Command Center
 * 全部 portal 在里面）同级且在 DOM 中排在它之前，因此任何宿主浮层都盖在抽屉上面；同时仍高于 #root 里的普通内容。
 */
export const DRAWER_Z_INDEX = 1;
/** 本机偏好（展开态、宽度、卡片顺序、折叠态）的 localStorage 前缀，与 Codex 注入版的 key 分开。 */
export const STORAGE_PREFIX = "paseo-companion.";
export const PREFS_KEY = "drawer";
export const ROOM_ATTR = "data-companion-room";
export const ROOM_STYLE_ID = "agent-companion-drawer-room";
export const DRAWER_HOST_ID = "agent-companion-drawer";

/** 拖拽调宽的上限：min(560, 窗口宽 × 48%)，但不低于下限。 */
export function maxDrawerWidth(innerWidth) {
  const viewport = Number.isFinite(innerWidth) && innerWidth > 0 ? innerWidth : 1280;
  return Math.max(DRAWER_MIN_WIDTH, Math.min(DRAWER_MAX_WIDTH, Math.floor(viewport * 0.48)));
}

export function clampDrawerWidth(width, innerWidth) {
  const value = Number.isFinite(width) ? Math.round(width) : DRAWER_DEFAULT_WIDTH;
  return Math.min(maxDrawerWidth(innerWidth), Math.max(DRAWER_MIN_WIDTH, value));
}

/** 宽屏且让位后对话区仍够宽：可以尝试让位（还要经 probeRoom 实测）。 */
export function canInset(innerWidth, width) {
  return Number.isFinite(innerWidth) && innerWidth >= INSET_MIN_VIEWPORT && innerWidth - width >= INSET_MIN_REMAINING;
}

/** probeRoom：写入让位样式后 #root 的右边缘确实收到了抽屉左侧（容差 1px）。 */
export function roomApplied(rect, innerWidth, width) {
  return Boolean(rect) && Number.isFinite(rect.right) && rect.right <= innerWidth - width + 1;
}

/** 让位样式：只认带 data-companion-room="inset" 的 #root，不改写它的内联 style / class。 */
export function roomCss(width) {
  const w = Math.round(width);
  return `#root[${ROOM_ATTR}="inset"]{width:calc(100% - ${w}px) !important;max-width:calc(100% - ${w}px) !important;`
    + "transition:none !important}";
}

/** 只读写带前缀的 key：外壳的折叠态等存档与 Codex 注入版互不影响。 */
export function prefixedStorage(storage, prefix = STORAGE_PREFIX) {
  const ok = storage && typeof storage.getItem === "function" && typeof storage.setItem === "function";
  return {
    getItem(key) {
      if (!ok) return null;
      try { return storage.getItem(prefix + key); } catch { return null; }
    },
    setItem(key, value) {
      if (!ok) return;
      try { storage.setItem(prefix + key, String(value)); } catch { /* 存档受限时忽略。 */ }
    },
    removeItem(key) {
      if (!ok) return;
      try { storage.removeItem?.(prefix + key); } catch {}
    }
  };
}

const CARD_ID = /^[a-z][a-z0-9-]{0,63}$/;

/** 抽屉偏好：{ open, width, order }；坏数据逐项兜底。 */
export function readDrawerPrefs(storage) {
  const fallback = { open: false, width: DRAWER_DEFAULT_WIDTH, order: [] };
  let raw = null;
  try { raw = JSON.parse(storage?.getItem?.(PREFS_KEY) ?? "null"); } catch { raw = null; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
  return {
    open: raw.open === true,
    width: Number.isFinite(raw.width) ? Math.round(raw.width) : fallback.width,
    order: Array.isArray(raw.order) ? [...new Set(raw.order.filter((id) => typeof id === "string" && CARD_ID.test(id)))] : []
  };
}

export function writeDrawerPrefs(storage, prefs) {
  storage?.setItem?.(PREFS_KEY, JSON.stringify({ open: Boolean(prefs.open), width: Math.round(prefs.width), order: [...prefs.order] }));
}

/** 卡片顺序：先按存档里的顺序，存档里没有的（新卡片）按默认顺序接在后面。 */
export function orderCards(defaultIds, saved = []) {
  const known = new Set(defaultIds);
  const head = saved.filter((id) => known.has(id));
  return [...head, ...defaultIds.filter((id) => !head.includes(id))];
}

/** 拖拽排序：把 dragged 移到 target 前（after=false）或后（after=true）。 */
export function moveCard(order, dragged, target, after = false) {
  if (dragged === target || !order.includes(dragged) || !order.includes(target)) return [...order];
  const rest = order.filter((id) => id !== dragged);
  const index = rest.indexOf(target) + (after ? 1 : 0);
  rest.splice(index, 0, dragged);
  return rest;
}
