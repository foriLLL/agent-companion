import { posixOnlyTest as test } from "./helpers/platform.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createCodexPollingSnapshot as createPollingSnapshot, resolveCodexAppPath } from "../src/adapters/codex/index.mjs";
import { acquireAgentLock, AGENT_VERSION, defaultAgentLockPath, getAgentStatus, readAgentStatus, runAgent } from "../src/agent/main.mjs";
import { app, clock, configStore, fakeLockSpawn, flush, logger, nativeBridge, ours, snapshot, stateStore, temporary } from "./helpers/agent.mjs";
import { assertMode } from "./helpers/permissions.mjs";

async function fixture(t, options = {}) {
  const home = await temporary(t);
  const timer = clock();
  const processRef = new EventEmitter();
  processRef.pid = 700;
  processRef.exitCode = undefined;
  const bridge = nativeBridge();
  const config = configStore();
  const runtimeState = stateStore();
  const sessions = [];
  let onChange, watcherClosed = false;
  // 本文件按 macOS 语义测试；Linux 差异见 agent-linux.test.mjs。
  const instance = await runAgent({ home, hostPlatform: "darwin", helperPath: "/fake/native", nativeBridge: bridge, configStore: config,
    runtimeState, logger, processRef, isAlive: () => false, lockSpawnImpl: fakeLockSpawn(),
    now: timer.now, setTimeoutImpl: timer.setTimeoutImpl, clearTimeoutImpl: timer.clearTimeoutImpl,
    waitForTargets: async () => [], notifyImpl: async () => {}, updater: false,
    watchConfig: async options => { onChange = options.onChange; return { close: async () => { watcherClosed = true; } }; },
    sessionFactory: options => {
      const session = { options, stopped: false, configs: [],
        start: async () => {}, stop: async () => { session.stopped = true; }, applyConfig: async next => session.configs.push(next) };
      sessions.push(session);
      return session;
    }, ...options
  });
  t.after(() => instance.stop());
  return { instance, home, timer, bridge, config, runtimeState, processRef, sessions,
    update: async next => { config.value = next; await onChange(next); }, watcherClosed: () => watcherClosed };
}

test("agent 在 Codex 退出后 detach 并继续驻留，SIGTERM 完整清理退出码 0", async t => {
  const f = await fixture(t);
  f.bridge.watches[0].onSnapshot(snapshot([ours()]));
  await flush();
  assert.equal(f.sessions.length, 1);
  assert.equal(f.instance.getAgentStatus().codex.attached, true);
  f.bridge.watches[0].onSnapshot(snapshot([], f.timer.now() + 1));
  await flush();
  assert.equal(f.sessions[0].stopped, true);
  assert.equal(f.instance.getAgentStatus().available, true);
  assert.equal(f.instance.getAgentStatus().codex.running, false);
  assert.equal(f.processRef.listenerCount("SIGTERM"), 1);
  f.processRef.emit("SIGTERM");
  await f.instance.stop();
  await flush();
  assert.equal(f.processRef.exitCode, 0);
  assert.equal(f.processRef.listenerCount("SIGTERM"), 0);
  assert.equal(f.processRef.listenerCount("SIGINT"), 0);
  assert.equal(f.bridge.watches[0].closed, true);
  assert.equal(f.watcherClosed(), true);
  assert.equal(f.runtimeState.value.agentPid, null);
  assert.equal(await readFile(defaultAgentLockPath(f.home), "utf8"), "");
  assert.deepEqual(f.timer.delays(), []);
});

