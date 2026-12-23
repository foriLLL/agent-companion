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

    // 7. 原生会话详情槽位（按真实 T3 结构搭的夹具）：入口照抄原生开关、Companion 与原生会话详情同位同宽且互斥、
    //    让位走 T3 自己的 --chat-lane-inset-end、右侧分栏打开后仍锚定主聊天列、流式输出零布局、找不到槽位时退回浮动抽屉。
    const waitFor = (expression, label) => evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 3000;
      const poll = () => { if (${expression}) resolve(true); else if (Date.now() > deadline) reject(new Error(${JSON.stringify(label)})); else requestAnimationFrame(poll); };
      poll();
    })`);
    const frames = () => evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    await evaluate(`(() => {
      document.documentElement.style.cssText = [
        '--thread-details-panel-width: 17.5rem', '--chat-content-max-width: 46rem',
        '--foreground: rgb(36, 21, 35)', '--muted-foreground: rgb(120, 110, 125)', '--accent: rgb(230, 230, 235)',
        '--contrast-accent: rgb(216, 228, 238)', '--card: rgb(250, 250, 252)', '--border: rgb(228, 228, 231)'
      ].join(';');
      document.documentElement.classList.remove('dark');
      document.body.innerHTML = \`
        <style>
          body { margin: 0; font-family: system-ui, sans-serif; }
          .wrapper { display: flex; height: 100vh; }
          .sidebar { width: 256px; flex: none; }
          main { position: relative; display: flex; flex: 1; min-width: 0; }
          .row { display: flex; flex: 1; min-width: 0; overflow: hidden; }
          [data-chat-column] { display: flex; flex-direction: column; flex: 1; min-width: 0; }
          [data-chat-column][data-chat-column-maximized-away="true"] { display: none; }
          header[data-chat-header] { position: relative; height: 52px; flex: none; }
          [data-workspace-titlebar-controls] { position: absolute; top: 0; right: 12px; height: 52px; display: flex; align-items: center; z-index: 50; }
          [data-panel-layout-controls] { display: flex; align-items: center; gap: 4px; height: 100%; }
          .t3-toggle { display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box; width: 28px; height: 28px; padding: 0 5px;
            border: 1px solid transparent; border-radius: 8px; background: transparent; color: var(--foreground); cursor: pointer; }
          .t3-toggle:hover { background: var(--accent); }
          .t3-toggle[data-pressed] { background: var(--contrast-accent); }
          .t3-toggle svg { width: 16px; height: 16px; opacity: .8; }
          [data-chat-canvas] { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; }
          [data-workspace-area="conversation"] { flex: 1; min-height: 0; display: flex; flex-direction: column; }
          .messages-timeline-scroll { flex: 1; overflow: auto; padding-inline-start: calc(3rem + var(--chat-lane-inset-start, 0px)); padding-inline-end: calc(3rem + var(--chat-lane-inset-end, 0px)); }
          .chat-content-lane { max-width: var(--chat-content-max-width); margin-inline: auto; }
          [data-workspace-area="panel"] { width: 540px; flex: none; display: flex; border-left: 1px solid var(--border); }
          .dropdown-glass { background: rgba(232, 233, 235, .84); backdrop-filter: blur(12px); border: 1px solid rgba(36, 21, 35, .1); }
          .rounded-2xl { border-radius: 16px; }
          .isolate { isolation: isolate; }
        </style>
        <div class="wrapper">
          <div class="sidebar" data-slot="sidebar"></div>
          <main data-slot="sidebar-inset">
            <div class="row" id="row">
              <div data-chat-column="true" data-chat-column-maximized-away="false" id="primary-column">
                <header data-chat-header="true">
                  <div data-workspace-titlebar-controls="true">
                    <div data-panel-layout-controls="true" id="layout-controls">
                      <span class="flex" data-thread-panel-toggle="true" id="toggle-wrapper"><button id="details-toggle" type="button" class="t3-toggle" data-slot="toggle" aria-pressed="false" aria-label="切换会话详情面板"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><rect width="18" height="18" x="3" y="3" rx="2"/></svg></button></span>
                    </div>
                  </div>
                </header>
                <div data-chat-canvas="true" id="canvas" style="--chat-timeline-gutter: 0px; --chat-lane-inset-start: 0px; --chat-lane-inset-end: 0px;">
                  <div data-workspace-area="conversation"><div class="messages-timeline-scroll" id="slot-timeline"><div class="chat-content-lane" id="lane">对话</div></div></div>
                </div>
              </div>
            </div>
          </main>
        </div>\`;
      // 原生会话详情的同构替身：React 在微任务里提交（开关状态、内联卡片、正文让位变量一起变）。
      const toggle = document.getElementById('details-toggle');
      const canvas = document.getElementById('canvas');
      globalThis.setNativeDetails = (on) => {
        const toggle = document.getElementById('details-toggle');
        toggle.setAttribute('aria-pressed', String(on));
        if (on) toggle.setAttribute('data-pressed', ''); else toggle.removeAttribute('data-pressed');
        canvas.querySelector('[data-thread-details-panel]')?.remove();
        if (on) {
          const aside = document.createElement('aside');
          aside.id = 'native-details';
          aside.setAttribute('data-thread-details-panel', 'inline');
          aside.style.cssText = 'position:absolute;z-index:20;right:12px;top:12px;width:280px';
          aside.innerHTML = '<div class="dropdown-glass isolate rounded-2xl" style="height:200px">会话详情</div>';
          canvas.append(aside);
        }
        canvas.style.setProperty('--chat-lane-inset-end', on ? '276px' : '0px');
      };
      globalThis.nativeClicks = 0;
      toggle.addEventListener('click', () => { nativeClicks += 1; const next = toggle.getAttribute('aria-pressed') !== 'true'; queueMicrotask(() => setNativeDetails(next)); });
      globalThis.slotHost = document.createElement('div');
      slotHost.id = 'agent-companion-root';
      slotHost.attachShadow({ mode: 'open' }).innerHTML = '<div id="cards" tabindex="0" style="height:240px">T3 Cards</div>';
      globalThis.slotErrors = [];
      globalThis.slotAdapter = createT3CodeAdapter({ host: slotHost, hasCards: true, onError: (error) => slotErrors.push(error.message) });
    })()`);
    await frames();

    const slotEntry = await evaluate(`(() => {
      const entry = document.querySelector('[data-agent-companion-entry]');
      const toggle = document.getElementById('details-toggle');
      const color = (el) => getComputedStyle(el).color;
      const svgOpacity = (el) => getComputedStyle(el.querySelector('svg')).opacity;
      return {
        tier: entry?.getAttribute('data-agent-companion-entry'),
        beforeWrapper: entry?.nextElementSibling?.id === 'toggle-wrapper',
        inControls: entry?.parentElement?.id === 'layout-controls',
        sameClass: entry?.className === toggle.className,
        inlineColor: entry?.style.color ?? null,
        sameColor: color(entry) === color(toggle),
        sameIconOpacity: svgOpacity(entry) === svgOpacity(toggle),
        sameSize: entry.getBoundingClientRect().width === toggle.getBoundingClientRect().width,
        pressed: entry?.getAttribute('aria-pressed'),
        diagEntry: slotAdapter.getDiagnostics().entry
      };
    })()`);
    assert.deepEqual(slotEntry, {
      tier: "thread-panel-toggle", beforeWrapper: true, inControls: true, sameClass: true, inlineColor: "",
      sameColor: true, sameIconOpacity: true, sameSize: true, pressed: "false", diagEntry: "thread-panel-toggle"
    }, "入口插在原生会话详情开关左侧（包装外），class、颜色、图标透明度、尺寸与原生一致");

    // 7a. 点入口：Companion 进原生槽位，与原生会话详情同位、同宽、同层级、同表面，并经 T3 变量让位。
    await evaluate("document.querySelector('[data-agent-companion-entry]').click()");
    await frames();
    const opened = await evaluate(`(() => {
      const rail = document.getElementById('agent-companion-rail');
      const canvas = document.getElementById('canvas').getBoundingClientRect();
      const box = rail.getBoundingClientRect();
      const entry = document.querySelector('[data-agent-companion-entry]');
      return {
        open: slotAdapter.isOpen(), slot: rail.dataset.slot, z: rail.style.zIndex, glass: rail.classList.contains('dropdown-glass'),
        top: Math.round(box.top - canvas.top), rightInset: Math.round(canvas.right - box.right), width: Math.round(box.width),
        backdropHidden: document.getElementById('agent-companion-rail-backdrop').hidden,
        entryPressed: entry.getAttribute('aria-pressed'), entryDataPressed: entry.hasAttribute('data-pressed'),
        entryBg: getComputedStyle(entry).backgroundColor,
        roomMark: document.getElementById('canvas').getAttribute('data-agent-companion-room'),
        roomVar: getComputedStyle(document.getElementById('canvas')).getPropertyValue('--chat-lane-inset-end').trim(),
        lanePadding: getComputedStyle(document.getElementById('slot-timeline')).paddingInlineEnd,
        panel: slotAdapter.getDiagnostics().panel
      };
    })()`);
    assert.equal(opened.open, true);
    assert.equal(opened.slot, "native", "主聊天列有原生槽位时进槽位");
    assert.equal(opened.z, "20", "与原生会话详情同一层级");
    assert.equal(opened.glass, true, "复用原生会话详情的毛玻璃表面");
    assert.deepEqual([opened.top, opened.rightInset, opened.width], [12, 12, 280], "与原生会话详情同位同宽");
    assert.equal(opened.backdropHidden, true);
    assert.equal(opened.entryPressed, "true");
    assert.equal(opened.entryDataPressed, true, "激活态用原生 data-pressed 词汇");
    assert.equal(opened.entryBg, "rgb(216, 228, 238)", "激活底色来自宿主样式（--contrast-accent）");
    assert.equal(opened.roomMark, "true");
    assert.equal(opened.roomVar, "276px", "让位量与 T3 内联会话详情的公式一致");
    assert.equal(opened.lanePadding, `${48 + 276}px`, "正文与原生会话详情打开时一样收窄");
    assert.equal(opened.panel.roomTier, "native");
    assert.equal(opened.panel.surface, "native");

    // 7b. 流式输出：Companion 打开时正文高频变动不触发任何布局同步或样式读取。
    const slotStream = await evaluate(`(async () => {
      const before = slotAdapter.getDiagnostics().layoutStats.runs;
      let computedCalls = 0;
      const original = window.getComputedStyle.bind(window);
      window.getComputedStyle = (...args) => { computedCalls += 1; return original(...args); };
      const lane = document.getElementById('lane');
      for (let i = 0; i < 30; i += 1) {
        const row = document.createElement('div');
        row.setAttribute('data-timeline-row-kind', 'message');
        row.textContent = 'token ' + i;
        lane.append(row);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      window.getComputedStyle = original;
      return { syncs: slotAdapter.getDiagnostics().layoutStats.runs - before, computedCalls };
    })()`);
    assert.deepEqual(slotStream, { syncs: 0, computedCalls: 0 }, "流式输出期间零布局同步、零样式读取");

    // T3 Nightly 的聊天大图是 Base UI Portal，媒体弹窗不依赖 aria-modal。
    // 保持卡片几何不变，确保由弹窗自身触发同步，不能靠 resize 或手动 syncNav。
    await evaluate(`(async () => {
      const { createCardNav } = await import('/src/renderer/shell/card-nav.mjs');
      const stack = slotHost.shadowRoot.querySelector('#cards');
      stack.style.height = 'auto';
      const items = ['任务看板', '待办', '额度', '代理'].map((title, i) => {
        const element = document.createElement('div');
        element.style.cssText = 'height:340px;padding:16px;border-bottom:1px solid #bbb';
        element.textContent = title;
        return { id: String(i), title, element };
      });
      stack.replaceChildren(...items.map(item => item.element));
      const nav = createCardNav({ document, host: slotHost, stack, getItems: () => items });
      nav.scheduleSync();
      const portal = document.createElement('div');
      portal.setAttribute('data-base-ui-portal', '');
      portal.innerHTML = \`
        <div data-slot="dialog-backdrop" role="presentation" data-open style="position:fixed;inset:0;z-index:60;background:#000b"></div>
        <div data-slot="dialog-viewport" role="presentation" data-open style="position:fixed;inset:0;z-index:60;display:grid;place-items:center">
          <div data-slot="dialog-popup" role="dialog" tabindex="0">
            <img alt="聊天大图" style="display:block;width:88vw;height:66vh;background:white;border-radius:8px">
          </div>
        </div>\`;
      const image = portal.querySelector('img');
      image.src = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 400"><rect width="800" height="400" fill="#eff6ff"/><path d="M0 400L300 100L600 400" fill="#94b4dd"/><circle cx="600" cy="100" r="55" fill="#f6c764"/></svg>');
      const close = (event) => { if (event.key === 'Escape') portal.remove(); };
      window.addEventListener('keydown', close);
      globalThis.media = { nav, portal, image, stack, close, outer: slotHost.parentElement };
    })()`);
    await frames();
    const point = await evaluate(`(() => {
      const root = document.getElementById('agent-companion-nav').shadowRoot;
      media.rail = root.querySelector('.rail');
      media.dot = root.querySelector('.dot');
      media.dot.focus();
      const { x, y, width, height } = media.dot.getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    })()`);
    assert.ok(point.x > 0 && point.y > 0);
    await connection.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
    for (let i = 0; i < 2; i++) {
      await evaluate(`(() => {
        const backdrop = media.portal.firstElementChild;
        backdrop.setAttribute('data-starting-style', '');
        backdrop.style.opacity = 0;
        document.body.append(media.portal);
      })()`);
      await frames();
      const state = await evaluate(`(() => {
        media.dot.focus();
        return { yielded: slotAdapter.getDiagnostics().modalYielded, visible: media.nav.diagnostics().visible,
          inert: media.rail.inert, focused: media.dot.matches(':focus'), tip: media.dot.querySelector('.tip').getClientRects().length,
          hit: document.elementFromPoint(${point.x}, ${point.y}) === media.image };
      })()`);
      assert.deepEqual(state, { yielded: true, visible: false, inert: true, focused: false, tip: 0, hit: true }, "大图独占命中，圆点与提示立即退出");
      const streamRuns = await evaluate(`(async () => {
        const backdrop = media.portal.firstElementChild;
        backdrop.removeAttribute('data-starting-style');
        backdrop.style.opacity = 1;
        media.image.alt = '聊天大图';
        media.image.onclick = () => media.image.alt = '下一张';
        media.image.onwheel = () => media.wheel = true;
        media.wheel = false;
        const runs = slotAdapter.getDiagnostics().layoutStats.runs;
        const lane = document.getElementById('lane');
        for (let i = 0; i < 30; i++) lane.replaceChildren('token ' + i);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return slotAdapter.getDiagnostics().layoutStats.runs - runs;
      })()`);
      assert.equal(streamRuns, 0, "大图打开期间正文替换不应触发布局扫描");
      for (const type of ["mousePressed", "mouseReleased"]) {
        await connection.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
      }
      await connection.send("Input.dispatchMouseEvent", { type: "mouseWheel", ...point, deltaX: 0, deltaY: 110 });
      await waitFor("media.wheel && media.image.alt === '下一张'", "大图应接收点击和滚轮");
      await evaluate("media.image.replaceWith(media.image.cloneNode()); media.image = media.portal.querySelector('img')");
      await frames();
      assert.equal(await evaluate("!media.nav.diagnostics().visible && media.outer.scrollTop === 0"), true, "切图不闪回，不滚动卡片");
      if (i === 1) await evaluate("media.stack.focus({ preventScroll: true })");
      await connection.send("Input.dispatchKeyEvent", { type: "rawKeyDown", code: "Escape", key: "Escape", windowsVirtualKeyCode: 27 });
      await frames();
      assert.equal(await evaluate("slotAdapter.isOpen() && media.nav.diagnostics().visible && !media.rail.inert"), true, "Escape 只关闭大图，圆点恢复");
    }
    await connection.send("Input.dispatchMouseEvent", { type: "mouseWheel", ...point, deltaX: 0, deltaY: 110 });
    await waitFor("media.outer.scrollTop > 0", "关闭后圆点重新接收滚轮");
    await evaluate(`(() => {
      window.removeEventListener('keydown', media.close);
      media.nav.dispose();
      media.stack.style.height = '240px';
      media.stack.textContent = 'T3 Cards';
      delete globalThis.media;
    })()`);
    await frames();

    // 7c. 点原生会话详情开关：Companion 先让位，原生打开并自己让位。
    await evaluate("document.getElementById('details-toggle').click()");
    await waitFor("document.getElementById('native-details') && !slotAdapter.isOpen()", "点原生开关应收起 Companion 并打开原生会话详情");
    const nativeWon = await evaluate(`({
      roomMark: document.getElementById('canvas').hasAttribute('data-agent-companion-room'),
      railHidden: document.getElementById('agent-companion-rail').hidden,
      entryPressed: document.querySelector('[data-agent-companion-entry]').getAttribute('aria-pressed'),
      nativeVar: getComputedStyle(document.getElementById('canvas')).getPropertyValue('--chat-lane-inset-end').trim()
    })`);
    assert.deepEqual(nativeWon, { roomMark: false, railHidden: true, entryPressed: "false", nativeVar: "276px" });

    // 7d. 原生开着时点入口：用原生开关关掉会话详情，Companion 出现在同一位置，正文不跳。
    await evaluate("globalThis.clicksBefore = nativeClicks; document.querySelector('[data-agent-companion-entry]').click()");
    await waitFor("!document.getElementById('native-details') && slotAdapter.isOpen()", "点入口应关闭原生会话详情并打开 Companion");
    await frames();
    const companionWon = await evaluate(`({
      nativeClicks: nativeClicks - clicksBefore,
      togglePressed: document.getElementById('details-toggle').getAttribute('aria-pressed'),
      lanePadding: getComputedStyle(document.getElementById('slot-timeline')).paddingInlineEnd,
      closing: slotAdapter.getDiagnostics().panel.exclusivity.closing
    })`);
    assert.deepEqual(companionWon, { nativeClicks: 1, togglePressed: "false", lanePadding: `${48 + 276}px`, closing: false },
      "只点一次原生开关；原生关完确认窗口结束；正文让位量不变（不跳）");

    // 7e. 原生会话详情被快捷键等外部途径打开（没有点击）：Companion 在下一帧内让位。
    await evaluate("setNativeDetails(true)");
    await waitFor("!slotAdapter.isOpen()", "原生会话详情被外部打开时 Companion 应让位");
    await evaluate("setNativeDetails(false)");
    await frames();

    // 7e'. popover 呈现（主聊天列放不下内联卡片时）：关掉的 popover 播放退场动画期间仍留在 DOM 里
    //      （窗口在后台时动画不推进，会一直留着）。以原生开关的状态为准，Companion 不能被这个退场中的节点误判为「原生拒绝关闭」。
    await evaluate(`(() => {
      const toggle = document.getElementById('details-toggle');
      globalThis.popoverMode = true;
      toggle.replaceWith(toggle.cloneNode(true));
      const popToggle = document.getElementById('details-toggle');
      popToggle.addEventListener('click', () => {
        const next = popToggle.getAttribute('aria-pressed') !== 'true';
        queueMicrotask(() => {
          popToggle.setAttribute('aria-pressed', String(next));
          if (next) popToggle.setAttribute('data-pressed', ''); else popToggle.removeAttribute('data-pressed');
          const existing = document.getElementById('native-popover');
          if (next) {
            existing?.remove();
            const positioner = document.createElement('div');
            positioner.id = 'native-popover';
            positioner.style.cssText = 'position:fixed;z-index:50;top:56px;right:16px;width:288px';
            positioner.innerHTML = '<div data-open=""><div data-thread-details-panel="popover"><div class="dropdown-glass rounded-2xl" style="height:180px">会话详情</div></div></div>';
            document.body.append(positioner);
          } else if (existing) {
            // 退场动画：标记 data-ending-style / data-closed，节点 1.5s 后才卸载。
            const popup = existing.firstElementChild;
            popup.removeAttribute('data-open');
            popup.setAttribute('data-closed', '');
            popup.setAttribute('data-ending-style', '');
            setTimeout(() => existing.remove(), 1500);
          }
        });
      });
    })()`);
    await evaluate("document.getElementById('details-toggle').click()");
    await waitFor("document.getElementById('native-popover') && document.getElementById('details-toggle').getAttribute('aria-pressed') === 'true'", "原生 popover 应打开");
    await evaluate("document.querySelector('[data-agent-companion-entry]').click()");
    await waitFor("slotAdapter.isOpen() && document.getElementById('native-popover')?.firstElementChild?.hasAttribute('data-ending-style')", "点入口应关闭原生 popover 并打开 Companion");
    // 确认窗口（600ms）过后 popover 仍在退场：Companion 必须还开着。
    await evaluate("new Promise((resolve) => setTimeout(resolve, 900))");
    await frames();
    const popoverExit = await evaluate(`({
      open: slotAdapter.isOpen(),
      lingering: Boolean(document.getElementById('native-popover')),
      exclusivity: slotAdapter.getDiagnostics().panel.exclusivity
    })`);
    assert.equal(popoverExit.lingering, true, "夹具：退场中的 popover 仍在 DOM 里");
    assert.equal(popoverExit.open, true, "退场中的原生 popover 不能让 Companion 误让位");
    assert.equal(popoverExit.exclusivity.closing, false);
    assert.notEqual(popoverExit.exclusivity.lastYield, "native-refused");
    await waitFor("!document.getElementById('native-popover')", "退场动画结束后 popover 卸载");
    // 恢复内联夹具：换回带内联会话详情行为的开关。
    await evaluate(`(() => {
      const old = document.getElementById('details-toggle');
      const fresh = old.cloneNode(true);
      old.replaceWith(fresh);
      fresh.addEventListener('click', () => { nativeClicks += 1; const next = fresh.getAttribute('aria-pressed') !== 'true'; queueMicrotask(() => setNativeDetails(next)); });
    })()`);
    await evaluate("document.querySelector('[data-agent-companion-entry]').click()");
    await waitFor("!slotAdapter.isOpen()", "收起 Companion");

    // 7f. 右侧工作区面板（另一个会话的分栏）打开：Companion 仍锚定主聊天列的槽位，不跑到分栏上；分栏里的开关不触发互斥。
    await evaluate("document.querySelector('[data-agent-companion-entry]').click()");
    await frames();
    await evaluate(`(() => {
      const panel = document.createElement('div');
      panel.id = 'side-panel';
      panel.setAttribute('data-workspace-area', 'panel');
      panel.innerHTML = '<div data-chat-column="true" data-chat-column-maximized-away="false" style="display:flex;flex-direction:column;flex:1">'
        + '<span data-thread-panel-toggle="true"><button id="side-toggle" type="button" class="t3-toggle" aria-pressed="false"><svg viewBox="0 0 24 24"></svg></button></span>'
        + '<div data-chat-canvas="true" style="position:relative;flex:1"><div data-workspace-area="conversation"><div class="messages-timeline-scroll">分栏</div></div></div></div>';
      document.getElementById('row').append(panel);
    })()`);
    await frames();
    await frames();
    const sideOpen = await evaluate(`(() => {
      const rail = document.getElementById('agent-companion-rail').getBoundingClientRect();
      const canvas = document.getElementById('canvas').getBoundingClientRect();
      const side = document.getElementById('side-panel').getBoundingClientRect();
      document.getElementById('side-toggle').click();
      return {
        open: slotAdapter.isOpen(),
        rightInset: Math.round(canvas.right - rail.right), top: Math.round(rail.top - canvas.top),
        clearOfSidePanel: rail.right <= side.left,
        entryInPrimary: !document.querySelector('[data-agent-companion-entry]').closest('[data-workspace-area="panel"]'),
        roomTier: slotAdapter.getDiagnostics().panel.roomTier
      };
    })()`);
    assert.deepEqual(sideOpen, { open: true, rightInset: 12, top: 12, clearOfSidePanel: true, entryInPrimary: true, roomTier: "none" },
      "分栏打开后 Companion 跟着主聊天列右缘；主聊天列放不下内联卡片时同原生 popover 叠放；分栏里的开关不收起 Companion");

    // 7g. 退化：主聊天列被最大化的面板挤走（没有槽位）时就地退回浮动抽屉，不报错；回来后重新进槽。
    await evaluate("document.getElementById('primary-column').setAttribute('data-chat-column-maximized-away', 'true')");
    await waitFor("document.getElementById('agent-companion-rail').dataset.slot === 'floating'", "没有槽位时应退回浮动抽屉");
    assert.equal(await evaluate("slotAdapter.isOpen()"), true);
    assert.equal(await evaluate("document.getElementById('agent-companion-rail').style.zIndex"), "2147483646");
    await evaluate("document.getElementById('side-panel').remove(); document.getElementById('primary-column').setAttribute('data-chat-column-maximized-away', 'false')");
    await waitFor("document.getElementById('agent-companion-rail').dataset.slot === 'native'", "槽位回来后应重新进槽");
    assert.equal(await evaluate("slotAdapter.getDiagnostics().panel.roomTier"), "native");

    await evaluate("slotAdapter.dispose()");
    const slotCleanup = await evaluate(`({
      style: Boolean(document.getElementById('agent-companion-panel-room')),
      roomMark: document.getElementById('canvas').hasAttribute('data-agent-companion-room'),
      entry: Boolean(document.querySelector('[data-agent-companion-entry]')),
      rail: Boolean(document.getElementById('agent-companion-rail')),
      toggleClass: document.getElementById('details-toggle').className,
      errors: slotErrors
    })`);
    assert.deepEqual(slotCleanup, { style: false, roomMark: false, entry: false, rail: false, toggleClass: "t3-toggle", errors: [] },
      "dispose 后原生节点原样、自有节点与样式表全部撤掉");

    // 8. 页面额度（hybrid 的页面一侧）：真实浏览器里从 #root 的 React 容器（FiberRoot.current）找到 T3 Code 的 serverConfig，
    //    只读已启用且 usageAccess 为 allowed 的 Provider（Codex + Antigravity），denied 只给原因；页面读不到时带 fallback 交给后台。
    const quotaResult = await evaluate(`(async () => {
      const { createT3CodeHostApi } = await import('/src/adapters/t3-code/renderer-quota.mjs');
      const hooks = (values) => values.reduceRight((next, memoizedState) => ({ memoizedState, next, queue: null }), null);
      const config = {
        environment: { environmentId: 'env-local' },
        settings: { providerInstances: {
          codex: { driver: 'codex', usageAccess: 'allowed' },
          antigravity: { driver: 'antigravity', enabled: true, usageAccess: 'allowed' },
          claudeAgent: { driver: 'claudeAgent', enabled: true, usageAccess: 'denied' }
        } },
        providers: [
          { instanceId: 'codex', driver: 'codex', enabled: true, usageLimits: { checkedAt: new Date().toISOString(), windows: [
            { kind: 'session', label: 'Session', usedPercent: 40, resetsAt: new Date(Date.now() + 3600e3).toISOString(), windowDurationMins: 300 },
            { kind: 'weekly', label: 'Weekly', usedPercent: 10, windowDurationMins: 10080 }] } },
          { instanceId: 'claudeAgent', driver: 'claudeAgent', enabled: true, usageLimits: { windows: [], unavailable: { reason: 'unsupported' } } },
          { instanceId: 'cursor', driver: 'cursor', enabled: false, status: 'disabled' },
          { instanceId: 'antigravity', driver: 'antigravity', enabled: true, usageLimits: { checkedAt: new Date().toISOString(), windows: [
            { kind: 'session', label: 'Session', usedPercent: 8, windowDurationMins: 300 },
            { kind: 'weekly', label: 'Claude and GPT weekly', usedPercent: 0, windowDurationMins: 10080 }] } }
        ]
      };
      const quotaRoot = document.createElement('div');
      quotaRoot.id = 'root';
      const committed = { tag: 3, child: { tag: 5, memoizedProps: {}, sibling: null, child: { tag: 0, memoizedProps: {}, memoizedState: hooks([[1, []], config]) } } };
      quotaRoot.__reactContainer$smoke = { tag: 3, stateNode: { current: committed } };
      const previousRoot = document.getElementById('root');
      if (previousRoot) previousRoot.id = 'root-before-quota';
      document.body.prepend(quotaRoot);
      try {
        const snapshot = await createT3CodeHostApi({ document }).quota();
        quotaRoot.remove();
        const missing = await createT3CodeHostApi({ document }).quota({ locale: 'en' });
        return {
          providers: snapshot.providers.map((p) => [p.id, p.state, p.windows.length]),
          codexRemaining: snapshot.providers[0].windows.map((w) => w.remainingPercent),
          deniedMessage: snapshot.providers[1].message,
          fallback: snapshot.fallback ?? null,
          missing: { fallback: missing.fallback, state: missing.providers[0].state }
        };
      } finally {
        quotaRoot.remove();
        if (previousRoot) previousRoot.id = 'root';
      }
    })()`);
    assert.deepEqual(quotaResult, {
      providers: [["codex", "ok", 2], ["claudeAgent", "denied", 0], ["antigravity", "ok", 1], ["antigravity:1", "ok", 1]],
      codexRemaining: [60, 90],
      deniedMessage: "已在 T3 Code 里关闭这个 Provider 的额度读取",
      fallback: null,
      missing: { fallback: "backend", state: "unavailable" }
    }, "T3 Code 页面额度：Codex 与 Antigravity 同时读到，denied 只给原因，页面读不到时交给后台");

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
