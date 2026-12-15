import { CACHE_MS, MIN_REFRESH_MS, createCodexUsageService, readCodexRateLimits, resolveCodexCli } from "../../sdk/service.mjs";

// Codex 注入版的额度卡片服务。读取与缓存在 codex-usage.mjs（Paseo 插件的共享核心直接用那一层），
// 这里只加 Codex 版特有的一步：app-server 的请求和 Codex 走同一个出口。
export { CACHE_MS, MIN_REFRESH_MS };

// 优先跟随正在运行的 Codex 的启动代理，其次用设置里「通过代理启动」的端口，都没有时继承后台服务自己的环境。
export async function resolveProxyPort({ inspectCodexProxy, loadConfig }) {
  try {
    const { proxyPort } = await inspectCodexProxy();
    if (proxyPort) return proxyPort;
  } catch {}
  try {
    const proxy = (await loadConfig?.())?.launch?.proxy;
    if (proxy?.enabled && proxy.port) return proxy.port;
  } catch {}
  return null;
}

// 平台提供：api.app.inspectProxy（正在运行的宿主的启动代理）、api.app.launchEnvironment（带代理的子进程环境）、
// api.config.load（读配置里的启动代理）。
export function createService({
  app, codex, config, quota,
  inspectCodexProxy = app?.inspectProxy ?? codex?.inspectProxy ?? (async () => ({})),
  loadConfig = config?.load,
  launchEnvironment = app?.launchEnvironment ?? codex?.launchEnvironment ?? ((_port, env) => ({ ...env })),
  readImpl = readCodexRateLimits,
  resolveCliImpl = resolveCodexCli,
  env = process.env,
  now = Date.now,
  cacheMs = CACHE_MS,
  minRefreshMs = MIN_REFRESH_MS
} = {}) {
  if (typeof quota?.create === "function") {
    return quota.create({
      app, config, inspectProxy: inspectCodexProxy, loadConfig, launchEnvironment,
      readImpl, resolveCliImpl, env, now, cacheMs, minRefreshMs
    });
  }
  return createCodexUsageService({
    readImpl, resolveCliImpl, env, now, cacheMs, minRefreshMs,
    async childEnvironment(baseEnv) {
      const proxyPort = await resolveProxyPort({ inspectCodexProxy, loadConfig });
      return { env: proxyPort ? launchEnvironment(proxyPort, baseEnv) : { ...baseEnv }, proxyPort };
    }
  });
}