test("配置热更新先应用 session，然后改变 autoRelaunch；RPC 重启接到 controller", async t => {
  const f = await fixture(t);
  f.bridge.watches[0].onSnapshot(snapshot([ours()]));
  await flush();
  const next = { ...f.config.value, revision: 1, enabled: false, agent: { autoRelaunch: false } };
  await f.update(next);
  assert.equal(f.sessions[0].configs.at(-1), next);
  assert.equal(f.sessions[0].options.platform.getAgentStatus().autoRelaunch, false);
  f.bridge.value = snapshot([app(45)], f.timer.now() + 1);
  f.bridge.watches[0].onSnapshot(f.bridge.value);
  await flush();
  assert.equal(f.bridge.calls.filter(call => call[0] === "quit").length, 0);
  assert.equal(f.runtimeState.value.lastEvent.event, "skipped-disabled");
  await f.update({ ...next, revision: 2, agent: { autoRelaunch: true } });
  f.bridge.value = snapshot([app(46)], f.timer.now() + 2);
  f.bridge.watches[0].onSnapshot(f.bridge.value);
  await flush();
  assert.equal(f.bridge.calls.filter(call => call[0] === "quit").length, 1);
  assert.equal(f.runtimeState.value.lastEvent.event, "quit-refused");
  assert.deepEqual(await f.instance.platformFor("codex").requestHostRestart({ reason: "settings" }), { accepted: true });
  await f.timer.advance(300);
  assert.equal(f.bridge.calls.filter(call => call[0] === "quit").at(-1)[1].mode, "user");
});

test("pendingLaunch 在 300ms 后主动 snapshot，未完成启动不退出", async t => {
  const waiting = app();
  waiting.finishedLaunching = false;
  const bridge = nativeBridge(snapshot([waiting]));
  const f = await fixture(t, { nativeBridge: bridge });
  assert.equal(f.instance.hosts.get("codex").controller.pendingLaunch, true);
  assert.ok(f.timer.delays().includes(300));
  bridge.value = snapshot([app()], f.timer.now() + 300);
  await f.timer.advance(300);
  assert.equal(bridge.calls.filter(call => call[0] === "quit").length, 1);
  assert.equal(f.instance.hosts.get("codex").controller.pendingLaunch, false);
});

test("助手缺失时每两秒轮询，只 attach ours，不退出/启动普通或 foreign-debug 实例", async t => {
  let current = snapshot([app()]);
  let polls = 0;
  const f = await fixture(t, { nativeBridge: null, helperPath: null,
    fallbackSnapshot: async () => { polls += 1; return current; } });
  assert.equal(f.instance.getAgentStatus().nativeHelper, "missing");
  assert.equal(f.instance.getAgentStatus().autoRelaunch, true);
  assert.equal(f.sessions.length, 0);
  assert.equal(f.runtimeState.value.lastEvent.event, "skipped-disabled");
  current = snapshot([ours()], f.timer.now() + 2000);
  await f.timer.advance(2000);
  assert.equal(polls, 2);
  assert.equal(f.sessions.length, 1);
  assert.equal(f.instance.getAgentStatus().codex.attached, true);
  current = snapshot([app(90, 999_000, ["--remote-debugging-port=51235"])], f.timer.now() + 2000);
  await f.timer.advance(2000);
  assert.equal(f.sessions[0].stopped, true);
  assert.equal(f.runtimeState.value.lastEvent.event, "foreign-debug");
  assert.deepEqual(await f.instance.platformFor("codex").requestHostRestart({}), { accepted: false, reason: "native-helper-missing" });
  assert.equal(f.bridge.calls.length, 0);
});

test("watch 异常退出后轮询并指数退避重开，旧 watch 的迟到输出无效", async t => {
  const f = await fixture(t);
  const first = f.bridge.watches[0];
  first.onExit(new Error("watch failed"));
  assert.equal(first.closed, true);
  assert.ok(f.timer.delays().includes(1000));
  await f.timer.advance(1000);
  assert.equal(f.bridge.watches.length, 2);
  f.bridge.watches[1].onExit(null);
  assert.ok(f.timer.delays().includes(2000));
  const snapshots = f.bridge.calls.filter(call => call[0] === "snapshot").length;
  await f.timer.advance(2000);
  assert.equal(f.bridge.watches.length, 3);
  assert.ok(f.bridge.calls.filter(call => call[0] === "snapshot").length > snapshots);
  first.onSnapshot(snapshot([ours()], f.timer.now()));
  await flush();
  assert.equal(f.sessions.length, 0);
  f.bridge.watches[2].onSnapshot(snapshot([ours()], f.timer.now()));
  await flush();
  assert.equal(f.sessions.length, 1);
  f.bridge.watches[2].onExit(null);
  assert.ok(f.timer.delays().includes(4000));
  await f.timer.advance(4000);
  await f.timer.advance(30_000);
  f.bridge.watches[3].onSnapshot(snapshot([], f.timer.now()));
  f.bridge.watches[3].onExit(null);
  assert.ok(f.timer.delays().includes(1000));
});

