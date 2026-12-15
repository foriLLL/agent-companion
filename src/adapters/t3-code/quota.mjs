import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createQuotaCache, quotaProvider, unavailableQuota } from "../../core/quota.mjs";
import { readCodexQuotaProvider, readCodexRateLimits, resolveCodexCli } from "../shared/providers/codex-usage.mjs";
import { readT3ProviderSettings } from "./settings.mjs";

const isCodexDriver = (provider) => /^(codex|openai|chatgpt)(?:$|[-_:])/i.test(String(provider?.driver ?? provider?.id ?? ""));
const titleOf = (provider) => provider.displayName || provider.driver || provider.id;
const expandHome = (path, home) => (path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path);

async function resolveProxyPort({ inspectProxy, loadConfig }) {
  try {
    const { proxyPort } = (await inspectProxy?.()) ?? {};
    if (proxyPort) return proxyPort;
  } catch {}
  try {
    const proxy = (await loadConfig?.())?.launch?.proxy;
    if (proxy?.enabled && proxy.port) return proxy.port;
  } catch {}
  return null;
}

/**
 * T3 Code 后台额度服务（QuotaSnapshot）：只查询能确认身份、且允许读取额度的 Provider，按实情降级：
 * - settings.json 不存在 → unavailable；读不了 / 损坏 → error；Provider 全部停用 → unavailable；
 * - 关闭了额度读取的 Provider → denied；
 * - Codex Driver：按实例的 CODEX_HOME（homePath，缺省为本机默认）分别读取，同一个 Home 的多个实例共用一次读取；
 * - 其它 Driver 的额度来源没有接入 → unavailable。
 * 任何情况下都不会把本机默认 Codex 账号的额度挂到没配置的实例上。读取节奏见 core/quota.mjs（5 分钟缓存、手动 ≥60 秒）。
 */
export function createT3CodeQuotaService({
  app,
  config,
  inspectProxy = app?.inspectProxy ?? (async () => ({})),
  loadConfig = config?.load,
  launchEnvironment = app?.launchEnvironment ?? ((_port, baseEnv) => ({ ...baseEnv })),
  readImpl = readCodexRateLimits,
  resolveCliImpl = resolveCodexCli,
  readSettingsImpl = readT3ProviderSettings,
  dataDir,
  home = homedir(),
  env = process.env,
  now = Date.now,
  cacheMs,
  minRefreshMs
} = {}) {
  async function fetch({ signal }) {
    const settings = await readSettingsImpl({ dataDir, home, env }).catch(() => ({ state: "error", providers: [] }));
    if (settings.state === "missing") return unavailableQuota({ id: "t3-code", title: "T3 Code", message: "T3 Code 还没有生成 settings.json，暂时读不到 Provider 配置", now });
    if (settings.state !== "ok") return unavailableQuota({ id: "t3-code", title: "T3 Code", state: "error", message: "读取 T3 Code 的 Provider 设置失败", now });
    const enabled = settings.providers.filter((provider) => provider.enabled !== false);
    if (!enabled.length) return unavailableQuota({ id: "t3-code", title: "T3 Code", message: "T3 Code 没有已启用的 Provider", now });

    const proxyPort = enabled.some((provider) => isCodexDriver(provider) && provider.usageAccess !== "denied")
      ? await resolveProxyPort({ inspectProxy, loadConfig }) : null;
    const baseEnv = proxyPort ? launchEnvironment(proxyPort, env) : { ...env };
    // 同一个 CODEX_HOME 就是同一个账号：只读一次。
    const reads = new Map();
    const providers = [];
    for (const provider of enabled) {
      if (provider.usageAccess === "denied") {
        providers.push(quotaProvider({ id: provider.id, title: titleOf(provider), state: "denied", message: "已在 T3 Code 里关闭这个 Provider 的额度读取" }));
        continue;
      }
      if (!isCodexDriver(provider)) {
        providers.push(quotaProvider({ id: provider.id, title: titleOf(provider), state: "unavailable", message: "这个 Provider 的额度来源还没有接入" }));
        continue;
      }
      const configured = provider.homePath ? expandHome(provider.homePath, home) : null;
      const codexHome = configured && isAbsolute(configured) ? resolve(configured) : null;
      const key = codexHome ?? "";
      if (!reads.has(key)) {
        const childEnv = codexHome ? { ...baseEnv, CODEX_HOME: codexHome } : baseEnv;
        reads.set(key, { ids: [], titles: [], pending: readCodexQuotaProvider({ env, childEnv, readImpl, resolveCliImpl, signal }) });
      }
      const read = reads.get(key);
      read.ids.push(provider.id);
      read.titles.push(titleOf(provider));
    }
    for (const read of reads.values()) {
      const result = await read.pending;
      providers.push({ ...result, id: read.ids.join("+"), title: read.titles.join(" / ") });
    }
    return { fetchedAt: now(), providers };
  }

  const cache = createQuotaCache({ fetch, now, cacheMs, minRefreshMs });
  return {
    methods: {
      async status(params, context = {}) {
        if (params !== undefined && (params === null || typeof params !== "object" || Array.isArray(params))) {
          throw new TypeError("参数必须是对象");
        }
        const result = await cache.read({ force: params?.force === true });
        if (context.signal?.aborted) throw context.signal.reason;
        return result;
      }
    },
    dispose() { cache.dispose(); }
  };
}
