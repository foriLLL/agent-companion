// 伴侣面板（React Native）额度卡片的进度条颜色与 provider 图标：与抽屉 HTML 卡片（cards/usage）保持同一套。
import assert from "node:assert/strict";
import { test } from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import * as html from "../../cards/usage/brand-icons.mjs";
import { ANTIGRAVITY_PNG, BRAND_SVG, CLAUDE_PATH, OPENAI_PATH, providerBrand } from "../client/brand-icons.ts";
import { isDarkSurface, mixOklch, remainingBarColor } from "../client/usage-format.ts";

// 参考值来自 Chromium 对 HTML 卡片同一表达式 color-mix(in oklch, …) 的计算结果。
const CHROMIUM = {
  light: { 0: "#e0514c", 10: "#e45f3e", 25: "#e6752c", 50: "#e09a2a", 75: "#9ca933", 90: "#65ad5b", 100: "#36ad74" },
  dark: { 0: "#d05550", 10: "#d36145", 25: "#d57338", 50: "#cf9238", 75: "#93a03b", 90: "#63a55b", 100: "#3aa572" },
};

test("remainingBarColor matches the HTML card's color-mix(in oklch) in light and dark", () => {
  for (const [mode, values] of Object.entries(CHROMIUM)) {
    for (const [remaining, expected] of Object.entries(values)) {
      assert.equal(remainingBarColor(Number(remaining), mode === "dark"), expected, `${mode} ${remaining}%`);
    }
  }
  assert.equal(remainingBarColor(null, false), null);
  assert.equal(remainingBarColor(Number.NaN, false), null);
  assert.equal(remainingBarColor(140, false), CHROMIUM.light[100], "超出范围按 0–100 截断");
  assert.equal(remainingBarColor(-5, true), CHROMIUM.dark[0]);
});

test("mixOklch / isDarkSurface edge cases", () => {
  assert.equal(mixOklch("#36ad74", "#e0514c", 1), "#36ad74");
  assert.equal(mixOklch("#36ad74", "#e0514c", 0), "#e0514c");
  assert.equal(mixOklch("var(--x)", "#e0514c", 0.5), "var(--x)", "读不出的颜色原样返回");
  assert.equal(isDarkSurface("#181b1a"), true);
  assert.equal(isDarkSurface("rgb(250, 250, 250)"), false);
  assert.equal(isDarkSurface("#fff"), false);
  assert.equal(isDarkSurface("#surface0"), false, "读不出时按亮色");
});

test("RN brand icons stay in sync with cards/usage/brand-icons.mjs", () => {
  const source = (name) => html.brandIconMarkup(name);
  assert.ok(source("openai").includes(OPENAI_PATH));
  assert.ok(source("claude").includes(CLAUDE_PATH));
  assert.ok(source("antigravity").includes(ANTIGRAVITY_PNG));
  for (const id of ["codex", "codex-proxied", "openai", "chatgpt", "claude", "claude-proxied", "claude-b", "anthropic", "antigravity", "agy", "agy-x", "gemini", "kimi", "", null]) {
    assert.equal(providerBrand(id), html.providerBrand(id), String(id));
  }
  for (const svg of Object.values(BRAND_SVG)) assert.equal(findSvgIconProblem(svg), null, "宿主 Icon 接受的内联 SVG");
  assert.match(ANTIGRAVITY_PNG, /^data:image\/png;base64,/);
});
