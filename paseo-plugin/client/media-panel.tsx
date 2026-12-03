import { useRpc, useSettings, useSubscription, useTranslation, type PluginHostNavigationActions, type PluginHostProps } from "@getpaseo/plugin/client";
import { Loading, Modal } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  type AttentionEvent,
  companionSettings,
  type MediaCardId,
  mediaBytesRpc,
  mediaCallRpc,
  mediaReleaseRpc,
  mediaSessionSubscription,
} from "../shared/contracts.ts";
import { messages } from "./i18n.ts";
import { createTargetId } from "./ids.ts";
import { type MediaCardHandle, mountMediaCard } from "./web.ts";

export interface MediaPanelProps extends PluginHostProps {
  cardId: MediaCardId;
  navigation?: PluginHostNavigationActions;
}

interface PendingConfirm {
  title: string;
  message: string;
  confirmLabel: string;
  destructive: boolean;
  resolve(value: boolean): void;
}

/** 红果 / Emby 面板（工作区面板与独立页面共用）。只在桌面端和网页端挂载卡片界面。 */
export function MediaPanel(props: MediaPanelProps) {
  const { theme, layout, cardId } = props;
  const { t } = useTranslation(messages);
  const settings = useSettings(companionSettings);
  const styles = useMemo(() => fallbackStyles(theme, layout.compact), [theme, layout.compact]);
  if (Platform.OS !== "web") {
    return (
      <View style={styles.root}>
        <Text style={styles.text}>{t("media.nativeUnavailable")}</Text>
      </View>
    );
  }
  if (settings.status === "loading") return <Loading />;
  if (settings.status === "ready" && !settings.values[cardId]) {
    return (
      <View style={styles.root}>
        <Text style={styles.text}>{t("media.disabled")}</Text>
      </View>
    );
  }
  return <MediaSurface {...props} />;
}

function fallbackStyles(theme: PluginHostProps["theme"], compact: boolean) {
  return {
    root: { flex: 1, padding: compact ? 16 : 24, backgroundColor: theme.colors.surface0, justifyContent: "center" as const },
    text: { color: theme.colors.foregroundMuted, fontSize: 13, textAlign: "center" as const },
  };
}

