// 通过官方 `codex app-server`（stdio JSON-RPC）读取本机 Codex 账号的用量额度（5 小时 / 每周窗口）。
// 凭证始终留在 Codex 自己的 CODEX_HOME 里，由 Codex 负责刷新令牌；这里只拿百分比与重置时间。
// 只调用 account/rateLimits/read，不调用会返回邮箱等身份信息的 account/read。
import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { searchPathCandidates } from "../../sdk/service.mjs";

const DEFAULT_TIMEOUT_MS = 45_000;

const PLAN_NAMES = {
  free: "Free", go: "Go", plus: "Plus", pro: "Pro", prolite: "Pro Lite",
  team: "Team", business: "Business", enterprise: "Enterprise", edu: "Edu"
};

function windowsCodexBinCandidates({ env, readdirImpl = readdirSync, statImpl = statSync } = {}) {
  const localAppData = env.LOCALAPPDATA?.trim() || (env.USERPROFILE ? path.win32.join(env.USERPROFILE, "AppData", "Local") : "");
  if (!localAppData) return [];
  const results = [];
  const binRoot = path.win32.join(localAppData, "OpenAI", "Codex", "bin");
  try {
    const entries = readdirImpl(binRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const candidate = path.win32.join(binRoot, entry.name, "codex.exe");
        let mtimeMs = 0;
        try { mtimeMs = statImpl(candidate).mtimeMs; } catch {}
        return { candidate, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const entry of entries) results.push(entry.candidate);
  } catch {
    // 目录尚未创建时忽略，继续检查常规安装路径与 PATH。
  }
  results.push(
    path.win32.join(localAppData, "Programs", "ChatGPT", "resources", "codex-cli", "bin", "codex.exe"),
    path.win32.join(localAppData, "Programs", "ChatGPT", "resources", "codex.exe"),
    path.win32.join(localAppData, "Programs", "Codex", "resources", "codex.exe")
  );
  return results;
}

// Codex 桌面端自带命令行；后台服务下 PATH 很短，按已知安装位置兜底。
export function codexCliCandidates({ env = process.env, platform = process.platform, readdirImpl, statImpl } = {}) {
  const candidates = [];
  if (env.AGENT_COMPANION_CODEX_CLI) candidates.push(env.AGENT_COMPANION_CODEX_CLI);
  if (platform === "darwin") {
    candidates.push(
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
      "/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex",
      "/Applications/Codex.app/Contents/Resources/codex"
    );
  } else if (platform === "linux") {
    candidates.push("/usr/lib/chatgpt/resources/codex-cli/bin/codex");
  } else if (platform === "win32") {
    candidates.push(...windowsCodexBinCandidates({ env, readdirImpl, statImpl }));
  }
  // Windows 不收 npm 装的 codex.cmd：Node 18.20.2 / 20.12.2 起不经 shell 启动 .cmd 会抛 EINVAL（CVE-2024-27980）。
  candidates.push(...searchPathCandidates([platform === "win32" ? "codex.exe" : "codex"], { platform, env }));
  if (platform !== "win32") candidates.push("/opt/homebrew/bin/codex", "/usr/local/bin/codex");
  return [...new Set(candidates)];
}

export function resolveCodexCli({ env = process.env, platform = process.platform, exists = existsSync, readdirImpl, statImpl } = {}) {
  return codexCliCandidates({ env, platform, readdirImpl, statImpl }).find((candidate) => exists(candidate)) ?? null;
}

// 启动一次 app-server：initialize → account/rateLimits/read，拿到结果即结束子进程。
// signal 中止（后台服务停止）时立即结束子进程；已经中止时不再启动。
export function readCodexRateLimits({ codexBin, env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS, spawnImpl = spawn, signal } = {}) {
  if (!codexBin) return Promise.reject(Object.assign(new Error("没有找到 Codex 命令行"), { code: "CODEX_CLI_NOT_FOUND" }));
  if (signal?.aborted) return Promise.reject(abortedError());
  const child = spawnImpl(codexBin, ["app-server"], { stdio: ["pipe", "pipe", "pipe"], env, windowsHide: true });

  return new Promise((resolve, reject) => {
    let stdoutBuffer = "";
    let stderrTail = "";
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      try { child.stdin.end(); } catch {}
      child.kill("SIGTERM");
      if (error) reject(error);
      else resolve(value);
    };
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const timer = setTimeout(() => finish(new Error(`codex app-server 超时${stderrHint(stderrTail)}`)), timeoutMs);
    const onAbort = () => finish(abortedError());
    signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (error) => finish(new Error(`无法启动 codex：${error.message}`)));
    child.on("exit", (code) => finish(new Error(`codex app-server 提前退出（code ${code}）${stderrHint(stderrTail)}`)));
    child.stdin.on("error", () => {});
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderrTail = (stderrTail + chunk).slice(-2000); });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk;
      let newline;
      while ((newline = stdoutBuffer.indexOf("\n")) >= 0) {
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === undefined || message.method) continue; // 通知与服务端请求
        if (message.error) {
          const step = message.id === 1 ? "initialize" : "account/rateLimits/read";
          finish(new Error(`codex ${step} 失败：${message.error.message ?? JSON.stringify(message.error)}`));
          return;
        }
        if (message.id === 1) {
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } });
        } else if (message.id === 2) {
          finish(null, message.result ?? {});
        }
      }
    });

    send({ id: 1, method: "initialize", params: { clientInfo: { name: "agent-companion", title: "Agent Companion", version: "1" } } });
  });
}

