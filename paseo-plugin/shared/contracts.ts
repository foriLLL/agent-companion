import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

// 插件设置：各功能开关、提醒级别、长任务提示。存在 daemon 上（scope: host），所有客户端共享。
// 这是普通 JSON，不是凭证库：Emby AccessToken 只进系统钥匙串，绝不写到这里。
export const ALERT_LEVELS = ["off", "notify", "pause"] as const;
export const alertLevelSchema = z.enum(ALERT_LEVELS);
export type AlertLevel = z.infer<typeof alertLevelSchema>;

export const companionSettings = defineSettings({
  id: "companion",
  scope: "host",
  version: 1,
  schema: z.object({
    /** 伴侣侧栏里的「额度」卡片（所有平台）。 */
    usage: z.boolean().default(true),
    /** 任务视图、工作区徽标、「跳到下一个待处理」与提醒。 */
    tasks: z.boolean().default(true),
    /** 全局抽屉任务看板：true 自动显示所有活跃前台会话（点 ✓ 移出）；false 只显示用「+ 加入看板」加入的会话。 */
    tasksAutoAdd: z.boolean().default(true),
    /** 红果短剧（只在桌面 / 网页端出现）。 */
    hongguo: z.boolean().default(true),
    /** Emby（只在桌面 / 网页端出现）。 */
    emby: z.boolean().default(true),
    /** 需要你处理（审批、提问）时：off 不提醒 / notify 通知 / pause 通知并暂停正在播放的媒体。 */
    alertAttention: alertLevelSchema.default("pause"),
    /** 回合结束（完成或失败）时。 */
    alertDone: alertLevelSchema.default("notify"),
    /** 长任务先列计划：agent 打开时追加一段系统提示，不改任何全局文件。 */
    planHint: z.boolean().default(false),
  }),
});
export type CompanionSettings = z.output<typeof companionSettings.schema>;
export const DEFAULT_SETTINGS: CompanionSettings = companionSettings.schema.parse({});

// 媒体卡片：每个打开的面板有一个 targetId，后台按它归属播放会话、FFmpeg 进程与临时目录。
export const MEDIA_CARDS = ["hongguo", "emby"] as const;
export const mediaCardSchema = z.enum(MEDIA_CARDS);
export type MediaCardId = z.infer<typeof mediaCardSchema>;

/**
 * 走字节通道（media.bytes）的方法；其余走 media.call。与 companion-core 的 card-channels.mjs 一致
 * （tests/request-loop.spec.mjs 校验）。后台在执行前按它校验通道。
 */
export const MEDIA_BINARY_OPERATIONS: Readonly<Record<MediaCardId, readonly string[]>> = {
  hongguo: ["image.load", "playback.hls.fetch"],
  emby: ["playback.hls.fetch", "resource.load"],
};

export function isBinaryOperation(card: MediaCardId, operation: string): boolean {
  return MEDIA_BINARY_OPERATIONS[card].includes(operation);
}

const targetIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const operationSchema = z.string().regex(/^[a-z][a-z.]{0,63}$/);
const requestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/**
 * requestId：可取消、可能很慢的请求（慢首片、seek 后的分片、playback.open）。Paseo 的插件 RPC
 * 在 daemon 侧 30 秒超时，所以后台每次最多等 MEDIA_WAIT_MS，还没完成就回「pending」，
 * 客户端带同一个 requestId 再问；取消时调 media.cancel 中止后台的这一个请求。
 */
export const MEDIA_WAIT_MS = 20_000;

export const mediaCallInput = z.object({
  card: mediaCardSchema,
  targetId: targetIdSchema,
  operation: operationSchema,
  params: z.record(z.string(), z.unknown()).default({}),
  requestId: requestIdSchema.optional(),
});
export type MediaCallInput = z.output<typeof mediaCallInput>;

export const rpcErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  retryable: z.boolean(),
});
export type RpcErrorPayload = z.infer<typeof rpcErrorSchema>;

