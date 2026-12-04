// 客户端组件的渲染测试：宿主模块换成 tests/helpers/mocks 里的替身（SidebarRow 与 Paseo 0.18.2 一样
// 在侧栏条目上下文之外抛错），用 react-test-renderer 真正渲染组件树。
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

register("./helpers/tsx-hooks.mjs", import.meta.url);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const React = await import("react");
const { act, create } = await import("react-test-renderer");
const { TasksView } = await import("../client/tasks-view.tsx");
const { MediaPanel } = await import("../client/media-panel.tsx");
const { WorkspaceBadge } = await import("../client/badges.tsx");
const { JumpScreen } = await import("../client/jump-screen.tsx");
const { SettingsScreen } = await import("../client/settings-screen.tsx");
const { HeaderButtonRegistry, syncHeaderButtons } = await import("../client/header-buttons.ts");
const { PIN_KEY, HANDLED_KEY } = await import("../client/tasks-model.ts");
const { DEFAULT_SETTINGS } = await import("../shared/contracts.ts");
const { CompanionPanel, MEDIA_HEIGHTS, DEFAULT_TAB_STATE } = await import("../client/companion-panel.tsx");
const { COMPANION_PANEL_ID } = await import("../client/header-buttons.ts");
const { default: contributeClient } = await import("../index.client.tsx");
const { COMPANION_ICON } = await import("../shared/brand-icon.ts");
const { findSvgIconProblem } = await import("@getpaseo/plugin");
const MediaPanelComponent = MediaPanel;

const theme = { colors: new Proxy({}, { get: (_target, key) => `#${String(key)}` }) };
const layout = { compact: false, platform: "web" };

function agentRef(hostId, id) {
  return Object.freeze({ kind: "agent", key: JSON.stringify([hostId, id]), hostId, id });
}

function agent(hostId, id, overrides = {}) {
  return {
    id,
    hostId,
    ref: agentRef(hostId, id),
    title: `Agent ${id}`,
    workspace: "w1",
    workspaceId: "w1",
    status: "idle",
    requiresAttention: false,
    attentionReason: null,
    background: false,
    lastActivityAt: "2026-12-01T00:00:00.000Z",
    metadata: {},
    ...overrides,
  };
}

function setup(overrides = {}) {
  const rpcCalls = [];
  const rpcs = new Map();
  const subscriptions = [];
  const metadata = [];
  const state = {
    locale: "zh-CN",
    settings: { status: "ready", values: { ...DEFAULT_SETTINGS }, saving: false, revision: 1, save: async () => {} },
    agents: [],
    workspaces: { w1: { id: "w1", title: "Workspace 1", indicator: "done" } },
    mounts: [],
    agentQueries: [],
    toast: { error: (message) => rpcCalls.push(["toast", message]) },
    usage: { fetchedAt: new Date().toISOString(), dataAt: null, providers: [], paseo: "empty", codex: "unavailable" },
    paseo: { agents: { ref: (ref) => ({ setMetadata: async (patch) => metadata.push([ref.key, patch]) }) } },
    rpc(name) {
      // 与宿主的 useRpc 一样：同一个契约返回稳定的函数。
      if (!rpcs.has(name)) {
        rpcs.set(name, async (input) => {
          rpcCalls.push([name, input]);
          if (name === "media.release") return { released: true };
          if (name === "companion.usage") return typeof state.usage === "function" ? state.usage(input) : state.usage;
          if (name === "companion.status") return { coreVersion: "x", coreError: null, ffmpegPath: null, hongguoRuntime: null, activeSessions: 0 };
          return { ok: true, result: null };
        });
      }
      return rpcs.get(name);
    },
    subscribe(name, input, onEvent) {
      subscriptions.push({ name, input, onEvent });
      return { status: "open" };
    },
    ...overrides,
  };
  globalThis.__PASEO__ = state;
  globalThis.__RN_OS__ = "web";
  return { state, rpcCalls, subscriptions, metadata };
}

function sidebarProps(extra = {}) {
  const opened = [];
  return {
    opened,
    props: {
      theme,
      layout,
      active: { workspace: null, agent: null },
      navigation: { openAgent: (ref) => opened.push(ref), openWorkspace() {}, openTerminal() {}, openProject() {} },
      dismiss() {},
      ...extra,
    },
  };
}

function render(element) {
  let renderer;
  act(() => {
    renderer = create(element);
  });
  return renderer;
}

function pressByLabel(renderer, label) {
  const target = renderer.root.find((node) => node.type === "Pressable" && node.props.accessibilityLabel === label);
  act(() => target.props.onPress());
}

function texts(renderer) {
  return renderer.root.findAll((node) => node.type === "Text").map((node) => [].concat(node.props.children).join(""));
}

/** 额度窗口的剩余百分比：格子里显示「25%」，完整说法「剩余 25%」放在无障碍标签上。 */
function a11yLabels(renderer) {
  return renderer.root.findAll((node) => node.type === "Text" && typeof node.props.accessibilityLabel === "string").map((node) => node.props.accessibilityLabel);
}

test("P0-01 回归：任务视图有 Agent 时正常渲染（不使用要求侧栏条目上下文的 SidebarRow）", () => {
  const { state, metadata } = setup();
  state.agents = [
    agent("h1", "a1", { requiresAttention: true, attentionReason: "permission", title: "Fix bug" }),
    agent("h1", "a2", { status: "error", title: "Broken build" }),
  ];
  const { props, opened } = sidebarProps({ active: { workspace: null, agent: agentRef("h1", "a2") } });
  const renderer = render(React.createElement(TasksView, props));
  const shown = texts(renderer);
  assert.ok(shown.includes("Fix bug"), "待处理 Agent 出现在列表里");
  assert.ok(shown.includes("Broken build"), "失败 Agent 出现在列表里");
  assert.ok(shown.includes("Workspace 1"), "显示所在工作区");

  // 整行点击打开 Agent；置顶、已处理是独立的点击区域。
  pressByLabel(renderer, "Fix bug · Workspace 1");
  assert.deepEqual(opened, [agentRef("h1", "a1")]);
  const pins = renderer.root.findAll((node) => node.type === "Pressable" && node.props.accessibilityLabel === "tasks.pin");
  assert.equal(pins.length, 2);
  act(() => pins[0].props.onPress());
  pressByLabel(renderer, "tasks.handled");
  assert.equal(opened.length, 1, "按钮不会触发整行的打开");
  assert.equal(metadata.length, 2);
  assert.equal(metadata[0][0], agentRef("h1", "a1").key);
  assert.equal(typeof metadata[0][1][PIN_KEY], "string");
  assert.equal(metadata[1][0], agentRef("h1", "a2").key);
  assert.equal(typeof metadata[1][1][HANDLED_KEY], "string");
  const activeRow = renderer.root.find((node) => node.type === "Pressable" && node.props.accessibilityState?.selected === true);
  assert.equal(activeRow.props.accessibilityLabel, "Broken build · Workspace 1");
});

