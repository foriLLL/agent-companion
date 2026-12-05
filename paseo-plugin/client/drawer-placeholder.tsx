import { type PluginHostProps, useTranslation } from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";
import type { DrawerBridge } from "./drawer-bridge.ts";
import { messages } from "./i18n.ts";

/**
 * 桌面 / 网页端旧标签页的迁移占位：以前打开过的「伴侣 / 红果 / Emby」工作区面板（以及红果 / Emby 独立页面）
 * 仍然注册，避免 Paseo 报「面板不存在」；内容换成一句说明和一个直接打开全局抽屉的按钮。
 */
export function DrawerPlaceholder({ theme, bridge }: Pick<PluginHostProps, "theme"> & { bridge: DrawerBridge }) {
  const { t } = useTranslation(messages);
  const colors = theme.colors;
  return (
    <View testID="drawer-placeholder" style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24, backgroundColor: colors.surface0 }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12.5, lineHeight: 19, textAlign: "center", maxWidth: 320 }}>{t("drawer.moved")}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("drawer.open")}
        style={{ paddingHorizontal: 12, paddingVertical: 6, borderRadius: 7, borderWidth: 1, borderColor: colors.border }}
        onPress={() => bridge.open()}
      >
        <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "500" }}>{t("drawer.open")}</Text>
      </Pressable>
    </View>
  );
}
