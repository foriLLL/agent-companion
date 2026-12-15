import assert from "node:assert/strict";
import { link, mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { acquireRecoveryGuard, reclaimRecoveryGuard, recoverDeadLock, releaseRecoveryGuard, withFileLock } from "../src/core/fs/file-lock.mjs";
import { tempDir } from "./helpers/board.mjs";

// 多回收者交错竞争：用注入的 pid / 存活判断模拟多个进程，并在关键步骤之间挂起，逐一验证危险交错。
const DEAD = 4_000_001;
const DEAD_2 = 4_000_002;
const states = (dead) => (pid) => (dead.has(pid) ? "dead" : "alive");

/** 交错控制：某个 actor 走到指定步骤时挂起，直到测试放行。 */
function gate(name) {
  let release;
  let arrived;
  const reached = new Promise((resolve) => { arrived = resolve; });
  const opened = new Promise((resolve) => { release = resolve; });
  return {
    name,
    reached,
    release: () => release(),
    hook: async (step) => { if (step === name) { arrived(); await opened; } }
  };
}

async function writeOwner(path, pid) {
  // 与锁的发布方式一致：先写候选文件，再 hard-link 发布。
  const candidate = `${path}.${pid}.candidate`;
  await writeFile(candidate, JSON.stringify({ pid }), { mode: 0o600 });
  await link(candidate, path);
  await rm(candidate);
}

async function fixture(t) {
  const dir = await tempDir(t, "file-lock-race-");
  const path = join(dir, "data.json");
  return { dir, path, lockPath: `${path}.lock`, guardPath: `${path}.lock.recovery` };
}

const lockOwner = async (lockPath) => JSON.parse(await readFile(lockPath, "utf8")).pid;

test("两个回收者读到同一把死锁：先回收者删锁、新写入者建锁后，后到的回收者在 guard 内重新核对，绝不删除新锁", async (t) => {
  const { lockPath } = await fixture(t);
  await writeOwner(lockPath, DEAD);
  const processState = states(new Set([DEAD]));
  const late = gate("recover:inspected");
  // B 已在锁外读到「死锁」，挂起。
  const recovererB = recoverDeadLock(lockPath, { pid: 2002, processState, hooks: { step: late.hook } });
  await late.reached;
  // A 完整回收，W 随即建立新锁。
  assert.equal(await recoverDeadLock(lockPath, { pid: 2001, processState }), true);
  await writeOwner(lockPath, 3003);
  late.release();
  assert.equal(await recovererB, false, "B 进入 guard 后重新读取，看到的是活着的新锁");
  assert.equal(await lockOwner(lockPath), 3003, "新持有者的锁完好");
});

test("持有 guard 的回收者核对后、删除前挂起：其它回收者拿不到 guard，任何时刻至多一个回收者在临界区", async (t) => {
  const { lockPath, guardPath } = await fixture(t);
  await writeOwner(lockPath, DEAD);
  const processState = states(new Set([DEAD]));
  let inside = 0;
  let maxInside = 0;
  const holder = gate("recover:verified");
  const recover = (pid, paused = null) => recoverDeadLock(lockPath, { pid, processState, hooks: { step: async (name, details) => {
    if (name === "guard:acquired") maxInside = Math.max(maxInside, ++inside);
    if (name === "guard:released") inside -= 1;
    await paused?.(name, details);
  } } });
  const first = recover(2001, holder.hook);
  await holder.reached;
  // 其余回收者全部失败返回（guard 被活着的 2001 占用），也不会回收它。
  assert.deepEqual(await Promise.all([2002, 2003, 2004].map((pid) => recover(pid))), [false, false, false]);
  assert.equal((await readdir(guardPath)).length, 1, "活着的 guard 原样保留");
  assert.equal(await lockOwner(lockPath), DEAD, "死锁仍在：没有人越过 guard 删除");
  holder.release();
  assert.equal(await first, true);
  assert.equal(maxInside, 1);
  assert.equal(inside, 0);
  await assert.rejects(stat(lockPath), { code: "ENOENT" });
  await assert.rejects(stat(guardPath), { code: "ENOENT" }, "释放后不留 guard");
});

test("guard 持有者崩溃：两个回收者同时回收死 guard，只有一个能移走唯一 owner 条目，另一个不会误删随后建立的新 guard", async (t) => {
  const { lockPath, guardPath, dir } = await fixture(t);
  await writeOwner(lockPath, DEAD);
  // 崩溃的回收者留下的新式 guard。
  const crashed = await acquireRecoveryGuard(guardPath, { pid: DEAD_2 });
  assert.ok(crashed);
  const processState = states(new Set([DEAD, DEAD_2]));
  const slow = gate("guard:reclaim-inspected");
  const reclaimerB = reclaimRecoveryGuard(guardPath, { pid: 2002, processState, hooks: { step: slow.hook } });
  await slow.reached;
  // A 回收死 guard；C 紧接着取得新 guard 并保持。
  await reclaimRecoveryGuard(guardPath, { pid: 2001, processState });
  const guardC = await acquireRecoveryGuard(guardPath, { pid: 2003, processState });
  assert.ok(guardC, "死 guard 回收后其他回收者可以取得 guard");
  slow.release();
  await reclaimerB;
  assert.deepEqual(await readdir(guardPath), [guardC.entry], "B 迟到的回收没有动 C 的 guard");
  // C 仍是唯一持有者：此时其它回收者拿不到 guard。
  assert.equal(await acquireRecoveryGuard(guardPath, { pid: 2004, processState }), null);
  await releaseRecoveryGuard(guardC);
  await assert.rejects(stat(guardPath), { code: "ENOENT" });
  assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".tmp")), [], "不留临时目录或回收中转文件");
});

