import type { PluginButtonRegistration, PluginClientContext, PluginText } from "@getpaseo/plugin/client";
import { COMPANION_ICON } from "../shared/brand-icon.ts";
import { type CompanionSettings, DEFAULT_SETTINGS, type MediaCardId, settingsSubscription } from "../shared/contracts.ts";
import { messages } from "./i18n.ts";

export const MEDIA_PANEL_IDS: Readonly<Record<MediaCardId, string>> = { hongguo: "hongguo", emby: "emby" };
export const MEDIA_SCREEN_IDS: Readonly<Record<MediaCardId, string>> = { hongguo: "hongguo-screen", emby: "emby-screen" };
/** 伴侣侧栏：额度、任务、红果、Emby 上下堆叠，默认放在对话流右侧的 Explorer 栏。 */
export const COMPANION_PANEL_ID = "companion";

type PanelLocation = "workspace" | "explorer";
type OpenPanelClient = Pick<PluginClientContext, "openPanel">;

/** 决定标题栏按钮是否显示的设置项。 */
export type CompanionFlags = Pick<CompanionSettings, "usage" | "tasks" | "hongguo" | "emby">;

/** 手机上只有额度与任务；桌面 / 网页端再加红果、Emby。任何一张可见就显示伴侣入口。 */
export function companionVisible(flags: CompanionFlags, web: boolean): boolean {
  return flags.usage || flags.tasks || (web && (flags.hongguo || flags.emby));
}

/**
 * 打开伴侣侧栏。location: "explorer" 时 Paseo（0.18.2 起）把面板放进工作区右侧的 Explorer 栏：
 * 栏收起时先展开（宽布局），已经打开时只切到这个面板，不另开标签页，也不盖住对话流。
 */
export function openCompanionPanel(client: OpenPanelClient, workspaceId: string): void {
  client.openPanel(COMPANION_PANEL_ID, { workspaceId, location: "explorer" });
}

/**
 * 单独打开红果 / Emby。默认放在对话旁的 Explorer 栏；「放大看」时传 "workspace"，作为工作区标签页打开
 * （之后也可以拖到别的分屏）。
 */
export function openMediaPanel(client: OpenPanelClient, workspaceId: string, card: MediaCardId, location: PanelLocation = "explorer"): void {
  client.openPanel(MEDIA_PANEL_IDS[card], { workspaceId, location });
}

/**
 * 标题栏按钮按工作区注册（addHeaderButton 需要 workspaceId），点一下就在对话流右边打开伴侣侧栏。
 * 由 syncHeaderButtons 按工作区集合增删登记、按设置推送更新可见性；不依赖任何界面组件恰好被渲染。
 */
export class HeaderButtonRegistry {
  readonly #client: PluginClientContext;
  readonly #web: boolean;
  readonly #buttons = new Map<string, PluginButtonRegistration<PluginText>>();
  #flags: CompanionFlags = pickFlags(DEFAULT_SETTINGS);
  #disposed = false;

  constructor(client: PluginClientContext, options: { web?: boolean } = {}) {
    this.#client = client;
    this.#web = options.web ?? true;
  }

  get size(): number {
    return this.#buttons.size;
  }

