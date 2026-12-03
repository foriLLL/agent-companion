import { type PluginScreenProps, useAgents, useTranslation } from "@getpaseo/plugin/client";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { messages } from "./i18n.ts";
import { compareTasks, isPendingAgent, nextInRotation } from "./tasks-model.ts";

export const JUMP_SCREEN_ID = "jump";

// 上次跳到的 Agent，用来在多个待处理 Agent 之间轮转。只活在本次客户端会话里。
let lastJumpedId: string | null = null;

/**
 * 「跳到下一个待处理 Agent」。全局命令拿不到导航，只能打开插件页面；
 * 这个页面一出现就跳到下一个待处理的 Agent，没有时显示提示。
 */
export function JumpScreen({ theme, layout, navigation, params }: PluginScreenProps) {
  const { t } = useTranslation(messages);
  const pending = useAgents({ where: isPendingAgent, orderBy: compareTasks });
  const [state, setState] = useState("jumping" as "jumping" | "none" | "unsupported");
  const handledNonce = useRef(null as string | null);
  const nonce = params.nonce ?? "";

  useEffect(() => {
    if (handledNonce.current === nonce) return;
    if (!navigation) {
      setState("unsupported");
      return;
    }
    const next = nextInRotation(pending, lastJumpedId);
    handledNonce.current = nonce;
    if (!next) {
      setState("none");
      return;
    }
    lastJumpedId = next.id;
    navigation.openAgent({ agentId: next.id, focusHost: true });
  }, [nonce, navigation, pending]);

  return (
    <View style={{ flex: 1, padding: layout.compact ? 16 : 24, backgroundColor: theme.colors.surface0, justifyContent: "center" }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, textAlign: "center" }}>
        {state === "jumping" ? t("tasks.jumping") : t("tasks.nonePending")}
      </Text>
    </View>
  );
}
