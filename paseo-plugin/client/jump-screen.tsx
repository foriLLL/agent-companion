import { type PluginScreenProps, useAgents, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { companionSettings } from "../shared/contracts.ts";
import { messages } from "./i18n.ts";
import { compareTasks, decideJump, isPendingAgent } from "./tasks-model.ts";

export const JUMP_SCREEN_ID = "jump";
/** 冷启动、重连时 Agent 列表可能晚到：空列表先等这么久再判定「没有待处理」。 */
export const JUMP_GRACE_MS = 3_000;
/** 显示「暂无待处理」后，本次命令在这段时间内仍接受晚到的快照并跳转。 */
export const JUMP_LATE_MS = 30_000;

// 上次跳到的 Agent（ref.key，含 host），用来在多个待处理 Agent 之间轮转。只活在本次客户端会话里。
let lastJumpedKey: string | null = null;

type ScreenState = "jumping" | "none" | "unsupported" | "disabled" | "invalid" | "failed";

/**
 * 「跳到下一个待处理 Agent」（params.agentId 存在时直接打开那个 Agent，供全局抽屉兜底）。全局命令拿不到导航，只能打开插件页面；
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
  const settingsInvalid = settings.status === "invalid";

  const directAgent = typeof params.agentId === "string" && params.agentId ? params.agentId : null;

  useEffect(() => {
    // 全局抽屉里点任务 / 「去处理」的兜底：切不到对话（composer 不可用）时带 agentId 打开本页，直接打开这个 Agent。
    // 不带 focusHost，不清掉用户在侧栏里设的筛选。
    if (directAgent) {
      if (handledNonce.current === nonce) return undefined;
      // 先确认有导航能力；跳转成功发起后才消费 nonce，失败时显示可重试的提示（不会一直停在「正在打开」）。
      if (!navigation) {
        handledNonce.current = nonce;
        setState("unsupported");
        return undefined;
      }
      try {
        navigation.openAgent({ agentId: directAgent, serverId: host.id });
      } catch (error) {
        console.warn("[agent-companion] 跳转失败：", error instanceof Error ? error.message : error);
        setState("failed");
        return undefined;
      }
      handledNonce.current = nonce;
      setState("jumping");
      return undefined;
    }
    const decision = decideJump({
      nonce,
      handledNonce: handledNonce.current,
      navigationAvailable: Boolean(navigation),
      tasksEnabled,
      settingsInvalid,
      pending,
      lastKey: lastJumpedKey,
      elapsedMs: Date.now() - started.current.at,
      graceMs: JUMP_GRACE_MS,
      lateMs: JUMP_LATE_MS,
    });
    if (decision.action === "idle") return undefined;
    if (decision.action === "wait") {
      setState("jumping");
      // 设置还在读取：等它到达即可，不设定时器。列表一直不来时，宽限期到点再判断一次（只有一个定时器）。
      if (decision.retryAfterMs === null) return undefined;
      const timer = setTimeout(() => setTick((value) => value + 1), decision.retryAfterMs + 50);
      return () => clearTimeout(timer);
    }
    if (decision.action === "none") {
      // 暂无待处理：先给出提示；非最终结论时不消费 nonce，本次命令仍响应晚到的快照（pending 变化会重新判断）。
      setState("none");
      if (decision.final) handledNonce.current = nonce;
      return undefined;
    }
    if (decision.action === "jump") {
      try {
        navigation?.openAgent({ agentId: decision.target.id, serverId: decision.target.hostId, focusHost: true });
      } catch (error) {
        console.warn("[agent-companion] 跳转失败：", error instanceof Error ? error.message : error);
        setState("failed");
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
  }, [nonce, directAgent, navigation, host.id, pending, tasksEnabled, settingsInvalid, tick]);

  const TEXT_KEYS = {
    jumping: "tasks.jumping",
    disabled: "media.disabled",
    invalid: "tasks.settingsInvalid",
    failed: "tasks.jumpFailed",
    unsupported: "tasks.jumpUnsupported",
    none: "tasks.nonePending",
  } as const;
  return (
    <View style={{ flex: 1, padding: layout.compact ? 16 : 24, backgroundColor: theme.colors.surface0, justifyContent: "center", alignItems: "center", gap: 12 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, textAlign: "center" }}>{t(TEXT_KEYS[state])}</Text>
      {state === "failed" ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("tasks.retry")}
          style={{ paddingHorizontal: 12, paddingVertical: 6, borderRadius: 7, borderWidth: 1, borderColor: theme.colors.border }}
          onPress={() => setTick((value) => value + 1)}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>{t("tasks.retry")}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
