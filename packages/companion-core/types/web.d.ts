// dist/web.mjs 的类型。插件 tsconfig 不带 DOM 库，这里只用不依赖 DOM 的结构类型。
export type CompanionCardId = "hongguo" | "emby";

export interface CompanionCardTransportRequest {
  /** 去掉卡片前缀的方法名，如 home、playback.hls.fetch。 */
  readonly operation: string;
  readonly params: unknown;
  /** 该方法返回字节，调用方应走二进制 RPC。 */
  readonly binary: boolean;
  /** 请求被取消、超时或卡片卸载时中止；transport 据此让后台中止这一个请求。 */
  readonly signal: AbortSignal;
}

export interface CompanionCardHeader {
  readonly title?: string;
  readonly summary?: string;
  readonly tone?: string;
  readonly collapsedOnly?: boolean;
}

export interface CompanionConfirmRequest {
  readonly title?: string;
  readonly message?: string;
  readonly confirmLabel?: string;
  readonly destructive?: boolean;
}

export interface CompanionThemeColors {
  readonly surface0?: string;
  readonly surface1?: string;
  readonly surface2?: string;
  readonly border?: string;
  readonly foreground?: string;
  readonly foregroundMuted?: string;
  readonly accent?: string;
  readonly statusSuccess?: string;
  readonly statusWarning?: string;
  readonly statusDanger?: string;
}

export interface MountCompanionCardOptions {
  readonly cardId: CompanionCardId;
  readonly transport: (request: CompanionCardTransportRequest) => Promise<unknown>;
  readonly theme?: CompanionThemeColors;
  readonly locale?: "zh-CN" | "en";
  readonly timeoutMs?: number;
  readonly onHeader?: (header: CompanionCardHeader) => void;
  readonly confirmAction?: (request: CompanionConfirmRequest) => Promise<boolean>;
  readonly onError?: (error: unknown) => void;
}

export interface MountedCompanionCard {
  readonly cardId: CompanionCardId;
  readonly api: unknown;
  setTheme(colors: CompanionThemeColors): void;
  setVisible(visible: boolean): void;
  isPlaying(): boolean;
  pauseMedia(): number;
  dispose(): Promise<void>;
}

/** container 是 React Native Web 的 View 对应的 DOM 节点。 */
export function mountCompanionCard(container: unknown, options: MountCompanionCardOptions): MountedCompanionCard;
export function bareOperation(cardId: CompanionCardId, method: string): string;
export function isBinaryOperation(cardId: CompanionCardId, method: string): boolean;
export function themeVariables(colors?: CompanionThemeColors, options?: { font?: string }): Record<string, string>;
export function isDarkColor(value: string): boolean;
