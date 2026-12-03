import type {
  CompanionCardHeader,
  CompanionConfirmRequest,
  CompanionThemeColors,
  MountedCompanionCard,
} from "@agent-companion/companion-core/web";
import { Platform } from "react-native";
import type { MediaCardId, RpcErrorPayload } from "../shared/contracts.ts";
import { isPendingEnvelope, resultFromEnvelope } from "../shared/envelope.ts";
import { requestWithPolling } from "../shared/request-loop.ts";

// 浏览器 / DOM 相关的代码只在这里：复用仓库现有的红果、Emby 卡片界面（Shadow DOM + hls.js）。
// 每个导出都先判断 Platform.OS === "web"；iOS / Android 上不会 require 共享核心的 web 产物，
// 也就不会求值任何 DOM、hls.js 代码。

export type MediaCallReply = { ok: true; result: unknown } | { ok: false; error: RpcErrorPayload } | { pending: true };

/**
 * 每个请求带 requestId：后台每次最多等 MEDIA_WAIT_MS（低于 daemon 的 30 秒 RPC 超时），没完成就回 pending，
 * 这里带同一个 requestId 再取；卡片取消、超时或卸载时调 cancel 让后台中止这一个请求。
 */
export interface MediaTransport {
  call(operation: string, params: Record<string, unknown>, requestId: string): Promise<MediaCallReply>;
  bytes(operation: string, params: Record<string, unknown>, requestId: string): Promise<Uint8Array>;
  cancel(requestId: string): Promise<unknown>;
}

export interface MountMediaCardOptions {
  cardId: MediaCardId;
  transport: MediaTransport;
  theme: CompanionThemeColors;
  locale: string;
  onHeader?(header: CompanionCardHeader): void;
  confirmAction?(request: CompanionConfirmRequest): Promise<boolean>;
  onError?(error: unknown): void;
}

export type MediaCardHandle = MountedCompanionCard;

export function isWebPlatform(): boolean {
  return Platform.OS === "web";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** 插件 RPC 的回包 → 卡片渲染层期望的结果或带 code / retryable 的 Error。 */
export function unwrapReply(reply: MediaCallReply): unknown {
  if ("pending" in reply) throw Object.assign(new Error("请求尚未完成"), { code: "RPC_PENDING", retryable: true });
  if (reply.ok) return reply.result;
  throw Object.assign(new Error(reply.error.message), { code: reply.error.code, retryable: reply.error.retryable });
}

/** 在 container（View 的 ref）里挂一张卡片。原生端返回 null。 */
export function mountMediaCard(container: unknown, options: MountMediaCardOptions): MediaCardHandle | null {
  if (Platform.OS !== "web" || !container) return null;
  const core = require("@agent-companion/companion-core/web") as typeof import("@agent-companion/companion-core/web");
  return core.mountCompanionCard(container, {
    cardId: options.cardId,
    theme: options.theme,
    locale: /^zh/i.test(options.locale) ? "zh-CN" : "en",
    onHeader: options.onHeader,
    confirmAction: options.confirmAction,
    onError: options.onError,
    async transport({ operation, params, binary, signal }) {
      const input = asRecord(params);
      const cancel = (requestId: string) => options.transport.cancel(requestId);
      if (binary) {
        const bytes = await requestWithPolling({
          send: (requestId) => options.transport.bytes(operation, input, requestId),
          isPending: isPendingEnvelope,
          cancel,
          signal,
        });
        return resultFromEnvelope(bytes);
      }
      const reply = await requestWithPolling({
        send: (requestId) => options.transport.call(operation, input, requestId),
        isPending: (value: MediaCallReply) => "pending" in value,
        cancel,
        signal,
      });
      return unwrapReply(reply);
    },
  });
}
