// 伴侣侧栏的「额度」：Paseo 自己的额度（providers.listUsage）为主，本机 Codex 额度（codex app-server，
// 复用 cards/usage 的读取与 5 分钟缓存）兜底。Paseo 已经给出 Codex 额度时不再启动 codex app-server。
// providers.listUsage 只读 daemon 缓存，手动额度源（Antigravity）要经 Paseo 命令行刷新（server/usage-cli.ts）：
// 手动刷新时、以及发现有手动源还没拉取过时（每 5 分钟最多查一次）触发；单飞、限时，插件停止时结束子进程。
// 交给客户端和写进日志的只有百分比、重置时间、套餐名与固定文案的错误分类，绝不透传上游错误原文
// （可能含 Authorization 头、token、路径或命令输出）。
import type { UsageProvider, UsageResult, UsageWindow } from "../shared/contracts.ts";
import type { UsageRefresherLike } from "./usage-cli.ts";

type Tone = "default" | "ok" | "warning" | "danger";

/** paseo.providers.listUsage() 的返回（@getpaseo/protocol 的 ProviderUsageListResponseMessage.payload）里用到的部分。 */
export interface PaseoUsageWindowLike {
  readonly id: string;
  readonly label: string;
  readonly shortLabel?: string;
  readonly durationSeconds?: number;
  readonly usedPct?: number | null;
  readonly remainingPct?: number | null;
  readonly resetsAt?: string | null;
  readonly tone?: Tone;
}

export interface PaseoUsageBalanceLike {
  readonly id: string;
  readonly label: string;
  readonly used?: number | null;
  readonly remaining?: number | null;
  readonly limit?: number | null;
  readonly unit: "usd" | "credits" | "requests" | "tokens";
  readonly tone?: Tone;
}

export interface PaseoUsageProviderLike {
  readonly providerId: string;
  readonly displayName: string;
  readonly status: "available" | "unavailable" | "error";
  readonly planLabel: string | null;
  readonly fetchedAt?: string | null;
  readonly windows: readonly PaseoUsageWindowLike[];
  readonly balances?: readonly PaseoUsageBalanceLike[];
  readonly error?: string | null;
}

export interface PaseoUsageListLike {
  readonly providers: readonly PaseoUsageProviderLike[];
}

/** cards/usage/codex-usage.mjs 的 normalizeCodexRateLimits 结果 + service.mjs 的快照字段。resetsAt 是秒。 */
export interface CodexLimitLike {
  readonly id: string;
  readonly scope: string | null;
  readonly windowMinutes: number | null;
  readonly usedPercent: number | null;
  readonly resetsAt: number | null;
}

export interface CodexSnapshotLike {
  readonly ok: boolean;
  /** 数据的采样时间（读取失败、保留旧数据时仍是上次成功的时间）。 */
  readonly fetchedAt?: number;
  readonly plan?: string | null;
  readonly limits?: readonly CodexLimitLike[];
  readonly credits?: number | null;
  readonly limitReached?: boolean;
  readonly code?: string;
  readonly error?: string;
  /** 共享服务：已有成功数据、这次刷新失败时为 true（此时 ok 仍是 true）。 */
  readonly stale?: boolean;
}

/** cards/usage/service.mjs 的 createService() 返回值。 */
export interface CodexUsageServiceLike {
  readonly methods: { status(params: unknown, context: { signal?: AbortSignal }): Promise<unknown> };
  dispose?(): unknown;
}

/** Paseo 的插件 RPC 在 daemon 侧 30 秒超时：两路读取合起来要留出余量。 */
export const PASEO_USAGE_TIMEOUT_MS = 8_000;
/** 本机兜底的总预算：加载共享核心 + 读取（首次要启动 codex app-server）。 */
export const CODEX_USAGE_WAIT_MS = 15_000;
/** 一次 RPC 里各步加起来的预算（daemon 侧 30 秒超时，留出余量）。 */
export const USAGE_READ_BUDGET_MS = 27_000;
/** 等 Paseo 命令行刷新的时间（实测全部额度源刷新约 12 秒）；没完成就先回缓存数据并标 pending，刷新在后台继续。 */
export const PASEO_REFRESH_WAIT_MS = 15_000;
/** 自动检查「有没有手动额度源还没拉取过」的冷却：无论结果如何，5 分钟内不再检查，避免反复起子进程。 */
export const AUTO_REFRESH_COOLDOWN_MS = 5 * 60_000;
/** 手动刷新的最小间隔：刚刷新完又点，直接用刚才的结果。 */
export const FORCE_REFRESH_MIN_INTERVAL_MS = 20_000;