test("释放 guard 与新回收者交错：释放者移除自己的条目后，新回收者接管，释放者的 rmdir 因非空失败，不误删", async (t) => {
  const { guardPath } = await fixture(t);
  const processState = states(new Set());
  const mine = await acquireRecoveryGuard(guardPath, { pid: 2001, processState });
  const releasing = gate("guard:released");
  // 释放者移走自己的条目（目录变空）后、rmdir 之前挂起。
  const release = releaseRecoveryGuard(mine, { pid: 2001, processState, hooks: { step: releasing.hook } });
  await releasing.reached;
  // 新回收者接管：POSIX 直接 rename 覆盖空目录；Windows 先由回收步骤删掉空目录，再取一次。
  const next = await acquireRecoveryGuard(guardPath, { pid: 2002, processState })
    ?? await acquireRecoveryGuard(guardPath, { pid: 2002, processState });
  assert.ok(next);
  releasing.release();
  await release;
  assert.deepEqual(await readdir(guardPath), [next.entry], "旧持有者的 rmdir 因非空失败，新 guard 完好");
  await releaseRecoveryGuard(next);
  await assert.rejects(stat(guardPath), { code: "ENOENT" });
});

test("锁外预检读到死锁、锁内已被他人换成另一把死锁：按锁内重新读取的 inode 删除，不会删到再之后建立的活锁", async (t) => {
  const { lockPath } = await fixture(t);
  await writeOwner(lockPath, DEAD);
  const processState = states(new Set([DEAD, DEAD_2]));
  const verified = gate("recover:verified");
  const recoverer = recoverDeadLock(lockPath, { pid: 2001, processState, hooks: { step: verified.hook } });
  await verified.reached;
  // guard 内核对过后、删除前，锁文件不可能被别的回收者改动（它们拿不到 guard）；直接验证 inode 核对生效：
  // 人为把锁换成活锁（模拟任何越过协议的写入），回收者不得删除它。
  await rm(lockPath);
  await writeOwner(lockPath, 3003);
  verified.release();
  assert.equal(await recoverer, false);
  assert.equal(await lockOwner(lockPath), 3003);
});

