// Paseo 主题色 → 卡片样式使用的 CSS 变量（与 Codex 适配器写的是同一组 --cc-* / --hg-* 变量）。
// 纯函数，不碰 DOM，可以直接在 Node 里测试。

const DEFAULT_FONT = "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"PingFang SC\", \"Hiragino Sans GB\", sans-serif";

/**
 * 嵌在 React Native 面板里的单卡（mountCompanionCard）：卡片铺满面板，不要圆角与阴影。
 * 全局抽屉用 drawerThemeVariables，在这一组之上换成原版 Codex Companion 的卡片外观。
 */
export function themeVariables(colors = {}, { font } = {}) {
  const bg = colors.surface0 || "#ffffff";
  const fg = colors.foreground || "#1f1f1f";
  const dark = isDarkColor(bg);
  const muted = colors.foregroundMuted || (dark ? "#a3a3a3" : "#6b6b6b");
  const border = colors.border || (dark ? "rgba(255,255,255,.12)" : "rgba(0,0,0,.1)");
  const raised = colors.surface1 || bg;
  const accent = colors.accent || (dark ? "#19c37d" : "#10a37f");
  const fontFamily = font || DEFAULT_FONT;
  return {
    "color-scheme": dark ? "dark" : "light",
    "--hg-panel-bg": bg,
    "--hg-panel-color": fg,
    "--hg-panel-radius": "0px",
    "--hg-panel-shadow": "none",
    "--hg-header-bg": raised,
    "--hg-header-color": muted,
    "--hg-divider": border,
    "--hg-font-family": fontFamily,
    "--hg-font-weight": "445",
    "--cc-card-bg": bg,
    "--cc-card-surface": bg,
    "--cc-card-fg": fg,
    "--cc-card-fg-muted": muted,
    "--cc-card-border": border,
    "--cc-card-border-strong": colors.surface2 || border,
    "--cc-card-input-bg": raised,
    "--cc-card-radius": "0px",
    "--cc-card-row-radius": "8px",
    "--cc-card-pad-x": "16px",
    "--cc-card-shadow": "none",
    "--cc-card-font": fontFamily,
    "--cc-card-hover": dark ? "rgba(255,255,255,.06)" : "rgba(0,0,0,.045)",
    "--cc-card-active": dark ? "rgba(255,255,255,.10)" : "rgba(0,0,0,.075)",
    "--cc-card-focus": accent,
    "--cc-card-accent": accent,
    "--cc-card-gap": "12px",
    "--cc-section-title-size": "13px",
    "--cc-section-title-weight": "600",
    "--cc-section-title-color": fg,
    "--cc-bar-track": `color-mix(in srgb, ${fg} ${dark ? "11%" : "8%"}, transparent)`,
    "--cc-bar-fill": fg,
    "--cc-warn": colors.statusWarning || (dark ? "#f09c42" : "#9f4f0c"),
    "--cc-danger": colors.statusDanger || (dark ? "#f06d67" : "#c42b25"),
    "--cc-ok": colors.statusSuccess || (dark ? "#19c37d" : "#10a37f"),
    "--color-token-text-primary": fg,
    "--color-token-text-tertiary": muted,
    "--color-token-focus-border": accent,
    "--color-token-main-surface-primary": bg,
    "--emby-accent": accent,
    "--emby-danger": colors.statusDanger || (dark ? "#f06d67" : "#c42b25"),
    "--emby-focus": accent
  };
}

/**
 * 全局抽屉：抽屉底色用宿主的 surface0，卡片是浮在上面的圆角卡片（surface1 + 细描边），
 * 与原版 Codex Companion 右侧卡片区同一套变量；亮 / 暗主题由 Paseo 的 theme.colors 决定。
 */
export function drawerThemeVariables(colors = {}, options = {}) {
  const base = themeVariables(colors, options);
  const bg = colors.surface0 || "#ffffff";
  const dark = isDarkColor(bg);
  const card = colors.surface1 || bg;
  const border = colors.border || (dark ? "rgba(255,255,255,.12)" : "rgba(0,0,0,.1)");
  return {
    ...base,
    "--cc-drawer-bg": bg,
    "--cc-drawer-border": border,
    "--cc-drawer-shadow": dark ? "-14px 0 32px rgba(0,0,0,.42)" : "-14px 0 32px rgba(15,23,42,.14)",
    "--cc-card-bg": card,
    "--cc-card-surface": card,
    "--cc-card-input-bg": bg,
    "--cc-card-radius": "12px",
    "--cc-card-pad-x": "14px",
    "--cc-card-shadow": `0 0 0 1px ${border}`,
    "--cc-card-gap": "10px",
    "--cc-card-height": "min(620px, calc(100vh - 140px))",
    "--hg-panel-bg": card,
    "--hg-panel-radius": "12px",
    "--color-token-main-surface-primary": card
  };
}

export function isDarkColor(value) {
  const rgb = parseColor(value);
  if (!rgb) return false;
  const [r, g, b] = rgb.map((channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.4;
}

/** "#rgb" / "#rrggbb" / "rgb(a)(…)" → [r, g, b]；全透明的 rgba 视为没有颜色。 */
export function parseColor(value) {
  const text = String(value ?? "").trim();
  let match = /^#([0-9a-f]{3,8})$/i.exec(text);
  if (match) {
    let hex = match[1];
    if (hex.length === 3 || hex.length === 4) hex = [...hex.slice(0, 3)].map((c) => c + c).join("");
    if (hex.length < 6) return null;
    return [0, 2, 4].map((offset) => parseInt(hex.slice(offset, offset + 2), 16));
  }
  match = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?/i.exec(text);
  if (!match) return null;
  if (match[4] !== undefined) {
    const alpha = match[4].endsWith("%") ? Number(match[4].slice(0, -1)) / 100 : Number(match[4]);
    if (alpha === 0) return null;
  }
  return match.slice(1, 4).map(Number);
}

/**
 * 没有顶栏组件推送 theme.colors 时（设置页、首次挂载前）的兜底：采样页面背景色，取不到时看系统亮暗。
 * 返回与 Paseo theme.colors 同名的最小色板。
 */
export function fallbackThemeColors({ background = null, prefersDark = false } = {}) {
  const sampled = parseColor(background) ? background : null;
  const dark = sampled ? isDarkColor(sampled) : prefersDark;
  return dark
    ? { surface0: sampled ?? "#181818", surface1: "#212121", surface2: "#2c2c2c", foreground: "#ececec", foregroundMuted: "#a3a3a3", border: "rgba(255,255,255,.12)" }
    : { surface0: sampled ?? "#ffffff", surface1: "#ffffff", surface2: "#f2f2f2", foreground: "#1f1f1f", foregroundMuted: "#6b6b6b", border: "rgba(0,0,0,.1)" };
}
