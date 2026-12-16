import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { registerHost, unregisterHost } from "../src/adapters/index.mjs";
import { AgentCompanionService } from "../src/agent-companion-service.mjs";
import { runAgent } from "../src/agent/main.mjs";
import { invokeAction } from "../src/core/actions/index.mjs";
import { boardActions } from "../src/core/board/actions.mjs";
import { createHostRuntimes } from "../src/core/host-runtime.mjs";
import { validateHostDescriptor } from "../src/core/host-contract.mjs";
import { normalizeCompanionConfigV2 } from "../src/companion-config.mjs";
import { cdpTargetSpec } from "../src/transports/cdp/targets.mjs";
import { BUILTIN_SERVICES } from "./helpers/builtin-cards.mjs";
import { configStore, fakeLockSpawn, logger, stateStore, temporary } from "./helpers/agent.mjs";

const HOST = "fake-harness";
const ID = "fake-thread-00000001";

// 一个没有 CDP、没有进程、没有 DOM 的宿主：只有会话数据源（内存）与一个什么也不控制的驱动。
function fakeSource() {
  const sessions = new Map([[ID, { status: "running", activity: "运行 npm test", title: "假宿主任务", turnAt: 1000, plan: { steps: [{ text: "接入", status: "in_progress" }] } }]]);
  return {
    sessions,
    async canonicalId(id) { return id; },
    async aliases() { return []; },
    async projectOf() { return null; },
    async titles() { return new Map([...sessions].map(([id, value]) => [id, value.title])); },
    async status(id) { const value = sessions.get(id); return value ? { status: value.status, updatedAt: 1000, turnAt: value.turnAt, activity: value.activity, summary: null } : { status: "missing" }; },
    async plan(id) { return sessions.get(id)?.plan ?? null; },
    async trace() { return { model: "fake", contextWindow: null, turns: [{ start: 1000, end: null, status: "running", segments: [{ lane: "shell", start: 1000, end: null, label: "npm test" }] }] }; },
    async stamp(id) { return JSON.stringify(sessions.get(id) ?? null); },
    async fingerprint(ids) { return JSON.stringify(ids.map((id) => sessions.get(id) ?? null)); },
    async listRecentUserSessions() { return []; }
  };
}

function registerFakeHarness(t) {
  const source = fakeSource();
  const descriptor = validateHostDescriptor({
    id: HOST, displayName: "Fake Harness",
    capabilities: { sessions: true, sessionTrace: true, sessionPlan: true, sessionDiscovery: true }
  });
  registerHost({ ...descriptor, descriptor, enabledByDefault: false, createSessions: () => source });
  t.after(() => unregisterHost(HOST));
  return { descriptor, source };
}

function fakeDriver() {
  const driver = {
    started: 0, stopped: 0, configs: [],
    async start() { driver.started += 1; },
    async stop() { driver.stopped += 1; },
    async applyConfig(config) { driver.configs.push(config.revision); },
    async isMediaPlaying() { return false; },
    getStatus: ({ available }) => ({ id: HOST, displayName: "Fake Harness", attached: available, pid: null, port: null, proxyPort: null, lastEvent: null })
  };
  return driver;
}

test("假宿主不提供 CDP 描述：注册成功，传输层明确拒绝（UNSUPPORTED），Core 不要求任何桌面 / 页面字段", (t) => {
  const { descriptor } = registerFakeHarness(t);
  assert.equal(descriptor.isAppTarget, undefined);
  assert.equal(descriptor.isMainProcess, undefined);
  assert.throws(() => cdpTargetSpec(descriptor), { code: "UNSUPPORTED" });
});

test("Core 宿主编排：Map<hostId, HostRuntime> 启动、下发配置、汇总状态、停止，与具体宿主无关", async () => {
  const runtimes = createHostRuntimes({ logger });
  const driver = fakeDriver();
  assert.equal(await runtimes.add(HOST, driver), true);
  await runtimes.applyConfig({ revision: 3 });
  assert.deepEqual(runtimes.statuses(), { [HOST]: { id: HOST, displayName: "Fake Harness", attached: true, pid: null, port: null, proxyPort: null, lastEvent: null } });
  assert.equal(await runtimes.isMediaPlaying(), false);
  const broken = { ...fakeDriver(), async start() { throw new Error("起不来"); } };
  assert.equal(await runtimes.add("broken", broken), false, "一个宿主启动失败只影响它自己");
  assert.deepEqual(runtimes.ids(), [HOST]);
  await runtimes.stop();
  assert.deepEqual([driver.started, driver.configs, driver.stopped], [1, [3], 1]);
});