function abortedError() {
  return Object.assign(new Error("读取已取消"), { code: "CODEX_USAGE_ABORTED" });
}

function stderrHint(stderr) {
  const line = stderr.split("\n")
    .map((text) => text.replace(/\u001b\[[0-9;]*m/g, "").trim())
    .filter((text) => text && !/unrecognized configuration|is ignored\.$/.test(text))
    .at(-1);
  return line ? `：${line.slice(0, 200)}` : "";
}

const toNumber = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};
const clampPercent = (value) => {
  const number = toNumber(value);
  return number === null ? null : Math.min(100, Math.max(0, number));
};

export function planLabel(planType) {
  if (!planType) return null;
  return PLAN_NAMES[planType] ?? planType.charAt(0).toUpperCase() + planType.slice(1);
}

// 把 account/rateLimits/read 的结果整理成卡片用的结构；主额度在前，同一额度内按窗口从短到长。
export function normalizeCodexRateLimits(result) {
  const byId = result?.rateLimitsByLimitId;
  const buckets = byId && Object.keys(byId).length > 0
    ? Object.values(byId).filter(Boolean)
    : [result?.rateLimits].filter(Boolean);
  const main = buckets.find((bucket) => bucket.limitId === "codex") ?? buckets[0] ?? null;
  const limits = [];
  for (const bucket of buckets) {
    const scope = bucket.limitId && bucket.limitId !== "codex" ? (bucket.limitName ?? bucket.limitId) : null;
    for (const slot of ["primary", "secondary"]) {
      const window = bucket[slot];
      if (!window) continue;
      limits.push({
        id: `${bucket.limitId ?? "codex"}:${slot}`,
        scope,
        windowMinutes: toNumber(window.windowDurationMins),
        usedPercent: clampPercent(window.usedPercent),
        resetsAt: toNumber(window.resetsAt)
      });
    }
  }
  limits.sort((a, b) => Number(b.scope === null) - Number(a.scope === null)
    || (a.windowMinutes ?? Infinity) - (b.windowMinutes ?? Infinity));
  const credits = main?.credits;
  return {
    plan: planLabel(main?.planType),
    limitReached: buckets.some((bucket) => bucket.rateLimitReachedType) || result?.ordinaryUsageAllowed === false,
    limits,
    credits: credits?.hasCredits && !credits.unlimited ? toNumber(credits.balance) : null
  };
}

// 额度变化不快，上游请求按需发起：缓存 5 分钟，手动刷新至少间隔 1 分钟。
export const CACHE_MS = 5 * 60_000;
export const MIN_REFRESH_MS = 60_000;

/**
 * 读本机 Codex 额度的服务（Codex 注入版的卡片服务与 Paseo 插件共用）：同一时刻只跑一个 codex app-server，
 * 结果缓存 cacheMs，手动刷新至少间隔 minRefreshMs。
 * childEnvironment(env) 决定 app-server 子进程的环境，返回 { env, proxyPort }；缺省原样继承当前进程环境、不设代理。
 * Codex 注入版的 service.mjs 用它让请求跟随 Codex 的启动代理，这部分逻辑不在本模块里。
 */
export function createCodexUsageService({
  childEnvironment = async (env) => ({ env: { ...env }, proxyPort: null }),
  readImpl = readCodexRateLimits,
  resolveCliImpl = resolveCodexCli,
  env = process.env,
  now = Date.now,
  cacheMs = CACHE_MS,
  minRefreshMs = MIN_REFRESH_MS
} = {}) {
  let snapshot = null; // { ok, fetchedAt, ... }
  let inflight = null;
  // 服务的生命周期：dispose() 后不再启动 app-server，正在运行的立即结束。
  const lifecycle = new AbortController();

  async function fetchSnapshot() {
    const startedAt = now();
    try {
      if (lifecycle.signal.aborted) return { ok: false, fetchedAt: startedAt, code: "CODEX_USAGE_ABORTED", error: "读取已取消" };
      const codexBin = resolveCliImpl({ env });
      if (!codexBin) return { ok: false, fetchedAt: startedAt, code: "CODEX_CLI_NOT_FOUND", error: "没有找到 Codex 命令行，请先安装 Codex 桌面端" };
      const { env: childEnv, proxyPort = null } = await childEnvironment(env);
      if (lifecycle.signal.aborted) return { ok: false, fetchedAt: now(), code: "CODEX_USAGE_ABORTED", error: "读取已取消" };
      const result = await readImpl({ codexBin, env: childEnv, signal: lifecycle.signal });
      return { ok: true, fetchedAt: now(), proxyPort, ...normalizeCodexRateLimits(result) };
    } catch (error) {
      return { ok: false, fetchedAt: now(), code: error?.code ?? "CODEX_USAGE_FAILED", error: error?.message ?? String(error) };
    }
  }

  // 同一时刻只跑一个 app-server；多张卡片实例共享结果。某个调用方取消不影响这次读取。
  function refresh() {
    inflight ??= fetchSnapshot().then((next) => {
      // 读取失败时保留上一次成功的数据，界面同时显示错误。
      snapshot = next.ok || !snapshot?.ok ? next : { ...snapshot, stale: true, error: next.error, code: next.code, failedAt: next.fetchedAt };
      return snapshot;
    }).finally(() => { inflight = null; });
    return inflight;
  }

  return {
    methods: {
      async status(params, context) {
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
