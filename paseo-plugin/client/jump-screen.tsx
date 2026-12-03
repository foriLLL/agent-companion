import { type PluginScreenProps, useAgents, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { companionSettings } from "../shared/contracts.ts";
import { messages } from "./i18n.ts";
import { compareTasks, decideJump, isPendingAgent } from "./tasks-model.ts";

export const JUMP_SCREEN_ID = "jump";
/** 冷启动、重连时 Agent 列表可能晚到：空列表先等这么久再判定「没有待处理」。 */
export const JUMP_GRACE_MS = 3_000;

// 上次跳到的 Agent（ref.key，含 host），用来在多个待处理 Agent 之间轮转。只活在本次客户端会话里。
let lastJumpedKey: string | null = null;

type ScreenState = "jumping" | "none" | "unsupported" | "disabled";

/**
 * 「跳到下一个待处理 Agent」。全局命令拿不到导航，只能打开插件页面；
 * 这个页面一出现就跳到当前 host 上下一个待处理的 Agent，没有时显示提示。
 */
export function JumpScreen({ theme, layout, navigation, params, host }: PluginScreenProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(companionSettings);
  const hosts = useMemo(() => [host.id], [host.id]);
  const pending = useAgents({ hosts, where: isPendingAgent, orderBy: compareTasks });
  const [state, setState] = useState("jumping" as ScreenState);
  const [tick, setTick] = useState(0);
  const handledNonce = useRef(null as string | null);
  const started = useRef({ nonce: null as string | null, at: 0 });
  const nonce = params.nonce ?? "";
  if (started.current.nonce !== nonce) started.current = { nonce, at: Date.now() };
  const tasksEnabled = settings.status === "ready" ? settings.values.tasks : settings.status === "error" ? true : null;

  useEffect(() => {
    const decision = decideJump({
      nonce,
      handledNonce: handledNonce.current,
      navigationAvailable: Boolean(navigation),
      tasksEnabled,
      pending,
      lastKey: lastJumpedKey,
      elapsedMs: Date.now() - started.current.at,
      graceMs: JUMP_GRACE_MS,
    });
    if (decision.action === "idle") return undefined;
    if (decision.action === "wait") {
      setState("jumping");
      // 列表一直不来也要在宽限期后给出结论。
      const remaining = Math.max(0, JUMP_GRACE_MS - (Date.now() - started.current.at));
      const timer = setTimeout(() => setTick((value) => value + 1), remaining + 50);
      return () => clearTimeout(timer);
    }
    if (decision.action === "jump") {
      try {
        navigation?.openAgent({ agentId: decision.target.id, serverId: decision.target.hostId, focusHost: true });
      } catch (error) {
        console.warn("[agent-companion] 跳转失败：", error instanceof Error ? error.message : error);
        return undefined;
      }
      lastJumpedKey = decision.target.key;
      handledNonce.current = nonce;
      setState("jumping");
      return undefined;
    }
    handledNonce.current = nonce;
    setState(decision.action);
    return undefined;
  }, [nonce, navigation, pending, tasksEnabled, tick]);

  const text =
    state === "jumping" ? t("tasks.jumping") : state === "disabled" ? t("media.disabled") : t("tasks.nonePending");
  return (
    <View style={{ flex: 1, padding: layout.compact ? 16 : 24, backgroundColor: theme.colors.surface0, justifyContent: "center" }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, textAlign: "center" }}>{text}</Text>
    </View>
  );
}
