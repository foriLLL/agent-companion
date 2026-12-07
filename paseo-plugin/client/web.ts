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
import { focusPaseoAgent, TASK_COLORS } from "./drawer-tasks.ts";
import { createTaskBoardStore, type TaskBoardStore } from "./task-board-store.ts";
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
  /**
   * 本 host 的任务看板数据源（与侧栏工作区行的任务色条共用，见 client/task-board-store.ts）。
   * 不传时抽屉自己建一份，只在任务卡片挂着时存在。
   */
  taskStore?: TaskBoardStore;
  /** 侧栏竖条与顶部 Agent Tab 色条绘制器；传入时自动把本 host 的看板颜色同步到顶部 Agent Tab。 */
  sidebarBars?: Pick<ReturnType<CompanionCoreWeb["createSidebarTaskBars"]>, "setTabs"> | null;
}

type Registry = Record<string, unknown>;

/** 额度刷新回 pending 时最多再续查几轮（每轮服务端最多等 15 秒）。 */
export const USAGE_REFRESH_FOLLOW_UPS = 2;

/** 页面事件目标里用到的部分（测试里用假的）。 */
interface EventTargetLike {
  addEventListener(type: string, listener: () => void, options?: { capture?: boolean; passive?: boolean }): void;
  removeEventListener(type: string, listener: () => void, options?: { capture?: boolean }): void;
}

/** 当前会话可能变了之后，等 Paseo 切完标签 / 路由再识别。 */
export const FOCUS_SIGNAL_DELAY_MS = 120;

/**
 * 「当前会话可能变了」的页面信号：前进 / 后退（popstate / hashchange）、点击与按键（切标签、侧栏点会话、快捷键——
 * Paseo 的 pushState 跳转都由它们触发）、窗口重新获得焦点或回到前台。都推迟一拍合并成一次通知。返回取消函数。
 * 不改写 history.pushState：其他代码（含 Paseo 自己）触发的切换由任务数据源的低频轮询兜底。
 */
export function pageFocusSignals(win: EventTargetLike | null | undefined, doc: EventTargetLike | null | undefined, listener: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const fire = () => {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (!stopped) listener();
    }, FOCUS_SIGNAL_DELAY_MS);
  };
  const bindings: [EventTargetLike, string][] = [];
  const on = (target: EventTargetLike | null | undefined, type: string) => {
    if (!target || typeof target.addEventListener !== "function") return;
    target.addEventListener(type, fire, { capture: true, passive: true });
    bindings.push([target, type]);
  };
  on(win, "popstate");
  on(win, "hashchange");
  on(win, "focus");
  on(doc, "visibilitychange");
  on(doc, "pointerup");
  on(doc, "keyup");
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    for (const [target, type] of bindings.splice(0)) target.removeEventListener(type, fire, { capture: true });
  };
}

/** 网页端「当前会话可能变了」的页面信号（给任务数据源）；原生端或没有 document 时为 undefined。 */
export function webFocusSignals(): ((listener: () => void) => () => void) | undefined {
  if (Platform.OS !== "web") return undefined;
  const doc = (globalThis as { document?: unknown }).document as EventTargetLike | undefined;
  if (!doc) return undefined;
  const win = globalThis as unknown as EventTargetLike;
  return (listener) => pageFocusSignals(win, doc, listener);
}

/** 侧栏工作区行左侧任务色竖条的绘制器（共享核心 drawer/sidebar-bars.mjs）里 badges.tsx 用到的部分。 */
export interface SidebarRowBars {
  /** key = sidebarRowKey(hostId, workspaceId)；colors 为看板顺序的任务颜色，空数组 / null 撤掉。 */
  set(key: string, colors: readonly string[] | null): void;
}

/** 与 Paseo 侧栏行 data-testid（sidebar-workspace-row-<serverId>:<workspaceId>）后缀一致的键；host.id 即 serverId。 */
export function sidebarRowKey(hostId: string, workspaceId: string): string {
  return `${hostId}:${workspaceId}`;
}

