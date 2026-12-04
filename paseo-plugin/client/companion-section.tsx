import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";

export type Theme = PluginHostProps["theme"];

export interface CompanionSectionProps {
  /** 卡片 id（usage / tasks / hongguo / emby），只用于 testID。 */
  id: string;
  title: string;
  icon: string;
  theme: Theme;
  open: boolean;
  /** 展开 / 收起按钮的无障碍标签。 */
  toggleLabel: string;
  onToggle(): void;
  /** 标题右侧的小角标（如待处理数）。 */
  badge?: ReactNode;
  /** 标题栏右侧的独立按钮（刷新、跳下一个、高度、放大）。与标题的点击区域互不干扰。 */
  accessory?: ReactNode;
  children?: ReactNode;
}

/**
 * 伴侣侧栏里的一张可折叠卡片：标题栏点一下展开 / 收起，收起时不渲染内容（媒体卡片据此卸载播放器、释放后台会话）。
 * 只用 React Native 组件，手机端也能用。
 */
export function CompanionSection({ id, title, icon, theme, open, toggleLabel, onToggle, badge, accessory, children }: CompanionSectionProps) {
  const colors = theme.colors;
  return (
    <View
      testID={`companion-section-${id}`}
      style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.surface1, overflow: "hidden" }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", minHeight: 34, paddingRight: 4 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={toggleLabel}
          accessibilityState={{ expanded: open }}
          style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 8, paddingVertical: 7 }}
          onPress={onToggle}
        >
          <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
          <Icon name={icon} size={14} color={colors.foreground} />
          <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
            {title}
          </Text>
          {badge ?? null}
        </Pressable>
        {accessory ?? null}
      </View>
      {open ? <View style={{ borderTopWidth: 1, borderTopColor: colors.border }}>{children}</View> : null}
    </View>
  );
}

/** 标题栏右侧的小图标按钮。 */
export function SectionIconButton({ icon, label, theme, onPress, disabled }: { icon: string; label: string; theme: Theme; onPress(): void; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: disabled === true }}
      disabled={disabled}
      hitSlop={4}
      style={{ paddingHorizontal: 6, paddingVertical: 6, opacity: disabled ? 0.4 : 1 }}
      onPress={onPress}
    >
      <Icon name={icon} size={14} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
}

/** 小圆角计数角标（待处理数）。 */
export function CountBadge({ count, theme, tone = "warning" }: { count: number; theme: Theme; tone?: "warning" | "muted" }) {
  if (count <= 0) return null;
  const background = tone === "warning" ? theme.colors.statusWarning : theme.colors.surface2;
  return (
    <View style={{ minWidth: 16, height: 16, paddingHorizontal: 4, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: background }}>
      <Text style={{ color: tone === "warning" ? theme.colors.surface0 : theme.colors.foreground, fontSize: 10, fontWeight: "700" }}>{count > 99 ? "99+" : String(count)}</Text>
    </View>
  );
}
