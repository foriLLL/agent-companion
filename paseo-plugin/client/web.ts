import type { CompanionDrawer } from "@agent-companion/companion-core/web";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import {
  attentionSubscription,
  type MediaCardId,
  mediaBytesRpc,
  mediaCallRpc,
  mediaCancelRpc,
  mediaReleaseRpc,
  mediaSessionSubscription,
  type RpcErrorPayload,
  settingsSubscription,
  usageRpc,
} from "../shared/contracts.ts";
import { isPendingEnvelope, resultFromEnvelope } from "../shared/envelope.ts";
import { requestWithPolling } from "../shared/request-loop.ts";
import type { DrawerBridge } from "./drawer-bridge.ts";
import { createPaseoTaskSource } from "./drawer-tasks.ts";
import { usageCardData } from "./usage-card-data.ts";

// 浏览器 / DOM 相关的代码只在这里：桌面 / 网页端的全局伴侣抽屉（共享核心 dist/web.mjs 里的原版外壳与四张卡片）。
// 每个入口都先判断 Platform.OS === "web"；iOS / Android 上不会 require 共享核心的 web 产物，
// 也就不会求值任何 DOM、hls.js 代码。

export type MediaCallReply = { ok: true; result: unknown } | { ok: false; error: RpcErrorPayload } | { pending: true };

/** 页面级单例的登记位置：热重载或重复 contribute 时先干净销毁旧抽屉再建新的，绝不出现两个抽屉。 */
export const DRAWER_SINGLETON_KEY = "__AGENT_COMPANION_PASEO_DRAWER__";

export function isWebPlatform(): boolean {
  return Platform.OS === "web";
}

/** 插件 RPC 的回包 → 卡片渲染层期望的结果或带 code / retryable 的 Error。 */
export function unwrapReply(reply: MediaCallReply): unknown {
  if ("pending" in reply) throw Object.assign(new Error("请求尚未完成"), { code: "RPC_PENDING", retryable: true });
  if (reply.ok) return reply.result;
  throw Object.assign(new Error(reply.error.message), { code: reply.error.code, retryable: reply.error.retryable });
}

/** startCompanionDrawer 用到的那部分插件客户端。 */
export type DrawerClient = Pick<PluginClientContext, "rpc" | "subscribe" | "openSettings" | "composers" | "openScreen" | "paseo"> & {
  readonly i18n?: { readonly locale?: string };
};

type CompanionCoreWeb = typeof import("@agent-companion/companion-core/web");

export interface StartDrawerOptions {
  bridge: DrawerBridge;
  /** 兜底跳转页：带 agentId 打开指定 Agent。 */
  jumpScreenId: string;
  /** 只供测试替换共享核心（Node ESM 里没有 require）。 */
  loadCore?: () => Pick<CompanionCoreWeb, "createCompanionDrawer">;
}

interface DrawerInstance {
  stop(): Promise<void>;
}

type Registry = Record<string, DrawerInstance | undefined>;

function warn(scope: string, error: unknown): void {
  console.warn(`[agent-companion] ${scope}:`, error instanceof Error ? error.message : error);
}

/**
 * 桌面 / 网页端：在 document.body 下挂页面级单例的全局伴侣抽屉，返回停止函数（移除全部 DOM、样式与 #root 属性、
 * 断开订阅与监听、media.release 释放全部播放会话）。原生端或没有 document 时返回 null。
 */
export function startCompanionDrawer(client: DrawerClient, options: StartDrawerOptions): (() => Promise<void>) | null {
  if (Platform.OS !== "web") return null;
  const doc = (globalThis as { document?: { body?: unknown } }).document;
  if (!doc?.body) return null;
  const registry = globalThis as unknown as Registry;
  // 热重载 / 重复 contribute：旧实例的 DOM 在 stop() 里同步移除，媒体释放在后台继续。
  const previous = registry[DRAWER_SINGLETON_KEY];
  if (previous) void previous.stop().catch((error: unknown) => warn("旧抽屉清理失败", error));

  const core = options.loadCore ? options.loadCore() : (require("@agent-companion/companion-core/web") as CompanionCoreWeb);
  const locale = /^en/i.test(client.i18n?.locale ?? "") ? "en" : "zh-CN";
  const tasks = createPaseoTaskSource(client, { locale, jumpScreenId: options.jumpScreenId, onError: (error) => warn("tasks", error) });

  const drawer: CompanionDrawer = core.createCompanionDrawer({
    document: doc,
    storage: (globalThis as { localStorage?: unknown }).localStorage,
    locale,
    openSettings: typeof client.openSettings === "function" ? () => client.openSettings("companion") : undefined,
    onError: (error) => warn("drawer", error),
    sources: {
      usage: async ({ force }) => usageCardData(await client.rpc(usageRpc, force ? { force: true } : {}), locale),
      tasks,
      focusAgent: (agentId) => tasks.focusAgent(agentId),
      media: {
        connect(card, targetId, handlers) {
          let closed = false;
          const handle = client.subscribe(
            mediaSessionSubscription,
            { card, targetId },
            (event) => {
              // 提醒只走 companion.attention 一路；播放会话的订阅只用来拿 session 代次。
              if (!closed && event.type === "ready") handlers.ready(event.session);
            },
            {
              onClosed: (info: { error?: Error }) => {
                if (!closed && info?.error) handlers.error(info.error);
              },
            },
          );
          handle.ready.catch((error: unknown) => {
            if (!closed) handlers.error(error);
          });
          return () => {
            closed = true;
            void handle.release().catch(() => undefined);
          };
        },
        async call({ card, targetId, operation, params, binary, signal }) {
          const input = params !== null && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
          const mediaCard = card as MediaCardId;
          const cancel = (requestId: string) => client.rpc(mediaCancelRpc, { card: mediaCard, targetId, requestId });
          if (binary) {
            const bytes = await requestWithPolling({
              send: (requestId) => client.rpc(mediaBytesRpc, { card: mediaCard, targetId, operation, params: input, requestId }),
              isPending: isPendingEnvelope,
              cancel,
              signal,
            });
            return resultFromEnvelope(bytes);
          }
          const reply = await requestWithPolling({
            send: (requestId) => client.rpc(mediaCallRpc, { card: mediaCard, targetId, operation, params: input, requestId }) as Promise<MediaCallReply>,
            isPending: (value: MediaCallReply) => "pending" in value,
            cancel,
            signal,
          });
          return unwrapReply(reply);
        },
        release: (card, targetId) => client.rpc(mediaReleaseRpc, { card: card as MediaCardId, targetId }),
      },
    },
  });
  options.bridge.attach(drawer);
  const settings = client.subscribe(settingsSubscription, {}, (values) => drawer.setSettings(values));
  const attention = client.subscribe(attentionSubscription, {}, (event) => drawer.notify(event));

  let stopped = false;
  const instance: DrawerInstance = {
    async stop() {
      if (stopped) return;
      stopped = true;
      if (registry[DRAWER_SINGLETON_KEY] === instance) delete registry[DRAWER_SINGLETON_KEY];
      options.bridge.detach(drawer);
      void settings.release().catch(() => undefined);
      void attention.release().catch(() => undefined);
      await drawer.dispose();
    },
  };
  registry[DRAWER_SINGLETON_KEY] = instance;
  return () => instance.stop();
}
