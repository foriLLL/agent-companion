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

test("多 provider：每个有窗口的 provider 一组（标题是名称，套餐单独给 plan 显示成标签），空 provider（如 Kimi）不显示；剩余 = 100 - 已用", () => {
  const data = usageCardData(result([
    provider({ name: "Codex (someone.long.name@example.com)", windows: [{ id: "5h", label: "5-hour", usedPct: 22, resetsAt: iso(95), tone: null }, { id: "w", label: "Weekly", usedPct: 64, resetsAt: iso(4320), tone: null }] }),
    provider({ key: "paseo:claude:0", id: "claude", name: "Claude", plan: "Max", windows: [{ id: "5h", label: "5-hour", usedPct: 81.4, resetsAt: null, tone: null }] }),
    provider({ key: "paseo:kimi:0", id: "kimi", name: "Kimi", plan: null }),
  ]), "zh-CN");
  assert.deepEqual(data.providers.map((item) => [item.title, item.plan]), [["Codex", "Pro"], ["Claude", "Max"]]);
  assert.deepEqual(data.providers.map((item) => item.id), ["codex", "claude"], "来源 id 交给卡片画品牌图标");
  assert.equal(data.providers.some((item) => item.title.includes("·")), false, "标题里不再用 · 拼套餐");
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
  assert.ok(data.providers[0].title.length < "Codex (alice.really.long.address@example.com)".length, "长邮箱被截短");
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

test("窗口统一：5 小时窗口都叫 5h（Claude 的 Session 也是），每组左 5h 右 周；Antigravity 分组成对", () => {
  const H5 = 5 * 3600;
  const WK = 7 * 86400;
  const data = usageCardData(result([
    provider({ key: "paseo:antigravity:0", id: "antigravity", name: "Antigravity", plan: null, windows: [
      { id: "g-w", label: "Gemini · Weekly", usedPct: 1, resetsAt: null, tone: null, durationSeconds: WK },
      { id: "g-5", label: "Gemini · 5h", usedPct: 2, resetsAt: null, tone: null, durationSeconds: H5 },
      { id: "c-w", label: "Claude & GPT · Weekly", usedPct: 56, resetsAt: null, tone: null, durationSeconds: WK },
      { id: "c-5", label: "Claude & GPT · 5h", usedPct: 0, resetsAt: null, tone: null, durationSeconds: H5 },
    ] }),
    provider({ key: "paseo:claude-proxied:0", id: "claude-proxied", name: "Claude (claude)", plan: "Max 5x", windows: [
      { id: "weekly", label: "Weekly", usedPct: 68, resetsAt: null, tone: null, durationSeconds: WK },
      { id: "weekly_fable", label: "Weekly · Fable", usedPct: 1, resetsAt: null, tone: null, durationSeconds: WK },
      { id: "five_hour", label: "Session", usedPct: 44, resetsAt: null, tone: null, durationSeconds: H5 },
    ] }),
    provider({ key: "paseo:codex:0", id: "codex", name: "Codex", windows: [
      { id: "x", label: "Mystery", usedPct: 5, resetsAt: null, tone: null },
      { id: "weekly", label: "Weekly", usedPct: 20, resetsAt: null, tone: null, durationSeconds: WK },
      { id: "five_hour", label: "5-hour", usedPct: 10, resetsAt: null, tone: null, durationSeconds: H5 },
    ] }),
  ]), "zh-CN");
  const [agy, claude, codex] = data.providers;
  assert.deepEqual(agy.items.map((item) => item.label), ["Gemini · 5h", "Gemini · 周", "Claude & GPT · 5h", "Claude & GPT · 周"]);
  assert.deepEqual(claude.items.map((item) => item.label), ["5h", "周", "周 · Fable"]);
  assert.equal(claude.items[0].hint, "Session", "完整原名留在提示里");
  assert.deepEqual(codex.items.map((item) => item.label), ["5h", "周", "Mystery"], "不知道长度的排最后");
  const en = usageCardData(result([provider({ key: "paseo:claude:0", id: "claude", name: "Claude", windows: [
    { id: "five_hour", label: "Session", usedPct: 1, resetsAt: null, tone: null, durationSeconds: H5 },
  ] })]), "en");
  assert.equal(en.providers[0].items[0].label, "5h");
});

test("窗口排序：没有长度信息时保持原顺序", () => {
  const data = usageCardData(result([provider({ key: "paseo:x:0", id: "x", name: "X", windows: [
    { id: "a", label: "Gemini · Weekly", usedPct: 1, resetsAt: null, tone: null },
    { id: "b", label: "Gemini 5-hour", usedPct: 1, resetsAt: null, tone: null },
    { id: "c", label: "Claude/GPT · Weekly", usedPct: 1, resetsAt: null, tone: null },
  ] })]), "zh-CN");
  assert.deepEqual(data.providers[0].items.map((item) => item.hint), ["Gemini · Weekly", "Gemini 5-hour", "Claude/GPT · Weekly"]);
});