test("单实例锁 0600，记录 pid/启动时间；存活持有者不可覆盖，死亡可回收", async t => {
  const home = await temporary(t);
  const path = join(home, "agent.lock");
  const calls = [];
  const options = { path, pid: 700, now: () => 1234, spawnImpl: fakeLockSpawn(calls), isAlive: () => true };
  const first = await acquireAgentLock(options);
  assertMode(await stat(path), 0o600);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { pid: 700, startedAt: 1234 });
  assert.equal(await acquireAgentLock({ ...options, pid: 701 }), null);
  assert.equal(calls[0].options.stdio.length, 4);
  assert.ok(Number.isInteger(calls[0].options.stdio[3]));
  await first.release();
  await first.release();
  await writeFile(path, JSON.stringify({ pid: 699, startedAt: 1 }));
  const recovered = await acquireAgentLock({ ...options, isAlive: pid => { assert.equal(pid, 699); return false; } });
  assert.equal(recovered.pid, 700);
  await recovered.release();
});

test("内核锁竞争或已有 agent 时直接返回，不读配置或启动 watch；损坏锁不覆盖", async t => {
  const home = await temporary(t);
  const path = join(home, "agent.lock");
  const result = await runAgent({ home, lockPath: path, helperPath: null, env: {},
    lockSpawnImpl: fakeLockSpawn([], process.platform === "darwin" ? 75 : 1), configStore: { loadV2() { throw new Error("must not load"); } } });
  assert.equal(result.running, false);
  assert.equal(result.reason, "already-running");
  await writeFile(path, "{bad");
  await assert.rejects(acquireAgentLock({ path, spawnImpl: fakeLockSpawn(), isAlive: () => false }), /锁文件损坏/);
  assert.equal(await readFile(path, "utf8"), "{bad");
});

test("状态返回 C4 完整形状及 package 版本；离线 status 验证锁和 attachment 身份", async t => {
  const home = await temporary(t);
  const lockPath = defaultAgentLockPath(home);
  await mkdir(dirname(lockPath), { recursive: true });
  await writeFile(lockPath, JSON.stringify({ pid: 700, startedAt: 1 }));
  const config = configStore();
  const target = ours();
  const runtimeState = stateStore({ agentPid: 700, startedAt: 1, codexKey: target.key, port: 51234, lastEvent: { event: "reopened", at: 2 } });
  const options = { home, hostPlatform: "darwin", nativeBridge: nativeBridge(snapshot([target])), helperPath: "/fake/helper", configStore: config, runtimeState, isAlive: () => true };
  const actual = await readAgentStatus(options);
  assert.deepEqual(actual, { available: true, version: AGENT_VERSION, pid: 700, autoRelaunch: true, nativeHelper: "ok",
    hosts: { codex: { id: "codex", displayName: "Codex", running: true, pid: 42, attached: true, port: 51234, proxyPort: 7890, lastEvent: { event: "reopened", at: 2 } } },
    codex: { running: true, pid: 42, attached: true, port: 51234, proxyPort: 7890 }, lastEvent: { event: "reopened", at: 2 } });
  assert.equal((await readAgentStatus({ ...options, isAlive: () => false })).codex.attached, false);
  assert.equal(getAgentStatus({ available: false }).pid, null);
  assert.equal((await readAgentStatus({ ...options, isAlive: () => false })).available, false);
});

