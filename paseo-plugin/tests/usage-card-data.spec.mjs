// companion.usage 的结果 → 原版额度卡片的数据（client/usage-card-data.ts）：多 provider 各成一组，空 provider 不显示，
// 单账号不显示邮箱、同名多账号显示截短账号，余额千分位，限额 / 出错 / 读取中各有说明。
import assert from "node:assert/strict";
import { test } from "node:test";
import { usageCardData } from "../client/usage-card-data.ts";

const NOW = Date.UTC(2026, 11, 5, 8, 0);
const iso = (minutes) => new Date(NOW + minutes * 60_000).toISOString();

function provider(overrides = {}) {
  return {
    key: "paseo:codex:0", id: "codex", name: "Codex", plan: "Pro", source: "paseo", status: "available", error: null, stale: false,
    limitReached: false, fetchedAt: null, windows: [], balances: [], ...overrides,
  };
}
const result = (providers, extra = {}) => ({ fetchedAt: iso(0), dataAt: iso(-3), paseo: "ok", codex: "skipped", providers, ...extra });

test("多 provider：每个有窗口的 provider 一组（标题「名称 · 套餐」），空 provider（如 Kimi）不显示；剩余 = 100 - 已用", () => {
  const data = usageCardData(result([
    provider({ name: "Codex (someone.long.name@example.com)", windows: [{ id: "5h", label: "5-hour", usedPct: 22, resetsAt: iso(95), tone: null }, { id: "w", label: "Weekly", usedPct: 64, resetsAt: iso(4320), tone: null }] }),
    provider({ key: "paseo:claude:0", id: "claude", name: "Claude", plan: "Max", windows: [{ id: "5h", label: "5-hour", usedPct: 81.4, resetsAt: null, tone: null }] }),
    provider({ key: "paseo:kimi:0", id: "kimi", name: "Kimi", plan: null }),
  ]), "zh-CN");
  assert.deepEqual(data.providers.map((item) => item.title), ["Codex · Pro", "Claude · Max"]);
  assert.equal(data.providers.some((item) => /Kimi/.test(item.title)), false);
  assert.equal(JSON.stringify(data).includes("someone.long"), false, "单账号不显示邮箱");
  const [codex, claude] = data.providers;
  assert.deepEqual(codex.items.map((item) => [item.label, item.remaining]), [["5h", 78], ["周", 36]], "中文界面窗口名精简");
  assert.equal(codex.items[0].resetsAt, Math.floor(Date.parse(iso(95)) / 1000), "重置时间是秒级时间戳");
  assert.equal(codex.items[1].hint, "Weekly", "完整窗口名放在提示里");
  assert.equal(claude.items[0].resetsAt, null);
  assert.equal(data.fetchedAt, Date.parse(iso(-3)), "更新时间按数据采样时间 dataAt");
  assert.equal(data.ok, true);
  assert.deepEqual(data.limits, [], "不走 Codex 单 provider 的 limits 形状");
});

test("同名多账号显示截短账号；英文界面窗口名保持原样", () => {
  const data = usageCardData(result([
    provider({ name: "Codex (alice.really.long.address@example.com)", windows: [{ id: "5h", label: "5-hour", usedPct: 10, resetsAt: null, tone: null }] }),
    provider({ key: "paseo:codex:1", name: "Codex (bob@example.com)", windows: [{ id: "5h", label: "5-hour", usedPct: 50, resetsAt: null, tone: null }] }),
  ]), "en");
  assert.equal(data.providers.length, 2);
  assert.notEqual(data.providers[0].title, data.providers[1].title);
  assert.ok(data.providers.every((item) => item.title.startsWith("Codex")));
  assert.ok(data.providers[1].title.includes("bob"));
  assert.ok(data.providers[0].title.length < "Codex (alice.really.long.address@example.com) · Pro".length, "长邮箱被截短");
});

test("余额千分位且不重复单位；限额、出错、过期各有说明，不带原始路径以外的东西", () => {
  const data = usageCardData(result([
    provider({ windows: [{ id: "5h", label: "5h", usedPct: 100, resetsAt: null, tone: null }], balances: [{ id: "c", label: "Credits", text: "57004.36 credits", tone: null }], limitReached: true }),
    provider({ key: "paseo:claude:0", id: "claude", name: "Claude", plan: null, status: "error", error: "额度接口超时", stale: true, windows: [{ id: "5h", label: "5h", usedPct: 20, resetsAt: null, tone: null }] }),
  ]), "zh-CN");
  const texts = data.notes.map((note) => note.text);
  assert.ok(texts.some((text) => /^Codex 57,004(\.36)? credits$/.test(text)), texts.join(" | "));
  assert.equal(data.notes.find((note) => /已达限额/.test(note.text)).tone, "bad");
  const stale = data.notes.find((note) => note.text.startsWith("Claude"));
  assert.match(stale.text, /上次结果/);
  assert.equal(stale.tone, "warn");
});

test("读取中与无数据：本机 Codex 还在读时提示；什么都没有时给出引导", () => {
  assert.deepEqual(usageCardData(result([], { codex: "pending", paseo: "unavailable" }), "zh-CN").notes.map((note) => note.text), ["正在读取本机 Codex 额度…"]);
  const empty = usageCardData(result([provider({ name: "Kimi" })], { paseo: "empty" }), "en");
  assert.deepEqual(empty.providers, []);
  assert.equal(empty.notes.length, 1);
  assert.match(empty.notes[0].text, /No usage data/);
});