test("压力：多个模拟进程反复在死锁 / 死 guard 之上竞争 withFileLock，临界区从不重叠、活锁从不被删", { timeout: 30_000 }, async (t) => {
  const { path, lockPath, guardPath, dir } = await fixture(t);
  const dead = new Set([DEAD]);
  const processState = states(dead);
  let inside = 0;
  let overlaps = 0;
  let entered = 0;
  const jitter = () => new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 3)));
  const hooks = { step: async () => { await jitter(); } };
  for (let round = 0; round < 6; round += 1) {
    // 每一轮先留下崩溃进程的主锁与 guard。
    await rm(lockPath, { force: true });
    await rm(guardPath, { recursive: true, force: true });
    await writeOwner(lockPath, DEAD);
    if (round % 2 === 0) assert.ok(await acquireRecoveryGuard(guardPath, { pid: DEAD }));
    await Promise.all(Array.from({ length: 6 }, (_, index) => withFileLock(path, async () => {
      inside += 1;
      entered += 1;
      if (inside > 1) overlaps += 1;
      assert.equal(await lockOwner(lockPath), 5000 + index, "临界区内锁文件属于自己");
      await jitter();
      inside -= 1;
    }, { pid: 5000 + index, processState, hooks, timeoutMs: 10_000 })));
  }
  assert.equal(overlaps, 0);
  assert.equal(entered, 36);
  await assert.rejects(stat(lockPath), { code: "ENOENT" });
  await assert.rejects(stat(guardPath), { code: "ENOENT" });
  assert.deepEqual((await readdir(dir)).filter((name) => name !== "data.json"), [], "不留锁、guard 或临时文件");
});

test("只删除自己发布的锁：锁被（越过协议地）换成别人的锁时，释放不删除它", async (t) => {
  const { path, lockPath } = await fixture(t);
  await withFileLock(path, async () => {
    await rm(lockPath);
    await writeOwner(lockPath, 3003);
  }, { processState: states(new Set()) });
  assert.equal(await lockOwner(lockPath), 3003);
});

test("旧版本的文件 guard 与新式目录 guard 互斥：文件 guard 存在时取不到目录 guard，目录 guard 存在时旧版的独占创建失败", async (t) => {
  const { guardPath } = await fixture(t);
  await writeFile(guardPath, JSON.stringify({ pid: process.pid }), { mode: 0o600 });
  assert.equal(await acquireRecoveryGuard(guardPath, { pid: 2001 }), null);
  assert.equal(JSON.parse(await readFile(guardPath, "utf8")).pid, process.pid, "活着的旧式 guard 原样保留");
  await rm(guardPath);
  const guard = await acquireRecoveryGuard(guardPath, { pid: 2001 });
  await assert.rejects(open(guardPath, "wx"), { code: "EEXIST" }, "旧版本的 open(wx) 视为已被占用");
  await assert.rejects(rm(guardPath), (error) => ["EISDIR", "ERR_FS_EISDIR", "EPERM"].includes(error.code), "旧版本的 unlink 删不掉目录 guard");
  await releaseRecoveryGuard(guard);
  await mkdir(guardPath);
  assert.ok(await acquireRecoveryGuard(guardPath, { pid: 2002 }) ?? await acquireRecoveryGuard(guardPath, { pid: 2002 }), "空目录等同空闲");
});

// ---- Stage 1 CR 第 2 轮回归：释放自己持有的锁不吞 EPERM / EACCES / EBUSY ----

import * as realFs from "node:fs/promises";

/** 对指定路径的 unlink 先失败 failures 次（code），之后正常。 */
function flakyFs(target, code, failures) {
  let left = failures;
  const calls = { unlink: 0 };
  const fs = { ...realFs, unlink: async (path) => {
    if (path === target()) {
      calls.unlink += 1;
      if (left > 0) { left -= 1; throw Object.assign(new Error(`${code}: busy`), { code }); }
    }
    return realFs.unlink(path);
  } };
  return { fs, calls };
}

test("释放主锁遇到暂时性 EPERM / EBUSY：有限重试并复核身份后删除；不会留下一把属于活进程的锁", async (t) => {
  for (const code of ["EPERM", "EACCES", "EBUSY"]) {
    const { path, lockPath } = await fixture(t);
    const { fs, calls } = flakyFs(() => lockPath, code, 2);
    assert.equal(await withFileLock(path, async () => "ok", { fs, releaseDelays: [1, 1, 1] }), "ok");
    assert.equal(calls.unlink, 3, `${code}：两次失败后第三次成功`);
    await assert.rejects(stat(lockPath), { code: "ENOENT" });
  }
});

