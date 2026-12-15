import {
  buildInjectionSource, buildConfigUpdateSource, buildStaticSource, bootstrapSource, immediateRenderers, resolveLoadCode, BRIDGE_KEY, PLATFORM_ARTIFACT
} from "../../injection.mjs";
import { attachMediaIntercept } from "../../platform/media/media-intercept.mjs";
import { normalizeRuntimeConfig } from "../../platform/config/runtime-config.mjs";
import { CdpRpcBridge, DEFAULT_RPC_TIMEOUT_MS } from "../../rpc-bridge.mjs";
import { CdpConnection } from "./connection.mjs";
import { browserWebSocketUrl, hostTargets, listCdpTargets, waitForHostTargets } from "./targets.mjs";

// 会话自愈：WebSocket 仍是 OPEN 不代表 RPC 还通（binding 失效、回包投递失败、连接半开）。
// 定期从页面发一次 rpc.ping 走完整条链路；连续失败就拆掉会话，下一轮扫描重新连接、注册 binding 并挂载。
// 超时取 5 秒：页面主线程偶尔卡几秒不该触发重连，连续两次都卡满才算真的断了。
const HEALTH_TIMEOUT_MS = 5_000;
const PROBE_INTERVAL_MS = 5_000;
const PROBE_TIMEOUT_MS = 3_000;
const MAX_SESSION_FAILURES = 2;
const RESET_BACKOFF_BASE_MS = 1_000;
const RESET_BACKOFF_MAX_MS = 30_000;
// 扫描节奏：有新页面、会话异常或在重连时 1.5 秒一轮；全部健康时以浏览器的 Target 事件为主，
// 兜底扫描放宽到 12 秒（浏览器级事件不可用时保持 1.5 秒）。
const ACTIVE_SCAN_MS = 1_500;
const IDLE_SCAN_MS = 12_000;
const EVENT_SCAN_DELAY_MS = 150;
// 扫描期间配置 / 产物又变了时，结束后立即补扫的最多轮数（再多交给定时扫描）。
const MAX_IMMEDIATE_RESCANS = 4;

const MEDIA_PLAYING_SOURCE = `(() => {
  const playing = globalThis.__AGENT_COMPANION__?.runtime?.getDiagnostics?.()?.attention?.playing;
  if (typeof playing === "boolean") return playing;
  const scan = root => [...root.querySelectorAll("video,audio")].some(media => !media.paused && !media.ended)
    || [...root.querySelectorAll("*")].some(element => element.shadowRoot && scan(element.shadowRoot));
  return [...document.querySelectorAll('[id^="agent-companion"]')].some(host => host.shadowRoot && scan(host.shadowRoot));
})()`;

export class CdpInjector {
  #port;
  #host;
  #sessions = new Map();
  #scanTimer = null;
  // 配置 / 产物的变更版本：扫描开始时记下，结束时发现变过（扫描过程中 setConfig / setArtifact）就立即补扫，
  // 不让「本轮扫描已经读过旧值」把这次变更吞掉。
  #changeVersion = 0;
  #targetEvents = null;
  #cleanedAuxiliaryTargets = new Set();
  #newDocumentScripts = new Map();
  #logger;
  #rpcHandler;
  #rpcTimeoutMs;
  #runtimePrelude;
  #scanning = null;
  #stopped = false;
  #running = false;
  #config;
  #artifact;
  #now;
  #onEvent;
  #healthTimeoutMs;
  #probeIntervalMs;
  #probeTimeoutMs;
  #maxFailures;
  // targetId → { attempts, notBefore }：会话被拆后重连的退避，探活成功才清零。
  #resets = new Map();
  #activeScanMs;
  #idleScanMs;

