import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readdir, rename, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

// 跨进程文件锁：<path>.lock 以「先写好 owner PID 的临时文件，再原子 hard-link 发布」的方式建立，
// 异常退出不会留下归属不明的空锁；只有能证明 owner 已退出（kill(pid, 0) 返回 ESRCH）的锁才会被回收。
// 用于多个进程（Codex 注入版的后台服务、Paseo 插件、Swift App）同时读改写同一份数据文件。
//
// 回收死锁的竞态（「读 PID → 删除同一路径」之间路径可能已换成别人的新锁）靠回收 guard 串行化：
// guard 是目录 <path>.lock.recovery/，里面恰好一个以 `<pid>-<token>.owner` 命名的唯一条目，
// 以「先在临时目录写好条目，再 rename 发布」的方式原子建立。guard 的回收与释放只用两种不会误伤他人的原子操作：
// - 把某个**唯一名字**的 owner 条目 rename 走：条目已被别人移走时报 ENOENT，不可能动到后来者的条目；
// - rmdir：目录非空（已被后来者接管）时失败，不可能删掉活着的 guard。
// 空的 guard 目录等同于空闲，任何人都可以安全删除或（POSIX）直接 rename 覆盖。
// 因此任意两个回收者交错执行，也不会同时持有 guard；持有 guard 后再在锁内重新读取并核对 inode，
// 才删除仍是「同一个已退出 owner」的锁文件，不会误删新持有者的锁。
//
// 旧版本留下的文件式 guard（`{ pid }` 文件）照旧识别：owner 已退出，或写入 PID 前崩溃且超过宽限期，
// 核对 inode 未变后才删除；unlink 删不掉目录，不会误删新式 guard。

const EMPTY_GUARD_STALE_MS = 10_000;
const RETRY_DELAY_MS = 20;
const OWNER_FILE_LIMIT = 128;
const OWNER_ENTRY = /^(\d{1,10})-([A-Za-z0-9-]{8,64})\.owner$/;
// rename 发布 guard 失败时表示「已被占用」的错误码（Windows 上目录已存在报 EPERM / EACCES；
// macOS 上 guard 目录正被别人原子替换时偶尔报 EINVAL）。失败的 rename 什么也没改，下一轮重试即可。
const OCCUPIED_CODES = new Set(["EEXIST", "ENOTEMPTY", "ENOTDIR", "EISDIR", "EPERM", "EACCES", "EBUSY", "EINVAL"]);
// 收尾或回收时可以安全忽略的错误：目标已不存在、已被他人接管（非空）、被换成了别的类型，或正被并发替换。
const SETTLED_CODES = new Set(["ENOENT", "ENOTEMPTY", "EEXIST", "ENOTDIR", "EPERM", "EACCES", "EBUSY", "EINVAL"]);

// 释放自己持有的锁 / guard 条目时可能是暂时性的错误（Windows 上文件正被杀毒或索引进程打开、句柄未及时关闭）：
// 有限重试并在每次重试前复核身份，仍失败就明确上报（LOCK_RELEASE_FAILED），不能静默留下一把属于活进程、永远无人回收的锁。
const TRANSIENT_RELEASE_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RELEASE_RETRY_DELAYS_MS = Object.freeze([10, 30, 80, 200]);

const DEFAULT_FS = Object.freeze({ link, lstat, mkdir, open, readdir, rename, rmdir, unlink });

/** 进程是否存活：只有 ESRCH 能证明已退出；EPERM（别的用户的进程）与其它情况一律视为存活或未知。 */
export function processState(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return "unknown";
  try { process.kill(pid, 0); return "alive"; }
  catch (error) { return error?.code === "ESRCH" ? "dead" : "alive"; }
}

