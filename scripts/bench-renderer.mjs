#!/usr/bin/env node
// 页面基准（设计文档 8.5）：在独立无头 Chromium 里为每个宿主搭一个最小宿主页面，注入真实的页面产物
// （Renderer Core + 该宿主 Adapter，旧版检出则是单一平台 bundle）与真实的任务看板卡片，后台用页面内的假 RPC。
// 度量：
// - 正文流式输出（每 50ms 追加一段消息）导致的额外布局同步次数（卡片区打开 / 关闭两种状态），预算 ≤2 次/s；
// - 单次布局同步耗时 P95：稳态（流式输出 + 预热后的窗口缩放 12 次）期间 Adapter 诊断 layoutStats 新增的样本，预算 ≤2ms
//   （窗口缩放本身必需的整页重排由探针先行强制并单独计时，不计入适配器）。适配器所有直接改动弹层位置的入口
//   （完整扫描、几何跟随、宿主抽屉自己的定位）都计入样本；稳态一个样本都没有时不退回全程 P95，按「无统计」判为不达标；
// - 卡片区关闭时的连续 rAF：按 rAF 的帧时间戳去重（同一帧里的多个回调算一帧），相邻帧里接连执行的最长长度，
//   预算为 0 条链（≥3 帧算连续）；
// - 关闭卡片后遗留的定时器、rAF、观察器与全局事件监听（相对挂载前的基线），预算 0；卡片 effects 的活动登记数，预算 0。
//
// 用法：node scripts/bench-renderer.mjs [--root <仓库目录>] [--hosts codex,antigravity,t3-code] [--json] [--no-assert]
// 环境变量 CHROME 指定浏览器。--root 指向旧版检出可做前后对比（需先在那里生成产物）。
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CdpConnection } from "../src/transports/cdp/connection.mjs";
import { reserveLoopbackPort } from "../src/launcher.mjs";
import { listCdpTargets } from "../src/transports/cdp/targets.mjs";
import { resolveSmokeChrome } from "./smoke-chrome-path.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const ROOT = resolve(option("--root", dirname(dirname(fileURLToPath(import.meta.url)))));
const HOSTS = option("--hosts", "codex,antigravity,t3-code").split(",");
const JSON_OUTPUT = args.includes("--json");
const ASSERT = !args.includes("--no-assert");
const STREAM_MS = 5000;
const STREAM_INTERVAL_MS = 50;
const CHAIN_FRAMES = 3;
const RESIZE_STEPS = 12;

export const RENDERER_BUDGET = Object.freeze({ streamingLayoutsPerSecond: 2, layoutP95Ms: 2, hiddenRafChains: 0, leftovers: 0 });

const embedded = await import(pathToFileURL(join(ROOT, "src/renderer-embedded.generated.mjs")).href);
const legacy = typeof embedded.RENDERER_SOURCE === "string";
const platformSource = (host) => (legacy ? embedded.RENDERER_SOURCE : `${embedded.RENDERER_CORE.source}\n;${embedded.RENDERER_ADAPTERS[host].source}`);
const tasksCode = await readFile(join(ROOT, "cards/tasks/renderer.js"), "utf8");
const tasksManifest = JSON.parse(await readFile(join(ROOT, "cards/tasks/manifest.json"), "utf8"));

