import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CdpConnection } from "../src/transports/cdp/connection.mjs";
import { listCdpTargets } from "../src/transports/cdp/targets.mjs";
import { reserveLoopbackPort } from "../src/launcher.mjs";
import { resolveSmokeChrome } from "./smoke-chrome-path.mjs";

// 任务看板分组视图冒烟：真实的 card-runtime + CardShell + 三个宿主的页面适配器 + 任务卡片，后台换成内存版看板。
// 独立临时 Chrome profile，不访问用户的 Codex / Antigravity / T3 Code。
//   node scripts/smoke-task-groups.mjs [--screenshot-dir <dir>]
const shotIndex = process.argv.indexOf("--screenshot-dir");
const shotDir = shotIndex > 0 ? process.argv[shotIndex + 1] : null;
const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(await readFile(join(repo, "cards/tasks/manifest.json"), "utf8"));
const server = createServer(async (request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  if (pathname === "/") {
    response.setHeader("Content-Type", "text/html;charset=utf-8");
    response.end("<!doctype html><html><body style='margin:0;font:13px -apple-system,sans-serif'><main style='height:900px'></main></body></html>");
    return;
  }
  const file = resolve(repo, `.${pathname}`);
  if (!["src", "cards", "sdk"].some((dir) => file.startsWith(join(repo, dir) + sep))) { response.writeHead(404); response.end(); return; }
  try {
    const body = await readFile(file);
    response.setHeader("Content-Type", "text/javascript");
    response.end(body);
  } catch { response.writeHead(404); response.end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}/`;
const port = await reserveLoopbackPort();
const profile = await mkdtemp(join(tmpdir(), "companion-task-groups-"));
const chrome = spawn(resolveSmokeChrome(), [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--window-size=1280,900", "--force-device-scale-factor=2",
  "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "about:blank"
], { stdio: "ignore" });
let connection;
try {
  let target;
  for (let attempt = 0; attempt < 150 && !target; attempt++) {
    try { target = (await listCdpTargets(port)).find((entry) => entry.type === "page"); } catch {}
    if (!target) await new Promise((done) => setTimeout(done, 100));
  }
  assert.ok(target?.webSocketDebuggerUrl, "独立 Chromium 必须启动");
  connection = new CdpConnection(target.webSocketDebuggerUrl);
  await connection.connect();
  const evaluate = async (expression) => {
    const result = await connection.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const waitFor = (expression, label, timeoutMs = 4000) => evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + ${timeoutMs};
    const poll = () => { if (${expression}) resolve(true); else if (Date.now() > deadline) reject(new Error(${JSON.stringify(label)})); else setTimeout(poll, 20); };
    poll();
  })`);
  const frame = () => evaluate("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))");
  const screenshot = async (name) => {
    if (!shotDir) return;
    const { data } = await connection.send("Page.captureScreenshot", { format: "png" });
    await writeFile(join(shotDir, name), Buffer.from(data, "base64"));
  };
  const pressKey = async (key, code, keyCode, text) => {
    await connection.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key, code, windowsVirtualKeyCode: keyCode, ...(text ? { text } : {}) });
    await connection.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode });
  };
  // 抽屉打开有滑入与缩放动画：位置连续几帧不变才量尺寸、点击。
  const settled = () => evaluate(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 4000;
    let last = '', same = 0;
    const tick = () => {
      const { x, y, width, height } = slot.outer.getBoundingClientRect();
      const now = [x, y, width, height].join();
      same = now === last ? same + 1 : 0;
      last = now;
      if (same >= 4) resolve(true); else if (Date.now() > deadline) reject(new Error('卡片区位置一直没有稳定')); else requestAnimationFrame(tick);
    };
    tick();
  })`);
  const clickAt = async (node) => {
    await settled();
    const point = await evaluate(`(() => { const rect = ${node}.getBoundingClientRect(); return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }; })()`);
    await connection.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
    for (const type of ["mousePressed", "mouseReleased"]) await connection.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  };

  await connection.send("Page.navigate", { url });
  await waitFor(`location.protocol === 'http:' && document.querySelector('main')`, "页面载入");
  await evaluate(`(async () => {
    const [{ createCardRuntime }, { createCardShell }, { createRpcClient }, { requireRendererHost }, card] = await Promise.all([
      import('/src/renderer/runtime/card-runtime.mjs'), import('/src/renderer/shell/card-shell.mjs'), import('/src/renderer/platform/rpc-client.mjs'),
      import('/src/adapters/renderer.mjs'), import('/cards/tasks/renderer.mjs')
    ]);
    const manifest = ${JSON.stringify(manifest)};
    globalThis.unhandled = [];
    addEventListener('unhandledrejection', (event) => unhandled.push(String(event.reason?.stack ?? event.reason)));
    const memory = () => { const data = new Map(); return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, String(value)), removeItem: (key) => data.delete(key) }; };
    globalThis.local = memory();
    globalThis.session = memory();
    const now = Date.now();
    const task = (threadId, status, extra = {}) => ({ threadId, name: threadId, suggestedName: extra.name ?? threadId, customName: null, status, hostStatus: status,
      unread: false, color: 1, group: null, pinned: false, projectId: null, updatedAt: now - 3600e3, turnAt: now - 3600e3, archivePending: false, activity: null, summary: '摘要 ' + threadId, plan: null, ...extra });
    globalThis.makeTask = task;
    // 后台：内存版看板，watch 有变化立即返回。
    let revision = 1, tasks = [], removed = null, wakes = [];
    const wake = () => { for (const done of wakes.splice(0)) done(); };
    const view = () => ({ revision, tasks: structuredClone(tasks), archivedCount: 0, sig: 'r' + revision });
    globalThis.calls = [];
    globalThis.setBoard = (next) => { tasks = next; revision += 1; wake(); };
    globalThis.patchTask = (id, patch) => setBoard(tasks.map((item) => item.threadId === id ? { ...item, ...patch } : item));
    const find = (id) => tasks.find((item) => item.threadId === id);
    const methods = {
      list: view, recent: () => ({ recent: [] }), visit: () => ({ recent: [] }), sessions: () => ({ sessions: [] }),
      watch: async ({ since, waitMs }) => { if (since === 'r' + revision) await new Promise((done) => { wakes.push(done); setTimeout(done, Math.min(waitMs, 2000)); }); return view(); },
      seen: ({ threadId }) => { find(threadId).unread = false; revision += 1; return view(); },
      rename: ({ threadId, name }) => { find(threadId).customName = name; revision += 1; return view(); },
      recolor: ({ threadId, color }) => { find(threadId).color = color; revision += 1; return view(); },
      pin: ({ threadId, pinned }) => { find(threadId).pinned = pinned; revision += 1; return view(); },
      remove: ({ threadId }) => { const index = tasks.findIndex((item) => item.threadId === threadId); removed = { task: tasks[index], index, token: 'undo' }; tasks = tasks.toSpliced(index, 1); revision += 1; return { ...view(), removed }; },
      restore: () => { tasks = tasks.toSpliced(removed.index, 0, removed.task); revision += 1; return view(); },
      resolveOpen: ({ threadId }) => ({ supported: true, threadId, aliases: [], fallback: null }),
      trace: () => ({ threadId: 'x', turns: [], sig: 't', now: Date.now() }), 'lifecycle.dispose': () => ({})
    };
    // 会话列表：行为可控的假侧栏（真实侧栏定位在 smoke-task-board / 各适配器冒烟里测）。
    globalThis.reveals = [];
    const threadsFactory = () => ({ colors: ['#5ab', '#59f', '#f95', '#f7a'], pinnable: true, current: () => null, title: () => null, has: () => true,
      reveal: async (id) => { reveals.push(id); return { ok: true }; }, subscribe: () => () => {}, setMarks() {}, setRowAction() {}, dispose() {} });
    globalThis.start = async (hostId, { locale = 'zh-CN', newSession = false } = {}) => {
      if (globalThis.runtime) await runtime.dispose();
      if (newSession) globalThis.session = memory();
      let client;
      client = createRpcClient({ binding: () => async (raw) => {
        const { id, method, params } = JSON.parse(raw);
        if (method === 'rpc.cancel') return;
        const name = method.replace(/^tasks\\./, '');
        calls.push(name);
        try { client.receiveRpc({ id, ok: true, result: await (methods[name] ?? (() => ({})))(params) }); }
        catch (error) { client.receiveRpc({ id, ok: false, error: { message: error.message, code: 'X' } }); }
      } });
      globalThis.runtime = createCardRuntime({
        host: requireRendererHost(hostId), manifests: [manifest], renderers: { tasks: card }, threadsFactory, rpcClient: client,
        config: { enabled: true, locale, placement: 'standalone-button', order: ['tasks'], cards: { tasks: { enabled: true, settings: {} } } },
        shellFactory: (options) => (globalThis.shell = createCardShell(options)), localStorage: local, sessionStorage: session
      });
      runtime.setOpen(true);
      // 直接给定卡片区宽度；抽屉靠右停靠，容器一起放宽才不会伸出窗口右侧。
      globalThis.slot = shell.get('tasks');
      globalThis.setWidth = (width) => {
        shell.host.style.width = width + 'px';
        shell.host.parentElement.style.setProperty('width', width + 40 + 'px', 'important');
        shell.host.parentElement.style.setProperty('max-width', 'none', 'important');
      };
    };
    globalThis.q = (selector) => slot.outer.querySelector(selector);
    globalThis.c = (selector) => slot.root.querySelector(selector);
    // 列表的可读快照：组头写成「名称 条数 [+-]」，条目写 id。
    globalThis.rows = () => [...c('ul').children].map((node) => node.dataset.section
      ? node.querySelector('.section-name').textContent + ' ' + node.querySelector('.section-count').textContent + (node.firstElementChild.getAttribute('aria-expanded') === 'true' ? '' : ' 收起')
      : node.dataset.id);
    globalThis.GROUPED = [
      task('done-1', 'idle', { name: 'BOE 功能搜索试点扩全平台', group: '等待中', plan: { source: 'tool', total: 2, completed: 2, active: null, steps: [{ text: 'a', status: 'completed' }, { text: 'b', status: 'completed' }] } }),
      task('run-1', 'running', { name: '推进生产 TCC 单 2832637175073888', group: '进行中', activity: { kind: 'tool', label: '运行 npm test' } }),
      task('misc-1', 'idle', { name: '没有分组的任务' }),
      task('ask-1', 'asking', { name: '基建检索 BOE 开关受阻', group: '待我处理', unread: true }),
      task('rel-1', 'idle', { name: '发布检查', group: '发布' }),
      task('run-2', 'running', { name: '修复 Run 1011 CR', group: '进行中', activity: { kind: 'thinking', label: '思考中' } }),
      task('urg-1', 'interrupted', { name: '紧急修复', group: 'Hotfix' })
    ];
    globalThis.PLAIN = GROUPED.map((item) => ({ ...item, group: null })).concat(task('stop-1', 'stopped'), task('gone-1', 'missing'));
  })()`);

  const FLAT = ["ask-1", "urg-1", "run-1", "run-2", "done-1", "misc-1", "rel-1"];
  const GROUPED = ["待我处理 1", "ask-1", "进行中 2", "run-1", "run-2", "等待中 1", "done-1", "Hotfix 1", "urg-1", "发布 1", "rel-1", "未分组 1", "misc-1"];
  const toggle = `q('.slot-toggle')`;
  const pressed = `${toggle}.getAttribute('aria-pressed')`;
  const collapsed = `slot.outer.dataset.collapsed === 'true'`;
  const waitRows = (expected, label) => waitFor(`JSON.stringify(rows()) === ${JSON.stringify(JSON.stringify(expected))}`, label)
    .catch(async (error) => assert.deepEqual(await evaluate("rows()"), expected, error.message));

  // ---- 悬停 Trace：分组视图下照样弹出、移开即关 ----
  // 放在最前面：点过卡片后整卡重新挂载，Chrome 138 会不再派发 pointerleave（与分组无关），后面的用例都会重新挂载。
  await evaluate(`setBoard(GROUPED); start('codex').then(() => true)`);
  await waitRows(FLAT, "载入");
  await clickAt(toggle);
  await waitRows(GROUPED, "分组");
  const hover = await evaluate(`(() => { const rect = c('.task[data-id="run-1"] .name').getBoundingClientRect(); return { x: rect.left + 20, y: rect.top + 5 }; })()`);
  await connection.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...hover });
  await waitFor(`c('.peek').matches(':popover-open') && c('.task[data-id="run-1"]').hasAttribute('data-peek')`, "悬停弹出 Trace");
  await connection.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2 });
  await waitFor(`!c('.peek').matches(':popover-open')`, "移开后关闭");

  // ---- 三端：默认平铺 → 点按钮分组（不折叠卡片）→ 记住 → 换窗口标识（宿主重启）后仍记得 ----
  for (const host of ["codex", "antigravity", "t3-code"]) {
    await evaluate(`local.data.clear(); session.data.clear(); setBoard(GROUPED); start(${JSON.stringify(host)}).then(() => true)`);
    await waitRows(FLAT, `${host} 默认平铺，顺序不变`);
    assert.equal(await evaluate(pressed), "false", `${host} 缺省未激活`);
    assert.deepEqual(await evaluate(`[${toggle}.textContent, ${toggle}.title, q('.slot-summary').textContent, q('.slot-toggle').closest('.slot-bar') === null]`),
      ["按分组", "按任务分组显示", "2 待处理 · 2 进行中", true], `${host} 按钮与摘要`);
    assert.equal(await evaluate(`${toggle}.getBoundingClientRect().right <= q('.slot-summary').getBoundingClientRect().left`), true, `${host} 按钮在摘要左侧`);
    await evaluate(`globalThis.kept = c('.task[data-id="run-1"]')`);
    await clickAt(toggle);
    await waitRows(GROUPED, `${host} 分组顺序：待我处理 → 进行中 → 等待中 → 自定义（急的在前）→ 未分组`);
    assert.deepEqual(await evaluate(`[${pressed}, ${collapsed}, c('.task[data-id="run-1"]') === kept, getComputedStyle(c('.task .group')).display]`),
      ["true", false, true, "none"], `${host} 激活、不折叠卡片、条目节点复用、行内分组标签不重复`);
    await frame();
    await screenshot(`task-groups-${host}.png`);

    // 收起一组；窗口内重新注入，再换新窗口标识，偏好都在。
    await clickAt(`c('.section[data-section="group:进行中"] .section-head')`);
    const folded = GROUPED.toSpliced(2, 3, "进行中 2 收起");
    await waitRows(folded, `${host} 收起一组`);
    await evaluate(`start(${JSON.stringify(host)}).then(() => true)`);
    await waitRows(folded, `${host} 重新注入后恢复`);
    await evaluate(`start(${JSON.stringify(host)}, { newSession: true }).then(() => true)`);
    await waitRows(folded, `${host} 宿主重启（窗口标识更换）后恢复`);
    assert.equal(await evaluate(pressed), "true", `${host} 恢复后按钮是激活态`);

    // 版式：抽屉允许的最窄 260px 到最宽 720px，中英文，展开与折叠。
    for (const locale of ["zh-CN", "en"]) {
      await evaluate(`start(${JSON.stringify(host)}, { locale: ${JSON.stringify(locale)} }).then(() => true)`);
      await waitFor(`c('.section') && ${toggle}`, `${host} ${locale} 载入`);
      for (const width of [260, 300, 332, 400, 720]) {
        await evaluate(`setWidth(${width})`);
        await settled();
        const box = await evaluate(`(() => {
          const rect = (node) => node.getBoundingClientRect();
          const head = rect(q('.slot-head')), button = rect(${toggle}), title = q('.slot-title'), summary = rect(q('.slot-summary'));
          const hit = shell.root.elementFromPoint(button.left + button.width / 2, button.top + button.height / 2);
          const mid = (value) => value.top + value.height / 2;
          const text = document.createRange(); text.selectNodeContents(q('.slot-summary'));
          return { width: head.width, inside: button.left >= head.left && summary.right <= head.right + .5, order: rect(title).right <= button.left && button.right <= summary.left + .5,
            hit: Boolean(hit && ${toggle}.contains(hit)), titleCut: title.scrollWidth - title.clientWidth, aligned: Math.abs(mid(rect(title)) - mid(button)) <= 1.5 && Math.abs(mid(rect(title)) - mid(text.getBoundingClientRect())) <= 1.5,
            height: head.height, overflow: q('.slot-head').scrollWidth - q('.slot-head').clientWidth, list: c('.board').scrollWidth - c('.board').clientWidth, tall: button.height };
        })()`);
        const where = `${host} ${locale} ${width}px ${JSON.stringify(box)}`;
        assert.ok(box.inside && box.order && box.hit, `按钮完整可点、不与标题和摘要重叠：${where}`);
        assert.ok(box.titleCut <= 0, `标题不截断：${where}`);
        assert.ok(box.aligned && box.height <= 40 && box.overflow <= 0 && box.list <= 0, `单行、对齐、不横向溢出：${where}`);
        if (width === 260 || width === 332) await screenshot(`task-groups-${host}-${locale}-${width}.png`);
      }
    }
  }

  // ---- 以下行为与宿主无关，在 T3 Code 上测一遍 ----
  await evaluate(`local.data.clear(); session.data.clear(); setBoard(GROUPED); start('t3-code').then(() => true)`);
  await waitRows(FLAT, "重置为平铺");
  // 键盘：按钮能 Tab 到，Enter / 空格切换，都不折叠卡片；切换后焦点还在按钮上。
  await evaluate(`q('.slot-bar').focus()`);
  await pressKey("Tab", "Tab", 9);
  assert.equal(await evaluate(`shell.root.activeElement === ${toggle}`), true, "从标题条 Tab 到按钮");
  await pressKey("Enter", "Enter", 13, "\r");
  await waitRows(GROUPED, "Enter 切到分组");
  await pressKey(" ", "Space", 32, " ");
  await waitRows(FLAT, "空格切回平铺，顺序与原来一致");
  assert.deepEqual(await evaluate(`[${collapsed}, shell.root.activeElement === ${toggle}, ${pressed}]`), [false, true, "false"], "不折叠、焦点保留");
  await clickAt(toggle);
  await waitRows(GROUPED, "再次分组");
  // 摘要移出标题条后仍可点它折叠；折叠后按钮隐藏、摘要还在；点标题条展开。
  await clickAt(`q('.slot-summary')`);
  assert.deepEqual(await evaluate(`[${collapsed}, ${toggle}.offsetWidth, q('.slot-summary').offsetWidth > 0]`), [true, 0, true], "点摘要折叠一次（不会连着触发两次）");
  await clickAt(`q('.slot-bar')`);
  assert.equal(await evaluate(collapsed), false, "点标题条展开");
  assert.equal(await evaluate(`shell.root.getElementById(q('.slot-bar').getAttribute('aria-describedby')).textContent`), "2 待处理 · 2 进行中", "读屏仍能读到摘要");

  // 收起有人等的组：右侧写出待处理数；键盘能操作组头，焦点不丢。
  await evaluate(`c('.section[data-section="group:待我处理"] .section-head').focus()`);
  await pressKey("Enter", "Enter", 13, "\r");
  await waitFor(`c('.section[data-section="group:待我处理"] .section-alert').textContent === '1 待处理' && !c('.task[data-id="ask-1"]')`, "收起后提示待处理数");
  assert.equal(await evaluate(`slot.root.activeElement === c('.section[data-section="group:待我处理"] .section-head')`), true, "组头焦点保留");
  await pressKey("Enter", "Enter", 13, "\r");
  await waitRows(GROUPED, "再次展开");

  // 既有操作在分组视图下照常：打开、看过后不换位、置顶、改名、换色、完成与撤销、外部改组。
  await clickAt(`c('.task[data-id="ask-1"] .main')`);
  await waitFor(`reveals.at(-1) === 'ask-1'`, "点击打开会话");
  await evaluate(`patchTask('ask-1', { unread: false })`);
  await waitFor(`!c('.task[data-id="ask-1"]').hasAttribute('data-unread')`, "已读");
  await waitRows(GROUPED, "看过不换位置");
  await evaluate(`c('.task[data-id="run-2"] [data-action=pin]').click()`);
  await waitRows(GROUPED.toSpliced(3, 2, "run-2", "run-1"), "置顶在组内靠前，组间顺序不变");
  await evaluate(`c('.task[data-id="run-2"] [data-action=pin]').click()`);
  await waitRows(GROUPED, "取消置顶");
  await evaluate(`c('.task[data-id="rel-1"] [data-action=edit]').click()`);
  await waitFor(`slot.root.activeElement?.tagName === 'INPUT'`, "改名输入框");
  await connection.send("Input.insertText", { text: "新名字" });
  await pressKey("Enter", "Enter", 13, "\r");
  await waitFor(`c('.task[data-id="rel-1"] .name')?.textContent === '新名字'`, "改名生效");
  await evaluate(`c('.task[data-id="rel-1"] [data-action=color]').click()`);
  await evaluate(`c('.palette button:nth-child(3)').click()`);
  await waitFor(`c('.task[data-id="rel-1"]')?.style.getPropertyValue('--task') === '#f95'`, "换色生效");
  // 正在选颜色时用键盘收起这一组：色板状态要清掉，再展开是普通条目。
  await evaluate(`c('.task[data-id="rel-1"] [data-action=color]').click(); c('.section[data-section="group:发布"] .section-head').click(); c('.section[data-section="group:发布"] .section-head').click()`);
  assert.equal(await evaluate(`Boolean(c('.palette')) || !c('.task[data-id="rel-1"] .main')`), false, "收起组后不残留色板");
  await evaluate(`c('.task[data-id="run-1"] [data-action=done]').click()`);
  await waitRows(GROUPED.toSpliced(2, 2, "进行中 1"), "完成后移出，条数更新");
  await evaluate(`c('.toast button').click()`);
  await waitRows(GROUPED, "撤销后回到原组");
  await evaluate(`patchTask('misc-1', { group: '发布' })`);
  await waitRows([...GROUPED.slice(0, 9), "发布 2", "misc-1", "rel-1"], "改组后移到新组，空的未分组消失");

  // ---- 没有任何任务设分组：同一个按钮改按运行状态分 ----
  await evaluate(`setBoard(PLAIN)`);
  await waitRows(["待处理 2", "ask-1", "urg-1", "进行中 2", "run-1", "run-2", "空闲 3", "done-1", "misc-1", "rel-1", "已停止 1", "stop-1", "其他 1", "gone-1"], "按运行状态分组");
  assert.deepEqual(await evaluate(`[${toggle}.textContent, ${pressed}]`), ["按状态", "true"], "按钮写明当前是按状态分");
  await frame();
  await screenshot("task-groups-status.png");
  await evaluate(`setBoard([])`);
  await waitFor(`${toggle} === null && !c('.empty').hidden && q('.slot-bar').contains(q('.slot-summary'))`, "空看板：按钮撤下、提示照常、标题条恢复原结构");
  await evaluate(`setBoard(GROUPED)`);
  await waitRows(GROUPED, "任务回来后仍是分组视图");

  // ---- 没有平台标题条：卡片自己的 header 里有同一个按钮 ----
  await evaluate(`slot.outer.querySelector('.content').removeAttribute('data-has-slot-bar')`);
  await frame();
  assert.equal(await evaluate(`c('.group-toggle').offsetWidth > 0 && c('.group-toggle').getBoundingClientRect().right <= c('.chips').getBoundingClientRect().left`), true, "独立标题栏里按钮在摘要左侧");
  assert.equal(await evaluate(`c('.group-toggle').getAttribute('aria-pressed')`), "true");
  await screenshot("task-groups-standalone-header.png");
  await clickAt(`c('.group-toggle')`);
  await waitRows(FLAT, "独立标题栏的按钮切回平铺");

  assert.deepEqual(await evaluate(`[unhandled, runtime.getDiagnostics().errors]`), [[], []], "没有未处理的错误");
  await evaluate(`runtime.dispose().then(() => true)`);
  console.log("Task groups smoke passed: 3 hosts × 2 locales × 5 widths, persistence, keyboard, status fallback, standalone header");
} finally {
  connection?.close();
  chrome.kill("SIGTERM");
  server.close();
  await new Promise((done) => { chrome.once("exit", done); setTimeout(done, 2000).unref(); });
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
