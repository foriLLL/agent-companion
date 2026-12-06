// 一个 host 一份任务看板数据源（client/drawer-tasks.ts 的 createPaseoTaskSource），抽屉里的看板卡片与
// 侧栏工作区行的任务色条共用：两边读同一份 board()（同一套 tasksAutoAdd / HANDLED_KEY / boardAddedAt / 颜色规则），
// 改色、移出、加入在两边同时生效。按引用计数取用：没人用了（稍等 releaseDelayMs，避免侧栏重绘时反复重读）才结束订阅。
// 纯逻辑，不碰 DOM，所有平台都能用。
import { type Board, createPaseoTaskSource, type PaseoTaskSource, type TaskSourceClient, type TaskSourceOptions } from "./drawer-tasks.ts";

/** 定时器句柄（写成别名：client/ 的 DOM 审计会把小写泛型参数当成 HTML 标签）。 */
type SetTimeoutFn = typeof setTimeout;

export interface TaskBoardStoreOptions extends TaskSourceOptions {
  /** 最后一个使用者释放后再等这么久才结束订阅；0 立即结束。 */
  releaseDelayMs?: number;
  /** 每次新建数据源时取当前界面语言（切换语言后下次建数据源生效）。 */
  localeOf?(): string;
  /** 只供测试替换数据源工厂。 */
  createSource?(client: TaskSourceClient, options: TaskSourceOptions): PaseoTaskSource;
}

export interface TaskBoardStore {
  /** 取用数据源（开始读取与订阅）；与 release 成对调用。 */
  acquire(): PaseoTaskSource;
  release(): void;
  /** React（useSyncExternalStore）用：订阅期间持有数据源，看板内容变化时通知。 */
  subscribe(listener: () => void): () => void;
  /** 当前看板；还没有使用者时为 null。 */
  board(): Board | null;
  /** 插件设置 tasksAutoAdd。数据源还没建时记下，建的时候用。 */
  setAutoAdd(autoAdd: boolean): void;
  /** 当前是否持有数据源（测试与诊断）。 */
  readonly active: boolean;
  dispose(): void;
}

export function createTaskBoardStore(client: TaskSourceClient, options: TaskBoardStoreOptions = {}): TaskBoardStore {
  const { releaseDelayMs = 0, createSource = createPaseoTaskSource, localeOf, ...sourceOptions } = options;
  let autoAdd = sourceOptions.autoAdd !== false;
  let source: PaseoTaskSource | null = null;
  let users = 0;
  let timer: ReturnType<SetTimeoutFn> | null = null;
  let disposed = false;
  const listeners = new Set<() => void>();
  let stopBoard: (() => void) | null = null;

  const notify = () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        sourceOptions.onError?.(error);
      }
    }
  };
  const stop = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    stopBoard?.();
    stopBoard = null;
    const previous = source;
    source = null;
    previous?.dispose();
    if (previous) notify();
  };

  function acquire(): PaseoTaskSource {
    if (disposed) throw Object.assign(new Error("任务看板已停止"), { code: "CARD_DISABLED" });
    users += 1;
    if (timer) clearTimeout(timer);
    timer = null;
    if (!source) {
      let locale = sourceOptions.locale;
      try {
        locale = localeOf?.() ?? locale;
      } catch {
        // 取不到语言时沿用创建时的。
      }
      source = createSource(client, { ...sourceOptions, locale, autoAdd });
      stopBoard = source.subscribeBoard(notify);
    }
    return source;
  }

  function release(): void {
    users = Math.max(0, users - 1);
    if (users > 0 || !source || timer) return;
    if (releaseDelayMs <= 0) stop();
    else {
      timer = setTimeout(() => {
        timer = null;
        if (users === 0) stop();
      }, releaseDelayMs);
    }
  }

  return {
    acquire,
    release,
    subscribe(listener) {
      listeners.add(listener);
      let held = true;
      try {
        acquire();
      } catch {
        held = false;
      }
      return () => {
        listeners.delete(listener);
        if (held) release();
        held = false;
      };
    },
    board: () => source?.board() ?? null,
    setAutoAdd(next) {
      autoAdd = next;
      source?.setAutoAdd(next);
    },
    get active() {
      return source !== null;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      users = 0;
      listeners.clear();
      stop();
    },
  };
}
