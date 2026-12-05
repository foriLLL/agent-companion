import type { AlertLevel, AttentionEvent, CompanionSettings } from "../shared/contracts.ts";

// 任务提醒：Paseo 的 agent.permission.before（审批 / 提问）与 agent.turn.after（完成 / 失败）
// → 按设置的级别发系统通知（桌面、网页与手机推送，点开直达 agent），并把事件推给打开的播放面板：
// pause 级别时面板先暂停正在播放的视频，再显示带「去处理」的提醒条。
// 与 Codex 注入版 cards/tasks/alerts.mjs 的分级一致：off 不提醒 / notify 只提醒 / pause 提醒并暂停。

export interface HookAgent {
  id: string;
  workspaceId: string | null;
  title: string | null;
  background: boolean;
}

export interface HookPermissionRequest {
  id: string;
  kind: string;
  name: string;
  title?: string;
  description?: string;
}

export type HookTurnOutcome =
  | { kind: "completed" }
  | { kind: "failed"; error: { message: string; code?: string } }
  | { kind: "canceled"; reason: string };

export interface NotificationInput {
  title: string;
  body: string;
  key?: string;
  open?: { type: "agent"; agentId: string };
  data?: Record<string, string>;
}

export type NotificationResult = { status: "sent"; notificationId: string } | { status: "deduplicated" } | { status: "rate_limited" };

export interface AttentionHubOptions {
  getSettings(): CompanionSettings | Promise<CompanionSettings>;
  notify(input: NotificationInput): Promise<NotificationResult>;
  broadcast(event: AttentionEvent): number;
  now?(): Date;
  log?(message: string): void;
  dedupeLimit?: number;
}

export interface DeliveryResult {
  level: AlertLevel;
  delivered: number;
  notification: NotificationResult["status"] | "skipped" | "failed";
}

const TITLE_LIMIT = 80;
const BODY_LIMIT = 300;

