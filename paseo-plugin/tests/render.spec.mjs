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
    paseo: { agents: { ref: (ref) => ({ setMetadata: async (patch) => metadata.push([ref.key, patch]) }) } },
    rpc(name) {
      // 与宿主的 useRpc 一样：同一个契约返回稳定的函数。
      if (!rpcs.has(name)) {
        rpcs.set(name, async (input) => {
          rpcCalls.push([name, input]);
          if (name === "media.release") return { released: true };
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

test("P1-02 回归：切换语言只重建卡片界面，不释放后台会话；同一 session 重连不重挂，新 session 重挂", () => {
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

  // 切换语言：重建界面，但不调用 media.release，订阅的 targetId 也不变。
  state.locale = "en";
  act(() => renderer.update(panel.element()));
  assert.equal(state.mounts.length, 2);
  assert.equal(state.mounts[0].disposed, true);
  assert.equal(state.mounts[1].options.locale, "en");
  assert.equal(rpcCalls.filter(([name]) => name === "media.release").length, 0, "切换语言不释放后台会话");
  assert.equal(lastSession(subscriptions).input.targetId, targetId);

  // 过了宽限期才重连：后台换了新 session，卡片重挂，不再沿用旧播放。
  act(() => lastSession(subscriptions).onEvent({ type: "ready", session: "s2" }));
  assert.equal(state.mounts.length, 3);
  assert.equal(state.mounts[1].disposed, true);
  assert.equal(rpcCalls.filter(([name]) => name === "media.release").length, 0);

  // 面板卸载：释放一次。
  act(() => renderer.unmount());
  assert.deepEqual(
    rpcCalls.filter(([name]) => name === "media.release"),
    [["media.release", { card: "emby", targetId }]],
  );
  assert.equal(state.mounts[2].disposed, true);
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

test("P2-02 回归：手机端设置页不显示媒体开关，也不请求会加载媒体核心的诊断", async () => {
  const { rpcCalls } = setup();
  globalThis.__RN_OS__ = "ios";
  const element = React.createElement(SettingsScreen, { theme, layout: { compact: true, platform: "ios" }, host: { id: "h1", label: "A" } });
  const renderer = render(element);
  await act(async () => {});
  const switches = renderer.root.findAll((node) => node.type === "SettingsSwitch").map((node) => node.props.label);
  assert.deepEqual(switches, ["settings.tasks", "settings.planHint"]);
  assert.equal(rpcCalls.filter(([name]) => name === "companion.status").length, 0);
  act(() => renderer.unmount());

  globalThis.__RN_OS__ = "web";
  const web = render(React.createElement(SettingsScreen, { theme, layout, host: { id: "h1", label: "A" } }));
  await act(async () => {});
  assert.ok(web.root.findAll((node) => node.type === "SettingsSwitch").some((node) => node.props.label === "settings.emby"));
  assert.equal(rpcCalls.filter(([name]) => name === "companion.status").length, 1);
  act(() => web.unmount());
});

test("P2-01 回归：标题栏媒体按钮跟着工作区增删与设置推送同步，不依赖徽标", async () => {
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
          assert.deepEqual(options, { subscribe: {} });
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
  settingsHandler({ ...DEFAULT_SETTINGS, hongguo: false, emby: false });
  assert.equal(buttons.get("w3").visible, false, "设置推送更新可见性");
  settingsHandler({ ...DEFAULT_SETTINGS, hongguo: false, emby: true });
  assert.equal(buttons.get("w3").visible, true);

  stop();
  registry.dispose();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(released.sort(), ["settings", "updates", "workspaces"]);
  assert.equal(buttons.size, 0);
});