test("fallback 通过假 ps 核实可执行路径/启动时间，模糊 argv 不接管；app 路径取环境优先", async () => {
  const executable = "/test/Fake Codex.app/Contents/MacOS/ChatGPT";
  const calls = [];
  const poll = createPollingSnapshot({ executable, now: () => 1000, platform: "darwin", execFileImpl: async (...args) => {
    calls.push(args);
    return { stdout: `42 Wed Oct 28 12:00:00 2026 ${executable} --remote-debugging-address=127.0.0.1 --remote-debugging-port=51234\n43 Wed Oct 28 12:00:01 2026 ${executable} --title='ambiguous value'\n44 Wed Oct 28 12:00:01 2026 ${executable}-helper\n` };
  } });
  const result = await poll();
  assert.equal(result.instances.length, 2);
  assert.equal(result.instances[0].key, `42:${Date.parse("Wed Oct 28 12:00:00 2026")}`);
  assert.equal(result.instances[1].arguments, null);
  assert.equal(result.observedAt, 1000);
  assert.equal(result.inputIdleMs, 0);
  assert.equal(calls[0][0], "/bin/ps");
  assert.equal(calls[0][2].env.LC_ALL, "C", "lstart 按 C locale 输出，中文系统下也能解析");
  assert.equal(resolveCodexAppPath({ env: { AGENT_COMPANION_CODEX_APP: "/test/Alternate.app" } }), "/test/Alternate.app");
  assert.equal(resolveCodexAppPath({ env: {} }), "/Applications/ChatGPT.app");
});

test("session 热更新失败也立即关闭 autoRelaunch，watch 同步失败仍轮询恢复", async t => {
  const bridge = nativeBridge();
  let watches = 0;
  const watch = bridge.watch.bind(bridge);
  bridge.watch = options => { if (++watches === 1) throw new Error("fake spawn failed"); return watch(options); };
  const f = await fixture(t, { nativeBridge: bridge });
  assert.equal(watches, 1);
  await f.timer.advance(1000);
  assert.equal(watches, 2);
  bridge.watches[0].onSnapshot(snapshot([ours()], f.timer.now()));
  await flush();
  f.sessions[0].applyConfig = async () => { throw new Error("apply failed"); };
  const next = { ...f.config.value, revision: 1, agent: { autoRelaunch: false } };
  await assert.rejects(f.update(next), /apply failed/);
  assert.equal(f.instance.getAgentStatus().autoRelaunch, false);
  bridge.watches[0].onSnapshot(snapshot([app(50, f.timer.now())], f.timer.now()));
  await flush();
  assert.equal(bridge.calls.some(call => call[0] === "quit"), false);
});

test("agent 启动配置失败会释放锁，内核锁错误不会冒充已运行", async t => {
  const home = await temporary(t);
  const options = { home, helperPath: null, env: {}, lockSpawnImpl: fakeLockSpawn(),
    configStore: { loadV2: async () => { throw new Error("bad config"); } }, isAlive: () => false };
  await assert.rejects(runAgent(options), /bad config/);
  assert.equal(await readFile(defaultAgentLockPath(home), "utf8"), "");
  await assert.rejects(acquireAgentLock({ path: defaultAgentLockPath(home), spawnImpl: fakeLockSpawn([], 64) }), { code: "AGENT_LOCK_FAILED" });
});

function fakeWatchdog({ fail = false } = {}) {
  const calls = [];
  return { calls, start: options => {
    if (fail) throw new Error("worker unavailable");
    const entry = { options, stops: 0 };
    calls.push(entry);
    return { stop: () => { entry.stops += 1; } };
  } };
}

test("主线程看门狗默认不启用；显式开启时透传阈值与 agent.log 路径，SIGTERM 正常退出前先停掉", async t => {
  const off = fakeWatchdog();
  const plain = await fixture(t, { startWatchdogImpl: off.start });
  await plain.instance.stop();
  assert.equal(off.calls.length, 0);

  const on = fakeWatchdog();
  const f = await fixture(t, { mainThreadWatchdog: { stallMs: 1234, intervalMs: 56 }, startWatchdogImpl: on.start, logDir: "~/logs" });
  assert.equal(on.calls.length, 1);
  const { onError, ...options } = on.calls[0].options;
  assert.deepEqual(options, { stallMs: 1234, intervalMs: 56, logPath: join(f.home, "logs", "agent.log") });
  assert.equal(typeof onError, "function");
  assert.equal(on.calls[0].stops, 0);
  f.processRef.emit("SIGTERM");
  await f.instance.stop();
  await flush();
  assert.equal(on.calls[0].stops, 1);
  assert.equal(f.processRef.exitCode, 0);
});

