import assert from "node:assert/strict";
import test from "node:test";
import { ANTIGRAVITY_NOTIFICATIONS } from "../src/adapters/antigravity/descriptor.mjs";
import { antigravityHostAdapter, createAntigravitySnapshot, isAntigravityDebugInstance, parseAntigravityDebugArgs, resolveAntigravityAppPath } from "../src/adapters/antigravity/index.mjs";
import { createDesktopHostDriver } from "../src/adapters/shared/desktop/host-driver.mjs";
import { openAntigravity } from "../src/agent/open-antigravity.mjs";
import { parseArgs } from "../src/commands/app.mjs";
import { runCli } from "../src/cli.mjs";
import { app, clock, flush, nativeBridge, snapshot } from "./helpers/agent.mjs";

// Antigravity 走通用桌面驱动：宿主差异只来自适配器。
const idleSession = () => ({ async start() {}, async stop() {}, async applyConfig() {} });
const createAntigravityHost = (options) => createDesktopHostDriver({ hostAdapter: antigravityHostAdapter, sessionFactory: idleSession, ...options });

const EXE = "/Applications/Antigravity.app/Contents/MacOS/Antigravity";

test("调试参数：端口、地址与是否只监听本机", () => {
  assert.deepEqual(parseAntigravityDebugArgs(["--remote-debugging-port=9339", "--remote-debugging-address=127.0.0.1"]), { port: 9339, address: "127.0.0.1", loopback: true, proxyPort: null });
  assert.deepEqual(parseAntigravityDebugArgs(["--remote-debugging-port=9339"]), { port: 9339, address: null, loopback: true, proxyPort: null });
  assert.equal(parseAntigravityDebugArgs(["--remote-debugging-port=9339", "--proxy-server=http://127.0.0.1:7890"]).proxyPort, 7890);
  assert.equal(parseAntigravityDebugArgs(["--remote-debugging-port=9339", "--proxy-server=http://10.0.0.2:7890"]).proxyPort, null, "只认本机代理");
  assert.equal(parseAntigravityDebugArgs(["--remote-debugging-port=9339", "--remote-debugging-address=0.0.0.0"]).loopback, false);
  assert.equal(parseAntigravityDebugArgs(["--remote-debugging-port=70000"]).port, null);
  assert.equal(parseAntigravityDebugArgs([]).port, null);
});

test("进程快照只认主进程，不含 Helper 与语言服务器", async () => {
  const stdout = [
    `  101 ${EXE} --remote-debugging-port=9339 --remote-debugging-address=127.0.0.1`,
    `  102 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper --type=gpu-process`,
    `  103 /Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone`,
    `  104 ${EXE}Other`
  ].join("\n");
  const snapshot = createAntigravitySnapshot({ execFileImpl: async () => ({ stdout }), platform: "darwin" });
  const value = await snapshot();
  assert.deepEqual(value.instances, [{ pid: 101, key: "101:9339", launchedAt: null, finishedLaunching: true, arguments: null,
    debugPort: 9339, debugAddress: "127.0.0.1", loopback: true, proxyPort: null }]);
  assert.equal(Number.isFinite(value.observedAt), true);
});

function harness(initialApps) {
  let apps = initialApps;
  const sessions = [];
  const logs = [];
  const host = createAntigravityHost({
    snapshot: async () => apps,
    waitForTargets: async (port, { host: name }) => { assert.equal(name, "antigravity"); return [{ port }]; },
    sessionFactory: (options) => {
      const session = { options, started: 0, stopped: [], configs: [], async start() { this.started += 1; }, async stop(reason) { this.stopped.push(reason); }, async applyConfig(config) { this.configs.push(config); }, isMediaPlaying: async () => true };
      sessions.push(session);
      return session;
    },
    initialConfig: { revision: 1 }, logger: { info() {}, warn: (message) => logs.push(message) },
    setTimer: () => 0, clearTimer() {}, sleepImpl: async () => {}
  });
  return { host, sessions, logs, setApps: (next) => { apps = next; } };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("带本机调试端口的 Antigravity：接上、配置下发、换端口重接、退出断开", async () => {
  const { host, sessions, setApps } = harness([{ pid: 1, port: 9339, address: "127.0.0.1", loopback: true }]);
  await host.start();
  await settle();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].options.host, "antigravity");
  assert.equal(sessions[0].options.port, 9339);
  assert.deepEqual(sessions[0].options.initialConfig, { revision: 1 });
  assert.deepEqual(host.attachment, { pid: 1, port: 9339, key: "1:9339" });
  assert.equal(await host.isMediaPlaying(), true);
  await host.applyConfig({ revision: 2 });
  assert.deepEqual(sessions[0].configs, [{ revision: 2 }]);
  await host.poll();
  await settle();
  assert.equal(sessions.length, 1, "同一实例不重复接");

  setApps([{ pid: 2, port: 9440, address: null, loopback: true }]);
  await host.poll();
  await settle();
  assert.deepEqual(sessions[0].stopped, ["replaced"]);
  assert.equal(sessions[1].options.port, 9440);
  assert.deepEqual(sessions[1].options.initialConfig, { revision: 2 }, "新会话用最新配置");

  setApps([]);
  await host.poll();
  await settle();
  assert.deepEqual(sessions[1].stopped, ["app-exit"]);
  assert.equal(host.attachment, null);
  await host.stop();
});

