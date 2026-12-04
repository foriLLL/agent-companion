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
  // 一层卡片表面（surface1 + 发丝边框）放在 surface0 的面板上；标题栏与内容之间不再加分隔线，避免双重灰框。
  return (
    <View
      testID={`companion-section-${id}`}
      style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, backgroundColor: colors.surface1, overflow: "hidden" }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", minHeight: 34, paddingRight: 4 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={toggleLabel}
          accessibilityState={{ expanded: open }}
          style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 10, paddingRight: 6, paddingVertical: 8 }}
          onPress={onToggle}
        >
          <Icon name={icon} size={13} color={colors.foregroundMuted} />
          <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
            {title}
          </Text>
          {badge ?? null}
          <View style={{ flex: 1 }} />
          <View style={{ opacity: 0.6 }}>
            <Icon name={open ? "ChevronDown" : "ChevronRight"} size={12} color={colors.foregroundMuted} />
          </View>
        </Pressable>
        {accessory ?? null}
      </View>
      {open ? <View>{children}</View> : null}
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
      style={{ paddingHorizontal: 5, paddingVertical: 5, borderRadius: 6, opacity: disabled ? 0.35 : 0.85 }}
      onPress={onPress}
    >
      <Icon name={icon} size={13} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
}

/** 小圆角计数角标：warning 是待处理数（实心暖色），muted 是分组计数（柔和底色）。 */
export function CountBadge({ count, theme, tone = "warning" }: { count: number; theme: Theme; tone?: "warning" | "muted" }) {
  if (count <= 0) return null;
  const warning = tone === "warning";
  return (
    <View
      style={{
        minWidth: 16,
        height: 16,
        paddingHorizontal: 5,
        borderRadius: 8,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: warning ? theme.colors.statusWarning : theme.colors.surface2,
      }}
    >
      <Text style={{ color: warning ? theme.colors.surface0 : theme.colors.foregroundMuted, fontSize: 10, fontWeight: warning ? "700" : "600", fontVariant: ["tabular-nums"] }}>
        {count > 99 ? "99+" : String(count)}
      </Text>
    </View>
  );
}
