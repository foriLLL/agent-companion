import type { CompanionDrawerSources } from "@agent-companion/companion-core/web";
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
import { DRAWER_HUB_KEY, DRAWER_HUB_PROTOCOL, DrawerHub, type HubDrawer } from "./drawer-hub.ts";
import { createPaseoTaskSource, focusPaseoAgent, type PaseoTaskSource } from "./drawer-tasks.ts";
import { usageCardData } from "./usage-card-data.ts";

// 浏览器 / DOM 相关的代码只在这里：桌面 / 网页端的全局伴侣抽屉（共享核心 dist/web.mjs 里的原版外壳与四张卡片）。
// 页面上只有一个抽屉，由 globalThis 上的 DrawerHub（client/drawer-hub.ts）管理；每个 host 的 installation 各自登记数据源。
// 每个入口都先判断 Platform.OS === "web"；iOS / Android 上不会 require 共享核心的 web 产物，
// 也就不会求值任何 DOM、hls.js 代码。

export type MediaCallReply = { ok: true; result: unknown } | { ok: false; error: RpcErrorPayload } | { pending: true };

/** 页面级 hub 的登记位置（多 host 共用一个抽屉）。 */
export const DRAWER_SINGLETON_KEY = DRAWER_HUB_KEY;

export function isWebPlatform(): boolean {
  return Platform.OS === "web";
}

/** 插件 RPC 的回包 → 卡片渲染层期望的结果或带 code / retryable 的 Error。 */
export function unwrapReply(reply: MediaCallReply): unknown {
  if ("pending" in reply) throw Object.assign(new Error("请求尚未完成"), { code: "RPC_PENDING", retryable: true });
  if (reply.ok) return reply.result;
  throw Object.assign(new Error(reply.error.message), { code: reply.error.code, retryable: reply.error.retryable });
}

/** Paseo 界面语言 → 卡片语言：中文用中文，其余回退英文。 */
export function drawerLocale(locale: string | undefined): "zh-CN" | "en" {
  return /^zh/i.test(locale ?? "") ? "zh-CN" : "en";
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

type Registry = Record<string, unknown>;

/** 额度刷新回 pending 时最多再续查几轮（每轮服务端最多等 15 秒）。 */
export const USAGE_REFRESH_FOLLOW_UPS = 2;

function warn(scope: string, error: unknown): void {
  console.warn(`[agent-companion] ${scope}:`, error instanceof Error ? error.message : error);
}

/** 取页面上的 hub；没有（或是另一种接口版本）就用本 installation 的共享核心新建。 */
function acquireHub(registry: Registry, core: Pick<CompanionCoreWeb, "createCompanionDrawer">, doc: unknown, currentLocale: () => "zh-CN" | "en"): DrawerHub {
  const existing = registry[DRAWER_HUB_KEY] as DrawerHub | undefined;
  if (existing && existing.protocol === DRAWER_HUB_PROTOCOL && typeof existing.register === "function") return existing;
  // 另一种接口版本的 hub 整体销毁；上一版插件的页面单例（只有 stop()）同样先停掉，不留第二个抽屉。
  const legacy = existing as { disposeAll?: () => Promise<void>; stop?: () => Promise<void> } | undefined;
  const cleanup = typeof legacy?.disposeAll === "function" ? legacy.disposeAll() : typeof legacy?.stop === "function" ? legacy.stop() : null;
  if (cleanup) void Promise.resolve(cleanup).catch((error: unknown) => warn("旧抽屉清理失败", error));
  const hub: DrawerHub = new DrawerHub(
    (hooks) =>
      core.createCompanionDrawer({
        document: doc,
        storage: (globalThis as { localStorage?: unknown }).localStorage,
        locale: currentLocale,
        openSettings: hooks.openSettings,
        onError: (error) => warn("drawer", error),
      }) as HubDrawer,
    () => {
      if (registry[DRAWER_HUB_KEY] === hub) delete registry[DRAWER_HUB_KEY];
    },
  );
  registry[DRAWER_HUB_KEY] = hub;
  return hub;
}

/**
 * 桌面 / 网页端：把本 host 登记到页面级全局伴侣抽屉（没有就在 document.body 下建一个），返回停止函数：
 * 撤掉本 host 的登记与订阅、释放本 host 的媒体会话与任务订阅；最后一个 host 停止时移除全部 DOM、样式与 #root 属性。
 * 原生端或没有 document 时返回 null。
 */
export function startCompanionDrawer(client: DrawerClient, options: StartDrawerOptions): (() => Promise<void>) | null {
  if (Platform.OS !== "web") return null;
  const doc = (globalThis as { document?: { body?: unknown } }).document;
  if (!doc?.body) return null;
  const registry = globalThis as unknown as Registry;
  const core = options.loadCore ? options.loadCore() : (require("@agent-companion/companion-core/web") as CompanionCoreWeb);
  const currentLocale = () => drawerLocale(client.i18n?.locale);
  const hub = acquireHub(registry, core, doc, currentLocale);

  // 任务数据源只在任务卡片挂着时存在：卡片挂载 acquire（开始分页读取与订阅），卸载 / 设置里关掉 release。
  let taskSource: PaseoTaskSource | null = null;
  let taskUsers = 0;
  const sources: CompanionDrawerSources = {
    usage: async ({ force }) => {
      let result = await client.rpc(usageRpc, force ? { force: true } : {});
      // 命令行刷新还没完成（后台继续）：接着等同一次刷新，最多再两轮，避免首次打开只看到一半来源。
      for (let round = 0; round < USAGE_REFRESH_FOLLOW_UPS && result.refresh === "pending"; round += 1) result = await client.rpc(usageRpc, {});
      return usageCardData(result, currentLocale());
    },
    tasks: {
      acquire() {
        taskUsers += 1;
        taskSource ??= createPaseoTaskSource(client, { locale: currentLocale(), jumpScreenId: options.jumpScreenId, onError: (error) => warn("tasks", error) });
        return taskSource;
      },
      release() {
        taskUsers = Math.max(0, taskUsers - 1);
        if (taskUsers === 0 && taskSource) {
          taskSource.dispose();
          taskSource = null;
        }
      },
    },
    focusAgent: (agentId) => focusPaseoAgent(client, agentId, { jumpScreenId: options.jumpScreenId, onError: (error) => warn("tasks", error) }),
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
  };

  const installation = hub.register({
    sources,
    focusAgent: (agentId) => sources.focusAgent?.(agentId),
    openSettings: typeof client.openSettings === "function" ? () => client.openSettings("companion") : undefined,
  });
  options.bridge.attach(installation);
  const settings = client.subscribe(settingsSubscription, {}, (values) => installation.setSettings(values));
  const attention = client.subscribe(attentionSubscription, {}, (event) => installation.notify(event));

  let stopping: Promise<void> | null = null;
  return () => {
    stopping ??= (async () => {
      options.bridge.detach(installation);
      void settings.release().catch(() => undefined);
      void attention.release().catch(() => undefined);
      await installation.unregister();
      // 抽屉已切到别的 host 或被销毁后，本 host 的任务订阅一定已经还回来了；这里兜底。
      taskSource?.dispose();
      taskSource = null;
    })();
    return stopping;
  };
}
