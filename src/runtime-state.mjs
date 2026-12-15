import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { mergeHostState as mergeCoreHostState, readHostState as readCoreHostState } from "./core/runtime-state.mjs";
import { companionDataDir } from "./platform/paths.mjs";
import { decodeLegacyRuntimeState, encodeLegacyRuntimeState, legacyTopLevelPort } from "./platform/legacy-runtime-state.mjs";
import { replaceFile } from "./platform/replace-file.mjs";

export { mergeHandledKeys } from "./core/runtime-state.mjs";

/**
 * 运行时状态文件 runtime.json（0600）：常驻 agent 与各宿主的调试端口、PID、冷却时间、最近事件与已处理实例键。
 * 通用结构在 `hosts[hostId]`（src/core/runtime-state.mjs）；旧版顶层字段的解码与镜像只在
 * src/platform/legacy-runtime-state.mjs 里，这里只负责文件读写与两者的组合。
 */
export function defaultRuntimeStatePath(home = homedir()) {
  return join(companionDataDir(home), "runtime.json");
}

export function normalizeRuntimeState(value) {
  if (!value || typeof value !== "object") return null;
  const decoded = decodeLegacyRuntimeState(value);
  const hasAnyHostPort = Object.values(decoded.hosts).some((entry) => entry.port !== null);
  // agent 在宿主未启动时也要保存冷却时间，不能再要求始终有 CDP 端口。
  if (legacyTopLevelPort(value) === null && !hasAnyHostPort && !Object.hasOwn(value, "agentPid")) return null;
  return encodeLegacyRuntimeState(decoded);
}

/** 读取某个宿主的归一化运行状态（缺失时返回空状态；兼容只有旧顶层字段的状态）。 */
export function readHostState(state, hostId) {
  if (!state || typeof state !== "object" || typeof hostId !== "string") return readCoreHostState(null, hostId);
  return readCoreHostState(state.hosts ? state : decodeLegacyRuntimeState(state), hostId);
}

/** 把某个宿主的增量更新合并到运行状态，并同步旧顶层镜像。 */
export function mergeHostState(state, hostId, patch = {}) {
  const base = state && typeof state === "object" ? state : {};
  return encodeLegacyRuntimeState(mergeCoreHostState(base.hosts ? base : { ...base, ...decodeLegacyRuntimeState(base) }, hostId, patch));
}

/**
 * 判断一个 pid 是否仍存活（signal 0 不真正发信号，只做存在性/权限探测）。
 * 注意：受 pid 复用影响，仅作启发式使用。
 */
export function pidIsAlive(pid, killImpl = process.kill.bind(process)) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killImpl(pid, 0);
    return true;
  } catch (error) {
    // EPERM：进程存在但无权限（仍算存活）；ESRCH：不存在。
    return error?.code === "EPERM";
  }
}

export class RuntimeState {
  constructor(options = {}) {
    this.path = options.path ?? defaultRuntimeStatePath();
    this.randomUUIDImpl = options.randomUUIDImpl ?? randomUUID;
  }

  async load() {
    let raw;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
    try {
      return normalizeRuntimeState(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async save(state) {
    const normalized = normalizeRuntimeState(state);
    if (!normalized) throw new Error("无效运行时状态：缺少有效端口");
    const directory = dirname(this.path);
    await mkdir(directory, { recursive: true });
    const temporary = join(directory, `.runtime-${process.pid}-${this.randomUUIDImpl()}.tmp`);
    try {
      await writeFile(temporary, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      await replaceFile(temporary, this.path);
      await chmod(this.path, 0o600);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
    return normalized;
  }

  async clear() {
    await unlink(this.path).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
  }
}
