import { watch } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { CompanionConfig } from "../../companion-config.mjs";

// 监听目录兼容原子 rename；低频 stat 兜底文件事件丢失（网络盘、休眠恢复）。
// 定时兜底只 stat：文件身份（inode / mtime / size）没变时不读取、不解析；目录事件与首次检查总是重新读取。
// 读取和异步应用串行，失败后重试。
export async function watchCompanionConfig({ config = new CompanionConfig(), onChange, onError = () => {}, intervalMs = 20_000, debounceMs = 30, watchImpl = watch, statImpl = stat }) {
  let closed = false;
  let running = null;
  let rerun = false;
  let timer;
  let applied = null;
  let identity = null;
  // 错误上报也是不可信回调；同步抛错与异步拒绝都不得逃逸到事件循环。
  const reportError = error => Promise.resolve()
    .then(() => { if (!closed) return onError(error); })
    .catch(() => {});
  const fileIdentity = async () => {
    try { const info = await statImpl(config.path); return `${info.ino}:${info.mtimeMs}:${info.size}`; }
    catch (error) { return error?.code === "ENOENT" ? "-" : null; }
  };
  const check = ({ force = true } = {}) => {
    if (closed) return Promise.resolve();
    if (running) { if (force) rerun = true; return running; }
    running = (async () => {
      try {
        const current = await fileIdentity();
        if (!force && current !== null && current === identity) return;
        const next = await config.loadV2({ strict: true });
        identity = await fileIdentity();
        const serialized = JSON.stringify(next);
        if (!closed && serialized !== applied) {
          await onChange(next);
          applied = serialized;
        }
      } catch (error) { identity = null; await reportError(error); }
    })().finally(() => {
      running = null;
      if (rerun && !closed) { rerun = false; void check(); }
    });
    return running;
  };
  await mkdir(dirname(config.path), { recursive: true, mode: 0o700 });
  // 目录里任何事件都做一次 stat 复核：原子替换在有的平台 / 运行时（如 Bun 编译版）只报临时文件名，
  // 不能只认配置文件自己的名字；身份没变时不读取，代价只是一次 stat。点名配置文件的事件直接重新读取。
  let forced = false;
  const watcher = watchImpl(dirname(config.path), (_event, filename) => {
    forced ||= !filename || String(filename) === basename(config.path);
    clearTimeout(timer);
    timer = setTimeout(() => { const force = forced; forced = false; void check({ force }); }, debounceMs);
    timer.unref?.();
  });
  watcher.on("error", error => { void reportError(error); });
  watcher.unref?.();
  const poll = setInterval(() => { void check({ force: false }); }, intervalMs);
  poll.unref?.();
  await check();
  return {
    check,
    close() { closed = true; watcher.close(); clearInterval(poll); clearTimeout(timer); return running ?? Promise.resolve(); }
  };
}
