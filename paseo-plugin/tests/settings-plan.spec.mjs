import assert from "node:assert/strict";
import { test } from "node:test";
import { companionSettings, DEFAULT_SETTINGS } from "../shared/contracts.ts";
import { PLAN_HINT_MARKER, PLAN_HINT_PROMPT, withPlanHint } from "../server/plan-hint.ts";
import { SettingsCache } from "../server/settings-cache.ts";

test("设置：默认值与 schema 一致，未知字段（如凭证）不会进设置文档", () => {
  assert.deepEqual(DEFAULT_SETTINGS, { usage: true, tasks: true, tasksAutoAdd: true, hongguo: true, emby: true, alertAttention: "pause", alertDone: "notify", planHint: false });
  // 旧版本存下的设置文档没有 tasksAutoAdd：读出来默认「自动显示活跃会话」。
  assert.equal(companionSettings.schema.parse({ tasks: true }).tasksAutoAdd, true);
  // 旧版本存下的设置文档没有 usage：读出来默认开启。
  assert.equal(companionSettings.schema.parse({ tasks: true }).usage, true);
  assert.equal(companionSettings.scope, "host");
  const parsed = companionSettings.schema.parse({ accessToken: "secret", embyToken: "secret", tasks: false });
  assert.equal(parsed.tasks, false);
  assert.equal(JSON.stringify(parsed).includes("secret"), false);
  assert.throws(() => companionSettings.schema.parse({ alertDone: "loud" }));
});

test("设置缓存：先用默认值，读到后替换并通知；无效文档保留上次的值", async () => {
  let listener = null;
  let unsubscribed = false;
  const cache = new SettingsCache({
    read: async () => ({ status: "ready", revision: "1", values: { ...DEFAULT_SETTINGS, emby: false } }),
    subscribe: (next) => {
      listener = next;
      return () => {
        unsubscribed = true;
      };
    },
  });
  const changes = [];
  cache.onChange((next, previous) => changes.push([previous.emby, next.emby, next.planHint]));
  assert.equal(cache.current.emby, true);
  cache.start();
  const loaded = await cache.load();
  assert.equal(loaded.emby, false);
  listener({ status: "invalid", revision: "2", error: "bad" });
  assert.equal(cache.current.emby, false);
  listener({ status: "ready", revision: "3", values: { ...DEFAULT_SETTINGS, emby: false, planHint: true } });
  assert.deepEqual(changes, [[true, false, false], [false, false, true]]);
  await cache.dispose();
  assert.equal(unsubscribed, true);
});

test("设置缓存：读取失败时继续用默认值", async () => {
  const cache = new SettingsCache({ read: async () => Promise.reject(new Error("offline")), subscribe: () => () => {} });
  assert.deepEqual(await cache.load(), DEFAULT_SETTINGS);
});

test("长任务先列计划：只对交互式、非后台的打开追加一次，关闭时不改请求", () => {
  const request = { purpose: "interactive", background: false, appendSystemPrompt: ["已有"] };
  const next = withPlanHint(request, true);
  assert.deepEqual(next.appendSystemPrompt, ["已有", PLAN_HINT_PROMPT]);
  assert.deepEqual(request.appendSystemPrompt, ["已有"], "不改原请求");
  assert.ok(PLAN_HINT_PROMPT.startsWith(PLAN_HINT_MARKER));
  assert.equal(withPlanHint(next, true), undefined, "不重复追加");
  assert.equal(withPlanHint(request, false), undefined);
  assert.equal(withPlanHint({ ...request, background: true }, true), undefined);
  assert.equal(withPlanHint({ ...request, purpose: "history" }, true), undefined);
  assert.deepEqual(withPlanHint({ purpose: "interactive", background: false }, true).appendSystemPrompt, [PLAN_HINT_PROMPT]);
});
