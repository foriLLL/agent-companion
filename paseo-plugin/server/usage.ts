// 伴侣侧栏的「额度」：Paseo 自己的额度（providers.listUsage）为主，本机 Codex 额度（codex app-server，
// 复用 cards/usage 的读取与 5 分钟缓存）兜底。Paseo 已经给出 Codex 额度时不再启动 codex app-server。
// 交给客户端的只有百分比、重置时间、套餐名与脱敏后的简短说明，不含路径、命令输出或原始错误。
import type { UsageProvider, UsageResult, UsageWindow } from "../shared/contracts.ts";

type Tone = "default" | "ok" | "warning" | "danger";

/** paseo.providers.listUsage() 的返回（@getpaseo/protocol 的 ProviderUsageListResponseMessage.payload）里用到的部分。 */
export interface PaseoUsageWindowLike {
  readonly id: string;
  readonly label: string;
  readonly shortLabel?: string;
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
  readonly fetchedAt?: number;
  readonly plan?: string | null;
  readonly limits?: readonly CodexLimitLike[];
  readonly credits?: number | null;
  readonly limitReached?: boolean;
  readonly code?: string;
  readonly error?: string;
  readonly stale?: boolean;
}

/** cards/usage/service.mjs 的 createService() 返回值。 */
export interface CodexUsageServiceLike {
  readonly methods: { status(params: unknown, context: { signal?: AbortSignal }): Promise<unknown> };
}

const MAX_TEXT = 160;
/** Paseo 的插件 RPC 在 daemon 侧 30 秒超时：两路读取合起来要留出余量。 */
export const PASEO_USAGE_TIMEOUT_MS = 8_000;
export const CODEX_USAGE_WAIT_MS = 15_000;