test("渲染替身与宿主一致：SidebarRow 在侧栏条目之外抛错", async () => {
  setup();
  const { SidebarRow } = await import("@getpaseo/plugin/client/ui");
  const previous = console.error;
  console.error = () => {};
  try {
    assert.throws(() => render(React.createElement(SidebarRow, { id: "x", label: "x" })), /must render inside a sidebar item/);
  } finally {
    console.error = previous;
  }
});

function mediaPanel(extra = {}) {
  const opened = [];
  return {
    opened,
    element: () =>
      React.createElement(MediaPanel, {
        theme,
        layout,
        host: { id: "h1", label: "Local" },
        cardId: "emby",
        navigation: { openAgent: (input) => opened.push(input), openWorkspace() {} },
        ...extra,
      }),
  };
}

function lastSession(subscriptions) {
  return subscriptions.filter((item) => item.name === "media.session").at(-1);
}

test("P1-02 / R2-P1-06 回归：切换语言不销毁卡片与播放、不释放后台会话；同一 session 重连不重挂，新 session 重挂", () => {
  const { state, rpcCalls, subscriptions } = setup();
  const panel = mediaPanel();
  const renderer = render(panel.element());
  assert.equal(state.mounts.length, 0, "ready 之前不挂载");
  act(() => lastSession(subscriptions).onEvent({ type: "ready", session: "s1" }));
  assert.equal(state.mounts.length, 1);
  const targetId = lastSession(subscriptions).input.targetId;

  // 宽限期内断线重连：同一个 session，不重挂。
  act(() => lastSession(subscriptions).onEvent({ type: "ready", session: "s1" }));
  assert.equal(state.mounts.length, 1);

  // 播放中切换语言：卡片（以及它的播放器）原样保留，不发任何媒体 RPC，订阅的 targetId 不变。
  state.playing = true;
  const before = rpcCalls.filter(([name]) => name.startsWith("media.")).length;
  state.locale = "en";
  act(() => renderer.update(panel.element()));
  assert.equal(state.mounts.length, 1, "没有重建卡片");
  assert.equal(state.mounts[0].disposed, false, "正在进行的播放没有被销毁");
  assert.equal(rpcCalls.filter(([name]) => name.startsWith("media.")).length, before, "没有 release，也不需要 stop");
  assert.equal(lastSession(subscriptions).input.targetId, targetId);

  // 过了宽限期才重连：后台已回收旧会话、换了新 session，卡片按新语言重挂。
  act(() => lastSession(subscriptions).onEvent({ type: "ready", session: "s2" }));
  assert.equal(state.mounts.length, 2);
  assert.equal(state.mounts[0].disposed, true);
  assert.equal(state.mounts[1].options.locale, "en");
  assert.equal(rpcCalls.filter(([name]) => name === "media.release").length, 0);

  // 面板卸载：释放一次。
  act(() => renderer.unmount());
  assert.deepEqual(
    rpcCalls.filter(([name]) => name === "media.release"),
    [["media.release", { card: "emby", targetId }]],
  );
  assert.equal(state.mounts[1].disposed, true);
});

test("P1-06：卡片 transport 带 requestId 调用，取消走 media.cancel", async () => {
  const { state, rpcCalls, subscriptions } = setup();
  render(mediaPanel().element());
  act(() => lastSession(subscriptions).onEvent({ type: "ready", session: "s1" }));
  const { transport } = state.mounts[0].options;
  await transport.call("home.get", {}, "req-1");
  await transport.cancel("req-1");
  const targetId = lastSession(subscriptions).input.targetId;
  assert.deepEqual(rpcCalls.filter(([name]) => name.startsWith("media.")), [
    ["media.call", { card: "emby", targetId, operation: "home.get", params: {}, requestId: "req-1" }],
    ["media.cancel", { card: "emby", targetId, requestId: "req-1" }],
  ]);
});

test("P2-05：没有 agentId 的提醒（测试提醒）不显示「去处理」，真实 Agent 的提醒跳到本 host", () => {
  const { state, subscriptions } = setup();
  const panel = mediaPanel();
  const renderer = render(panel.element());
  act(() => lastSession(subscriptions).onEvent({ type: "ready", session: "s1" }));
  // 替身的 isPlaying 读 state.playing：提醒只在有媒体播放时出现。
  state.playing = true;
  const event = { id: "e1", kind: "permission", agentId: null, workspaceId: null, title: "T", body: "B", pause: false, at: "x" };
  act(() => lastSession(subscriptions).onEvent({ type: "attention", event }));
  assert.ok(texts(renderer).includes("T"));
  assert.equal(renderer.root.findAll((node) => node.type === "Pressable" && node.props.accessibilityLabel === "media.goHandle").length, 0);
  act(() => lastSession(subscriptions).onEvent({ type: "attention", event: { ...event, id: "e2", agentId: "a9" } }));
  pressByLabel(renderer, "media.goHandle");
  assert.deepEqual(panel.opened, [{ agentId: "a9", serverId: "h1", focusHost: true }]);
});

test("P1-09 回归：工作区徽标只统计本 host 的 Agent", () => {
  const { state } = setup();
  state.agents = [agent("h2", "x1", { requiresAttention: true, attentionReason: "permission" })];
  const renderer = render(React.createElement(WorkspaceBadge, { theme, layout, host: { id: "h1", label: "A" }, workspaceId: "w1" }));
  assert.equal(renderer.root.findAll((node) => node.type === "WorkspaceRowBadge").length, 0, "另一台 host 上同 id 工作区的审批不算");
  state.agents.push(agent("h1", "y1", { requiresAttention: true, attentionReason: "permission" }));
  act(() => renderer.update(React.createElement(WorkspaceBadge, { theme, layout, host: { id: "h1", label: "A" }, workspaceId: "w1" })));
  const badges = renderer.root.findAll((node) => node.type === "WorkspaceRowBadge");
  assert.deepEqual(badges.map((node) => node.props.label), ["badge.permission"]);
});

function jumpScreen(hostId, nonce, opened) {
  return React.createElement(JumpScreen, {
    theme,
    layout,
    host: { id: hostId, label: hostId },
    params: { nonce },
    navigation: { openAgent: (input) => opened.push(input), openWorkspace() {} },
  });
}

