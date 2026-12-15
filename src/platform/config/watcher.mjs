import { watch } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { CompanionConfig } from "../../companion-config.mjs";

// 监听目录兼容原子 rename；低频 stat 兜底文件事件丢失（网络盘、休眠恢复）。
// 定时兜底只 stat：文件身份（inode / mtime / size）没变时不读取、不解析；目录事件与首次检查总是重新读取。
// - 读取前后各取一次身份：两次不一致（读的过程中文件被原子替换）就立即重读，最多 MAX_READ_ATTEMPTS 次；
//   始终只缓存「与读到的内容对应」的身份，绝不出现「应用 A 却记下 B 的身份、之后兜底永久跳过」；
// - 读取和异步应用串行；运行期间到达的任何事件（含只做 stat 复核的非强制事件）都排队，结束后再跑一轮；
// - 同步创建 watcher 失败（目录句柄不足、平台不支持）时照常启动兜底轮询；失败后重试。
const MAX_READ_ATTEMPTS = 3;

export async function watchCompanionConfig({ config = new CompanionConfig(), onChange, onError = () => {}, intervalMs = 20_000, debounceMs = 30, watchImpl = watch, statImpl = stat }) {
  let closed = false;
  let running = null;
  let rerun = false;
  let rerunForce = false;
  let timer;
  let applied = null;
  let identity = null;
  // 错误上报也是不可信回调；同步抛错与异步拒绝都不得逃逸到事件循环。
  const reportError = error => Promise.resolve()
    .then(() => { if (!closed) return onError(error); })
    .catch(() => {});
  const fileIdentity = async () => {
    try { const info = await statImpl(config.path); return `${info.dev ?? 0}:${info.ino}:${info.mtimeMs}:${info.size}`; }
    catch (error) { return error?.code === "ENOENT" ? "-" : null; }
  };
  const check = ({ force = true } = {}) => {
    if (closed) return Promise.resolve();
    if (running) {
      // 运行中到达的事件一律排队：强制事件保持强制，非强制（stat 复核）事件也会在结束后再复核一次。
      rerun = true;
      rerunForce ||= force;
      return running;
    }
    running = (async () => {
      try {
        let before = await fileIdentity();
        if (!force && before !== null && before === identity) return;
        let next = null;
        let settled = null;
        for (let attempt = 1; attempt <= MAX_READ_ATTEMPTS; attempt += 1) {
          next = await config.loadV2({ strict: true });
          const after = await fileIdentity();
          if (after !== null && after === before) { settled = after; break; }
          // 读的过程中文件变了：读到的内容对应哪个版本说不清，重读。
          before = after;
        }
        // 连续几次都在变：内容照常应用，但不记身份（下一次兜底一定重新读取）。
        identity = settled;
        const serialized = JSON.stringify(next);
        if (!closed && serialized !== applied) {
          await onChange(next);
          applied = serialized;
        }
      } catch (error) { identity = null; await reportError(error); }
    })().finally(() => {
      running = null;
      if (rerun && !closed) {
        const nextForce = rerunForce;
        rerun = false;
        rerunForce = false;
        void check({ force: nextForce });
      }
    });
    return running;
  };
  await mkdir(dirname(config.path), { recursive: true, mode: 0o700 });
  // 目录里任何事件都做一次 stat 复核：原子替换在有的平台 / 运行时（如 Bun 编译版）只报临时文件名，
  // 不能只认配置文件自己的名字；身份没变时不读取，代价只是一次 stat。点名配置文件的事件直接重新读取。
  let forced = false;
  let watcher = null;
  try {
    watcher = watchImpl(dirname(config.path), (_event, filename) => {
      forced ||= !filename || String(filename) === basename(config.path);
      clearTimeout(timer);
      timer = setTimeout(() => { const force = forced; forced = false; void check({ force }); }, debounceMs);
      timer.unref?.();
    });
    watcher?.on?.("error", error => { void reportError(error); });
    watcher?.unref?.();
  } catch (error) {
    // 建不了目录监听：只靠兜底轮询，照常工作。
    watcher = null;
    void reportError(error);
  }
  const poll = setInterval(() => { void check({ force: false }); }, intervalMs);
  poll.unref?.();
  await check();
  return {
    check,
    close() { closed = true; watcher?.close?.(); clearInterval(poll); clearTimeout(timer); return running ?? Promise.resolve(); }
  };
}
