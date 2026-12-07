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
const { WorkspaceBadge } = await import("../client/badges.tsx");
const { JUMP_SCREEN_ID, JumpScreen } = await import("../client/jump-screen.tsx");
const { SettingsScreen } = await import("../client/settings-screen.tsx");
const { HeaderButtonRegistry, syncHeaderButtons } = await import("../client/header-buttons.ts");
const { PIN_KEY, HANDLED_KEY } = await import("../client/tasks-model.ts");
const { ADDED_KEY, TASK_COLOR_KEY, TASK_NAME_KEY, TASK_COLORS, taskColorIndex } = await import("../client/drawer-tasks.ts");
const { DEFAULT_SETTINGS } = await import("../shared/contracts.ts");
const { CompanionPanel, DEFAULT_TAB_STATE } = await import("../client/companion-panel.tsx");
const { DrawerPlaceholder } = await import("../client/drawer-placeholder.tsx");
const { createHeaderIcon } = await import("../client/header-icon.tsx");
const { DrawerBridge } = await import("../client/drawer-bridge.ts");
const { COMPANION_PANEL_ID } = await import("../client/header-buttons.ts");
const { default: contributeClient } = await import("../index.client.tsx");
const { COMPANION_ICON } = await import("../shared/brand-icon.ts");
const { findSvgIconProblem } = await import("@getpaseo/plugin");
const { remainingBarColor } = await import("../client/usage-format.ts");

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
    createdAt: "2026-12-01T00:00:00.000Z",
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

