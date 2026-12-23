import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { CdpConnection } from "../src/transports/cdp/connection.mjs";
import { reserveLoopbackPort } from "../src/launcher.mjs";
import { listCdpTargets } from "../src/transports/cdp/targets.mjs";
import { createAntigravityAdapter } from "../src/adapters/antigravity/renderer-layout.mjs";
import { createNativePanelExclusivity } from "../src/renderer/shell/native-panel-slot.mjs";
import { createAntigravityThreads } from "../src/adapters/antigravity/renderer-threads.mjs";
import { resolveSmokeChrome } from "./smoke-chrome-path.mjs";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// 只启动独立临时 Chrome profile；不访问用户 Antigravity 的 CDP 端口或数据。
const port = await reserveLoopbackPort();
const profile = await mkdtemp(path.join(os.tmpdir(), "companion-antigravity-adapter-"));
const chrome = spawn(resolveSmokeChrome(), [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--window-size=1200,800",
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
  await connection.send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false });
  // pushState 需要同源的 http 页面，起一个只回空白页的本机服务。
  const evaluate = async (expression) => {
    const result = await connection.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const toggleModifiers = process.platform === "darwin" ? (1 | 4) : (1 | 2);
  const key = async (type, extra = {}) => connection.send("Input.dispatchKeyEvent", { type, code: "KeyJ", key: "j", windowsVirtualKeyCode: 74, modifiers: toggleModifiers, ...extra });
  const http = await import("node:http");
  const server = http.createServer(async (request, response) => {
    if (request.url?.startsWith("/src/")) {
      const targetFile = path.resolve(repoRoot, `.${request.url}`);
      if (targetFile.startsWith(`${repoRoot}${path.sep}src${path.sep}`)) {
        try {
          response.writeHead(200, { "content-type": "text/javascript" }).end(await readFile(targetFile));
          return;
        } catch {}
      }
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><html><head></head><body></body></html>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await connection.send("Page.enable");
    await connection.send("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/` });
    await new Promise((resolve) => setTimeout(resolve, 500));
    // 适配器经 toString 注入：它引用的 Shell 互斥状态机（自包含工厂）先以同名全局注入。
    await evaluate(`globalThis.createNativePanelExclusivity = ${createNativePanelExclusivity.toString()}`);
    await evaluate(`globalThis.createAntigravityAdapter = ${createAntigravityAdapter.toString()}`);
    await evaluate(`globalThis.createAntigravityThreads = ${createAntigravityThreads.toString()}`);
    await evaluate(`(() => {
      document.documentElement.style.cssText = '--card:rgb(250, 250, 250);--foreground:rgb(20, 20, 20);--border:rgb(200, 200, 200);--muted-foreground:rgb(120, 120, 120)';
      document.body.innerHTML = \`<style>body{margin:0}.bar{display:flex;justify-content:flex-end;gap:4px;padding:6px}.h-7{height:28px}.w-7{width:28px}</style>
        <div class="bar" id="bar"><button id="more">⋮</button><button id="overview" class="agy-button h-7 w-7 bg-secondary text-foreground" data-testid="toggle-overview-panel">O</button><button>A</button></div>
        <main id="main" style="height:600px">conversation</main>\`;
      globalThis.host = document.createElement('div');
      host.id = 'agent-companion-root';
      host.attachShadow({ mode: 'open' }).innerHTML = '<div id="cards" style="height:200px">cards</div>';
      globalThis.events = []; globalThis.errors = [];
      globalThis.adapter = createAntigravityAdapter({ host, hasCards: true, onVisibilityChange: (event) => events.push(event), onError: (error) => errors.push(error.message) });
    })()`);
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => resolve()))");

    // 入口插在 Overview 左侧，抄它的尺寸 class，但用普通态（不是它当前的选中态）
    const entry = await evaluate(`(() => { const e = document.getElementById('overview').previousElementSibling; return e && { mark: e.hasAttribute('data-agent-companion-entry'), cls: e.className }; })()`);
    assert.equal(entry?.mark, true, "入口插在 Overview 开关左侧");
    assert.match(entry.cls, /agy-button h-7 w-7/);
    assert.match(entry.cls, /bg-transparent/);
    assert.doesNotMatch(entry.cls, /bg-secondary/);
    assert.equal(await evaluate("document.getElementById('agent-companion-entry').hidden"), true, "有标题栏锚点时不显示悬浮按钮");
    assert.equal(await evaluate("document.getElementById('agent-companion-rail').hidden"), true);
    assert.equal(await evaluate("document.getElementById('overview').className"), "agy-button h-7 w-7 bg-secondary text-foreground", "原生节点不被改动");

    // 点入口打开弹层：挂在按钮下方、右对齐，主题变量来自 Antigravity
    await evaluate("document.querySelector('[data-agent-companion-entry]').click()");
    assert.equal(await evaluate("adapter.isOpen()"), true);
    assert.deepEqual(await evaluate("events.at(-1)"), { visible: true, reason: "popover", placement: "standalone-button" });
    const layout = await evaluate(`(() => { const b = document.querySelector('[data-agent-companion-entry]').getBoundingClientRect(); const r = document.getElementById('agent-companion-rail').getBoundingClientRect(); return { top: r.top, buttonBottom: b.bottom, right: r.right, width: innerWidth, host: host.isConnected }; })()`);
    assert.ok(Math.abs(layout.top - layout.buttonBottom - 6) <= 1, "弹层在按钮下方 6px");
    assert.ok(Math.abs(layout.right - (layout.width - 14)) <= 1, "没有对话区时贴窗口右边");
    // 有对话区时卡片右边贴着对话区右边框（rail 右边 = 对话区右边 - 6）
    await evaluate(`document.body.insertAdjacentHTML('beforeend', '<div id="split" style="position:fixed;left:0;top:40px;right:0;bottom:0;display:flex"><div id="pane-wrap" style="width:700px;overflow:hidden;transition:width 80ms linear"><main id="conversation" data-cascade-id="5f13e99e-f461-4309-9796-ce99e2b141ef" style="min-width:600px;width:100%;height:100%">chat</main></div><aside id="sidepane" style="flex:1;background:#fff"></aside></div>')`);
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.ok(Math.abs(await evaluate("document.getElementById('agent-companion-rail').getBoundingClientRect().right") - 694) <= 1, "弹层右边对齐对话区");

    // 侧栏通过 CSS transition 关闭（无 childList 变化、无 window resize）：弹层随过渡展开回到窗口右边，不再卡在中间
    await evaluate("document.getElementById('pane-wrap').style.width = `${innerWidth}px`");
    await evaluate("new Promise((resolve) => setTimeout(resolve, 180))");
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.ok(Math.abs(await evaluate("document.getElementById('agent-companion-rail').getBoundingClientRect().right") - (layout.width - 8)) <= 1, "侧栏动画关闭后弹层回到右边");

    // 侧栏分屏收窄后，再经父容器 width:0 + overflow:hidden 折叠全屏（对话容器自身仍保持 min-width）：弹层退回窗口右边
    await evaluate("const w = document.getElementById('pane-wrap'); w.style.transition = 'none'; w.style.width = '700px'");
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.ok(Math.abs(await evaluate("document.getElementById('agent-companion-rail').getBoundingClientRect().right") - 694) <= 1, "分屏收窄后弹层贴对话区右边");
    await evaluate("document.getElementById('pane-wrap').style.width = '0px'");
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.ok(Math.abs(await evaluate("document.getElementById('agent-companion-rail').getBoundingClientRect().right") - (layout.width - 14)) <= 1, "折叠容器裁没对话区时弹层退回窗口右边");

    // 侧栏以不透明全屏层覆盖对话区与主标题栏（底层对话区尺寸不变、仍停在 700px）：入口切到全屏顶栏，弹层退回窗口右边
    await evaluate("document.getElementById('pane-wrap').style.width = '700px'");
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.ok(Math.abs(await evaluate("document.getElementById('agent-companion-rail').getBoundingClientRect().right") - 694) <= 1);
    await evaluate(`document.body.insertAdjacentHTML('beforeend', '<div id="fullscreen-side" style="position:fixed;inset:0;z-index:10;background:#fff"><div class="bar"><button id="fs-close" class="agy-button h-7 w-7 bg-transparent text-secondary-foreground"><svg width="16" height="16"><circle cx="8" cy="8" r="2"/></svg></button></div></div>')`);
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.equal(await evaluate("adapter.getDiagnostics().entry"), "titlebar-trailing", "全屏侧栏盖住主标题栏时入口切到全屏顶栏");
    assert.ok(Math.abs(await evaluate("document.getElementById('agent-companion-rail').getBoundingClientRect().right") - (layout.width - 14)) <= 1, "全屏侧栏盖住对话区时弹层退回窗口右边");
    // 退出全屏侧栏后恢复主标题栏入口并重新对齐对话区
    await evaluate("document.getElementById('fullscreen-side').remove()");
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.equal(await evaluate("adapter.getDiagnostics().entry"), "overview-toggle", "退出全屏侧栏后恢复 Overview 旁入口");
    assert.ok(Math.abs(await evaluate("document.getElementById('agent-companion-rail').getBoundingClientRect().right") - 694) <= 1, "退出全屏后重新对齐可见对话区");

    // 半透明弹窗遮罩不误判为全屏侧栏，不撤标题栏入口、不让弹层乱跳
    await evaluate(`document.body.insertAdjacentHTML('beforeend', '<div id="scrim" style="position:fixed;inset:0;z-index:10;background:rgba(0,0,0,.4)"></div>')`);
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.equal(await evaluate("adapter.getDiagnostics().entry"), "overview-toggle", "半透明遮罩不撤标题栏入口");
    assert.ok(Math.abs(await evaluate("document.getElementById('agent-companion-rail').getBoundingClientRect().right") - 694) <= 1, "半透明遮罩不改变弹层对齐");
    await evaluate("document.getElementById('scrim').remove(); document.getElementById('split').remove()");
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");

    // 深层 React DOM（16 层嵌套 > 原 12 层截断）：对话容器保持固定 min-width（自身不触发 ResizeObserver），
    // 外层裁剪容器无 transition 直接改宽度（经深层 RO 同步落位）与 CSS transition 展开（中段逐帧跟随）都要贴紧右边缘。
    const deepFollow = await evaluate(`(async () => {
      const outer = document.createElement('div');
      outer.id = 'deep-split';
      outer.style.cssText = 'position:fixed;left:0;top:40px;right:0;bottom:0;display:flex';
      const clip = document.createElement('div');
      clip.id = 'deep-clip';
      clip.style.cssText = 'width:640px;overflow:hidden';
      let cursor = clip;
      for (let i = 0; i < 16; i += 1) {
        const layer = document.createElement('div');
        layer.style.cssText = 'width:100%;height:100%';
        cursor.append(layer);
        cursor = layer;
      }
      const chat = document.createElement('main');
      chat.setAttribute('data-cascade-id', '5f13e99e-f461-4309-9796-ce99e2b141ef');
      chat.style.cssText = 'min-width:1200px;width:1200px;height:100%';
      chat.textContent = 'deep chat';
      cursor.append(chat);
      const side = document.createElement('aside');
      side.style.cssText = 'flex:1;background:#fff';
      outer.append(clip, side);
      document.body.append(outer);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const startRight = document.getElementById('agent-companion-rail').getBoundingClientRect().right;
      // 1) 无 CSS transition，通过 CSS 规则（不改节点属性、无 MutationObserver）改变 16 层外裁剪宽度，专门验证深层 ResizeObserver。
      const dynStyle = document.createElement('style');
      dynStyle.textContent = '#deep-clip { width: 820px !important; }';
      document.head.append(dynStyle);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const roRight = document.getElementById('agent-companion-rail').getBoundingClientRect().right;
      dynStyle.remove();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      // 2) CSS transition 展开，校验过渡中段逐帧紧跟。
      clip.style.transition = 'width 180ms linear';
      clip.style.width = innerWidth + 'px';
      let midSamples = 0;
      let maxMidLag = 0;
      const t0 = performance.now();
      await new Promise((resolve) => {
        const sample = () => {
          const clipRight = clip.getBoundingClientRect().right;
          const railRight = document.getElementById('agent-companion-rail').getBoundingClientRect().right;
          if (clipRight > 720 && clipRight < innerWidth - 80) {
            midSamples += 1;
            const expected = Math.min(clipRight - 6, innerWidth - 8);
            maxMidLag = Math.max(maxMidLag, Math.abs(railRight - expected));
          }
          if (performance.now() - t0 < 260) requestAnimationFrame(sample);
          else resolve();
        };
        requestAnimationFrame(sample);
      });
      const endRight = document.getElementById('agent-companion-rail').getBoundingClientRect().right;
      // 3) 对话正文内部新消息有限次淡入动画不应唤醒适配器的帧追踪。
      await new Promise((resolve) => setTimeout(resolve, 420));
      const msgStyle = document.createElement('style');
      msgStyle.textContent = '@keyframes msg-fade { from { opacity: 0; } to { opacity: 1; } }';
      document.head.append(msgStyle);
      await new Promise((resolve) => setTimeout(resolve, 480));
      const bubble = document.createElement('div');
      bubble.style.cssText = 'animation:msg-fade 80ms ease-out 1';
      bubble.textContent = 'streaming chunk';
      chat.append(bubble);
      await new Promise((resolve) => setTimeout(resolve, 40));
      const trackingDuringStream = adapter.getDiagnostics().tracking;
      await new Promise((resolve) => setTimeout(resolve, 100));
      const trackingAfterStream = adapter.getDiagnostics().tracking;
      msgStyle.remove();
      outer.remove();
      return { startRight, roRight, midSamples, maxMidLag, endRight, trackingDuringStream, trackingAfterStream };
    })()`);
    assert.ok(Math.abs(deepFollow.startRight - 634) <= 1, `深层分栏初始应贴 634px，实际 ${deepFollow.startRight}`);
    assert.ok(Math.abs(deepFollow.roRight - 814) <= 1, `无过渡深层分栏改宽应经 RO 对齐 814px，实际 ${deepFollow.roRight}`);
    assert.ok(deepFollow.midSamples >= 2, `过渡中段应采样到移动帧，实际 ${deepFollow.midSamples}`);
    assert.ok(deepFollow.maxMidLag <= 25, `过渡中段弹层应紧跟主对话流，最大偏差 ${deepFollow.maxMidLag}px`);
    assert.ok(Math.abs(deepFollow.endRight - (layout.width - 8)) <= 1, `深层分栏展开后应贴窗口右边，实际 ${deepFollow.endRight}`);
    assert.equal(deepFollow.trackingDuringStream, false, "对话正文内部流式动画不应唤醒连续帧追踪");
    assert.equal(deepFollow.trackingAfterStream, false, "对话正文内部动画结束后不应唤醒连续帧追踪");

    // 纯 transform 位移过渡 + WAAPI 动画（盒模型宽高不变、且无 transitionend）：弹层应实时跟随并落位，不卡在旧位置。
    const transformFollow = await evaluate(`(async () => {
      const wrap = document.createElement('div');
      wrap.id = 'xform-split';
      wrap.style.cssText = 'position:fixed;left:0;top:40px;right:0;bottom:0;overflow:hidden';
      const chat = document.createElement('main');
      chat.setAttribute('data-cascade-id', '5f13e99e-f461-4309-9796-ce99e2b141ef');
      chat.style.cssText = 'width:100%;height:100%;transform:translateX(-400px)';
      chat.textContent = 'xform chat';
      wrap.append(chat);
      document.body.append(wrap);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const startRight = document.getElementById('agent-companion-rail').getBoundingClientRect().right;
      // 模拟点击切换按钮触发纯 WAAPI 动画（无 CSS transitionend、无 ResizeObserver 尺寸变化）。
      document.getElementById('overview').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      document.getElementById('overview').dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
      const anim = chat.animate(
        [{ transform: 'translateX(-400px)' }, { transform: 'translateX(0px)' }],
        { duration: 160, fill: 'forwards' }
      );
      await anim.finished;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const endRight = document.getElementById('agent-companion-rail').getBoundingClientRect().right;
      wrap.remove();
      return { startRight, endRight };
    })()`);
    assert.ok(Math.abs(transformFollow.startRight - (layout.width - 400 - 6)) <= 1, `transform 偏移初始应贴对话区右边，实际 ${transformFollow.startRight}`);
    assert.ok(Math.abs(transformFollow.endRight - (layout.width - 8)) <= 1, `WAAPI 位移结束后弹层应直接归位，实际 ${transformFollow.endRight}`);

    // 静默后自动停止帧追踪，且宿主无限旋转（含多动画叠加）CSS 动画不导致空转。
    const idleCheck = await evaluate(`(async () => {
      const style = document.createElement('style');
      style.id = 'spin-style';
      style.textContent = '@keyframes host-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } } @keyframes host-fade { from { opacity: .6; } to { opacity: 1; } }';
      const spinner = document.createElement('div');
      spinner.id = 'host-spinner';
      spinner.style.cssText = 'width:16px;height:16px;animation:host-fade 50ms linear 1, host-spin 80ms linear infinite';
      document.head.append(style);
      document.body.append(spinner);
      // 上一场景刚移除了对话区，流式变动留下的单次兜底检查（SLOW_CHECK_MS = 1000）
      // 会在此时重查丢失的节点。等它完成后再统计无限动画是否持续触发帧。
      await new Promise((resolve) => setTimeout(resolve, 1150));
      const tracking = adapter.getDiagnostics().tracking;
      const origRaf = window.requestAnimationFrame;
      let calls = 0;
      window.requestAnimationFrame = (cb) => { calls += 1; return origRaf.call(window, cb); };
      await new Promise((resolve) => setTimeout(resolve, 160));
      window.requestAnimationFrame = origRaf;
      spinner.remove();
      style.remove();
      return { tracking, calls };
    })()`);
    assert.equal(idleCheck.tracking, false, "静默后适配器 tracking 状态应为 false");
    assert.equal(idleCheck.calls, 0, `静默后不应有残留 rAF 空转，实际 ${idleCheck.calls}`);
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.equal(await evaluate("host.style.getPropertyValue('--hg-panel-bg')"), "rgb(250, 250, 250)");
    assert.equal(await evaluate("host.style.getPropertyValue('--cc-card-border')"), "rgb(200, 200, 200)");
    assert.equal(await evaluate("host.style.getPropertyValue('--cc-card-fg-muted')"), "rgb(120, 120, 120)");
    assert.equal(await evaluate("host.dataset.surface"), "unified");
    assert.equal(await evaluate("host.style.getPropertyValue('--cc-card-radius')"), "14px");
    assert.equal(await evaluate("host.style.getPropertyValue('--cc-card-gap')"), "0px");
    assert.equal(await evaluate("host.style.getPropertyValue('--cc-section-title-size')"), "11.5px");
    assert.equal(await evaluate("host.style.colorScheme"), "light");
    // 宿主切暗色/亮色类时同步 color-scheme 与表面变量（弹层收起时也同步，悬浮入口不掉色）
    await evaluate("document.documentElement.classList.add('dark')");
    await evaluate("new Promise((resolve) => setTimeout(resolve, 30))");
    assert.equal(await evaluate("host.style.colorScheme"), "dark", "暗色主题同步 color-scheme");
    await evaluate("document.documentElement.classList.remove('dark'); document.documentElement.classList.add('light')");
    await evaluate("new Promise((resolve) => setTimeout(resolve, 30))");
    assert.equal(await evaluate("host.style.colorScheme"), "light", "亮色主题同步 color-scheme");
    await evaluate("document.documentElement.classList.remove('light')");
    assert.match(await evaluate("document.querySelector('[data-agent-companion-entry]').className"), /bg-secondary/, "打开时入口显示选中态");

    // 浮层不随点击收起：点卡片、点对话、聚焦输入框后都还开着
    await evaluate("host.shadowRoot.getElementById('cards').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }))");
    assert.equal(await evaluate("adapter.isOpen()"), true, "点卡片不收起");
    await evaluate("document.getElementById('main').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }))");
    assert.equal(await evaluate("adapter.isOpen()"), true, "点对话不收起");
    await evaluate("document.body.insertAdjacentHTML('beforeend', '<textarea id=\"composer\"></textarea>'); document.getElementById('composer').focus()");
    await connection.send("Input.dispatchKeyEvent", { type: "rawKeyDown", code: "Escape", key: "Escape", windowsVirtualKeyCode: 27 });
    assert.equal(await evaluate("adapter.isOpen()"), true, "输入框里的 Esc 留给 Antigravity");

    // ⌥⌘J 开关；焦点在卡片里时 Esc 收起
    await key("rawKeyDown");
    assert.equal(await evaluate("adapter.isOpen()"), false, "⌥⌘J 收起");
    assert.equal(await evaluate("events.at(-1).visible"), false);
    await key("rawKeyDown");
    assert.equal(await evaluate("adapter.isOpen()"), true, "⌥⌘J 打开");
    // 卡片自己消费的 Esc（设置页确认框、播放器返回、取消重命名）会 preventDefault：只做卡片里的事，不连带收起弹层
    await evaluate(`(() => {
      const box = document.createElement('input'); box.id = 'consumer'; globalThis.consumed = 0;
      box.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); consumed += 1; } });
      host.shadowRoot.append(box); box.focus();
    })()`);
    await connection.send("Input.dispatchKeyEvent", { type: "rawKeyDown", code: "Escape", key: "Escape", windowsVirtualKeyCode: 27 });
    assert.deepEqual(await evaluate("[adapter.isOpen(), consumed]"), [true, 1], "卡片消费的 Esc 不收起弹层");
    await evaluate("host.shadowRoot.getElementById('consumer').remove()");
    await evaluate("document.getElementById('composer').remove(); host.shadowRoot.getElementById('cards').tabIndex = 0; host.shadowRoot.getElementById('cards').focus()");
    await connection.send("Input.dispatchKeyEvent", { type: "rawKeyDown", code: "Escape", key: "Escape", windowsVirtualKeyCode: 27 });
    assert.equal(await evaluate("adapter.isOpen()"), false, "焦点在卡片里时 Esc 收起");

    // Overview 开关消失但标题栏右侧仍有原生图标按钮（新建会话页的 ⋮）：退到第二级 titlebar-trailing，弹层仍从右上展开
    await evaluate(`document.getElementById('bar').innerHTML = '<button id="more-icon" class="agy-button h-7 w-7 bg-transparent text-secondary-foreground"><svg width="16" height="16"><circle cx="8" cy="8" r="2"/></svg></button>'`);
    await evaluate("new Promise((resolve) => setTimeout(resolve, 50))");
    assert.equal(await evaluate("adapter.getDiagnostics().entry"), "titlebar-trailing", "无 Overview 时退到右上角图标按钮旁");
    assert.equal(await evaluate("document.getElementById('more-icon').previousElementSibling?.hasAttribute('data-agent-companion-entry')"), true);
    assert.equal(await evaluate("document.getElementById('agent-companion-entry').hidden"), true);
    await evaluate("document.querySelector('[data-agent-companion-entry]').click()");
    assert.equal(await evaluate("adapter.isOpen()"), true);
    assert.equal(await evaluate("document.getElementById('agent-companion-rail').style.bottom"), "auto", "第二级弹层从右上向下展开");
    await evaluate("adapter.setOpen(false)");

    // 标题栏钩子全无：入口清掉，退到右上角悬浮按钮（不挡右下角发送按钮），弹层从上方展开
    await evaluate("document.getElementById('bar').innerHTML = ''");
    await evaluate("new Promise((resolve) => setTimeout(resolve, 50))");
    assert.equal(await evaluate("document.querySelectorAll('[data-agent-companion-entry]').length"), 0, "孤立入口被移除");
    assert.equal(await evaluate("document.getElementById('agent-companion-entry').hidden"), false, "退到悬浮按钮");
    assert.equal(await evaluate("adapter.getDiagnostics().entry"), "floating");
    await evaluate("document.getElementById('agent-companion-entry').shadowRoot.querySelector('button').click()");
    assert.equal(await evaluate("adapter.isOpen()"), true);
    assert.equal(await evaluate("document.getElementById('agent-companion-rail').style.top"), "94px");
    // Overview 回来后重新挂到标题栏第一级
    await evaluate("document.getElementById('bar').insertAdjacentHTML('beforeend', '<button id=\"overview\" class=\"agy-button h-7 w-7 bg-transparent text-secondary-foreground\" data-testid=\"toggle-overview-panel\">O</button>')");
    await evaluate("new Promise((resolve) => setTimeout(resolve, 50))");
    assert.equal(await evaluate("document.getElementById('overview').previousElementSibling?.hasAttribute('data-agent-companion-entry')"), true);
    assert.equal(await evaluate("adapter.getDiagnostics().entry"), "overview-toggle");
    assert.equal(await evaluate("document.getElementById('agent-companion-entry').hidden"), true);

    // 没有卡片时不显示任何入口
    await evaluate("adapter.setOpen(false); adapter.setHasCards(false)");
    await evaluate("new Promise((resolve) => setTimeout(resolve, 50))");
    assert.equal(await evaluate("document.getElementById('agent-companion-rail').hidden"), true);
    await evaluate("adapter.setHasCards(true)");

    // 对话区让位（与 Antigravity 原生 Overview Panel 一致）：
    // 1) 原生 overview-panel-host + --overview-panel-reserve：medium 档推挤对话流、large 档仅留 gutter、small / Fill 档退回毛玻璃浮层
    const nativeDockCheck = await evaluate(`(async () => {
      document.documentElement.style.setProperty('--max-conversation-width', '48rem');
      const shell = document.createElement('div');
      shell.id = 'native-dock-shell';
      shell.style.cssText = 'position:fixed;left:0;top:40px;right:0;bottom:0;display:flex';
      shell.innerHTML = \`
        <div id="ov-host" data-testid="overview-panel-host" style="position:relative;flex:1;min-width:0;height:100%;--overview-panel-reserve:0px;--overview-panel-gutter-reserve:0px">
          <div style="width:100%;height:100%">
            <div id="conv-view" data-testid="conversation-view" data-cascade-id="5f13e99e-f461-4309-9796-ce99e2b141ef"
              style="box-sizing:border-box;width:100%;height:100%;display:flex;flex-direction:column;align-items:center;padding-right:var(--overview-panel-reserve, 0px);transition:padding-right 80ms cubic-bezier(0.16, 1, 0.3, 1)">
              <div id="conv-msg" style="width:100%;max-width:max(30vw, var(--max-conversation-width, 48rem));box-sizing:border-box;padding:0 16px;height:200px">message stream</div>
              <textarea id="conv-input" style="width:100%;max-width:max(30vw, var(--max-conversation-width, 48rem));height:60px"></textarea>
            </div>
          </div>
        </div>\`;
      document.body.append(shell);
      const ovHost = document.getElementById('ov-host');
      const convView = document.getElementById('conv-view');
      const convMsg = document.getElementById('conv-msg');
      const convInput = document.getElementById('conv-input');
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      // medium 档（1200 >= 768 + 32 + 386 = 1186，且 < 768 + 772 = 1540）
      adapter.setOpen(true);
      await new Promise((resolve) => setTimeout(resolve, 140));
      const railRect = document.getElementById('agent-companion-rail').getBoundingClientRect();
      const mediumDiag = adapter.getDiagnostics();
      const mediumReserve = getComputedStyle(ovHost).getPropertyValue('--overview-panel-reserve').trim();
      const mediumGutter = getComputedStyle(ovHost).getPropertyValue('--overview-panel-gutter-reserve').trim();
      const mediumInlineUntouched = ovHost.style.getPropertyValue('--overview-panel-reserve').trim();
      const mediumBackdropHidden = document.getElementById('agent-companion-rail-backdrop').hidden;
      const mediumMsgRight = convMsg.getBoundingClientRect().right;
      const mediumInputRight = convInput.getBoundingClientRect().right;
      const cardLeft = railRect.left + 10;

      // large 档（窄正文 24rem = 384px：1200 >= 384 + 2*386 = 1156）：正文居中不动，只设置 gutter-reserve
      document.documentElement.style.setProperty('--max-conversation-width', '24rem');
      await new Promise((resolve) => setTimeout(resolve, 140));
      const largeDiag = adapter.getDiagnostics();
      const largeReserve = getComputedStyle(ovHost).getPropertyValue('--overview-panel-reserve').trim();
      const largeGutter = getComputedStyle(ovHost).getPropertyValue('--overview-panel-gutter-reserve').trim();

      // small 档（Fill 模式 100%）：撤掉让位，恢复毛玻璃浮层背板
      document.documentElement.style.setProperty('--max-conversation-width', '100%');
      await new Promise((resolve) => setTimeout(resolve, 140));
      const smallFillDiag = adapter.getDiagnostics();
      const smallFillReserve = getComputedStyle(ovHost).getPropertyValue('--overview-panel-reserve').trim();
      const smallFillBackdropHidden = document.getElementById('agent-companion-rail-backdrop').hidden;

      // 回到 medium 档后关闭 Companion：原生 DOM 标记与留白全部还原
      document.documentElement.style.setProperty('--max-conversation-width', '48rem');
      await new Promise((resolve) => setTimeout(resolve, 140));
      const restoredMediumRoom = adapter.getDiagnostics().room;
      adapter.setOpen(false);
      await new Promise((resolve) => setTimeout(resolve, 140));
      const closedDiag = adapter.getDiagnostics();
      const closedHasMark = ovHost.hasAttribute('data-companion-dock');
      const closedPad = parseFloat(getComputedStyle(convView).paddingRight);

      // 与原生 Overview 面板互斥：
      // a) Overview 已打开且内联 --overview-panel-reserve:336px 时打开 Companion：会点 Overview 开关关闭它，且 native 实测照常通过
      const overviewBtn = document.getElementById('overview');
      let overviewClicks = 0;
      const onOverviewToggle = () => {
        overviewClicks += 1;
        const wasPressed = overviewBtn.getAttribute('aria-pressed') === 'true';
        overviewBtn.setAttribute('aria-pressed', String(!wasPressed));
        ovHost.style.setProperty('--overview-panel-reserve', wasPressed ? '0px' : '336px');
        const existing = document.getElementById('fake-overview-panel');
        if (wasPressed) existing?.remove();
        else ovHost.insertAdjacentHTML('beforeend', '<div id="fake-overview-panel" data-testid="overview-panel" style="position:absolute;top:8px;right:8px;width:320px;height:200px">ov</div>');
      };
      overviewBtn.addEventListener('click', onOverviewToggle);
      overviewBtn.setAttribute('aria-pressed', 'true');
      ovHost.style.setProperty('--overview-panel-reserve', '336px');
      ovHost.insertAdjacentHTML('beforeend', '<div id="fake-overview-panel" data-testid="overview-panel" style="position:absolute;top:8px;right:8px;width:320px;height:200px">ov</div>');
      document.querySelector('[data-agent-companion-entry]').click();
      await new Promise((resolve) => setTimeout(resolve, 140));
      const afterTakeover = {
        companionOpen: adapter.isOpen(),
        overviewClicks,
        overviewPressed: overviewBtn.getAttribute('aria-pressed'),
        room: adapter.getDiagnostics().room,
        breakpoint: adapter.getDiagnostics().breakpoint
      };
      // b) Companion 开着时点击 Overview 开关：Companion 先收起，Overview 正常打开
      overviewBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const afterOverviewClick = {
        companionOpen: adapter.isOpen(),
        overviewPressed: overviewBtn.getAttribute('aria-pressed'),
        room: adapter.getDiagnostics().room
      };
      // c) Companion 开着时 Overview 通过快捷键等外部途径直接挂载：Companion 自动收起
      overviewBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 50));
      adapter.setOpen(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      ovHost.insertAdjacentHTML('beforeend', '<div id="fake-overview-panel" data-testid="overview-panel" style="position:absolute;top:8px;right:8px;width:320px;height:200px">ov</div>');
      await new Promise((resolve) => setTimeout(resolve, 80));
      const closedByExternalOverview = !adapter.isOpen();

      overviewBtn.removeEventListener('click', onOverviewToggle);
      overviewBtn.removeAttribute('aria-pressed');
      document.documentElement.style.removeProperty('--max-conversation-width');
      shell.remove();
      return {
        mediumDiag, mediumReserve, mediumGutter, mediumInlineUntouched, mediumBackdropHidden,
        mediumMsgRight, mediumInputRight, cardLeft,
        largeDiag, largeReserve, largeGutter,
        smallFillDiag, smallFillReserve, smallFillBackdropHidden,
        restoredMediumRoom, closedDiag, closedHasMark, closedPad,
        afterTakeover, afterOverviewClick, closedByExternalOverview
      };
    })()`);
    assert.equal(nativeDockCheck.mediumDiag.room, "native", "原生 overview-panel-host 命中 native 让位");
    assert.equal(nativeDockCheck.mediumDiag.breakpoint, "medium");
    assert.equal(nativeDockCheck.mediumDiag.thread, "cascade-id");
    assert.ok(parseFloat(nativeDockCheck.mediumReserve) >= 384, `medium 档应写入 --overview-panel-reserve，实际 ${nativeDockCheck.mediumReserve}`);
    assert.equal(nativeDockCheck.mediumGutter, "0px");
    assert.equal(nativeDockCheck.mediumInlineUntouched, "0px", "不改写宿主原生 inline style");
    assert.equal(nativeDockCheck.mediumBackdropHidden, true, "让位态不显示多余毛玻璃背板");
    assert.ok(nativeDockCheck.mediumMsgRight <= nativeDockCheck.cardLeft - 7, `对话正文应被挤到卡片左侧（${nativeDockCheck.mediumMsgRight} <= ${nativeDockCheck.cardLeft - 7}）`);
    assert.ok(nativeDockCheck.mediumInputRight <= nativeDockCheck.cardLeft - 7, `输入框应被挤到卡片左侧（${nativeDockCheck.mediumInputRight} <= ${nativeDockCheck.cardLeft - 7}）`);
    assert.equal(nativeDockCheck.largeDiag.room, "native");
    assert.equal(nativeDockCheck.largeDiag.breakpoint, "large");
    assert.equal(nativeDockCheck.largeReserve, "0px", "large 档正文居中不推挤");
    assert.ok(parseFloat(nativeDockCheck.largeGutter) >= 384, `large 档应写入 --overview-panel-gutter-reserve，实际 ${nativeDockCheck.largeGutter}`);
    assert.equal(nativeDockCheck.smallFillDiag.breakpoint, "small");
    assert.equal(nativeDockCheck.smallFillDiag.room, null);
    assert.equal(nativeDockCheck.smallFillReserve, "0px");
    assert.equal(nativeDockCheck.smallFillBackdropHidden, false, "small 浮层态恢复羽化毛玻璃背板");
    assert.equal(nativeDockCheck.restoredMediumRoom, "native");
    assert.equal(nativeDockCheck.closedDiag.room, null);
    assert.equal(nativeDockCheck.closedHasMark, false, "关闭后清理 data-companion-dock");
    assert.equal(nativeDockCheck.closedPad, 0, "关闭后对话区恢复原留白");
    assert.deepEqual(nativeDockCheck.afterTakeover, {
      companionOpen: true, overviewClicks: 1, overviewPressed: "false", room: "native", breakpoint: "medium"
    }, "打开 Companion 时应关掉原生 Overview 并保持 native 让位");
    assert.deepEqual(nativeDockCheck.afterOverviewClick, {
      companionOpen: false, overviewPressed: "true", room: null
    }, "点击原生 Overview 开关时 Companion 应立即让出");
    assert.equal(nativeDockCheck.closedByExternalOverview, true, "原生 Overview 经快捷键打开时 Companion 应自动收起");

    // 2) 钩子全无（无 data-cascade-id / 无 overview-panel-host / 无 --overview-panel-reserve）：退到 composer 定位 + pad 让位
    const padFallbackCheck = await evaluate(`(async () => {
      const wrap = document.createElement('div');
      wrap.id = 'hookless-wrap';
      wrap.style.cssText = 'position:fixed;left:0;top:40px;right:0;bottom:0;background:#fff';
      wrap.innerHTML = '<div id="hookless-pane" style="width:100%;height:100%"><div id="hookless-msg" style="width:100%;height:200px">plain chat</div><textarea id="hookless-input" style="box-sizing:border-box;width:100%;height:60px"></textarea></div>';
      document.body.append(wrap);
      adapter.setOpen(true);
      await new Promise((resolve) => setTimeout(resolve, 560));
      const diag = adapter.getDiagnostics();
      const cardLeft = document.getElementById('agent-companion-rail').getBoundingClientRect().left + 10;
      const msgRight = document.getElementById('hookless-msg').getBoundingClientRect().right;
      const inputRight = document.getElementById('hookless-input').getBoundingClientRect().right;
      adapter.setOpen(false);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const restoredPad = parseFloat(getComputedStyle(document.getElementById('hookless-pane')).paddingRight);
      const restoredMark = document.getElementById('hookless-pane').hasAttribute('data-companion-dock');
      wrap.remove();
      return { diag, cardLeft, msgRight, inputRight, restoredPad, restoredMark };
    })()`);
    assert.equal(padFallbackCheck.diag.thread, "composer", "钩子全无时退到输入框主面板");
    assert.equal(padFallbackCheck.diag.room, "pad", "原生变量不生效时退到 pad 让位");
    assert.ok(padFallbackCheck.diag.roomFallbacks >= 1, "降级计入 roomFallbacks");
    assert.ok(padFallbackCheck.msgRight <= padFallbackCheck.cardLeft - 7, `pad 让位后正文不被遮挡（${padFallbackCheck.msgRight} <= ${padFallbackCheck.cardLeft - 7}）`);
    assert.ok(padFallbackCheck.inputRight <= padFallbackCheck.cardLeft - 7, `pad 让位后输入框不被遮挡（${padFallbackCheck.inputRight} <= ${padFallbackCheck.cardLeft - 7}）`);
    assert.equal(padFallbackCheck.restoredPad, 0, "关闭后 pad 恢复原状");
    assert.equal(padFallbackCheck.restoredMark, false);

    // 3) pad 也不生效时（例如面板内部子元素写死 100vw 或不受 padding 约束）退到 clamp 限制容器宽度，且弹层不随容器收窄漂移
    const clampFallbackCheck = await evaluate(`(async () => {
      const style = document.createElement('style');
      style.textContent = '#clamp-pane { padding-right: 0 !important; }';
      document.head.append(style);
      const wrap = document.createElement('div');
      wrap.id = 'clamp-wrap';
      wrap.style.cssText = 'position:fixed;left:0;top:40px;right:0;bottom:0;background:#fff';
      wrap.innerHTML = '<div id="clamp-pane" data-cascade-id="5f13e99e-f461-4309-9796-ce99e2b141ef" style="width:100%;height:100%;overflow:hidden"><div id="clamp-msg" style="width:100%;height:200px">clamped chat</div></div>';
      document.body.append(wrap);
      adapter.setOpen(true);
      await new Promise((resolve) => setTimeout(resolve, 560));
      const diag1 = adapter.getDiagnostics();
      const rail1 = document.getElementById('agent-companion-rail').getBoundingClientRect();
      const paneRight1 = document.getElementById('clamp-pane').getBoundingClientRect().right;
      // 再跑一轮帧确认 rail 不会因为 clamp 缩小 pane 而继续往左漂移
      await new Promise((resolve) => setTimeout(resolve, 140));
      const rail2 = document.getElementById('agent-companion-rail').getBoundingClientRect();
      adapter.setOpen(false);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const restoredWidth = document.getElementById('clamp-pane').getBoundingClientRect().width;
      wrap.remove();
      style.remove();
      return { diag1, rail1Left: rail1.left, rail2Left: rail2.left, cardLeft: rail1.left + 10, paneRight1, restoredWidth, innerWidth };
    })()`);
    assert.equal(clampFallbackCheck.diag1.room, "clamp", "pad 实测不生效时退到 clamp 让位");
    assert.ok(clampFallbackCheck.paneRight1 <= clampFallbackCheck.cardLeft - 7, "clamp 后容器右缘不进入卡片区");
    assert.ok(Math.abs(clampFallbackCheck.rail1Left - clampFallbackCheck.rail2Left) <= 1, "clamp 后弹层保持稳定不往左漂移");
    assert.equal(clampFallbackCheck.restoredWidth, clampFallbackCheck.innerWidth, "关闭后容器恢复原宽");

    // threads：地址里的会话 id、路由跳转、订阅
    await evaluate(`(() => {
      globalThis.threads = createAntigravityThreads({ document, onError: (error) => errors.push(error.message) });
      globalThis.routeChanges = 0; globalThis.pops = 0;
      addEventListener('popstate', () => { pops += 1; });
      globalThis.unsubscribe = threads.subscribe(() => { routeChanges += 1; });
    })()`);
    assert.equal(await evaluate("threads.current()"), null);
    const id = "5f13e99e-f461-4309-9796-ce99e2b141ef";
    assert.equal(await evaluate(`threads.has(${JSON.stringify(id)})`), true);
    assert.equal(await evaluate("threads.has('not-a-conversation')"), false);
    assert.deepEqual(await evaluate(`threads.reveal(${JSON.stringify(id)})`), { ok: true });
    assert.equal(await evaluate("location.pathname"), `/c/${id}`);
    assert.equal(await evaluate("history.state.__TSR_index"), 1, "按 TanStack Router 的格式写历史记录");
    assert.equal(await evaluate("pops"), 1, "发 popstate 通知路由");
    assert.equal(await evaluate("threads.current().id"), id);
    assert.equal(await evaluate("routeChanges"), 1, "地址变化通知订阅者");
    assert.deepEqual(await evaluate(`threads.reveal(${JSON.stringify(id)})`), { ok: true });
    assert.equal(await evaluate("pops"), 1, "已在该会话时不重复跳转");
    assert.deepEqual(await evaluate("threads.reveal('../settings')"), { ok: false, reason: "invalid" });

    // 侧栏颜色标记：第一级 [data-cascade-id]；React 替换条目后补回；没有自动化属性时退到 /c/<id> 链接
    const other = "116aed13-e977-429d-9b9e-ba854977fd4a";
    const third = "0a2b3c4d-1111-4222-8333-944455556666";
    await evaluate(`document.body.insertAdjacentHTML('beforeend', '<nav id="side"><div data-sidebar-row-id="${id}"><div id="row1" class="rounded-lg" style="padding-left:30px" data-cascade-id="${id}"><a href="/c/${id}" aria-label="Pi"></a><span class="truncate">Pi</span><div class="agy-row-actions"><button id="ag-arch" class="agy-btn h-6 w-6"><svg width="16" height="16"><circle cx="8" cy="8" r="2"/></svg></button></div></div></div><div data-sidebar-row-id="${other}"><div id="row2" style="padding-left:8px" data-cascade-id="${other}">Ping</div></div></nav><main id="pane" data-cascade-id="${id}" style="height:400px">正文</main>')`);
    await evaluate(`threads.setMarks([{ id: "${id}", color: 2 }, { id: "bad", color: 1 }, { id: "${other}", color: 99 }])`);
    assert.equal(await evaluate("document.getElementById('row1').getAttribute('data-agent-companion-task')"), "2");
    assert.equal(await evaluate("document.getElementById('row2').hasAttribute('data-agent-companion-task')"), false, "颜色越界不标");
    assert.equal(await evaluate("document.getElementById('pane').hasAttribute('data-agent-companion-task')"), false, "正文区的对话容器不是侧栏条目");
    assert.equal(await evaluate("document.getElementById('row1').className"), "rounded-lg", "不改原生 class");
    assert.match(await evaluate("getComputedStyle(document.getElementById('row1')).backgroundImage"), /linear-gradient\(90deg,/, "叠加左侧渐隐微光晕且不覆盖原生背景色");
    assert.equal(await evaluate("getComputedStyle(document.getElementById('row1')).boxShadow"), "none", "不覆写原生阴影");
    assert.equal(await evaluate("getComputedStyle(document.getElementById('row1'), '::after').width"), "3px", "用与任务看板一致的左侧 3px 圆角竖条标识看板任务");
    assert.equal(await evaluate("getComputedStyle(document.getElementById('row1'), '::after').height"), "16px", "左侧竖条默认高度与任务看板一致（16px）");
    // 侧栏悬停「加入/移出看板」按钮：挂入 .agy-row-actions 并抄原生按钮 class，点击触发回调且不冒泡导航
    const hoverActionCheck = await evaluate(`(() => {
      const triggered = [];
      let rowClicks = 0;
      const row1 = document.getElementById('row1');
      row1.addEventListener('click', () => { rowClicks += 1; });
      threads.setRowAction({
        state: (tid) => tid === "${id}" ? { active: true, title: "移出任务看板", label: "移出任务看板" } : { active: false, title: "加入任务看板", label: "加入任务看板" },
        onTrigger: (payload) => triggered.push(payload)
      });
      row1.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      const btn = row1.querySelector('[data-agent-companion-row-action]');
      const inActions = btn?.parentElement?.classList.contains('agy-row-actions') ?? false;
      const cls = btn?.className ?? '';
      const active = btn?.dataset.active ?? '';
      btn?.click();
      row1.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body }));
      const removedAfterLeave = !document.querySelector('[data-agent-companion-row-action]');
      threads.setRowAction(null);
      return { inActions, cls, active, triggered, rowClicks, removedAfterLeave };
    })()`);
    assert.equal(hoverActionCheck.inActions, true, "悬停按钮挂入原生 .agy-row-actions");
    assert.equal(hoverActionCheck.cls, "agy-btn h-6 w-6", "悬停按钮样式对齐原生动作按钮");
    assert.equal(hoverActionCheck.active, "true");
    assert.deepEqual(hoverActionCheck.triggered, [{ id, title: "Pi", projectId: null }]);
    assert.equal(hoverActionCheck.rowClicks, 0, "点加入看板按钮不触发打开会话");
    assert.equal(hoverActionCheck.removedAfterLeave, true, "移出条目后清理悬停按钮");
    await evaluate(`document.getElementById('row1').outerHTML = '<div id="row1b" data-cascade-id="${id}">Pi</div>'`);
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.equal(await evaluate("document.getElementById('row1b').getAttribute('data-agent-companion-task')"), "2", "重绘后补回");
    await evaluate(`threads.setMarks([{ id: "${other}", color: 0 }])`);
    assert.equal(await evaluate("document.getElementById('row1b').hasAttribute('data-agent-companion-task')"), false, "整体替换上一次的标记");
    assert.equal(await evaluate("document.getElementById('row2').getAttribute('data-agent-companion-task')"), "0");
    await evaluate(`document.getElementById('pane').remove(); document.getElementById('side').innerHTML = '<div id="row3"><a href="/c/${third}"></a>无自动化属性</div><div id="big" style="height:300px"><a href="/c/${other}"></a></div>'`);
    await evaluate(`threads.setMarks([{ id: "${third}", color: 4 }])`);
    assert.equal(await evaluate("document.getElementById('row3').getAttribute('data-agent-companion-task')"), "4", "退到链接所在条目");
    await evaluate(`threads.setMarks([{ id: "${third}", color: 4 }, { id: "${other}", color: 1 }])`);
    assert.equal(await evaluate("document.getElementById('big').hasAttribute('data-agent-companion-task')"), false, "不像一行条目的不标");

    // 统一面板外框（CardShell data-surface="unified"）：无 moveBefore 重排 + 隐藏 slot + 设置开关 + 空态无残留细线
    const unifiedCheck = await evaluate(`(async () => {
      const { createCardShell } = await import('/src/renderer/shell/card-shell.mjs');
      const { createSettingsPanel } = await import('/src/renderer/shell/settings-panel.mjs');
      const shell = createCardShell({ document, hostId: 'unified-probe' });
      shell.host.dataset.surface = 'unified';
      shell.host.style.setProperty('--cc-card-border', 'rgb(200, 200, 200)');
      document.body.append(shell.host);
      const outer = shell.root.querySelector('.shell');
      // 初始空态（platform-bar 隐藏且无可见 slot）：不绘制多余外框细线。
      const emptyShadow = getComputedStyle(outer).boxShadow;
      const m = (id) => ({ id, title: id, layout: { height: 'content', minHeight: 40, scroll: 'outer' } });
      const a = shell.add(m('a'), () => {});
      const b = shell.add(m('b'), () => {});
      const c = shell.add(m('c'), () => {});
      b.outer.hidden = true;
      // 模拟不支持 moveBefore 的旧 Chromium：只改 CSS order，仍需每张可见卡片自带 1px border-top。
      const stack = shell.root.querySelector('.stack');
      Object.defineProperty(stack, 'moveBefore', { value: undefined, configurable: true });
      shell.reorder(['c', 'b', 'a']);
      const noBarMarginTop = getComputedStyle(stack).marginTop;
      const cTopBorder = getComputedStyle(c.outer).borderTopWidth;
      const aTopBorder = getComputedStyle(a.outer).borderTopWidth;
      const aBottomBorder = getComputedStyle(a.outer).borderBottomWidth;
      // 打开顶栏后，每个可见区块由自身 border-top 分隔，无底边双线。
      shell.configureSettings({ createSettingsPanel, call: async () => ({}), connection: { subscribe: () => () => {} }, cardSettings: [] });
      const bar = shell.root.querySelector('.platform-bar');
      const settingsEl = shell.root.getElementById('companion-settings');
      const barBottomBorder = getComputedStyle(bar).borderBottomWidth;
      const withBarMarginTop = getComputedStyle(stack).marginTop;
      settingsEl.hidden = false;
      const settingsTopBorder = getComputedStyle(settingsEl).borderTopWidth;
      const settingsBottomBorder = getComputedStyle(settingsEl).borderBottomWidth;
      shell.dispose();
      return { emptyShadow, noBarMarginTop, cTopBorder, aTopBorder, aBottomBorder, barBottomBorder, withBarMarginTop, settingsTopBorder, settingsBottomBorder };
    })()`);
    assert.deepEqual(unifiedCheck, {
      emptyShadow: "none",
      noBarMarginTop: "-1px",
      cTopBorder: "1px",
      aTopBorder: "1px",
      aBottomBorder: "0px",
      barBottomBorder: "0px",
      withBarMarginTop: "0px",
      settingsTopBorder: "1px",
      settingsBottomBorder: "0px"
    }, "统一面板在重排、隐藏、设置开合与空态下分隔线均应干净无双线");

    // 宿主模态弹窗（如 Confirm Undo）出现时：
    // 1) 普通 body 级 z-50 遮罩：rail 退到遮罩之下，原生遮罩直接盖住卡片，不启用兜底蒙层；
    await evaluate(`(() => {
      adapter.setOpen(true);
      const overlay = document.createElement('div');
      overlay.id = 'mock-host-modal';
      overlay.style.cssText = 'position:fixed;inset:0;z-index:50;background:rgba(0,0,0,.4);display:grid;place-items:center';
      overlay.innerHTML = '<div role="dialog" style="width:420px;height:180px;background:#fff;border-radius:16px">Confirm Undo</div>';
      document.body.append(overlay);
    })()`);
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.deepEqual(await evaluate("({ yielded: adapter.getDiagnostics().modalYielded, fallback: adapter.getDiagnostics().modalScrimFallback, attr: host.dataset.modalYielded })"),
      { yielded: true, fallback: false, attr: "true" }, "普通 z-50 弹窗应直接由原生遮罩覆盖并标出 modalYielded");
    const modalLayerState = await evaluate(`(() => {
      const rail = document.getElementById('agent-companion-rail');
      const backdrop = document.getElementById('agent-companion-rail-backdrop');
      return {
        railZ: Number(getComputedStyle(rail).zIndex),
        backdropZ: Number(getComputedStyle(backdrop).zIndex)
      };
    })()`);
    assert.ok(modalLayerState.railZ > 0 && modalLayerState.railZ < 50, `模态弹窗期间 rail 应退到遮罩之下：${JSON.stringify(modalLayerState)}`);
    assert.ok(modalLayerState.backdropZ < modalLayerState.railZ, `背板应仍在 rail 下方：${JSON.stringify(modalLayerState)}`);
    await evaluate("document.getElementById('mock-host-modal')?.remove()");
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.equal(await evaluate("adapter.getDiagnostics().modalYielded"), false, "模态弹窗关闭后应恢复层级");
    assert.equal(await evaluate("host.dataset.modalYielded ?? null"), null, "模态弹窗关闭后应撤掉 modalYielded 标记");
    assert.equal(await evaluate("getComputedStyle(document.getElementById('agent-companion-rail')).zIndex"), "2147483646", "恢复到顶层 z-index");

    // 1b) 模态框出现在对话区内部（Stage 2 CR P1-14）：不是正文流式输出，不能落进低频兜底；入口稳定时也要立即让位。
    await evaluate(`document.body.insertAdjacentHTML('beforeend', '<main id="modal-pane" data-cascade-id="5f13e99e-f461-4309-9796-ce99e2b141ef" style="position:fixed;left:0;top:40px;width:900px;height:500px">对话</main>')`);
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 300))))");
    const inPaneModal = await evaluate(`new Promise((resolve) => {
      const pane = document.getElementById('modal-pane');
      const overlay = document.createElement('div');
      overlay.id = 'mock-pane-modal';
      overlay.style.cssText = 'position:fixed;inset:0;z-index:50;background:rgba(0,0,0,.4);display:grid;place-items:center';
      overlay.innerHTML = '<div role="dialog" aria-modal="true" style="width:420px;height:180px;background:#fff;border-radius:16px">Inside pane</div>';
      const started = performance.now();
      pane.append(overlay);
      const poll = () => {
        if (adapter.getDiagnostics().modalYielded) resolve({ yielded: true, ms: Math.round(performance.now() - started) });
        else if (performance.now() - started > 500) resolve({ yielded: false, ms: null });
        else requestAnimationFrame(poll);
      };
      requestAnimationFrame(poll);
    })`);
    assert.equal(inPaneModal.yielded, true, `对话区内部新增的模态框应在 500ms 内触发让位：${JSON.stringify(inPaneModal)}`);
    await evaluate("document.getElementById('mock-pane-modal')?.remove()");
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.equal(await evaluate("adapter.getDiagnostics().modalYielded"), false, "对话区内的模态框关闭后恢复层级");
    await evaluate("document.getElementById('modal-pane')?.remove()");
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");

    // 2) 被 isolation:isolate 根容器隔离的模态遮罩：实测原生遮罩盖不到 rail 时自动启用圆角兜底蒙层并透传点击，连跑多帧不闪烁
    await evaluate(`(() => {
      const isolated = document.createElement('div');
      isolated.id = 'mock-isolated-root';
      isolated.style.cssText = 'position:relative;isolation:isolate';
      const overlay = document.createElement('div');
      overlay.style.cssText = 'position:fixed;inset:0;z-index:50;background:rgba(0,0,0,.25);display:grid;place-items:center';
      overlay.innerHTML = '<div role="dialog" style="width:420px;height:180px;background:#fff;border-radius:16px">Confirm Undo</div>';
      isolated.append(overlay);
      document.body.append(isolated);
    })()`);
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    // 触发一次外部 DOM 变动确认下一帧兜底蒙层不会闪烁消失
    await evaluate("document.body.dataset.tick = '1'");
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.deepEqual(await evaluate(`({
      yielded: adapter.getDiagnostics().modalYielded,
      fallback: adapter.getDiagnostics().modalScrimFallback,
      scrimAttr: host.dataset.modalScrim,
      scrimColor: host.style.getPropertyValue('--cc-modal-scrim'),
      railPointer: document.getElementById('agent-companion-rail').style.pointerEvents
    })`), {
      yielded: true,
      fallback: true,
      scrimAttr: "true",
      scrimColor: "rgba(0, 0, 0, 0.25)",
      railPointer: "none"
    }, "isolation:isolate 隔离的弹窗应稳定启用同色兜底蒙层并透传点击");
    await evaluate("document.getElementById('mock-isolated-root')?.remove(); delete document.body.dataset.tick");
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    assert.deepEqual(await evaluate(`({
      yielded: adapter.getDiagnostics().modalYielded,
      fallback: adapter.getDiagnostics().modalScrimFallback,
      scrimAttr: host.dataset.modalScrim ?? null,
      railPointer: document.getElementById('agent-companion-rail').style.pointerEvents,
      railZ: getComputedStyle(document.getElementById('agent-companion-rail')).zIndex
    })`), {
      yielded: false,
      fallback: false,
      scrimAttr: null,
      railPointer: "",
      railZ: "2147483646"
    }, "隔离弹窗关闭后应干净撤掉兜底蒙层并恢复交互与顶层层级");

    // 3) 宿主模态弹窗（含 z-50 遮罩与全屏 role="dialog"）打开时，左侧卡片定位圆点条必须同步隐藏，关闭后自动恢复
    const navModalCheck = await evaluate(`(async () => {
      adapter.setOpen(false);
      const { createCardShell } = await import('/src/renderer/shell/card-shell.mjs');
      const shell = createCardShell({ document, hostId: 'nav-modal-probe' });
      const m = (id) => ({ id, title: id, layout: { height: 'content', minHeight: 420, scroll: 'outer', collapsible: true } });
      for (const id of ['a', 'b', 'c']) {
        const slot = shell.add(m(id), () => {});
        const box = document.createElement('div');
        box.style.height = '420px';
        slot.root.append(box);
      }
      const navAdapter = createAntigravityAdapter({
        host: shell.host,
        hasCards: true,
        onVisibilityChange: ({ visible }) => shell.setVisible(visible),
        onError: (error) => errors.push(error.message)
      });
      const waitFrames = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const navHidden = () => {
        const rail = document.getElementById('agent-companion-nav')?.shadowRoot?.querySelector('.rail');
        return rail ? rail.dataset.hidden : null;
      };
      try {
        navAdapter.setOpen(true);
        await waitFrames();
        const before = { visible: shell.diagnostics().nav.visible, hidden: navHidden() };

        const overlay = document.createElement('div');
        overlay.id = 'mock-nav-modal';
        overlay.style.cssText = 'position:fixed;inset:0;z-index:50;background:rgba(0,0,0,.4);display:grid;place-items:center';
        overlay.innerHTML = '<div role="dialog" style="width:520px;height:360px;background:#fff;border-radius:16px">Settings</div>';
        document.body.append(overlay);
        await waitFrames();
        const duringOverlay = { visible: shell.diagnostics().nav.visible, hidden: navHidden(), yielded: shell.host.dataset.modalYielded ?? null };
        overlay.remove();
        await waitFrames();
        const afterOverlay = { visible: shell.diagnostics().nav.visible, hidden: navHidden(), yielded: shell.host.dataset.modalYielded ?? null };

        const fullDialog = document.createElement('div');
        fullDialog.id = 'mock-full-dialog';
        fullDialog.setAttribute('role', 'dialog');
        fullDialog.style.cssText = 'position:fixed;inset:0;z-index:50;background:#fff';
        fullDialog.textContent = 'Full Settings';
        document.body.append(fullDialog);
        await waitFrames();
        const duringFull = { visible: shell.diagnostics().nav.visible, hidden: navHidden(), yielded: shell.host.dataset.modalYielded ?? null };
        fullDialog.remove();
        await waitFrames();
        const afterFull = { visible: shell.diagnostics().nav.visible, hidden: navHidden(), yielded: shell.host.dataset.modalYielded ?? null };

        const opacityScrim = document.createElement('div');
        opacityScrim.id = 'mock-opacity-scrim';
        opacityScrim.style.cssText = 'position:fixed;inset:0;z-index:50;background:#000;opacity:0.4';
        document.body.append(opacityScrim);
        await waitFrames();
        const duringOpacity = { visible: shell.diagnostics().nav.visible, hidden: navHidden(), yielded: shell.host.dataset.modalYielded ?? null };
        opacityScrim.remove();
        await waitFrames();
        const afterOpacity = { visible: shell.diagnostics().nav.visible, hidden: navHidden(), yielded: shell.host.dataset.modalYielded ?? null };

        return { before, duringOverlay, afterOverlay, duringFull, afterFull, duringOpacity, afterOpacity };
      } finally {
        navAdapter.dispose();
        shell.dispose();
      }
    })()`);
    assert.deepEqual(navModalCheck, {
      before: { visible: true, hidden: "false" },
      duringOverlay: { visible: false, hidden: "true", yielded: "true" },
      afterOverlay: { visible: true, hidden: "false", yielded: null },
      duringFull: { visible: false, hidden: "true", yielded: "true" },
      afterFull: { visible: true, hidden: "false", yielded: null },
      duringOpacity: { visible: false, hidden: "true", yielded: "true" },
      afterOpacity: { visible: true, hidden: "false", yielded: null }
    }, "Antigravity 打开宿主弹窗/全屏设置 dialog/opacity 遮罩时圆点定位条必须隐藏，关闭后自动恢复");

    // dispose 清理干净
    await evaluate("adapter.dispose(); threads.dispose(); unsubscribe()");
    assert.equal(await evaluate("document.querySelectorAll('[data-agent-companion-task]').length + (document.getElementById('agent-companion-thread-marks') ? 1 : 0)"), 0, "撤掉标记与样式");
    assert.equal(await evaluate("!!document.getElementById('agent-companion-rail') || !!document.getElementById('agent-companion-entry') || !!document.getElementById('agent-companion-rail-dock-style') || !!document.getElementById('agent-companion-rail-dock-probe') || document.querySelectorAll('[data-agent-companion-entry], [data-companion-dock]').length > 0"), false);
    assert.equal(await evaluate("host.isConnected"), false);
    assert.deepEqual(await evaluate("errors"), []);
    console.log("antigravity adapter smoke ok");
  } finally {
    server.close();
  }
} finally {
  connection?.close();
  chrome.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 200));
  await rm(profile, { recursive: true, force: true });
}
