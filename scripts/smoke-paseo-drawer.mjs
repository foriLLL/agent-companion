import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CdpConnection } from "../src/cdp-connection.mjs";
import { reserveLoopbackPort } from "../src/launcher.mjs";
import { listCdpTargets } from "../src/targets.mjs";
import { resolveSmokeChrome } from "./smoke-chrome-path.mjs";

// Paseo 全局伴侣抽屉冒烟：独立临时 Chrome profile，页面仿 Paseo 0.19 的 #root（expo-reset 样式 + 顶栏 + 对话区），
// 加载本仓库刚构建的 packages/companion-core/dist/web.mjs（@agent-companion/core：原版 card-shell、attention-layer 与额度 /
// 任务看板 / Emby 卡片），额度与任务看板的数据走插件仓库（foriLLL/paseo-agent-companion）里真实的 client/usage-card-data.ts
// 与 client/drawer-tasks.ts（现场用 TypeScript 转成 JS）。
// 验证：宽屏让位 + probeRoom、probe 失败降级、窄屏浮层 + Esc、与 Paseo 0.19 真实 #overlay-root（fixed、z-index 1）的
// 层级（菜单盖在抽屉上可点、一次 Esc 只关最上层）与 z-index 9999 Modal、拖拽调宽钳位、拖拽排序、额度多 provider 渲染与
// 关闭时暂停轮询、任务看板点任务走 composers().focus() 与置顶、媒体卡片换代不清空新播放器、折叠 / 关闭即 media.release、
// 提醒暂停、右边缘呼出条、卸载零残留。
//   node scripts/build-paseo-core.mjs && node scripts/smoke-paseo-drawer.mjs [--plugin <插件仓库>] [--locale en] [--screenshot-dir <dir>]
//   插件仓库缺省依次取 $AGENT_COMPANION_PASEO_PLUGIN、与本仓库同级的 paseo-agent-companion（需要先 npm ci，用它的 typescript）。
//   --locale en：界面与示例数据用英文（给插件库截英文截图）；缺省中文。
const argValue = (name) => {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : null;
};
const shotDir = argValue("--screenshot-dir");
const LOCALE = argValue("--locale") === "en" ? "en" : "zh-CN";
const EN = LOCALE === "en";
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pluginDir = path.resolve(argValue("--plugin") ?? process.env.AGENT_COMPANION_PASEO_PLUGIN ?? path.join(root, "..", "paseo-agent-companion"));
// 示例数据的文案（截图用）：中文 / 英文。
const TEXT = EN
  ? { deploy: "Deploy to production", refactor: "Refactor the payment module", tests: "Add unit tests", helper: "Background helper", look: "Look at the current implementation", passed: "Tests pass, splitting the module next.", go: "Continue", split: "Split the gateway", waiting: "Waiting for your approval", chat: "Conversation. When the companion drawer is open, this column moves left instead of being covered." }
  : { deploy: "部署到生产环境", refactor: "重构支付模块", tests: "补单测", helper: "后台子 Agent", look: "先看现有实现", passed: "测试通过，开始拆分模块。", go: "继续", split: "拆分 gateway", waiting: "等你审批", chat: "对话流内容。全局伴侣抽屉打开时这一栏应当整体左移让位，不被盖住。" };