test("侧栏任务视图：优先显示 metadata 里的自定义重命名（TASK_NAME_KEY）", () => {
  const { state } = setup();
  state.agents = [
    agent("h1", "a1", { title: "原始很长很长的首条消息", metadata: { [TASK_NAME_KEY]: "paseo额度" } }),
  ];
  const { props } = sidebarProps();
  const renderer = render(React.createElement(TasksView, props));
  const shown = texts(renderer);
  assert.ok(shown.includes("paseo额度"), "显示桌面端重命名后的名称");
  assert.equal(shown.includes("原始很长很长的首条消息"), false, "不再被原标题覆盖");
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
    agent("h2", "same", { requiresAttention: true, attentionReason: "permission", createdAt: "2026-12-02T00:00:00.000Z" }),
    agent("h1", "same", { requiresAttention: true, attentionReason: "permission" }),
    agent("h1", "b", { requiresAttention: true, attentionReason: "permission", createdAt: "2026-11-30T00:00:00.000Z" }),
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

test("跳转页带 agentId（全局抽屉的兜底）：直接打开那个 Agent，不带 focusHost；同一 nonce 只跳一次", () => {
  const { state } = setup();
  state.agents = [agent("h1", "p1", { requiresAttention: true, attentionReason: "permission" })];
  const opened = [];
  const element = (nonce) =>
    React.createElement(JumpScreen, { theme, layout, host: { id: "h1", label: "h1" }, params: { nonce, agentId: "target" }, navigation: { openAgent: (input) => opened.push(input), openWorkspace() {} } });
  const renderer = render(element("x1"));
  act(() => renderer.update(element("x1")));
  assert.deepEqual(opened, [{ agentId: "target", serverId: "h1" }]);
  act(() => renderer.update(element("x2")));
  assert.equal(opened.length, 2);
  act(() => renderer.unmount());
});

test("R[12] 跳转失败不会永远停在「正在跳转」：导航抛错显示可重试提示且不消费 nonce，重试成功后才算跳过；没有导航能力时直接说明", () => {
  const { state } = setup();
  state.agents = [agent("h1", "p1", { requiresAttention: true, attentionReason: "permission" })];
  const opened = [];
  let broken = true;
  const navigation = {
    openAgent: (input) => {
      if (broken) throw new Error("navigation not ready");
      opened.push(input);
    },
    openWorkspace() {},
  };
  const warn = console.warn;
  console.warn = () => {};
  try {
    const direct = render(React.createElement(JumpScreen, { theme, layout, host: { id: "h1", label: "h1" }, params: { nonce: "f1", agentId: "target" }, navigation }));
    assert.ok(texts(direct).includes("tasks.jumpFailed"), "失败时不显示「正在跳转」");
    assert.equal(texts(direct).includes("tasks.jumping"), false);
    broken = false;
    pressByLabel(direct, "tasks.retry");
    assert.deepEqual(opened, [{ agentId: "target", serverId: "h1" }], "重试再次发起跳转（nonce 没被失败的那次消费）");
    assert.ok(texts(direct).includes("tasks.jumping"));
    act(() => direct.unmount());

    const none = render(React.createElement(JumpScreen, { theme, layout, host: { id: "h1", label: "h1" }, params: { nonce: "f3", agentId: "target" } }));
    assert.ok(texts(none).includes("tasks.jumpUnsupported"), "没有导航能力：说明打不开，而不是一直显示正在跳转");
    act(() => none.unmount());
  } finally {
    console.warn = warn;
  }
});

test("R[12] 轮转跳转（不带 agentId）导航抛错：显示可重试提示，重试成功", () => {
  const { state } = setup();
  state.agents = [agent("h1", "p1", { requiresAttention: true, attentionReason: "permission" })];
  const opened = [];
  let broken = true;
  const navigation = {
    openAgent: (input) => {
      if (broken) throw new Error("navigation not ready");
      opened.push(input);
    },
    openWorkspace() {},
  };
  const warn = console.warn;
  console.warn = () => {};
  try {
    const renderer = render(React.createElement(JumpScreen, { theme, layout, host: { id: "h1", label: "h1" }, params: { nonce: "c1" }, navigation }));
    assert.ok(texts(renderer).includes("tasks.jumpFailed"));
    assert.deepEqual(opened, []);
    broken = false;
    pressByLabel(renderer, "tasks.retry");
    assert.deepEqual(opened, [{ agentId: "p1", serverId: "h1", focusHost: true }]);
    act(() => renderer.unmount());
  } finally {
    console.warn = warn;
  }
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
  assert.deepEqual(switches, ["settings.usage", "settings.tasks", "settings.tasksAutoAdd", "settings.planHint"], "手机上有额度与任务开关（含自动加入），没有媒体开关");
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

function companionPanel({ tab = fakeTab(undefined), os = "ios", ...extra } = {}) {
  const opened = [];
  const calls = { settings: 0 };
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
      ...extra,
    });
  return { tab, opened, calls, element };
}

const sectionIds = (renderer) =>
  renderer.root.findAll((node) => typeof node.type === "string" && typeof node.props.testID === "string" && node.props.testID.startsWith("companion-section-")).map((node) => node.props.testID.slice("companion-section-".length));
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

test("伴侣面板（手机原生端）：额度 → 任务上下堆叠，零媒体组件、零媒体 RPC、零 DOM 抽屉", async () => {
  const { state, subscriptions, rpcCalls } = setup();
  globalThis.__RN_OS__ = "ios";
  state.usage = SAMPLE_USAGE;
  // 旧版本 tab state 里红果 / Emby 是展开的：忽略这两项，额度与任务照常。
  const tab = fakeTab({ open: { usage: true, tasks: true, hongguo: true, emby: true }, heights: { hongguo: "tall", emby: "tall" } });
  const renderer = render(companionPanel({ tab }).element());
  await act(async () => {});
  assert.deepEqual(sectionIds(renderer), ["usage", "tasks"]);
  for (const card of ["plugin.usage", "plugin.tasks"]) {
    assert.ok(hasLabel(renderer, `companion.toggle ${JSON.stringify({ card })}`), `${card} 有切换胶囊`);
  }
  assert.equal(hasLabel(renderer, `companion.toggle ${JSON.stringify({ card: "plugin.hongguo" })}`), false);
  assert.equal(hasLabel(renderer, `companion.toggle ${JSON.stringify({ card: "plugin.emby" })}`), false);
  assert.equal(subscriptions.filter((item) => item.name === "media.session").length, 0);
  assert.equal(rpcCalls.filter(([name]) => name.startsWith("media.") || name === "companion.status").length, 0);
  assert.equal(renderer.root.findAll((node) => typeof node.type === "string" && node.props.testID === "drawer-placeholder").length, 0, "原生端不是迁移占位");
  // 额度：读一次，显示剩余百分比与重置倒计时。
  assert.deepEqual(rpcCalls.filter(([name]) => name === "companion.usage"), [["companion.usage", {}]]);
  const shown = texts(renderer);
  assert.ok(shown.includes("Codex"));
  assert.ok(shown.includes("25%"), "窗口格子显示剩余百分比");
  assert.ok(a11yLabels(renderer).includes(`usage.remaining ${JSON.stringify({ pct: 25 })}`));
  assert.ok(shown.some((text) => text.startsWith("usage.resetsIn")));
  const fill = renderer.root.find((node) => node.type === "View" && node.props.testID === "usage-bar-fill");
  assert.equal(fill.props.style.width, "25%");
  assert.equal(fill.props.style.backgroundColor, remainingBarColor(25, false), "进度条按剩余量从绿到红渐变（25% 偏橙红）");
  assert.equal(fill.props.style.backgroundColor, "#e6752c");
  // 数字仍按档位着色：剩余 25% 用警告色。
  const pct = renderer.root.find((node) => node.type === "Text" && node.props.accessibilityLabel === `usage.remaining ${JSON.stringify({ pct: 25 })}`);
  assert.equal(pct.props.style.color, "#statusWarning");
  act(() => renderer.unmount());
  globalThis.__RN_OS__ = "web";
});

test("伴侣面板（手机原生端）：展开 / 收起写进 tab state 并保持；损坏的 state 逐项兜底", async () => {
  setup();
  globalThis.__RN_OS__ = "ios";
  const panel = companionPanel();
  const renderer = render(panel.element());
  await act(async () => {});
  pressByLabel(renderer, `companion.toggle ${JSON.stringify({ card: "plugin.tasks" })}`);
  assert.deepEqual(panel.tab.writes.at(-1), { open: { usage: true, tasks: false } });
  act(() => renderer.unmount());
  const partial = render(companionPanel({ tab: fakeTab({ open: { tasks: false, usage: "x" } }) }).element());
  await act(async () => {});
  assert.deepEqual(sectionIds(partial), ["usage", "tasks"]);
  act(() => partial.unmount());
  assert.deepEqual(DEFAULT_TAB_STATE.open, { usage: true, tasks: true });
  globalThis.__RN_OS__ = "web";
});

test("伴侣面板：齿轮打开插件设置；宿主不支持 openSettings 时不显示齿轮", async () => {
  setup();
  const panel = companionPanel();
  const renderer = render(panel.element());
  await act(async () => {});
  pressByLabel(renderer, "companion.settings");
  assert.equal(panel.calls.settings, 1);
  assert.equal(hasLabel(renderer, `companion.popOut ${JSON.stringify({ card: "plugin.hongguo" })}`), false, "没有媒体放大按钮");
  act(() => renderer.unmount());
  const bare = render(companionPanel({ openSettings: undefined }).element());
  await act(async () => {});
  assert.equal(hasLabel(bare, "companion.settings"), false);
  act(() => bare.unmount());
});

test("伴侣面板任务卡片（手机原生端，兜底路径）：待处理角标、一键跳下一个待处理（只切左边对话，带 serverId），与桌面端一致直接平铺看板任务", async () => {
  const { state } = setup();
  state.agents = [
    agent("h1", "p1", { requiresAttention: true, attentionReason: "permission", title: "Approve deploy", lastActivityAt: "2026-12-02T00:00:00.000Z" }),
    agent("h1", "p2", { requiresAttention: true, attentionReason: "permission", title: "Answer question" }),
    agent("h2", "other-host", { requiresAttention: true, attentionReason: "permission" }),
    ...Array.from({ length: 5 }, (_, index) => agent("h1", `d${index}`, { title: `Done ${index}`, createdAt: `2026-11-2${index}T00:00:00.000Z`, lastActivityAt: `2026-11-2${index}T00:00:00.000Z` })),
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

  // 与桌面抽屉一致：不再拆分组 / 折成 3 条，全部看板任务平铺显示。
  assert.equal(texts(renderer).filter((text) => text.startsWith("Done ")).length, 5);
  act(() => renderer.unmount());
});

test("伴侣面板任务卡片（手机原生端，正式 live 路径）：复用桌面端 drawer-tasks，同步重命名 / 颜色 / tasksAutoAdd / 移出与实时更新", async () => {
  const listeners = new Set();
  const patches = [];
  const rawAgents = [
    {
      id: "a-run",
      title: "我想搞个有意思的事情",
      status: "running",
      requiresAttention: false,
      attentionReason: null,
      background: false,
      createdAt: "2026-12-07T01:00:00.000Z",
      updatedAt: "2026-12-07T05:00:00.000Z",
      lastUserMessageAt: "2026-12-07T04:00:00.000Z",
      workspaceId: "w1",
      cwd: "/tmp/ecam-agent",
      metadata: { [TASK_NAME_KEY]: "炼化家辉->版本重放", [TASK_COLOR_KEY]: 3, [ADDED_KEY]: "2026-12-07T02:00:00.000Z" },
    },
    {
      id: "a-renamed",
      title: "paseo 的源码有这个获取额度的逻辑",
      status: "idle",
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: "2026-12-07T03:00:00.000Z",
      background: false,
      createdAt: "2026-12-07T01:00:00.000Z",
      updatedAt: "2026-12-07T05:00:00.000Z",
      lastUserMessageAt: "2026-12-07T02:00:00.000Z",
      workspaceId: "w1",
      cwd: "/tmp/projects",
      metadata: { [TASK_NAME_KEY]: "paseo额度", [TASK_COLOR_KEY]: 4, [ADDED_KEY]: "2026-12-07T03:00:00.000Z" },
    },
    {
      id: "a-handled",
      title: "已被移出的旧任务",
      status: "idle",
      requiresAttention: false,
      attentionReason: null,
      background: false,
      createdAt: "2026-12-07T01:00:00.000Z",
      // 写 metadata 刷新了 updatedAt，但真正活动时间 lastUserMessageAt 早于 handledAt：绝不能复活。
      updatedAt: "2026-12-07T06:00:00.000Z",
      lastUserMessageAt: "2026-12-07T02:00:00.000Z",
      workspaceId: "w1",
      metadata: { [HANDLED_KEY]: "2026-12-07T04:00:00.000Z" },
    },
    {
      id: "a-auto-only",
      title: "未手动加入的活跃会话",
      status: "idle",
      requiresAttention: false,
      attentionReason: null,
      background: false,
      createdAt: "2026-12-07T01:30:00.000Z",
      updatedAt: "2026-12-07T02:00:00.000Z",
      lastUserMessageAt: "2026-12-07T01:30:00.000Z",
      workspaceId: "w1",
      metadata: {},
    },
  ];
  const { state } = setup({
    paseo: {
      agents: {
        list: async () => ({
          entries: rawAgents.map((item) => ({ agent: item })),
          pageInfo: { nextCursor: null },
          subscription: { release: async () => {} },
        }),
        subscribe: (handler) => {
          listeners.add(handler);
          return () => listeners.delete(handler);
        },
        ref: (id) => ({
          setMetadata: async (patch) => {
            patches.push([id, patch]);
          },
        }),
      },
    },
  });
  state.settings = { ...state.settings, values: { ...DEFAULT_SETTINGS, usage: false, tasksAutoAdd: false } };
  const panel = companionPanel();
  const renderer = render(panel.element());
  await act(async () => {});

  // 手动精选模式（tasksAutoAdd: false）：只显示桌面端加入的 2 条，且显示自定义重命名与相同色条。
  let shown = texts(renderer);
  assert.ok(shown.includes("炼化家辉->版本重放"), "显示自定义重命名 #1");
  assert.ok(shown.includes("paseo额度"), "显示自定义重命名 #2");
  assert.equal(shown.includes("paseo 的源码有这个获取额度的逻辑"), false, "不显示原始原标题");
  assert.equal(shown.includes("已被移出的旧任务"), false, "已移出的任务不复活");
  assert.equal(shown.includes("未手动加入的活跃会话"), false, "手动精选模式不列出未手动加入的会话");
  const stripes = renderer.root.findAll((node) => node.type === "View" && node.props.testID === "task-color-stripe").map((node) => node.props.style.backgroundColor);
  assert.deepEqual(stripes, [TASK_COLORS[3], TASK_COLORS[4]], "顺序与颜色与桌面抽屉一致（进行中在前，已回复在后）");

  // 桌面端实时改名推送到 iPhone：立刻刷新。
  act(() => {
    for (const notify of listeners) {
      notify({
        kind: "upsert",
        agent: { ...rawAgents[1], metadata: { ...rawAgents[1].metadata, [TASK_NAME_KEY]: "paseo额度v2" } },
      });
    }
  });
  shown = texts(renderer);
  assert.ok(shown.includes("paseo额度v2"));
  assert.equal(shown.includes("paseo额度"), false);

  // 切到自动显示活跃会话：未手动加入的活跃会话出现，但已移出的仍隐藏。
  state.settings = { ...state.settings, values: { ...DEFAULT_SETTINGS, usage: false, tasksAutoAdd: true } };
  act(() => renderer.update(panel.element()));
  shown = texts(renderer);
  assert.ok(shown.includes("未手动加入的活跃会话"));
  assert.equal(shown.includes("已被移出的旧任务"), false);

  // 在手机上点 ✓ 移出 & 点 📌 置顶：写回与桌面端一致的 metadata 键。
  const checks = renderer.root.findAll((node) => node.type === "Pressable" && node.props.accessibilityLabel === "tasks.handled");
  await act(async () => {
    checks[1].props.onPress();
  });
  assert.equal(patches[0][0], "a-renamed");
  assert.equal(typeof patches[0][1][HANDLED_KEY], "string");
  assert.equal(texts(renderer).includes("paseo额度v2"), false, "移出后立刻从手机看板消失");

  const pins = renderer.root.findAll((node) => node.type === "Pressable" && node.props.accessibilityLabel === "tasks.pin");
  await act(async () => {
    pins[0].props.onPress();
  });
  assert.equal(patches[1][0], "a-run");
  assert.equal(typeof patches[1][1][PIN_KEY], "string");
  act(() => renderer.unmount());
});

test("伴侣面板：设置里关掉的卡片不显示；全关时给出提示", async () => {
  const { state, rpcCalls } = setup();
  state.settings = { ...state.settings, values: { ...DEFAULT_SETTINGS, usage: false } };
  const renderer = render(companionPanel().element());
  await act(async () => {});
  assert.deepEqual(sectionIds(renderer), ["tasks"]);
  assert.equal(rpcCalls.filter(([name]) => name === "companion.usage").length, 0, "额度关闭时不请求");
  act(() => renderer.unmount());

  state.settings = { ...state.settings, values: { ...DEFAULT_SETTINGS, usage: false, tasks: false } };
  const empty = render(companionPanel().element());
  assert.deepEqual(sectionIds(empty), []);
  assert.ok(texts(empty).includes("companion.empty"));
  act(() => empty.unmount());
});

test("迁移占位（桌面 / 网页端旧标签页）：一句说明 + 打开全局抽屉；图标组件把主题 / 工作区 / 顶栏在场推给抽屉", async () => {
  setup();
  const bridge = new DrawerBridge();
  assert.equal(bridge.toggle(), false, "没有控制器时是空操作");
  const calls = [];
  const controller = {
    open: () => calls.push("open"),
    close: () => calls.push("close"),
    toggle: () => (calls.push("toggle"), true),
    isOpen: () => false,
    setTheme: (colors) => calls.push(["theme", colors.surface0]),
    setHeaderPresent: (present) => calls.push(["header", present]),
    setWorkspace: (id) => calls.push(["workspace", id]),
  };
  // 图标先于控制器出现：登记后补发。
  const token = bridge.headerMounted("w1", { surface0: "#111" });
  bridge.attach(controller);
  assert.deepEqual(calls, [["theme", "#111"], ["workspace", "w1"], ["header", true]]);
  calls.length = 0;
  bridge.headerUpdated(token, "w2", { surface0: "#fff" });
  assert.deepEqual(calls, [["workspace", "w2"], ["theme", "#fff"]]);
  calls.length = 0;
  bridge.headerUnmounted(token);
  assert.deepEqual(calls, [["header", false]]);
  // 热重载：新控制器先登记，旧控制器的 detach 不能把它撤掉。
  bridge.detach({});
  assert.equal(bridge.attached, true);
  bridge.detach(controller);
  assert.equal(bridge.attached, false);

  // 真组件：占位按钮打开本 installation 的抽屉；图标组件挂载 / 卸载经本 installation 的桥推送，并带上所在 host。
  const own = new DrawerBridge();
  const record = { opens: 0, header: [], hosts: [] };
  const fake = { ...controller, open: () => (record.opens += 1), setHeaderPresent: (present) => record.header.push(present), setTheme() {}, setWorkspace() {}, setHostId: (id) => record.hosts.push(id) };
  own.attach(fake);
  const placeholder = render(React.createElement(DrawerPlaceholder, { theme, bridge: own }));
  assert.ok(texts(placeholder).includes("drawer.moved"));
  pressByLabel(placeholder, "drawer.open");
  assert.equal(record.opens, 1);
  act(() => placeholder.unmount());
  const CompanionHeaderIcon = createHeaderIcon(own);
  const icon = render(React.createElement(CompanionHeaderIcon, { theme, workspaceId: "w1", size: 16, color: "#fff", layout, host: { id: "h1", label: "Local" } }));
  assert.equal(own.headerCount, 1);
  assert.deepEqual(record.hosts, ["h1"], "顶栏图标告诉 hub 自己是哪个 host");
  assert.equal(icon.root.findAll((node) => node.type === "Icon").length, 1);
  act(() => icon.unmount());
  assert.equal(own.headerCount, 0);
  assert.deepEqual(record.header.slice(-2), [true, false]);
  own.detach(fake);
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

function routeClient() {
  const record = { panels: [], commands: [], screens: [], buttons: new Map(), opened: [], footer: 0, subscribed: [] };
  const client = {
    addWorkspacePanel: (item) => (record.panels.push(item), () => {}),
    addCommandCenterItem: (item) => (record.commands.push(item), () => {}),
    addSidebarView: () => () => {},
    addWorkspaceRowBadgeItem: () => () => {},
    addScreen: (item) => (record.screens.push(item), () => {}),
    addSettingsScreen: () => () => {},
    addSidebarFooterItem: () => {
      record.footer += 1;
      return () => {};
    },
    addHeaderButton({ workspaceId, button }) {
      record.buttons.set(workspaceId, button);
      return { update: (next) => record.buttons.set(workspaceId, next), remove: () => record.buttons.delete(workspaceId) };
    },
    openPanel: (id, options) => record.opened.push([id, options]),
    openSettings: () => {},
    paseo: {
      workspaces: {
        list: async () => ({ entries: [{ id: "w1" }], subscription: { release: () => undefined } }),
        subscribe: () => () => undefined,
      },
    },
    subscribe: (contract) => (record.subscribed.push(contract.name), Object.assign(() => {}, { ready: Promise.resolve(), release: async () => undefined })),
  };
  return { client, record };
}

test("入口路由（桌面 / 网页端）：不注册左下角媒体入口；标题栏按钮、命令面板切换全局抽屉；旧面板改为迁移占位", async () => {
  setup();
  globalThis.__RN_OS__ = "web";
  globalThis.__DRAWERS__ = [];
  globalThis.__SIDEBAR_BARS__ = [];
  const { client, record } = routeClient();
  const stop = contributeClient(client);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(record.footer, 0, "桌面端没有 addSidebarFooterItem");
  assert.equal(globalThis.__DRAWERS__.length, 1, "页面级抽屉启动一次");
  assert.equal(globalThis.__SIDEBAR_BARS__.length, 1, "侧栏任务色竖条绘制器建一个");
  const drawer = globalThis.__DRAWERS__[0];
  assert.equal(drawer.options.jumpScreenId, JUMP_SCREEN_ID);
  const bridge = drawer.options.bridge;
  assert.ok(bridge instanceof DrawerBridge, "每次 contribute 自己的桥");

  // 标题栏按钮：一键切换抽屉，不打开 Explorer 面板；图标是同步主题的自定义组件。
  const button = record.buttons.get("w1");
  assert.equal(button.behavior.kind, "action");
  assert.equal(typeof button.icon, "function", "图标是绑定本 installation 桥的组件");
  assert.notEqual(button.icon, COMPANION_ICON);
  assert.deepEqual(button.title, { key: "drawer.toggle" });
  button.behavior.onPress();
  assert.equal(drawer.toggles, 1);
  assert.deepEqual(record.opened, [], "网页端不打开 Explorer 面板");

  // 命令面板：工作区命令与全局命令都切换抽屉。
  const workspaceOpened = [];
  record.commands.find((item) => item.id === "open-companion").onSelect({ openPanel: (id, options) => workspaceOpened.push([id, options]) });
  record.commands.find((item) => item.id === "toggle-companion-drawer").onSelect({});
  assert.equal(drawer.toggles, 3);
  assert.deepEqual(workspaceOpened, []);
  assert.equal(record.commands.find((item) => item.id === "toggle-companion-drawer").context, "global");
  assert.equal(record.commands.some((item) => /^open-(hongguo|emby)/.test(item.id)), false, "没有单独的媒体命令");

  // 伴侣 / 红果 / Emby 面板与红果 / Emby 页面保留注册，内容是打开抽屉的占位。
  assert.deepEqual(record.panels.map((item) => item.id), [COMPANION_PANEL_ID, "hongguo", "emby"]);
  assert.equal(record.panels[0].icon, COMPANION_ICON);
  for (const panel of record.panels) {
    const placeholder = render(React.createElement(panel.Component, { theme, layout }));
    assert.equal(placeholder.root.findAll((node) => typeof node.type === "string" && node.props.testID === "drawer-placeholder").length, 1, `${panel.id} 是迁移占位`);
    act(() => placeholder.unmount());
  }
  assert.deepEqual(record.screens.filter((item) => /hongguo|emby/.test(item.id)).map((item) => item.id), ["hongguo-screen", "emby-screen"]);
  await stop();
  assert.equal(drawer.stopped, true, "插件停止时卸载抽屉");
  assert.equal(globalThis.__SIDEBAR_BARS__[0].disposed, true, "插件停止时撤掉侧栏竖条");
  assert.equal(bridge.attached, false);
});

test("入口路由（手机原生端）：不启动抽屉；标题栏按钮与命令面板在 Explorer 栏打开额度 + 任务面板；零媒体注册", async () => {
  setup();
  globalThis.__RN_OS__ = "ios";
  globalThis.__DRAWERS__ = [];
  globalThis.__SIDEBAR_BARS__ = [];
  const { client, record } = routeClient();
  const stop = contributeClient(client);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(globalThis.__DRAWERS__.length, 0, "原生端不执行 DOM 代码");
  assert.equal(globalThis.__SIDEBAR_BARS__.length, 0, "原生端不建侧栏竖条");
  assert.equal(record.footer, 0);
  const button = record.buttons.get("w1");
  assert.equal(button.icon, COMPANION_ICON);
  assert.deepEqual(button.title, { key: "companion.open" });
  button.behavior.onPress();
  assert.deepEqual(record.opened.at(-1), [COMPANION_PANEL_ID, { workspaceId: "w1", location: "explorer" }]);
  const workspaceOpened = [];
  record.commands.find((item) => item.id === "open-companion").onSelect({ openPanel: (id, options) => workspaceOpened.push([id, options]) });
  assert.deepEqual(workspaceOpened, [[COMPANION_PANEL_ID, { location: "explorer" }]]);
  assert.equal(record.commands.some((item) => item.id === "toggle-companion-drawer"), false);
  assert.deepEqual(record.panels.map((item) => [item.id, [...item.locations]]), [[COMPANION_PANEL_ID, ["explorer", "workspace"]]]);
  assert.equal(record.screens.some((item) => /hongguo|emby/.test(item.id)), false);
  assert.equal(record.subscribed.some((name) => name === "media.session" || name === "companion.attention"), false);
  const panel = render(React.createElement(record.panels[0].Component, { theme, layout: { compact: false, platform: "ios" }, host: { id: "h1", label: "Local" }, navigation: { openAgent() {} }, tab: fakeTab(undefined) }));
  await act(async () => {});
  assert.deepEqual(sectionIds(panel), ["usage", "tasks"], "原生端是 RN 额度 + 任务面板");
  act(() => panel.unmount());
  await stop();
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
  assert.equal(fills.at(-1).props.style.backgroundColor, remainingBarColor(5, false), "剩余 5% 接近红色");
  // provider 图标：Codex 是 OpenAI 的内联 SVG（经宿主 Icon，校验通过），认不出的 provider（gemini）不画。
  const logos = renderer.root.findAll((node) => typeof node.type === "string" && typeof node.props.testID === "string" && node.props.testID.startsWith("usage-brand-")).map((node) => node.props.testID);
  assert.deepEqual(logos, ["usage-brand-openai"]);
  const brandIcon = renderer.root.find((node) => node.type === "Icon" && node.props.icon?.svg);
  assert.equal(findSvgIconProblem(brandIcon.props.icon.svg), null);
  assert.equal(brandIcon.props.color, "#foreground");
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

test("任务卡片（与桌面抽屉一致）：待处理行有暖色底与「待审批」标签，进行中 / 新回复行内展示状态点，未置顶的图钉弱化；侧栏任务视图保留 7px 分组色点", async () => {
  const { state } = setup();
  state.agents = [
    agent("h1", "p1", { requiresAttention: true, attentionReason: "permission", title: "Approve deploy" }),
    agent("h1", "r1", { status: "running", title: "Build" }),
    agent("h1", "d1", { title: "Shipped", metadata: { [PIN_KEY]: "2026-12-01T00:00:00.000Z" } }),
  ];
  const renderer = render(companionPanel({ tab: fakeTab({ open: { usage: false, tasks: true, hongguo: false, emby: false } }) }).element());
  await act(async () => {});
  const statusDots = renderer.root.findAll((node) => node.type === "View" && typeof node.props.testID === "string" && node.props.testID.startsWith("task-status-"));
  assert.deepEqual(statusDots.map((node) => node.props.testID), ["task-status-asking", "task-status-running"]);
  assert.equal(renderer.root.findAll((node) => node.props.testID === "task-pending-tint" && node.type === "View").length, 1, "只有待处理行有暖色底");
  assert.ok(texts(renderer).includes("badge.permission"));
  const pins = renderer.root.findAll((node) => node.type === "Pressable" && (node.props.accessibilityLabel === "tasks.pin" || node.props.accessibilityLabel === "tasks.unpin"));
  assert.deepEqual(pins.map((node) => [node.props.accessibilityLabel, node.props.style.opacity]), [["tasks.pin", 0.35], ["tasks.pin", 0.35], ["tasks.unpin", 1]]);
  const pinIcons = pins.map((node) => node.findByType("Icon").props);
  assert.equal(pinIcons[2].color, "#accent", "只有已置顶的图钉用强调色");
  assert.ok(pinIcons.every((icon) => icon.size <= 13));
  act(() => renderer.unmount());

  // 侧栏任务视图保留 7px 分组色点，分组标题不带图标。
  const { props } = sidebarProps();
  const sidebar = render(React.createElement(TasksView, props));
  const dots = sidebar.root.findAll((node) => node.type === "View" && typeof node.props.testID === "string" && node.props.testID.startsWith("task-dot-"));
  assert.deepEqual(dots.map((node) => node.props.testID), ["task-dot-pending", "task-dot-running", "task-dot-done"]);
  assert.ok(dots.every((node) => node.props.style.width === 7 && node.props.style.height === 7));
  act(() => sidebar.unmount());
});

// ---------- 侧栏工作区行左侧任务色竖条 / 任务视图色带（与抽屉看板共用同一份数据源） ----------

const { createTaskBoardStore } = await import("../client/task-board-store.ts");
const { TASK_STRIPE_WIDTH } = await import("../client/tasks-view.tsx");

const boardIso = (minutes) => new Date(Date.UTC(2026, 11, 6, 9, 0) + minutes * 60_000).toISOString();
function boardAgent(id, overrides = {}) {
  return { id, title: `Task ${id}`, status: "idle", workspaceId: "w1", createdAt: boardIso(-60), updatedAt: boardIso(-30), cwd: "/x/shop", metadata: {}, ...overrides };
}
function boardClient(agents) {
  const log = { lists: 0, stopped: 0, released: 0 };
  let push = null;
  return {
    log,
    push: (update) => push?.(update),
    paseo: {
      agents: {
        subscribe(handler) {
          push = handler;
          return () => (log.stopped += 1);
        },
        list: async () => {
          log.lists += 1;
          return { entries: agents.map((item) => ({ agent: item })), pageInfo: { nextCursor: null }, subscription: { release: () => (log.released += 1) } };
        },
        ref: () => ({ setMetadata: async () => {} }),
      },
    },
    composers: () => [],
    openScreen: () => {},
  };
}
const flush = async () => {
  for (let index = 0; index < 5; index += 1) await act(async () => await new Promise((resolve) => setImmediate(resolve)));
};
/** 侧栏竖条绘制器替身（真实的在共享核心 drawer/sidebar-bars.mjs，DOM 行为见 test/paseo-drawer.test.mjs）。 */
function fakeRowBars() {
  const rows = new Map();
  const calls = [];
  return {
    rows,
    calls,
    set(key, colors) {
      calls.push([key, colors]);
      if (colors?.length) rows.set(key, [...colors]);
      else rows.delete(key);
    },
  };
}
const badgeElement = (store, rowBars, workspaceId = "w1") =>
  React.createElement(WorkspaceBadge, { theme, layout, host: { id: "h1", label: "A" }, workspaceId, taskStore: store, rowBars });
const badgeLabels = (renderer) => renderer.root.findAll((node) => node.type === "WorkspaceRowBadge").map((node) => node.props.label);

test("工作区行徽标不再画横躺的任务色条：只有待审批 / 等待输入 / 出错文字徽标，没有看板任务也不多一行", async () => {
  const { state } = setup();
  const client = boardClient([boardAgent("a1", { metadata: { [TASK_COLOR_KEY]: 2 } })]);
  const store = createTaskBoardStore(client);
  state.agents = [agent("h1", "p1", { requiresAttention: true, attentionReason: "permission" })];
  const renderer = render(badgeElement(store, fakeRowBars()));
  await flush();
  assert.deepEqual(badgeLabels(renderer), ["badge.permission"]);
  assert.equal(renderer.root.findAll((node) => node.type === "WorkspaceRowBadge" && typeof node.props.icon === "function").length, 0, "没有自定义色条图标");
  assert.equal(renderer.root.findAll((node) => typeof node.props.testID === "string" && node.props.testID.startsWith("workspace-task-color")).length, 0);
  // 没有审批 / 出错时整个徽标为空：行恢复原本紧凑的高度。
  state.agents = [];
  act(() => renderer.update(badgeElement(store, fakeRowBars())));
  await flush();
  assert.equal(renderer.toJSON(), null);
  act(() => renderer.unmount());
  store.dispose();
});

test("侧栏左侧竖条：按看板顺序把本工作区的任务颜色交给 rowBars（键 = host.id:workspaceId）；改色、加入、移出实时同步，卸载撤掉", async () => {
  setup();
  const agents = [
    boardAgent("a1", { metadata: { [TASK_COLOR_KEY]: 2 } }),
    boardAgent("a2", { workspaceId: "w2", metadata: { [TASK_COLOR_KEY]: 5 } }),
  ];
  const client = boardClient(agents);
  const store = createTaskBoardStore(client);
  const rowBars = fakeRowBars();
  const renderer = render(badgeElement(store, rowBars));
  await flush();
  assert.deepEqual([...rowBars.rows], [["h1:w1", [TASK_COLORS[2]]]], "别的工作区的任务不算");

  // 第二个任务进到 w1（更晚创建，看板上排在前面）。
  act(() => client.push({ kind: "upsert", agent: boardAgent("a3", { createdAt: boardIso(-10), metadata: { [TASK_COLOR_KEY]: 7 } }) }));
  await flush();
  assert.deepEqual(rowBars.rows.get("h1:w1"), [TASK_COLORS[7], TASK_COLORS[2]]);

  // 改色（TASK_COLOR_KEY）：立刻同步。
  act(() => client.push({ kind: "upsert", agent: boardAgent("a1", { metadata: { [TASK_COLOR_KEY]: 0 } }) }));
  await flush();
  assert.deepEqual(rowBars.rows.get("h1:w1"), [TASK_COLORS[7], TASK_COLORS[0]]);

  // 移出看板（HANDLED_KEY 晚于最后活动）、删除：竖条随之变短 / 消失。
  act(() => client.push({ kind: "upsert", agent: boardAgent("a1", { metadata: { [TASK_COLOR_KEY]: 0, [HANDLED_KEY]: boardIso(5) } }) }));
  await flush();
  assert.deepEqual(rowBars.rows.get("h1:w1"), [TASK_COLORS[7]]);
  act(() => client.push({ kind: "remove", agentId: "a3" }));
  await flush();
  assert.equal(rowBars.rows.has("h1:w1"), false, "工作区没有看板任务时撤掉竖条");

  act(() => client.push({ kind: "upsert", agent: boardAgent("a4", { metadata: { [TASK_COLOR_KEY]: 4 } }) }));
  await flush();
  assert.deepEqual(rowBars.rows.get("h1:w1"), [TASK_COLORS[4]]);
  // 卸载：撤掉竖条、释放共用数据源（releaseDelayMs 0）。
  act(() => renderer.unmount());
  assert.equal(rowBars.rows.size, 0);
  assert.equal(store.active, false);
  assert.equal(client.log.stopped, 1);
  store.dispose();
});

test("侧栏左侧竖条：关掉「自动显示活跃会话」只画手动加入的任务；关掉「任务」撤掉竖条且不订阅；手机端（没有 rowBars）不订阅看板", async () => {
  const { state } = setup();
  const agents = [0, 1, 2].map((index) => boardAgent(`t${index}`, { metadata: { [TASK_COLOR_KEY]: index } }));
  agents[1].metadata[ADDED_KEY] = boardIso(1);
  const client = boardClient(agents);
  const store = createTaskBoardStore(client);
  const rowBars = fakeRowBars();
  const renderer = render(badgeElement(store, rowBars));
  await flush();
  assert.equal(rowBars.rows.get("h1:w1").length, 3);

  state.settings = { ...state.settings, values: { ...state.settings.values, tasksAutoAdd: false }, revision: 2 };
  act(() => renderer.update(badgeElement(store, rowBars)));
  await flush();
  assert.deepEqual(rowBars.rows.get("h1:w1"), [TASK_COLORS[1]], "与抽屉看板同一规则：只剩手动加入的");

  state.settings = { ...state.settings, values: { ...state.settings.values, tasks: false }, revision: 3 };
  act(() => renderer.update(badgeElement(store, rowBars)));
  await flush();
  assert.equal(renderer.toJSON(), null);
  assert.equal(rowBars.rows.size, 0, "关掉任务撤掉竖条");
  assert.equal(store.active, false, "关掉任务后不再持有数据源");
  act(() => renderer.unmount());

  // 手机原生端：没有 rowBars，不为侧栏订阅看板。
  state.settings = { ...state.settings, values: { ...state.settings.values, tasks: true }, revision: 4 };
  const native = render(badgeElement(store, undefined));
  await flush();
  assert.equal(store.active, false);
  act(() => native.unmount());
  store.dispose();
});

test("看板数据源共用与引用计数：抽屉与多行色条同一份；最后一个使用者释放后按延迟结束；dispose 后不能再取", async () => {
  const client = boardClient([boardAgent("a1")]);
  const store = createTaskBoardStore(client, { releaseDelayMs: 20 });
  const fromDrawer = store.acquire();
  const stop = store.subscribe(() => {});
  assert.equal(store.acquire(), fromDrawer, "同一个数据源");
  store.release();
  await fromDrawer.rpc("list");
  assert.equal(client.log.lists, 1, "只读一次列表");
  store.release();
  stop();
  assert.equal(store.active, true, "延迟期间仍持有，侧栏重绘不必重读");
  const again = store.subscribe(() => {});
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(store.active, true, "延迟内又有人用：不结束");
  again();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(store.active, false);
  assert.equal(client.log.stopped, 1);
  // 没人用时记下的 tasksAutoAdd，下次建数据源时生效：没手动加入的任务不上看板。
  store.setAutoAdd(false);
  const next = store.acquire();
  assert.notEqual(next, fromDrawer, "结束后重新建");
  await next.rpc("list");
  assert.deepEqual(store.board().tasks, []);
  store.dispose();
  assert.equal(store.active, false);
  assert.throws(() => store.acquire(), (error) => error.code === "CARD_DISABLED");
});

test("任务视图：每行最左侧 3px 圆角色带，颜色与看板一致（存过的 TASK_COLOR_KEY，否则按 id 哈希）", () => {
  const { state } = setup();
  state.agents = [
    agent("h1", "a1", { requiresAttention: true, attentionReason: "permission", title: "Colored", metadata: { [TASK_COLOR_KEY]: 4 } }),
    agent("h1", "a2", { status: "error", title: "Hashed" }),
  ];
  const { props } = sidebarProps();
  const renderer = render(React.createElement(TasksView, props));
  const stripes = renderer.root.findAll((node) => node.props.testID === "task-color-stripe" && node.type === "View");
  assert.equal(stripes.length, 2);
  assert.deepEqual(
    stripes.map((node) => node.props.style.backgroundColor),
    [TASK_COLORS[4], TASK_COLORS[taskColorIndex({ id: "a2", metadata: {} })]],
  );
  for (const stripe of stripes) {
    assert.equal(stripe.props.style.width, TASK_STRIPE_WIDTH);
    assert.equal(stripe.props.style.width, 3);
    assert.equal(stripe.props.style.alignSelf, "stretch");
    assert.ok(stripe.props.style.borderRadius > 0);
  }
  // 色带在行内最左边（行按钮的第一个子元素）。
  const row = renderer.root.find((node) => node.type === "Pressable" && node.props.accessibilityLabel === "Colored · Workspace 1");
  const firstView = row.findAll((node) => node.type === "View")[0];
  assert.equal(firstView.props.testID, "task-color-stripe");
});