test("P1-09 / P2-03 回归：跳转只在本 host 的待处理 Agent 里轮转，并带上 serverId；任务关闭时不跳", () => {
  const { state } = setup();
  state.agents = [
    agent("h2", "same", { requiresAttention: true, attentionReason: "permission", lastActivityAt: "2026-12-02T00:00:00.000Z" }),
    agent("h1", "same", { requiresAttention: true, attentionReason: "permission" }),
    agent("h1", "b", { requiresAttention: true, attentionReason: "permission", lastActivityAt: "2026-11-30T00:00:00.000Z" }),
  ];
  const opened = [];
  const renderer = render(jumpScreen("h1", "n1", opened));
  act(() => renderer.update(jumpScreen("h1", "n2", opened)));
  act(() => renderer.update(jumpScreen("h1", "n3", opened)));
  assert.deepEqual(opened, [
    { agentId: "same", serverId: "h1", focusHost: true },
    { agentId: "b", serverId: "h1", focusHost: true },
    { agentId: "same", serverId: "h1", focusHost: true },
  ]);
  act(() => renderer.unmount());

  state.settings = { ...state.settings, values: { ...DEFAULT_SETTINGS, tasks: false } };
  const disabled = [];
  const off = render(jumpScreen("h1", "n4", disabled));
  assert.deepEqual(disabled, []);
  assert.ok(texts(off).includes("media.disabled"));
  act(() => off.unmount());
});

test("P2-03 回归：首次快照为空时不消费请求，Agent 晚到后仍会跳转", () => {
  const { state } = setup();
  state.agents = [];
  const opened = [];
  const renderer = render(jumpScreen("h1", "late", opened));
  assert.deepEqual(opened, []);
  assert.ok(texts(renderer).includes("tasks.jumping"), "宽限期内显示正在跳转，而不是「没有待处理」");
  state.agents = [agent("h1", "late-agent", { requiresAttention: true, attentionReason: "permission" })];
  act(() => renderer.update(jumpScreen("h1", "late", opened)));
  assert.deepEqual(opened, [{ agentId: "late-agent", serverId: "h1", focusHost: true }]);
  act(() => renderer.unmount());
});

test("R2-P2-04：设置无效时显示单独提示且不反复设定时器；显示「暂无待处理」后晚到的 Agent 仍触发本次跳转", () => {
  const { state } = setup();
  state.agents = [];
  state.settings = { status: "invalid", error: "bad", revision: "r1", saving: false, saveError: null };
  const realSetTimeout = globalThis.setTimeout;
  const realNow = Date.now;
  let timers = 0;
  globalThis.setTimeout = (fn, ms, ...rest) => { timers += 1; return realSetTimeout(fn, ms, ...rest); };
  let now = realNow();
  Date.now = () => now;
  try {
    const opened = [];
    const invalid = render(jumpScreen("h1", "bad-settings", opened));
    assert.ok(texts(invalid).includes("tasks.settingsInvalid"), "单独的无效设置提示");
    assert.equal(timers, 0, "无效设置不进入等待，不设定时器");
    now += 10_000;
    act(() => invalid.update(jumpScreen("h1", "bad-settings", opened)));
    assert.equal(timers, 0);
    act(() => invalid.unmount());

    state.settings = { status: "ready", values: { ...DEFAULT_SETTINGS }, saving: false, revision: 1, save: async () => {} };
    const renderer = render(jumpScreen("h1", "slow", opened));
    assert.equal(timers, 1, "宽限期只设一个定时器");
    now += 4_000;
    act(() => renderer.update(jumpScreen("h1", "slow", opened)));
    assert.ok(texts(renderer).includes("tasks.nonePending"), "宽限期后先提示暂无待处理");
    assert.equal(timers, 1, "显示结论后不再设定时器");
    state.agents = [agent("h1", "slow-agent", { requiresAttention: true, attentionReason: "permission" })];
    act(() => renderer.update(jumpScreen("h1", "slow", opened)));
    assert.deepEqual(opened, [{ agentId: "slow-agent", serverId: "h1", focusHost: true }], "第 4 秒晚到的快照仍触发本次跳转");
    act(() => renderer.unmount());
  } finally {
    globalThis.setTimeout = realSetTimeout;
    Date.now = realNow;
  }
});

test("P2-02 回归：手机端设置页不显示媒体开关，也不请求会加载媒体核心的诊断", async () => {
  const { rpcCalls } = setup();
  globalThis.__RN_OS__ = "ios";
  const element = React.createElement(SettingsScreen, { theme, layout: { compact: true, platform: "ios" }, host: { id: "h1", label: "A" } });
  const renderer = render(element);
  await act(async () => {});
  const switches = renderer.root.findAll((node) => node.type === "SettingsSwitch").map((node) => node.props.label);
  assert.deepEqual(switches, ["settings.usage", "settings.tasks", "settings.planHint"], "手机上有额度与任务开关，没有媒体开关");
  assert.equal(rpcCalls.filter(([name]) => name === "companion.status").length, 0);
  act(() => renderer.unmount());

  globalThis.__RN_OS__ = "web";
  const web = render(React.createElement(SettingsScreen, { theme, layout, host: { id: "h1", label: "A" } }));
  await act(async () => {});
  assert.ok(web.root.findAll((node) => node.type === "SettingsSwitch").some((node) => node.props.label === "settings.emby"));
  assert.equal(rpcCalls.filter(([name]) => name === "companion.status").length, 1);
  act(() => web.unmount());
});

test("R2-P2-03：标题栏按钮取完所有分页，断线重连后的快照触发全量对账，期间的增量不丢", async () => {
  setup();
  const buttons = new Map();
  let workspaceHandler = null;
  let observer = null;
  const pages = new Map();
  let releasePage2 = null;
  const requests = [];
  const client = {
    addHeaderButton({ workspaceId, button }) {
      buttons.set(workspaceId, button);
      return { update: (next) => buttons.set(workspaceId, next), remove: () => buttons.delete(workspaceId) };
    },
    openPanel() {},
    paseo: {
      workspaces: {
        list: async (options) => {
          requests.push(options);
          if (options.subscribe) {
            const first = { entries: pages.get("first"), pageInfo: { nextCursor: "c2" } };
            return {
              ...first,
              subscription: {
                release: () => undefined,
                subscribe(next) {
                  observer = next;
                  next.snapshot(first);
                  return () => { observer = null; };
                },
              },
            };
          }
          if (options.page.cursor === "c2") {
            await new Promise((resolve) => { releasePage2 = resolve; });
            return { entries: pages.get("c2"), pageInfo: { nextCursor: "c3" } };
          }
          return { entries: pages.get(options.page.cursor), pageInfo: { nextCursor: null } };
        },
        subscribe: (handler) => {
          workspaceHandler = handler;
          return () => undefined;
        },
      },
    },
    subscribe() {
      return Object.assign(() => {}, { ready: Promise.resolve(), release: async () => undefined });
    },
  };
  const page = (prefix, count) => Array.from({ length: count }, (_, index) => ({ id: `${prefix}${index}` }));
  pages.set("first", page("a", 200));
  pages.set("c2", [...page("b", 199), { id: "gone-during-paging" }]);
  pages.set("c3", page("c", 3));
  const registry = new HeaderButtonRegistry(client);
  const stop = syncHeaderButtons(client, registry);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  // 翻页期间收到的增量：新建一个、删除一个还在第 2 页里的。
  workspaceHandler({ kind: "upsert", workspace: { id: "created-during-paging" } });
  workspaceHandler({ kind: "remove", id: "gone-during-paging" });
  releasePage2();
  await settle();
  await settle();
  assert.equal(buttons.size, 200 + 199 + 3 + 1, "第 2、3 页的工作区也登记了按钮");
  assert.ok(buttons.has("c2"), "最后一页登记了");
  assert.ok(buttons.has("created-during-paging"));
  assert.equal(buttons.has("gone-during-paging"), false, "翻页期间删除的不会被旧分页加回来");
  assert.deepEqual(requests.map((options) => options.page), [{ limit: 200 }, { limit: 200, cursor: "c2" }, { limit: 200, cursor: "c3" }]);

  // 断线期间：a0 被归档、a1 被删除、新建了 offline-new；重连后 SDK 下发新快照（单页）。
  pages.set("first", [...page("a", 200).filter((entry) => entry.id !== "a1").map((entry) => entry.id === "a0" ? { ...entry, archivedAt: "2026-12-01" } : entry), { id: "offline-new" }]);
  observer.snapshot({ entries: pages.get("first"), pageInfo: { nextCursor: null } });
  await settle();
  assert.equal(buttons.has("a0"), false, "离线期间归档的撤掉");
  assert.equal(buttons.has("a1"), false, "离线期间删除的撤掉");
  assert.ok(buttons.has("offline-new"), "离线期间新建的补登记");
  assert.equal(buttons.has("b5"), false, "快照里没有的旧登记撤掉");
  stop();
  registry.dispose();
});

