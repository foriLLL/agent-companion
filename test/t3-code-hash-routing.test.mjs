import assert from "node:assert/strict";
import test from "node:test";
import { createT3CodeThreads } from "../src/adapters/t3-code/renderer-threads.mjs";

// T3 Code 现在是 TanStack hash history：当前会话在 `#/<env>/<thread>`，pathname 里的 `/threads/<env>/<thread>`
// 是启动时留下的旧会话、不再变化。这里用一个最小的假宿主复现真机行为：设置 hash → 宿主路由把对应侧栏行标成
// aria-current="page" 并改标题；点击侧栏行 → 宿主自己 pushState 一个新 hash。

const ENV = "31b7652d-77af-4cfb-a2f7-86e17db7c7f9";
const MAIN = "b2a2c50a-e124-43ba-a5cd-22280a48747a";
const OTHER = "5b378990-004e-4861-b749-f693a0713d0b";
const STALE = "2f1d7b88-6de2-4a07-aa41-ab2c5c247cb7";
const COLON = "thread:delegated-task:command%3Amcp%3Ac9c19633";

class FakeNode {
  constructor(tag, attrs = {}, children = [], text = "") {
    this.tagName = tag.toUpperCase();
    this.attrs = new Map(Object.entries(attrs));
    this.children = children;
    this.parentElement = null;
    this.text = text;
    this.clicks = 0;
    this.onClick = null;
    this.nodeType = 1;
    this.isConnected = true;
    for (const child of children) child.parentElement = this;
  }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
  hasAttribute(name) { return this.attrs.has(name); }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  removeAttribute(name) { this.attrs.delete(name); }
  get textContent() { return this.text + this.children.map((child) => child.textContent).join(""); }
  closest(selector) {
    for (let node = this; node; node = node.parentElement) {
      if (selector === "li[data-thread-item]" && node.tagName === "LI" && node.hasAttribute("data-thread-item")) return node;
      if (selector === "[data-project-id]" && node.hasAttribute("data-project-id")) return node;
    }
    return null;
  }
  querySelector(selector) {
    for (const child of this.children) {
      if (selector === "[data-sidebar-row]" && child.hasAttribute("data-sidebar-row")) return child;
      if (selector.includes("truncate") && String(child.getAttribute("class") ?? "").includes("truncate")) return child;
      const deep = child.querySelector(selector);
      if (deep) return deep;
    }
    return null;
  }
  querySelectorAll() { return []; }
  click() { this.clicks += 1; this.onClick?.(); }
  get offsetWidth() { return 0; }
}

/**
 * 假 T3 宿主。
 * - routerResponds=false：hash 变了但宿主路由没响应（侧栏当前行不动），用来验证兜底点击侧栏行；
 * - hashThrows=true：设置 location.hash 直接抛错。
 */