test("没带调试端口不接；调试端口开在非本机地址时跳过并只提示一次", async () => {
  const { host, sessions, logs, setApps } = harness([{ pid: 1, port: null, address: null, loopback: true }]);
  await host.start();
  assert.equal(sessions.length, 0);
  setApps([{ pid: 3, port: 9339, address: "0.0.0.0", loopback: false }]);
  await host.poll();
  await host.poll();
  assert.equal(sessions.length, 0);
  assert.equal(logs.filter((line) => /0\.0\.0\.0/.test(line)).length, 1);
  await host.stop();
});

test("连接失败按退避重试，停止后不再重试", async () => {
  let attempts = 0;
  const sleeps = [];
  let host;
  host = createAntigravityHost({
    snapshot: async () => [{ pid: 1, port: 9339, address: null, loopback: true }],
    waitForTargets: async () => { attempts += 1; if (attempts < 3) throw new Error("页面还没好"); },
    sessionFactory: () => ({ async start() {}, async stop() {}, async applyConfig() {} }),
    logger: { info() {}, warn() {} }, setTimer: () => 0, clearTimer() {},
    retryMs: 10, sleepImpl: async (ms) => { sleeps.push(ms); }
  });
  await host.start();
  for (let index = 0; index < 5; index += 1) await settle();
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [10, 20]);
  assert.deepEqual(host.attachment, { pid: 1, port: 9339, key: "1:9339" });
  await host.stop();
});

test("打开 Antigravity：已就绪不动、运行中没端口要 --restart、正常退出后带本机端口重开", async () => {
  const calls = [];
  const execFileImpl = async (file, args) => { calls.push([file, ...args]); return { stdout: "" }; };
  const base = { execFileImpl, reservePort: async () => 9555, platform: "darwin", sleepImpl: async () => {} };
  assert.deepEqual(await openAntigravity({ ...base, snapshot: async () => [{ pid: 1, port: 9339, loopback: true }] }), { launched: false, reason: "already-running", pid: 1, port: 9339 });
  assert.deepEqual(await openAntigravity({ ...base, snapshot: async () => [{ pid: 1, port: null, loopback: true }] }), { launched: false, reason: "needs-restart", pid: 1 });
  assert.equal(calls.length, 0, "没有 --restart 时不退出用户的 Antigravity");

  let running = [{ pid: 1, port: null, loopback: true }];
  const result = await openAntigravity({ ...base, restart: true, snapshot: async () => {
    const now = running;
    if (calls.some(([file]) => file === "/usr/bin/osascript")) running = [];
    return now;
  } });
  assert.deepEqual(result, { launched: true, port: 9555, restarted: true });
  assert.deepEqual(calls[0], ["/usr/bin/osascript", "-e", "on run argv\ntell application (item 1 of argv) to quit\nend run", "/Applications/Antigravity.app"]);
  assert.deepEqual(calls.at(-1), ["/usr/bin/open", "-a", "/Applications/Antigravity.app", "--args", "--remote-debugging-port=9555", "--remote-debugging-address=127.0.0.1"]);

  await assert.rejects(openAntigravity({ ...base, restart: true, quitTimeoutMs: 0, snapshot: async () => [{ pid: 1, port: null, loopback: true }] }), (error) => error.code === "QUIT_TIMEOUT");
  await assert.rejects(openAntigravity({ ...base, platform: "linux" }), (error) => error.code === "UNSUPPORTED");
});