// 按 macOS 常驻 agent 语义（POSIX 文件锁）运行，与 agent-main.test.mjs 一致；Windows 常驻流程见 agent-windows.test.mjs。
const posixAgent = { skip: process.platform === "win32" && "常驻 agent 按 macOS 语义测试（POSIX 文件锁）" };

test("常驻 agent 只开假宿主（关掉 Codex）也能完整启动：按注册表遍历创建驱动，状态与运行态都按 hostId 隔离", posixAgent, async (t) => {
  registerFakeHarness(t);
  const home = await temporary(t);
  const processRef = new EventEmitter();
  processRef.pid = 4242;
  const driver = fakeDriver();
  let received;
  const runtimeState = stateStore();
  const instance = await runAgent({
    home, hostPlatform: "darwin", helperPath: null, configStore: configStore(), runtimeState, logger, processRef,
    isAlive: () => false, lockSpawnImpl: fakeLockSpawn(), updater: false, cards: false, skillsSync: false,
    watchConfig: async () => ({ close: async () => {} }),
    hosts: { codex: false, [HOST]: true },
    hostFactories: { [HOST]: (options) => { received = options; return driver; } }
  });
  t.after(() => instance.stop());
  assert.equal(instance.running, true);
  assert.deepEqual(instance.hosts.ids(), [HOST]);
  assert.equal(received.hostAdapter.id, HOST);
  assert.equal(typeof received.platform.getAgentStatus, "function");
  const status = instance.platformFor(HOST).getAgentStatus();
  assert.deepEqual(Object.keys(status.hosts), [HOST]);
  assert.equal(status.hostStatus.id, HOST);
  assert.deepEqual(status.codex, { running: false, pid: null, attached: false, port: null, proxyPort: null }, "旧状态字段只是派生视图");
  await instance.stop();
  assert.equal(driver.stopped, 1);
  assert.equal(runtimeState.value.agentPid, null);
});

test("服务注册与看板：假宿主的卡片按能力过滤，任务卡片经 api.board 读写看板；CLI 动作执行同一份控制面", async (t) => {
  const { source } = registerFakeHarness(t);
  const dataRoot = await temporary(t);
  const config = normalizeCompanionConfigV2({});
  const service = new AgentCompanionService({ host: HOST, modules: BUILTIN_SERVICES, configStore: { loadV2: async () => config }, logger, dataRoot });
  t.after(() => service.dispose());
  // 没有 proxyLaunch / mediaIntercept / quota 的宿主上，代理、Emby、红果与额度卡不出现；任务看板只需要会话数据源，待办不依赖宿主能力。
  assert.deepEqual(service.manifests.map((manifest) => manifest.id), ["tasks", "todo"]);
  assert.equal(service.hostInfo.id, HOST);
  const context = { cardId: "tasks", generation: 1, targetId: "page", executionContextId: 1 };
  const added = await service.handleRpc("tasks.add", { threadId: ID }, context);
  assert.deepEqual(added.tasks.map((task) => [task.threadId, task.name, task.activity?.label, task.plan?.steps[0].text]), [[ID, "假宿主任务", "运行 npm test", "接入"]]);
  assert.equal(added.hostId, HOST);
  const trace = await service.handleRpc("tasks.trace", { threadId: ID }, context);
  assert.equal(trace.turns[0].segments[0].label, "npm test");
  await assert.rejects(service.handleRpc("tasks.open", { threadId: ID }, context), { code: "UNSUPPORTED" }, "没有深链能力的宿主不能从后台打开会话");

  // CLI / Skill 走 Card Action：与 RPC 共用同一个控制面与看板文件。
  const board = service.hostApi.board;
  const renamed = await invokeAction(boardActions, "rename", { api: { board }, params: { ref: ID, name: "Agent 改的名字", ifRevision: added.revision } });
  assert.equal(renamed.task.name, "Agent 改的名字");
  assert.equal((await service.handleRpc("tasks.list", {}, context)).tasks[0].name, "Agent 改的名字");
  source.sessions.get(ID).status = "archived";
  const reconciled = await service.handleRpc("tasks.reconcile", {}, context);
  assert.deepEqual(reconciled.archived, [ID]);
  assert.match(board.paths.board, new RegExp(`task-board-${HOST}\\.v2\\.json$`), "看板文件按宿主分开");
});
