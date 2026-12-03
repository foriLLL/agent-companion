import type { PluginServerContext } from "@getpaseo/plugin/server";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  attentionTestRpc,
  companionSettings,
  type MediaCardId,
  mediaBytesRpc,
  mediaCallRpc,
  mediaReleaseRpc,
  mediaSessionSubscription,
  statusRpc,
} from "./shared/contracts.ts";
import { AttentionHub } from "./server/attention.ts";
import { type CardService, MediaHost, MediaHostError } from "./server/media-host.ts";
import { withPlanHint } from "./server/plan-hint.ts";
import { SettingsCache } from "./server/settings-cache.ts";

type Core = typeof import("@agent-companion/companion-core/server");

const log = (message: string) => console.log(message);

export default function contribute(server: PluginServerContext) {
  const settings = new SettingsCache(server.registerSettings(companionSettings));

  // 共享核心（红果 / Emby 后台、undici、媒体管线）按需加载：加载失败只影响媒体卡片，
  // 任务提醒、徽标与设置照常工作，错误在设置页的诊断里显示。
  let core: Core | null = null;
  let coreError: string | null = null;
  let corePromise: Promise<Core> | null = null;
  const loadCore = (): Promise<Core> => {
    corePromise ??= import("@agent-companion/companion-core/server").then(
      (loaded) => {
        // Paseo 以 eval 执行插件后台，红果 SDK 找不到自己的包目录；指向构建时拷贝的运行时。
        // 用户用 AGENT_COMPANION_HONGGUO_RUNTIME 指定的目录优先。
        const runtime = loaded.BUILD_INFO.openhongguoDir;
        if (!process.env.AGENT_COMPANION_HONGGUO_RUNTIME && runtime && existsSync(join(runtime, "index.js"))) {
          loaded.setHongguoRuntimeDir(runtime);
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
    const logger = { warn: (message: unknown) => log(`[agent-companion] emby: ${String(message)}`), info: () => {}, error: (message: unknown) => log(`[agent-companion] emby: ${String(message)}`) };
    return core.createEmbyCardService({ embyService: new core.EmbyService({ hlsProxyFactory: null, logger }), logger }) as CardService;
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

  server.handle(mediaCallRpc, (input) => media.callJson(input));
  server.handle(mediaBytesRpc, (input) => media.callBytes(input));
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
      coreError,
      ffmpegPath,
      hongguoRuntime,
      activeSessions: media.activeSessions,
    };
  });

  server.handle(attentionTestRpc, async ({ agentId }) => {
    const id = agentId ?? "agent-companion-test";
    const result = await attention.deliver(
      {
        id: `test:${Date.now()}`,
        kind: "permission",
        agentId: id,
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
  // 在下一次发送前重开一次，关闭时就不打扰。
  let removePlanHook: (() => void) | null = null;
  const syncPlanHook = (enabled: boolean) => {
    if (enabled && !removePlanHook) {
      removePlanHook = server.addHook("agent.open.before", async ({ request }) => withPlanHint(request, settings.current.planHint));
    } else if (!enabled && removePlanHook) {
      removePlanHook();
      removePlanHook = null;
    }
  };

  const stopWatchingSettings = settings.onChange((next, previous) => {
    syncPlanHook(next.planHint);
    for (const card of ["hongguo", "emby"] as const) {
      if (previous[card] && !next[card]) void media.disableCard(card);
    }
  });
  settings.start();
  void settings.load().then((values) => syncPlanHook(values.planHint));

  return async () => {
    stopWatchingSettings();
    removePlanHook?.();
    for (const remove of removeHooks) remove();
    await media.dispose();
    await settings.dispose();
  };
}