test("命令行：antigravity [--restart]", async () => {
  assert.equal(parseArgs(["antigravity"]).command, "antigravity");
  assert.equal(parseArgs(["antigravity", "--restart"]).restart, true);
  assert.throws(() => parseArgs(["launch", "--restart"]), /未知参数/);
  const seen = [];
  const original = console.log;
  console.log = () => {};
  try {
    await runCli(["antigravity", "--restart"], { openAntigravityImpl: async (options) => { seen.push(options); return { launched: true, port: 1 }; } });
  } finally { console.log = original; }
  assert.equal(seen.length, 1);
  assert.equal(seen[0].restart, true);
  assert.equal(typeof seen[0].configStore?.loadV2, "function", "按设置决定是否带代理");
});

test("打开 Antigravity：开了「通过代理启动」时带 --proxy-server 与 HTTP(S)_PROXY", async () => {
  const calls = [];
  const execFileImpl = async (file, args) => { calls.push([file, ...args]); return { stdout: "" }; };
  const configStore = (enabled) => ({ loadV2: async () => ({ launch: { proxy: { enabled, port: 7890 } } }) });
  const base = { execFileImpl, reservePort: async () => 9555, platform: "darwin", sleepImpl: async () => {}, snapshot: async () => [] };
  assert.deepEqual(await openAntigravity({ ...base, configStore: configStore(true) }), { launched: true, port: 9555, restarted: false, proxyPort: 7890 });
  const proxy = "http://127.0.0.1:7890";
  assert.deepEqual(calls.at(-1), ["/usr/bin/open", "-a", "/Applications/Antigravity.app",
    "--env", `HTTP_PROXY=${proxy}`, "--env", `HTTPS_PROXY=${proxy}`, "--env", `http_proxy=${proxy}`, "--env", `https_proxy=${proxy}`,
    "--args", "--remote-debugging-port=9555", "--remote-debugging-address=127.0.0.1",
    `--proxy-server=${proxy}`, "--proxy-bypass-list=<local>;10.0.0.0/8;172.16.0.0/12;192.168.0.0/16"]);
  assert.deepEqual(await openAntigravity({ ...base, configStore: configStore(false) }), { launched: true, port: 9555, restarted: false });
  assert.deepEqual(calls.at(-1), ["/usr/bin/open", "-a", "/Applications/Antigravity.app", "--args", "--remote-debugging-port=9555", "--remote-debugging-address=127.0.0.1"]);

  // 配置文件损坏时降级为直连启动，不阻断 `agent-companion antigravity` 命令。
  const warnings = [];
  const broken = { loadV2: async () => { throw new Error("corrupt json"); } };
  assert.deepEqual(await openAntigravity({ ...base, configStore: broken, logger: { warn: msg => warnings.push(msg) } }), { launched: true, port: 9555, restarted: false });
  assert.equal(warnings.length, 1);
});