test("看门狗启动失败或线程出错只记警告，agent 照常运行；没有日志目录时 logPath 为 null", async t => {
  const warnings = [];
  const warnLogger = { ...logger, warn: message => warnings.push(message) };
  const broken = await fixture(t, { mainThreadWatchdog: true, startWatchdogImpl: fakeWatchdog({ fail: true }).start, logger: warnLogger });
  assert.equal(broken.instance.running, true);
  assert.match(warnings.join("\n"), /主线程看门狗启动失败：worker unavailable/);

  const watchdog = fakeWatchdog();
  await fixture(t, { mainThreadWatchdog: true, startWatchdogImpl: watchdog.start, logger: warnLogger });
  assert.equal(watchdog.calls[0].options.logPath, null);
  watchdog.calls[0].options.onError(new Error("worker crashed"));
  assert.match(warnings.join("\n"), /主线程看门狗异常：worker crashed/);
});

test("没拿到单实例锁时不启动看门狗；拿锁后启动失败会连同看门狗一起停止", async t => {
  const home = await temporary(t);
  const skipped = fakeWatchdog();
  const result = await runAgent({ home, helperPath: null, env: {}, mainThreadWatchdog: true, startWatchdogImpl: skipped.start,
    lockSpawnImpl: fakeLockSpawn([], process.platform === "darwin" ? 75 : 1), configStore: { loadV2() { throw new Error("must not load"); } } });
  assert.equal(result.running, false);
  assert.equal(skipped.calls.length, 0);

  const started = fakeWatchdog();
  await assert.rejects(runAgent({ home, helperPath: null, env: {}, mainThreadWatchdog: true, startWatchdogImpl: started.start,
    lockSpawnImpl: fakeLockSpawn(), isAlive: () => false, configStore: { loadV2: async () => { throw new Error("bad config"); } } }), /bad config/);
  assert.equal(started.calls.length, 1);
  assert.equal(started.calls[0].stops, 1);
});

test("自动更新接线：平台方法转给 updater，配置变化通知它；装好新版本后正常清理并以 75 退出", async t => {
  const exits = [];
  let created, configChanges = 0;
  const f = await fixture(t, {
    updater: undefined, exitImpl: code => exits.push(code),
    detectInstallImpl: async ({ hostPlatform }) => ({ channel: "homebrew", brew: "/opt/homebrew/bin/brew", hostPlatform }),
    updaterFactory: options => {
      created = options;
      return { started: false, stopped: false,
        async start() { this.started = true; }, status: () => ({ current: options.currentVersion, phase: "idle" }),
        check: async ({ manual }) => ({ checked: manual }), apply: () => ({ phase: "updating" }), acknowledge: async () => ({ notice: null }),
        applyConfig() { configChanges += 1; }, async stop() { this.stopped = true; } };
    }
  });
  assert.equal(created.currentVersion, AGENT_VERSION);
  assert.equal(created.install.hostPlatform, "darwin");
  assert.equal(created.getConfig(), f.config.value);
  assert.deepEqual(f.instance.getUpdateStatus(), { current: AGENT_VERSION, phase: "idle" });
  assert.deepEqual(await f.instance.checkForUpdates(), { checked: true });
  assert.deepEqual(f.instance.applyUpdate(), { phase: "updating" });
  assert.equal(await created.isMediaPlaying(), false, "没连上 Codex 时不算在播放");
  await f.update({ ...f.config.value, revision: 1, updates: { auto: false } });
  assert.equal(configChanges, 1);
  assert.equal(created.getConfig().updates.auto, false);
  created.restart();
  await f.instance.stop();
  await flush();
  assert.deepEqual(exits, [75]);
  assert.equal(f.processRef.exitCode, 75);
  assert.equal(f.watcherClosed(), true);
});

test("updater 启动失败不影响 agent", async t => {
  const f = await fixture(t, { updater: undefined, detectInstallImpl: async () => { throw new Error("detect failed"); } });
  assert.equal(f.instance.getUpdateStatus(), null);
  assert.equal(f.instance.getAgentStatus().available, true);
});

