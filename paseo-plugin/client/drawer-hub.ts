// 多 host 共用一个页面级伴侣抽屉：Paseo 为每个连上、装了本插件的 host 各执行一次 contribute（各自一份 installation），
// 但页面上只能有一个右侧抽屉。hub 挂在 globalThis 上，每个 installation 登记自己的数据源、设置与提醒；
// 用户从哪个 host 的入口（标题栏按钮、命令面板、占位面板）打开，抽屉就展示 / 操作哪个 host 的额度、任务与媒体。
// 卸载某个 host 只撤它自己的登记；只有同一个 host 的新登记（热重载）才替换旧登记；最后一个登记撤掉时才销毁抽屉。
// 纯逻辑，不碰 DOM：抽屉由调用方（client/web.ts）提供的工厂创建。
import type { CompanionAttentionEvent, CompanionDrawerSettings, CompanionDrawerSources, CompanionThemeColors } from "@agent-companion/companion-core/web";

/** 清理完成（写成别名：client/ 的 DOM 审计会把小写泛型参数当成 HTML 标签）。 */
type Done = void;

/** globalThis 上的登记位置。 */
export const DRAWER_HUB_KEY = "__AGENT_COMPANION_PASEO_DRAWER__";
/** hub 的接口版本：不同版本的插件同时在页面上时，版本不同就整体重建。 */
export const DRAWER_HUB_PROTOCOL = 2;

/** hub 用到的那部分抽屉控制器。 */
export interface HubDrawer {
  open(): void;
  close(): void;
  toggle(): boolean;
  isOpen(): boolean;
  setTheme(colors: CompanionThemeColors): void;
  setHeaderPresent(present: boolean): void;
  setWorkspace(workspaceId: string | null): void;
  setSettings(values: CompanionDrawerSettings | null): void;
  setSources(sources: CompanionDrawerSources | null, settings?: CompanionDrawerSettings | null): Promise<Done>;
  notify(event: CompanionAttentionEvent, focus?: (agentId: string) => unknown): boolean;
  dispose(): Promise<Done>;
}

export interface HubHooks {
  /** 齿轮：打开当前展示的 host 的插件设置。 */
  openSettings(): void;
}

export interface InstallationInput {
  readonly sources: CompanionDrawerSources;
  /** 「去处理」：在这个 host 上切到 Agent。 */
  focusAgent(agentId: string): unknown;
  /** 这个 host 的插件设置页；宿主不支持时省略。 */
  openSettings?(): void;
}

type Settings = CompanionDrawerSettings | null;

/** 一个 host 的登记：同时就是 DrawerBridge 的控制器（open / toggle / setTheme …都带着「是哪个 host 发起的」）。 */
export class DrawerInstallation {
  readonly id: number;
  readonly #hub: DrawerHub;
  readonly input: InstallationInput;
  hostId: string | null = null;
  settings: Settings = null;
  headerPresent = false;
  removed = false;

  constructor(hub: DrawerHub, id: number, input: InstallationInput) {
    this.#hub = hub;
    this.id = id;
    this.input = input;
  }

  /** 顶栏图标告诉我们自己是哪个 host；与另一份仍在的登记同 host 时，那份是热重载留下的旧登记，撤掉。 */
  setHostId(hostId: string | null): void {
    if (this.removed || !hostId || this.hostId === hostId) return;
    this.hostId = hostId;
    this.#hub.retireDuplicates(this);
  }

  setSettings(values: Settings): void {
    if (this.removed) return;
    this.settings = values;
    this.#hub.settingsChanged(this);
  }

  notify(event: CompanionAttentionEvent): boolean {
    return this.removed ? false : this.#hub.notify(this, event);
  }

  open(): void {
    if (!this.removed) this.#hub.open(this);
  }

  close(): void {
    if (!this.removed) this.#hub.close(this);
  }

  toggle(): boolean {
    return this.removed ? false : this.#hub.toggle(this);
  }

  /** 抽屉开着且正在展示本 host。 */
  isOpen(): boolean {
    return !this.removed && this.#hub.isShowing(this);
  }

  setTheme(colors: CompanionThemeColors): void {
    if (!this.removed) this.#hub.setTheme(colors);
  }

  setHeaderPresent(present: boolean): void {
    if (this.removed) return;
    this.headerPresent = present;
    this.#hub.headerChanged();
  }

  setWorkspace(workspaceId: string | null): void {
    if (!this.removed) this.#hub.setWorkspace(this, workspaceId);
  }

  /** 撤掉本 host 的登记：正在展示时先释放它的媒体会话与任务订阅，切到其它 host 或（最后一个时）销毁抽屉。 */
  unregister(): Promise<Done> {
    return this.#hub.unregister(this);
  }
}

