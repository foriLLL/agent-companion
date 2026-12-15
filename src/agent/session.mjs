import { AgentCompanionService } from "../agent-companion-service.mjs";
import { CompanionConfig } from "../companion-config.mjs";
import { createInjectionArtifact } from "../injection.mjs";
import { CdpInjector } from "../transports/cdp/injector.mjs";

// 卡片目录 → 这个宿主的注入产物：Renderer Core + 本宿主 Adapter + 宿主里全部卡片的 manifest 与界面代码。
export function cardsArtifact(cards, host) {
  const manifests = cards.manifests(host);
  return createInjectionArtifact({ manifests, renderers: manifests.map(({ id }) => cards.renderer(id)).filter(Boolean), host });
}

// 一个宿主页面连接的运行时：平台与卡片服务（AgentCompanionService）+ CDP 注入器。
// cards：卡片目录（platform/cards/catalog.mjs 的 CardCatalog），常驻 agent 与一次性命令都传入；
// 不传时只有平台、没有卡片（测试）。宿主差异（注入哪些页面、卡片区怎么摆、会话数据源）全部来自 host 对应的适配器。
export async function createInjectionRuntime(port, {
  InjectorClass = CdpInjector,
  loadRuntimeSource = async () => "",
  configStore = new CompanionConfig(),
  platform,
  host,
  cards = null,
  serviceFactory = ({ logger, configStore, platform, host, cards }) => new AgentCompanionService({
    logger, configStore, platform, host, ...(cards ? { cards } : { modules: {} })
  }),
  loadConfig = () => configStore.loadV2(),
  logger = console,
  onEvent
} = {}) {
  if (typeof host !== "string" || !host) throw new TypeError("注入运行时需要宿主 id");
  const [runtimePrelude, config] = await Promise.all([loadRuntimeSource(), loadConfig()]);
  const service = serviceFactory({ logger, configStore, platform, host, cards });
  await service.syncCards?.(config);
  const injector = new InjectorClass(port, {
    rpcHandler: service,
    runtimePrelude,
    host,
    ...(cards ? { artifact: cardsArtifact(cards, host) } : {}),
    config,
    cards: config.cards,
    placement: config.placement,
    cardOrder: config.cardOrder,
    enabled: config.enabled,
    logger,
    ...(onEvent ? { onEvent } : {})
  });
  // 卡片目录变化（安装、卸载、更新）：先按新目录同步后台服务并把当前配置交给新登记的服务（复用 applyConfig 的同一段逻辑），
  // 再换注入产物，页面随后整体重新注入。
  const unsubscribeCards = cards?.subscribe?.(async () => {
    try {
      const latest = await loadConfig();
      if (typeof service.refreshCards === "function") await service.refreshCards(latest);
      else await service.syncCards?.(latest);
    }
    catch (error) { logger.warn?.(`[agent-companion] 同步卡片服务失败：${error.message ?? error}`); }
    injector.setArtifact?.(cardsArtifact(cards, host));
  }) ?? (() => {});
  return { injector, service, runtimePrelude, config, unsubscribeCards };
}

export function createRuntimeShutdown({
  injector,
  service,
  logger = console,
  processRef = process
}) {
  let shutdownPromise = null;
  return function shutdown(signal = "shutdown") {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      let failure = null;
      try {
        await service.dispose();
      } catch (error) {
        failure = error;
      }

      try {
        injector.stop();
      } catch (error) {
        failure ??= error;
      }

      if (failure) {
        const code = typeof failure.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(failure.code)
          ? `（${failure.code}）`
          : "";
        logger.error(`[agent-companion] 停止媒体会话失败${code}`);
        processRef.exitCode = 1;
      } else if (signal) {
        logger.info(`[agent-companion] 已停止维护（${signal}）`);
      }
    })();
    return shutdownPromise;
  };
}

// 宿主注入会话：拥有 injector / service 的生命周期；配置监听与进程退出由调用方管理。
export function createHostSession({
  port, configStore = new CompanionConfig(),
  logger = console, platform, initialConfig, runtimeFactory = createInjectionRuntime,
  processRef = process, ...runtimeOptions
} = {}) {
  const abort = new AbortController();
  let runtime;
  let latestConfig = initialConfig;
  let starting;
  let stopping;
  let stopped = false;
  let started = false;
  let applying = Promise.resolve();
  const shutdown = () => runtime && (runtime.shutdown ??= (runtime.unsubscribeCards?.(), createRuntimeShutdown({
    injector: runtime.injector, service: runtime.service, logger, processRef
  })));

  function applyConfig(next) {
    latestConfig = next;
    if (!runtime || stopped) return Promise.resolve();
    const operation = applying.then(async () => {
      if (stopped) return;
      try { await runtime.service.applyConfig(next); }
      finally { if (!stopped) runtime.injector.setConfig({ config: next }); }
    });
    applying = operation.catch(() => {});
    return operation;
  }

  function start() {
    if (starting) return starting;
    if (stopped) return Promise.reject(new Error("会话已停止"));
    starting = (async () => {
      try {
        runtime = await runtimeFactory(port, {
          ...runtimeOptions, configStore, logger, platform,
          ...(latestConfig ? { loadConfig: async () => latestConfig } : {})
        });
        abort.signal.throwIfAborted();
        if (latestConfig) await applyConfig(latestConfig);
        abort.signal.throwIfAborted();
        await runtime.injector.start({ signal: abort.signal });
        abort.signal.throwIfAborted();
        started = true;
      } catch (error) {
        await applying;
        await shutdown()?.(null);
        throw error;
      }
    })();
    return starting;
  }

  function stop(reason = "detach") {
    if (stopping) return stopping;
    stopped = true;
    abort.abort();
    // 启动中立刻关闭连接；start 的取消检查防止稍后恢复扫描定时器。
    if (runtime && !started) runtime.injector.stop();
    stopping = (async () => {
      await starting?.catch(() => {});
      await applying;
      await shutdown()?.(reason);
    })();
    return stopping;
  }

  // 会话还没注入好或已停止时视为没有播放。
  const isMediaPlaying = () => started && !stopped && runtime?.injector?.isMediaPlaying
    ? runtime.injector.isMediaPlaying() : Promise.resolve(false);

  return { start, stop, applyConfig, isMediaPlaying };
}
