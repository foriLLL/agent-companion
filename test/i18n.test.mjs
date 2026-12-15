import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTranslator, localizeTitle, resolveLocale } from "../src/renderer/platform/i18n.mjs";
import { CompanionConfig, normalizeCompanionConfigV2 } from "../src/companion-config.mjs";
import { normalizeRuntimeConfig } from "../src/platform/config/runtime-config.mjs";
import { createSettingsPanel } from "../src/renderer/shell/settings-panel.mjs";
import { createCardShell } from "../src/renderer/shell/card-shell.mjs";
import { shortcutHintText } from "../cards/tasks/renderer.mjs";
import { alertText } from "../cards/tasks/alerts.mjs";
import { antigravityGroupLabel, antigravityWindowLabel } from "../src/adapters/antigravity/renderer-quota.mjs";
import { resetText, shortResetText, windowLabel } from "../cards/usage/renderer.mjs";

class MiniElement extends EventTarget {
  constructor(tag, doc) {
    super();
    this.tagName = tag;
    this.ownerDocument = doc;
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.attributes = new Map();
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = "";
    this.text = "";
  }
  set textContent(value) { this.text = String(value); this.replaceChildren(); }
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(""); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  append(...children) { for (const child of children) this.insertBefore(child, null); }
  insertBefore(child, anchor) {
    child.remove();
    const index = anchor ? this.children.indexOf(anchor) : this.children.length;
    this.children.splice(index, 0, child);
    child.parentNode = this;
    return child;
  }
  replaceChildren(...children) {
    for (const child of [...this.children]) child.remove();
    this.append(...children);
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }
  get parentElement() { return this.parentNode; }
  get nextSibling() { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1] ?? null; }
  get isConnected() { return this === this.ownerDocument.body || Boolean(this.parentNode?.isConnected || this.host?.isConnected); }
  contains(other) { return this === other || this.children.some((c) => c.contains(other)); }
  getRootNode() { return this.ownerDocument; }
  focus() { if (!this.disabled) this.ownerDocument.activeElement = this; }
  attachShadow() { this.shadowRoot = new MiniElement("#shadow-root", this.ownerDocument); this.shadowRoot.host = this; return this.shadowRoot; }
}

function makeDoc() {
  const doc = { createElement(tag) { return new MiniElement(tag, this); } };
  doc.body = doc.createElement("body");
  doc.activeElement = doc.body;
  return doc;
}

const walk = (root) => root.children.flatMap((child) => [child, ...walk(child)]);

test("resolveLocale 按显式配置与浏览器语言正确解析，无 navigator 时回退简体中文", () => {
  assert.equal(resolveLocale("en", { language: "zh-CN" }), "en");
  assert.equal(resolveLocale("zh-CN", { language: "en-US" }), "zh-CN");
  assert.equal(resolveLocale("auto", { language: "en-US" }), "en");
  assert.equal(resolveLocale("auto", { language: "ja-JP" }), "en");
  assert.equal(resolveLocale("auto", { language: "zh-CN" }), "zh-CN");
  assert.equal(resolveLocale("auto", { language: "zh-TW" }), "zh-CN");
  assert.equal(resolveLocale("auto", { languages: ["en-GB"] }), "en");
  assert.equal(resolveLocale("auto", null), "zh-CN");
  assert.equal(resolveLocale(undefined, {}), "zh-CN");
});

test("createTranslator 与 localizeTitle 支持占位插值与双语卡片标题", () => {
  const tZh = createTranslator("zh-CN");
  const tEn = createTranslator("en");
  assert.equal(tZh("还有 {n} 条", "{n} more", { n: 3 }), "还有 3 条");
  assert.equal(tEn("还有 {n} 条", "{n} more", { n: 3 }), "3 more");
  const manifest = { title: "任务看板", titles: { en: "Task Board" } };
  assert.equal(localizeTitle(manifest, "zh-CN"), "任务看板");
  assert.equal(localizeTitle(manifest, "en"), "Task Board");
  assert.equal(localizeTitle({ title: "Custom" }, "en"), "Custom");
});

