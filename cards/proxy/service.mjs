import net from "node:net";

const PROBE_TIMEOUT_MS = 1500;
const DEFAULT_PROXY_PORT = 7890;

// 只探测 loopback 端口能否建立 TCP 连接，不发送任何数据，也不经代理访问外网。
export function probeLoopbackPort(port, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (reachable) => {
      socket.destroy();
      resolve(reachable);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function rejectParams(params) {
  if (params !== undefined && params !== null && (typeof params !== "object" || Array.isArray(params) || Object.keys(params).length)) {
    throw Object.assign(new Error("restart 不接受参数"), { code: "RPC_INVALID_PARAMS" });
  }
}

/**
 * 当前宿主应用是否经本机代理启动，以及一键以代理重启。
 * 宿主展示名、代理检测与重启都由平台提供（api.hostInfo.displayName / api.app）：平台只正常退出宿主，绝不强杀。
 */
export function createService({
  host = null, hostInfo = null, app, config,
  inspectProxy = app?.inspectProxy ?? (async () => ({ supported: false })),
  restartWithProxy = app?.restartWithProxy ?? (async () => ({ accepted: false, reason: "unsupported" })),
  loadConfig = config?.load ?? (async () => null),
  probePortImpl = probeLoopbackPort
} = {}) {
  const info = (hostInfo && typeof hostInfo === "object")
    ? hostInfo
    : (typeof host === "object" && host !== null ? host : null);
  const appName = (typeof info?.displayName === "string" && info.displayName)
    ? info.displayName
    : "宿主应用";
  return {
    methods: {
      async status(_params, context) {
        const { running, proxyPort, supported = true, canRestart = false } = await inspectProxy();
        if (context.signal?.aborted) throw context.signal.reason;
        if (!supported) return { supported: false, app: appName, running: null, proxyPort: null, reachable: null, canRestart: false };
        if (proxyPort === null) return { app: appName, running, proxyPort: null, reachable: null, canRestart };
        const reachable = await probePortImpl(proxyPort);
        if (context.signal?.aborted) throw context.signal.reason;
        return { app: appName, running, proxyPort, reachable, canRestart };
      },
      // 先确认配置里的代理端口有响应，再请平台打开「通过代理启动」并重启宿主：代理没开就重启只会让宿主彻底断网。
      async restart(params, context) {
        rejectParams(params);
        const proxyPort = (await loadConfig())?.launch?.proxy?.port ?? DEFAULT_PROXY_PORT;
        if (context.signal?.aborted) throw context.signal.reason;
        if (!await probePortImpl(proxyPort)) return { accepted: false, reason: "proxy-unreachable", proxyPort };
        if (context.signal?.aborted) throw context.signal.reason;
        return { ...await restartWithProxy({ proxyPort }), proxyPort };
      }
    }
  };
}