test("P2-01 回归：标题栏伴侣按钮跟着工作区增删与设置推送同步，不依赖徽标", async () => {
  setup();
  const buttons = new Map();
  let workspaceHandler = null;
  let settingsHandler = null;
  const released = [];
  const client = {
    addHeaderButton({ workspaceId, button }) {
      buttons.set(workspaceId, button);
      return {
        update: (next) => buttons.set(workspaceId, next),
        remove: () => buttons.delete(workspaceId),
      };
    },
    openPanel() {},
    paseo: {
      workspaces: {
        list: async (options) => {
          assert.deepEqual(options, { subscribe: {}, page: { limit: 200 } });
          return { entries: [{ id: "w1" }, { id: "archived", archivedAt: "2026-01-01" }], subscription: { release: () => released.push("workspaces") } };
        },
        subscribe: (handler) => {
          workspaceHandler = handler;
          return () => released.push("updates");
        },
      },
    },
    subscribe(contract, input, onEvent) {
      assert.equal(contract.name, "companion.settings");
      settingsHandler = onEvent;
      return Object.assign(() => {}, { ready: Promise.resolve(), release: async () => released.push("settings") });
    },
  };
  const registry = new HeaderButtonRegistry(client);
  const stop = syncHeaderButtons(client, registry);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([...buttons.keys()], ["w1"], "已有工作区登记，归档的不登记");

  workspaceHandler({ kind: "upsert", workspace: { id: "w2" } });
  assert.deepEqual([...buttons.keys()].sort(), ["w1", "w2"], "新建的工作区补登记");
  workspaceHandler({ kind: "upsert", workspace: { id: "w2", archivedAt: "2026-12-01" } });
  workspaceHandler({ kind: "remove", id: "w1" });
  assert.deepEqual([...buttons.keys()], [], "归档 / 删除的工作区撤掉按钮");

  workspaceHandler({ kind: "upsert", workspace: { id: "w3" } });
  const allOff = { ...DEFAULT_SETTINGS, usage: false, tasks: false, hongguo: false, emby: false };
  settingsHandler(allOff);
  assert.equal(buttons.get("w3").visible, false, "设置推送更新可见性：四张卡片全关时隐藏");
  settingsHandler({ ...allOff, emby: true });
  assert.equal(buttons.get("w3").visible, true, "桌面 / 网页端只开 Emby 也显示");
  settingsHandler({ ...allOff, usage: true });
  assert.equal(buttons.get("w3").visible, true, "只开额度也显示");

  stop();
  registry.dispose();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(released.sort(), ["settings", "updates", "workspaces"]);
  assert.equal(buttons.size, 0);
});

// ── 伴侣侧栏（对话流右侧 Explorer 栏里的上下堆叠卡片） ──────────────────────────────


function fakeTab(initial) {
  const writes = [];
  const tab = {
    state: initial,
    writes,
    setModified() {},
    setState(next) {
      tab.state = next;
      writes.push(next);
    },
  };
  return tab;
}

function companionPanel({ tab = fakeTab(undefined), os = "web", ...extra } = {}) {
  const opened = [];
  const calls = { settings: 0, popOut: [] };
  const element = () =>
    React.createElement(CompanionPanel, {
      theme,
      layout: { compact: false, platform: os },
      host: { id: "h1", label: "Local" },
      navigation: { openAgent: (input) => opened.push(input), openWorkspace() {} },
      workspaceId: "w1",
      params: {},
      revision: 0,
      context: "workspace",
      tab,
      openSettings: () => {
        calls.settings += 1;
      },
      popOutMedia: (card) => calls.popOut.push(card),
      ...extra,
    });
  return { tab, opened, calls, element };
}

const sectionIds = (renderer) =>
  renderer.root.findAll((node) => typeof node.type === "string" && typeof node.props.testID === "string" && node.props.testID.startsWith("companion-section-")).map((node) => node.props.testID.slice("companion-section-".length));
const frame = (renderer, card) => renderer.root.findAll((node) => node.type === "View" && node.props.testID === `media-frame-${card}`)[0] ?? null;
const mediaCards = (renderer) => renderer.root.findAllByType(MediaPanelComponent).map((node) => node.props.cardId);
const hasLabel = (renderer, label) => renderer.root.findAll((node) => node.type === "Pressable" && node.props.accessibilityLabel === label).length > 0;
const SAMPLE_USAGE = {
  fetchedAt: new Date().toISOString(),
  dataAt: new Date().toISOString(),
  paseo: "ok",
  codex: "skipped",
  providers: [
    {
      key: "paseo:codex:0",
      id: "codex",
      name: "Codex",
      plan: "Pro",
      source: "paseo",
      status: "available",
      error: null,
      stale: false,
      limitReached: false,
      fetchedAt: null,
      windows: [{ id: "5h", label: "5h", usedPct: 75, resetsAt: new Date(Date.now() + 90 * 60_000).toISOString(), tone: null }],
      balances: [],
    },
  ],
};

