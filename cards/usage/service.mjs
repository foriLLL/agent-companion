import { CACHE_MS, MIN_REFRESH_MS } from "../../sdk/service.mjs";

// 额度卡片服务：额度从哪里读、怎么带代理全部由宿主适配器的额度服务决定（api.quota.create），
// 卡片不认识任何具体宿主。宿主没有后台额度来源时（例如额度只在页面里读得到）返回不可用，绝不回退到别的宿主。
export { CACHE_MS, MIN_REFRESH_MS };

// 统一 QuotaSnapshot：宿主没有后台额度来源时给一个带原因的 unavailable，不伪造任何窗口。
function unavailableService() {
  return {
    methods: {
      async status(params) {
        if (params !== undefined && params !== null && (typeof params !== "object" || Array.isArray(params))) throw new TypeError("参数无效");
        return { fetchedAt: Date.now(), providers: [{ id: "quota", title: "", state: "unavailable", message: "当前宿主没有可从后台读取的额度来源", windows: [] }] };
      }
    },
    dispose() {}
  };
}

// 平台提供：api.quota（宿主额度服务工厂）、api.app（正在运行的宿主的启动代理与带代理的子进程环境）、api.config.load。
// 其余参数只供测试替换读取实现。
export function createService({ quota, app, config, ...overrides } = {}) {
  if (typeof quota?.create !== "function") return unavailableService();
  return quota.create({
    app, config,
    inspectProxy: app?.inspectProxy ?? (async () => ({})),
    loadConfig: config?.load,
    launchEnvironment: app?.launchEnvironment ?? ((_port, env) => ({ ...env })),
    ...overrides
  });
}