test("释放主锁持续失败：明确抛 LOCK_RELEASE_FAILED；操作本身失败时保留原错误并附 lockReleaseError", async (t) => {
  const { path, lockPath } = await fixture(t);
  const { fs } = flakyFs(() => lockPath, "EPERM", 100);
  await assert.rejects(withFileLock(path, async () => "ok", { fs, releaseDelays: [1, 1] }), (error) => {
    assert.equal(error.code, "LOCK_RELEASE_FAILED");
    assert.equal(error.cause.code, "EPERM");
    return true;
  });
  await stat(lockPath);
  await rm(lockPath);
  const original = Object.assign(new Error("写入冲突"), { code: "REVISION_CONFLICT" });
  await assert.rejects(withFileLock(path, async () => { throw original; }, { fs, releaseDelays: [1] }), (error) => {
    assert.equal(error, original, "操作的错误优先，不被释放错误覆盖");
    assert.equal(error.lockReleaseError.code, "LOCK_RELEASE_FAILED");
    return true;
  });
  // 不可重试的错误直接上报，不重试。
  await rm(lockPath);
  const { fs: hard, calls } = flakyFs(() => lockPath, "EIO", 100);
  await assert.rejects(withFileLock(path, async () => "ok", { fs: hard, releaseDelays: [1, 1, 1] }), { code: "LOCK_RELEASE_FAILED" });
  assert.equal(calls.unlink, 1);
});

test("释放主锁前复核身份：重试期间锁被换成别人的，停止删除", async (t) => {
  const { path, lockPath } = await fixture(t);
  let swapped = false;
  const fs = { ...realFs, unlink: async (target) => {
    if (target === lockPath && !swapped) {
      swapped = true;
      await realFs.rm(lockPath);
      await writeOwner(lockPath, 3003);
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    }
    return realFs.unlink(target);
  } };
  assert.equal(await withFileLock(path, async () => "ok", { fs, releaseDelays: [1, 1] }), "ok");
  assert.equal(await lockOwner(lockPath), 3003, "别人的新锁完好");
});

test("释放 guard 条目：暂时性错误重试后成功；持续失败抛 LOCK_RELEASE_FAILED 而不是静默留下活 guard", async (t) => {
  const { guardPath } = await fixture(t);
  const guard = await acquireRecoveryGuard(guardPath, { pid: 2001 });
  const entry = () => join(guardPath, guard.entry);
  const flaky = flakyFs(entry, "EBUSY", 2);
  await releaseRecoveryGuard(guard, { fs: flaky.fs, releaseDelays: [1, 1, 1] });
  await assert.rejects(stat(guardPath), { code: "ENOENT" });
  const second = await acquireRecoveryGuard(guardPath, { pid: 2001 });
  const stuck = flakyFs(() => join(guardPath, second.entry), "EPERM", 100);
  await assert.rejects(releaseRecoveryGuard(second, { fs: stuck.fs, releaseDelays: [1] }), { code: "LOCK_RELEASE_FAILED" });
  assert.equal((await readdir(guardPath)).length, 1);
});

// Stage 2 CR P1-15：guard 释放时身份复核（lstat）遇到 EBUSY 也纳入有限重试，用尽后包装为 LOCK_RELEASE_FAILED。
test("释放 guard 条目：身份复核 lstat 报 EBUSY 时有限重试，恢复后照常释放；持续失败报 LOCK_RELEASE_FAILED", async (t) => {
  const { guardPath } = await fixture(t);
  const realFs = await import("node:fs/promises");
  const lstatFlaky = (target, failures) => {
    let left = failures;
    let calls = 0;
    return {
      get calls() { return calls; },
      fs: { ...realFs, lstat: async (path, ...rest) => {
        if (path === target() && left > 0) { left -= 1; calls += 1; throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); }
        return realFs.lstat(path, ...rest);
      } }
    };
  };
  const guard = await acquireRecoveryGuard(guardPath, { pid: 2101 });
  const flaky = lstatFlaky(() => join(guardPath, guard.entry), 2);
  await releaseRecoveryGuard(guard, { fs: flaky.fs, releaseDelays: [1, 1, 1] });
  assert.equal(flaky.calls, 2, "lstat 的暂时性错误重试了");
  await assert.rejects(stat(guardPath), { code: "ENOENT" }, "重试后释放成功");
  const second = await acquireRecoveryGuard(guardPath, { pid: 2101 });
  const stuck = lstatFlaky(() => join(guardPath, second.entry), 100);
  await assert.rejects(releaseRecoveryGuard(second, { fs: stuck.fs, releaseDelays: [1, 1] }), (error) => {
    assert.equal(error.code, "LOCK_RELEASE_FAILED");
    assert.equal(error.cause.code, "EBUSY");
    return true;
  });
  assert.equal(stuck.calls, 3, "有限次数：首次 + 2 次重试");
});