test("Antigravity 宿主只在显式开启时启动：拿到初始配置、跟着配置热更新、agent 停止时一起停", async t => {
  const created = [];
  const factory = options => {
    const host = { options, started: 0, stopped: 0, configs: [], async start() { host.started += 1; }, async stop() { host.stopped += 1; },
      async applyConfig(next) { host.configs.push(next); }, isMediaPlaying: async () => false,
      getStatus: () => ({ id: "antigravity", displayName: "Antigravity", attached: false, pid: null, port: null, proxyPort: null, lastEvent: null }) };
    created.push(host);
    return host;
  };
  const off = await fixture(t, { hostFactories: { antigravity: factory } });
  assert.equal(created.length, 0, "默认不开");
  await off.instance.stop();

  const f = await fixture(t, { hosts: { antigravity: { intervalMs: 5000 } }, hostFactories: { antigravity: factory } });
  assert.equal(created.length, 1);
  const [host] = created;
  assert.equal(host.started, 1);
  assert.equal(host.options.intervalMs, 5000);
  assert.equal(host.options.initialConfig, f.config.value);
  assert.equal(host.options.helperPath, "/fake/native");
  assert.equal(host.options.hostPlatform, "darwin");
  assert.equal(typeof host.options.platform.getAgentStatus, "function");
  const next = { ...f.config.value, revision: 7 };
  await f.update(next);
  assert.deepEqual(host.configs, [next]);
  await f.instance.stop();
  assert.equal(host.stopped, 1);
});

test("agent 重启后记住已处理/受保护的实例 key，不重复退出也不重复提醒", async t => {
  const notices = [];
  const runtimeState = stateStore();
  const stale = app(42, 900_000);
  const firstBridge = nativeBridge(snapshot([stale], 1_000_000));
  const first = await fixture(t, {
    nativeBridge: firstBridge, runtimeState,
    notifyImpl: async (_title, msg) => notices.push(msg)
  });
  assert.equal(firstBridge.calls.filter(call => call[0] === "quit").length, 0, "基线旧实例不退出");
  assert.equal(notices.length, 1);
  assert.deepEqual(runtimeState.value.handledKeys, [stale.key]);
  await first.instance.stop();

  // agent 重启后（例如自动更新或看门狗重启），同一实例不再触发退出也不再重复提醒。
  const secondBridge = nativeBridge(snapshot([stale], 1_000_500));
  const second = await fixture(t, {
    nativeBridge: secondBridge, runtimeState,
    notifyImpl: async (_title, msg) => notices.push(msg)
  });
  assert.equal(secondBridge.calls.filter(call => call[0] === "quit").length, 0);
  assert.equal(notices.length, 1);
  await second.instance.stop();

  // 场景 2：30s 窗口内刚启动但上次已被拒绝的实例，agent 重启后仍受持久化 handledKeys 保护，不二次退出。
  const freshState = stateStore();
  const freshApp = app(55, 999_000);
  const thirdBridge = nativeBridge(snapshot([freshApp], 1_000_000));
  const third = await fixture(t, { nativeBridge: thirdBridge, runtimeState: freshState });
  assert.equal(thirdBridge.calls.filter(call => call[0] === "quit").length, 1);
  assert.ok(freshState.value.handledKeys.includes(freshApp.key));
  await third.instance.stop();

  const fourthBridge = nativeBridge(snapshot([freshApp], 1_005_000));
  const fourth = await fixture(t, { nativeBridge: fourthBridge, runtimeState: freshState });
  assert.equal(fourthBridge.calls.filter(call => call[0] === "quit").length, 0, "窗口内已处理实例在重启后不再重复退出");
  await fourth.instance.stop();
});

