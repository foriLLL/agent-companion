import { contentDigest } from "./contracts.mjs";
import { COLOR_COUNT } from "./store.mjs";

/**
 * 看板投影（纯函数）：看板记录（用户写下的）+ 会话快照（宿主给出的）→ 界面 / CLI / Skill 共用的任务视图。
 * hostStatus 是宿主里的会话状态，archivedAt 是看板自己的归档，两者互不覆盖。
 */

export const UNNAMED = "未命名会话";

/** 新任务取当前最少使用的颜色，颜色相同时取下标小的，避免相邻任务撞色。 */
export function pickColor(tasks) {
  const used = new Array(COLOR_COUNT).fill(0);
  for (const task of tasks) if (task.archivedAt === null || task.archivedAt === undefined) used[task.color] += 1;
  return used.indexOf(Math.min(...used));
}

/** 宿主已归档、看板还没归档、用户也没有要求保留的任务：由控制面的归档策略移进看板归档（可恢复）。 */
export function needsHostArchive(record, snapshot) {
  return snapshot?.status === "archived" && record.archivedAt === null && record.keepArchived !== true;
}

export function projectTask(record, snapshot) {
  const status = snapshot?.status ?? "missing";
  const suggestedName = snapshot?.title ?? record.suggestedName;
  // unread：回合结束（回复、提问、中断）之后用户还没看过。
  const turnAt = snapshot?.turnAt ?? null;
  const unread = status !== "running" && Number.isFinite(turnAt) && turnAt > record.seenAt;
  return {
    threadId: record.threadId,
    // 侧栏条目可能用真实 id，也可能用新建时的客户端临时 id：aliases 列出本任务之外的其它 id，看板两个都认。
    aliases: (snapshot?.aliases ?? []).filter((alias) => alias !== record.threadId),
    name: record.customName ?? suggestedName ?? UNNAMED,
    customName: record.customName,
    suggestedName: suggestedName ?? null,
    // 项目归属以数据源当前的可信值为准（会话被移到别的项目后跟着变）；数据源给不出时才用加入时存下的值（只影响视图，不写盘）。
    projectId: snapshot?.project?.id ?? record.projectId ?? null,
    group: record.group,
    color: record.color,
    pinned: record.pinned,
    addedAt: record.addedAt,
    seenAt: record.seenAt,
    archivedAt: record.archivedAt,
    archived: record.archivedAt !== null,
    ...(record.keepArchived ? { keepArchived: true } : {}),
    status,
    hostStatus: status,
    activity: snapshot?.activity ?? null,
    plan: snapshot?.plan ?? null,
    summary: snapshot?.summary ?? null,
    updatedAt: snapshot?.updatedAt ?? null,
    turnAt,
    unread,
    archivePending: needsHostArchive(record, snapshot),
    ...(snapshot?.degraded ? { degraded: snapshot.degraded } : {})
  };
}

/** 置顶的任务排在最前（保持各自的看板顺序），其余按看板顺序。 */
export function orderTasks(tasks) {
  return [...tasks.filter((task) => task.pinned), ...tasks.filter((task) => !task.pinned)];
}

/**
 * 视图签名只覆盖界面上会变的内容：updatedAt 每次写盘都变，不放进来，免得进行中的任务每次都触发重绘。
 * 等长的计划内容修改会改变签名（按实际步骤文字计算）。
 */
export function viewSignature(revision, tasks, extra = {}) {
  return contentDigest([revision, tasks.map(({ updatedAt, ...task }) => task), extra]);
}

/**
 * 同一会话可能在看板上有两条（先用客户端临时 id 手动加入，绑定出现后又被自动加入用真实 id 加了一次）：
 * 按规范 id 分组，只留先加入的那条。返回 { kept, duplicates }（duplicates 是应移除的 threadId）。
 */
export function dedupeByCanonical(records, canonicalIds) {
  const keep = new Map();
  records.forEach((record, index) => {
    const key = canonicalIds[index];
    const kept = keep.get(key);
    if (kept === undefined || record.addedAt < records[kept].addedAt) keep.set(key, index);
  });
  const keptIndexes = new Set(keep.values());
  return {
    kept: records.filter((_, index) => keptIndexes.has(index)),
    duplicates: records.filter((_, index) => !keptIndexes.has(index)).map((record) => record.threadId)
  };
}