function context(options = {}) {
  return {
    fs: options.fs ?? DEFAULT_FS,
    pid: options.pid ?? process.pid,
    randomUUIDImpl: options.randomUUIDImpl ?? randomUUID,
    processState: options.processState ?? processState,
    now: options.now ?? Date.now,
    releaseDelays: options.releaseDelays ?? RELEASE_RETRY_DELAYS_MS,
    // 测试用的交错点：在关键步骤之间挂起，验证任意交错都安全。
    step: options.hooks?.step ?? null
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function releaseError(path, cause) {
  return Object.assign(new Error("释放文件锁失败：锁仍由本进程持有，其他进程会一直等待，请检查文件权限或占用"), {
    code: "LOCK_RELEASE_FAILED", path, cause
  });
}

/**
 * 删除**自己持有**的条目（主锁或 guard owner 条目）：每次尝试前复核身份（still(current) 为假表示已不是自己的，停止），
 * 暂时性错误有限重试；目标已不存在视为已释放；重试用尽或遇到其它错误时抛 LOCK_RELEASE_FAILED。
 */
async function unlinkOwned(ctx, path, still) {
  for (let attempt = 0; ; attempt += 1) {
    // 身份复核（lstat）同样可能遇到暂时性错误（Windows 上文件正被杀毒 / 索引进程打开时报 EBUSY）：
    // 与删除共用同一组有限重试，用尽后也包装成 LOCK_RELEASE_FAILED，不把原始错误直接抛给调用方。
    let current;
    try { current = await lstatOrNull(ctx, path); }
    catch (error) {
      if (!TRANSIENT_RELEASE_CODES.has(error?.code) || attempt >= ctx.releaseDelays.length) throw releaseError(path, error);
      await delay(ctx.releaseDelays[attempt]);
      continue;
    }
    if (!current || !still(current)) return false;
    try {
      await ctx.fs.unlink(path);
      return true;
    } catch (error) {
      if (error?.code === "ENOENT") return false;
      if (!TRANSIENT_RELEASE_CODES.has(error?.code) || attempt >= ctx.releaseDelays.length) throw releaseError(path, error);
      await delay(ctx.releaseDelays[attempt]);
    }
  }
}

async function step(ctx, name, details) {
  if (ctx.step) await ctx.step(name, details);
}

async function ignore(promise, codes = SETTLED_CODES) {
  try { await promise; } catch (error) { if (!codes.has(error?.code)) throw error; }
}

async function lstatOrNull(ctx, path) {
  try { return await ctx.fs.lstat(path, { bigint: true }); }
  catch (error) { if (error?.code === "ENOENT") return null; throw error; }
}

const sameFile = (left, right) => Boolean(left && right && left.ino === right.ino && left.dev === right.dev);

/**
 * 读取 `{ pid }` 形式的 owner 文件（主锁、旧版 guard）：返回 `{ dead, empty, ino, dev, mtimeMs }`。
 * 打不开、不是普通文件、超长、损坏、PID 非法或仍存活时 dead 为 false（保守等待）。
 */
async function inspectOwnerFile(ctx, path) {
  let file;
  try {
    file = await ctx.fs.open(path, "r");
    const info = await file.stat({ bigint: true });
    const result = { dead: false, empty: info.size === 0n, ino: info.ino, dev: info.dev, mtimeMs: Number(info.mtimeMs), isFile: info.isFile() };
    if (!info.isFile() || info.size > BigInt(OWNER_FILE_LIMIT) || info.size === 0n) return result;
    const { pid } = JSON.parse(await file.readFile("utf8"));
    return { ...result, dead: ctx.processState(pid) === "dead" };
  } catch {
    return { dead: false, empty: false, ino: null, dev: null, mtimeMs: 0, isFile: false };
  } finally {
    await file?.close().catch(() => {});
  }
}

/**
 * 只在身份（inode）与读取时一致、且删除前重新读取仍指向已退出 owner 时删除旧式 owner 文件；unlink 不会删掉目录。
 * 只比 inode 不够：文件删除后 inode 号可能马上被新建的文件复用（Linux 上很常见），新锁的 owner 是活进程，复读即可识别。
 */
async function unlinkIfSame(ctx, path, inspected) {
  const current = await lstatOrNull(ctx, path);
  if (!current || !current.isFile() || !sameFile(current, inspected)) return false;
  const reread = await inspectOwnerFile(ctx, path);
  if (!reread.dead || !reread.isFile || !sameFile(reread, inspected)) return false;
  await ignore(ctx.fs.unlink(path));
  return true;
}

/**
 * 回收 guard 目录里能证明已退出的 owner（新式），或旧版本留下的文件 guard。不会改动活着的 guard。
 */
export async function reclaimRecoveryGuard(guardPath, options = {}) {
  const ctx = options.ctx ?? context(options);
  const info = await lstatOrNull(ctx, guardPath);
  if (!info) return;
  if (info.isDirectory()) {
    let names;
    try { names = await ctx.fs.readdir(guardPath); }
    catch (error) { if (SETTLED_CODES.has(error?.code)) return; throw error; }
    for (const name of names) {
      const owner = OWNER_ENTRY.exec(name);
      // 不认识的条目保守不动：目录非空就一直视为被占用。
      if (!owner || ctx.processState(Number(owner[1])) !== "dead") continue;
      await step(ctx, "guard:reclaim-inspected", { guardPath, entry: name });
      // 条目名全局唯一：已被别的回收者移走时报 ENOENT，不可能移走后来者的条目。
      const trash = join(dirname(guardPath), `.${basename(guardPath)}-reclaim-${ctx.pid}-${ctx.randomUUIDImpl()}.tmp`);
      // 失败（已被移走、guard 目录正被并发替换等）时什么也没改：跳过，下一轮重试。
      try { await ctx.fs.rename(join(guardPath, name), trash); }
      catch (error) { if (SETTLED_CODES.has(error?.code)) continue; throw error; }
      await ignore(ctx.fs.unlink(trash));
    }
    await step(ctx, "guard:reclaim-rmdir", { guardPath });
    // 只有空目录才会被删掉：期间若已被后来者接管（非空），rmdir 失败，原样保留。
    await ignore(ctx.fs.rmdir(guardPath));
    return;
  }
  if (!info.isFile()) return;
  // 旧版本的文件 guard。
  const inspected = await inspectOwnerFile(ctx, guardPath);
  if (inspected.dead) {
    await unlinkIfSame(ctx, guardPath, inspected);
    return;
  }
  // 创建后、写入 PID 前崩溃会留下空 guard：超过宽限期仍为空才视为遗留。
  if (inspected.empty && ctx.now() - inspected.mtimeMs > EMPTY_GUARD_STALE_MS) {
    const current = await lstatOrNull(ctx, guardPath);
    if (current?.isFile() && current.size === 0n && sameFile(current, inspected)) await ignore(ctx.fs.unlink(guardPath));
  }
}

/**
 * 原子地取得回收 guard：成功返回 `{ path, entry }`，被占用时顺带回收能证明已失效的 guard 并返回 null。
 */
export async function acquireRecoveryGuard(guardPath, options = {}) {
  const ctx = options.ctx ?? context(options);
  const token = ctx.randomUUIDImpl();
  const entry = `${ctx.pid}-${token}.owner`;
  const staging = join(dirname(guardPath), `.${basename(guardPath)}-${ctx.pid}-${token}.tmp`);
  await ctx.fs.mkdir(staging, { mode: 0o700 });
  let published = false;
  try {
    const file = await ctx.fs.open(join(staging, entry), "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify({ pid: ctx.pid, token }));
      await file.sync();
    } finally { await file.close(); }
    // 旧式文件 guard 存在时视为被占用：POSIX 上 rename 目录到文件会失败（ENOTDIR），
    // 但 Windows 的 rename（MoveFileEx + REPLACE_EXISTING）会直接把文件替换掉，必须先看一眼。
    let occupiedByFile;
    try { occupiedByFile = Boolean((await lstatOrNull(ctx, guardPath))?.isFile()); }
    catch (error) { if (!OCCUPIED_CODES.has(error?.code)) throw error; occupiedByFile = true; }
    if (!occupiedByFile) {
      try {
        // POSIX：目标不存在或是空目录时原子成功；非空目录（活着的 guard）或旧式文件 guard 时失败。
        await ctx.fs.rename(staging, guardPath);
        published = true;
      } catch (error) {
        if (!OCCUPIED_CODES.has(error?.code)) throw error;
      }
    }
  } finally {
    if (!published) {
      await ignore(ctx.fs.unlink(join(staging, entry)));
      await ignore(ctx.fs.rmdir(staging));
    }
  }
  if (published) {
    await step(ctx, "guard:acquired", { guardPath, entry });
    return { path: guardPath, entry };
  }
  await reclaimRecoveryGuard(guardPath, { ctx });
  return null;
}

/**
 * 释放自己的 guard：只移除自己唯一的条目（暂时性错误有限重试，仍失败抛 LOCK_RELEASE_FAILED），
 * 目录为空时才删除（已被接管时 rmdir 失败，不会误删）。
 */
export async function releaseRecoveryGuard(guard, options = {}) {
  const ctx = options.ctx ?? context(options);
  // 条目名含本进程 pid 与唯一 token：仍是普通文件就是自己的。
  await unlinkOwned(ctx, join(guard.path, guard.entry), (info) => info.isFile());
  await step(ctx, "guard:released", guard);
  await ignore(ctx.fs.rmdir(guard.path));
}

/**
 * 回收已退出 owner 留下的主锁：锁外预检只是优化；取得 guard 后重新读取，并在删除前核对 inode 仍是同一个锁文件。
 * 返回是否删除了锁。
 */
export async function recoverDeadLock(lockPath, options = {}) {
  const ctx = options.ctx ?? context(options);
  // 空文件、损坏内容、权限不足和 PID 重用（仍存活）均保守等待。
  const precheck = await inspectOwnerFile(ctx, lockPath);
  await step(ctx, "recover:inspected", { lockPath, dead: precheck.dead });
  if (!precheck.dead) return false;
  const guard = await acquireRecoveryGuard(`${lockPath}.recovery`, { ctx });
  if (!guard) return false;
  try {
    const inspected = await inspectOwnerFile(ctx, lockPath);
    if (!inspected.dead) return false;
    await step(ctx, "recover:verified", { lockPath });
    return await unlinkIfSame(ctx, lockPath, inspected);
  } finally {
    await releaseRecoveryGuard(guard, { ctx });
  }
}

/**
 * 持有 <path>.lock 期间执行 operation。等待超过 timeoutMs 时抛 onTimeout() 返回的错误
 * （缺省为 code FILE_LOCKED 的 Error）。同一进程内的并发调用也通过同一把文件锁串行。
 * 释放锁失败（重试后仍 EPERM / EACCES / EBUSY 等）时：operation 成功则抛 LOCK_RELEASE_FAILED；
 * operation 本身失败则仍抛它的错误，并在其上附 lockReleaseError，两者都不会被吞掉。
 * fs / pid / processState / hooks / releaseDelays 只供测试模拟多进程交错与释放失败。
 */
export async function withFileLock(path, operation, {
  timeoutMs = 3000,
  randomUUIDImpl = randomUUID,
  onTimeout = () => Object.assign(new Error("文件正被其他进程写入，请稍后重试"), { code: "FILE_LOCKED", retryable: true }),
  ...testing
} = {}) {
  const ctx = context({ ...testing, randomUUIDImpl });
  await ctx.fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock`;
  const candidate = join(dirname(path), `.lock-${ctx.pid}-${ctx.randomUUIDImpl()}.tmp`);
  const started = Date.now();
  let lock;
  let own = null;
  let failure = null;
  try {
    // 先完成 owner 记录，再以原子的 hard-link 发布锁；异常退出不会留下
    // 无法判断归属的空锁，同时兼容旧版本已经写好的 { pid } 锁文件。
    lock = await ctx.fs.open(candidate, "wx", 0o600);
    await lock.writeFile(JSON.stringify({ pid: ctx.pid }));
    await lock.sync();
    while (!own) {
      try {
        await ctx.fs.link(candidate, lockPath);
        own = await lock.stat({ bigint: true });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        await recoverDeadLock(lockPath, { ctx });
        if (Date.now() - started >= timeoutMs) throw onTimeout();
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
      }
    }
    await ctx.fs.unlink(candidate);
    return await operation();
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // 只删除自己发布的那个锁文件（inode 一致），绝不删除别人的锁；暂时性错误有限重试，仍失败明确上报。
    try { if (own) await unlinkOwned(ctx, lockPath, (current) => current.isFile() && sameFile(current, own)); }
    catch (releaseFailure) {
      if (!failure || typeof failure !== "object") throw releaseFailure;
      failure.lockReleaseError ??= releaseFailure;
    }
    finally { await lock?.close(); if (lock) await ctx.fs.unlink(candidate).catch(() => {}); }
  }
}