test("以代理重启：拒绝时不改写配置；接受后持久化开启并透传探测端口；Antigravity 平台接线完整", async t => {
  const patches = [];
  const baseConfig = configStore();
  baseConfig.patch = async (patch, options) => {
    patches.push({ patch, options });
    if (baseConfig.failPatch) throw Object.assign(new Error("conflict"), { code: "CONFIG_CONFLICT" });
    baseConfig.value = { ...baseConfig.value, revision: baseConfig.value.revision + 1,
      launch: { ...baseConfig.value.launch, proxy: { ...baseConfig.value.launch.proxy, ...patch.launch?.proxy } } };
    return baseConfig.value;
  };
  const bridge = nativeBridge(snapshot([]));
  bridge.quit = async (options) => {
    bridge.calls.push(["quit", options]);
    bridge.value = snapshot([], 1_000_600);
    return { accepted: true };
  };
  const agyCreated = [];
  const f = await fixture(t, {
    nativeBridge: bridge, configStore: baseConfig, hosts: { antigravity: {} },
    hostFactories: { antigravity: (options) => {
      const host = {
        options, canRestart: true, proxyPort: 7895, attachment: { pid: 88, port: 9339 }, lastEvent: { event: "reopened", at: 1 },
        restarts: [],
        async start() {}, async stop() {}, async applyConfig() {}, isMediaPlaying: async () => false,
        async inspectProxy() { return { supported: true, running: true, proxyPort: null }; },
        async requestRestart(params) { host.restarts.push(params); return host.nextResult ?? { accepted: true }; },
        getStatus: () => ({ id: "antigravity", displayName: "Antigravity", attached: true, pid: 88, port: 9339, proxyPort: 7895, lastEvent: host.lastEvent })
      };
      agyCreated.push(host);
      return host;
    } }
  });
  // 让 Codex attach 以拿到注入给 session 的 platform 对象。
  bridge.watches[0].onSnapshot(snapshot([ours()], f.timer.now()));
  await flush();
  const codexPlatform = f.sessions[0].options.platform;
  assert.equal(codexPlatform.canRestartHost(), true);

  // 场景 1：宿主未运行被拒绝 -> 绝不能提前改写 launch.proxy.enabled。
  bridge.value = snapshot([], f.timer.now() + 1);
  assert.deepEqual(await codexPlatform.restartHostWithProxy({ proxyPort: 7891 }), { accepted: false, reason: "not-running" });
  assert.equal(patches.length, 0, "重启被拒时不能残留打开通过代理启动的配置副作用");
  assert.equal(baseConfig.value.launch.proxy.enabled, false);

  // 场景 2：接受重启 -> 透传探测过的 7891 给 launch，且持久化开启 proxy.enabled 与 port。
  bridge.value = snapshot([app(42, 999_000, ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=51234"])], f.timer.now() + 2);
  assert.deepEqual(await codexPlatform.restartHostWithProxy({ proxyPort: 7891 }), { accepted: true });
  assert.equal(patches.length, 1);
  assert.deepEqual(patches[0], { patch: { launch: { proxy: { enabled: true, port: 7891 } } }, options: { expectedRevision: 0 } });
  await f.timer.advance(300);
  await f.timer.advance(200);
  const launched = bridge.calls.find(call => call[0] === "launch");
  assert.ok(launched, "应以探测过的代理端口重开 Codex");
  assert.ok(launched[1].args.includes("--proxy-server=http://127.0.0.1:7891"));

  // 场景 3：Antigravity 平台接线——canRestartHost、inspectHostProxy、requestHostRestart 与 restartHostWithProxy。
  const agy = agyCreated[0];
  const agyPlatform = agy.options.platform;
  assert.equal(agyPlatform.canRestartHost(), true);
  assert.deepEqual(await agyPlatform.inspectHostProxy(), { supported: true, running: true, proxyPort: null });
  agy.nextResult = { accepted: false, reason: "busy" };
  baseConfig.value = { ...baseConfig.value, launch: { ...baseConfig.value.launch, proxy: { enabled: false, port: 7890 } } };
  assert.deepEqual(await agyPlatform.restartHostWithProxy({ proxyPort: 7899 }), { accepted: false, reason: "busy" });
  assert.equal(patches.length, 1, "Antigravity 被拒也不改写配置");

  // 场景 4：接受后若 patch 遇到 revision 冲突，重读配置重试一次；即便重试也失败，仍不推翻已接受的重启。
  agy.nextResult = { accepted: true };
  baseConfig.failPatch = true;
  assert.deepEqual(await agyPlatform.restartHostWithProxy({ proxyPort: 7899 }), { accepted: true });
  assert.equal(patches.length, 3, "CONFIG_CONFLICT 时应重读配置重试一次");
  assert.deepEqual(agy.restarts.at(-1), { reason: "proxy", proxyPort: 7899 });

  // 场景 5：缺少原生助手时 canRestartHost 为 false 且 restartHostWithProxy 直接返回 native-helper-missing。
  agy.canRestart = false;
  assert.equal(agyPlatform.canRestartHost(), false);
  assert.deepEqual(await agyPlatform.restartHostWithProxy({ proxyPort: 7899 }), { accepted: false, reason: "native-helper-missing" });
});
