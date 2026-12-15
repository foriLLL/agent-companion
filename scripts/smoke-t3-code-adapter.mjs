import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CdpConnection } from "../src/cdp-connection.mjs";
import { reserveLoopbackPort } from "../src/launcher.mjs";
import { listCdpTargets } from "../src/targets.mjs";
import { resolveSmokeChrome } from "./smoke-chrome-path.mjs";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// 只启动独立临时 Chrome profile；绝不访问运行中的 T3 Code 进程或数据。
const port = await reserveLoopbackPort();
const profile = await mkdtemp(path.join(os.tmpdir(), "companion-t3-code-adapter-"));
const chrome = spawn(resolveSmokeChrome(), [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--window-size=1280,820",
  "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank"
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
  await connection.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });

  const evaluate = async (expression) => {
    const result = await connection.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };

  const server = http.createServer(async (request, response) => {
    const reqPath = (request.url ?? "/").split("?")[0];
    if (reqPath.startsWith("/src/")) {
      const targetFile = path.resolve(repoRoot, `.${reqPath}`);
      if (targetFile.startsWith(`${repoRoot}${path.sep}src${path.sep}`)) {
        try {
          response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(await readFile(targetFile));
          return;
        } catch {}
      }
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html><html><head><title>实现适配器 - T3 Code (Nightly)</title></head><body></body></html>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const threadA = "019c8e12-3456-7890-abcd-ef0123456789";
    const threadB = "thread:019c8e12-3456-7890-abcd-ef0123456789:subagent%3Aworker-alpha:long_id_0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
    const threadC = "019c8e12-3456-7890-abcd-ef01234567aa";

    await connection.send("Page.enable");
    await connection.send("Page.navigate", { url: `${baseUrl}/threads/local/${threadA}` });
    await new Promise((resolve) => setTimeout(resolve, 400));

    // 加载真实的 T3 Code 渲染侧布局与会话模块，模拟 T3 Code DOM 与 shadcn CSS 变量
    await evaluate(`(async () => {
      const { createT3CodeAdapter } = await import('/src/adapters/t3-code/renderer-layout.mjs');
      const { createT3CodeThreads } = await import('/src/adapters/t3-code/renderer-threads.mjs');
      globalThis.createT3CodeAdapter = createT3CodeAdapter;
      globalThis.createT3CodeThreads = createT3CodeThreads;

      document.documentElement.style.cssText = [
        '--background: rgb(252, 252, 253)',
        '--foreground: rgb(24, 24, 27)',
        '--card: rgb(249, 250, 251)',
        '--muted-foreground: rgb(113, 113, 122)',
        '--border: rgb(228, 228, 231)',
        '--accent: rgb(244, 244, 245)',
        '--sidebar: rgb(248, 248, 250)'
      ].join(';');

      document.body.innerHTML = \`
        <style>
          body { margin: 0; font-family: system-ui, sans-serif; }
          header { height: 42px; display: flex; align-items: center; justify-content: flex-end; padding: 0 12px; gap: 6px; border-bottom: 1px solid var(--border); }
          .t3-btn { width: 28px; height: 28px; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: 6px; background: transparent; cursor: pointer; }
          .shell { display: flex; height: calc(100vh - 42px); }
          aside { width: 260px; padding: 8px; background: var(--sidebar); border-right: 1px solid var(--border); }
          [data-sidebar-row] { position: relative; display: flex; align-items: center; height: 34px; padding: 0 8px; border-radius: 6px; margin-bottom: 4px; }
          [data-sidebar-row] a { text-decoration: none; color: inherit; flex: 1; }
          main { flex: 1; padding: 16px; }
        </style>
        <header id="topbar">
          <div data-testid="topbar-actions" style="display:flex;align-items:center;gap:6px">
            <button id="t3-settings" class="t3-btn" type="button"><svg width="16" height="16"><circle cx="8" cy="8" r="3"/></svg></button>
          </div>
        </header>
        <div class="shell">
          <aside id="sidebar">
            <div data-project-id="proj-1" data-workspace-root="/workspace/codex-companion" data-project-label="Companion Repo">Companion Repo</div>
            <div id="row-a" data-sidebar-row="${threadA}" data-thread-id="${threadA}" data-project-id="proj-1" aria-current="page">
              <a href="/threads/local/${threadA}"><span class="truncate">实现适配器</span></a>
              <div data-sidebar-row-actions style="display:flex"><button type="button" class="t3-btn">…</button></div>
            </div>
            <div id="row-b" data-sidebar-row="${threadB}" data-thread-id="${threadB}" data-project-id="proj-1">
              <a href="/threads/local/${encodeURIComponent(threadB)}"><span class="truncate">子代理调研</span></a>
            </div>
            <div id="row-c" data-thread-item="${threadC}" data-thread-id="${threadC}">
              <button id="row-c-btn" type="button">兜底点击会话</button>
            </div>
          </aside>
          <main id="main"><textarea id="composer" placeholder="Ask T3 Code..."></textarea></main>
        </div>\`;

      globalThis.host = document.createElement('div');
      host.id = 'agent-companion-root';
      host.attachShadow({ mode: 'open' }).innerHTML = '<div id="cards" tabindex="0" style="height:240px">T3 Cards</div>';
      globalThis.events = [];
      globalThis.errors = [];
      globalThis.adapter = createT3CodeAdapter({
        host,
        hasCards: true,
        onVisibilityChange: (event) => events.push(event),
        onError: (error) => errors.push(error.message)
      });
    })()`);
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");

    // 1. 顶栏锚点按钮挂载与主题变量同步
    const initial = await evaluate(`(() => {
      const btn = document.querySelector('[data-agent-companion-entry="topbar"]');
      return {
        hasTopbarBtn: Boolean(btn),
        beforeSettings: btn?.nextElementSibling?.id === 't3-settings',
        floatingHidden: document.getElementById('agent-companion-entry').hidden,
        railHidden: document.getElementById('agent-companion-rail').hidden,
        tier: adapter.getDiagnostics().entry,
        bg: host.style.getPropertyValue('--cc-card-bg'),
        border: host.style.getPropertyValue('--cc-card-border'),
        scheme: host.style.colorScheme
      };
    })()`);
    assert.equal(initial.hasTopbarBtn, true, "应在顶栏动作区挂载入口按钮");
    assert.equal(initial.beforeSettings, true, "入口应位于原生按钮左侧");
    assert.equal(initial.floatingHidden, true, "有顶栏锚点时隐藏悬浮入口");
    assert.equal(initial.railHidden, true);
    assert.equal(initial.tier, "topbar");
    assert.equal(initial.bg, "rgb(249, 250, 251)");
    assert.equal(initial.border, "rgb(228, 228, 231)");
    assert.equal(initial.scheme, "light");

    // 2. 点击顶栏按钮展开右侧抽屉，切换 html.dark 实时同步暗色主题
    await evaluate("document.querySelector('[data-agent-companion-entry=\"topbar\"]').click()");
    assert.equal(await evaluate("adapter.isOpen()"), true);
    assert.equal(await evaluate("document.getElementById('agent-companion-rail').hidden"), false);
    assert.deepEqual(await evaluate("events.at(-1)"), { visible: true, reason: "popover", placement: "standalone-button" });

    await evaluate("document.documentElement.classList.add('dark'); document.documentElement.style.setProperty('--card', 'rgb(24, 24, 27)')");
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.equal(await evaluate("host.style.colorScheme"), "dark", "切换 html.dark 应同步暗色 color-scheme");
    assert.equal(await evaluate("host.style.getPropertyValue('--cc-card-bg')"), "rgb(24, 24, 27)");

    // 3. 宿主模态弹窗出现时自动让位 z-index，关闭后恢复顶层
    await evaluate(`(() => {
      const dialog = document.createElement('div');
      dialog.id = 't3-modal';
      dialog.setAttribute('aria-modal', 'true');
      dialog.style.cssText = 'position:fixed;inset:0;z-index:50;background:rgba(0,0,0,.4)';
      document.body.append(dialog);
    })()`);
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.equal(await evaluate("host.dataset.modalYielded"), "true", "宿主弹窗打开时应标记让位");
    assert.equal(await evaluate("adapter.getDiagnostics().modalYielded"), true);
    assert.ok(Number(await evaluate("document.getElementById('agent-companion-rail').style.zIndex")) < 50, "抽屉 z-index 应退让到宿主弹窗之下");

    await evaluate("document.getElementById('t3-modal').remove()");
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.equal(await evaluate("adapter.getDiagnostics().modalYielded"), false);
    assert.equal(await evaluate("document.getElementById('agent-companion-rail').style.zIndex"), "2147483646");

    // 4. 输入框 Esc 不收起抽屉，焦点在抽屉内 Esc 收起，⌥⌘J 重新打开
    await evaluate("document.getElementById('composer').focus()");
    await connection.send("Input.dispatchKeyEvent", { type: "rawKeyDown", code: "Escape", key: "Escape", windowsVirtualKeyCode: 27 });
    assert.equal(await evaluate("adapter.isOpen()"), true, "宿主输入框中的 Esc 不应收起抽屉");

    await evaluate("host.shadowRoot.getElementById('cards').focus()");
    await connection.send("Input.dispatchKeyEvent", { type: "rawKeyDown", code: "Escape", key: "Escape", windowsVirtualKeyCode: 27 });
    assert.equal(await evaluate("adapter.isOpen()"), false, "抽屉内按 Esc 应关闭");

    const toggleModifiers = process.platform === "darwin" ? (1 | 4) : (1 | 2);
    await connection.send("Input.dispatchKeyEvent", { type: "rawKeyDown", code: "KeyJ", key: "j", windowsVirtualKeyCode: 74, modifiers: toggleModifiers });
    assert.equal(await evaluate("adapter.isOpen()"), true, "⌥⌘J / Ctrl+Alt+J 应打开抽屉");

    // 5. 顶栏消失时回退悬浮按钮
    await evaluate("document.getElementById('topbar').remove()");
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.equal(await evaluate("adapter.getDiagnostics().entry"), "floating", "无顶栏锚点时应退回悬浮按钮");
    assert.equal(await evaluate("document.getElementById('agent-companion-entry').hidden"), false);

    // 6. T3CodeThreads：路由解析、TanStack Router 无刷新跳转（含长 `:`/`%` 子代理 ID）、侧栏色条与悬停加入看板按钮
    await evaluate(`(() => {
      globalThis.threads = createT3CodeThreads({ document, onError: (error) => errors.push(error.message) });
      globalThis.routeChanges = 0;
      globalThis.pops = 0;
      globalThis.triggered = [];
      addEventListener('popstate', () => { pops += 1; });
      globalThis.unsub = threads.subscribe(() => { routeChanges += 1; });
      threads.setMarks([{ id: ${JSON.stringify(threadA)}, color: 0 }, { id: ${JSON.stringify(threadB)}, color: 2 }]);
      threads.setRowAction({
        state: (id) => ({ active: id === ${JSON.stringify(threadA)}, label: id === ${JSON.stringify(threadA)} ? '移出看板' : '加入看板' }),
        onTrigger: (payload) => triggered.push(payload)
      });
    })()`);
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");

    const threadInfo = await evaluate(`({
      current: threads.current(),
      projectLabel: threads.projectLabel('/workspace/codex-companion'),
      rowAMark: document.getElementById('row-a').getAttribute('data-agent-companion-task'),
      rowBMark: document.getElementById('row-b').getAttribute('data-agent-companion-task')
    })`);
    assert.equal(threadInfo.current.id, threadA);
    assert.equal(threadInfo.current.title, "实现适配器");
    assert.equal(threadInfo.current.projectId, "proj-1");
    assert.equal(threadInfo.projectLabel, "Companion Repo");
    assert.equal(threadInfo.rowAMark, "0");
    assert.equal(threadInfo.rowBMark, "2");

    // 跳转到长 `:`/`%` 子代理 ID：走 TanStack Router pushState + popstate，不刷新页面
    const navResult = await evaluate(`(async () => {
      const res = await threads.reveal(${JSON.stringify(threadB)});
      return { res, pathname: location.pathname, state: history.state, pops, routeChanges, current: threads.current() };
    })()`);
    assert.deepEqual(navResult.res, { ok: true });
    assert.equal(navResult.pathname, `/threads/local/${encodeURIComponent(threadB)}`);
    assert.equal(navResult.state.__TSR_index, 1);
    assert.ok(navResult.state.__TSR_key);
    assert.equal(navResult.pops, 1);
    assert.ok(navResult.routeChanges >= 1);
    assert.equal(navResult.current.id, threadB);

    // 悬停侧栏项触发「加入看板」动作按钮
    const hoverResult = await evaluate(`(() => {
      const rowB = document.getElementById('row-b');
      rowB.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      const btn = rowB.querySelector('[data-agent-companion-row-action]');
      btn?.click();
      return { mounted: Boolean(btn), triggered };
    })()`);
    assert.equal(hoverResult.mounted, true);
    assert.equal(hoverResult.triggered.length, 1);
    assert.equal(hoverResult.triggered[0].id, threadB);

    // 清理后不残留 DOM / 样式 / 错误
    await evaluate("unsub(); threads.dispose(); adapter.dispose()");
    assert.equal(await evaluate("document.getElementById('agent-companion-rail')"), null);
    assert.equal(await evaluate("document.getElementById('agent-companion-entry')"), null);
    assert.equal(await evaluate("document.getElementById('agent-companion-thread-marks')"), null);
    assert.deepEqual(await evaluate("errors"), []);
    console.log("t3-code-adapter smoke ok");
  } finally {
    server.close();
  }
} finally {
  connection?.close();
  chrome.kill("SIGTERM");
  await new Promise((resolve) => {
    if (chrome.exitCode !== null || chrome.killed) setTimeout(resolve, 150);
    else { chrome.once("exit", resolve); setTimeout(resolve, 1000); }
  });
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
