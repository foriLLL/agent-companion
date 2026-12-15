import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CACHE_MS,
  MIN_REFRESH_MS,
  normalizeCodexRateLimits,
  readCodexRateLimits,
  resolveCodexCli
} from "../../platform/usage/codex-usage.mjs";
import { defaultT3CodeDataDir } from "./sessions.mjs";

export { CACHE_MS, MIN_REFRESH_MS };

function formatWindowLabel(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return "额度";
  if (minutes === 300) return "5 小时";
  if (minutes === 10_080) return "每周";
  if (minutes >= 40_320 && minutes <= 44_640) return "每月";
  if (minutes % 1440 === 0) return `${minutes / 1440} 天`;
  if (minutes % 60 === 0) return `${minutes / 60} 小时`;
  return `${minutes} 分钟`;
}

/**
 * 读取 T3 Code 的非敏感设置（~/.t3/userdata/settings.json），解析已启用的 Provider 实例列表。
 * 严禁触碰 ~/.t3/userdata/secrets/。
 */
export async function readT3EnabledProviders({ dataDir, home = homedir(), env = process.env, readFileImpl = readFile } = {}) {
  const settingsPath = join(dataDir ?? defaultT3CodeDataDir({ env, home }), "settings.json");
  let raw;
  try {
    raw = await readFileImpl(settingsPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const instances = parsed?.providerInstances;
  if (!instances || typeof instances !== "object" || Array.isArray(instances)) return [];
  const providers = [];
  for (const [id, entry] of Object.entries(instances)) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.enabled === false) continue;
    const driver = String(entry.driver ?? id).trim();
    const usageAccess = String(entry.usageAccess ?? "allowed").trim().toLowerCase();
    providers.push({
      id,
      driver,
      displayName: typeof entry.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim() : null,
      usageAccess
    });
  }
  return providers;
}

function isCodexDriver(provider) {
  const driver = String(provider?.driver ?? provider?.id ?? "").toLowerCase();
  return /^(codex|openai|chatgpt)(?:$|[-_:])/.test(driver);
}

/**
 * 将 Codex 原始 rate limits 转为统一 NormalizedQuota（含 providers 分组，供额度卡片零宿主分支渲染）。
 */