function createHost({ pathname = `/threads/${ENV}/${STALE}`, hash = `#/${ENV}/${MAIN}`, routerResponds = true, hashThrows = false, tsrRouter } = {}) {
  const listeners = new Map();
  const pushed = [];
  const hashSets = [];
  const rows = new Map();
  let currentHash = hash;

  const win = {
    location: {
      pathname,
      get hash() { return currentHash; },
      set hash(value) {
        if (hashThrows) throw new Error("hash 不可写");
        hashSets.push(value);
        currentHash = value.startsWith("#") ? value : `#${value}`;
        // 浏览器设置 hash 会同步改 URL，然后派发 popstate / hashchange；宿主路由异步渲染。
        emit("popstate");
        emit("hashchange");
        if (routerResponds) setTimeout(() => route(), 5);
      }
    },
    history: {
      state: { __TSR_index: 3 },
      pushState(state, _title, url) { pushed.push(url); this.state = state; }
    },
    PopStateEvent: class extends Event {},
    dispatchEvent() {},
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    getComputedStyle: () => ({ paddingLeft: "18px" }),
    __TSR_ROUTER__: tsrRouter
  };

  function emit(type) { for (const fn of [...(listeners.get(type) ?? [])]) fn(new Event(type)); }

  // 宿主路由：按 hash 里的会话把对应侧栏行标为当前行并改标题。
  function route() {
    const match = /^#\/([^/?#]+)\/([^/?#]+)/.exec(currentHash);
    const key = match ? `${decodeURIComponent(match[1])}:${decodeURIComponent(match[2])}` : null;
    for (const [rowKey, { row, title }] of rows) {
      if (rowKey === key) {
        row.setAttribute("aria-current", "page");
        doc.title = `projects / ${title}`;
      } else {
        row.removeAttribute("aria-current");
      }
    }
  }

  function addRow(threadId, title, envId = ENV) {
    const key = `${envId}:${threadId}`;
    const row = new FakeNode("div", { role: "button", "data-sidebar-row": key }, [new FakeNode("span", { class: "truncate" }, [], title)]);
    const li = new FakeNode("li", { "data-thread-item": key }, [row]);
    // 侧栏点击：宿主自己 pushState(pathname + 新 hash)，不派发 popstate，然后路由渲染。
    row.onClick = () => {
      currentHash = `#/${encodeURIComponent(envId)}/${encodeURIComponent(threadId)}`;
      pushed.push(`host-click:${currentHash}`);
      route();
    };
    rows.set(key, { row, li, title });
    return row;
  }

  const doc = {
    defaultView: win,
    title: "projects / 主会话",
    head: { append() {} },
    documentElement: { append() {} },
    createElement: (tag) => new FakeNode(tag),
    getElementById: () => null,
    querySelector(selector) {
      if (selector.includes('aria-current="page"')) {
        for (const { row } of rows.values()) if (row.getAttribute("aria-current") === "page") return row;
      }
      return null;
    },
    querySelectorAll(selector) {
      if (selector === "li[data-thread-item]") return [...rows.values()].map((entry) => entry.li);
      return [];
    }
  };

  return { win, doc, pushed, hashSets, addRow, route, emit, rows, get hash() { return currentHash; } };
}

test("hash 路由：current() 以 hash 里的会话为准，pathname 里的过期会话不参与判断", () => {
  const host = createHost();
  host.addRow(MAIN, "主会话");
  host.addRow(OTHER, "Ping");
  host.addRow(STALE, "New chat");
  host.route();
  const threads = createT3CodeThreads({ document: host.doc });

  const current = threads.current();
  assert.equal(current.id, `${ENV}:${MAIN}`, "pathname 是 /threads/<env>/<stale>，但当前会话在 hash 里");
  assert.equal(current.title, "主会话");
  assert.equal(threads.has(`${ENV}:${MAIN}`), true);
  threads.dispose();
});

test("hash 路由：侧栏行没渲染时仍从 hash 识别当前会话，标题只认属于当前 hash 的 document.title", () => {
  const host = createHost({ hash: `#/${ENV}/${encodeURIComponent(COLON)}#assistant-citation=abc` });
  const threads = createT3CodeThreads({ document: host.doc });
  assert.equal(threads.current().id, `${ENV}:${COLON}`, "会话 id 自身含 `:`、`%`，且 hash 后面还带页内锚点");
  assert.equal(threads.current().title, "projects / 主会话");
  assert.equal(threads.has(`${ENV}:${COLON}`), true);
  assert.equal(threads.title(`${ENV}:${COLON}`), "projects / 主会话");

  // hash 换了、标题还没跟上：旧标题不能算到新会话头上。
  host.win.location.hash = `#/${ENV}/${OTHER}`;
  assert.equal(threads.current().id, `${ENV}:${OTHER}`);
  assert.equal(threads.current().title, null);
  host.doc.title = "projects / Ping";
  assert.equal(threads.current().title, "projects / Ping");
  threads.dispose();
});

