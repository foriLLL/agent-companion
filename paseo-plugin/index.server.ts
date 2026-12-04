import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  attentionTestRpc,
  type CompanionSettings,
  companionSettings,
  type MediaCardId,
  mediaBytesRpc,
  mediaCallRpc,
  mediaCancelRpc,
  mediaReleaseRpc,
  mediaSessionSubscription,
  settingsSubscription,
  statusRpc,
  usageRpc,
} from "./shared/contracts.ts";
import { AttentionHub } from "./server/attention.ts";
import { type CardService, MediaHost, MediaHostError } from "./server/media-host.ts";
import { withPlanHint } from "./server/plan-hint.ts";
import { SettingsCache } from "./server/settings-cache.ts";
import { type CodexUsageServiceLike, UsageHub } from "./server/usage.ts";

type Core = typeof import("@agent-companion/companion-core/server");

const log = (message: string) => console.log(message);

export default function contribute(server: PluginServerContext) {
  const settings = new SettingsCache(server.registerSettings(companionSettings));
  let stopped = false;

  // 共享核心（红果 / Emby 后台、undici、媒体管线）按需加载：加载失败只影响媒体卡片，
  // 任务提醒、徽标与设置照常工作，错误在设置页的诊断里显示。
  let core: Core | null = null;
  let coreError: string | null = null;
  let corePromise: Promise<Core> | null = null;
  let hongguoRuntimeError: string | null = null;
  const loadCore = (): Promise<Core> => {
    corePromise ??= import("@agent-companion/companion-core/server").then(
      async (loaded) => {
        // 红果运行时内嵌在共享核心里，按内容哈希解到数据目录后从那里加载（与插件目录在哪无关）。
        // 用户用 AGENT_COMPANION_HONGGUO_RUNTIME 指定的目录优先。解压失败只影响红果。
        if (!process.env.AGENT_COMPANION_HONGGUO_RUNTIME) {
          try {
            loaded.setHongguoRuntimeDir(await loaded.ensureHongguoRuntime());
            hongguoRuntimeError = null;
          } catch (error) {
            hongguoRuntimeError = error instanceof Error ? error.message : String(error);
            log(`[agent-companion] 红果运行时不可用：${hongguoRuntimeError}`);
          }
        }
        core = loaded;
        coreError = null;
        return loaded;
      },
      (error: unknown) => {
        coreError = error instanceof Error ? error.message : String(error);
        corePromise = null;
        throw error;
      },
    );
    return corePromise;
  };

  const createService = (card: MediaCardId): CardService => {
    if (!core) throw new MediaHostError("CORE_UNAVAILABLE", "媒体核心尚未加载", true);
    // hlsProxyFactory: null —— 不开 127.0.0.1 代理：Paseo 客户端可能在另一台机器或手机上，
    // 分片与封面一律走插件的二进制 RPC。
    if (card === "hongguo") {
      return core.createHongguoCardService({ hongguoService: new core.HongguoService({ hlsProxyFactory: null }) }) as CardService;
    }
    // 只记消息文本，不记附带对象（可能含服务器地址、用户名）。
    const logger = {
      warn: (message: unknown) => log(`[agent-companion] emby: ${String(message)}`),
      info: () => {},
      error: (message: unknown) => log(`[agent-companion] emby: ${String(message)}`),
    };
    // strictSecrets：AccessToken 只进系统凭证库；Linux 没有密钥环时登录直接报错，绝不明文落盘。
    const storage = new core.EmbyStorage({ strictSecrets: true });
    return core.createEmbyCardService({ embyService: new core.EmbyService({ hlsProxyFactory: null, logger, storage }), logger }) as CardService;
  };

  const media = new MediaHost({
    createService,
    isEnabled: (card) => settings.current[card],
    sanitizeError: (error) => (core ? core.sanitizeRpcError(error) : undefined) ?? { code: "RPC_ERROR", message: "请求失败", retryable: false },
    log,
  });

  const attention = new AttentionHub({
    getSettings: () => settings.load(),
    notify: (input) => server.notifications.send(input),
    broadcast: (event) => media.broadcast(event),
    log,
  });

  // 额度：Paseo 自己的额度为主，本机 Codex（共享核心里的 cards/usage）兜底。服务只建一个，5 分钟缓存跨请求共享。
  let codexUsage: CodexUsageServiceLike | null = null;
  const usage = new UsageHub({
    loadCodex: async () => {
      const loaded = await loadCore();
      const service = codexUsage ?? loaded.createCodexUsageService();
      codexUsage = service;
      return service;
    },
    log,
  });
  server.handle(usageRpc, async ({ force }, { paseo }) => {
    if (!(await settings.load()).usage) throw new MediaHostError("CARD_DISABLED", "额度卡片已在 Agent Companion 设置里关闭");
    const providers = paseo?.providers;
    return usage.read({ force }, typeof providers?.listUsage === "function" ? () => providers.listUsage() : null);
  });

  server.handle(mediaCallRpc, (input) => media.callJson(input));
  server.handle(mediaBytesRpc, (input) => media.callBytes(input));
  server.handle(mediaCancelRpc, ({ card, targetId, requestId }) => ({ cancelled: media.cancel(card, targetId, requestId) }));
  server.handle(mediaReleaseRpc, async ({ card, targetId }) => ({ released: await media.release(card, targetId) }));

  server.handle(mediaSessionSubscription, ({ card, targetId }, { push, signal }) => {
    if (!settings.current[card]) throw new MediaHostError("CARD_DISABLED", "这张卡片已在 Agent Companion 设置里关闭");
    // 返回的 Promise 只在出错时结束（关闭订阅并带上错误）；正常情况下订阅一直保持到 signal 中止。
    return new Promise<void>((resolve, reject) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
      loadCore()
        .then(() => media.openSession(card, targetId, signal, push))
        .catch(reject);
    });
  });

  // 设置推送：客户端在 React 之外（标题栏按钮）按开关显示媒体入口。
  const settingsWatchers = new Set<(values: CompanionSettings) => void>();
  server.handle(settingsSubscription, (_input, { push, signal }) => {
    return new Promise<void>((resolve) => {
      let last: CompanionSettings | null = null;
      const watcher = (values: CompanionSettings) => {
        if (values === last) return;
        last = values;
        void Promise.resolve(push(values)).catch(() => {});
      };
      settingsWatchers.add(watcher);
      signal.addEventListener("abort", () => {
        settingsWatchers.delete(watcher);
        resolve();
      }, { once: true });
      void settings.load().then((values) => {
        if (!signal.aborted) watcher(values);
      });
    });
  });

  server.handle(statusRpc, async () => {
    await loadCore().catch(() => null);
    const loaded = core as Core | null;
    let ffmpegPath: string | null = null;
    let hongguoRuntime: string | null = null;
    try {
      ffmpegPath = loaded?.resolveFfmpegPath() ?? null;
      hongguoRuntime = loaded?.hongguoRuntimeDir() ?? null;
    } catch {
      // 诊断信息尽力而为。
    }
    return {
      coreVersion: loaded?.BUILD_INFO.version ?? null,
      coreError: coreError ?? hongguoRuntimeError,
      ffmpegPath,
      hongguoRuntime,
      activeSessions: media.activeSessions,
    };
  });

  server.handle(attentionTestRpc, async ({ agentId }) => {
    // 测试提醒默认不指向任何 Agent：通知与播放面板都不提供「去处理」，只有传入真实 Agent 时才可跳转。
    const result = await attention.deliver(
      {
        id: `test:${Date.now()}`,
        kind: "permission",
        agentId: agentId ?? null,
        workspaceId: null,
        title: "Agent Companion",
        body: "这是一条测试提醒：如果正在播放视频，pause 级别会先暂停它",
        pause: false,
        at: new Date().toISOString(),
      },
      { force: true },
    );
    return { delivered: result?.delivered ?? 0, notification: result?.notification ?? "skipped" };
  });

  const removeHooks = [
    server.addHook("agent.permission.before", async ({ agent, request }) => {
      await attention.onPermission(agent, request);
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }) => {
      await attention.onTurnAfter(agent, turnId, outcome);
    }),
  ];

  // agent.open.before 只在「长任务先列计划」开启时注册：注册或移除这个 hook 会让打开中的 agent
  // 在下一次发送前重开一次，关闭时就不打扰。插件停止后迟到的回调一律不再注册。
  let removePlanHook: (() => void) | null = null;
  const syncPlanHook = (enabled: boolean) => {
    if (stopped) return;
    if (enabled && !removePlanHook) {
      removePlanHook = server.addHook("agent.open.before", async ({ request }) => withPlanHint(request, settings.current.planHint));
    } else if (!enabled && removePlanHook) {
      removePlanHook();
      removePlanHook = null;
    }
  };

  const stopWatchingSettings = settings.onChange((next, previous) => {
    syncPlanHook(next.planHint);
    for (const watcher of [...settingsWatchers]) watcher(next);
    for (const card of ["hongguo", "emby"] as const) {
      if (previous[card] && !next[card]) void media.disableCard(card);
    }
  });
  settings.start();
  void settings.load().then((values) => syncPlanHook(values.planHint));

  return async () => {
    stopped = true;
    stopWatchingSettings();
    settingsWatchers.clear();
    removePlanHook?.();
    removePlanHook = null;
    for (const remove of removeHooks) remove();
    await media.dispose();
    await settings.dispose();
  };
}
