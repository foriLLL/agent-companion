import { type PluginSidebarItemProps, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { companionSettings, type MediaCardId } from "../shared/contracts.ts";
import { MEDIA_SCREEN_IDS } from "./header-buttons.ts";
import { messages } from "./i18n.ts";

const ICONS: Record<MediaCardId, string> = { hongguo: "Popcorn", emby: "Tv" };

/** 侧栏底部的红果 / Emby 入口（只在网页端注册），在设置里关闭的卡片不显示。 */
export function MediaSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(companionSettings);
  if (settings.status !== "ready") return null;
  const cards = (["hongguo", "emby"] as const).filter((card) => settings.values[card]);
  return (
    <>
      {cards.map((card) => (
        <SidebarRow
          key={card}
          id={card}
          icon={ICONS[card]}
          label={t(`plugin.${card}`)}
          active={currentScreen?.screenId === MEDIA_SCREEN_IDS[card]}
          onPress={() => openScreen({ screenId: MEDIA_SCREEN_IDS[card] })}
        />
      ))}
    </>
  );
}
