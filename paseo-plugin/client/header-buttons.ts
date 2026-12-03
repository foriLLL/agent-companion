import type { PluginButtonMenuEntry, PluginButtonRegistration, PluginClientContext, PluginText } from "@getpaseo/plugin/client";
import { DEFAULT_SETTINGS, type MediaCardId } from "../shared/contracts.ts";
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
 * 工作区行徽标、媒体面板渲染时调用 ensure；设置变化时 setCards 原地更新所有按钮的可见性。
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