test("伴侣侧栏（网页端）：额度 → 任务 → 红果 → Emby 上下堆叠；Emby 默认收起，红果在明确高度的容器里", async () => {
  const { state, subscriptions, rpcCalls } = setup();
  state.usage = SAMPLE_USAGE;
  const panel = companionPanel();
  const renderer = render(panel.element());
  await act(async () => {});
  assert.deepEqual(sectionIds(renderer), ["usage", "tasks", "hongguo", "emby"]);
  // 顶部胶囊：四张卡片各一个，加一个齿轮。
  for (const card of ["plugin.usage", "plugin.tasks", "plugin.hongguo", "plugin.emby"]) {
    assert.ok(hasLabel(renderer, `companion.toggle ${JSON.stringify({ card })}`), `${card} 有切换胶囊`);
  }
  // 红果展开、Emby 收起：只挂一个播放器，只订阅一个媒体会话。
  assert.deepEqual(mediaCards(renderer), ["hongguo"]);
  assert.equal(frame(renderer, "emby"), null);
  assert.deepEqual(subscriptions.filter((item) => item.name === "media.session").map((item) => item.input.card), ["hongguo"]);
  // ScrollView 里不能靠 flex 撑高：播放器容器是明确的像素高度。
  assert.equal(frame(renderer, "hongguo").props.style.height, MEDIA_HEIGHTS.standard);
  assert.equal(frame(renderer, "hongguo").props.style.flex, undefined);
  // 额度：读一次，显示剩余百分比与重置倒计时。
  assert.deepEqual(rpcCalls.filter(([name]) => name === "companion.usage"), [["companion.usage", {}]]);
  const shown = texts(renderer);
  assert.ok(shown.includes("Codex"));
  assert.ok(shown.includes("25%"), "窗口格子显示剩余百分比");
  assert.ok(a11yLabels(renderer).includes(`usage.remaining ${JSON.stringify({ pct: 25 })}`));
  assert.ok(shown.some((text) => text.startsWith("usage.resetsIn")));
  const fill = renderer.root.find((node) => node.type === "View" && node.props.testID === "usage-bar-fill");
  assert.equal(fill.props.style.width, "25%");
  assert.equal(fill.props.style.backgroundColor, "#statusWarning", "剩余 25% 用警告色");
  act(() => renderer.unmount());
});

test("伴侣侧栏：展开 / 收起与高度写进 tab state 并保持；收起媒体卡片立即卸载播放器并 media.release", async () => {
  const { state, rpcCalls, subscriptions } = setup();
  const panel = companionPanel();
  const renderer = render(panel.element());
  await act(async () => {});
  const hongguoTarget = subscriptions.find((item) => item.name === "media.session" && item.input.card === "hongguo").input.targetId;

  // 点 Emby 标题展开：写进 tab state，宿主带着新 state 重渲染。
  pressByLabel(renderer, `companion.expand ${JSON.stringify({ card: "plugin.emby" })}`);
  assert.equal(panel.tab.writes.at(-1).open.emby, true);
  act(() => renderer.update(panel.element()));
  assert.deepEqual(mediaCards(renderer), ["hongguo", "emby"]);

  // 红果高度：标准 → 加高。
  pressByLabel(renderer, `companion.height ${JSON.stringify({ card: "plugin.hongguo", value: "companion.heightStandard" })}`);
  act(() => renderer.update(panel.element()));
  assert.equal(frame(renderer, "hongguo").props.style.height, MEDIA_HEIGHTS.tall);

  // 收起红果：播放器卸载，后台立即回收这个 targetId（不会收起后继续转码）。
  pressByLabel(renderer, `companion.collapse ${JSON.stringify({ card: "plugin.hongguo" })}`);
  act(() => renderer.update(panel.element()));
  assert.deepEqual(mediaCards(renderer), ["emby"]);
  assert.deepEqual(rpcCalls.filter(([name]) => name === "media.release"), [["media.release", { card: "hongguo", targetId: hongguoTarget }]]);
  assert.ok(state.mounts.every((mount) => mount.options.cardId !== "hongguo" || mount.disposed));

  // 同一个 tab（切走再切回来）：展开偏好与高度原样保留。
  const persisted = panel.tab.state;
  assert.deepEqual(persisted, { open: { usage: true, tasks: true, hongguo: false, emby: true }, heights: { hongguo: "tall", emby: "standard" } });
  act(() => renderer.unmount());
  const again = render(companionPanel({ tab: fakeTab(persisted) }).element());
  await act(async () => {});
  assert.deepEqual(mediaCards(again), ["emby"]);
  act(() => again.unmount());

  // 旧的 / 损坏的 state：逐项兜底，不整体丢弃。
  const partial = render(companionPanel({ tab: fakeTab({ open: { emby: true, usage: "x" } }) }).element());
  await act(async () => {});
  assert.deepEqual(mediaCards(partial), ["hongguo", "emby"]);
  act(() => partial.unmount());
  assert.deepEqual(DEFAULT_TAB_STATE.open, { usage: true, tasks: true, hongguo: true, emby: false });
});

test("伴侣侧栏：齿轮打开插件设置；媒体卡片可以放大到独立标签页", async () => {
  setup();
  const panel = companionPanel();
  const renderer = render(panel.element());
  await act(async () => {});
  pressByLabel(renderer, "companion.settings");
  assert.equal(panel.calls.settings, 1);
  pressByLabel(renderer, `companion.popOut ${JSON.stringify({ card: "plugin.hongguo" })}`);
  assert.deepEqual(panel.calls.popOut, ["hongguo"]);
  act(() => renderer.unmount());

  // 宿主不支持 openSettings 时不显示齿轮。
  const bare = render(companionPanel({ openSettings: undefined }).element());
  await act(async () => {});
  assert.equal(hasLabel(bare, "companion.settings"), false);
  act(() => bare.unmount());
});

test("伴侣侧栏任务卡片：待处理角标、一键跳下一个待处理（只切左边对话，带 serverId）；已完成过多时折叠「更多」", async () => {
  const { state } = setup();
  state.agents = [
    agent("h1", "p1", { requiresAttention: true, attentionReason: "permission", title: "Approve deploy", lastActivityAt: "2026-12-02T00:00:00.000Z" }),
    agent("h1", "p2", { requiresAttention: true, attentionReason: "permission", title: "Answer question" }),
    agent("h2", "other-host", { requiresAttention: true, attentionReason: "permission" }),
    ...Array.from({ length: 5 }, (_, index) => agent("h1", `d${index}`, { title: `Done ${index}`, lastActivityAt: `2026-11-2${index}T00:00:00.000Z` })),
  ];
  const panel = companionPanel();
  const renderer = render(panel.element());
  await act(async () => {});
  assert.ok(texts(renderer).includes("2"), "待处理角标只算本 host");
  pressByLabel(renderer, "tasks.nextShort");
  pressByLabel(renderer, "tasks.nextShort");
  pressByLabel(renderer, "tasks.nextShort");
  assert.deepEqual(panel.opened, [
    { agentId: "p1", serverId: "h1", focusHost: true },
    { agentId: "p2", serverId: "h1", focusHost: true },
    { agentId: "p1", serverId: "h1", focusHost: true },
  ]);

  // P2-05 回归：点任务行只切左边的对话，不带 focusHost（否则会清掉用户在侧栏里设的项目 / 标签筛选）。
  pressByLabel(renderer, "Answer question · Workspace 1");
  assert.deepEqual(panel.opened.at(-1), { agentId: "p2", serverId: "h1" });

  // 已完成 5 个：默认显示 3 个 +「再显示 2 个」。
  assert.equal(texts(renderer).filter((text) => text.startsWith("Done ")).length, 3);
  pressByLabel(renderer, `tasks.more ${JSON.stringify({ count: 2 })}`);
  assert.equal(texts(renderer).filter((text) => text.startsWith("Done ")).length, 5);
  pressByLabel(renderer, "tasks.less");
  assert.equal(texts(renderer).filter((text) => text.startsWith("Done ")).length, 3);
  act(() => renderer.unmount());
});