const ts = createRequire(path.join(pluginDir, "package.json"))("typescript");

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Paseo</title>
<style id="expo-reset">html,body{width:100%;height:100%;margin:0;padding:0;overflow:hidden}
#root{display:flex;width:100%;height:100%;flex:1;min-width:0;min-height:0;overflow:hidden}</style>
<style>body{font:13px -apple-system,BlinkMacSystemFont,sans-serif;background:#181b1a;color:#e5e5e5}
.app{flex:1;display:flex;flex-direction:column;min-width:0;background:#181b1a}
.head{height:36px;display:flex;align-items:center;justify-content:flex-end;padding:0 10px;border-bottom:1px solid #2a2d2c}
.head b{margin-right:auto}.chat{flex:1;padding:16px;overflow:auto}
.chat p{max-width:640px;line-height:1.6;color:#bdbdbd}</style></head>
<body><div id="root"><div class="app"><div class="head"><b>Workspace</b><span id="header-button">☰</span></div>
<div class="chat"><p>${TEXT.chat}</p></div></div></div></body></html>`;

async function transpile(file) {
  const source = await readFile(file, "utf8");
  return ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: false },
  }).outputText;
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(PAGE);
      return;
    }
    if (url.pathname === "/core/web.mjs") {
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      response.end(await readFile(path.join(root, "packages/companion-core/dist/web.mjs")));
      return;
    }
    const match = /^\/client\/([a-z-]+\.ts)$/.exec(url.pathname);
    if (match) {
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      response.end(await transpile(path.join(pluginDir, "client", match[1])));
      return;
    }
    response.writeHead(404);
    response.end();
  } catch (error) {
    response.writeHead(500);
    response.end(String(error));
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const port = await reserveLoopbackPort();
const profile = await mkdtemp(path.join(os.tmpdir(), "companion-paseo-drawer-"));
const chrome = spawn(resolveSmokeChrome(), [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--window-size=1440,900",
  "--autoplay-policy=no-user-gesture-required",
  "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank",
], { stdio: "ignore" });
let connection;
try {
  const deadline = Date.now() + 15_000;
  while (!connection && Date.now() < deadline) {
    try {
      const target = (await listCdpTargets(port)).find((entry) => entry.type === "page");
      if (target?.webSocketDebuggerUrl) {
        connection = new CdpConnection(target.webSocketDebuggerUrl);
        await connection.connect();
      }
    } catch {}
    if (!connection) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(connection, "独立 Chromium 必须启动");
  const evaluate = async (expression) => {
    const result = await connection.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const waitFor = (expression, label, timeoutMs = 5000) => evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + ${timeoutMs};
    const poll = () => { let ok = false; try { ok = Boolean(${expression}); } catch {} if (ok) resolve(true); else if (Date.now() > deadline) reject(new Error(${JSON.stringify(label)})); else setTimeout(poll, 25); };
    poll();
  })`);
  const viewport = (width, height) => connection.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  const screenshot = async (name) => {
    if (!shotDir) return;
    const { data } = await connection.send("Page.captureScreenshot", { format: "png" });
    await writeFile(path.join(shotDir, name), Buffer.from(data, "base64"));
  };
  const mouse = (type, x, y) => connection.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
  const key = (k) => connection.send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: k, windowsVirtualKeyCode: k === "Escape" ? 27 : 0 });

  await connection.send("Page.enable");
  await viewport(1440, 900);
  await connection.send("Page.navigate", { url: origin });
  await waitFor(`document.getElementById("root")`, "页面加载");

  // ---------- 搭建：真实的共享核心 + 插件里真实的额度 / 任务数据适配器 ----------
  await evaluate(`(async () => {
    const core = await import("/core/web.mjs");
    const { usageCardData } = await import("/client/usage-card-data.ts");
    const { createPaseoTaskSource } = await import("/client/drawer-tasks.ts");
    const iso = (offsetMinutes) => new Date(Date.now() + offsetMinutes * 60_000).toISOString();
    globalThis.log = { focus: [], screens: [], metadata: [], connect: [], release: [], calls: [], usage: 0, errors: [], taskLeases: 0 };
    // 记下 60 秒一次的额度轮询回调，冒烟里手动触发，检查抽屉关着时不再请求。
    globalThis.polls = [];
    const realSetInterval = window.setInterval.bind(window);
    window.setInterval = (callback, ms, ...rest) => { if (ms === 60000) polls.push(callback); return realSetInterval(callback, ms, ...rest); };
    globalThis.mediaHandlers = {};
    const agents = [
      { id: "a-perm", title: ${JSON.stringify(TEXT.deploy)}, status: "idle", requiresAttention: true, attentionReason: "permission", attentionTimestamp: iso(-2), createdAt: iso(-60), updatedAt: iso(-2), cwd: "/Users/x/projects/shop", metadata: {}, pendingPermissions: [{ kind: "tool", name: "Bash", title: "rm -rf dist && deploy" }] },
      { id: "a-run", title: ${JSON.stringify(TEXT.refactor)}, status: "running", createdAt: iso(-30), updatedAt: iso(-1), lastUserMessageAt: iso(-5), cwd: "/Users/x/projects/pay", metadata: {},
        model: "claude-opus-5-5", activeTurn: { turnId: "t2", startedAt: iso(-5) },
        lastUsage: { inputTokens: 4000, cachedInputTokens: 20000, outputTokens: 900, contextWindowMaxTokens: 200000 } },
      { id: "a-done", title: ${JSON.stringify(TEXT.tests)}, status: "idle", requiresAttention: true, attentionReason: "finished", attentionTimestamp: iso(-10), createdAt: iso(-40), updatedAt: iso(-10), cwd: "/Users/x/projects/shop", metadata: {} },
      { id: "a-bg", title: ${JSON.stringify(TEXT.helper)}, status: "running", background: true, createdAt: iso(-3), cwd: "/tmp", metadata: {} },
    ];
    // 悬停 Trace：a-run 的 timeline 历史（形状照 Paseo 0.19.2 的 refetch 投影条目）与实时订阅，记下订阅 / 退订次数。
    const traceStart = Date.now() - 10 * 60_000;
    const at = (seconds) => new Date(traceStart + seconds * 1000).toISOString();
    const shellCall = (callId, command, status = "completed") => ({ type: "tool_call", callId, name: "Bash", status, error: null, detail: { type: "shell", command } });
    const histories = {
      "a-run": [
        { item: { type: "user_message", text: ${JSON.stringify(TEXT.refactor)} }, turnId: "t1", timestamp: at(0), seqStart: 1, seqEnd: 1 },
        { item: { type: "reasoning", text: ${JSON.stringify(TEXT.look)} }, turnId: "t1", timestamp: at(6), seqStart: 2, seqEnd: 2 },
        { item: shellCall("c1", "npm test"), turnId: "t1", timestamp: at(20), seqStart: 3, seqEnd: 4 },
        { item: { type: "tool_call", callId: "c2", name: "Read", status: "completed", error: null, detail: { type: "read", filePath: "/x/pay/index.ts" } }, turnId: "t1", timestamp: at(24), seqStart: 5, seqEnd: 6 },
        { item: { type: "assistant_message", text: ${JSON.stringify(TEXT.passed)} }, turnId: "t1", timestamp: at(40), seqStart: 7, seqEnd: 7 },
        { item: { type: "user_message", text: ${JSON.stringify(TEXT.go)} }, turnId: "t2", timestamp: at(300), seqStart: 8, seqEnd: 8 },
        { item: { type: "reasoning", text: ${JSON.stringify(TEXT.split)} }, turnId: "t2", timestamp: at(310), seqStart: 9, seqEnd: 9 },
      ],
    };
    globalThis.timeline = { subscribes: 0, active: 0, refetches: 0, handlers: {} };
    const timelineOf = (id) => ({
      async refetch() {
        timeline.refetches += 1;
        const entries = histories[id] ?? [];
        return { entries, window: { maxSeq: entries.at(-1)?.seqEnd ?? 0 } };
      },
      subscribe(handler) {
        timeline.subscribes += 1;
        timeline.active += 1;
        timeline.handlers[id] = handler;
        let live = true;
        return Object.assign(() => { if (!live) return; live = false; timeline.active -= 1; delete timeline.handlers[id]; }, { ready: Promise.resolve(), subscriptionId: "s-" + id });
      },
    });
    const client = {
      paseo: { agents: {
        subscribe: () => () => {},
        list: async () => ({ entries: agents.map((agent) => ({ agent })), pageInfo: { nextCursor: null }, subscription: { release() {} } }),
        ref: (id) => ({ setMetadata: async (patch) => { log.metadata.push([id, patch]); }, timeline: timelineOf(id) }),
      } },
      composers: ({ agentId }) => agentId === "a-perm" || agentId === "a-done" || agentId === "a-run" ? [{ focus: async () => { log.focus.push(agentId); } }] : [],
      openScreen: (input) => log.screens.push(input),
    };
    globalThis.tasks = createPaseoTaskSource(client, { locale: ${JSON.stringify(LOCALE)}, jumpScreenId: "jump", traceLingerMs: 300, traceThrottleMs: 100 });
    const usageResult = {
      fetchedAt: iso(0), dataAt: iso(-3), paseo: "ok", codex: "skipped",
      providers: [
        { key: "p:codex:0", id: "codex", name: "Codex (someone@example.com)", plan: "Pro", source: "paseo", status: "available", error: null, stale: false, limitReached: false, fetchedAt: null,
          windows: [{ id: "5h", label: "5-hour", usedPct: 22, resetsAt: iso(95), tone: null }, { id: "w", label: "Weekly", usedPct: 64, resetsAt: iso(3 * 1440), tone: null }],
          balances: [{ id: "c", label: "Credits", text: "57004.36 credits", tone: null }] },
        { key: "p:claude:0", id: "claude", name: "Claude", plan: "Max", source: "paseo", status: "available", error: null, stale: false, limitReached: false, fetchedAt: null,
          windows: [{ id: "5h", label: "5-hour", usedPct: 81, resetsAt: iso(40), tone: null }], balances: [] },
        { key: "p:kimi:0", id: "kimi", name: "Kimi", plan: null, source: "paseo", status: "available", error: null, stale: false, limitReached: false, fetchedAt: null, windows: [], balances: [] },
      ],
    };
    globalThis.media = {
      connect(card, targetId, handlers) { log.connect.push([card, targetId]); mediaHandlers[card] = handlers; setTimeout(() => handlers.ready("s-" + card), 20); return () => log.connect.push(["stop", card, targetId]); },
      async call({ card, operation }) { log.calls.push([card, operation]); throw Object.assign(new Error("冒烟环境没有媒体后台"), { code: "CORE_UNAVAILABLE", retryable: false }); },
      async release(card, targetId) { log.release.push([card, targetId]); return { released: true }; },
    };
    globalThis.drawer = core.createCompanionDrawer({
      document, storage: localStorage, locale: ${JSON.stringify(LOCALE)},
      settings: { usage: true, tasks: true, emby: true },
      openSettings: () => log.screens.push({ settings: true }),
      onError: (error) => log.errors.push(String(error?.message ?? error)),
      sources: {
        usage: async () => { log.usage += 1; return usageCardData(usageResult, ${JSON.stringify(LOCALE)}); },
        tasks: { acquire: () => { log.taskLeases += 1; return tasks; }, release: () => { log.taskLeases -= 1; } },
        media, focusAgent: (id) => tasks.focusAgent(id),
      },
    });
    drawer.setTheme({ surface0: "#181b1a", surface1: "#212423", surface2: "#2a2d2c", foreground: "#e8e8e8", foregroundMuted: "#9a9a9a", border: "#2f3231", accent: "#20b26b", statusWarning: "#f09c42", statusDanger: "#f06d67", statusSuccess: "#19c37d" });
    drawer.setHeaderPresent(true);
    // Paseo 0.19 的 getOverlayRoot()：第一次弹出菜单时才在 body 末尾建 div#overlay-root（fixed、inset 0、pointer-events none、z-index 1），
    // 菜单（锚定弹层，层内 z-index 10）挂在它里面。
    const overlay = document.createElement("div");
    overlay.id = "overlay-root";
    overlay.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:1";
    document.body.append(overlay);
    // 宿主的 Esc：关闭最上层的菜单（Paseo 的 dispatchTopOverlayKeyDown），不 preventDefault。
    window.addEventListener("keydown", (event) => { if (event.key === "Escape") overlay.lastElementChild?.remove(); });
    globalThis.openMenu = (left, top) => {
      const menu = document.createElement("div");
      menu.className = "menu";
      menu.style.cssText = "position:absolute;left:" + left + "px;top:" + top + "px;width:260px;height:180px;pointer-events:auto;z-index:10;background:#333";
      menu.addEventListener("click", () => { globalThis.menuClicks = (globalThis.menuClicks ?? 0) + 1; });
      overlay.append(menu);
      return menu;
    };
  })()`);
  const shadow = `document.getElementById("agent-companion-drawer").shadowRoot`;
  const shellRoot = `${shadow}.querySelector(".scroller > div").shadowRoot`;
  const slot = (id) => `${shellRoot}.querySelector('.slot[data-card="${id}"]')`;
  const cardRoot = (id) => `${slot(id)}.querySelector(".content").shadowRoot`;

  // ---------- 1. 宽屏让位：#root 收缩、抽屉贴右、probeRoom 成功 ----------
  assert.equal(await evaluate(`drawer.isOpen()`), false, "默认关闭");
  await evaluate(`drawer.open()`);
  let diag = await evaluate(`drawer.diagnostics()`);
  assert.equal(diag.mode, "inset", JSON.stringify(diag));
  assert.equal(await evaluate(`document.getElementById("root").getAttribute("data-companion-room")`), "inset");
  assert.equal(await evaluate(`Math.round(document.getElementById("root").getBoundingClientRect().right)`), 1440 - diag.width, "#root 右边缘让到抽屉左侧");
  assert.equal(await evaluate(`document.getElementById("root").getAttribute("style")`), null, "不写 #root 的内联 style");
  const panelRect = await evaluate(`(() => { const r = ${shadow}.querySelector(".panel").getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; })()`);
  assert.deepEqual(panelRect, { left: 1440 - diag.width, top: 0, right: 1440, bottom: 900 });
  assert.equal(await evaluate(`getComputedStyle(document.getElementById("agent-companion-drawer")).zIndex`), "1", "与 #overlay-root 同级");
  assert.deepEqual(await evaluate(`[...document.body.children].map((node) => node.id).filter((id) => id === "agent-companion-drawer" || id === "overlay-root")`), ["agent-companion-drawer", "overlay-root"], "抽屉排在 #overlay-root 之前：宿主菜单盖在抽屉上");
  // 宽屏让位模式：抽屉区域里弹出的宿主菜单在最上面，可以点。
  await evaluate(`openMenu(1440 - 300, 120)`);
  assert.equal(await evaluate(`document.elementFromPoint(1440 - 200, 200)?.className`), "menu", "让位模式下宿主菜单盖在抽屉上");
  await mouse("mousePressed", 1440 - 200, 200);
  await mouse("mouseReleased", 1440 - 200, 200);
  assert.equal(await evaluate(`globalThis.menuClicks`), 1, "菜单可以点");
  await key("Escape");
  assert.equal(await evaluate(`document.querySelectorAll("#overlay-root .menu").length`), 0, "Esc 关闭菜单");
  assert.equal(await evaluate(`drawer.isOpen()`), true, "让位模式 Esc 不收起抽屉");
  assert.equal(await evaluate(`document.elementFromPoint(1440 - 200, 200)?.id`), "agent-companion-drawer", "菜单关闭后指针回到抽屉");
  assert.equal(await evaluate(`getComputedStyle(${shadow}.querySelector(".bar")).webkitAppRegion ?? "drag"`), "drag", "让位模式顶部是窗口拖动带");

  // ---------- 2. 三张原版卡片：顺序、Emby 默认收起、额度多 provider ----------
  assert.deepEqual(await evaluate(`[...${shellRoot}.querySelectorAll(".slot")].map((node) => node.dataset.card)`), ["usage", "tasks", "emby"]);
  assert.equal(await evaluate(`${slot("emby")}.dataset.collapsed`), "true", "Emby 默认收起");
  await waitFor(`${cardRoot("usage")}.querySelectorAll(".bar").length === 3`, "额度卡片渲染三个窗口");
  const usageText = await evaluate(`${cardRoot("usage")}.textContent`);
  // 套餐名是标题旁的独立标签（.plan），textContent 里与名称相连。
  assert.match(usageText, /CodexPro/);
  assert.match(usageText, /ClaudeMax/);
  assert.match(usageText, /57,004/, "Credits 千分位");
  assert.doesNotMatch(usageText, /Kimi/, "空 provider 不显示");
  assert.doesNotMatch(usageText, /someone@/, "单账号不显示邮箱");
  if (!EN) assert.match(usageText, /周/, "中文界面窗口名精简");
  assert.equal(await evaluate(`${cardRoot("usage")}.querySelector(".sections").dataset.layout`), "grid", "多分组用原版两列细条");

  // ---------- 3. 任务看板：Paseo Agent 数据、排序、过滤后台 Agent、点任务走 composers().focus() ----------
  await waitFor(`${cardRoot("tasks")}.querySelectorAll("li.task").length === 3`, "任务看板三行（后台 Agent 被过滤）");
  assert.deepEqual(await evaluate(`[...${cardRoot("tasks")}.querySelectorAll("li.task")].map((node) => node.dataset.id)`), ["a-perm", "a-run", "a-done"], "按最近动静排序（待审批 2 分钟前、进行中 5 分钟前发起、新结果 10 分钟前）");
  if (!EN) {
    assert.match(await evaluate(`${cardRoot("tasks")}.querySelector('li[data-id="a-perm"]').textContent`), /待确认/);
    assert.match(await evaluate(`${slot("tasks")}.querySelector(".slot-summary").textContent`), /1 待处理/);
  }
  await evaluate(`${cardRoot("tasks")}.querySelector('li[data-id="a-done"] .main').click()`);
  await waitFor(`log.focus.includes("a-done")`, "点任务切到左边对话");
  assert.equal(await evaluate(`drawer.isOpen()`), true, "点任务不收起抽屉");
  assert.deepEqual(await evaluate(`log.screens`), [], "能切到对话时不走跳转页");
  assert.equal(await evaluate(`log.taskLeases`), 1, "任务卡片挂着时取用一份任务数据源");
  // 置顶：Paseo 的任务行带置顶按钮（threads.pinnable），写 agent-companion.pinnedAt。
  assert.equal(await evaluate(`${cardRoot("tasks")}.querySelector('li[data-id="a-run"] [data-action="pin"]').getAttribute("aria-pressed")`), "false");
  await evaluate(`${cardRoot("tasks")}.querySelector('li[data-id="a-run"] [data-action="pin"]').click()`);
  await waitFor(`log.metadata.some(([id, patch]) => id === "a-run" && typeof patch["agent-companion.pinnedAt"] === "string")`, "置顶写 metadata");
  // 完成 ✓：写 HANDLED_KEY，任务从看板移出并出现撤销条。
  await evaluate(`${cardRoot("tasks")}.querySelector('li[data-id="a-done"] [data-action="done"]').click()`);
  await waitFor(`log.metadata.some(([id, patch]) => id === "a-done" && typeof patch["agent-companion.handledAt"] === "string")`, "完成写 metadata");
  await waitFor(`!${cardRoot("tasks")}.querySelector('li[data-id="a-done"]')`, "完成后移出看板");
  await screenshot("drawer-inset-dark.png");

  // ---------- 3b. 悬停 Trace：按需订阅 timeline、浮层在看板左边且不出视口、TPS、宿主菜单盖在浮层上、实时更新、各种关闭都退订 ----------
  const peek = `${cardRoot("tasks")}.querySelector(".peek")`;
  const hoverTask = async (id) => {
    const point = await evaluate(`(() => { const r = ${cardRoot("tasks")}.querySelector('li[data-id="${id}"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await mouse("mouseMoved", point.x - 1, point.y);
    await mouse("mouseMoved", point.x, point.y);
  };
  assert.equal(await evaluate(`timeline.subscribes`), 0, "没悬停时不订阅 timeline");
  assert.equal(await evaluate(`${peek}.hasAttribute("popover")`), false, "Paseo 里不用顶层 popover（会盖住宿主 Modal / 菜单）");
  await hoverTask("a-run");
  await waitFor(`${peek}.hasAttribute("data-open")`, "悬停弹出 Trace 浮层");
  await waitFor(`${peek}.innerHTML.includes("npm test") && ${peek}.innerHTML.includes(${JSON.stringify(TEXT.split)})`, "Trace 画出两个回合的模型段与工具");
  assert.equal(await evaluate(`timeline.subscribes`), 1, "悬停才订阅这个 Agent 的 timeline");
  const peekHtml = await evaluate(`${peek}.innerHTML`);
  for (const lane of EN ? ["Model", "Shell", "Read"] : ["模型", "命令", "读取"]) assert.ok(peekHtml.includes(lane), `泳道：${lane}`);
  assert.match(peekHtml, /claude-opus-5-5/, "显示模型");
  diag = await evaluate(`drawer.diagnostics()`);
  const peekRect = await evaluate(`(() => { const r = ${peek}.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; })()`);
  assert.ok(peekRect.width >= 300 && peekRect.height > 60, `浮层有尺寸：${JSON.stringify(peekRect)}`);
  assert.ok(peekRect.left >= 0 && peekRect.top >= 0 && peekRect.bottom <= 900, `浮层在视口内：${JSON.stringify(peekRect)}`);
  const boardLeft = await evaluate(`${slot("tasks")}.querySelector(".content").getBoundingClientRect().left`);
  assert.ok(peekRect.right <= boardLeft && peekRect.right >= boardLeft - 12, `浮层贴在看板左边、不盖住看板：${JSON.stringify(peekRect)} / 看板 ${boardLeft}`);
  assert.ok(peekRect.left < 1440 - diag.width, "浮层伸出抽屉、在对话区上方（没被抽屉裁掉）");
  const peekCenter = { x: Math.round(peekRect.left + peekRect.width / 2), y: Math.round(peekRect.top + Math.min(peekRect.height / 2, 40)) };
  assert.equal(await evaluate(`${peek}.contains(${cardRoot("tasks")}.elementFromPoint(${peekCenter.x}, ${peekCenter.y}))`), true, "浮层真的显示出来（没被抽屉的 overflow 裁掉）");
  // Paseo 的菜单（#overlay-root）与 Modal 盖在 Trace 浮层上。
  await evaluate(`openMenu(${peekCenter.x - 130}, ${peekCenter.y - 20})`);
  assert.equal(await evaluate(`document.elementFromPoint(${peekCenter.x}, ${peekCenter.y})?.className`), "menu", "宿主菜单盖在 Trace 浮层上");
  await evaluate(`document.querySelector("#overlay-root .menu").remove()`);
  await evaluate(`(() => { const modal = document.createElement("div"); modal.id = "host-modal"; modal.style.cssText = "position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.4)"; document.body.append(modal); })()`);
  assert.equal(await evaluate(`document.elementFromPoint(${peekCenter.x}, ${peekCenter.y})?.id`), "host-modal", "宿主 Modal / Cmd+K 盖在 Trace 浮层上");
  await evaluate(`document.getElementById("host-modal").remove()`);
  // 实时：usage 与新工具经长轮询推到浮层上；输出 token ÷ 模型用时 = TPS（统计区「token 速度」与模型段提示里的 tok/s）。
  await evaluate(`timeline.handlers["a-run"]({ agentId: "a-run", event: { type: "usage_updated", provider: "claude", turnId: "t2", usage: { inputTokens: 3000, outputTokens: 1500 } }, timestamp: new Date().toISOString(), seq: 10 })`);
  await evaluate(`timeline.handlers["a-run"]({ agentId: "a-run", event: { type: "timeline", turnId: "t2", item: { type: "tool_call", callId: "live", name: "Bash", status: "running", error: null, detail: { type: "shell", command: "cargo build --release" } } }, timestamp: new Date().toISOString(), seq: 11 })`);
  await waitFor(`${peek}.innerHTML.includes("cargo build")`, "实时事件更新 Trace 浮层");
  await waitFor(`${peek}.textContent.includes(${JSON.stringify(EN ? "Speed" : "token 速度")}) && ${peek}.innerHTML.includes("tok/s")`, "TPS：统计区与模型段都显示 token 速度");
  assert.match(await evaluate(`${peek}.textContent`), /1\.5k|1,500|1500/, "输出 token 数");
  await screenshot("drawer-trace-peek.png");
  // 移开鼠标：浮层关闭，稍后退订。
  await mouse("mouseMoved", 200, 450);
  await waitFor(`!${peek}.hasAttribute("data-open")`, "移开后浮层关闭");
  await waitFor(`timeline.active === 0`, "浮层关了退订 timeline");
  // 收起看板卡片：浮层与订阅一起清理。
  await hoverTask("a-run");
  await waitFor(`${peek}.hasAttribute("data-open") && timeline.active === 1`, "再次悬停重新订阅");
  await evaluate(`${slot("tasks")}.querySelector(".slot-bar").click()`);
  await waitFor(`timeline.active === 0`, "收起看板卡片退订 timeline");
  assert.equal(await evaluate(`${slot("tasks")}.querySelector(".content")?.shadowRoot?.querySelector(".peek[data-open]") ?? null`), null, "收起后没有残留浮层");
  await evaluate(`${slot("tasks")}.querySelector(".slot-bar").click()`);
  await waitFor(`${cardRoot("tasks")}.querySelectorAll("li.task").length === 2`, "展开后看板重新渲染");
  // 关闭抽屉：同样清理。
  await hoverTask("a-run");
  await waitFor(`${peek}.hasAttribute("data-open") && timeline.active === 1`, "再次悬停重新订阅");
  await evaluate(`drawer.close()`);
  await waitFor(`timeline.active === 0`, "关闭抽屉退订 timeline");
  assert.equal(await evaluate(`${peek}.hasAttribute("data-open")`), false, "关闭抽屉后浮层不留");
  await evaluate(`drawer.open()`);
  await waitFor(`drawer.diagnostics().mode === "inset"`, "重新打开抽屉");

  // ---------- 4. Emby 默认收起不建会话；展开即连播放会话并挂原版卡片；折叠 → media.release；展开 → 新 targetId ----------
  assert.equal(await evaluate(`log.connect.some(([card]) => card === "emby")`), false, "Emby 收起时不建会话");
  await evaluate(`${slot("emby")}.querySelector(".slot-bar").click()`);
  await waitFor(`log.connect.some(([card]) => card === "emby")`, "展开 Emby 连播放会话");
  await waitFor(`log.calls.some(([card]) => card === "emby")`, "Emby 卡片开始请求");
  const firstTarget = await evaluate(`drawer.diagnostics().cards.emby.targetId`);
  await evaluate(`${slot("emby")}.querySelector(".slot-bar").click()`);
  await waitFor(`log.release.some(([card, id]) => card === "emby" && id === ${JSON.stringify(firstTarget)})`, "折叠 Emby 立即 media.release");
  await evaluate(`${slot("emby")}.querySelector(".slot-bar").click()`);
  await waitFor(`drawer.diagnostics().cards.emby.targetId && drawer.diagnostics().cards.emby.targetId !== ${JSON.stringify(firstTarget)}`, "重新展开换新 targetId");

  // ---------- 4b. 会话换代：旧播放器卸载完才挂新的，新播放器不会被旧实例清空 ----------
  await waitFor(`drawer.diagnostics().cards.emby.mounted && ${cardRoot("emby")}.querySelector(".emby-card")`, "Emby 卡片挂载");
  await evaluate(`mediaHandlers.emby.ready("s-emby-2")`);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(await evaluate(`drawer.diagnostics().cards.emby.mounted`), true, "换代后新播放器已挂载");
  assert.ok(await evaluate(`Boolean(${cardRoot("emby")}.querySelector(".emby-card"))`), "换代后新播放器的界面还在（没被旧实例清空）");

  // ---------- 5. 提醒：companion.attention 事件只在媒体播放时显示，pause 级别先暂停 ----------
  const alert = (id) => `drawer.notify({ id: "perm:x:${id}", kind: "permission", agentId: "a-perm", title: ${JSON.stringify(TEXT.deploy)}, body: ${JSON.stringify(TEXT.waiting)}, pause: true })`;
  assert.equal(await evaluate(alert(1)), false, "没在播放时不打断");
  await waitFor(`drawer.diagnostics().cards.emby.mounted && ${cardRoot("emby")}.querySelector(".emby-card")`, "Emby 卡片重新挂载");
  await evaluate(`(() => {
    const root = ${cardRoot("emby")}.querySelector(".emby-card");
    const video = document.createElement("video");
    video.muted = true; video.loop = true;
    const canvas = document.createElement("canvas"); canvas.width = 160; canvas.height = 90;
    const paint = canvas.getContext("2d");
    globalThis.frame = setInterval(() => { paint.fillStyle = "hsl(" + (Date.now() / 10 % 360) + ",60%,50%)"; paint.fillRect(0, 0, 160, 90); }, 30);
    video.srcObject = canvas.captureStream(30);
    root.append(video);
    globalThis.video = video;
    return video.play();
  })()`);
  await waitFor(`!video.paused`, "视频开始播放");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await evaluate(alert(2)), true, "播放中提醒");
  assert.equal(await evaluate(`video.paused`), true, "pause 级别先暂停视频");
  await waitFor(`document.getElementById("agent-companion-attention")?.shadowRoot.querySelector(".go")`, "提醒带「去处理」");
  await screenshot("drawer-attention.png");
  await evaluate(`document.getElementById("agent-companion-attention").shadowRoot.querySelector(".go").click()`);
  await waitFor(`log.focus.filter((id) => id === "a-perm").length === 1`, "去处理切到对应 Agent");
  await evaluate(`clearInterval(frame); video.remove()`);

  // ---------- 6. 拖拽调宽：钳位到 min(560, 48vw) 与 300 ----------
  const handle = await evaluate(`(() => { const r = ${shadow}.querySelector(".resize").getBoundingClientRect(); return { x: r.left + r.width / 2, y: 300 }; })()`);
  await mouse("mousePressed", handle.x, handle.y);
  await mouse("mouseMoved", 200, handle.y);
  await mouse("mouseReleased", 200, handle.y);
  assert.equal(await evaluate(`drawer.diagnostics().width`), 560, "向左拖到底：上限 560");
  await evaluate(`drawer.setWidth(10)`);
  assert.equal(await evaluate(`drawer.diagnostics().width`), 300, "下限 300");
  await evaluate(`drawer.setWidth(420)`);
  assert.equal(await evaluate(`JSON.parse(localStorage.getItem("paseo-companion.drawer")).width`), 420, "宽度按设备记忆（独立前缀）");
  assert.equal(await evaluate(`Math.round(document.getElementById("root").getBoundingClientRect().right)`), 1440 - 420, "调宽后让位同步");

  // ---------- 7. 拖拽排序：把 Emby 拖到额度前 ----------
  await evaluate(`(() => {
    const transfer = new DataTransfer();
    const head = ${slot("emby")}.querySelector(".slot-head");
    const target = ${slot("usage")};
    const rect = target.getBoundingClientRect();
    head.dispatchEvent(new DragEvent("dragstart", { bubbles: true, composed: true, dataTransfer: transfer }));
    target.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer, clientY: rect.top + 2 }));
    target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer, clientY: rect.top + 2 }));
    head.dispatchEvent(new DragEvent("dragend", { bubbles: true, composed: true, dataTransfer: transfer }));
  })()`);
  assert.deepEqual(await evaluate(`drawer.diagnostics().order`), ["emby", "usage", "tasks"]);
  assert.deepEqual(await evaluate(`JSON.parse(localStorage.getItem("paseo-companion.drawer")).order`), ["emby", "usage", "tasks"], "顺序按设备记忆");
  await evaluate(`(() => {
    const transfer = new DataTransfer();
    const head = ${slot("emby")}.querySelector(".slot-head");
    const target = ${slot("tasks")};
    const rect = target.getBoundingClientRect();
    head.dispatchEvent(new DragEvent("dragstart", { bubbles: true, composed: true, dataTransfer: transfer }));
    target.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer, clientY: rect.bottom - 2 }));
    target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer, clientY: rect.bottom - 2 }));
  })()`);
  assert.deepEqual(await evaluate(`drawer.diagnostics().order`), ["usage", "tasks", "emby"], "拖回末尾");

  // ---------- 8. probeRoom 失败（宿主样式不让收缩）→ 撤销属性并降级浮层 ----------
  await evaluate(`(() => { const style = document.createElement("style"); style.id = "block-room"; style.textContent = "#root{min-width:100vw !important}"; document.head.append(style); window.dispatchEvent(new Event("resize")); })()`);
  await waitFor(`drawer.diagnostics().mode === "overlay"`, "probe 失败降级浮层");
  assert.equal(await evaluate(`drawer.diagnostics().roomFallback`), "probe-failed");
  assert.equal(await evaluate(`document.getElementById("root").hasAttribute("data-companion-room")`), false, "撤销让位属性");
  await evaluate(`document.getElementById("block-room").remove(); window.dispatchEvent(new Event("resize"))`);
  await waitFor(`drawer.diagnostics().mode === "inset"`, "样式恢复后重新让位");

  // ---------- 9. 窄屏浮层：顶栏下方开始、左侧阴影、Esc 收起；宿主弹层开着时 Esc 留给宿主 ----------
  await viewport(820, 760);
  await waitFor(`drawer.diagnostics().mode === "overlay"`, "窄屏浮层");
  assert.equal(await evaluate(`document.getElementById("root").hasAttribute("data-companion-room")`), false, "窄屏不让位");
  assert.equal(await evaluate(`Math.round(${shadow}.querySelector(".panel").getBoundingClientRect().top)`), 36, "浮层从顶栏下方开始");
  assert.notEqual(await evaluate(`getComputedStyle(${shadow}.querySelector(".panel")).boxShadow`), "none", "浮层带阴影");
  await screenshot("drawer-overlay-narrow.png");
  // Paseo 菜单（#overlay-root 里，pointer-events auto）弹在抽屉区域：在最上层、可点；一次 Esc 只关菜单，下一次才收起抽屉。
  await evaluate(`openMenu(500, 120)`);
  assert.equal(await evaluate(`document.elementFromPoint(600, 200)?.className`), "menu", "浮层模式下宿主菜单盖在抽屉上");
  await mouse("mousePressed", 600, 200);
  await mouse("mouseReleased", 600, 200);
  assert.equal(await evaluate(`globalThis.menuClicks`), 2, "菜单可以点");
  await key("Escape");
  assert.equal(await evaluate(`document.querySelectorAll("#overlay-root .menu").length`), 0, "第一次 Esc 关闭菜单");
  assert.equal(await evaluate(`drawer.isOpen()`), true, "同一次 Esc 不收起抽屉");
  assert.equal(await evaluate(`document.elementFromPoint(600, 200)?.id`), "agent-companion-drawer", "菜单关闭后指针回到抽屉");
  // z-index 9999 的 Modal / Cmd+K（body 直接子节点）：盖在抽屉上，开着时 Esc 不收起抽屉。
  await evaluate(`(() => { const modal = document.createElement("div"); modal.id = "host-modal"; modal.style.cssText = "position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.4)"; document.body.append(modal); })()`);
  await waitFor(`drawer.diagnostics().hostOverlay`, "识别宿主 Modal");
  assert.equal(await evaluate(`document.elementFromPoint(800, 300)?.id`), "host-modal", "宿主 Modal 盖在抽屉之上");
  await key("Escape");
  assert.equal(await evaluate(`drawer.isOpen()`), true, "宿主 Modal 开着时 Esc 不收起抽屉");
  await evaluate(`document.getElementById("host-modal").remove()`);
  await waitFor(`!drawer.diagnostics().hostOverlay`, "Modal 关闭后恢复");
  await key("Escape");
  await waitFor(`!drawer.isOpen()`, "Esc 收起浮层抽屉");
  await waitFor(`log.release.filter(([card]) => card === "emby").length >= 2`, "关闭抽屉释放 Emby 会话");
  assert.equal(await evaluate(`drawer.diagnostics().cards.emby.mounted`), false);

  // 额度轮询：抽屉关着时 60 秒轮询不请求；重新打开立即刷新。
  assert.ok(await evaluate(`polls.length`) >= 1, "额度卡片登记了 60 秒轮询");
  const usageClosed = await evaluate(`log.usage`);
  await evaluate(`polls.forEach((callback) => callback())`);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await evaluate(`log.usage`), usageClosed, "抽屉关着时轮询不请求额度");

  // ---------- 10. 无顶栏页面：右边缘呼出条 ----------
  await viewport(1440, 900);
  assert.equal(await evaluate(`${shadow}.querySelector(".edge").hidden`), true, "有顶栏按钮时不显示呼出条");
  await evaluate(`drawer.setHeaderPresent(false)`);
  assert.equal(await evaluate(`${shadow}.querySelector(".edge").hidden`), false, "无顶栏页面显示呼出条");
  await evaluate(`${shadow}.querySelector(".edge").click()`);
  await waitFor(`drawer.isOpen() && drawer.diagnostics().mode === "inset"`, "呼出条打开抽屉");
  await waitFor(`log.usage > ${usageClosed}`, "重新打开立即刷新额度");
  const usageOpen = await evaluate(`log.usage`);
  await evaluate(`polls.forEach((callback) => callback())`);
  await waitFor(`log.usage > ${usageOpen}`, "抽屉开着时轮询照常请求");
  assert.equal(await evaluate(`${shadow}.querySelector(".edge").hidden`), true, "打开后呼出条隐藏");
  // 亮色主题：没有顶栏推送时按页面背景采样。
  await evaluate(`document.body.style.background = "#ffffff"; document.querySelector(".app").style.background = "#ffffff"`);
  await new Promise((resolve) => setTimeout(resolve, 3300));
  assert.equal(await evaluate(`document.getElementById("agent-companion-drawer").style.getPropertyValue("color-scheme")`), "light", "无顶栏时按页面背景切到亮色");
  await screenshot("drawer-inset-light.png");

  // ---------- 11. 卸载零残留 ----------
  const releasedBefore = await evaluate(`log.release.length`);
  await evaluate(`drawer.dispose()`);
  assert.equal(await evaluate(`document.getElementById("agent-companion-drawer")`), null, "移除抽屉宿主");
  assert.equal(await evaluate(`document.getElementById("agent-companion-drawer-room")`), null, "移除让位样式");
  assert.equal(await evaluate(`document.getElementById("agent-companion-attention")`), null, "移除提醒层");
  assert.equal(await evaluate(`[...document.getElementById("root").attributes].map((a) => a.name).filter((n) => n.startsWith("data-companion")).length`), 0, "#root 不留 data-companion-*");
  assert.ok(await evaluate(`log.release.length`) > releasedBefore, "卸载时 media.release 正在播放的会话");
  assert.equal(await evaluate(`log.taskLeases`), 0, "卸载时还回任务数据源");
  assert.equal(await evaluate(`timeline.active`), 0, "没有遗留的 timeline 订阅");
  assert.equal(await evaluate(`Math.round(document.getElementById("root").getBoundingClientRect().right)`), 1440, "#root 恢复全宽");
  const errors = await evaluate(`log.errors.filter((message) => !/冒烟环境没有媒体后台/.test(message))`);
  assert.deepEqual(errors, []);
  console.log("Paseo drawer smoke passed:", JSON.stringify({ focus: await evaluate(`log.focus`), releases: await evaluate(`log.release.length`), usageReads: await evaluate(`log.usage`) }));
} finally {
  connection?.close();
  chrome.kill("SIGTERM");
  await new Promise((resolve) => { chrome.once("exit", resolve); setTimeout(resolve, 2000).unref(); });
  await rm(profile, { recursive: true, force: true });
  server.close();
}