/** JSON 方法：错误以 { ok: false, error } 回传，保留错误码与 retryable（卡片据此决定是否显示重试）。 */
export const mediaCallRpc = defineRpc({
  name: "media.call",
  input: mediaCallInput,
  output: z.union([
    z.object({ ok: z.literal(true), result: z.unknown() }),
    z.object({ ok: z.literal(false), error: rpcErrorSchema }),
    // 带 requestId 的请求在等待窗口内没完成：客户端带同一个 requestId 再调一次。
    z.object({ pending: z.literal(true) }),
  ]),
});

/**
 * 返回字节的方法（HLS 分片、封面图）：输出是顶层 Uint8Array，不经 JSON / base64。
 * 元数据（contentType、encoding、错误）放在信封头里，见 shared/envelope.ts。
 */
export const mediaBytesRpc = defineRpc({
  name: "media.bytes",
  input: mediaCallInput,
  output: z.instanceof(Uint8Array),
});

/** 取消一个带 requestId 的请求：后台中止它的 signal（停止等分片、断开上游请求）。 */
export const mediaCancelRpc = defineRpc({
  name: "media.cancel",
  input: z.object({ card: mediaCardSchema, targetId: targetIdSchema, requestId: requestIdSchema }),
  output: z.object({ cancelled: z.boolean() }),
});

/** 面板卸载时立即释放该 targetId 的资源（订阅断开后的宽限回收是兜底）。 */
export const mediaReleaseRpc = defineRpc({
  name: "media.release",
  input: z.object({ card: mediaCardSchema, targetId: targetIdSchema }),
  output: z.object({ released: z.boolean() }),
});

export const attentionEventSchema = z.object({
  id: z.string(),
  kind: z.enum(["permission", "question", "done", "failed"]),
  /** null：测试提醒等没有对应 Agent 的提醒，不提供「去处理」。 */
  agentId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  title: z.string(),
  body: z.string(),
  /** true：客户端在有媒体播放时先暂停再提醒。 */
  pause: z.boolean(),
  at: z.string(),
});
export type AttentionEvent = z.infer<typeof attentionEventSchema>;

/**
 * 媒体会话：面板挂载期间保持订阅。后台在订阅中止（面板关闭、断线、插件停止）后回收该 targetId
 * 的播放会话、FFmpeg 进程与临时目录；期间把 attention 事件推给面板，用于暂停视频并显示「去处理」。
 */
export const mediaSessionSubscription = defineSubscription({
  name: "media.session",
  input: z.object({ card: mediaCardSchema, targetId: targetIdSchema }),
  event: z.discriminatedUnion("type", [
    // session：后台播放会话的标识。宽限期内重连是同一个值（播放器继续用）；会话被回收后重建会换新值，
    // 客户端据此重新挂载卡片，不再拿旧的 playbackId 请求。
    z.object({ type: z.literal("ready"), session: z.string() }),
    z.object({ type: z.literal("attention"), event: attentionEventSchema }),
  ]),
});

/**
 * 全局提醒流：桌面 / 网页端的全局伴侣抽屉订阅它，审批 / 提问 / 完成 / 失败提醒都从这里来（唯一来源，
 * 任务看板卡片自身的提醒关闭），即使红果 / Emby 没有展开也收得到。抽屉只在有媒体播放时显示提醒。
 */
export const attentionSubscription = defineSubscription({
  name: "companion.attention",
  input: z.object({}),
  event: attentionEventSchema,
});

/** 设置页里的诊断：FFmpeg、红果运行时、共享核心是否就绪。 */
export const statusRpc = defineRpc({
  name: "companion.status",
  input: z.object({}),
  output: z.object({
    coreVersion: z.string().nullable(),
    coreError: z.string().nullable(),
    ffmpegPath: z.string().nullable(),
    hongguoRuntime: z.string().nullable(),
    activeSessions: z.number(),
  }),
});