export function isCodexProvider(id: string): boolean {
  return id === "codex" || id.startsWith("codex:") || id.startsWith("codex-");
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 窗口长度（秒）：只有正数才带上，没有时不出现这个字段（保持旧数据形状）。 */
function withDuration(value: unknown): { durationSeconds?: number } {
  const number = finite(value);
  return number !== null && number > 0 ? { durationSeconds: number } : {};
}

function clampPct(value: unknown): number | null {
  const number = finite(value);
  return number === null ? null : Math.min(100, Math.max(0, number));
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

/** 毫秒 → ISO；越界（Date 无效）时为 null，不抛 RangeError。 */
export function isoFromMs(ms: number | null): string | null {
  if (ms === null) return null;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * 上游错误 → 固定文案的分类。只看错误属于哪一类，原文（可能含凭证、路径、命令输出）不进卡片、不进日志。
 */
export function classifyUsageError(raw: unknown): string {
  const text = (raw instanceof Error ? raw.message : typeof raw === "string" ? raw : "").toLowerCase();
  if (/\b(401|403)\b|unauthori|forbidden|expired|not logged|login|credential/.test(text)) return "账号未登录或授权已过期";
  if (/\b429\b|rate.?limit|too many/.test(text)) return "请求过于频繁，请稍后再试";
  if (/timeout|timed out|超时/.test(text)) return "读取超时";
  if (/network|econn|enotfound|eai_again|fetch failed|socket/.test(text)) return "网络连接失败";
  return "读取额度失败";
}

/** 名称类字段（套餐、额度分组名）：只留常见字符并截断，防止上游塞进奇怪的长串。 */
export function cleanLabel(value: unknown, max = 40): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/[^\p{L}\p{N} ._+()·-]/gu, "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function balanceText(balance: PaseoUsageBalanceLike): string | null {
  const amount = finite(balance.remaining) ?? finite(balance.used);
  if (amount === null) return null;
  const limit = finite(balance.limit);
  const format = (value: number) => (balance.unit === "usd" ? `$${value.toFixed(2)}` : String(Math.round(value * 100) / 100));
  const unit = balance.unit === "usd" ? "" : ` ${balance.unit}`;
  return limit === null ? `${format(amount)}${unit}` : `${format(amount)} / ${format(limit)}${unit}`;
}

/** 有可显示的数值：任一窗口有百分比（含 0%），或有余额（含 0）。只有窗口名称不算。 */
export function hasUsageValues(provider: Pick<UsageProvider, "windows" | "balances">): boolean {
  return provider.windows.some((quota) => quota.usedPct !== null) || provider.balances.length > 0;
}

/**
 * Paseo 的一个账号报告 → 卡片的一行；没开启、也没有任何数据的不显示。
 * 同一个 providerId 可能有多个账号：key 带上它在列表里的序号，各自成行、互不覆盖。
 */
export function fromPaseoProvider(provider: PaseoUsageProviderLike, ordinal = 0): UsageProvider | null {
  const windows: UsageWindow[] = (provider.windows ?? []).map((quota) => {
    const used = clampPct(quota.usedPct);
    const remaining = clampPct(quota.remainingPct);
    return {
      id: String(quota.id),
      label: String(quota.label || quota.shortLabel || quota.id),
      usedPct: used ?? (remaining === null ? null : 100 - remaining),
      resetsAt: isoOrNull(quota.resetsAt),
      tone: quota.tone ?? null,
      ...withDuration(quota.durationSeconds),
    };
  });
  const balances = (provider.balances ?? []).flatMap((balance) => {
    const text = balanceText(balance);
    return text ? [{ id: String(balance.id), label: String(balance.label), text, tone: balance.tone ?? null }] : [];
  });
  const hasData = windows.length > 0 || balances.length > 0;
  if (provider.status === "unavailable" && !hasData) return null;
  const failed = provider.status === "error";
  return {
    key: `paseo:${provider.providerId}:${ordinal}`,
    id: String(provider.providerId),
    name: String(provider.displayName || provider.providerId),
    plan: provider.planLabel ?? null,
    source: "paseo",
    status: failed && !hasData ? "error" : "available",
    error: failed ? classifyUsageError(provider.error) : null,
    stale: failed && hasData,
    limitReached: false,
    fetchedAt: isoOrNull(provider.fetchedAt),
    windows,
    balances,
  };
}

/** 按 providerId 给同名账号编号后转换。 */
export function fromPaseoProviders(providers: readonly PaseoUsageProviderLike[]): UsageProvider[] {
  const seen = new Map<string, number>();
  const rows: UsageProvider[] = [];
  for (const provider of providers) {
    const ordinal = seen.get(provider.providerId) ?? 0;
    seen.set(provider.providerId, ordinal + 1);
    const row = fromPaseoProvider(provider, ordinal);
    if (row) rows.push(row);
  }
  return rows;
}

/** 窗口长度 → 短标签：300 分钟「5h」，10080 分钟「7d」。 */
export function windowLabel(minutes: number | null): string {
  if (minutes === null || minutes <= 0) return "—";
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

/** 本机 Codex 读取失败的说明：只按错误码 / 类别给固定文案。 */
export function codexErrorText(snapshot: Pick<CodexSnapshotLike, "code" | "error">): string {
  if (snapshot.code === "CODEX_CLI_NOT_FOUND") return "没有找到 Codex 命令行";
  if (typeof snapshot.error === "string" && /超时|timeout/i.test(snapshot.error)) return "读取本机 Codex 额度超时";
  return "读取本机 Codex 额度失败";
}

export const LOCAL_CODEX_KEY = "codex:local";

/** 本机 Codex 快照 → 卡片的一行。没有 Codex 命令行时返回 null（这台机器不用 Codex，不提示）。 */
export function fromCodexSnapshot(snapshot: CodexSnapshotLike): UsageProvider | null {
  if (!snapshot.ok && snapshot.code === "CODEX_CLI_NOT_FOUND" && !snapshot.limits?.length) return null;
  const windows: UsageWindow[] = (snapshot.limits ?? []).map((limit) => {
    const resets = finite(limit.resetsAt);
    const label = windowLabel(finite(limit.windowMinutes));
    const scope = cleanLabel(limit.scope);
    return {
      id: String(limit.id),
      label: scope ? `${scope} · ${label}` : label,
      usedPct: clampPct(limit.usedPercent),
      resetsAt: isoFromMs(resets === null ? null : resets * 1000),
      tone: null,
      ...withDuration(limit.windowMinutes === null ? null : limit.windowMinutes * 60),
    };
  });
  const credits = finite(snapshot.credits);
  const hasData = windows.length > 0 || credits !== null;
  // 共享服务在「已有成功数据、这次刷新失败」时返回 ok: true + stale: true：沿用旧数据，标明过期并给出原因。
  const failed = !snapshot.ok || snapshot.stale === true;
  return {
    key: LOCAL_CODEX_KEY,
    id: "codex",
    name: "Codex",
    plan: cleanLabel(snapshot.plan),
    source: "codex",
    status: hasData ? "available" : failed ? "error" : "available",
    error: failed ? codexErrorText(snapshot) : null,
    stale: failed && hasData,
    limitReached: snapshot.limitReached === true,
    fetchedAt: isoFromMs(finite(snapshot.fetchedAt)),
    windows,
    balances: credits === null ? [] : [{ id: "credits", label: "Credits", text: String(credits), tone: null }],
  };
}

export type PaseoUsageOutcome = { readonly status: "ok"; readonly providers: readonly PaseoUsageProviderLike[] } | { readonly status: "unavailable" };
export type CodexUsageOutcome =
  | { readonly status: "skipped" | "pending" | "unavailable" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ok"; readonly snapshot: CodexSnapshotLike };

/** Paseo 已经给出带数值的 Codex 额度时不用本机兜底（只有窗口名称、没有百分比的不算）。 */
export function paseoHasCodex(providers: readonly UsageProvider[]): boolean {
  return providers.some((provider) => isCodexProvider(provider.id) && provider.status === "available" && hasUsageValues(provider));
}

/**
 * 合并两路：Paseo 的账号按原顺序各自成行；本机 Codex 单独一行追加在最后——无法确认它和 Paseo 里的哪个账号是同一个，
 * 所以从不替换或删除 Paseo 的行。本机也失败、而 Paseo 已经有 Codex 行时不再追加一行重复的失败。
 * dataAt：所显示数据里最旧的采样时间，卡片标题的「x 分钟前更新」按它算。
 */
export function mergeUsage(paseo: PaseoUsageOutcome, codex: CodexUsageOutcome, now: () => number = Date.now): UsageResult {
  const fromPaseo = paseo.status === "ok" ? fromPaseoProviders(paseo.providers) : [];
  let local: UsageProvider | null = null;
  let codexStatus: UsageResult["codex"] = codex.status;
  if (codex.status === "ok") {
    local = fromCodexSnapshot(codex.snapshot);
    if (!local) codexStatus = "unavailable";
    else if (local.status === "error") codexStatus = "error";
  } else if (codex.status === "error") {
    local = {
      key: LOCAL_CODEX_KEY, id: "codex", name: "Codex", plan: null, source: "codex", status: "error", error: codex.message,
      stale: false, limitReached: false, fetchedAt: null, windows: [], balances: [],
    };
  }
  const providers = local && !(local.status === "error" && fromPaseo.some((provider) => isCodexProvider(provider.id))) ? [...fromPaseo, local] : fromPaseo;
  const fetchedAt = isoFromMs(now()) ?? new Date(0).toISOString();
  const times = providers.map((provider) => Date.parse(provider.fetchedAt ?? fetchedAt)).filter(Number.isFinite);
  return {
    fetchedAt,
    dataAt: times.length > 0 ? isoFromMs(Math.min(...times)) : null,
    providers,
    paseo: paseo.status === "unavailable" ? "unavailable" : fromPaseo.length > 0 ? "ok" : "empty",
    codex: codexStatus,
  };
}

/** 刷新失败的日志文案：命令行错误只用它自带的固定文案，其余按类别；原文一律不记。 */
function refreshErrorText(error: unknown): string {
  if (error instanceof Error && error.name === "UsageCliError") return error.message;
  return classifyUsageError(error);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<{ done: true; value: T } | { done: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ done: false }>((resolve) => {
    timer = setTimeout(() => resolve({ done: false }), ms);
  });
  return Promise.race([promise.then((value) => ({ done: true as const, value })), timeout]).finally(() => clearTimeout(timer));
}

export class UsageHubStoppedError extends Error {
  readonly code = "RPC_UNAVAILABLE";
  readonly retryable = true;
  constructor() {
    super("插件正在停止");
    this.name = "UsageHubStoppedError";
  }
}

export interface UsageHubOptions {
  /** 加载本机 Codex 额度服务（共享核心里的 cards/usage/service.mjs）。只在需要兜底时调用；不得做与额度无关的初始化。 */
  loadCodex(): Promise<CodexUsageServiceLike>;
  paseoTimeoutMs?: number;
  /** 本机兜底的总预算（加载 + 读取），没完成就回 pending，读取在后台继续、后续请求接上同一次读取。 */
  codexWaitMs?: number;
  now?: () => number;
  log?: (message: string) => void;
  /** 经 Paseo 命令行刷新 daemon 的额度缓存；没有时只读缓存（旧行为）。 */
  refresher?: UsageRefresherLike | null;
  refreshWaitMs?: number;
  autoRefreshCooldownMs?: number;
  readBudgetMs?: number;
}

type RefreshOutcome = "refreshed" | "unchanged" | "failed";
type RefreshState = "done" | "pending" | "failed" | null;

type PaseoRead = { ok: true; providers: readonly PaseoUsageProviderLike[] } | { ok: false };

export class UsageHub {
  readonly #loadCodex: () => Promise<CodexUsageServiceLike>;
  readonly #paseoTimeoutMs: number;
  readonly #codexWaitMs: number;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  readonly #lifecycle = new AbortController();
  #service: CodexUsageServiceLike | null = null;
  /** 进行中的 Paseo 读取：多个面板 / 超时后的续查共用，不重复请求。 */
  #paseoReading: Promise<PaseoRead> | null = null;
  /** 最近一次成功的 Paseo 结果（含超时后迟到的那次）：读取超时时用它。 */
  #paseoLast: readonly PaseoUsageProviderLike[] | null = null;
  /** 进行中的本机读取：pending 后的续查、并发的手动刷新都等同一次读取的结果，不会被旧缓存提前「完成」。 */
  #codexReading: Promise<CodexUsageOutcome> | null = null;
  readonly #refresher: UsageRefresherLike | null;
  readonly #refreshWaitMs: number;
  readonly #autoCooldownMs: number;
  readonly #budgetMs: number;
  /** 进行中的命令行刷新（单飞）：并发请求、pending 后的续查都等同一次。 */
  #refreshing: Promise<RefreshOutcome> | null = null;
  #refreshingForce = false;
  /** 上一次自动检查 / 手动刷新开始的时间（冷却用）；-Infinity 表示还没有过。 */
  #lastCheckAt = Number.NEGATIVE_INFINITY;
  /** 上一次刷新成功完成的时间。 */
  #lastRefreshedAt = Number.NEGATIVE_INFINITY;

  constructor(options: UsageHubOptions) {
    this.#loadCodex = options.loadCodex;
    this.#paseoTimeoutMs = options.paseoTimeoutMs ?? PASEO_USAGE_TIMEOUT_MS;
    this.#codexWaitMs = options.codexWaitMs ?? CODEX_USAGE_WAIT_MS;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? (() => {});
    this.#refresher = options.refresher ?? null;
    this.#refreshWaitMs = options.refreshWaitMs ?? PASEO_REFRESH_WAIT_MS;
    this.#autoCooldownMs = options.autoRefreshCooldownMs ?? AUTO_REFRESH_COOLDOWN_MS;
    this.#budgetMs = options.readBudgetMs ?? USAGE_READ_BUDGET_MS;
  }

  get disposed(): boolean {
    return this.#lifecycle.signal.aborted;
  }

  async read(input: { force?: boolean }, listPaseo: (() => Promise<PaseoUsageListLike>) | null): Promise<UsageResult> {
    this.#assertLive();
    const deadline = this.#now() + this.#budgetMs;
    const refresh = listPaseo ? await this.#refreshPaseo(input.force === true) : null;
    this.#assertLive();
    const paseo = await this.#readPaseo(listPaseo);
    this.#assertLive();
    // 命令行刷新用掉的时间从本机兜底的等待里扣（至少留 1 秒），整次 RPC 不超过 daemon 的超时。
    const codexWait = Math.min(this.#codexWaitMs, Math.max(1_000, deadline - this.#now()));
    const codex: CodexUsageOutcome = paseoHasCodex(paseo.status === "ok" ? fromPaseoProviders(paseo.providers) : [])
      ? { status: "skipped" }
      : await this.#readCodex(input.force === true, codexWait);
    this.#assertLive();
    const result = mergeUsage(paseo, codex, this.#now);
    return refresh ? { ...result, refresh } : result;
  }

  /** 插件停止：之后的请求一律拒绝，不再启动 codex app-server，正在运行的立即结束。 */
  dispose(): void {
    if (this.disposed) return;
    this.#lifecycle.abort();
    try {
      this.#service?.dispose?.();
    } catch {
      // 尽力而为。
    }
  }

  #assertLive(): void {
    if (this.disposed) throw new UsageHubStoppedError();
  }

  /**
   * 需要时经命令行刷新 daemon 的额度缓存，最多等 refreshWaitMs。
   * - 手动刷新：真正刷新（刚刷新完 20 秒内再点则沿用）；进行中的自动检查结束后接着刷新；
   * - 普通读取：有进行中的刷新就等它；否则冷却过了才检查一次 not_fetched，有才刷新。
   * 返回 null 表示这次没有触发刷新。
   */
  async #refreshPaseo(force: boolean): Promise<RefreshState> {
    const refresher = this.#refresher;
    if (!refresher) return null;
    const now = this.#now();
    let reading = this.#refreshing;
    if (force) {
      if (!(reading && this.#refreshingForce)) {
        if (!reading && now - this.#lastRefreshedAt < FORCE_REFRESH_MIN_INTERVAL_MS) return "done";
        reading = this.#startRefresh(refresher, "force", reading);
      }
    } else if (!reading) {
      if (now - this.#lastCheckAt < this.#autoCooldownMs) return null;
      reading = this.#startRefresh(refresher, "auto", null);
    }
    const result = await withTimeout(reading, this.#refreshWaitMs);
    if (!result.done) return "pending";
    if (result.value === "refreshed") {
      // 刷新前发出的 listUsage 可能还在路上：之后的读取不再接它，重新读一次。
      this.#paseoReading = null;
      return "done";
    }
    // 自动检查失败（例如没有命令行）不打扰；手动刷新失败才在卡片上说明。
    return result.value === "failed" && force ? "failed" : null;
  }

  #startRefresh(refresher: UsageRefresherLike, mode: "auto" | "force", previous: Promise<RefreshOutcome> | null): Promise<RefreshOutcome> {
    this.#lastCheckAt = this.#now();
    const signal = this.#lifecycle.signal;
    const run = async (): Promise<RefreshOutcome> => {
      // 手动刷新撞上进行中的自动检查：等它结束再刷新，不并发起两个子进程。
      if (previous) await previous;
      if (signal.aborted) return "failed";
      if (mode === "auto" && (await refresher.probe(signal)) === 0) return "unchanged";
      await refresher.refresh(signal);
      this.#lastRefreshedAt = this.#now();
      return "refreshed";
    };
    const reading: Promise<RefreshOutcome> = run()
      .catch((error: unknown) => {
        if (!signal.aborted) this.#log(`[agent-companion] 经命令行刷新 Paseo 额度未完成（${refreshErrorText(error)}）`);
        return "failed" as const;
      })
      .finally(() => {
        if (this.#refreshing === reading) {
          this.#refreshing = null;
          this.#refreshingForce = false;
        }
      });
    this.#refreshing = reading;
    this.#refreshingForce = mode === "force";
    return reading;
  }

  async #readPaseo(listPaseo: (() => Promise<PaseoUsageListLike>) | null): Promise<PaseoUsageOutcome> {
    if (!listPaseo) return { status: "unavailable" };
    if (!this.#paseoReading) {
      const reading: Promise<PaseoRead> = Promise.resolve()
        .then(listPaseo)
        .then(
          (value) => {
            const providers = value?.providers;
            if (!Array.isArray(providers)) return { ok: false as const };
            this.#paseoLast = providers;
            return { ok: true as const, providers };
          },
          (error: unknown) => {
            // Paseo 没开额度（daemon.usage.enabled=false）或旧版 daemon 不支持：只记错误类别，界面上退回本机 Codex。
            this.#log(`[agent-companion] Paseo 额度不可用（${classifyUsageError(error)}）`);
            return { ok: false as const };
          },
        )
        .finally(() => {
          if (this.#paseoReading === reading) this.#paseoReading = null;
        });
      this.#paseoReading = reading;
    }
    const result = await withTimeout(this.#paseoReading, this.#paseoTimeoutMs);
    if (result.done) return result.value.ok ? { status: "ok", providers: result.value.providers } : { status: "unavailable" };
    this.#log("[agent-companion] Paseo 额度读取超时");
    return this.#paseoLast ? { status: "ok", providers: this.#paseoLast } : { status: "unavailable" };
  }

  async #readCodex(force: boolean, waitMs = this.#codexWaitMs): Promise<CodexUsageOutcome> {
    if (!this.#codexReading) {
      const reading = this.#startCodexRead(force).finally(() => {
        if (this.#codexReading === reading) this.#codexReading = null;
      });
      this.#codexReading = reading;
    }
    const result = await withTimeout(this.#codexReading, waitMs);
    return result.done ? result.value : { status: "pending" };
  }

  async #startCodexRead(force: boolean): Promise<CodexUsageOutcome> {
    let service: CodexUsageServiceLike;
    try {
      service = this.#service ?? (await this.#loadCodex());
    } catch {
      this.#log("[agent-companion] 本机 Codex 额度不可用（共享核心加载失败）");
      return { status: "error", message: "共享核心加载失败，无法读取本机 Codex 额度" };
    }
    if (this.disposed) {
      // 加载期间插件停了：服务刚建好就收尾，不启动 app-server。
      try {
        service.dispose?.();
      } catch {}
      return { status: "unavailable" };
    }
    this.#service = service;
    try {
      const snapshot = (await service.methods.status({ force }, { signal: this.#lifecycle.signal })) as CodexSnapshotLike;
      return { status: "ok", snapshot };
    } catch (error) {
      this.#log(`[agent-companion] 本机 Codex 额度读取失败（${classifyUsageError(error)}）`);
      return { status: "error", message: "读取本机 Codex 额度失败" };
    }
  }
}