  constructor(port, {
    logger = console,
    rpcHandler,
    rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
    runtimePrelude = "",
    cards,
    placement,
    cardOrder,
    order,
    revision,
    config,
    enabled,
    now = Date.now,
    onEvent = () => {},
    healthTimeoutMs = HEALTH_TIMEOUT_MS,
    probeIntervalMs = PROBE_INTERVAL_MS,
    probeTimeoutMs = PROBE_TIMEOUT_MS,
    maxSessionFailures = MAX_SESSION_FAILURES,
    activeScanMs = ACTIVE_SCAN_MS,
    idleScanMs = IDLE_SCAN_MS,
    host,
    // 注入产物（平台 + 卡片目录），见 injection.mjs 的 createInjectionArtifact；卡片目录变化时经 setArtifact 换新。
    artifact = PLATFORM_ARTIFACT
  } = {}) {
    this.#port = port;
    this.#host = hostTargets(host);
    this.#logger = logger;
    this.#rpcHandler = rpcHandler;
    this.#rpcTimeoutMs = rpcTimeoutMs;
    if (typeof runtimePrelude !== "string") {
      throw new TypeError("runtimePrelude 必须是字符串");
    }
    this.#runtimePrelude = runtimePrelude;
    this.#now = now;
    this.#onEvent = onEvent;
    this.#healthTimeoutMs = healthTimeoutMs;
    this.#probeIntervalMs = probeIntervalMs;
    this.#probeTimeoutMs = probeTimeoutMs;
    this.#maxFailures = maxSessionFailures;
    this.#activeScanMs = activeScanMs;
    this.#idleScanMs = idleScanMs;
    this.#artifact = artifact;
    this.#config = normalizeRuntimeConfig(config ?? { cards, placement, cardOrder, order, revision, enabled }, artifact.manifests);
  }

  get artifact() {
    return this.#artifact;
  }

  // 卡片目录变化（安装、卸载、更新）后换上新产物；下一轮扫描发现页面里的身份不同，整体重新注入。
  // 产物或配置一变就提前调度一轮扫描：健康状态下的常规扫描间隔可能长达十几秒，不能让页面一直跑旧代码 / 旧配置。
  setArtifact(artifact) {
    this.#artifact = artifact;
    this.#config = normalizeRuntimeConfig(this.#config, artifact.manifests);
    this.#changeVersion += 1;
    this.#wakeScan();
  }

  // 常驻扫描已经启动时才提前唤醒（一次性注入、还没 start 或已 stop 的注入器不建定时器）。
  #wakeScan() {
    if (this.#running && !this.#stopped) this.#scheduleScan(EVENT_SCAN_DELAY_MS);
  }

  get enabled() {
    return this.#config.enabled;
  }