/** 当前设置，变化时推送：客户端在 React 之外（标题栏按钮）据此显示或隐藏媒体入口。 */
export const settingsSubscription = defineSubscription({
  name: "companion.settings",
  input: z.object({}),
  event: companionSettings.schema,
});

/** 设置页的「发一条测试提醒」：走与真实提醒相同的通知与暂停链路。 */
export const attentionTestRpc = defineRpc({
  name: "attention.test",
  input: z.object({ agentId: z.string().optional() }),
  output: z.object({ delivered: z.number(), notification: z.string() }),
});

// 额度：Paseo 自己的额度（providers.listUsage）与本机 Codex 额度（codex app-server，兜底）合并后交给伴侣侧栏。
export const USAGE_TONES = ["default", "ok", "warning", "danger"] as const;
const usageToneSchema = z.enum(USAGE_TONES).nullable();

export const usageWindowSchema = z.object({
  id: z.string(),
  label: z.string(),
  /** 已用百分比 0–100；不知道时为 null。 */
  usedPct: z.number().nullable(),
  /** ISO 时间；没有重置时间时为 null。 */
  resetsAt: z.string().nullable(),
  tone: usageToneSchema,
  /** 窗口长度（秒），如 5h = 18000、周 = 604800；来源没给时为 null。用于统一命名与排序。旧版本服务端没有这个字段。 */
  durationSeconds: z.number().nullable().optional(),
});
export type UsageWindow = z.infer<typeof usageWindowSchema>;

export const usageProviderSchema = z.object({
  /** 行的唯一标识：同一个 provider 下的多个账号各自一行（paseo:<providerId>:<序号>），本机 Codex 是 codex:local。 */
  key: z.string(),
  id: z.string(),
  name: z.string(),
  plan: z.string().nullable(),
  /** paseo：Paseo daemon 的额度；codex：本机 codex app-server 兜底。 */
  source: z.enum(["paseo", "codex"]),
  status: z.enum(["available", "error"]),
  /** 给用户看的简短说明（已脱敏，不含路径与原始错误）。 */
  error: z.string().nullable(),
  /** true：这次读取失败，显示的是上一次成功的数据。 */
  stale: z.boolean(),
  /** true：额度已用完 / 已被禁止继续使用（以此为准，不看窗口百分比）。 */
  limitReached: z.boolean(),
  fetchedAt: z.string().nullable(),
  windows: z.array(usageWindowSchema),
  balances: z.array(z.object({ id: z.string(), label: z.string(), text: z.string(), tone: usageToneSchema })),
});
export type UsageProvider = z.infer<typeof usageProviderSchema>;

export const usageResultSchema = z.object({
  /** 这次 RPC 完成的时间。 */
  fetchedAt: z.string(),
  /** 所显示数据里最旧的采样时间；卡片「x 分钟前更新」按它算，旧缓存不会显示成「刚刚」。 */
  dataAt: z.string().nullable(),
  providers: z.array(usageProviderSchema),
  /** ok：Paseo 返回了数据；empty：开着但没有可显示的额度；unavailable：Paseo 的额度没开或读取失败。 */
  paseo: z.enum(["ok", "empty", "unavailable"]),
  /** skipped：Paseo 已有 Codex 额度；pending：本机读取还没完成，稍后再取；unavailable：本机没有 Codex。 */
  codex: z.enum(["skipped", "ok", "pending", "error", "unavailable"]),
  /**
   * 经 Paseo 命令行的刷新（手动刷新，或有手动额度源如 Antigravity 还没拉取过时自动触发）：
   * pending 表示还在进行、这次先给缓存里的数据，稍后再取；没有触发刷新时省略。
   */
  refresh: z.enum(["done", "pending", "failed"]).optional(),
});
export type UsageResult = z.infer<typeof usageResultSchema>;

/** 伴侣侧栏的额度卡片。force：手动刷新（本机 Codex 至少间隔 1 分钟才真正重读）。 */
export const usageRpc = defineRpc({
  name: "companion.usage",
  input: z.object({ force: z.boolean().optional() }),
  output: usageResultSchema,
});
