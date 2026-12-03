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
  mediaCancelRpc,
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

function MediaSurface({ cardId, theme, layout, navigation, host }: MediaPanelProps) {
  const { t, locale } = useTranslation(messages);
  const [targetId, setTargetId] = useState(createTargetId);
  // 后台播放会话的标识（ready 事件带来）：宽限期内重连仍是同一个值，卡片继续播放；
  // 会话被回收后重建会换新值，卡片据此重新挂载，不再拿旧的 playbackId 请求。
  const [session, setSession] = useState(null as string | null);
  const [mountError, setMountError] = useState("");
  const [alert, setAlert] = useState(null as AttentionEvent | null);
  const [summary, setSummary] = useState("");
  const [confirm, setConfirm] = useState(null as PendingConfirm | null);
  const containerRef = useRef(null as View | null);
  const handleRef = useRef(null as MediaCardHandle | null);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const tRef = useRef(t);
  tRef.current = t;

  const call = useRpc(mediaCallRpc);
  const bytes = useRpc(mediaBytesRpc);
  const cancel = useRpc(mediaCancelRpc);
  const release = useRpc(mediaReleaseRpc);
  const releaseRef = useRef(release);
  releaseRef.current = release;

  const subscription = useSubscription(mediaSessionSubscription, { card: cardId, targetId }, (event) => {
    if (event.type === "ready") {
      setSession((current) => (current === event.session ? current : event.session));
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
          confirmLabel: request.confirmLabel ?? tRef.current("media.confirm"),
          destructive: request.destructive === true,
          resolve,
        });
      }),
    [],
  );

  // 后台资源归订阅（targetId）所有：只在 targetId 换掉或面板卸载时立即释放；订阅断开后的宽限回收是兜底。
  // 切换语言、主题或重新挂载卡片都不释放，避免新卡片的请求落到已回收的会话上。
  useEffect(() => {
    return () => {
      releaseRef.current({ card: cardId, targetId }).catch(() => undefined);
    };
  }, [cardId, targetId]);

  // 卡片界面：session 就绪后挂载；session 换代（后台已回收旧会话）时重建。
  // 切换界面语言不重建：卡片卸载时自身的清理请求已经发不出去（卡片的 signal 先中止），重建会丢掉正在进行的播放；
  // 卡片里的文字在下次挂载时用新语言。只有面板卸载、targetId 换掉（经 media.release）或 session 换代才销毁卡片，
  // 这几种情况下后台资源都已经或同时被回收。
  useEffect(() => {
    if (session === null) return undefined;
    let handle: MediaCardHandle | null = null;
    try {
      handle = mountMediaCard(containerRef.current, {
        cardId,
        theme: themeRef.current.colors,
        locale: localeRef.current,
        transport: {
          call: (operation, params, requestId) => call({ card: cardId, targetId, operation, params, requestId }),
          bytes: (operation, params, requestId) => bytes({ card: cardId, targetId, operation, params, requestId }),
          cancel: (requestId) => cancel({ card: cardId, targetId, requestId }),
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
    };
  }, [session, cardId, targetId, call, bytes, cancel, confirmAction]);

  useEffect(() => {
    handleRef.current?.setTheme(theme.colors);
  }, [theme]);

  const retry = useCallback(() => {
    setSession(null);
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

  const failure = subscription.status === "error" ? subscription.error.message : mountError;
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
      ) : session === null ? (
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
          {navigation && alert.agentId ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("media.goHandle")}
              style={styles.button}
              onPress={() => {
                const agentId = alert.agentId;
                setAlert(null);
                if (agentId) navigation.openAgent({ agentId, serverId: host.id, focusHost: true });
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
