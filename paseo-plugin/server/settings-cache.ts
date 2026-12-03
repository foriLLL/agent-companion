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
  #loaded: Promise<CompanionSettings> | null = null;
  #listeners = new Set<(next: CompanionSettings, previous: CompanionSettings) => void>();
  readonly #source: SettingsSource;
  #unsubscribe: (() => void | Promise<void>) | null = null;

  constructor(source: SettingsSource) {
    this.#source = source;
  }

  start(): void {
    this.#unsubscribe = this.#source.subscribe((state) => this.#apply(state));
    void this.load();
  }

  load(): Promise<CompanionSettings> {
    this.#loaded ??= this.#source.read().then(
      (state) => {
        this.#apply(state);
        return this.#values;
      },
      () => this.#values,
    );
    return this.#loaded;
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