function clip(text: string, limit: number): string {
  const value = text.replace(/[\u0000-\u001F\u007F]+/g, " ").replace(/\s+/g, " ").trim();
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

export function agentLabel(agent: Pick<HookAgent, "title" | "id">): string {
  const title = agent.title?.trim();
  return clip(title ? title : `Agent ${agent.id.slice(0, 8)}`, TITLE_LIMIT);
}

/** 审批 / 提问 → 提醒事件；后台 helper agent（Paseo 自己也不提醒）返回 null。 */
export function permissionEvent(agent: HookAgent, request: HookPermissionRequest, at: Date): AttentionEvent | null {
  if (agent.background) return null;
  const subject = request.title?.trim() || request.description?.trim() || request.name;
  let kind: AttentionEvent["kind"] = "permission";
  let body: string;
  if (request.kind === "question") {
    kind = "question";
    body = `在等你回答：${subject}`;
  } else if (request.kind === "plan") {
    body = `等你确认计划：${subject}`;
  } else if (request.kind === "mode") {
    body = `请求切换模式：${subject}`;
  } else {
    body = `等你审批：${subject}`;
  }
  return {
    id: `perm:${agent.id}:${request.id}`,
    kind,
    agentId: agent.id,
    workspaceId: agent.workspaceId,
    title: agentLabel(agent),
    body: clip(body, BODY_LIMIT),
    pause: false,
    at: at.toISOString(),
  };
}

/** 回合结束 → 提醒事件；用户自己取消的回合不提醒。 */
export function turnEvent(agent: HookAgent, turnId: string | null, outcome: HookTurnOutcome, at: Date): AttentionEvent | null {
  if (agent.background || outcome.kind === "canceled") return null;
  const failed = outcome.kind === "failed";
  return {
    id: `turn:${agent.id}:${turnId ?? at.getTime()}`,
    kind: failed ? "failed" : "done",
    agentId: agent.id,
    workspaceId: agent.workspaceId,
    title: agentLabel(agent),
    body: clip(failed ? `失败：${outcome.error.message || outcome.error.code || "未知错误"}` : "已完成", BODY_LIMIT),
    pause: false,
    at: at.toISOString(),
  };
}

export function alertLevelFor(settings: CompanionSettings, kind: AttentionEvent["kind"]): AlertLevel {
  if (!settings.tasks) return "off";
  return kind === "done" || kind === "failed" ? settings.alertDone : settings.alertAttention;
}

export class AttentionHub {
  readonly #options: AttentionHubOptions;
  readonly #seen = new Set<string>();
  readonly #limit: number;

  constructor(options: AttentionHubOptions) {
    this.#options = options;
    this.#limit = options.dedupeLimit ?? 512;
  }

  #now(): Date {
    return this.#options.now?.() ?? new Date();
  }

  async onPermission(agent: HookAgent, request: HookPermissionRequest): Promise<DeliveryResult | null> {
    const event = permissionEvent(agent, request, this.#now());
    return event ? this.deliver(event) : null;
  }

  async onTurnAfter(agent: HookAgent, turnId: string | null, outcome: HookTurnOutcome): Promise<DeliveryResult | null> {
    const event = turnEvent(agent, turnId, outcome, this.#now());
    return event ? this.deliver(event) : null;
  }

  /** 同一事件（同一审批、同一回合）只处理一次；hooks 重放或重复投递时不会重复打断。 */
  async deliver(event: AttentionEvent, { force = false }: { force?: boolean } = {}): Promise<DeliveryResult | null> {
    if (!force) {
      if (this.#seen.has(event.id)) return null;
      this.#seen.add(event.id);
      while (this.#seen.size > this.#limit) {
        const oldest = this.#seen.values().next().value;
        if (oldest === undefined) break;
        this.#seen.delete(oldest);
      }
    }
    const settings = await this.#options.getSettings();
    const level = alertLevelFor(settings, event.kind);
    if (level === "off") return { level, delivered: 0, notification: "skipped" };
    const pushed: AttentionEvent = { ...event, pause: level === "pause" };
    const delivered = this.#options.broadcast(pushed);
    let notification: DeliveryResult["notification"] = "failed";
    try {
      // 没有对应 Agent 的提醒（测试提醒）不带跳转目标，点开通知不会去一个不存在的会话。
      const agentId = event.agentId;
      const result = await this.#options.notify({
        title: event.title,
        body: event.body,
        key: event.id.slice(0, 128),
        ...(agentId ? { open: { type: "agent" as const, agentId } } : {}),
        data: agentId ? { agentId, kind: event.kind } : { kind: event.kind },
      });
      notification = result.status;
    } catch (error) {
      this.#options.log?.(`[agent-companion] 发送提醒失败：${error instanceof Error ? error.message : String(error)}`);
    }
    return { level, delivered, notification };
  }
}

/**
 * companion.attention 的订阅者集合（全局伴侣抽屉，每个打开的桌面 / 网页客户端一个）。
 * 推送失败只影响那一个订阅；dispose 后不再接受订阅也不再推送，与 AttentionHub 的生命周期一起结束。
 */
export class AttentionFeed {
  readonly #subscribers = new Set<(event: AttentionEvent) => unknown>();
  #disposed = false;

  get size(): number {
    return this.#subscribers.size;
  }

  /** 登记一个订阅者，返回退订函数。已 dispose 时直接返回空操作。 */
  add(push: (event: AttentionEvent) => unknown): () => void {
    if (this.#disposed) return () => {};
    this.#subscribers.add(push);
    return () => {
      this.#subscribers.delete(push);
    };
  }

  /** 推给所有订阅者，返回推送了几个。 */
  broadcast(event: AttentionEvent): number {
    if (this.#disposed) return 0;
    let delivered = 0;
    for (const push of [...this.#subscribers]) {
      try {
        void Promise.resolve(push(event)).catch(() => {});
        delivered += 1;
      } catch {
        // 单个订阅推送失败不影响其它订阅。
      }
    }
    return delivered;
  }

  dispose(): void {
    this.#disposed = true;
    this.#subscribers.clear();
  }
}