export class DrawerHub {
  readonly protocol = DRAWER_HUB_PROTOCOL;
  readonly #createDrawer: (hooks: HubHooks) => HubDrawer;
  readonly #onEmpty: () => void;
  readonly #installations: DrawerInstallation[] = [];
  #drawer: HubDrawer | null = null;
  #active: DrawerInstallation | null = null;
  #sequence = 0;
  #disposing: Promise<Done> | null = null;

  constructor(createDrawer: (hooks: HubHooks) => HubDrawer, onEmpty: () => void = () => {}) {
    this.#createDrawer = createDrawer;
    this.#onEmpty = onEmpty;
  }

  get size(): number {
    return this.#installations.length;
  }

  get active(): DrawerInstallation | null {
    return this.#active;
  }

  get drawer(): HubDrawer | null {
    return this.#drawer;
  }

  register(input: InstallationInput): DrawerInstallation {
    const installation = new DrawerInstallation(this, ++this.#sequence, input);
    this.#installations.push(installation);
    if (!this.#drawer) {
      this.#drawer = this.#createDrawer({ openSettings: () => this.#active?.input.openSettings?.() });
    }
    // 第一个登记直接展示；之后的登记等用户从它的入口打开时才切过去，不打断正在展示的 host。
    if (!this.#active) void this.#activate(installation);
    return installation;
  }

  /** 抽屉开着且正在展示这个 host。 */
  isShowing(installation: DrawerInstallation): boolean {
    return this.#active === installation && Boolean(this.#drawer?.isOpen());
  }

  open(installation: DrawerInstallation): void {
    if (!this.#drawer) return;
    if (this.#active !== installation) void this.#activate(installation);
    this.#drawer.open();
  }

  close(installation: DrawerInstallation): void {
    if (this.#active === installation) this.#drawer?.close();
  }

  /** 同一个 host 的入口：开 / 关；另一个 host 的入口：切到那个 host 并保持打开。 */
  toggle(installation: DrawerInstallation): boolean {
    if (!this.#drawer) return false;
    if (this.#active === installation) return this.#drawer.toggle();
    void this.#activate(installation);
    this.#drawer.open();
    return true;
  }

  setTheme(colors: CompanionThemeColors): void {
    this.#drawer?.setTheme(colors);
  }

  setWorkspace(installation: DrawerInstallation, workspaceId: string | null): void {
    if (this.#active === installation) this.#drawer?.setWorkspace(workspaceId);
  }

  headerChanged(): void {
    this.#drawer?.setHeaderPresent(this.#installations.some((item) => item.headerPresent));
  }

  settingsChanged(installation: DrawerInstallation): void {
    if (this.#active === installation) this.#drawer?.setSettings(installation.settings);
  }

  /** 提醒可能来自当前没展示的 host：照常显示，「去处理」走发出提醒的那个 host。 */
  notify(installation: DrawerInstallation, event: CompanionAttentionEvent): boolean {
    return this.#drawer?.notify(event, (agentId) => installation.input.focusAgent(agentId)) ?? false;
  }

  retireDuplicates(installation: DrawerInstallation): void {
    for (const other of [...this.#installations]) {
      if (other !== installation && other.hostId === installation.hostId && other.id < installation.id) {
        if (this.#active === other) {
          // 先把展示权交给新登记，再撤旧的：抽屉不关闭。
          void this.#activate(installation);
        }
        void other.unregister();
      }
    }
  }

  unregister(installation: DrawerInstallation): Promise<Done> {
    if (installation.removed) return Promise.resolve();
    installation.removed = true;
    const index = this.#installations.indexOf(installation);
    if (index >= 0) this.#installations.splice(index, 1);
    this.headerChanged();
    if (this.#installations.length === 0) return this.#disposeDrawer();
    if (this.#active !== installation) return Promise.resolve();
    // 正在展示的 host 走了：切到最近登记的另一个 host（先释放走的这个 host 的资源）。
    const next = this.#installations[this.#installations.length - 1] ?? null;
    return next ? this.#activate(next) : Promise.resolve();
  }

  /** 版本不同的 hub 被替换时：撤掉全部登记并销毁抽屉。 */
  disposeAll(): Promise<Done> {
    for (const installation of this.#installations.splice(0)) installation.removed = true;
    return this.#disposeDrawer();
  }

  #activate(installation: DrawerInstallation): Promise<Done> {
    if (!this.#drawer || this.#active === installation) return Promise.resolve();
    this.#active = installation;
    return this.#drawer.setSources(installation.input.sources, installation.settings);
  }

  #disposeDrawer(): Promise<Done> {
    if (this.#disposing) return this.#disposing;
    const drawer = this.#drawer;
    this.#drawer = null;
    this.#active = null;
    this.#onEmpty();
    this.#disposing = (drawer ? drawer.dispose() : Promise.resolve()).finally(() => {
      this.#disposing = null;
    });
    return this.#disposing;
  }
}
