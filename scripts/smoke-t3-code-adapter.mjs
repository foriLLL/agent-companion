import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CdpConnection } from "../src/transports/cdp/connection.mjs";
import { reserveLoopbackPort } from "../src/launcher.mjs";
import { listCdpTargets } from "../src/transports/cdp/targets.mjs";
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
    const threadB = "thread:delegated-task:019c8e12-3456-7890-abcd-ef0123456789:subagent%3Aworker-alpha";
    const threadC = "019c8e12-3456-7890-abcd-ef01234567aa";
    const missingId = "019c8e12-ffff-ffff-ffff-ffffffffffff";
    const keyA = `local:${threadA}`;
    const keyB = `local:${threadB}`;
    const keyC = `remote-env:${threadC}`;

    await connection.send("Page.enable");
    // 先从首页 `/` 打开，验证在路由不含 envId 时也能从真实侧栏 `li[data-thread-item]` 解析出 envId 并完成无刷新跳转。
    await connection.send("Page.navigate", { url: `${baseUrl}/` });
    await new Promise((resolve) => setTimeout(resolve, 400));

    // 加载真实的 T3 Code 渲染侧布局与会话模块，模拟真实 T3 Code DOM 与 shadcn CSS 变量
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
          aside ul { list-style: none; margin: 0; padding: 0; }
          [data-sidebar-row] { position: relative; display: flex; align-items: center; height: 34px; padding: 0 8px; border-radius: 6px; margin-bottom: 4px; cursor: pointer; }
          .row-trailing { position: relative; margin-left: auto; display: flex; align-items: center; height: 24px; }
          .row-actions-flex { display: flex; align-items: stretch; gap: 2px; }
          main { flex: 1; padding: 16px; }
        </style>
        <header id="topbar" data-chat-header="true">
          <div data-testid="topbar-actions" style="display:flex;align-items:center;gap:6px">
            <button id="t3-settings" class="t3-btn" type="button"><svg width="16" height="16"><circle cx="8" cy="8" r="3"/></svg></button>
          </div>
        </header>
        <div class="shell">
          <aside id="sidebar" data-slot="sidebar">
            <!-- 干扰项：项目分组行与 :more 展开行均带 data-sidebar-row，但不得被误识别为线程行 -->
            <div id="group-row" role="button" data-sidebar-row="project:proj-1" data-project-id="proj-1" data-workspace-root="/workspace/codex-companion" data-project-label="Companion Repo">Companion Repo</div>
            <ul data-project-id="proj-1">
              <li data-thread-item="local:${threadA}">
                <div id="row-a" role="button" tabindex="0" data-sidebar-row="local:${threadA}" data-testid="sidebar-row-slim" aria-current="page">
                  <span class="truncate">实现适配器</span>
                  <span class="row-trailing">
                    <span class="row-actions-flex">
                      <button id="native-snooze" type="button" class="t3-btn" aria-label="Snooze">z</button>
                      <button id="native-settle" type="button" class="t3-btn" aria-label="Settle thread">✓</button>
                    </span>
                  </span>
                </div>
              </li>
              <li data-thread-item="local:${threadB}">
                <div id="row-b" role="button" tabindex="0" data-sidebar-row="local:${threadB}" data-testid="sidebar-row-slim">
                  <span class="truncate">子代理调研</span>
                  <span class="row-trailing">
                    <button id="native-wake" type="button" class="t3-btn" style="position:absolute;right:0;top:0;width:24px;height:24px" aria-label="Wake thread now">☀</button>
                  </span>
                </div>
              </li>
              <li data-thread-item="remote-env:${threadC}">
                <div id="row-c" role="button" tabindex="0" data-sidebar-row="remote-env:${threadC}" data-testid="sidebar-row-card" style="height:56px">
                  <span class="truncate">远端线程</span>
                </div>
              </li>
              <li data-thread-item="settled:more">
                <div id="more-settled" role="button" data-sidebar-row="settled:more">Show more settled</div>
              </li>
            </ul>
            <div id="more-project" role="button" data-sidebar-row="local:proj-1:more">More threads</div>
          </aside>
          <main id="main" data-workspace-area="conversation">
            <div class="messages-timeline-scroll" id="timeline"></div>
            <textarea id="composer" placeholder="Ask T3 Code..."></textarea>
          </main>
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

    // 1b. 对话区高频流式输出不应导致顶栏按钮重挂或全页 getComputedStyle 扫描
    const streamCheck = await evaluate(`(async () => {
      let computedCalls = 0;
      const origGetComputedStyle = window.getComputedStyle.bind(window);
      window.getComputedStyle = (...args) => { computedCalls += 1; return origGetComputedStyle(...args); };
      const timeline = document.getElementById('timeline');
      for (let i = 0; i < 20; i += 1) {
        const chunk = document.createElement('div');
        chunk.setAttribute('data-timeline-row-kind', 'message');
        chunk.innerHTML = '<span>token ' + i + '</span><button type="button">Copy</button>';
        timeline.append(chunk);
      }
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      window.getComputedStyle = origGetComputedStyle;
      return {
        computedCalls,
        stillMounted: Boolean(document.querySelector('[data-agent-companion-entry="topbar"]'))
      };
    })()`);
    assert.equal(streamCheck.stillMounted, true);
    assert.equal(streamCheck.computedCalls, 0, "正文区流式输出不应触发顶栏重排或全页 getComputedStyle");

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

    // 6. T3CodeThreads：真实 `li[data-thread-item=env:id]` 解析、过滤分组行与 `:more`、`has()` 精确判定、
    // 首页无 envId 路由也能从侧栏拿到 envId 完成 TanStack Router 跳转，且悬停按钮避开原生行按钮
    await evaluate(`(() => {
      globalThis.threads = createT3CodeThreads({ document, onError: (error) => errors.push(error.message) });
      globalThis.routeChanges = 0;
      globalThis.pops = 0;
      globalThis.triggered = [];
      addEventListener('popstate', () => { pops += 1; });
      globalThis.unsub = threads.subscribe(() => { routeChanges += 1; });
      threads.setMarks([
        { id: ${JSON.stringify(keyA)}, color: 0 },
        { id: ${JSON.stringify(keyB)}, color: 2 },
        { id: ${JSON.stringify(keyC)}, color: 4 }
      ]);
      threads.setRowAction({
        state: (id) => ({ active: id === ${JSON.stringify(keyA)}, label: id === ${JSON.stringify(keyA)} ? '移出看板' : '加入看板' }),
        onTrigger: (payload) => triggered.push(payload)
      });
    })()`);
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");

    const threadInfo = await evaluate(`({
      current: threads.current(),
      projectLabel: threads.projectLabel('/workspace/codex-companion'),
      hasA: threads.has(${JSON.stringify(keyA)}),
      hasB: threads.has(${JSON.stringify(keyB)}),
      hasC: threads.has(${JSON.stringify(keyC)}),
      hasBareC: threads.has(${JSON.stringify(threadC)}),
      hasMissing: threads.has(${JSON.stringify(missingId)}),
      rowAMark: document.getElementById('row-a').getAttribute('data-agent-companion-task'),
      rowBMark: document.getElementById('row-b').getAttribute('data-agent-companion-task'),
      rowCMark: document.getElementById('row-c').getAttribute('data-agent-companion-task'),
      groupMark: document.getElementById('group-row').getAttribute('data-agent-companion-task'),
      moreSettledMark: document.getElementById('more-settled').getAttribute('data-agent-companion-task'),
      moreProjectMark: document.getElementById('more-project').getAttribute('data-agent-companion-task')
    })`);
    assert.equal(threadInfo.current.id, keyA, "当前会话带环境复合键");
    assert.equal(threadInfo.current.title, "实现适配器");
    assert.equal(threadInfo.current.projectId, "proj-1");
    assert.equal(threadInfo.projectLabel, "Companion Repo");
    assert.equal(threadInfo.hasA, true);
    assert.equal(threadInfo.hasB, true);
    assert.equal(threadInfo.hasC, true);
    assert.equal(threadInfo.hasBareC, false, "远端线程的裸 id 不能被当成侧栏里有这一行");
    assert.equal(threadInfo.hasMissing, false, "不存在的合法 ID 不应返回 true");
    assert.equal(threadInfo.rowAMark, "0");
    assert.equal(threadInfo.rowBMark, "2");
    assert.equal(threadInfo.rowCMark, "4");
    assert.equal(threadInfo.groupMark, null, "项目分组行不应被标记");
    assert.equal(threadInfo.moreSettledMark, null, "settled:more 不应被标记");
    assert.equal(threadInfo.moreProjectMark, null, "<projectKey>:more 不应被标记");

    // 从首页 `/` 跳转到含多个 `:` 的长子代理 ID：按第一个 `:` 拆出 envId=local，保留完整 threadId
    const navResult = await evaluate(`(async () => {
      const res = await threads.reveal(${JSON.stringify(keyB)});
      return { res, pathname: location.pathname, state: history.state, pops, routeChanges, current: threads.current() };
    })()`);
    assert.deepEqual(navResult.res, { ok: true });
    assert.equal(navResult.pathname, `/threads/local/${encodeURIComponent(threadB)}`);
    assert.equal(navResult.state.__TSR_index, 1);
    assert.ok(navResult.state.__TSR_key);
    assert.equal(navResult.pops, 1);
    assert.ok(navResult.routeChanges >= 1);
    assert.equal(navResult.current.id, keyB);

    // 跳转到不同环境的线程 C：使用该行自己的 envId=remote-env
    const navC = await evaluate(`(async () => {
      const res = await threads.reveal(${JSON.stringify(keyC)});
      return { res, pathname: location.pathname, current: threads.current().id };
    })()`);
    assert.deepEqual(navC.res, { ok: true });
    assert.equal(navC.pathname, `/threads/remote-env/${encodeURIComponent(threadC)}`);
    assert.equal(navC.current, keyC, "远端路由下 current() 返回带远端环境的复合键，绝不是本机同名线程的裸 id");

    // 裸 id 没有环境：不从当前页面猜环境（停在 remote-env 页面时也不会跳到 remote-env）
    const bareNav = await evaluate(`(async () => {
      const before = location.pathname;
      const res = await threads.reveal(${JSON.stringify(missingId)});
      return { res, unchanged: location.pathname === before };
    })()`);
    assert.deepEqual(bareNav, { res: { ok: false, reason: "missing" }, unchanged: true });

    // 悬停干扰项（分组行 / :more）不得挂载动作按钮
    const distractorHover = await evaluate(`(() => {
      document.getElementById('group-row').dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      const onGroup = Boolean(document.querySelector('[data-agent-companion-row-action]'));
      document.getElementById('more-settled').dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      const onMore = Boolean(document.querySelector('[data-agent-companion-row-action]'));
      return { onGroup, onMore };
    })()`);
    assert.deepEqual(distractorHover, { onGroup: false, onMore: false });

    // 悬停带原生 flex 动作组（Snooze + Settle）的 row-a：插入到 Snooze 左侧且不重叠
    const hoverA = await evaluate(`(() => {
      const rowA = document.getElementById('row-a');
      rowA.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      const btn = rowA.querySelector('[data-agent-companion-row-action]');
      const snooze = document.getElementById('native-snooze');
      const btnRect = btn?.getBoundingClientRect();
      const snoozeRect = snooze?.getBoundingClientRect();
      return {
        mode: btn?.getAttribute('data-agent-companion-row-action'),
        beforeSnooze: btn?.nextElementSibling?.id === 'native-snooze',
        noOverlap: Boolean(btnRect && snoozeRect && btnRect.right <= snoozeRect.left + 1)
      };
    })()`);
    assert.equal(hoverA.mode, "native");
    assert.equal(hoverA.beforeSnooze, true, "应插入到原生行按钮左侧");
    assert.equal(hoverA.noOverlap, true, "不得遮挡 T3 原生行按钮");

    // 悬停带原生 absolute 右对齐按钮（Wake）的 row-b：fallback 模式向左避让原生按钮且点击触发回调
    const hoverB = await evaluate(`(() => {
      const rowB = document.getElementById('row-b');
      rowB.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      const btn = rowB.querySelector('[data-agent-companion-row-action]');
      const wake = document.getElementById('native-wake');
      const btnRect = btn?.getBoundingClientRect();
      const wakeRect = wake?.getBoundingClientRect();
      btn?.click();
      return {
        mode: btn?.getAttribute('data-agent-companion-row-action'),
        noOverlap: Boolean(btnRect && wakeRect && btnRect.right <= wakeRect.left + 1),
        triggered
      };
    })()`);
    assert.equal(hoverB.mode, "fallback");
    assert.equal(hoverB.noOverlap, true, "fallback 按钮应避让右侧原生 absolute 按钮");
    assert.equal(hoverB.triggered.length, 1);
    assert.equal(hoverB.triggered[0].id, keyB, "悬停动作带环境复合键");

    // 7. hash 路由（当前 T3 是 TanStack hash history）：当前会话以 `#/<env>/<thread>` 为准，pathname 里是过期会话；
    // reveal 设置 hash 让宿主路由自己切换（这里用一个只听 popstate 的最小假路由模拟宿主），不再 pushState 改 pathname。
    const hashNav = await evaluate(`(async () => {
      const rowsByKey = new Map([...document.querySelectorAll('li[data-thread-item]')].map((li) => [li.getAttribute('data-thread-item'), li.querySelector('[data-sidebar-row]')]));
      const route = () => {
        const m = /^#\\/([^/?#]+)\\/([^/?#]+)/.exec(location.hash);
        const key = m ? decodeURIComponent(m[1]) + ':' + decodeURIComponent(m[2]) : null;
        for (const [rowKey, row] of rowsByKey) {
          if (rowKey === key) row.setAttribute('aria-current', 'page'); else row.removeAttribute('aria-current');
        }
      };
      addEventListener('popstate', () => setTimeout(route, 10));
      const stalePath = location.pathname;
      const pushes = [];
      const realPush = history.pushState;
      history.pushState = function (...args) { pushes.push(String(args[2])); return realPush.apply(this, args); };
      location.hash = '#/local/' + encodeURIComponent(${JSON.stringify(threadA)});
      await new Promise((resolve) => setTimeout(resolve, 50));
      const before = threads.current().id;
      const changesBefore = routeChanges;
      const toB = await threads.reveal(${JSON.stringify(keyB)});
      const afterB = { hash: location.hash, current: threads.current().id, active: document.querySelector('[aria-current="page"]')?.id };
      const toA = await threads.reveal(${JSON.stringify(keyA)});
      const afterA = { hash: location.hash, current: threads.current().id, active: document.querySelector('[aria-current="page"]')?.id };
      history.pushState = realPush;
      return { before, toB, afterB, toA, afterA, pushes, pathUnchanged: location.pathname === stalePath, notified: routeChanges > changesBefore };
    })()`);
    assert.equal(hashNav.before, keyA, "pathname 是 remote-env 的过期会话，但当前会话以 hash 为准");
    assert.deepEqual(hashNav.toB, { ok: true });
    assert.deepEqual(hashNav.afterB, { hash: `#/local/${encodeURIComponent(threadB)}`, current: keyB, active: "row-b" });
    assert.deepEqual(hashNav.toA, { ok: true });
    assert.deepEqual(hashNav.afterA, { hash: `#/local/${threadA}`, current: keyA, active: "row-a" });
    assert.deepEqual(hashNav.pushes, [], "hash 路由下不再 pushState 改 pathname");
    assert.equal(hashNav.pathUnchanged, true);
    assert.equal(hashNav.notified, true, "hashchange / popstate 触发订阅通知");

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