export function isCodexProvider(id: string): boolean {
  return id === "codex" || id.startsWith("codex:") || id.startsWith("codex-");
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function clampPct(value: unknown): number | null {
  const number = finite(value);
  return number === null ? null : Math.min(100, Math.max(0, number));
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

/** 给用户看的短文本：去掉换行与本机路径，截断。 */
export function sanitizeText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value
    .replace(/\s+/g, " ")
    .replace(/(?:[A-Za-z]:)?(?:[\\/][\w.@~+-]+){2,}[\\/]?/g, "…")
    .trim();
  if (!text) return null;
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

function balanceText(balance: PaseoUsageBalanceLike): string | null {
  const amount = finite(balance.remaining) ?? finite(balance.used);
  if (amount === null) return null;
  const limit = finite(balance.limit);
  const format = (value: number) => (balance.unit === "usd" ? `$${value.toFixed(2)}` : String(Math.round(value * 100) / 100));
  const unit = balance.unit === "usd" ? "" : ` ${balance.unit}`;
  return limit === null ? `${format(amount)}${unit}` : `${format(amount)} / ${format(limit)}${unit}`;
}

/** Paseo 的一个 provider → 卡片的一行；没开启、也没有任何数据的 provider 不显示。 */
export function fromPaseoProvider(provider: PaseoUsageProviderLike): UsageProvider | null {
  const windows: UsageWindow[] = (provider.windows ?? []).map((window) => {
    const used = clampPct(window.usedPct);
    const remaining = clampPct(window.remainingPct);
    return {
      id: String(window.id),
      label: String(window.label || window.shortLabel || window.id),
      usedPct: used ?? (remaining === null ? null : 100 - remaining),
      resetsAt: isoOrNull(window.resetsAt),
      tone: window.tone ?? null,
    };
  });
  const balances = (provider.balances ?? []).flatMap((balance) => {
    const text = balanceText(balance);
    return text ? [{ id: String(balance.id), label: String(balance.label), text, tone: balance.tone ?? null }] : [];
  });
  const hasData = windows.length > 0 || balances.length > 0;
  if (provider.status === "unavailable" && !hasData) return null;
  const failed = provider.status === "error" && !hasData;
  return {
    id: String(provider.providerId),
    name: String(provider.displayName || provider.providerId),
    plan: provider.planLabel ?? null,
    source: "paseo",
    status: failed ? "error" : "available",
    error: provider.status === "error" ? (sanitizeText(provider.error) ?? "读取额度失败") : null,
    stale: provider.status === "error" && hasData,
    fetchedAt: isoOrNull(provider.fetchedAt),
    windows,
    balances,
  };
}

/** 窗口长度 → 短标签：300 分钟「5h」，10080 分钟「7d」。 */
export function windowLabel(minutes: number | null): string {
  if (minutes === null || minutes <= 0) return "—";
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

/** 本机 Codex 读取失败的说明：只给固定文案，不透传 stderr、路径或上游原文。 */
export function codexErrorText(snapshot: Pick<CodexSnapshotLike, "code" | "error">): string {
  if (snapshot.code === "CODEX_CLI_NOT_FOUND") return "没有找到 Codex 命令行";
  if (typeof snapshot.error === "string" && snapshot.error.includes("超时")) return "读取本机 Codex 额度超时";
  return "读取本机 Codex 额度失败";
}

/** 本机 Codex 快照 → 卡片的一行。没有 Codex 命令行时返回 null（这台机器不用 Codex，不提示）。 */
export function fromCodexSnapshot(snapshot: CodexSnapshotLike): UsageProvider | null {
  if (!snapshot.ok && snapshot.code === "CODEX_CLI_NOT_FOUND" && !snapshot.limits?.length) return null;
  const windows: UsageWindow[] = (snapshot.limits ?? []).map((limit) => {
    const resets = finite(limit.resetsAt);
    const label = windowLabel(finite(limit.windowMinutes));
    return {
      id: String(limit.id),
      label: limit.scope ? `${sanitizeText(limit.scope) ?? ""} · ${label}` : label,
      usedPct: clampPct(limit.usedPercent),
      resetsAt: resets === null ? null : new Date(resets * 1000).toISOString(),
      tone: null,
    };
  });
  const credits = finite(snapshot.credits);
  const fetched = finite(snapshot.fetchedAt);
  const hasData = windows.length > 0 || credits !== null;
  return {
    id: "codex",
    name: "Codex",
    plan: snapshot.plan ? sanitizeText(snapshot.plan) : null,
    source: "codex",
    status: snapshot.ok || hasData ? "available" : "error",
    error: snapshot.ok ? null : codexErrorText(snapshot),
    stale: !snapshot.ok && hasData,
    fetchedAt: fetched === null ? null : new Date(fetched).toISOString(),
    windows,
    balances: credits === null ? [] : [{ id: "credits", label: "Credits", text: String(credits), tone: null }],
  };
}

export type PaseoUsageOutcome = { readonly status: "ok"; readonly providers: readonly PaseoUsageProviderLike[] } | { readonly status: "unavailable" };
export type CodexUsageOutcome =
  | { readonly status: "skipped" | "pending" | "unavailable" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ok"; readonly snapshot: CodexSnapshotLike };

/** Paseo 已经给出可用的 Codex 额度时不用本机兜底。 */
export function paseoHasCodex(providers: readonly UsageProvider[]): boolean {
  return providers.some((provider) => isCodexProvider(provider.id) && provider.status === "available" && (provider.windows.length > 0 || provider.balances.length > 0));
}

/**
 * 合并两路：Paseo 的 provider 按原顺序；本机 Codex 有结果时替换 Paseo 里没有数据的 Codex 行（位置不变），
 * 否则追加在最后。同一个 Codex 不会出现两行。
 */
export function mergeUsage(paseo: PaseoUsageOutcome, codex: CodexUsageOutcome, now: () => number = Date.now): UsageResult {
  const fromPaseo = paseo.status === "ok" ? paseo.providers.map(fromPaseoProvider).filter((item): item is UsageProvider => item !== null) : [];
  let fallback: UsageProvider | null = null;
  let codexStatus: UsageResult["codex"] = codex.status;
  if (codex.status === "ok") {
    fallback = fromCodexSnapshot(codex.snapshot);
    if (!fallback) codexStatus = "unavailable";
    else if (fallback.status === "error") codexStatus = "error";
  } else if (codex.status === "error") {
    fallback = {
      id: "codex", name: "Codex", plan: null, source: "codex", status: "error", error: codex.message, stale: false, fetchedAt: null, windows: [], balances: [],
    };
  }
  let providers = fromPaseo;
  if (fallback) {
    const index = fromPaseo.findIndex((provider) => isCodexProvider(provider.id));
    // Paseo 的 Codex 行出错、本机也失败时保留 Paseo 那一行（它的说明更具体），不再追加一行同样的失败。
    if (index >= 0 && fallback.status === "error") providers = fromPaseo;
    else if (index >= 0) providers = [...fromPaseo.slice(0, index), fallback, ...fromPaseo.slice(index + 1).filter((provider) => !isCodexProvider(provider.id))];
    else providers = [...fromPaseo, fallback];
  }
  return {
    fetchedAt: new Date(now()).toISOString(),
    providers,
    paseo: paseo.status === "unavailable" ? "unavailable" : fromPaseo.length > 0 ? "ok" : "empty",
    codex: codexStatus,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<{ done: true; value: T } | { done: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ done: false }>((resolve) => {
    timer = setTimeout(() => resolve({ done: false }), ms);
  });
  return Promise.race([promise.then((value) => ({ done: true as const, value })), timeout]).finally(() => clearTimeout(timer));
}

export interface UsageHubOptions {
  /** 加载本机 Codex 额度服务（共享核心里的 cards/usage/service.mjs）。只在需要兜底时调用。 */
  loadCodex(): Promise<CodexUsageServiceLike>;
  paseoTimeoutMs?: number;
  /** 本机读取（首次要启动 codex app-server）最多等这么久，没完成就回 pending，读取在后台继续、结果进缓存。 */
  codexWaitMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

export class UsageHub {
  readonly #loadCodex: () => Promise<CodexUsageServiceLike>;
  readonly #paseoTimeoutMs: number;
  readonly #codexWaitMs: number;
  readonly #now: () => number;
  readonly #log: (message: string) => void;

  constructor(options: UsageHubOptions) {
    this.#loadCodex = options.loadCodex;
    this.#paseoTimeoutMs = options.paseoTimeoutMs ?? PASEO_USAGE_TIMEOUT_MS;
    this.#codexWaitMs = options.codexWaitMs ?? CODEX_USAGE_WAIT_MS;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? (() => {});
  }

  async read(input: { force?: boolean }, listPaseo: (() => Promise<PaseoUsageListLike>) | null): Promise<UsageResult> {
    const paseo = await this.#readPaseo(listPaseo);
    const paseoProviders = paseo.status === "ok" ? paseo.providers.map(fromPaseoProvider).filter((item): item is UsageProvider => item !== null) : [];
    const codex: CodexUsageOutcome = paseoHasCodex(paseoProviders) ? { status: "skipped" } : await this.#readCodex(input.force === true);
    return mergeUsage(paseo, codex, this.#now);
  }

  async #readPaseo(listPaseo: (() => Promise<PaseoUsageListLike>) | null): Promise<PaseoUsageOutcome> {
    if (!listPaseo) return { status: "unavailable" };
    try {
      const result = await withTimeout(Promise.resolve().then(listPaseo), this.#paseoTimeoutMs);
      if (!result.done) {
        this.#log("[agent-companion] Paseo 额度读取超时");
        return { status: "unavailable" };
      }
      const providers = result.value?.providers;
      return Array.isArray(providers) ? { status: "ok", providers } : { status: "unavailable" };
    } catch (error) {
      // Paseo 没开额度（daemon.usage.enabled=false）或旧版 daemon 不支持：只记一行，界面上退回本机 Codex。
      this.#log(`[agent-companion] Paseo 额度不可用：${sanitizeText(error instanceof Error ? error.message : String(error)) ?? "未知错误"}`);
      return { status: "unavailable" };
    }
  }

  async #readCodex(force: boolean): Promise<CodexUsageOutcome> {
    let service: CodexUsageServiceLike;
    try {
      service = await this.#loadCodex();
    } catch {
      return { status: "error", message: "共享核心加载失败，无法读取本机 Codex 额度" };
    }
    // 同一时刻只跑一个 codex app-server（服务内部合并请求）；等待超时不取消读取，结果进缓存供下次使用。
    const reading = service.methods.status({ force }, {}).then(
      (snapshot) => ({ status: "ok" as const, snapshot: snapshot as CodexSnapshotLike }),
      (error: unknown) => {
        this.#log(`[agent-companion] 本机 Codex 额度读取失败：${sanitizeText(error instanceof Error ? error.message : String(error)) ?? "未知错误"}`);
        return { status: "error" as const, message: "读取本机 Codex 额度失败" };
      },
    );
    const result = await withTimeout(reading, this.#codexWaitMs);
    return result.done ? result.value : { status: "pending" };
  }
}