  ensure(workspaceId: string): void {
    if (this.#disposed || !workspaceId || this.#buttons.has(workspaceId)) return;
    const registration = this.#client.addHeaderButton({
      id: "companion",
      workspaceId,
      button: this.#button(workspaceId),
    });
    this.#buttons.set(workspaceId, registration);
  }

  /** 工作区被删除或归档：撤掉它的按钮。 */
  remove(workspaceId: string): void {
    const registration = this.#buttons.get(workspaceId);
    if (!registration) return;
    this.#buttons.delete(workspaceId);
    registration.remove();
  }

  has(workspaceId: string): boolean {
    return this.#buttons.has(workspaceId);
  }

  workspaceIds(): string[] {
    return [...this.#buttons.keys()];
  }

  setFlags(values: CompanionFlags): void {
    const next = pickFlags(values);
    const changed = companionVisible(next, this.#web) !== companionVisible(this.#flags, this.#web);
    this.#flags = next;
    if (!changed) return;
    for (const [workspaceId, registration] of this.#buttons) registration.update(this.#button(workspaceId));
  }

  dispose(): void {
    this.#disposed = true;
    for (const registration of this.#buttons.values()) registration.remove();
    this.#buttons.clear();
  }

  #button(workspaceId: string) {
    return {
      title: messages.message("companion.open"),
      icon: COMPANION_ICON,
      visible: companionVisible(this.#flags, this.#web),
      behavior: { kind: "action" as const, onPress: () => openCompanionPanel(this.#client, workspaceId) },
    };
  }
}

function pickFlags(values: CompanionFlags): CompanionFlags {
  return { usage: values.usage, tasks: values.tasks, hongguo: values.hongguo, emby: values.emby };
}

interface WorkspaceEntryLike {
  readonly id: string;
  readonly archivedAt?: string | null;
}

type WorkspaceUpdateLike = { kind: "upsert"; workspace: WorkspaceEntryLike } | { kind: "remove"; id: string } | { kind: string };

interface WorkspacePageLike {
  readonly entries: readonly WorkspaceEntryLike[];
  readonly pageInfo?: { readonly nextCursor?: string | null } | null;
}

interface WorkspaceSnapshotObserverLike {
  snapshot(snapshot: WorkspacePageLike): void;
  update(message: unknown): void;
}

interface WorkspaceListOptionsLike {
  subscribe?: {};
  page?: { limit: number; cursor?: string };
}

/** syncHeaderButtons 用到的那部分客户端（测试里用假的）。 */
export interface HeaderButtonSyncClient {
  readonly paseo: {
    readonly workspaces: {
      list(options: WorkspaceListOptionsLike): Promise<WorkspacePageLike & {
        subscription?: {
          release(): unknown;
          subscribe?(observer: WorkspaceSnapshotObserverLike): () => void;
        } | null;
      }>;
      subscribe(handler: (update: WorkspaceUpdateLike) => void): () => void;
    };
  };
  subscribe: PluginClientContext["subscribe"];
}

/** Paseo 每页最多 200 个工作区。 */
export const WORKSPACE_PAGE_SIZE = 200;

function isLive(entry: WorkspaceEntryLike): boolean {
  return !entry.archivedAt;
}

type IdSet = { add(id: string): unknown; delete(id: string): unknown };

function applyUpdate(live: IdSet, update: WorkspaceUpdateLike): void {
  if (update.kind === "upsert" && "workspace" in update) {
    if (isLive(update.workspace)) live.add(update.workspace.id);
    else live.delete(update.workspace.id);
  } else if (update.kind === "remove" && "id" in update) {
    live.delete(update.id);
  }
}

/**
 * 让标题栏按钮跟着工作区集合与设置走：
 * - 先订阅增量（不漏掉 list 期间的变化），再带订阅 list；
 * - 订阅的每一份快照（首次，以及断线重连后 SDK 重新下发的）都触发一次全量对账：按 pageInfo.nextCursor
 *   取完所有分页，得到完整的在用工作区集合，再把对账期间收到的增量叠加上去，最后对登记表做增删；
 * - 平时的增量直接增删；设置推送更新伴侣入口的可见性。返回清理函数。
 */
export function syncHeaderButtons(client: HeaderButtonSyncClient, registry: HeaderButtonRegistry, onError: (error: unknown) => void = () => {}): () => void {
  let stopped = false;
  let release: { release(): unknown } | null = null;
  let stopSnapshots: (() => void) | null = null;
  let generation = 0;
  // 正在对账时记下收到的增量，对账完成后叠加到全量集合上。首份快照之前就开始记。
  let journal: WorkspaceUpdateLike[] | null = [];
  const stopUpdates = client.paseo.workspaces.subscribe((update) => {
    if (stopped) return;
    journal?.push(update);
    applyUpdate({ add: (id) => registry.ensure(id), delete: (id) => registry.remove(id) }, update);
  });

  const reconcile = async (first: WorkspacePageLike) => {
    const mine = ++generation;
    const updates = journal ?? [];
    journal = updates;
    const live = new Set([] as string[]);
    let page = first;
    for (;;) {
      for (const entry of page.entries) if (isLive(entry)) live.add(entry.id);
      const cursor = page.pageInfo?.nextCursor;
      if (!cursor) break;
      page = await client.paseo.workspaces.list({ page: { limit: WORKSPACE_PAGE_SIZE, cursor } });
      if (stopped || mine !== generation) return;
    }
    if (stopped || mine !== generation) return;
    journal = null;
    for (const update of updates) applyUpdate(live, update);
    for (const id of registry.workspaceIds()) if (!live.has(id)) registry.remove(id);
    for (const id of live) registry.ensure(id);
  };
  const onSnapshot = (snapshot: WorkspacePageLike) => {
    if (stopped) return;
    // 重连后的快照：从这一刻起记增量。
    if (generation > 0) journal = [];
    reconcile(snapshot).catch((error: unknown) => {
      if (!stopped) onError(error);
    });
  };

  client.paseo.workspaces
    .list({ subscribe: {}, page: { limit: WORKSPACE_PAGE_SIZE } })
    .then((result) => {
      if (stopped) {
        void result.subscription?.release();
        return;
      }
      release = result.subscription ?? null;
      if (typeof result.subscription?.subscribe === "function") {
        // subscribe 会立即投递当前快照，之后每次重连再投递新的快照。
        stopSnapshots = result.subscription.subscribe({ snapshot: onSnapshot, update: () => undefined });
      } else {
        onSnapshot(result);
      }
    })
    .catch(onError);
  const settings = client.subscribe(settingsSubscription, {}, (values) => {
    if (!stopped) registry.setFlags(values);
  });
  return () => {
    stopped = true;
    stopUpdates();
    stopSnapshots?.();
    stopSnapshots = null;
    void Promise.resolve(release?.release()).catch(() => undefined);
    release = null;
    void settings.release().catch(() => undefined);
  };
}