export function normalizeT3CodexProvider(result, { id = "codex", title = "Codex" } = {}) {
  const normalized = normalizeCodexRateLimits(result);
  const items = normalized.limits.map((limit) => ({
    label: formatWindowLabel(limit.windowMinutes),
    hint: limit.scope ?? "",
    remaining: limit.usedPercent === null ? null : Math.round(100 - limit.usedPercent),
    resetsAt: limit.resetsAt,
    disabled: false
  }));
  return {
    provider: {
      id,
      icon: "openai",
      title,
      plan: normalized.plan ?? "",
      items
    },
    plan: normalized.plan,
    credits: normalized.credits,
    limitReached: normalized.limitReached
  };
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
 * T3 Code 后台额度服务：
 * 1. 读取 ~/.t3/userdata/settings.json 获取已启用且允许读取额度的 Provider 配置；
 * 2. 若启用了 Codex（或尚未生成配置文件），复用本机 Codex CLI 额度源并跟随 T3 Code 的启动代理；
 * 3. 输出统一 NormalizedQuota（{ ok, fetchedAt, providers, notes, ... }），在缺少 CLI 或仅有其它 Provider 时平稳降级，不报错崩溃。
 */
export function createT3CodeQuotaService({
  app,
  config,
  inspectProxy = app?.inspectProxy ?? (async () => ({})),
  loadConfig = config?.load,
  launchEnvironment = app?.launchEnvironment ?? ((_port, baseEnv) => ({ ...baseEnv })),
  readImpl = readCodexRateLimits,
  resolveCliImpl = resolveCodexCli,
  readProvidersImpl = readT3EnabledProviders,
  dataDir,
  home = homedir(),
  env = process.env,
  now = Date.now,
  cacheMs = CACHE_MS,
  minRefreshMs = MIN_REFRESH_MS
} = {}) {
  let snapshot = null;
  let inflight = null;
  const lifecycle = new AbortController();

  async function fetchSnapshot() {
    const startedAt = now();
    if (lifecycle.signal.aborted) {
      return { ok: false, fetchedAt: startedAt, providers: [], code: "QUOTA_ABORTED", error: "读取已取消" };
    }
    const configuredProviders = await readProvidersImpl({ dataDir, home, env }).catch(() => []);
    const codexEntries = configuredProviders.filter((entry) => isCodexDriver(entry) && entry.usageAccess !== "denied");
    const shouldQueryCodex = configuredProviders.length === 0 || codexEntries.length > 0;
    const otherNames = configuredProviders
      .filter((entry) => !isCodexDriver(entry) && entry.usageAccess !== "denied")
      .map((entry) => entry.displayName || entry.driver || entry.id);

    const providers = [];
    const notes = [];
    let plan = null;
    let credits = null;
    let limitReached = false;
    let proxyPort = null;

    if (shouldQueryCodex) {
      const codexBin = resolveCliImpl({ env });
      if (!codexBin) {
        if (configuredProviders.length > 0 && otherNames.length > 0) {
          notes.push({ text: "未检测到本机 Codex CLI，暂无法拉取 Codex 实时额度", tone: "warn" });
        } else {
          return {
            ok: false,
            fetchedAt: now(),
            providers: [],
            code: "CODEX_CLI_NOT_FOUND",
            error: "没有找到 Codex 命令行，请先安装 Codex CLI / 桌面端"
          };
        }
      } else {
        try {
          proxyPort = await resolveProxyPort({ inspectProxy, loadConfig });
          if (lifecycle.signal.aborted) {
            return { ok: false, fetchedAt: now(), providers: [], code: "QUOTA_ABORTED", error: "读取已取消" };
          }
          const childEnv = proxyPort ? launchEnvironment(proxyPort, env) : { ...env };
          const result = await readImpl({ codexBin, env: childEnv, signal: lifecycle.signal });
          const primaryCodex = codexEntries[0];
          const normalized = normalizeT3CodexProvider(result, {
            id: primaryCodex?.id || "codex",
            title: primaryCodex?.displayName || "Codex"
          });
          if (normalized.provider.items.length > 0) providers.push(normalized.provider);
          plan = normalized.plan;
          credits = normalized.credits;
          limitReached = normalized.limitReached;
        } catch (error) {
          if (otherNames.length === 0) {
            return {
              ok: false,
              fetchedAt: now(),
              providers: [],
              code: error?.code ?? "T3_QUOTA_FAILED",
              error: error?.message ?? String(error)
            };
          }
          notes.push({ text: `Codex 额度读取失败：${error?.message ?? error}`, tone: "warn" });
        }
      }
    }

    if (providers.length === 0 && notes.length === 0) {
      notes.push({
        text: otherNames.length > 0
          ? `已启用 ${otherNames.join(" / ")}，本机暂未接入实时额度窗口`
          : "当前未检测到可读取额度的 Provider",
        tone: ""
      });
    }

    return {
      ok: true,
      fetchedAt: now(),
      proxyPort,
      plan,
      credits,
      limitReached,
      limits: [],
      providers,
      ...(notes.length ? { notes } : {})
    };
  }

  function refresh() {
    inflight ??= fetchSnapshot().then((next) => {
      snapshot = next.ok || !snapshot?.ok
        ? next
        : { ...snapshot, stale: true, error: next.error, code: next.code, failedAt: next.fetchedAt };
      return snapshot;
    }).finally(() => { inflight = null; });
    return inflight;
  }

  return {
    methods: {
      async status(params, context = {}) {
        if (params !== undefined && (params === null || typeof params !== "object" || Array.isArray(params))) {
          throw new TypeError("参数必须是对象");
        }
        const force = params?.force === true;
        const age = snapshot ? now() - (snapshot.failedAt ?? snapshot.fetchedAt) : Infinity;
        const due = !snapshot || age >= cacheMs || (force && age >= minRefreshMs);
        const result = due ? await refresh() : snapshot;
        if (context.signal?.aborted) throw context.signal.reason;
        return { ...result, nextRefreshAt: (result.failedAt ?? result.fetchedAt) + minRefreshMs };
      }
    },
    dispose() {
      lifecycle.abort();
    }
  };
}
