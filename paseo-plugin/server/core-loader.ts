// 共享核心的按需加载。只加载模块本身；红果运行时（按内容哈希校验 / 解压，跨进程锁最长等 60 秒）单独准备，
// 只有红果的会话与设置页诊断等它，额度与 Emby 不受影响。

/** 用到的共享核心导出（测试里用假的）。 */
export interface CoreLike {
  ensureHongguoRuntime(): Promise<string>;
  setHongguoRuntimeDir(dir: string | null): void;
}

export interface CoreLoaderOptions<Core extends CoreLike> {
  importCore(): Promise<Core>;
  /** 用户用 AGENT_COMPANION_HONGGUO_RUNTIME 指定了运行时目录时为 true：不解压内嵌的运行时。 */
  externalHongguoRuntime?: boolean;
  log?: (message: string) => void;
}

export interface CoreLoader<Core extends CoreLike> {
  loadCore(): Promise<Core>;
  /** 红果路径专用：保证运行时已解好（失败只记录，下次再试）。 */
  prepareHongguo(): Promise<void>;
  readonly core: Core | null;
  readonly coreError: string | null;
  readonly hongguoRuntimeError: string | null;
}

export function createCoreLoader<Core extends CoreLike>(options: CoreLoaderOptions<Core>): CoreLoader<Core> {
  const log = options.log ?? (() => {});
  let core: Core | null = null;
  let coreError: string | null = null;
  let corePromise: Promise<Core> | null = null;
  let hongguoRuntimeError: string | null = null;
  let hongguoPromise: Promise<void> | null = null;

  const loadCore = (): Promise<Core> => {
    corePromise ??= options.importCore().then(
      (loaded) => {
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

  const prepareHongguo = async (): Promise<void> => {
    const loaded = await loadCore();
    if (options.externalHongguoRuntime) return;
    hongguoPromise ??= loaded.ensureHongguoRuntime().then(
      (dir) => {
        loaded.setHongguoRuntimeDir(dir);
        hongguoRuntimeError = null;
      },
      (error: unknown) => {
        hongguoRuntimeError = error instanceof Error ? error.message : String(error);
        hongguoPromise = null;
        log(`[agent-companion] 红果运行时不可用：${hongguoRuntimeError}`);
      },
    );
    return hongguoPromise;
  };

  return {
    loadCore,
    prepareHongguo,
    get core() {
      return core;
    },
    get coreError() {
      return coreError;
    },
    get hongguoRuntimeError() {
      return hongguoRuntimeError;
    },
  };
}