test("config v2 与 runtime-config 支持顶层 locale 字段并拒绝非法值", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "companion-locale-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new CompanionConfig({ path: join(dir, "config-v2.json"), execFileImpl: async () => ({ stdout: "" }) });
  const initial = await store.loadV2();
  assert.equal(initial.locale, "auto");
  const enConfig = await store.patch({ locale: "en" }, { expectedRevision: initial.revision });
  assert.equal(enConfig.locale, "en");
  assert.equal(normalizeRuntimeConfig(enConfig).locale, "en");
  assert.equal(normalizeCompanionConfigV2({ version: 2 }).locale, "auto");
  await assert.rejects(store.patch({ locale: "fr" }, { expectedRevision: enConfig.revision }), { code: "CONFIG_INVALID" });
});

test("settings-panel 与 card-shell 在 locale=en 下输出完整英文界面并支持切换语言", async () => {
  const doc = makeDoc();
  const patches = [];
  let config = {
    version: 2, revision: 1, enabled: true, placement: "standalone-button", locale: "en",
    order: ["tasks"], cards: { tasks: { enabled: true, settings: {} } },
    launch: { proxy: { enabled: false, port: 7890 } }, agent: { autoRelaunch: true }, updates: { auto: true }
  };
  const call = async (method, params) => {
    if (method === "companion.settings.get") {
      return { config, catalog: [{ id: "tasks", title: "任务看板", defaultEnabled: true, defaultOrder: 5 }], host: "codex" };
    }
    if (method === "companion.agent.status") return { available: true, version: "0.5.10", codex: { attached: true } };
    if (method === "companion.update.status") return { supported: false };
    if (method === "companion.settings.patch") {
      patches.push(params.patch);
      config = { ...config, ...params.patch, revision: config.revision + 1 };
      return { config };
    }
    throw new Error(`unexpected ${method}`);
  };
  const panel = createSettingsPanel({ document: doc, call, locale: "en", cardTitles: new Map([["tasks", { en: "Task Board" }]]) });
  doc.body.append(panel.element);
  await panel.open();
  const text = panel.element.textContent;
  assert.match(text, /Companion Settings/);
  assert.match(text, /Language/);
  assert.match(text, /Task Board/);
  assert.match(text, /Background service running/);
  const zhRadio = walk(panel.element).find((node) => node.dataset.setting === "locale" && node.value === "zh-CN");
  assert.ok(zhRadio);
  zhRadio.checked = true;
  zhRadio.dispatchEvent(new Event("change"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(patches, [{ locale: "zh-CN" }]);

  const shell = createCardShell({ document: doc, locale: "en" });
  shell.setEmptyState({ enabled: true, count: 0 });
  assert.match(shell.root.textContent, /No cards enabled/);
  panel.destroy();
  shell.dispose();
});

test("tasks 与 usage 卡片辅助函数在 locale=en 下输出英文", () => {
  assert.equal(shortcutHintText({ enabled: true, key: "alt", mac: true, locale: "en" }), "⌥Tab switch");
  assert.equal(alertText("asking", "en"), "Waiting for your reply");
  assert.equal(windowLabel(300, "en"), "5h");
  assert.equal(windowLabel(10_080, "en"), "Weekly");
  assert.equal(antigravityWindowLabel("weekly", "Quota", "en"), "Weekly");
  assert.equal(antigravityGroupLabel({ buckets: [{ id: "gemini-pro" }] }, "en"), "Gemini Models");
  const now = Date.UTC(2026, 10, 30, 10, 0, 0);
  assert.equal(resetText((now + 45 * 60_000) / 1000, now, "en"), "Resets in 45m");
  assert.equal(shortResetText((now + 45 * 60_000) / 1000, now, "en"), "in 45m");
});
