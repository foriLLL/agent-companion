export const SUPPORTED_LOCALES = Object.freeze(["auto", "zh-CN", "en"]);
export const DEFAULT_LOCALE = "auto";

/**
 * 解析当前生效的界面语言（"zh-CN" | "en"）。
 * - 显式指定 "en" 或 "zh-CN" 时直接使用；
 * - "auto"（或未指定）时读取宿主页面的 navigator.language：
 *   - 存在且以 zh 开头 → "zh-CN"；
 *   - 存在且非 zh（如 en-US / en / ja）→ "en"；
 *   - 无 navigator（例如无浏览器的纯 Node 模拟 DOM）→ 保持 "zh-CN"。
 */
export function resolveLocale(setting = DEFAULT_LOCALE, nav = null) {
  if (setting === "en") return "en";
  if (setting === "zh-CN") return "zh-CN";
  const raw = nav?.language ?? (Array.isArray(nav?.languages) ? nav.languages[0] : null);
  if (typeof raw !== "string" || !raw.trim()) return "zh-CN";
  return /^zh\b/i.test(raw.trim()) ? "zh-CN" : "en";
}

/** 从 manifest 中按当前语言取卡片标题；未声明对应语言时回退到 manifest.title。 */
export function localizeTitle(manifest, locale = "zh-CN") {
  if (!manifest) return "";
  if (locale === "en" && typeof manifest.titles?.en === "string" && manifest.titles.en) {
    return manifest.titles.en;
  }
  return manifest.title ?? "";
}

/** 简单占位符替换：{key} → vars[key]。 */
export function formatText(template, vars) {
  if (!vars) return template;
  return String(template).replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key) => (
    Object.hasOwn(vars, key) ? String(vars[key]) : match
  ));
}

/**
 * 轻量双语函数：t(zh, en, vars?)。
 * 挂在平台与卡片 ctx.t 上，缺省 locale 为 "zh-CN"。
 */
export function createTranslator(locale = "zh-CN") {
  const isEn = locale === "en";
  const t = (zh, en, vars) => formatText(isEn ? en : zh, vars);
  t.locale = isEn ? "en" : "zh-CN";
  t.isEn = isEn;
  return t;
}