  get cards() {
    return Object.fromEntries(Object.entries(this.#config.cards).map(([id, value]) => [id, value.enabled]));
  }

  get placement() {
    return this.#config.placement;
  }

  get host() {
    return this.#host.id;
  }

  get cardOrder() {
    return [...this.#config.order];
  }

  get config() {
    return normalizeRuntimeConfig(this.#config, this.#artifact.manifests);
  }

  // 配置身份与构建身份独立：下一次扫描仅对当前 runtime 调用 applyConfig。
  setConfig({ config, cards, placement, cardOrder, order, revision, enabled } = {}) {
    const mergedCards = Object.assign(Object.create(null), this.#config.cards);
    if (cards && typeof cards === "object" && !Array.isArray(cards)) {
      for (const [id, value] of Object.entries(cards)) {
        mergedCards[id] = typeof value === "boolean"
          ? { ...mergedCards[id], enabled: value }
          : { ...mergedCards[id], ...value };
      }
    }
    const next = normalizeRuntimeConfig(config ?? {
      cards: mergedCards,
      placement: placement ?? this.#config.placement,
      order: order ?? cardOrder ?? this.#config.order,
      revision: revision ?? this.#config.revision,
      enabled: enabled ?? this.#config.enabled,
    }, this.#artifact.manifests);
    if (next.revision !== null && this.#config.revision !== null && next.revision < this.#config.revision) return false;
    this.#config = next;
    this.#changeVersion += 1;
    this.#wakeScan();
    return true;
  }

  #withPrelude(source) {
    return this.#runtimePrelude ? `${this.#runtimePrelude}\n;${source}` : source;
  }

  #buildMountSource(config = this.#config, { deferCards = true } = {}) {
    return this.#withPrelude(buildInjectionSource("mount", { config, host: this.#host.id, artifact: this.#artifact, deferCards }));
  }

  /**
   * 新文档（导航、刷新）脚本分两段登记：代码段（Core + 本宿主 Adapter + 首屏卡片）只随产物变化重新登记；
   * 配置段只是一行启动调用，配置变化时只替换它，不再把整份平台源码重新发一遍。两段按登记顺序执行。
   */
  async #registerNewDocument(connection, target, config, force = false) {
    const previous = this.#newDocumentScripts.get(target.id) ?? {};
    // 代码段里含当前配置下启用的 immediate 卡片：更新键同时跟踪产物与这组卡片，启用 / 关闭 immediate 卡片时重新登记，
    // 新文档不会再执行已关闭卡片的代码，也不会缺少新启用的卡片。
    const codeKey = JSON.stringify([this.#artifact.hash, immediateRenderers(this.#artifact, config).map(({ id, hash }) => [id, hash])]);
    const configKey = JSON.stringify(config);
    const remove = async (identifier) => {
      // CDP 重连后旧注册可能已被浏览器撤销，允许此时重新登记。
      if (identifier) await connection.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }).catch(() => {});
    };
    const next = { ...previous };
    if (force || previous.codeKey !== codeKey) {
      await remove(previous.codeId);
      await remove(previous.configId);
      next.codeId = (await connection.send("Page.addScriptToEvaluateOnNewDocument", {
        source: this.#withPrelude(buildStaticSource("mount", { artifact: this.#artifact, config, host: this.#host.id }))
      }))?.identifier ?? null;
      next.codeKey = codeKey;
      next.configKey = null;
    }
    if (next.configKey !== configKey) {
      if (next.configKey !== null) await remove(previous.configId);
      next.configId = (await connection.send("Page.addScriptToEvaluateOnNewDocument", {
        source: bootstrapSource("mount", { artifact: this.#artifact, config, host: this.#host.id })
      }))?.identifier ?? null;
      next.configKey = configKey;
    }
    this.#newDocumentScripts.set(target.id, next);
  }

  async #evaluate(connection, expression, options) {
    const evaluation = await connection.send("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true, userGesture: false,
    }, options);
    if (evaluation.exceptionDetails) {
      throw new Error(evaluation.exceptionDetails.exception?.description ?? evaluation.exceptionDetails.text ?? "未知 JavaScript 异常");
    }
    return evaluation;
  }

  // 卡片里是否有媒体在播（自动更新要等播放结束再重启后台服务）。优先读平台 attention 层的状态，
  // 没有时扫描 Companion 自己宿主下的 <video>/<audio>；读不到的页面当作没有播放。
  async isMediaPlaying() {
    for (const { connection } of [...this.#sessions.values()]) {
      if (!connection.isOpen) continue;
      try {
        const evaluation = await this.#evaluate(connection, MEDIA_PLAYING_SOURCE);
        if (evaluation.result?.value === true) return true;
      } catch {}
    }
    return false;
  }

  async injectOnce(action = "mount") {
    const targets = await waitForHostTargets(this.#port, { host: this.#host.id });
    await this.#cleanupAuxiliaryTargets(await listCdpTargets(this.#port));
    const results = [];

    for (const target of targets) {
      const connection = new CdpConnection(target.webSocketDebuggerUrl);
      let rpcBridge;
      try {
        await connection.connect();
        const applied = await this.#apply(connection, target, action, false);
        rpcBridge = applied.rpcBridge;
        results.push(applied.result);
      } finally {
        rpcBridge?.detach();
        connection.close();
      }
    }
    return results;
  }

  async start({ signal } = {}) {
    signal?.throwIfAborted();
    this.#stopped = false;
    await waitForHostTargets(this.#port, { signal, host: this.#host.id });
    signal?.throwIfAborted();
    if (this.#stopped) return;
    await this.#runScan();
    signal?.throwIfAborted();
    if (this.#stopped) return;
    this.#running = true;
    void this.#watchTargets();
    this.#scheduleScan();
  }

  // 下一轮扫描：有事件时提前；否则健康时放宽到 idleScanMs。
  // 注意：不要 unref 这个定时器——它是常驻进程保持事件循环存活的关键。
  #scheduleScan(delay = null) {
    if (this.#stopped) return;
    const wait = delay ?? (this.#isSettled() ? this.#idleScanMs : this.#activeScanMs);
    if (this.#scanTimer) {
      if (delay === null || this.#scanTimer.dueAt <= Date.now() + wait) return;
      clearTimeout(this.#scanTimer.handle);
    }
    const handle = setTimeout(() => {
      this.#scanTimer = null;
      this.#runScan().catch((error) => this.#logger.warn(`[agent-companion] 扫描失败：${error.message}`))
        .finally(() => this.#scheduleScan());
    }, wait);
    this.#scanTimer = { handle, dueAt: Date.now() + wait };
  }

  // 全部健康：浏览器级 Target 事件在线、每个会话都通、没有退避中的重连。
  #isSettled() {
    if (!this.#targetEvents?.isOpen || this.#resets.size > 0 || this.#sessions.size === 0) return false;
    return [...this.#sessions.values()].every((session) => session.failures === 0 && session.connection.isOpen);
  }

  // 浏览器级 Target 事件：新窗口、页面关闭、导航时立即补一轮扫描。连接不上时退回 1.5 秒轮询。
  async #watchTargets() {
    if (this.#targetEvents || this.#stopped) return;
    const url = await browserWebSocketUrl(this.#port);
    if (!url || this.#stopped) return;
    const connection = new CdpConnection(url);
    try {
      await connection.connect();
      if (this.#stopped) { connection.close(); return; }
      for (const method of ["Target.targetCreated", "Target.targetDestroyed", "Target.targetInfoChanged"]) {
        connection.on(method, () => this.#scheduleScan(EVENT_SCAN_DELAY_MS));
      }
      connection.on("close", () => { if (this.#targetEvents === connection) this.#targetEvents = null; this.#scheduleScan(this.#activeScanMs); });
      await connection.send("Target.setDiscoverTargets", { discover: true });
      this.#targetEvents = connection;
    } catch {
      connection.close();
    }
  }

  stop() {
    this.#stopped = true;
    this.#running = false;
    if (this.#scanTimer) clearTimeout(this.#scanTimer.handle);
    this.#scanTimer = null;
    this.#targetEvents?.close();
    this.#targetEvents = null;
    for (const { connection, rpcBridge } of this.#sessions.values()) {
      rpcBridge?.detach();
      connection.close();
    }
    this.#sessions.clear();
    this.#resets.clear();
    this.#cleanedAuxiliaryTargets.clear();
    this.#newDocumentScripts.clear();
  }

  // 串行化扫描：单次扫描可能因为多次 CDP 往返而超过 1.5s 的间隔，
  // 若不加锁，重叠扫描会重复注入并泄漏 WebSocket 连接与 RPC bridge。
  // 扫描过程中配置或产物变了（变更版本号前进）：当前扫描读到的可能是旧值，结束后立即补扫；连续补扫有上限，
  // 超过时交给很快到期的定时扫描，不在这里无限循环。
  #runScan() {
    if (this.#scanning) return this.#scanning;
    this.#scanning = (async () => {
      for (let round = 0; round < MAX_IMMEDIATE_RESCANS; round += 1) {
        if (this.#stopped) return;
        const version = this.#changeVersion;
        await this.#scan();
        if (this.#changeVersion === version) return;
      }
      if (this.#running && !this.#stopped) this.#scheduleScan(EVENT_SCAN_DELAY_MS);
    })().finally(() => {
      this.#scanning = null;
    });
    return this.#scanning;
  }

  // 立即触发一次（串行化的）扫描，主要用于测试与手动强制刷新。
  scanNow() {
    return this.#runScan();
  }

  async #scan() {
    const allTargets = await listCdpTargets(this.#port);
    await this.#cleanupAuxiliaryTargets(allTargets);
    const targets = this.#host.filterMainTargets(allTargets);
    const liveIds = new Set(targets.map((target) => target.id));

    for (const targetId of this.#resets.keys()) {
      if (!liveIds.has(targetId)) this.#resets.delete(targetId);
    }
    for (const [targetId, session] of this.#sessions) {
      if (!liveIds.has(targetId) || !session.connection.isOpen) {
        session.rpcBridge?.detach();
        session.connection.close();
        this.#sessions.delete(targetId);
        if (!liveIds.has(targetId)) this.#newDocumentScripts.delete(targetId);
        continue;
      }
      // 媒体垃圾回收进行中会短暂阻塞渲染进程主线程，本轮跳过健康检查避免误判失联杀掉播放会话。
      if (session.rpcBridge?.isGcInFlight) continue;
      try {
        const config = this.#config;
        const check = await this.#evaluate(session.connection, `(() => {
          const bridge = globalThis[${JSON.stringify(BRIDGE_KEY)}];
          return { artifactHash: bridge?.artifactHash ?? null,
            mounted: bridge?.runtime?.isMounted?.() === true,
            config: bridge?.runtime?.getConfig?.() ?? null };
        })()`, { timeoutMs: this.#healthTimeoutMs });
        if (this.#stopped) return;
        await this.#registerNewDocument(session.connection, session.target, config);
        if (this.#stopped) return;
        const health = check.result?.value;
        if (health?.artifactHash === this.#artifact.hash && health?.mounted === true) {
          // 卡片界面由页面按需拉取（rpc.load）：这里只推配置。页面可能刚执行了旧导航脚本，不能仅相信 Node 侧上次推送的配置。
          if (JSON.stringify(health.config) !== JSON.stringify(config)) {
            await this.#evaluate(session.connection, buildConfigUpdateSource(config));
          }
          // 期间已有正常 RPC 回包送达页面，说明整条 binding ↔ callFunctionOn 链路畅通，免发额外 rpc.ping。
          const delivered = session.rpcBridge?.deliveryCount ?? 0;
          if (delivered > session.lastDeliveryCount) {
            session.lastDeliveryCount = delivered;
            session.probedAt = this.#now();
            session.failures = 0;
            this.#resets.delete(targetId);
          } else if (session.failures > 0 || this.#now() - session.probedAt >= this.#probeIntervalMs) {
            // 上次失败后每轮都复查，尽快确认是偶发还是真的断了。
            session.probedAt = this.#now();
            await this.#probe(session.connection);
            if (this.#stopped) return;
            session.failures = 0;
            this.#resets.delete(targetId);
          }
        } else {
          this.#logger.info(`[agent-companion] 重新注入页面：${targetId}`);
          await this.#evaluate(session.connection, this.#buildMountSource(config));
          session.probedAt = this.#now();
        }
      } catch (error) {
        if (this.#stopped) return;
        session.failures += 1;
        this.#logger.warn(`[agent-companion] 会话健康检查失败 ${targetId}（连续 ${session.failures} 次）：${error.message}`);
        if (session.failures >= this.#maxFailures) this.#resetSession(targetId, session, error);
      }
    }

    for (const target of targets) {
      // 总开关只控制业务卡片；新页面仍需挂载平台设置入口，供用户重新启用。
      if (this.#sessions.has(target.id)) continue;
      if (this.#now() < (this.#resets.get(target.id)?.notBefore ?? 0)) continue;

      const connection = new CdpConnection(target.webSocketDebuggerUrl);
      try {
        await connection.connect();
        // stop() 可能在本次 connect() 期间被调用；此时不要把新会话登记进来，
        // 否则会泄漏一个永不关闭的 WebSocket 并让进程无法退出。
        if (this.#stopped || this.#sessions.has(target.id)) {
          connection.close();
          continue;
        }
        const { result, rpcBridge } = await this.#apply(connection, target, "mount", true);
        if (this.#stopped) {
          rpcBridge?.detach();
          connection.close();
          return;
        }
        this.#sessions.set(target.id, {
          connection,
          target,
          rpcBridge,
          failures: 0,
          probedAt: this.#now(),
          lastDeliveryCount: rpcBridge?.deliveryCount ?? 0
        });
        this.#logger.info(`[agent-companion] 已注入 ${target.title || target.url}：${result.status}`);
      } catch (error) {
        connection.close();
        this.#logger.warn(`[agent-companion] 注入 target ${target.id} 失败：${error.message}`);
      }
    }
  }

  // 在页面里经 rpc-client 发 rpc.ping，等后台回包；不通时抛错，由调用方计入失败次数。
  async #probe(connection) {
    const evaluation = await this.#evaluate(connection, `(() => {
      const runtime = globalThis[${JSON.stringify(BRIDGE_KEY)}]?.runtime;
      return typeof runtime?.probeRpc === "function" ? runtime.probeRpc(${this.#probeTimeoutMs}) : { ok: true, unsupported: true };
    })()`, { timeoutMs: this.#probeTimeoutMs + 2_000 });
    const result = evaluation.result?.value;
    if (result?.ok !== true) throw new Error(`RPC 自检失败：${result?.reason ?? "无结果"}`);
  }

  // 拆掉无响应的会话；下一轮扫描（受退避限制）重新连接、注册 binding 与导航脚本并挂载。
  #resetSession(targetId, session, error) {
    const attempts = (this.#resets.get(targetId)?.attempts ?? 0) + 1;
    const delay = Math.min(RESET_BACKOFF_BASE_MS * 2 ** (attempts - 1), RESET_BACKOFF_MAX_MS);
    this.#resets.set(targetId, { attempts, notBefore: this.#now() + delay });
    this.#sessions.delete(targetId);
    session.rpcBridge?.detach();
    session.connection.close();
    this.#logger.warn(`[agent-companion] 会话 ${targetId} 无响应，已断开，${delay}ms 后重连（第 ${attempts} 次）`);
    try {
      Promise.resolve(this.#onEvent("session-reset", { targetId, attempts, reason: error.message })).catch(() => {});
    } catch {}
  }

  async #cleanupAuxiliaryTargets(allTargets) {
    const mainIds = new Set(this.#host.filterMainTargets(allTargets).map((target) => target.id));
    const liveIds = new Set(allTargets.map((target) => target.id));
    for (const targetId of this.#cleanedAuxiliaryTargets) {
      if (!liveIds.has(targetId)) this.#cleanedAuxiliaryTargets.delete(targetId);
    }

    const auxiliaryTargets = allTargets.filter((target) => {
      return this.#host.isAppTarget(target)
        && !mainIds.has(target.id)
        && !this.#cleanedAuxiliaryTargets.has(target.id);
    });

    for (const target of auxiliaryTargets) {
      const connection = new CdpConnection(target.webSocketDebuggerUrl);
      try {
        await connection.connect();
        await connection.send("Runtime.evaluate", {
          expression: buildInjectionSource("unmount"),
          returnByValue: false
        });
        this.#cleanedAuxiliaryTargets.add(target.id);
      } catch (error) {
        this.#logger.warn(`[agent-companion] 清理辅助 renderer ${target.id} 失败：${error.message}`);
      } finally {
        connection.close();
      }
    }
  }

  async #apply(connection, target, action, installOnNewDocument) {
    const config = this.#config;
    // 一次性注入没有常驻 bridge 可供按需拉取：一次送全部已启用卡片。
    const expression = action === "mount" ? this.#buildMountSource(config, { deferCards: installOnNewDocument }) : buildInjectionSource(action);
    await connection.send("Page.enable");
    await connection.send("Runtime.enable");

    let rpcBridge;
    let mediaIntercept = null;
    if (action === "mount") {
      // 常驻会话才启用媒体拦截：一次性注入随即关闭连接，拦截也随之失效。
      if (installOnNewDocument) mediaIntercept = await attachMediaIntercept(connection, { logger: this.#logger });
      rpcBridge = new CdpRpcBridge(connection, {
        handler: this.#rpcHandler,
        targetId: target.id,
        mediaTransport: mediaIntercept?.active ? "intercept" : undefined,
        // 页面按需拉取的卡片界面与共享资源：只认当前产物里预构建、已登记（共享资源还要哈希一致）的代码。
        loadCode: (request) => resolveLoadCode(this.#artifact, request, { config: this.#config }),
        logger: this.#logger,
        timeoutMs: this.#rpcTimeoutMs
      });
      await rpcBridge.attach();
    }

    try {
      if (installOnNewDocument && action === "mount") {
        await this.#registerNewDocument(connection, target, config, true);
      }
      const evaluation = await this.#evaluate(connection, expression);

      return {
        rpcBridge,
        result: {
          targetId: target.id,
          title: target.title,
          url: target.url,
          ...(evaluation.result?.value ?? { status: action })
        }
      };
    } catch (error) {
      rpcBridge?.detach();
      mediaIntercept?.detach();
      throw error;
    }
  }

}
