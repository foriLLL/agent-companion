import test from "node:test";
import assert from "node:assert/strict";
import { BRAND_KEYS, brandIconMarkup, normalizeBrand, providerBrand } from "../cards/usage/brand-icons.mjs";

test("providerBrand 按额度来源 id 认品牌", () => {
  const cases = {
    codex: "openai", "codex-proxied": "openai", "codex:local": "openai", openai: "openai",
    claude: "claude", "claude-proxied": "claude", "claude-b": "claude",
    antigravity: "antigravity", agy: "antigravity",
    kimi: "", cursor: "", "": "", codexy: "",
  };
  for (const [id, brand] of Object.entries(cases)) assert.equal(providerBrand(id), brand, id);
  assert.equal(providerBrand(undefined), "");
});

test("只认内置品牌 key；图标全是内置常量，AGY 用官方 PNG", () => {
  assert.deepEqual(BRAND_KEYS, ["openai", "claude", "antigravity"]);
  assert.equal(normalizeBrand("toString"), "");
  assert.equal(normalizeBrand("<svg>"), "");
  assert.equal(brandIconMarkup("nope"), "");
  assert.match(brandIconMarkup("openai"), /^<svg [^>]*viewBox="0 0 24 24"[^>]*fill="currentColor"/);
  assert.match(brandIconMarkup("claude"), /#D97757/);
  const agy = brandIconMarkup("antigravity");
  assert.match(agy, /^<img src="data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+" alt="" aria-hidden="true" draggable="false">$/);
});
