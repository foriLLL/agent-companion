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
    /** 任务视图、工作区徽标、「跳到下一个待处理」与提醒。 */
    tasks: z.boolean().default(true),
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

const targetIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const operationSchema = z.string().regex(/^[a-z][a-z.]{0,63}$/);

export const mediaCallInput = z.object({
  card: mediaCardSchema,
  targetId: targetIdSchema,
  operation: operationSchema,
  params: z.record(z.string(), z.unknown()).default({}),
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

/** 面板卸载时立即释放该 targetId 的资源（订阅断开后的宽限回收是兜底）。 */
export const mediaReleaseRpc = defineRpc({
  name: "media.release",
  input: z.object({ card: mediaCardSchema, targetId: targetIdSchema }),
  output: z.object({ released: z.boolean() }),
});

export const attentionEventSchema = z.object({
  id: z.string(),
  kind: z.enum(["permission", "question", "done", "failed"]),
  agentId: z.string(),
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
    z.object({ type: z.literal("ready") }),
    z.object({ type: z.literal("attention"), event: attentionEventSchema }),
  ]),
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

/** 设置页的「发一条测试提醒」：走与真实提醒相同的通知与暂停链路。 */
export const attentionTestRpc = defineRpc({
  name: "attention.test",
  input: z.object({ agentId: z.string().optional() }),
  output: z.object({ delivered: z.number(), notification: z.string() }),
});
