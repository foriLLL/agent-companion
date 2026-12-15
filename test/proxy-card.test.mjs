import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { createService, probeLoopbackPort } from "../cards/proxy/service.mjs";
import { AgentCompanionService } from "../src/agent-companion-service.mjs";
import { BUILTIN_SERVICES } from "./helpers/builtin-cards.mjs";

const context = { signal: new AbortController().signal };
const loadConfig = async () => ({ launch: { proxy: { enabled: false, port: 7891 } } });

test("代理状态：未带代理启动时不探测端口，并告知能否一键重启", async () => {
  let probed = false;
  const service = createService({
    host: { id: "antigravity", displayName: "Antigravity" },
    inspectProxy: async () => ({ running: true, proxyPort: null, canRestart: true }),
    probePortImpl: async () => { probed = true; return true; }
  });
  assert.deepEqual(await service.methods.status({}, context), { app: "Antigravity", running: true, proxyPort: null, reachable: null, canRestart: true });
  assert.equal(probed, false);
});

test("代理状态：带代理启动时报告端口可连通性", async () => {
  const ports = [];
  const service = createService({
    host: { id: "codex", displayName: "Codex" },
    inspectProxy: async () => ({ running: true, proxyPort: 7890 }),
    probePortImpl: async (port) => { ports.push(port); return false; }
  });
  assert.deepEqual(await service.methods.status({}, context), { app: "Codex", running: true, proxyPort: 7890, reachable: false, canRestart: false });
  assert.deepEqual(ports, [7890]);
});

test("代理状态：不支持检测的系统直接返回 unsupported，不探测端口", async () => {
  const service = createService({
    host: { id: "codex", displayName: "Codex" },
    inspectProxy: async () => ({ supported: false, running: null, proxyPort: null, canRestart: true }),
    probePortImpl: async () => { throw new Error("不应探测"); }
  });
  assert.deepEqual(await service.methods.status({}, context),
    { supported: false, app: "Codex", running: null, proxyPort: null, reachable: null, canRestart: false });
});

test("代理状态：已取消的请求不返回结果", async () => {
  const controller = new AbortController();
  const service = createService({
    inspectProxy: async () => { controller.abort(new Error("cancelled")); return { running: true, proxyPort: 7890 }; },
    probePortImpl: async () => true
  });
  await assert.rejects(service.methods.status({}, { signal: controller.signal }), /cancelled/);
});

test("以代理重启：先探测配置里的代理端口，没响应就不重启", async () => {
  const restarts = [];
  const probes = [];
  let reachable = false;
  const service = createService({
    loadConfig, probePortImpl: async (port) => { probes.push(port); return reachable; },
    restartWithProxy: async (options) => { restarts.push(options); return { accepted: true }; }
  });
  assert.deepEqual(await service.methods.restart({}, context), { accepted: false, reason: "proxy-unreachable", proxyPort: 7891 });
  assert.deepEqual(restarts, [], "代理没开时重启只会让宿主断网");
  reachable = true;
  assert.deepEqual(await service.methods.restart(undefined, context), { accepted: true, proxyPort: 7891 });
  assert.deepEqual(probes, [7891, 7891]);
  assert.deepEqual(restarts, [{ proxyPort: 7891 }], "把刚刚探活通过的端口直接交给平台，消除二次读取竞态");
  await assert.rejects(service.methods.restart({ port: 1 }, context), { code: "RPC_INVALID_PARAMS" });
});

test("以代理重启：平台拒绝时原样返回原因；缺配置时按默认端口 7890", async () => {
  const service = createService({
    loadConfig: async () => null, probePortImpl: async (port) => port === 7890,
    restartWithProxy: async () => ({ accepted: false, reason: "busy" })
  });
  assert.deepEqual(await service.methods.restart({}, context), { accepted: false, reason: "busy", proxyPort: 7890 });
  const unsupported = createService({ loadConfig, probePortImpl: async () => true });
  assert.deepEqual(await unsupported.methods.restart({}, context), { accepted: false, reason: "unsupported", proxyPort: 7891 });
});

test("probeLoopbackPort 区分监听中与已关闭的本机端口", async () => {
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    assert.equal(await probeLoopbackPort(port), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(await probeLoopbackPort(port), false);
});

const rpcContext = { cardId: "proxy", generation: 1, targetId: "t", executionContextId: 1 };
const proxyConfig = { enabled: true, cards: { proxy: { enabled: true, settings: {} } }, launch: { proxy: { enabled: true, port: 7890 } } };

test("代理卡通过平台 RPC 路由：Codex 会话没有平台控制时按进程参数检测、不能重启", async () => {
  const service = new AgentCompanionService({ host: "codex",
    modules: BUILTIN_SERVICES,
    configStore: { loadV2: async () => proxyConfig },
    inspectProxy: async () => ({ running: false, proxyPort: null })
  });
  try {
    assert.deepEqual(await service.handleRpc("proxy.status", {}, rpcContext),
      { app: "Codex", running: false, proxyPort: null, reachable: null, canRestart: false });
  } finally {
    await service.dispose();
  }
});

test("代理卡在 Antigravity 会话里用平台给的检测与重启（api.app）", async () => {
  const calls = [];
  const platform = {
    inspectHostProxy: async () => ({ supported: true, running: true, proxyPort: null }),
    canRestartHost() { assert.equal(this, platform); return true; },
    restartHostWithProxy: async (options) => { calls.push(["restart", options]); return { accepted: true }; }
  };
  let current = proxyConfig;
  const service = new AgentCompanionService({
    modules: BUILTIN_SERVICES, host: "antigravity", platform,
    configStore: { loadV2: async () => current },
    inspectProxy: async () => { throw new Error("不应检测 Codex"); }
  });
  try {
    assert.deepEqual(await service.handleRpc("proxy.status", {}, rpcContext),
      { app: "Antigravity", running: true, proxyPort: null, reachable: null, canRestart: true });
    const server = net.createServer((socket) => socket.destroy());
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    try {
      current = { ...proxyConfig, launch: { proxy: { enabled: false, port } } };
      const result = await service.handleRpc("proxy.restart", {}, rpcContext);
      assert.deepEqual(result, { accepted: true, proxyPort: port });
      assert.deepEqual(calls, [["restart", { proxyPort: port }]]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await service.dispose();
  }
});