test("原生助手模式：刚打开且未带调试参数的 Antigravity 自动退出并以本机端口重开并注入", async () => {
  const timer = clock();
  const bridge = nativeBridge(snapshot([], timer.now()));
  bridge.quit = async (options) => {
    bridge.calls.push(["quit", options]);
    bridge.value = snapshot([], timer.now() + 200);
    return { accepted: true };
  };
  const sessions = [];
  const host = createAntigravityHost({
    nativeBridge: bridge,
    reservePort: async () => 9555,
    waitForTargets: async (port, { host: name }) => { assert.equal(name, "antigravity"); return [{ port }]; },
    sessionFactory: (options) => {
      const session = { options, started: 0, stopped: [], configs: [], async start() { this.started += 1; }, async stop(reason) { this.stopped.push(reason); }, async applyConfig(config) { this.configs.push(config); } };
      sessions.push(session);
      return session;
    },
    initialConfig: { revision: 1, agent: { autoRelaunch: true } },
    logger: { info() {}, warn() {} },
    notifyImpl: async () => {},
    now: timer.now, setTimer: timer.setTimeoutImpl, clearTimer: timer.clearTimeoutImpl,
    sleepImpl: async () => {}
  });
  await host.start();
  // 先送入空基线，模拟后台常驻时 Antigravity 尚未运行。
  bridge.watches[0].onSnapshot(snapshot([], timer.now()));
  await flush();

  // Antigravity 刚打开（含自动更新重启）：30 秒内、无调试参数。
  const fresh = app(42, timer.now(), []);
  bridge.value = snapshot([fresh], timer.now());
  bridge.watches[0].onSnapshot(bridge.value);
  await flush();
  assert.equal(bridge.calls.filter(([name]) => name === "quit").length, 1);
  assert.equal(bridge.calls.find(([name]) => name === "quit")[1].mode, "fresh");

  await timer.advance(200);
  await timer.advance(250);
  const launchCall = bridge.calls.find(([name]) => name === "launch");
  assert.ok(launchCall, "应自动重开 Antigravity");
  assert.deepEqual(launchCall[1].args, ["--remote-debugging-port=9555", "--remote-debugging-address=127.0.0.1"]);
  assert.equal(launchCall[1].hidden, true);
  assert.equal(launchCall[1].env, undefined, "不传 Codex 代理环境变量");
  assert.equal(bridge.calls.filter(([name]) => name === "show").length, 1);
  assert.equal(host.lastEvent?.event, "reopened");

  // 重开后的实例带本机调试端口上线，自动接上会话。
  const reopened = app(101, timer.now(), ["--remote-debugging-port=9555", "--remote-debugging-address=127.0.0.1"]);
  bridge.watches[0].onSnapshot(snapshot([reopened], timer.now()));
  await flush();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].options.host, "antigravity");
  assert.equal(sessions[0].options.port, 9555);
  assert.deepEqual(host.attachment, { pid: 101, port: 9555, key: reopened.key });

  await host.stop();
  assert.equal(bridge.watches[0].closed, true);
  assert.deepEqual(sessions[0].stopped, ["agent-stop"]);
  assert.deepEqual(timer.delays(), []);
});

test("原生助手模式：已在运行的基线旧实例只提醒不退出；刚启动的后台实例在后台重开；关闭 autoRelaunch 不重开；省略地址的本机调试端口可接上，0.0.0.0 跳过", async () => {
  const timer = clock();
  const stale = app(11, timer.now() - 60_000, []);
  const bridge = nativeBridge({ ...snapshot([stale], timer.now()), frontmostPid: 99 });
  const handled = [];
  bridge.quit = async (options) => {
    bridge.calls.push(["quit", options]);
    bridge.value = snapshot([], timer.now() + 200);
    return { accepted: true };
  };
  const notices = [];
  const sessions = [];
  const host = createAntigravityHost({
    nativeBridge: bridge,
    reservePort: async () => 9556,
    waitForTargets: async () => [{ port: 9444 }],
    sessionFactory: (options) => {
      const session = { options, async start() {}, async stop() {}, async applyConfig() {} };
      sessions.push(session);
      return session;
    },
    initialConfig: { revision: 1, agent: { autoRelaunch: true } },
    logger: { info() {}, warn() {} },
    notifyImpl: async (title, message) => notices.push({ title, message }),
    onHandledKey: (key) => handled.push(key),
    now: timer.now, setTimer: timer.setTimeoutImpl, clearTimer: timer.clearTimeoutImpl,
    sleepImpl: async () => {}
  });
  await host.start();
  await flush();
  assert.equal(bridge.calls.filter(([name]) => name === "quit").length, 0, "启动前已在运行的旧实例绝不退出");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].message, ANTIGRAVITY_NOTIFICATIONS["needs-restart"]);
  assert.deepEqual(handled, [stale.key], "受保护的基线实例 key 落盘防重启重复提醒");

  // 刚启动的后台无端口实例（例如自动更新重启）在后台重开，不抢前台焦点。
  const freshBg = app(15, timer.now(), []);
  bridge.watches[0].onSnapshot({ ...snapshot([freshBg], timer.now() + 1), frontmostPid: 99 });
  await flush();
  assert.equal(bridge.calls.filter(([name]) => name === "quit").length, 1, "刚启动的后台实例应自动重开");
  await timer.advance(200);
  await timer.advance(250);
  const bgLaunch = bridge.calls.find(([name]) => name === "launch");
  assert.equal(bgLaunch[1].background, true, "后台重开不抢前台焦点");
  assert.equal(bridge.calls.filter(([name]) => name === "show").length, 0);
  assert.equal(notices.at(-1).message, ANTIGRAVITY_NOTIFICATIONS["reopening-background"], "后台自动重开也发系统提醒");

  // 关闭 autoRelaunch 后新开的普通实例不自动重开。
  await host.applyConfig({ revision: 2, agent: { autoRelaunch: false } });
  bridge.watches[0].onSnapshot(snapshot([app(22, timer.now(), [])], timer.now() + 10));
  await flush();
  assert.equal(bridge.calls.filter(([name]) => name === "quit").length, 1);
  assert.equal(host.lastEvent?.event, "skipped-disabled");

  // 监听 0.0.0.0 的调试实例既不退出也不接管。
  bridge.watches[0].onSnapshot(snapshot([app(33, timer.now(), ["--remote-debugging-port=9339", "--remote-debugging-address=0.0.0.0"])], timer.now() + 11));
  await flush();
  assert.equal(sessions.length, 0);
  assert.equal(host.lastEvent?.event, "foreign-debug");

  // 省略 --remote-debugging-address 时 Chromium 默认只监听 127.0.0.1，直接接上。
  bridge.watches[0].onSnapshot(snapshot([app(44, timer.now(), ["--remote-debugging-port=9444"])], timer.now() + 12));
  await flush();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].options.port, 9444);
  assert.deepEqual(host.attachment, { pid: 44, port: 9444, key: `44:${timer.now()}` });

  // watch 异常退出后退避重试，stop 彻底清理。
  bridge.watches[0].onExit(new Error("watch failed"));
  assert.ok(timer.delays().includes(1000));
  await timer.advance(1000);
  assert.equal(bridge.watches.length, 2);
  await host.stop();
  assert.deepEqual(timer.delays(), []);

  assert.equal(isAntigravityDebugInstance({ known: true, debugPort: 9339, debugAddress: null }), true);
  assert.equal(isAntigravityDebugInstance({ known: true, debugPort: 9339, debugAddress: "0.0.0.0" }), false);
  assert.equal(resolveAntigravityAppPath({ env: { AGENT_COMPANION_ANTIGRAVITY_APP: "/test/AGY.app" }, platform: "darwin" }), "/test/AGY.app");
  assert.ok(ANTIGRAVITY_NOTIFICATIONS["needs-restart"]);
  assert.ok(ANTIGRAVITY_NOTIFICATIONS.cooldown);
});

