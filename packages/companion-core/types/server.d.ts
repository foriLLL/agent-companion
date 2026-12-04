// dist/server.mjs 的类型：只声明插件后台用到的部分。
export interface CompanionServiceContext {
  readonly targetId?: string;
  readonly signal?: AbortSignal;
  /** 返回字节的方法直接给 Uint8Array（encoding: "binary"），不做 base64。 */
  readonly binaryResponse?: boolean;
}

export interface CompanionCardEngine {
  handleRpc(method: string, params?: unknown, context?: CompanionServiceContext): Promise<unknown>;
  disposeTarget?(targetId: string): unknown;
  dispose?(): unknown;
}

export interface HongguoServiceOptions {
  /** null 关闭 127.0.0.1 HLS 代理：Paseo 客户端可能在另一台机器上，分片只走插件 RPC。 */
  readonly hlsProxyFactory?: null;
  readonly logger?: unknown;
}

export interface EmbyServiceOptions {
  readonly hlsProxyFactory?: null;
  readonly logger?: unknown;
  /** 只供测试替换：默认把 AccessToken 存进系统凭证库。 */
  readonly storage?: EmbyStorage;
}

export class EmbyStorage {
  constructor(options?: {
    configPath?: string;
    homeCachePath?: string;
    secretStore?: unknown;
    platform?: string;
    /** true：AccessToken 只进系统凭证库，没有可用密钥环时写入报 CREDENTIAL_STORE_UNAVAILABLE，绝不明文落盘。 */
    strictSecrets?: boolean;
  });
}

export class HongguoService implements CompanionCardEngine {
  constructor(options?: HongguoServiceOptions);
  handleRpc(method: string, params?: unknown, context?: CompanionServiceContext): Promise<unknown>;
  disposeTarget(targetId: string): void;
  dispose(): Promise<void>;
}

export class EmbyService implements CompanionCardEngine {
  constructor(options?: EmbyServiceOptions);
  handleRpc(method: string, params?: unknown, context?: CompanionServiceContext): Promise<unknown>;
  disposeTarget(targetId: string): Promise<void>;
  dispose(): Promise<void>;
}

/** 卡片后台的平台契约（与 Codex 注入版的 createService(api) 返回值相同）。 */
export interface CompanionCardService {
  readonly methods: Readonly<Record<string, (params: unknown, context: CompanionServiceContext) => Promise<unknown>>>;
  readonly cleanupMethods?: readonly string[];
  disposeTarget?(targetId: string): unknown;
  dispose?(): unknown;
}

export function createHongguoCardService(options?: { hongguoService?: CompanionCardEngine }): CompanionCardService;
export function createEmbyCardService(options?: { embyService?: CompanionCardEngine; logger?: unknown }): CompanionCardService;

/** cards/usage/service.mjs：本机 Codex 额度（codex app-server），缓存 5 分钟、手动刷新至少间隔 1 分钟。 */
export function createCodexUsageService(options?: Record<string, unknown>): {
  readonly methods: { status(params: { force?: boolean } | undefined, context: { signal?: AbortSignal }): Promise<unknown> };
  /** 结束服务：之后不再启动 codex app-server，正在运行的立即结束。 */
  dispose(): void;
};

export const HONGGUO_OPERATIONS: readonly string[];
export const EMBY_OPERATIONS: readonly string[];
export function hongguoRuntimeDir(): string | null;
export function setHongguoRuntimeDir(dir: string | null): void;
export function resolveFfmpegPath(options?: unknown): string | null;
export function sanitizeRpcError(error: unknown): { code: string; message: string; retryable: boolean };
export const PLAN_HINT_BODY: string;

export interface CompanionCoreBuildInfo {
  readonly version: string;
  readonly builtAt: string;
  /** 内嵌的 openhongguo 运行时；构建时没有该依赖则为 null。产物不含任何构建机路径。 */
  readonly openhongguo: { readonly version: string; readonly hash: string } | null;
}
export const BUILD_INFO: CompanionCoreBuildInfo;

/** 把内嵌的 openhongguo 运行时解到 <baseDir>/<version>-<hash>/（已完整存在时复用），返回该目录。 */
export function ensureHongguoRuntime(options?: { baseDir?: string }): Promise<string>;
export function embeddedHongguoRuntime(): { version: string; hash: string; files: string[] } | null;
export function defaultHongguoRuntimeBase(): string;