const CASCADE = "0f0e0d0c-0b0a-4000-8000-000000000001";
// 每个宿主的最小页面：只保留适配器定位入口、对话区与输入框要用到的结构；stream 是流式输出写入的位置。
const FIXTURES = {
  codex: {
    path: "/",
    html: `<style>html,body{margin:0;height:100%;overflow:hidden}header.toolbar{display:flex;justify-content:flex-end;height:40px}button{width:28px;height:28px}
      .thread-scroll-container{position:absolute;inset:48px 0 0;overflow:auto}</style>
      <header class="toolbar"><div><button aria-label="Share">S</button><button data-thread-summary-panel-toggle aria-label="Toggle pinned summary" aria-pressed="false">T</button></div></header>
      <div class="thread-scroll-container"><div data-thread-user-message-navigation-content><div id="stream"></div></div>
      <div data-thread-scroll-footer><textarea aria-label="Message"></textarea></div></div>`
  },
  antigravity: {
    path: `/c/${CASCADE}`,
    html: `<style>body{margin:0}.bar{display:flex;justify-content:flex-end;gap:4px;padding:6px}.h-7{height:28px}.w-7{width:28px}
      main{height:640px;overflow:auto}</style>
      <div class="bar"><button>⋮</button><button class="agy-button h-7 w-7 bg-secondary text-foreground" data-testid="toggle-overview-panel">O</button><button>A</button></div>
      <main data-cascade-id="${CASCADE}"><div id="stream"></div><textarea aria-label="Message"></textarea></main>`
  },
  // T3：主聊天列 + 顶栏原生会话详情开关 + [data-chat-canvas]（Companion 进原生会话详情槽位，经 --chat-lane-inset-end 让位）。
  "t3-code": {
    path: "/",
    html: `<style>body{margin:0}.row{display:flex;height:100vh}aside{width:240px;flex:none}[data-chat-column]{display:flex;flex-direction:column;flex:1;min-width:0}
      header{position:relative;height:52px;flex:none}[data-panel-layout-controls]{position:absolute;right:12px;top:12px;display:flex;gap:4px}button{width:28px;height:28px}
      [data-chat-canvas]{position:relative;display:flex;flex-direction:column;flex:1;min-height:0}[data-workspace-area=conversation]{flex:1;min-height:0;overflow:auto}
      .messages-timeline-scroll{padding-inline:calc(3rem + var(--chat-lane-inset-start,0px)) calc(3rem + var(--chat-lane-inset-end,0px))}</style>
      <div class="row"><aside data-slot="sidebar"><ul></ul></aside>
      <div data-chat-column="true"><header data-chat-header="true"><div data-panel-layout-controls="true"><span data-thread-panel-toggle="true">
      <button type="button" data-slot="toggle" aria-pressed="false">D</button></span></div></header>
      <div data-chat-canvas="true" style="--chat-lane-inset-start:0px;--chat-lane-inset-end:0px"><div data-workspace-area="conversation">
      <div class="messages-timeline-scroll"><div id="stream"></div></div></div><textarea aria-label="Message"></textarea></div></div></div>`
  }
};