test("伴侣侧栏：设置里关掉的卡片不显示；全关时给出提示", async () => {
  const { state, subscriptions, rpcCalls } = setup();
  state.settings = { ...state.settings, values: { ...DEFAULT_SETTINGS, usage: false, hongguo: false } };
  const renderer = render(companionPanel().element());
  await act(async () => {});
  assert.deepEqual(sectionIds(renderer), ["tasks", "emby"]);
  assert.equal(rpcCalls.filter(([name]) => name === "companion.usage").length, 0, "额度关闭时不请求");
  assert.equal(subscriptions.filter((item) => item.name === "media.session").length, 0, "Emby 默认收起，红果关闭：没有媒体会话");
  act(() => renderer.unmount());

  state.settings = { ...state.settings, values: { ...DEFAULT_SETTINGS, usage: false, tasks: false, hongguo: false, emby: false } };
  const empty = render(companionPanel().element());
  assert.deepEqual(sectionIds(empty), []);
  assert.ok(texts(empty).includes("companion.empty"));
  act(() => empty.unmount());
});

test("伴侣侧栏（手机原生端）：只有额度与任务，零媒体组件、零媒体 RPC，即使 tab state 里媒体卡片是展开的", async () => {
  const { state, subscriptions, rpcCalls } = setup();
  globalThis.__RN_OS__ = "ios";
  state.usage = SAMPLE_USAGE;
  const tab = fakeTab({ open: { usage: true, tasks: true, hongguo: true, emby: true }, heights: { hongguo: "tall", emby: "tall" } });
  const renderer = render(companionPanel({ os: "ios", tab, popOutMedia: undefined }).element());
  await act(async () => {});
  assert.deepEqual(sectionIds(renderer), ["usage", "tasks"]);
  assert.deepEqual(mediaCards(renderer), []);
  assert.equal(hasLabel(renderer, `companion.toggle ${JSON.stringify({ card: "plugin.hongguo" })}`), false);
  assert.equal(hasLabel(renderer, `companion.toggle ${JSON.stringify({ card: "plugin.emby" })}`), false);
  assert.equal(state.mounts.length, 0);
  assert.equal(subscriptions.filter((item) => item.name === "media.session").length, 0);
  assert.equal(rpcCalls.filter(([name]) => name.startsWith("media.") || name === "companion.status").length, 0);
  assert.ok(texts(renderer).includes("Codex"), "额度照常显示");
  act(() => renderer.unmount());
  globalThis.__RN_OS__ = "web";
});

test("额度卡片：后台 pending 时提示正在读取本机 Codex；RPC 失败只给友好提示，不显示原始错误；刷新按钮带 force", async () => {
  const { state, rpcCalls } = setup();
  state.usage = { fetchedAt: new Date().toISOString(), dataAt: null, providers: [], paseo: "unavailable", codex: "pending" };
  const renderer = render(companionPanel({ tab: fakeTab({ open: { usage: true, tasks: false, hongguo: false, emby: false } }) }).element());
  await act(async () => {});
  assert.ok(texts(renderer).includes("usage.codexPending"));

  state.usage = () => Promise.reject(new Error("ECONNREFUSED /Users/someone/.codex/secret"));
  pressByLabel(renderer, "usage.refresh");
  await act(async () => {});
  assert.deepEqual(rpcCalls.filter(([name]) => name === "companion.usage").at(-1), ["companion.usage", { force: true }]);
  const shown = texts(renderer);
  assert.ok(shown.includes("usage.failed"));
  assert.equal(shown.some((text) => text.includes("ECONNREFUSED") || text.includes("/Users/")), false);
  act(() => renderer.unmount());
});

test("入口路由：伴侣面板注册在 Explorer 栏；标题栏按钮、命令面板都用 location: \"explorer\" 打开在对话旁", async () => {
  setup();
  const contribute = contributeClient;
  const panels = [];
  const commands = [];
  const buttons = new Map();
  const opened = [];
  const settingsOpened = [];
  const client = {
    addWorkspacePanel: (item) => (panels.push(item), () => {}),
    addCommandCenterItem: (item) => (commands.push(item), () => {}),
    addSidebarView: () => () => {},
    addWorkspaceRowBadgeItem: () => () => {},
    addScreen: () => () => {},
    addSettingsScreen: () => () => {},
    addSidebarFooterItem: () => () => {},
    addHeaderButton({ workspaceId, button }) {
      buttons.set(workspaceId, button);
      return { update: (next) => buttons.set(workspaceId, next), remove: () => buttons.delete(workspaceId) };
    },
    openPanel: (id, options) => opened.push([id, options]),
    openSettings: (id) => settingsOpened.push(id),
    paseo: {
      workspaces: {
        list: async () => ({ entries: [{ id: "w1" }], subscription: { release: () => undefined } }),
        subscribe: () => () => undefined,
      },
    },
    subscribe: () => Object.assign(() => {}, { ready: Promise.resolve(), release: async () => undefined }),
  };

  for (const os of ["web", "ios"]) {
    globalThis.__RN_OS__ = os;
    panels.length = 0;
    commands.length = 0;
    buttons.clear();
    opened.length = 0;
    const stop = contribute(client);
    await new Promise((resolve) => setImmediate(resolve));
    const companion = panels.find((item) => item.id === COMPANION_PANEL_ID);
    assert.ok(companion, `${os}：伴侣面板全端注册`);
    // 品牌图标：面板、标题栏按钮、命令面板都用原版 Agent Companion 图标（不再是撞脸 Explorer 的 PanelRight）。
    assert.equal(companion.icon, COMPANION_ICON);
    assert.equal(buttons.get("w1").icon, COMPANION_ICON);
    assert.equal(commands.find((item) => item.id === "open-companion").icon, COMPANION_ICON);
    assert.deepEqual([...companion.locations], ["explorer", "workspace"]);

    // 标题栏按钮（全端）：一键打开伴侣侧栏，不走菜单。
    const button = buttons.get("w1");
    assert.equal(button.behavior.kind, "action");
    assert.equal(button.visible, true);
    button.behavior.onPress();
    assert.deepEqual(opened.at(-1), [COMPANION_PANEL_ID, { workspaceId: "w1", location: "explorer" }]);

    // 命令面板「打开伴侣侧栏（对话旁）」。
    const workspaceOpened = [];
    commands.find((item) => item.id === "open-companion").onSelect({ openPanel: (id, options) => workspaceOpened.push([id, options]) });
    assert.deepEqual(workspaceOpened, [[COMPANION_PANEL_ID, { location: "explorer" }]]);

    const media = panels.filter((item) => item.id === "hongguo" || item.id === "emby");
    if (os === "web") {
      assert.deepEqual(media.map((item) => [item.id, [...item.locations]]), [["hongguo", ["explorer", "workspace"]], ["emby", ["explorer", "workspace"]]]);
      const mediaOpened = [];
      commands.find((item) => item.id === "open-hongguo").onSelect({ openPanel: (id, options) => mediaOpened.push([id, options]) });
      assert.deepEqual(mediaOpened, [["hongguo", { location: "explorer" }]], "红果默认打开在对话旁");
    } else {
      assert.deepEqual(media, [], "手机上不注册媒体面板");
      assert.equal(commands.some((item) => item.id.startsWith("open-hongguo") || item.id.startsWith("open-emby")), false);
    }
    await stop();
  }
  globalThis.__RN_OS__ = "web";
});

