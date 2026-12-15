/**
 * 宿主生命周期编排（纯逻辑）：`Map<hostId, HostRuntime>`，不认识任何具体宿主、传输或进程。
 *
 * HostRuntime（即各适配器提供的 HostDriver）需实现：
 * - start() / stop() / applyConfig(config) / isMediaPlaying()
 * - getStatus({ available }) → HostStatus（`{ id, displayName, attached, pid, port, proxyPort, lastEvent, running? }`）
 * 可选：canRestart、requestRestart(params)、inspectProxy()、controller。
 *
 * 组合入口按注册表遍历创建驱动后交给 add()；一个宿主启动失败只影响它自己。
 */
export function createHostRuntimes({ logger = console } = {}) {
  const runtimes = new Map();
  let stopped = false;
  const report = (hostId, error) => logger.warn?.(`[agent-companion] 宿主 ${hostId}：${error?.message ?? error}`);

  return Object.freeze({
    /** 登记并启动一个宿主；启动失败时撤下并返回 false。 */
    async add(hostId, runtime) {
      if (stopped) return false;
      if (runtimes.has(hostId)) throw new TypeError(`宿主已在运行：${hostId}`);
      runtimes.set(hostId, runtime);
      try {
        await runtime.start();
        return true;
      } catch (error) {
        report(hostId, error);
        runtimes.delete(hostId);
        await Promise.resolve().then(() => runtime.stop()).catch((stopError) => report(hostId, stopError));
        return false;
      }
    },
    get: (hostId) => runtimes.get(hostId) ?? null,
    has: (hostId) => runtimes.has(hostId),
    ids: () => [...runtimes.keys()],
    get size() { return runtimes.size; },
    async applyConfig(config) {
      await Promise.all([...runtimes.values()].map((runtime) => runtime.applyConfig(config)));
    },
    /** 任一宿主里有媒体在播即为 true（自动更新据此推迟重启）。 */
    async isMediaPlaying() {
      for (const runtime of runtimes.values()) {
        if (await runtime.isMediaPlaying()) return true;
      }
      return false;
    },
    statuses({ available = true } = {}) {
      const result = {};
      for (const [hostId, runtime] of runtimes) result[hostId] = runtime.getStatus({ available });
      return result;
    },
    /** 按启动的逆序停止全部宿主；单个宿主停止失败不影响其它宿主。 */
    async stop() {
      stopped = true;
      for (const [hostId, runtime] of [...runtimes].reverse()) {
        await Promise.resolve().then(() => runtime.stop()).catch((error) => report(hostId, error));
      }
    }
  });
}