test("hash 路由：设置页 / 草稿 / 项目等两段式静态路由不是会话，新建会话页 `#/` 没有当前会话", () => {
  for (const hash of ["#/settings/general", "#/draft/abc-123", "#/projects/proj-1", "#/linked/a/b", "#/", "#/new"]) {
    const host = createHost({ hash });
    const threads = createT3CodeThreads({ document: host.doc });
    assert.equal(threads.current(), null, `${hash} 不应识别为会话（也不能退回 pathname 里的过期会话）`);
    threads.dispose();
  }
  // 旧形态 `#/threads/<env>/<thread>` 仍兼容。
  const host = createHost({ hash: `#/threads/${ENV}/${OTHER}` });
  const threads = createT3CodeThreads({ document: host.doc });
  assert.equal(threads.current().id, `${ENV}:${OTHER}`);
  threads.dispose();
});

test("hash 路由 reveal()：设置 `#/<env>/<thread>` 让宿主自己切换，不往 pathname pushState；切过去再切回来", async () => {
  const host = createHost();
  host.addRow(MAIN, "主会话");
  host.addRow(OTHER, "Ping");
  host.route();
  const threads = createT3CodeThreads({ document: host.doc });
  let changes = 0;
  const unsubscribe = threads.subscribe(() => { changes += 1; });

  assert.deepEqual(await threads.reveal(`${ENV}:${OTHER}`), { ok: true });
  assert.deepEqual(host.hashSets, [`#/${ENV}/${OTHER}`]);
  assert.deepEqual(host.pushed, [], "hash 路由下不伪造 TanStack state，也不点侧栏行");
  assert.equal(host.win.location.pathname, `/threads/${ENV}/${STALE}`, "pathname 保持原样");
  assert.equal(threads.current().id, `${ENV}:${OTHER}`);
  assert.equal(threads.current().title, "Ping");
  assert.ok(changes >= 1, "hashchange / popstate 触发订阅通知");

  assert.deepEqual(await threads.reveal(`${ENV}:${MAIN}`), { ok: true });
  assert.equal(host.hash, `#/${ENV}/${MAIN}`);
  assert.equal(threads.current().id, `${ENV}:${MAIN}`);
  assert.equal(threads.current().title, "主会话");

  // 已经在目标会话：不再导航。
  assert.deepEqual(await threads.reveal(`${ENV}:${MAIN}`), { ok: true });
  assert.equal(host.hashSets.length, 2);
  unsubscribe();
  threads.dispose();
});

test("hash 路由 reveal()：目标恰好是 pathname 里的过期会话时也真的导航（以 hash 为准判断是否已在目标）", async () => {
  const host = createHost();
  host.addRow(MAIN, "主会话");
  host.addRow(STALE, "New chat");
  host.route();
  const threads = createT3CodeThreads({ document: host.doc });
  assert.deepEqual(await threads.reveal(`${ENV}:${STALE}`), { ok: true });
  assert.deepEqual(host.hashSets, [`#/${ENV}/${STALE}`]);
  assert.equal(threads.current().id, `${ENV}:${STALE}`);
  threads.dispose();
});

test("hash 路由 reveal()：含 `:`、`%` 的线程 id 按 T3 链接形态编码；裸 id 用后台确认的别名环境", async () => {
  const host = createHost();
  host.addRow(MAIN, "主会话");
  host.route();
  const threads = createT3CodeThreads({ document: host.doc });
  assert.deepEqual(await threads.reveal(`${ENV}:${COLON}`), { ok: true }, "目标行没渲染：hash 已落到目标就算成功");
  assert.equal(host.hash, `#/${ENV}/${encodeURIComponent(COLON)}`);
  assert.equal(threads.current().id, `${ENV}:${COLON}`);

  assert.deepEqual(await threads.reveal(OTHER), { ok: false, reason: "missing" }, "裸 id 没有环境，不猜环境");
  assert.deepEqual(await threads.reveal(OTHER, { aliases: [`${ENV}:${OTHER}`] }), { ok: true });
  assert.equal(host.hash, `#/${ENV}/${OTHER}`);
  threads.dispose();
});

