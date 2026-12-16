import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createQuotaCache, quotaProvider, unavailableQuota } from "../../core/quota.mjs";
import { readCodexQuotaProvider, readCodexRateLimits, resolveCodexCli } from "../shared/providers/codex-usage.mjs";
import { readT3ProviderSettings } from "./settings.mjs";

const isCodexDriver = (provider) => /^(codex|openai|chatgpt)(?:$|[-_:])/i.test(String(provider?.driver ?? provider?.id ?? ""));
const titleOf = (provider) => provider.displayName || provider.driver || provider.id;
const expandHome = (path, home) => (path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path);
// Codex Driver 没配置 Home 时用的就是本机默认 CODEX_HOME（与 Codex 自己的解析一致）；子进程里总是显式写出来，不靠继承。
const defaultCodexHome = (env, home) => (typeof env?.CODEX_HOME === "string" && isAbsolute(env.CODEX_HOME) ? resolve(env.CODEX_HOME) : join(home, ".codex"));

/**
 * Provider 的 Home 配置（严格区分字段缺失与字段值无效）：
 * - 带 `home`（readT3ProviderSettings 的结果）：只认 default / 带非空字符串 value 的 configured，其余一律 invalid；
 * - 只带 `homePath` 字段（旧调用方）：字段存在就必须是非空字符串，`""` / `null` / 非字符串 → invalid；
 * - 两者都没有：default。
 */
function homeConfig(provider) {
  if (provider.home !== undefined) {
    const { kind, value } = provider.home ?? {};
    if (kind === "default") return { kind: "default" };
    if (kind === "configured" && typeof value === "string" && value.trim()) return { kind: "configured", value: value.trim() };
    return { kind: "invalid" };
  }
  if (Object.hasOwn(provider, "homePath") && provider.homePath !== undefined) {
    const value = provider.homePath;
    return typeof value === "string" && value.trim() ? { kind: "configured", value: value.trim() } : { kind: "invalid" };
  }
  return { kind: "default" };
}

/**
 * Provider 实例 → 读取额度用的账号身份。只有 usageAccess 明确为 allowed、且 Home 能确认（没配置 = 默认 Home；
 * 配置了就必须是有效的绝对路径）时才给出 codexHome；其余返回不可用原因，调用方绝不启动 CLI。
 * 显式配置了空的 Home（`""`、`null`）是无效配置，不是「没配置」：立即 unavailable，不退回默认 Home。
 */
export function resolveT3QuotaIdentity(provider, { env = process.env, home = homedir() } = {}) {
  if (provider.usageAccess === "denied") return { state: "denied", message: "已在 T3 Code 里关闭这个 Provider 的额度读取" };
  if (provider.usageAccess !== "allowed") return { state: "unavailable", message: "T3 Code 没有确认允许读取这个 Provider 的额度" };
  if (!isCodexDriver(provider)) return { state: "unavailable", message: "这个 Provider 的额度来源还没有接入" };
  const configured = homeConfig(provider);
  if (configured.kind === "invalid") return { state: "unavailable", message: "这个 Provider 配置的 Home 无效，无法确认是哪个账号" };
  if (configured.kind === "default") return { codexHome: defaultCodexHome(env, home) };
  const expanded = expandHome(configured.value, home);
  if (!isAbsolute(expanded)) return { state: "unavailable", message: "这个 Provider 配置的 Home 不是绝对路径，无法确认是哪个账号" };
  return { codexHome: resolve(expanded) };
}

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
 * T3 Code 后台额度服务（QuotaSnapshot）。T3 Code 的额度来源是 hybrid：页面优先（renderer-quota.mjs 读 T3 Code 自己维护的
 * 各 Provider 额度，覆盖 Codex、Antigravity 等），页面读不到时额度卡片才改问这里。
 * 只查询能确认身份、且明确允许读取额度的 Provider，按实情降级：
 * - settings.json 不存在 → unavailable；读不了 / 损坏 → error；Provider 全部停用 → unavailable；
 * - usageAccess 为 denied → denied；缺省或不认识的值（unknown）→ unavailable（不当作已授权）；
 * - Codex Driver：Home 没配置时用本机默认 CODEX_HOME，配置了就必须是有效绝对路径（相对路径、空值、非字符串 → unavailable，
 *   绝不退回默认账号）；每次读取都在子进程里显式写 CODEX_HOME，同一个 Home 的多个实例共用一次读取；
 * - 其它 Driver 的额度来源没有接入 → unavailable。
 * 缓存按 Provider 身份（实例 id、Home、授权状态）隔离：某次读取失败只会沿用同一身份上一次成功的窗口。
 * 读取节奏见 core/quota.mjs（5 分钟缓存、手动 ≥60 秒、失败同样冷却）。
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

    const resolved = enabled.map((provider) => ({ provider, identity: resolveT3QuotaIdentity(provider, { env, home }) }));
    const proxyPort = resolved.some(({ identity }) => identity.codexHome) ? await resolveProxyPort({ inspectProxy, loadConfig }) : null;
    const baseEnv = proxyPort ? launchEnvironment(proxyPort, env) : { ...env };
    // 同一个 CODEX_HOME 就是同一个账号：只读一次。
    const reads = new Map();
    const providers = [];
    for (const { provider, identity } of resolved) {
      if (!identity.codexHome) {
        providers.push({
          ...quotaProvider({ id: provider.id, title: titleOf(provider), state: identity.state, message: identity.message }),
          cacheKey: `${provider.id}\u0000${identity.state}`
        });
        continue;
      }
      const key = identity.codexHome;
      if (!reads.has(key)) {
        reads.set(key, { ids: [], titles: [], pending: readCodexQuotaProvider({ env, childEnv: { ...baseEnv, CODEX_HOME: key }, readImpl, resolveCliImpl, signal }) });
      }
      const read = reads.get(key);
      read.ids.push(provider.id);
      read.titles.push(titleOf(provider));
    }
    for (const [codexHome, read] of reads) {
      const result = await read.pending;
      const id = read.ids.join("+");
      providers.push({ ...result, id, title: read.titles.join(" / "), cacheKey: `${id}\u0000allowed\u0000${codexHome}` });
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