// 页面探针：在任何平台代码之前装好，统计定时器、rAF、观察器与全局事件监听。假后台用探针之前保存的原始定时器，不计入。
const PROBE = `(() => {
  const g = globalThis;
  const orig = { setTimeout: g.setTimeout.bind(g), clearTimeout: g.clearTimeout.bind(g), setInterval: g.setInterval.bind(g),
    clearInterval: g.clearInterval.bind(g), raf: g.requestAnimationFrame.bind(g), caf: g.cancelAnimationFrame.bind(g) };
  const probe = g.__benchProbe = { orig, timeouts: new Set(), intervals: new Set(), frames: new Set(), rafTimes: [], observers: new Set(), listeners: new Map() };
  g.setTimeout = (fn, ms, ...rest) => { const id = orig.setTimeout((...a) => { probe.timeouts.delete(id); if (typeof fn === "function") fn(...a); }, ms, ...rest); probe.timeouts.add(id); return id; };
  g.clearTimeout = (id) => { probe.timeouts.delete(id); orig.clearTimeout(id); };
  g.setInterval = (fn, ms, ...rest) => { const id = orig.setInterval(fn, ms, ...rest); probe.intervals.add(id); return id; };
  g.clearInterval = (id) => { probe.intervals.delete(id); orig.clearInterval(id); };
  // 记下 rAF 的帧时间戳（同一帧的回调拿到同一个 time），连续帧统计按帧去重，不把同一帧里的几个回调算成连续帧。
  g.requestAnimationFrame = (fn) => { const id = orig.raf((time) => { probe.frames.delete(id); probe.rafTimes.push(time); if (probe.rafTimes.length > 5000) probe.rafTimes.shift(); fn(time); }); probe.frames.add(id); return id; };
  g.cancelAnimationFrame = (id) => { probe.frames.delete(id); orig.caf(id); };
  for (const name of ["MutationObserver", "ResizeObserver", "IntersectionObserver"]) {
    const Base = g[name];
    if (typeof Base !== "function") continue;
    g[name] = class extends Base {
      observe(...a) { probe.observers.add(this); return super.observe(...a); }
      disconnect() { probe.observers.delete(this); return super.disconnect(); }
    };
  }
  // 只统计挂在全局目标（window / document / html / body）上的监听：这些不会随卡片 DOM 一起回收。
  const globalTarget = (target) => target === g || target === document || target === document.documentElement || target === document.body;
  const key = (type, options) => type + "|" + Boolean(typeof options === "boolean" ? options : options?.capture);
  const add = EventTarget.prototype.addEventListener;
  const remove = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    if (globalTarget(this) && listener) {
      const k = key(type, options);
      let set = probe.listeners.get(k);
      if (!set) probe.listeners.set(k, set = new Set());
      set.add(listener);
    }
    return add.call(this, type, listener, options);
  };
  EventTarget.prototype.removeEventListener = function (type, listener, options) {
    if (globalTarget(this) && listener) probe.listeners.get(key(type, options))?.delete(listener);
    return remove.call(this, type, listener, options);
  };
  // 窗口缩放后浏览器本来就要整页重排：探针最先收到 resize 事件，先强制完成这次重排并单独计时，
  // 之后适配器的布局同步只计它自己的读写（不把宿主页面的重排算到适配器头上）。
  probe.flushes = [];
  g.addEventListener("resize", () => { const at = performance.now(); document.documentElement.getBoundingClientRect(); probe.flushes.push(performance.now() - at); });
  probe.snapshot = () => ({ timeouts: probe.timeouts.size, intervals: probe.intervals.size, frames: probe.frames.size, observers: probe.observers.size,
    listeners: [...probe.listeners.values()].reduce((sum, set) => sum + set.size, 0) });
  // 流式输出：每 interval 追加一段消息并改写上一段文字（字符级变动）。
  probe.stream = (ms, interval) => new Promise((done) => {
    const target = document.getElementById("stream");
    let last = null;
    const timer = orig.setInterval(() => {
      if (last) last.firstChild.data += " 继续输出";
      last = document.createElement("p");
      last.append(document.createTextNode("模型正在输出一段很长的回复 " + performance.now().toFixed(0)));
      target.append(last);
    }, interval);
    orig.setTimeout(() => { orig.clearInterval(timer); done(); }, ms);
  });
  // 相邻帧里接连执行的 rAF 回调链：从 since 起，最长链长与 ≥minFrames 帧的链条数。
  probe.rafChains = (since, minFrames) => {
    const callbacks = probe.rafTimes.filter((at) => at >= since);
    const times = [...new Set(callbacks)].sort((a, b) => a - b);
    let chains = 0; let longest = times.length ? 1 : 0; let run = 1;
    for (let i = 1; i < times.length; i += 1) {
      if (times[i] - times[i - 1] <= 34) { run += 1; } else { if (run >= minFrames) chains += 1; run = 1; }
      longest = Math.max(longest, run);
    }
    if (run >= minFrames && times.length) chains += 1;
    return { callbacks: callbacks.length, frames: times.length, longest, chains };
  };
})()`;

function fakeBackend(view) {
  return `(() => {
    const { orig } = globalThis.__benchProbe;
    const view = ${JSON.stringify(view)};
    globalThis.__benchCalls = [];
    globalThis.__AGENT_COMPANION_RPC__ = (raw) => {
      const request = JSON.parse(raw);
      globalThis.__benchCalls.push(request.method);
      const method = request.method;
      if (method === "rpc.ping") return Promise.resolve({ pong: true });
      if (method === "rpc.cancel") return Promise.resolve({});
      if (method === "tasks.list") return Promise.resolve(view);
      if (method === "tasks.watch") return new Promise((done) => orig.setTimeout(() => done(view), Math.min(request.params?.waitMs ?? 20000, 20000)));
      if (method === "tasks.recent") return Promise.resolve({ recent: [] });
      if (method === "tasks.lifecycle.dispose" || method === "tasks.visit") return Promise.resolve({});
      if (method === "companion.update.status") return Promise.resolve({ state: "idle", current: "0.0.0", latest: null, available: false });
      return Promise.reject(Object.assign(new Error("bench: " + method), { code: "UNSUPPORTED" }));
    };
  })()`;
}