test("Antigravity 宿主：inspectProxy（原生助手与轮询模式）、proxyPort、canRestart 与 requestRestart 代理端口覆盖", async () => {
  // 轮询模式（无原生助手）：可检测代理、canRestart=false、requestRestart 返回 native-helper-missing。
  const pollingHost = createAntigravityHost({
    snapshot: async () => [{ pid: 7, port: 9339, address: "127.0.0.1", loopback: true, proxyPort: 7893 }],
    waitForTargets: async () => [{ port: 9339 }],
    sessionFactory: () => ({ async start() {}, async stop() {}, async applyConfig() {} }),
    hostPlatform: "darwin", logger: { info() {}, warn() {} }, setTimer: () => 0, clearTimer() {}, sleepImpl: async () => {}
  });
  await pollingHost.start();
  await settle();
  assert.equal(pollingHost.canRestart, false);
  assert.equal(pollingHost.proxyPort, 7893);
  assert.deepEqual(await pollingHost.inspectProxy(), { supported: true, running: true, proxyPort: 7893 });
  assert.deepEqual(await pollingHost.requestRestart({ reason: "proxy", proxyPort: 7890 }), { accepted: false, reason: "native-helper-missing" });
  await pollingHost.stop();

  // 非 macOS：inspectProxy 返回 supported: false。
  const linuxHost = createAntigravityHost({
    snapshot: async () => [], hostPlatform: "linux", logger: { info() {}, warn() {} }, setTimer: () => 0, clearTimer() {}
  });
  assert.deepEqual(await linuxHost.inspectProxy(), { supported: false, running: null, proxyPort: null });

  // 原生助手模式：requestRestart({ proxyPort }) 覆盖配置里关着的代理并带代理重开；停止后返回 stopped。
  const timer = clock();
  const running = app(50, timer.now() - 50_000, ["--remote-debugging-port=9339", "--remote-debugging-address=127.0.0.1"]);
  const bridge = nativeBridge(snapshot([running], timer.now()));
  bridge.quit = async (options) => {
    bridge.calls.push(["quit", options]);
    bridge.value = snapshot([], timer.now() + 200);
    return { accepted: true };
  };
  const nativeHost = createAntigravityHost({
    nativeBridge: bridge, hostPlatform: "darwin", reservePort: async () => 9557,
    waitForTargets: async () => [{ port: 9339 }],
    sessionFactory: () => ({ async start() {}, async stop() {}, async applyConfig() {} }),
    initialConfig: { revision: 1, agent: { autoRelaunch: true }, launch: { proxy: { enabled: false, port: 7890 } } },
    logger: { info() {}, warn() {} }, notifyImpl: async () => {},
    now: timer.now, setTimer: timer.setTimeoutImpl, clearTimer: timer.clearTimeoutImpl, sleepImpl: async () => {}
  });
  await nativeHost.start();
  await flush();
  assert.equal(nativeHost.canRestart, true);
  assert.equal(nativeHost.proxyPort, null);
  assert.deepEqual(await nativeHost.inspectProxy(), { supported: true, running: true, proxyPort: null });

  assert.deepEqual(await nativeHost.requestRestart({ reason: "proxy", proxyPort: 7894 }), { accepted: true });
  await timer.advance(300);
  await timer.advance(200);
  const launched = bridge.calls.find(([name]) => name === "launch");
  assert.ok(launched);
  assert.ok(launched[1].args.includes("--proxy-server=http://127.0.0.1:7894"));
  assert.equal(launched[1].env.HTTPS_PROXY, "http://127.0.0.1:7894");
  assert.equal(nativeHost.lastEvent?.event, "user-restarted");

  // 重开后带代理上线，proxyPort 与 inspectProxy 同步读出 7894。
  const withProxy = app(60, timer.now(), ["--remote-debugging-port=9557", "--remote-debugging-address=127.0.0.1", "--proxy-server=http://127.0.0.1:7894"]);
  bridge.value = snapshot([withProxy], timer.now() + 1);
  bridge.watches[0].onSnapshot(bridge.value);
  await flush();
  assert.equal(nativeHost.proxyPort, 7894);
  assert.deepEqual(await nativeHost.inspectProxy(), { supported: true, running: true, proxyPort: 7894 });

  // 外部调试实例拒绝重启。
  bridge.value = snapshot([app(70, timer.now(), ["--remote-debugging-port=9557", "--remote-debugging-address=0.0.0.0"])], timer.now() + 20_000);
  await timer.advance(20_000);
  assert.deepEqual(await nativeHost.requestRestart({ reason: "proxy", proxyPort: 7894 }), { accepted: false, reason: "foreign-debug" });

  await nativeHost.stop();
  assert.deepEqual(await nativeHost.requestRestart({ reason: "proxy", proxyPort: 7894 }), { accepted: false, reason: "stopped" });
});