/**
 * 桌面 / 网页端：建本 host 的侧栏任务色竖条绘制器（与 Codex / Antigravity 侧栏同款的左侧 3px 圆角竖条），
 * 返回值的 dispose 撤掉全部属性、样式与观察器。原生端或没有 document 时返回 null。
 */
export function startSidebarTaskBars(options: { loadCore?: () => Pick<CompanionCoreWeb, "createSidebarTaskBars"> } = {}): ReturnType<CompanionCoreWeb["createSidebarTaskBars"]> | null {
  if (Platform.OS !== "web") return null;
  const doc = (globalThis as { document?: { body?: unknown } }).document;
  if (!doc?.body) return null;
  try {
    const core = options.loadCore ? options.loadCore() : (require("@agent-companion/companion-core/web") as CompanionCoreWeb);
    return core.createSidebarTaskBars({ document: doc, window: globalThis, onError: (error) => warn("sidebar", error) });
  } catch (error) {
    warn("sidebar", error);
    return null;
  }
}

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

  // 任务数据源按引用计数取用：卡片挂载 acquire（开始分页读取与订阅），卸载 / 设置里关掉 release；
  // 与侧栏任务色条共用同一份时（options.taskStore），两边都不用了才结束订阅。
  const win = globalThis as unknown as EventTargetLike;
  const ownStore = !options.taskStore;
  const taskStore =
    options.taskStore ??
    createTaskBoardStore(client, {
      localeOf: currentLocale,
      jumpScreenId: options.jumpScreenId,
      focusSignals: (listener) => pageFocusSignals(win, doc as unknown as EventTargetLike, listener),
      onError: (error) => warn("tasks", error),
    });
  const sources: CompanionDrawerSources = {
    usage: async ({ force }) => {
      let result = await client.rpc(usageRpc, force ? { force: true } : {});
      // 命令行刷新还没完成（后台继续）：接着等同一次刷新，最多再两轮，避免首次打开只看到一半来源。
      for (let round = 0; round < USAGE_REFRESH_FOLLOW_UPS && result.refresh === "pending"; round += 1) result = await client.rpc(usageRpc, {});
      return usageCardData(result, currentLocale());
    },
    tasks: {
      acquire: () => taskStore.acquire(),
      release: () => taskStore.release(),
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
  const tabBars = options.sidebarBars ?? null;
  let stopTabSync: (() => void) | null = null;
  const syncTabs = () => {
    if (!tabBars) return;
    const board = taskStore.board();
    tabBars.setTabs(board ? board.tasks.map((task) => [task.threadId, TASK_COLORS[task.color] ?? TASK_COLORS[0]] as const) : []);
  };
  const setTabSyncActive = (active: boolean) => {
    if (!tabBars) return;
    if (active && !stopTabSync) {
      stopTabSync = taskStore.subscribe(syncTabs);
      syncTabs();
    } else if (!active && stopTabSync) {
      stopTabSync();
      stopTabSync = null;
      tabBars.setTabs([]);
    }
  };
  const settings = client.subscribe(settingsSubscription, {}, (values) => {
    const parsed = values as { tasks?: unknown; tasksAutoAdd?: unknown } | null;
    // 插件设置 tasksAutoAdd：自动显示活跃会话（默认）/ 手动精选。
    taskStore.setAutoAdd(parsed?.tasksAutoAdd !== false);
    setTabSyncActive(parsed?.tasks !== false);
    installation.setSettings(values);
  });
  const attention = client.subscribe(attentionSubscription, {}, (event) => installation.notify(event));

  let stopping: Promise<void> | null = null;
  return () => {
    stopping ??= (async () => {
      setTabSyncActive(false);
      options.bridge.detach(installation);
      void settings.release().catch(() => undefined);
      void attention.release().catch(() => undefined);
      await installation.unregister();
      // 抽屉已切到别的 host 或被销毁后，本 host 的任务订阅一定已经还回来了；自己建的这里兜底（共用的由插件停止时统一结束）。
      if (ownStore) taskStore.dispose();
    })();
    return stopping;
  };
}