function boardView(host) {
  const tasks = Array.from({ length: 20 }, (_, index) => ({
    threadId: `019c8e12-0000-7000-8000-${String(index).padStart(12, "0")}`, aliases: [], name: `任务 ${index}`, customName: null,
    suggestedName: `任务 ${index}`, projectId: null, group: null, color: index % 8, pinned: false, addedAt: 1000 + index, seenAt: 1000,
    archivedAt: null, archived: false, status: index % 3 === 0 ? "running" : "idle", hostStatus: index % 3 === 0 ? "running" : "idle",
    activity: index % 3 === 0 ? { kind: "command", label: "运行 npm test" } : { kind: "idle", label: "空闲" },
    plan: null, summary: "完成了", updatedAt: Date.now(), turnAt: 1000, unread: false, archivePending: false
  }));
  return { hostId: host, revision: 1, epoch: "bench0001", epochAt: Date.now(), viewSeq: 1, archived: false, tasks, activeCount: 20,
    archivedCount: 0, reconcilePending: false, sig: "bench-sig" };
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

async function benchHost(connection, port, host) {
  const evaluate = async (expression) => {
    const result = await connection.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const fixture = FIXTURES[host];
  await connection.send("Page.navigate", { url: `http://127.0.0.1:${port}${fixture.path}?host=${host}` });
  await pause(400);
  await evaluate(`document.body.innerHTML = ${JSON.stringify(fixture.html)}; true`);
  await evaluate(PROBE);
  await evaluate(fakeBackend(boardView(host)));
  // 平台代码 + 任务卡片（register）：卡片模块包一层，拿到它的 ctx 以便检查 effects 登记。
  await evaluate(`${platformSource(host)}\n;true`);
  await evaluate(`(() => {
    let module = null;
    (function (__companionDefine) {\n${tasksCode}\n})((value) => { module = value; });
    const wrapped = { ...module, mount(ctx) { globalThis.__benchCtx = ctx; return module.mount(ctx); } };
    return globalThis.__AGENT_COMPANION_RENDERER__.register("tasks", "bench-tasks", wrapped).status;
  })()`);
  const config = (enabled) => ({ version: 2, revision: enabled ? 3 : 2, enabled: true, placement: "standalone-button", order: ["tasks"], cards: { tasks: { enabled, settings: {} } } });
  const bootstrap = { config: config(false), host, artifactHash: "bench", version: "bench", manifests: [tasksManifest], assets: {} };
  await evaluate(`globalThis.__AGENT_COMPANION_RENDERER__.bootstrap(${JSON.stringify(bootstrap)}).status`);
  const diagnostics = () => evaluate(`(() => { const adapter = globalThis.__AGENT_COMPANION__.runtime.getDiagnostics().adapter;
    return adapter.layoutStats ?? (adapter.placementStats ? { ...adapter.placementStats, p95Ms: null } : null); })()`);
  const setOpen = (open) => evaluate(`globalThis.__AGENT_COMPANION__.setOpen(${open}); true`);

  // 1) 关闭卡片后的遗留：基线（卡片关闭、卡片区打开）→ 启用并运行 → 关闭 → 对比。
  await setOpen(true);
  await pause(1200);
  const before = await evaluate("__benchProbe.snapshot()");
  await evaluate(`globalThis.__AGENT_COMPANION__.runtime.applyConfig(${JSON.stringify(config(true))}).then(() => true)`);
  await pause(2000);
  const mounted = await evaluate(`({ cards: Object.keys(globalThis.__AGENT_COMPANION__.runtime.getDiagnostics().cards), active: globalThis.__benchCtx?.effects?.diagnostics?.().active ?? null })`);
  await evaluate(`globalThis.__AGENT_COMPANION__.runtime.applyConfig(${JSON.stringify({ ...config(false), revision: 4 })}).then(() => true)`);
  await pause(1500);
  const after = await evaluate("__benchProbe.snapshot()");
  const effectsActive = await evaluate("globalThis.__benchCtx?.effects?.diagnostics?.().active ?? null");
  const leftovers = Object.fromEntries(Object.keys(before).map((name) => [name, Math.max(0, after[name] - before[name])]));

  // 2) 卡片挂着、卡片区打开时，正文流式输出导致的额外布局。
  await evaluate(`globalThis.__AGENT_COMPANION__.runtime.applyConfig(${JSON.stringify({ ...config(true), revision: 5 })}).then(() => true)`);
  await setOpen(true);
  await pause(1500);
  const openStart = await diagnostics();
  await evaluate(`__benchProbe.stream(${STREAM_MS}, ${STREAM_INTERVAL_MS})`);
  await pause(1100);
  const openEnd = await diagnostics();
  // 稳态下真正需要的布局同步：窗口宽度变化（每 250ms 一次，共 12 次），卡片区开着。先做 4 次不计入的预热（JIT、样式缓存）。
  const resize = async (width) => { await connection.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false }); await pause(250); };
  for (let step = 0; step < 4; step += 1) await resize(step % 2 ? 1280 : 1180);
  await resize(1280);
  const resizeStart = await diagnostics();
  for (let step = 0; step < RESIZE_STEPS; step += 1) {
    await connection.send("Emulation.setDeviceMetricsOverride", { width: 1280 - (step % 2 ? 0 : 96 + step * 8), height: 900, deviceScaleFactor: 1, mobile: false });
    await pause(250);
  }
  await connection.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await pause(400);
  const resizeEnd = await diagnostics();

  // 3) 卡片区关闭（隐藏）时：流式输出期间的布局次数与连续 rAF。
  await setOpen(false);
  await pause(1500);
  const hiddenSince = await evaluate("performance.now()");
  const hiddenStart = await diagnostics();
  await evaluate(`__benchProbe.stream(${STREAM_MS}, ${STREAM_INTERVAL_MS})`);
  await pause(1100);
  const hiddenEnd = await diagnostics();
  const chains = await evaluate(`__benchProbe.rafChains(${hiddenSince}, ${CHAIN_FRAMES})`);
  const flushes = await evaluate("__benchProbe.flushes.slice()");
  const errors = await evaluate("globalThis.__AGENT_COMPANION__.runtime.getDiagnostics().errors.map((error) => error.code ?? error.message)");
  await evaluate(`globalThis.__AGENT_COMPANION_RENDERER__.bootstrap({ action: "unmount" }); true`);

  const seconds = (STREAM_MS + 1100) / 1000;
  const rate = (start, end) => (start && end ? Number(((end.runs - start.runs) / seconds).toFixed(2)) : null);
  // 稳态布局同步的耗时样本：流式输出（打开 + 关闭两段）与窗口缩放期间新增的样本（旧版没有样本时为空）。
  const phase = (start, end) => (start?.samples && end?.samples ? end.samples.slice(Math.max(0, end.samples.length - (end.runs - start.runs))) : []);
  const steadySamples = [...phase(openStart, openEnd), ...phase(resizeStart, resizeEnd), ...phase(hiddenStart, hiddenEnd)].sort((a, b) => a - b);
  const steadyP95 = steadySamples.length ? steadySamples[Math.min(steadySamples.length - 1, Math.ceil(steadySamples.length * 0.95) - 1)] : null;
  return {
    host,
    mounted: mounted.cards.includes("tasks"),
    streamingLayoutsPerSecond: { open: rate(openStart, openEnd), hidden: rate(hiddenStart, hiddenEnd) },
    // 单次布局同步 P95：稳态（流式输出 + 窗口缩放）期间的样本；另附整个会话（含挂载、开合）的 P95 与最大值供参考。
    // 稳态没有样本：如实报告无统计（不退回全程 P95，避免计时盲区被掩盖）。
    layoutP95Ms: steadyP95 === null ? null : Number(steadyP95.toFixed(2)),
    layoutP95Source: "steady",
    layoutByKind: resizeEnd?.byKind ?? null,
    resizeFlushP95Ms: flushes.length ? Number([...flushes].sort((a, b) => a - b)[Math.ceil(flushes.length * 0.95) - 1].toFixed(2)) : null,
    sessionLayoutP95Ms: hiddenEnd?.p95Ms === null || hiddenEnd?.p95Ms === undefined ? null : Number(hiddenEnd.p95Ms.toFixed(2)),
    layoutMaxMs: hiddenEnd ? Number(hiddenEnd.maxMs.toFixed(2)) : null,
    steadySyncs: steadySamples.length,
    hiddenRaf: chains,
    leftovers,
    effectsActiveAfterClose: effectsActive,
    errors: errors.filter((code) => code !== "UNSUPPORTED")
  };
}