test("hash 路由 reveal()：宿主路由没响应时兜底点击目标侧栏行", async () => {
  const host = createHost({ routerResponds: false });
  host.addRow(MAIN, "主会话");
  const other = host.addRow(OTHER, "Ping");
  host.route();
  const threads = createT3CodeThreads({ document: host.doc });
  assert.deepEqual(await threads.reveal(`${ENV}:${OTHER}`), { ok: true });
  assert.equal(other.clicks, 1, "hash 设了但侧栏当前行没切过去：点击目标行");
  assert.equal(threads.current().id, `${ENV}:${OTHER}`);
  assert.equal(threads.current().title, "Ping");
  threads.dispose();
});

test("hash 路由 reveal()：设置 hash 抛错时兜底点击目标侧栏行；行也不在时报错并返回 error", async () => {
  const host = createHost({ hashThrows: true });
  host.addRow(MAIN, "主会话");
  const other = host.addRow(OTHER, "Ping");
  host.route();
  const errors = [];
  const threads = createT3CodeThreads({ document: host.doc, onError: (error) => errors.push(error.message) });
  assert.deepEqual(await threads.reveal(`${ENV}:${OTHER}`), { ok: true });
  assert.equal(other.clicks, 1);
  assert.equal(threads.current().id, `${ENV}:${OTHER}`);
  assert.deepEqual(errors, [], "兜底成功不算错误");

  assert.deepEqual(await threads.reveal(`${ENV}:${COLON}`), { ok: false, reason: "error" });
  assert.deepEqual(errors, ["hash 不可写"]);
  assert.deepEqual(host.pushed.filter((url) => !url.startsWith("host-click:")), [], "失败时也不退回 pathname pushState");
  threads.dispose();
});

test("subscribe() 监听 hashchange：只改 hash 的路由变化也会通知", () => {
  const host = createHost();
  const threads = createT3CodeThreads({ document: host.doc });
  let changes = 0;
  const unsubscribe = threads.subscribe(() => { changes += 1; });
  host.win.location.hash = `#/${ENV}/${OTHER}`;
  assert.ok(changes >= 1);
  const before = changes;
  unsubscribe();
  host.win.location.hash = `#/${ENV}/${MAIN}`;
  assert.equal(changes, before, "取消订阅后移除 hashchange / popstate 监听");
  threads.dispose();
});

test("pathname 路由（旧版 T3）兼容：没有 hash 路由时仍按 pathname 识别并用 TanStack history 导航", async () => {
  const host = createHost({ pathname: `/threads/${ENV}/${MAIN}`, hash: "" });
  host.win.history.pushState = function pushState(state, _title, url) {
    host.pushed.push(url);
    this.state = state;
    host.win.location.pathname = url;
  };
  const threads = createT3CodeThreads({ document: host.doc });
  assert.equal(threads.current().id, `${ENV}:${MAIN}`);
  assert.deepEqual(await threads.reveal(`${ENV}:${OTHER}`), { ok: true });
  assert.deepEqual(host.pushed, [`/threads/${ENV}/${OTHER}`]);
  assert.deepEqual(host.hashSets, []);
  assert.equal(threads.current().id, `${ENV}:${OTHER}`);
  threads.dispose();
});

test("hash 为空的冷启动页：宿主 TanStack history 生成 `#/` 链接时按 hash 路由导航", async () => {
  const host = createHost({ pathname: "/", hash: "", tsrRouter: { history: { createHref: (path) => `/#${path}` } } });
  host.addRow(OTHER, "Ping");
  const threads = createT3CodeThreads({ document: host.doc });
  assert.equal(threads.current(), null);
  assert.deepEqual(await threads.reveal(`${ENV}:${OTHER}`), { ok: true });
  assert.deepEqual(host.hashSets, [`#/${ENV}/${OTHER}`]);
  assert.deepEqual(host.pushed, []);
  assert.equal(threads.current().id, `${ENV}:${OTHER}`);
  threads.dispose();
});