test("标题栏按钮可见性：usage || tasks || (网页端 && (红果 || Emby))", () => {
  setup();
  const buttons = new Map();
  const client = {
    addHeaderButton({ workspaceId, button }) {
      buttons.set(workspaceId, button);
      return { update: (next) => buttons.set(workspaceId, next), remove: () => buttons.delete(workspaceId) };
    },
  };
  const off = { ...DEFAULT_SETTINGS, usage: false, tasks: false, hongguo: false, emby: false };
  const native = new HeaderButtonRegistry(client, { web: false });
  native.ensure("phone");
  native.setFlags({ ...off, hongguo: true, emby: true });
  assert.equal(buttons.get("phone").visible, false, "手机上只有媒体开着时不显示");
  native.setFlags({ ...off, tasks: true });
  assert.equal(buttons.get("phone").visible, true);
  const web = new HeaderButtonRegistry(client, { web: true });
  web.ensure("desk");
  web.setFlags({ ...off, hongguo: true });
  assert.equal(buttons.get("desk").visible, true);
  web.setFlags(off);
  assert.equal(buttons.get("desk").visible, false);
  native.dispose();
  web.dispose();
});

function usageProvider(overrides = {}) {
  return { ...SAMPLE_USAGE.providers[0], ...overrides };
}

const usageOnly = () => fakeTab({ open: { usage: true, tasks: false, hongguo: false, emby: false } });

test("P1-02 回归：标题的更新时间按数据的采样时间（dataAt）算，旧缓存不显示「刚刚」；过期数据注明原因", async () => {
  const { state } = setup();
  const now = Date.now();
  state.usage = {
    ...SAMPLE_USAGE,
    fetchedAt: new Date(now).toISOString(),
    dataAt: new Date(now - 10 * 60_000).toISOString(),
    providers: [usageProvider({ stale: true, error: "读取本机 Codex 额度失败" })],
  };
  const renderer = render(companionPanel({ tab: usageOnly() }).element());
  await act(async () => {});
  const shown = texts(renderer);
  assert.ok(shown.includes(`usage.updated ${JSON.stringify({ time: `usage.minutesAgo ${JSON.stringify({ count: 10 })}` })}`), shown.join(" | "));
  assert.equal(shown.some((text) => text.includes("usage.justNow")), false);
  assert.ok(shown.includes(`usage.stale ${JSON.stringify({ message: "读取本机 Codex 额度失败" })}`));
  act(() => renderer.unmount());
});

test("P1-06 回归：同一 provider 的多个账号按 key 各自渲染，不共用 React key", async () => {
  const { state } = setup();
  state.usage = {
    ...SAMPLE_USAGE,
    providers: [usageProvider({ key: "paseo:codex:0", plan: "Pro" }), usageProvider({ key: "paseo:codex:1", plan: "Plus" })],
  };
  const errors = [];
  const previous = console.error;
  console.error = (...args) => errors.push(args.join(" "));
  try {
    const renderer = render(companionPanel({ tab: usageOnly() }).element());
    await act(async () => {});
    const blocks = renderer.root.findAll((node) => node.type === "View" && typeof node.props.testID === "string" && node.props.testID.startsWith("usage-provider-"));
    assert.deepEqual(blocks.map((node) => node.props.testID), ["usage-provider-paseo:codex:0", "usage-provider-paseo:codex:1"]);
    assert.ok(texts(renderer).includes("Pro") && texts(renderer).includes("Plus"));
    act(() => renderer.unmount());
  } finally {
    console.error = previous;
  }
  assert.equal(errors.some((line) => line.includes("same key")), false, errors.join("\n"));
});

test("P1-07 回归：limitReached 时卡片显示「已达限额」，窗口百分比照常显示", async () => {
  const { state } = setup();
  state.usage = { ...SAMPLE_USAGE, providers: [usageProvider({ limitReached: true })] };
  const renderer = render(companionPanel({ tab: usageOnly() }).element());
  await act(async () => {});
  const shown = texts(renderer);
  assert.ok(shown.includes("usage.limitReached"));
  assert.ok(shown.includes("25%"));
  assert.ok(a11yLabels(renderer).includes(`usage.remaining ${JSON.stringify({ pct: 25 })}`));
  act(() => renderer.unmount());
});

test("P2-02 回归：pending 续查次数按每一轮刷新计算；收起后不再续查", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { state, rpcCalls } = setup();
  state.usage = { ...SAMPLE_USAGE, providers: [], codex: "pending" };
  const usageCalls = () => rpcCalls.filter(([name]) => name === "companion.usage").length;
  const flush = async () => {
    await act(async () => {});
  };
  const tick = async (ms) => {
    await act(async () => {
      t.mock.timers.tick(ms);
    });
    await flush();
  };
  const panel = companionPanel({ tab: usageOnly() });
  const renderer = render(panel.element());
  await flush();
  assert.equal(usageCalls(), 1);
  // 第一轮：最多续查 12 次。
  for (let index = 0; index < 20; index += 1) await tick(4_000);
  assert.equal(usageCalls(), 1 + 12);

  // 手动刷新开启新的一轮：修复前计数沿用上一轮，已经是 12，不再续查。
  pressByLabel(renderer, "usage.refresh");
  await flush();
  assert.equal(usageCalls(), 14);
  await tick(4_000);
  assert.equal(usageCalls(), 15, "新一轮重新开始续查");

  // 收起：续查与自动刷新的定时器都取消。
  pressByLabel(renderer, `companion.collapse ${JSON.stringify({ card: "plugin.usage" })}`);
  act(() => renderer.update(panel.element()));
  const before = usageCalls();
  await tick(10 * 60_000);
  assert.equal(usageCalls(), before);
  act(() => renderer.unmount());
});