const chrome = resolveSmokeChrome();
const temporary = await mkdtemp(join(tmpdir(), "bench-renderer-"));
const port = await reserveLoopbackPort();
const server = http.createServer((_request, response) => {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html><html><head><meta charset=utf-8></head><body></body></html>");
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const browser = spawn(chrome, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--window-size=1280,900",
  "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`, `--user-data-dir=${join(temporary, "profile")}`, "about:blank"], { stdio: "ignore" });
const results = [];
let connection;
try {
  for (let attempt = 0; attempt < 150 && !connection; attempt += 1) {
    try {
      const target = (await listCdpTargets(port)).find((entry) => entry.type === "page");
      if (target?.webSocketDebuggerUrl) { connection = new CdpConnection(target.webSocketDebuggerUrl, { timeoutMs: 60_000 }); await connection.connect(); }
    } catch { connection = null; }
    if (!connection) await pause(100);
  }
  if (!connection) throw new Error("无头 Chromium 没有启动（设置 CHROME 指定浏览器）");
  await connection.send("Page.enable");
  await connection.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await connection.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  for (const host of HOSTS) {
    results.push(await benchHost(connection, server.address().port, host));
    if (!JSON_OUTPUT) process.stderr.write(`  ${host} 完成\n`);
  }
} finally {
  connection?.close();
  browser.kill();
  server.close();
  await rm(temporary, { recursive: true, force: true }).catch(() => {});
}

const failures = [];
for (const result of results) {
  const { open, hidden } = result.streamingLayoutsPerSecond;
  if (!result.mounted) failures.push(`${result.host}：任务卡片没有挂载`);
  for (const [label, value] of [["打开", open], ["关闭", hidden]]) {
    if (value === null || value > RENDERER_BUDGET.streamingLayoutsPerSecond) failures.push(`${result.host}：卡片区${label}时流式输出额外布局 ${value ?? "无统计"} 次/s`);
  }
  if (result.layoutP95Ms === null || result.layoutP95Ms > RENDERER_BUDGET.layoutP95Ms) failures.push(`${result.host}：布局同步 P95 ${result.layoutP95Ms ?? "无统计"}ms`);
  if (result.hiddenRaf.chains > RENDERER_BUDGET.hiddenRafChains) failures.push(`${result.host}：隐藏时连续 rAF ${result.hiddenRaf.chains} 条（最长 ${result.hiddenRaf.longest} 帧）`);
  const leftover = Object.entries(result.leftovers).filter(([, value]) => value > RENDERER_BUDGET.leftovers);
  if (leftover.length) failures.push(`${result.host}：关闭卡片后遗留 ${leftover.map(([name, value]) => `${name} ${value}`).join("，")}`);
  if (result.effectsActiveAfterClose !== null && result.effectsActiveAfterClose > 0) failures.push(`${result.host}：卡片 effects 仍有 ${result.effectsActiveAfterClose} 项登记`);
}

if (JSON_OUTPUT) {
  console.log(JSON.stringify({ root: ROOT, legacy, budget: RENDERER_BUDGET, results, failures }, null, 2));
} else {
  console.log(`bench-renderer · ${ROOT}${legacy ? "（旧版单一平台 bundle）" : ""} · 流式输出 ${1000 / STREAM_INTERVAL_MS} 段/s × ${STREAM_MS / 1000}s`);
  console.log("宿主         额外布局/s(打开/关闭)  稳态P95(次数)  全程P95/最大  隐藏rAF(回调/最长链/连续链)  关闭卡片遗留(定时/间隔/rAF/观察器/全局监听)  effects");
  for (const result of results) {
    const { open, hidden } = result.streamingLayoutsPerSecond;
    const l = result.leftovers;
    console.log([
      result.host.padEnd(12), `${open ?? "—"}/${hidden ?? "—"}`.padStart(20), `${result.layoutP95Ms ?? "—"}ms(${result.steadySyncs})`.padStart(13),
      `${result.sessionLayoutP95Ms ?? "—"}/${result.layoutMaxMs ?? "—"}ms`.padStart(13),
      `${result.hiddenRaf.callbacks}/${result.hiddenRaf.longest}/${result.hiddenRaf.chains}`.padStart(27),
      `${l.timeouts}/${l.intervals}/${l.frames}/${l.observers}/${l.listeners}`.padStart(40), String(result.effectsActiveAfterClose ?? "—").padStart(8)
    ].join(" "));
  }
  console.log(`（稳态 P95 不含窗口缩放本身必需的整页重排；该重排单独计时 P95：${results.map((result) => `${result.host} ${result.resizeFlushP95Ms ?? "—"}ms`).join("，")}）`);
  for (const result of results) {
    if (!result.layoutByKind) continue;
    console.log(`  ${result.host} 分类（次数/P95/最大）：${Object.entries(result.layoutByKind).map(([kind, entry]) => `${kind} ${entry.runs}/${entry.p95Ms}/${entry.maxMs}ms`).join("，")}`);
  }
  console.log(failures.length ? `未达标：\n  ${failures.join("\n  ")}` : "全部达标");
}
if (ASSERT && failures.length) process.exitCode = 1;
