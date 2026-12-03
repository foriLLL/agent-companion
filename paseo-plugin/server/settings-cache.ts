import { type CompanionSettings, DEFAULT_SETTINGS } from "../shared/contracts.ts";

// 后台读设置：先用默认值，读到真实文档后替换，之后随订阅更新。文档无效（invalid）时保留上次的有效值。
export type SettingsState =
  | { status: "ready"; revision: string; values: CompanionSettings }
  | { status: "invalid"; revision: string; error: string };

export interface SettingsSource {
  read(): Promise<SettingsState>;
  subscribe(listener: (state: SettingsState) => void | Promise<void>): () => void | Promise<void>;
}

export class SettingsCache {
  #values: CompanionSettings = DEFAULT_SETTINGS;
  #loaded: Promise<void> | null = null;
  /** 订阅已经推来过值：之后才完成的首次读取是旧数据，不能覆盖它。 */
  #pushed = false;
  #listeners = new Set<(next: CompanionSettings, previous: CompanionSettings) => void>();
  readonly #source: SettingsSource;
  #unsubscribe: (() => void | Promise<void>) | null = null;

  constructor(source: SettingsSource) {
    this.#source = source;
  }

  start(): void {
    this.#unsubscribe = this.#source.subscribe((state) => {
      if (state.status === "ready") this.#pushed = true;
      this.#apply(state);
    });
    void this.load();
  }

  /**
   * 等首次读取完成后返回「当前」设置。只缓存首次读取这件事，不缓存读到的值：
   * 之后订阅推来的修改（如关掉提醒）在下一次 load() 立即生效。
   */
  async load(): Promise<CompanionSettings> {
    this.#loaded ??= this.#source.read().then(
      (state) => {
        if (!this.#pushed) this.#apply(state);
      },
      () => undefined,
    );
    await this.#loaded;
    return this.#values;
  }

  get current(): CompanionSettings {
    return this.#values;
  }

  onChange(listener: (next: CompanionSettings, previous: CompanionSettings) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #apply(state: SettingsState): void {
    if (state.status !== "ready") return;
    const previous = this.#values;
    this.#values = state.values;
    for (const listener of [...this.#listeners]) {
      try {
        listener(this.#values, previous);
      } catch {
        // 监听方自己的错误不影响设置更新。
      }
    }
  }

  async dispose(): Promise<void> {
    this.#listeners.clear();
    await this.#unsubscribe?.();
    this.#unsubscribe = null;
  }
}
