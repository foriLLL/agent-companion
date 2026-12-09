// dist/web.mjs 的类型。插件 tsconfig 不带 DOM 库，这里只用不依赖 DOM 的结构类型。
export type CompanionCardId = "emby";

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
export const CARD_CHANNELS: Readonly<Record<CompanionCardId, { readonly binary: readonly string[]; readonly cleanup: readonly string[] }>>;
/** 按卡片定义建 rpc：返回 call(method, params?, options?)，二进制方法与清理方法来自卡片定义。 */
export function createCardRpc(options: {
  cardId: CompanionCardId;
  transport: (request: CompanionCardTransportRequest) => Promise<unknown>;
  signal?: AbortSignal;
  timeoutMs?: number;
}): (method: string, params?: unknown, options?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<unknown>;
/** 额度来源 id → 品牌 key（openai / claude / antigravity），认不出时为空串。 */
export function providerBrand(id: string | null | undefined): "openai" | "claude" | "antigravity" | "";
/** 品牌图标的 HTML 片段（SVG 或 PNG 图片），认不出时为空串。 */
export function brandIconMarkup(key: string): string;
export function isBinaryOperation(cardId: CompanionCardId, method: string): boolean;
export function themeVariables(colors?: CompanionThemeColors, options?: { font?: string }): Record<string, string>;
export function drawerThemeVariables(colors?: CompanionThemeColors, options?: { font?: string }): Record<string, string>;
export function isDarkColor(value: string): boolean;

/** 插件后台 companion.attention 推来的提醒（与 Paseo 插件仓库 shared/contracts.ts 的 AttentionEvent 同形）。 */
export interface CompanionAttentionEvent {
  readonly id: string;
  readonly kind: "permission" | "question" | "done" | "failed";
  readonly agentId: string | null;
  readonly title: string;
  readonly body: string;
  readonly pause: boolean;
}

export interface CompanionDrawerMediaHandlers {
  ready(session: string): void;
  error(error: unknown): void;
}

export interface CompanionDrawerTaskSource {
  rpc(method: string, params?: unknown, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<unknown>;
  readonly threads: unknown;
}

export interface CompanionDrawerSources {
  /** 额度卡片的数据（cards/usage/renderer.mjs 的数据形状，可带 providers / notes）。 */
  usage?(input: { force: boolean }): Promise<unknown>;
  /**
   * 任务看板的数据源：任务卡片挂载时 acquire（开始订阅），卸载时 release（结束订阅）。
   * 取到的对象提供与 Codex 注入版任务卡片后台同名的方法（list / watch / remove …）与 threads 接口。
   */
  tasks?: {
    acquire(): CompanionDrawerTaskSource;
    release(): void;
  };
  media?: {
    connect(card: CompanionCardId, targetId: string, handlers: CompanionDrawerMediaHandlers): () => void;
    call(request: {
      card: CompanionCardId;
      targetId: string;
      operation: string;
      params: unknown;
      binary: boolean;
      signal: AbortSignal;
    }): Promise<unknown>;
    release(card: CompanionCardId, targetId: string): Promise<unknown>;
  };
  focusAgent?(agentId: string): Promise<unknown> | unknown;
}

export interface CompanionDrawerSettings {
  readonly usage?: boolean;
  readonly tasks?: boolean;
  readonly emby?: boolean;
}

export interface CreateCompanionDrawerOptions {
  /** 浏览器 document；插件 tsconfig 不带 DOM 库，这里用 unknown。 */
  readonly document?: unknown;
  readonly storage?: unknown;
  /** 固定语言，或每次挂卡片时调用以取当前语言。 */
  readonly locale?: "zh-CN" | "en" | (() => "zh-CN" | "en");
  readonly sources?: CompanionDrawerSources;
  /** 不传时在首份 setSettings 之前只恢复抽屉外框，不挂任何卡片。 */
  readonly settings?: CompanionDrawerSettings;
  readonly theme?: CompanionThemeColors | null;
  readonly openSettings?: () => void;
  readonly onError?: (error: unknown) => void;
}

export interface CompanionDrawerDiagnostics {
  readonly open: boolean;
  readonly mode: "inset" | "overlay";
  readonly width: number;
  readonly prefWidth: number;
  readonly roomFallback: string | null;
  readonly headerPresent: boolean;
  readonly hostOverlay: boolean;
  readonly settingsReady: boolean;
  readonly inflight: number;
  readonly workspaceId: string | null;
  readonly order: readonly string[];
  readonly cards: Readonly<Record<string, { enabled: boolean; collapsed: boolean; mounted: boolean; targetId: string | null }>>;
}

export interface CompanionDrawer {
  open(): void;
  close(): void;
  toggle(): boolean;
  isOpen(): boolean;
  setTheme(colors: CompanionThemeColors): void;
  setHeaderPresent(present: boolean): void;
  setWorkspace(workspaceId: string | null): void;
  setSettings(values: CompanionDrawerSettings | null): void;
  /** 换成另一个 host 的数据源；原 host 的资源全部释放后完成。 */
  setSources(sources: CompanionDrawerSources | null, settings?: CompanionDrawerSettings | null): Promise<void>;
  /** focus：发出提醒的 host 的「去处理」。 */
  notify(event: CompanionAttentionEvent, focus?: (agentId: string) => unknown): boolean;
  setWidth(width: number, options?: { persist?: boolean }): number;
  diagnostics(): CompanionDrawerDiagnostics;
  dispose(): Promise<void>;
}

/** 页面级全局右侧抽屉（原版 card-shell + attention-layer + 四张原版卡片）。单例由调用方保证。 */
export function createCompanionDrawer(options: CreateCompanionDrawerOptions): CompanionDrawer;

export interface CreateSidebarTaskBarsOptions {
  /** 页面的 document（类型上不依赖 DOM 库）。 */
  readonly document: unknown;
  readonly window?: unknown;
  readonly onError?: (error: unknown) => void;
}

/** Paseo 侧栏工作区行左侧的任务色竖条 + 顶部 Agent Tab 底部色条（只增删 data-companion-mark / data-companion-color，样式在插件自有 <style> 里）。 */
export interface SidebarTaskBars {
  /** key = sidebarRowKey(hostId, workspaceId)；colors 为看板顺序的任务颜色（#rrggbb），空数组 / null 撤掉。 */
  set(key: string, colors: readonly string[] | null): void;
  /** 整批同步本 host 的顶部 Agent Tab 颜色：entries 为 [agentId, "#rrggbb"]；不在表里的 Tab 自动撤掉。 */
  setTabs(entries: Iterable<readonly [string, string]>): void;
  /** 立即同步一次（平时下一帧合并处理）。 */
  flush(): void;
  readonly size: number;
  readonly tabSize: number;
  /** 撤掉本实例画的全部属性、样式与观察器；页面上最后一个实例停止时扫掉全部残留。 */
  dispose(): void;
}

export const MAX_BAR_SEGMENTS: number;
export function sidebarRowKey(hostId: string, workspaceId: string): string;
export function createSidebarTaskBars(options: CreateSidebarTaskBarsOptions): SidebarTaskBars;
