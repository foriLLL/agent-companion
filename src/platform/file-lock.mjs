import { randomUUID } from "node:crypto";
import { link, mkdir, open, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

// 跨进程文件锁：<path>.lock 以「先写好 owner PID 的临时文件，再原子 hard-link 发布」的方式建立，
// 异常退出不会留下归属不明的空锁；只有能证明 owner 已退出（kill(pid, 0) 返回 ESRCH）的锁才会被回收。
// 用于多个进程（Codex 注入版的后台服务、Paseo 插件、Swift App）同时读改写同一份数据文件。

const EMPTY_GUARD_STALE_MS = 10_000;
const RETRY_DELAY_MS = 20;

async function hasDeadLockOwner(path) {
  let file;
  try {
    file = await open(path, "r");
    if ((await file.stat()).size > 128) return false;
    const { pid } = JSON.parse(await file.readFile("utf8"));
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
    try { process.kill(pid, 0); }
    catch (error) { return error.code === "ESRCH"; }
    return false;
  } catch { return false; }
  finally { await file?.close(); }
}

async function removeIfDeadOwner(path) {
  if (await hasDeadLockOwner(path)) await unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
}

async function recoverDeadLock(path) {
  // 只回收可证明已经退出的 PID。空文件、损坏内容、权限不足和 PID 重用均保守等待。
  if (!await hasDeadLockOwner(path)) return;
  // 多个回收者必须串行并重新读取；否则第二个回收者可能误删第一个回收后新写入者
  // 刚建立的锁。guard 用独占创建 + owner PID 实现（Windows/Linux/macOS 通用），
  // 回收者自身崩溃留下的 guard 同样按「owner 已退出」回收，下一轮重试。
  const guardPath = `${path}.recovery`;
  let guard;
  try {
    guard = await open(guardPath, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    await removeIfDeadOwner(guardPath);
    // 创建后、写入 PID 前崩溃会留下空 guard：超过宽限期仍为空才视为遗留。
    const info = await stat(guardPath).catch(() => null);
    if (info?.size === 0 && Date.now() - info.mtimeMs > EMPTY_GUARD_STALE_MS) await unlink(guardPath).catch(() => {});
    return;
  }
  try {
    await guard.writeFile(JSON.stringify({ pid: process.pid }));
    await guard.sync();
    await removeIfDeadOwner(path);
  } finally {
    await guard.close();
    await unlink(guardPath).catch(() => {});
  }
}

/**
 * 持有 <path>.lock 期间执行 operation。等待超过 timeoutMs 时抛 onTimeout() 返回的错误
 * （缺省为 code FILE_LOCKED 的 Error）。同一进程内的并发调用也通过同一把文件锁串行。
 */
export async function withFileLock(path, operation, {
  timeoutMs = 3000,
  randomUUIDImpl = randomUUID,
  onTimeout = () => Object.assign(new Error("文件正被其他进程写入，请稍后重试"), { code: "FILE_LOCKED", retryable: true })
} = {}) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock`;
  const candidate = join(dirname(path), `.lock-${process.pid}-${randomUUIDImpl()}.tmp`);
  const started = Date.now();
  let lock;
  let acquired = false;
  try {
    // 先完成 owner 记录，再以原子的 hard-link 发布锁；异常退出不会留下
    // 无法判断归属的空锁，同时兼容旧版本已经写好的 { pid } 锁文件。
    lock = await open(candidate, "wx", 0o600);
    await lock.writeFile(JSON.stringify({ pid: process.pid }));
    await lock.sync();
    while (!acquired) {
      try { await link(candidate, lockPath); acquired = true; }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        await recoverDeadLock(lockPath);
        if (Date.now() - started >= timeoutMs) throw onTimeout();
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
      }
    }
    await unlink(candidate);
    return await operation();
  } finally {
    try { if (acquired) await unlink(lockPath); }
    finally { await lock?.close(); if (lock) await unlink(candidate).catch(() => {}); }
  }
}