test("打开 Antigravity 时剥离 ELECTRON_RUN_AS_NODE，并透传 onAttached / onDetached 回调", async () => {
  let openOptions = null;
  await openAntigravity({
    platform: "darwin",
    env: { PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1" },
    snapshot: async () => [],
    reservePort: async () => 9560,
    execFileImpl: async (_file, _args, options) => { openOptions = options; return { stdout: "" }; }
  });
  assert.equal(openOptions?.env?.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(openOptions?.env?.PATH, "/usr/bin");

  const events = [];
  let apps = [{ pid: 42, port: 9560, address: "127.0.0.1", loopback: true }];
  const host = createAntigravityHost({
    snapshot: async () => apps,
    waitForTargets: async () => [{ port: 9560 }],
    sessionFactory: () => ({ async start() {}, async stop() {}, async applyConfig() {} }),
    initialConfig: { revision: 1 },
    logger: { info() {}, warn() {} },
    setTimer: () => 0,
    clearTimer() {},
    sleepImpl: async () => {},
    onAttached: (entry) => events.push(["attached", entry.pid, entry.port]),
    onDetached: (entry) => events.push(["detached", entry.pid, entry.port])
  });
  await host.start();
  await settle();
  apps = [];
  await host.poll();
  await settle();
  await host.stop();
  assert.deepEqual(events, [["attached", 42, 9560], ["detached", 42, 9560]]);
});