function MediaSurface({ cardId, theme, layout, navigation }: MediaPanelProps) {
  const { t, locale } = useTranslation(messages);
  const [targetId, setTargetId] = useState(createTargetId);
  const [ready, setReady] = useState(false);
  const [mountError, setMountError] = useState("");
  const [alert, setAlert] = useState(null as AttentionEvent | null);
  const [summary, setSummary] = useState("");
  const [confirm, setConfirm] = useState(null as PendingConfirm | null);
  const containerRef = useRef(null as View | null);
  const handleRef = useRef(null as MediaCardHandle | null);
  const themeRef = useRef(theme);
  themeRef.current = theme;

  const call = useRpc(mediaCallRpc);
  const bytes = useRpc(mediaBytesRpc);
  const release = useRpc(mediaReleaseRpc);

  const session = useSubscription(mediaSessionSubscription, { card: cardId, targetId }, (event) => {
    if (event.type === "ready") {
      setReady(true);
      return;
    }
    // 提醒只在有媒体播放时打断；pause 级别先暂停再显示「去处理」。
    const handle = handleRef.current;
    if (!handle?.isPlaying()) return;
    if (event.event.pause) handle.pauseMedia();
    setAlert(event.event);
  });

  const confirmAction = useCallback(
    (request: { title?: string; message?: string; confirmLabel?: string; destructive?: boolean }) =>
      new Promise((resolve: (value: boolean) => void) => {
        setConfirm({
          title: request.title ?? "",
          message: request.message ?? "",
          confirmLabel: request.confirmLabel ?? t("media.confirm"),
          destructive: request.destructive === true,
          resolve,
        });
      }),
    [t],
  );

  useEffect(() => {
    if (!ready) return undefined;
    let handle: MediaCardHandle | null = null;
    try {
      handle = mountMediaCard(containerRef.current, {
        cardId,
        theme: themeRef.current.colors,
        locale,
        transport: {
          call: (operation, params) => call({ card: cardId, targetId, operation, params }),
          bytes: (operation, params) => bytes({ card: cardId, targetId, operation, params }),
        },
        onHeader: (header) => setSummary(typeof header.summary === "string" ? header.summary : ""),
        confirmAction,
        onError: (error) => console.warn(`[agent-companion] ${cardId}:`, error instanceof Error ? error.message : error),
      });
      setMountError("");
    } catch (error) {
      setMountError(error instanceof Error ? error.message : String(error));
    }
    handleRef.current = handle;
    return () => {
      handleRef.current = null;
      void handle?.dispose();
      // 立即回收后台的播放会话、FFmpeg 进程与临时目录；订阅断开后的宽限回收是兜底。
      release({ card: cardId, targetId }).catch(() => undefined);
    };
    // locale 变化时重新挂载，卡片文案跟着切换。
  }, [ready, cardId, targetId, locale, call, bytes, release, confirmAction]);

  useEffect(() => {
    handleRef.current?.setTheme(theme.colors);
  }, [theme]);

  const retry = useCallback(() => {
    setReady(false);
    setMountError("");
    setTargetId(createTargetId());
  }, []);

  const styles = useMemo(
    () => ({
      root: { flex: 1, backgroundColor: theme.colors.surface0 },
      bar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        paddingHorizontal: layout.compact ? 12 : 16,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      barText: { flex: 1, color: theme.colors.foreground, fontSize: 12 },
      barMuted: { flex: 1, color: theme.colors.foregroundMuted, fontSize: 12 },
      alertTitle: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
      alertBody: { color: theme.colors.foregroundMuted, fontSize: 12 },
      alertBox: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 12,
        paddingHorizontal: layout.compact ? 12 : 16,
        paddingVertical: 10,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      },
      button: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, backgroundColor: theme.colors.accent },
      buttonText: { color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" as const },
      ghost: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, borderWidth: 1, borderColor: theme.colors.border },
      ghostText: { color: theme.colors.foreground, fontSize: 12 },
      danger: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, backgroundColor: theme.colors.statusDanger },
      container: { flex: 1, minHeight: 0 },
      modalText: { color: theme.colors.foreground, fontSize: 14 },
      modalActions: { flexDirection: "row" as const, justifyContent: "flex-end" as const, gap: 8 },
    }),
    [theme, layout.compact],
  );

  const failure = session.status === "error" ? session.error.message : mountError;
  const closeConfirm = (value: boolean) => {
    confirm?.resolve(value);
    setConfirm(null);
  };

  return (
    <View style={styles.root}>
      {failure ? (
        <View style={styles.bar}>
          <Text style={styles.barText}>{t("media.failed", { message: failure })}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel={t("media.retry")} style={styles.ghost} onPress={retry}>
            <Text style={styles.ghostText}>{t("media.retry")}</Text>
          </Pressable>
        </View>
      ) : !ready ? (
        <View style={styles.bar}>
          <Text style={styles.barMuted}>{t("media.connecting")}</Text>
        </View>
      ) : summary ? (
        <View style={styles.bar}>
          <Text style={styles.barMuted} numberOfLines={1}>
            {summary}
          </Text>
        </View>
      ) : null}
      {alert ? (
        <View style={styles.alertBox} accessibilityRole="alert">
          <View style={{ flex: 1 }}>
            <Text style={styles.alertTitle} numberOfLines={1}>
              {alert.title}
            </Text>
            <Text style={styles.alertBody} numberOfLines={2}>
              {alert.body}
            </Text>
          </View>
          {navigation ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("media.goHandle")}
              style={styles.button}
              onPress={() => {
                const agentId = alert.agentId;
                setAlert(null);
                navigation.openAgent({ agentId, focusHost: true });
              }}
            >
              <Text style={styles.buttonText}>{t("media.goHandle")}</Text>
            </Pressable>
          ) : null}
          <Pressable accessibilityRole="button" accessibilityLabel={t("media.dismiss")} style={styles.ghost} onPress={() => setAlert(null)}>
            <Text style={styles.ghostText}>{t("media.dismiss")}</Text>
          </Pressable>
        </View>
      ) : null}
      <View ref={containerRef} style={styles.container} />
      <Modal title={confirm?.title ?? ""} open={confirm !== null} onOpenChange={(open) => (open ? undefined : closeConfirm(false))}>
        <Modal.Content>
          <Text style={styles.modalText}>{confirm?.message ?? ""}</Text>
          <View style={styles.modalActions}>
            <Pressable accessibilityRole="button" accessibilityLabel={t("media.cancel")} style={styles.ghost} onPress={() => closeConfirm(false)}>
              <Text style={styles.ghostText}>{t("media.cancel")}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={confirm?.confirmLabel ?? t("media.confirm")}
              style={confirm?.destructive ? styles.danger : styles.button}
              onPress={() => closeConfirm(true)}
            >
              <Text style={styles.buttonText}>{confirm?.confirmLabel ?? t("media.confirm")}</Text>
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}
