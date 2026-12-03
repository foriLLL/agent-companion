import type { PluginButtonMenuEntry, PluginButtonRegistration, PluginClientContext, PluginText } from "@getpaseo/plugin/client";
import { DEFAULT_SETTINGS, type MediaCardId, settingsSubscription } from "../shared/contracts.ts";
import { messages } from "./i18n.ts";

export const MEDIA_PANEL_IDS: Readonly<Record<MediaCardId, string>> = { hongguo: "hongguo", emby: "emby" };
export const MEDIA_SCREEN_IDS: Readonly<Record<MediaCardId, string>> = { hongguo: "hongguo-screen", emby: "emby-screen" };

type CardFlags = Record<MediaCardId, boolean>;

/**
 * 在工作区面板里打开红果 / Emby。
 * Paseo 0.18.2 给插件的只有 openPanel(id, { workspaceId, location })，没有「聊天旁分屏」的放置参数；
 * 面板作为工作区标签页打开，用户可以拖到旁边分屏。
 */
export function openMediaPanel(client: Pick<PluginClientContext, "openPanel">, workspaceId: string, card: MediaCardId): void {
  client.openPanel(MEDIA_PANEL_IDS[card], { workspaceId, location: "workspace" });
}

/**
 * 标题栏按钮按工作区注册（addHeaderButton 需要 workspaceId）。
 * 由 syncHeaderButtons 按工作区集合增删登记、按设置推送更新可见性；不依赖任何界面组件恰好被渲染。
 */
export class HeaderButtonRegistry {
  readonly #client: PluginClientContext;
  readonly #buttons = new Map<string, PluginButtonRegistration<PluginText>>();
  #cards: CardFlags = { hongguo: DEFAULT_SETTINGS.hongguo, emby: DEFAULT_SETTINGS.emby };
  #disposed = false;

  constructor(client: PluginClientContext) {
    this.#client = client;
  }

  get size(): number {
    return this.#buttons.size;
  }

  ensure(workspaceId: string): void {
    if (this.#disposed || !workspaceId || this.#buttons.has(workspaceId)) return;
    const registration = this.#client.addHeaderButton({
      id: "media",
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

  setCards(cards: CardFlags): void {
    if (this.#cards.hongguo === cards.hongguo && this.#cards.emby === cards.emby) return;
    this.#cards = { hongguo: cards.hongguo, emby: cards.emby };
    for (const [workspaceId, registration] of this.#buttons) registration.update(this.#button(workspaceId));
  }

  dispose(): void {
    this.#disposed = true;
    for (const registration of this.#buttons.values()) registration.remove();
    this.#buttons.clear();
  }

  #button(workspaceId: string) {
    const item = (card: MediaCardId, icon: string): PluginButtonMenuEntry<PluginText> => ({
      kind: "item",
      id: card,
      title: messages.message(card === "hongguo" ? "media.openHongguo" : "media.openEmby"),
      icon,
      visible: this.#cards[card],
      behavior: { kind: "action", onPress: () => openMediaPanel(this.#client, workspaceId, card) },
    });
    return {
      title: messages.message("media.header"),
      icon: "Clapperboard",
      visible: this.#cards.hongguo || this.#cards.emby,
      behavior: { kind: "menu" as const, items: [item("hongguo", "Popcorn"), item("emby", "Tv")] },
    };
  }
}

interface WorkspaceEntryLike {
  readonly id: string;
  readonly archivedAt?: string | null;
}

type WorkspaceUpdateLike = { kind: "upsert"; workspace: WorkspaceEntryLike } | { kind: "remove"; id: string } | { kind: string };

/** syncHeaderButtons 用到的那部分客户端（测试里用假的）。 */
export interface HeaderButtonSyncClient {
  readonly paseo: {
    readonly workspaces: {
      list(options: { subscribe: {} }): Promise<{
        entries: readonly WorkspaceEntryLike[];
        subscription?: { release(): unknown } | null;
      }>;
      subscribe(handler: (update: WorkspaceUpdateLike) => void): () => void;
    };
  };
  subscribe: PluginClientContext["subscribe"];
}

function isLive(entry: WorkspaceEntryLike): boolean {
  return !entry.archivedAt;
}

/**
 * 让标题栏按钮跟着工作区集合与设置走：先订阅增量（不漏掉 list 期间的变化），再 list 一次补齐现有工作区；
 * 新建的工作区补登记，删除 / 归档的撤掉；设置推送更新红果 / Emby 的可见性。返回清理函数。
 */
export function syncHeaderButtons(client: HeaderButtonSyncClient, registry: HeaderButtonRegistry, onError: (error: unknown) => void = () => {}): () => void {
  let stopped = false;
  let release: { release(): unknown } | null = null;
  const removed = new Set([] as string[]);
  const stopUpdates = client.paseo.workspaces.subscribe((update) => {
    if (stopped) return;
    if (update.kind === "upsert" && "workspace" in update) {
      if (isLive(update.workspace)) {
        removed.delete(update.workspace.id);
        registry.ensure(update.workspace.id);
      } else {
        registry.remove(update.workspace.id);
      }
    } else if (update.kind === "remove" && "id" in update) {
      removed.add(update.id);
      registry.remove(update.id);
    }
  });
  client.paseo.workspaces
    .list({ subscribe: {} })
    .then((result) => {
      if (stopped) {
        void result.subscription?.release();
        return;
      }
      release = result.subscription ?? null;
      for (const entry of result.entries) {
        if (isLive(entry) && !removed.has(entry.id)) registry.ensure(entry.id);
      }
    })
    .catch(onError);
  const settings = client.subscribe(settingsSubscription, {}, (values) => {
    if (!stopped) registry.setCards({ hongguo: values.hongguo, emby: values.emby });
  });
  return () => {
    stopped = true;
    stopUpdates();
    void Promise.resolve(release?.release()).catch(() => undefined);
    release = null;
    void settings.release().catch(() => undefined);
  };
}