test("品牌图标：原版三张卡片 + 四角星，通过 Paseo 的内联 SVG 校验并跟随宿主颜色", () => {
  assert.equal(findSvgIconProblem(COMPANION_ICON.svg), null);
  assert.match(COMPANION_ICON.svg, /stroke="currentColor"/);
  assert.equal((COMPANION_ICON.svg.match(/<rect /g) ?? []).length, 3);
});

test("额度卡片：空 provider 不渲染；单账号隐藏邮箱、同名多账号显示截短的邮箱；余额千分位；多窗口两列", async () => {
  const { state } = setup();
  const resetsAt = new Date(Date.now() + 2 * 3600_000).toISOString();
  const window = (id, usedPct) => ({ id, label: id, usedPct, resetsAt, tone: null });
  state.usage = {
    ...SAMPLE_USAGE,
    providers: [
      usageProvider({ key: "paseo:codex:0", name: "Codex (b2c7y7wsys@privaterelay.appleid.com)", plan: "plus", balances: [{ id: "credits", label: "Credits", text: "57004.36 credits", tone: null }] }),
      usageProvider({ key: "paseo:gemini:0", id: "gemini", name: "Antigravity (me@example.com)", plan: null, windows: [window("Gemini · Weekly", 67), window("Gemini 5-hour", 0), window("Claude/GPT · Weekly", 50), window("Claude/GPT 5-hour", 95)] }),
      usageProvider({ key: "paseo:kimi:0", id: "kimi", name: "Kimi", plan: null, windows: [], balances: [] }),
    ],
  };
  const renderer = render(companionPanel({ tab: usageOnly() }).element());
  await act(async () => {});
  const blocks = () => renderer.root.findAll((node) => node.type === "View" && typeof node.props.testID === "string" && node.props.testID.startsWith("usage-provider-")).map((node) => node.props.testID);
  assert.deepEqual(blocks(), ["usage-provider-paseo:codex:0", "usage-provider-paseo:gemini:0"], "空的 Kimi 不渲染");
  let shown = texts(renderer);
  assert.ok(shown.includes("Codex") && shown.includes("Antigravity"), "主名称不带邮箱");
  assert.equal(shown.some((text) => text.includes("@")), false, "单账号不显示邮箱");
  assert.ok(shown.includes("plus"), "套餐胶囊");
  assert.ok(shown.includes("57,004 credits"), shown.join(" | "));
  // 两列：4 个窗口各占 48%；单窗口的 Codex 占满整行。
  const cells = renderer.root.findAll((node) => node.type === "View" && node.props.style?.flexBasis !== undefined).map((node) => node.props.style.flexBasis);
  assert.deepEqual(cells, ["100%", "48%", "48%", "48%", "48%"]);
  const fills = renderer.root.findAll((node) => node.type === "View" && node.props.testID === "usage-bar-fill");
  assert.ok(fills.every((node) => node.props.style.height === 3), "3px 细进度条");
  assert.equal(fills.at(-1).props.style.backgroundColor, "#statusDanger", "剩余 5% 用危险色");
  act(() => renderer.unmount());

  // 同名两个账号：各自显示截短的邮箱副标题。
  state.usage = {
    ...SAMPLE_USAGE,
    providers: [
      usageProvider({ key: "paseo:codex:0", name: "Codex (b2c7y7wsys@privaterelay.appleid.com)" }),
      usageProvider({ key: "paseo:codex:1", name: "Codex (work@example.com)" }),
    ],
  };
  const twin = render(companionPanel({ tab: usageOnly() }).element());
  await act(async () => {});
  shown = texts(twin);
  assert.ok(shown.includes("b2c7y7w…@privaterelay…"), shown.join(" | "));
  assert.ok(shown.includes("work@example.com"));
  act(() => twin.unmount());

  // 全是空的：给出空状态提示，不留孤零零的标题。
  state.usage = { ...SAMPLE_USAGE, providers: [usageProvider({ key: "paseo:kimi:0", name: "Kimi", windows: [], balances: [] })] };
  const empty = render(companionPanel({ tab: usageOnly() }).element());
  await act(async () => {});
  assert.ok(texts(empty).includes("usage.empty"));
  assert.equal(texts(empty).includes("Kimi"), false);
  act(() => empty.unmount());
});

test("任务卡片：7px 状态色点替代线框图标；待处理行有暖色底与「待审批」标签；未置顶的图钉弱化", async () => {
  const { state } = setup();
  state.agents = [
    agent("h1", "p1", { requiresAttention: true, attentionReason: "permission", title: "Approve deploy" }),
    agent("h1", "r1", { status: "running", title: "Build" }),
    agent("h1", "d1", { title: "Shipped", metadata: { [PIN_KEY]: "2026-12-01T00:00:00.000Z" } }),
  ];
  const renderer = render(companionPanel({ tab: fakeTab({ open: { usage: false, tasks: true, hongguo: false, emby: false } }) }).element());
  await act(async () => {});
  const dots = renderer.root.findAll((node) => node.type === "View" && typeof node.props.testID === "string" && node.props.testID.startsWith("task-dot-"));
  assert.deepEqual(dots.map((node) => node.props.testID), ["task-dot-pending", "task-dot-running", "task-dot-done"]);
  assert.ok(dots.every((node) => node.props.style.width === 7 && node.props.style.height === 7));
  assert.equal(renderer.root.findAll((node) => node.props.testID === "task-pending-tint" && node.type === "View").length, 1, "只有待处理行有暖色底");
  assert.ok(texts(renderer).includes("badge.permission"));
  const pins = renderer.root.findAll((node) => node.type === "Pressable" && (node.props.accessibilityLabel === "tasks.pin" || node.props.accessibilityLabel === "tasks.unpin"));
  assert.deepEqual(pins.map((node) => [node.props.accessibilityLabel, node.props.style.opacity]), [["tasks.pin", 0.35], ["tasks.pin", 0.35], ["tasks.unpin", 1]]);
  const pinIcons = pins.map((node) => node.findByType("Icon").props);
  assert.equal(pinIcons[2].color, "#accent", "只有已置顶的图钉用强调色");
  assert.ok(pinIcons.every((icon) => icon.size <= 13));
  // 分组标题不再带图标。
  const header = renderer.root.findAll((node) => node.type === "View" && node.props.testID === "tasks-group-pending")[0];
  assert.equal(header.children[0].findAllByType("Icon").length, 0);
  act(() => renderer.unmount());
});
