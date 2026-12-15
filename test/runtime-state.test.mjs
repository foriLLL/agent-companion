import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RuntimeState, mergeHostState, normalizeRuntimeState, readHostState } from "../src/runtime-state.mjs";
import { assertMode } from "./helpers/permissions.mjs";

async function withTempDir(run) {
  const dir = await mkdtemp(join(tmpdir(), "runtime-state-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("normalizeRuntimeState 丢弃无效端口", () => {
  assert.equal(normalizeRuntimeState({ port: 0 }), null);
  assert.equal(normalizeRuntimeState({ port: 70_000 }), null);
  assert.equal(normalizeRuntimeState(null), null);
  assert.deepEqual(normalizeRuntimeState({ port: 5000, codexPid: -1, daemonPid: 3, startedAt: "x" }), {
    port: 5000,
    codexPid: null,
    daemonPid: 3,
    startedAt: null, agentPid: null, lastAttemptAt: 0, lastEvent: null, codexKey: null,
    handledKeys: [], antigravityHandledKeys: [],
    hosts: {
      codex: { port: 5000, pid: null, key: null, lastAttemptAt: 0, lastEvent: null, handledKeys: [] }
    }
  });
});

test("save 写入 0600 并可 load 回读", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "runtime.json");
    const state = new RuntimeState({ path });
    await state.save({ port: 51234, codexPid: 42, daemonPid: 7, startedAt: 1000 });

    const info = await stat(path);
    assertMode(info, 0o600);

    const loaded = await state.load();
    assert.deepEqual(loaded, {
      port: 51234, codexPid: 42, daemonPid: 7, startedAt: 1000, agentPid: null, lastAttemptAt: 0, lastEvent: null, codexKey: null,
      handledKeys: [], antigravityHandledKeys: [],
      hosts: {
        codex: { port: 51234, pid: 42, key: null, lastAttemptAt: 0, lastEvent: null, handledKeys: [] }
      }
    });
  });
});

test("load 缺失文件返回 null，损坏内容返回 null", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "runtime.json");
    const state = new RuntimeState({ path });
    assert.equal(await state.load(), null);

    await state.save({ port: 6000 });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path, "{ not json", "utf8");
    assert.equal(await state.load(), null);
  });
});

test("save 无有效端口时抛错", async () => {
  await withTempDir(async (dir) => {
    const state = new RuntimeState({ path: join(dir, "runtime.json") });
    await assert.rejects(state.save({ port: 0 }), /缺少有效端口/);
  });
});

test("clear 幂等删除", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "runtime.json");
    const state = new RuntimeState({ path });
    await state.save({ port: 6000 });
    await state.clear();
    await state.clear();
    assert.equal(await state.load(), null);
  });
});

test("pidIsAlive：存活/不存在/无权限的判定", async () => {
  const { pidIsAlive } = await import("../src/runtime-state.mjs");
  assert.equal(pidIsAlive(0), false);
  assert.equal(pidIsAlive(-1), false);
  assert.equal(pidIsAlive(1234, () => {}), true); // kill 成功 = 存活
  assert.equal(pidIsAlive(1234, () => { const e = new Error("no"); e.code = "ESRCH"; throw e; }), false);
  assert.equal(pidIsAlive(1234, () => { const e = new Error("perm"); e.code = "EPERM"; throw e; }), true);
});


test("agent 无 Codex 时仍保存 agentPid/冷却时间/事件；读取旧文件补齐字段", async () => {
  await withTempDir(async dir => {
    const state = new RuntimeState({ path: join(dir, "runtime.json") });
    await state.save({ port: null, agentPid: 8, lastAttemptAt: 1234, lastEvent: { event: "attempt", at: 1234 }, codexKey: null });
    const loaded = await state.load();
    assert.equal(loaded.port, null);
    assert.equal(loaded.agentPid, 8);
    assert.equal(loaded.lastAttemptAt, 1234);
    assert.deepEqual(loaded.lastEvent, { event: "attempt", at: 1234 });
    assertMode(await stat(state.path), 0o600);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(state.path, JSON.stringify({ port: 51234, daemonPid: 9 }));
    assert.equal((await state.load()).lastAttemptAt, 0);
    assert.equal((await state.load()).agentPid, null);
    assert.deepEqual((await state.load()).handledKeys, []);
    // handledKeys 与 antigravityHandledKeys 过滤非法值、去重并保留最近 32 条。
    const many = Array.from({ length: 40 }, (_, i) => `${i + 1}:1000`);
    await state.save({ port: null, agentPid: 8, handledKeys: ["bad", "1:1000", ...many, "1:1000"], antigravityHandledKeys: ["99:2000", "invalid"] });
    const withKeys = await state.load();
    assert.equal(withKeys.handledKeys.length, 32);
    assert.equal(withKeys.handledKeys[0], "9:1000");
    assert.equal(withKeys.handledKeys.at(-1), "40:1000");
    assert.deepEqual(withKeys.antigravityHandledKeys, ["99:2000"]);
    assert.deepEqual(withKeys.hosts.codex.handledKeys.at(-1), "40:1000");
    assert.deepEqual(withKeys.hosts.antigravity.handledKeys, ["99:2000"]);
  });
});

test("hosts[hostId] 通用存储支持任意新宿主并兼容迁移旧顶层字段", async () => {
  await withTempDir(async (dir) => {
    const { writeFile } = await import("node:fs/promises");
    const state = new RuntimeState({ path: join(dir, "runtime.json") });
    // 旧格式文件（无 hosts 字段）加载后自动迁移至 hosts.codex / hosts.antigravity。
    await writeFile(state.path, JSON.stringify({
      agentPid: 12,
      port: 51234,
      codexPid: 88,
      codexKey: "88:1000",
      lastAttemptAt: 500,
      lastEvent: { event: "reopened", at: 600 },
      handledKeys: ["88:1000", "89:2000"],
      antigravityHandledKeys: ["90:3000"]
    }));
    const migrated = await state.load();
    assert.deepEqual(readHostState(migrated, "codex"), {
      port: 51234, pid: 88, key: "88:1000", lastAttemptAt: 500,
      lastEvent: { event: "reopened", at: 600 }, handledKeys: ["88:1000", "89:2000"]
    });
    assert.deepEqual(readHostState(migrated, "antigravity").handledKeys, ["90:3000"]);

    // 新宿主（如 t3-code）按 hosts[hostId] 独立读写，不影响已有宿主。
    const withT3 = mergeHostState(migrated, "t3-code", {
      port: 9444, pid: 321, key: "321:5000",
      lastEvent: { event: "attached", at: 700 },
      handledKeys: ["321:5000"]
    });
    await state.save(withT3);
    const reloaded = await state.load();
    assert.deepEqual(readHostState(reloaded, "t3-code"), {
      port: 9444, pid: 321, key: "321:5000", lastAttemptAt: 0,
      lastEvent: { event: "attached", at: 700 }, handledKeys: ["321:5000"]
    });
    assert.deepEqual(readHostState(reloaded, "codex").handledKeys, ["88:1000", "89:2000"]);
    assert.deepEqual(readHostState(reloaded, "antigravity").handledKeys, ["90:3000"]);
    // 非法宿主键（大写/含路径字符）被丢弃。
    const filtered = normalizeRuntimeState({ agentPid: 1, hosts: { BadHost: { port: 1234 }, "t3-code": { port: 9444 } } });
    assert.equal(Object.hasOwn(filtered.hosts, "BadHost"), false);
    assert.equal(filtered.hosts["t3-code"].port, 9444);
  });
});
