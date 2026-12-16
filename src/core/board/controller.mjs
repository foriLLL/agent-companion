import { randomUUID } from "node:crypto";
import {
  assertSessionSource, boardError, normalizeSessionSnapshot, normalizeSessionTrace, DEFAULT_TRACE_TURNS, STALLED_AFTER_MS
} from "./contracts.mjs";
import { createSessionDiscovery } from "./discovery.mjs";
import { dedupeByCanonical, needsHostArchive, orderTasks, pickColor, projectTask, viewSignature } from "./projection.mjs";
import { BoardStore, COLOR_COUNT, GROUP_LIMIT, TRASH_TTL_MS, boardPaths, normalizeName } from "./store.mjs";
import { createBoardWatchHub } from "./watch.mjs";

/**
 * TaskBoardController：任务看板唯一的业务入口。任务卡片（RPC）、CLI（`agent-companion board`）与独立 Skill
 * 都经它读写同一份看板：
 *
 *   任务卡片 ── RPC ─┐
 *                    ├── TaskBoardController ── BoardStore（跨进程事务）+ SessionSource（宿主会话）
 *   CLI / Skill ─────┘
 *
 * 读操作（list / get / sessions / watch / trace）不写盘；耗时的会话查询在锁外完成，锁内只做确定性修改。
 *
 * 视图顺序：同一宿主的视图投影串行执行，开始前分配单调递增的 viewSeq，同一 epoch 内 viewSeq 越大视图越新，
 * 并发的 list() 不会拿到相同的 (epoch, revision, viewSeq)。
 */

export const WATCH_MAX_MS = 25_000;
const SNAPSHOT_CONCURRENCY = 4;
const REF_PATTERN = /^[A-Za-z0-9_.:%-]{1,512}$/;
const MIN_PREFIX = 4;
const SEEN_FUTURE_MS = 60_000;
const MUTATIONS = new Set(["add", "rename", "archive", "unarchive", "remove", "restore", "group", "color", "read", "close", "pin", "reconcile"]);
const RECONCILE_ATTEMPTS = 3;

async function mapLimit(items, limit, run) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index], index);
    }
  }));
  return results;
}

const WATCH_LINGER_MS = 10_000;
// 最早一个进行中任务转为 stalled 的时刻（留一点余量，免得刚好差几毫秒没到期）。
const nextStallAt = (view) => view.tasks.reduce((earliest, task) => (task.status === "running" && Number.isFinite(task.updatedAt)
  ? Math.min(earliest, task.updatedAt + STALLED_AFTER_MS + 1000) : earliest), Number.POSITIVE_INFINITY);
const clamp = (value, min, max) => Math.min(Math.max(Number(value) || 0, min), max);

export function createTaskBoardController({
  hostInfo,
  source,
  dataDir,
  isValidId,
  openThread = null,
  // 可选：宿主给出「打开」的实际落点（例如没有侧栏入口的子 Agent 会话改开父会话）。缺省取数据源的同名可选方法。
  resolveOpenTarget = typeof source?.resolveOpenTarget === "function" ? (id) => source.resolveOpenTarget(id) : null,
  store = new BoardStore({ paths: boardPaths({ dataDir, storageSuffix: hostInfo?.storageSuffix ?? "" }), isValidId }),
  now = Date.now,
  logger = console,
  watchOptions = {},
  discoveryOptions = {}
}) {
  if (!hostInfo?.id) throw new TypeError("TaskBoardController 需要宿主信息");
  assertSessionSource(source, { hostId: hostInfo.id });
  if (typeof isValidId !== "function") throw new TypeError("TaskBoardController 需要会话 id 校验函数");
  const hostId = hostInfo.id;
  const capabilities = hostInfo.capabilities ?? {};
  // 有效能力 = 宿主声明（与目录过滤、卡片授权、CLI 查询同一份矩阵）∧ 数据源确有实现；没有能力信息时一律视为不支持。
  const supportsPlan = capabilities.sessionPlan === true && typeof source.plan === "function";
  const supportsTrace = capabilities.sessionTrace === true && typeof source.trace === "function";
  const supportsDiscovery = capabilities.sessionDiscovery === true && typeof source.listRecentUserSessions === "function";
  // 最后一次可信快照：暂时读不到时沿用并标记 degraded，不让界面闪成「找不到」。
  const trusted = new Map();
  let watchedIds = [];
  const hub = createBoardWatchHub({
    store,
    logger,
    now,
    readSessionsStamp: () => source.fingerprint(watchedIds),
    // 数据源支持订阅时事件驱动（空闲零读取），否则由 hub 轮询变化指纹。
    subscribeSessions: typeof source.subscribe === "function" ? (ids, onDirty) => source.subscribe(ids, onDirty) : null,
    // 页面拿到新视图后马上重新订阅：最后一个等待者离开后监听再保留一会儿，订阅与身份缓存不必反复重建。
    lingerMs: WATCH_LINGER_MS,
    ...watchOptions
  });
  let projectionSeq = 0;
  let projections = Promise.resolve();
  let discovery = null;

  function assertId(value, field = "threadId") {
    if (typeof value !== "string" || !isValidId(value)) throw boardError("INVALID_ID", `${field} 不是合法的会话 id`);
    return value;
  }

  // 计划读取失败（不是「确认没有计划」）：沿用上一次可信快照里的计划，并标记 degraded（PLAN_UNAVAILABLE）。
  const planFailure = (error) => ({ code: typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : "PLAN_UNAVAILABLE", retryable: error?.retryable !== false });

  function withPlanFallback(id, snapshot, planError) {
    if (!planError) return snapshot;
    const last = trusted.get(id);
    return { ...snapshot, plan: last?.plan ?? null, degraded: snapshot.degraded ?? { code: "PLAN_UNAVAILABLE", retryable: planError.retryable !== false } };
  }

  async function snapshotOf(record, titles) {
    const id = record.threadId;
    try {
      const canonical = await source.canonicalId(id);
      let planError = null;
      const [raw, plan, aliases, project] = await Promise.all([
        source.status(id),
        supportsPlan ? Promise.resolve().then(() => source.plan(id)).catch((error) => { planError = planFailure(error); return null; }) : null,
        source.aliases(id),
        // 项目归属以数据源当前的可信值为准（会话可能被移到别的项目），看板里持久化的值只在数据源给不出时兜底。
        Promise.resolve().then(() => source.projectOf?.(id)).catch(() => null)
      ]);
      const snapshot = withPlanFallback(id, normalizeSessionSnapshot({
        threadId: id, aliases, raw, plan,
        title: titles.get(canonical) ?? titles.get(id) ?? null,
        project: typeof project === "string" && project ? { id: project, label: project } : null
      }), planError);
      trusted.set(id, snapshot);
      return { snapshot, canonical };
    } catch (error) {
      const last = trusted.get(id);
      const degraded = { code: error?.code ?? "SOURCE_UNAVAILABLE", retryable: true };
      return {
        snapshot: last ? { ...last, degraded } : normalizeSessionSnapshot({ threadId: id, raw: null, degraded }),
        canonical: id
      };
    }
  }

  async function titlesMap() {
    try { return (await source.titles?.()) ?? new Map(); } catch { return new Map(); }
  }

  // 数据源一次读多个会话（SessionSource v2 readMany）的结果 → 快照；单个会话读不到时沿用最后一次可信快照并标记 degraded。
  // 条目里的 planError 表示「这次计划没读出来」（不是确认没有计划）：沿用上一次的计划并标记 degraded。
  function snapshotFromEntry(record, entry) {
    const id = record.threadId;
    if (!entry || entry.error) {
      const last = trusted.get(id);
      const degraded = { code: entry?.error?.code ?? "SOURCE_UNAVAILABLE", retryable: entry?.error?.retryable !== false };
      return { snapshot: last ? { ...last, degraded } : normalizeSessionSnapshot({ threadId: id, raw: null, degraded }), canonical: id };
    }
    const project = entry.projectId;
    const snapshot = withPlanFallback(id, normalizeSessionSnapshot({
      threadId: id, aliases: entry.aliases ?? [], raw: entry.status, plan: supportsPlan ? entry.plan : null, title: entry.title ?? null,
      project: typeof project === "string" && project ? { id: project, label: project } : null,
      ...(entry.status?.degraded ? { degraded: entry.status.degraded } : {})
    }), supportsPlan && entry.planError ? entry.planError : null);
    trusted.set(id, snapshot);
    return { snapshot, canonical: entry.canonical ?? id };
  }

  async function readSnapshots(records, signal, fresh) {
    if (typeof source.readMany === "function") {
      let many = null;
      try { many = await source.readMany(records.map((record) => record.threadId), { includePlan: supportsPlan, signal, fresh }); }
      catch (error) { if (signal?.aborted) throw error; many = new Map(); }
      return records.map((record) => snapshotFromEntry(record, many.get(record.threadId) ?? { error: { code: "SOURCE_UNAVAILABLE" } }));
    }
    const titles = await titlesMap();
    return mapLimit(records, SNAPSHOT_CONCURRENCY, (record) => snapshotOf(record, titles));
  }

  /** 看板文档 → 视图。archived 为 true 时列看板归档，否则列活跃任务；query 按名字 / 标题 / id 过滤。 */
  async function buildView(document, { archived = false, query = null, signal, viewSeq, captureSessions = false } = {}) {
    const records = document.tasks.filter((task) => (task.archivedAt !== null) === archived);
    if (!archived) {
      watchedIds = records.map((record) => record.threadId);
      hub.setSessionIds(watchedIds);
    }
    // watch 的会话基线：v1 数据源在读快照之前记下指纹；支持 readMany 的数据源复用读取前取得的文件身份
    // （与读到的内容一一对应，不必再 stat 一遍）。之后的任何变化都能被 watch 按这个基线发现。
    const ids = watchedIds;
    const batched = typeof source.readMany === "function";
    const captureStamp = (options) => Promise.resolve().then(() => source.fingerprint(ids, options)).catch(() => undefined);
    let sessionsStamp = captureSessions && !archived && !batched ? await captureStamp() : undefined;
    // 长轮询续订（captureSessions）复用订阅维护的文件身份；显式读取（列表、详情、CLI）重新确认。
    const results = await readSnapshots(records, signal, !captureSessions);
    if (captureSessions && !archived && batched) sessionsStamp = await captureStamp({ reuse: true });
    signal?.throwIfAborted();
    const { kept, duplicates } = dedupeByCanonical(records.map((record, index) => ({ ...record, index })), results.map((result) => result.canonical));
    let tasks = kept.map(({ index, ...record }) => projectTask(record, results[index].snapshot));
    // 需要后台归并：宿主已归档的任务，或同一会话在看板上有重复条目（页面据此调用 reconcile）。
    const reconcilePending = !archived && (duplicates.length > 0 || tasks.some((task) => task.archivePending));
    if (query) {
      const needle = query.toLowerCase();
      tasks = tasks.filter((task) => [task.name, task.suggestedName, task.threadId, task.group].some((value) => value?.toLowerCase().includes(needle)));
    }
    tasks = orderTasks(tasks);
    const activeCount = document.tasks.filter((task) => task.archivedAt === null).length;
    const archivedCount = document.tasks.length - activeCount;
    return {
      view: {
        hostId,
        revision: document.revision,
        epoch: hub.epoch,
        epochAt: hub.epochAt,
        viewSeq,
        archived,
        tasks,
        activeCount,
        archivedCount,
        reconcilePending,
        sig: viewSignature(document.revision, tasks, { archived, archivedCount, query, reconcilePending })
      },
      sessionsStamp
    };
  }

  /**
   * 串行投影：上一个投影结束后才开始下一个，viewSeq 在开始时分配，保证视图的新旧与 viewSeq 一致。
   * withMarks 时同时返回 watch 用的基线（看板文件身份戳、revision、会话指纹），都在读内容之前记下。
   */
  function project({ archived = false, query = null, signal, withMarks = false } = {}) {
    const run = projections.then(async () => {
      signal?.throwIfAborted();
      const viewSeq = ++projectionSeq;
      const boardStamp = withMarks ? await store.stamp() : undefined;
      const document = await store.read();
      const { view, sessionsStamp } = await buildView(document, { archived, query, signal, viewSeq, captureSessions: withMarks });
      return withMarks ? { view, marks: { boardStamp, revision: document.revision, sessionsStamp } } : { view };
    });
    projections = run.catch(() => {});
    return run;
  }

  async function list({ archived = false, query = null, signal } = {}) {
    return (await project({ archived: archived === true, query: query || null, signal })).view;
  }

  /**
   * 解析任务引用：完整 id、别名（客户端临时 id）、唯一前缀，或 query 按名字匹配。多候选报 AMBIGUOUS_TASK（附候选）。
   */
  async function resolve(document, { ref = null, query = null } = {}) {
    const records = document.tasks;
    const candidates = (matches) => matches.map((record) => ({
      threadId: record.threadId, name: record.customName ?? record.suggestedName ?? null, archived: record.archivedAt !== null
    }));
    const pick = (matches, what) => {
      if (matches.length === 1) return matches[0];
      if (matches.length === 0) throw boardError("NOT_FOUND", `看板上没有匹配 ${what} 的任务`);
      throw boardError("AMBIGUOUS_TASK", `${what} 匹配到 ${matches.length} 个任务，请给出更完整的 id`, { candidates: candidates(matches) });
    };
    // 同一会话可能在看板上有重复条目（临时 id 与真实 id）：多个候选先按规范 id 归并，只留先加入的那条，与列表的去重规则一致。
    const collapse = async (matches) => {
      if (matches.length < 2) return matches;
      const canonical = await Promise.all(matches.map((record) => Promise.resolve().then(() => source.canonicalId(record.threadId)).catch(() => record.threadId)));
      return dedupeByCanonical(matches, canonical).kept;
    };
    if (query !== null) {
      if (typeof query !== "string" || !query.trim()) throw boardError("INVALID_ARGUMENT", "query 不能为空");
      const needle = query.trim().toLowerCase();
      const titles = await titlesMap();
      const matches = records.filter((record) => [record.customName, record.suggestedName, titles.get(record.threadId), record.group, record.threadId]
        .some((value) => typeof value === "string" && value.toLowerCase().includes(needle)));
      return pick(await collapse(matches), `「${query}」`);
    }
    if (typeof ref !== "string" || !REF_PATTERN.test(ref) || ref.includes("..")) throw boardError("INVALID_ID", "任务引用不是合法的会话 id 或前缀");
    const exact = records.find((record) => record.threadId === ref);
    if (exact) return exact;
    if (isValidId(ref)) {
      const canonical = await source.canonicalId(ref);
      const aliases = new Set([ref, canonical, ...await source.aliases(canonical)]);
      const matches = records.filter((record) => aliases.has(record.threadId));
      if (matches.length > 0) return pick(await collapse(matches), ref);
    }
    if (ref.length < MIN_PREFIX) throw boardError("NOT_FOUND", `看板上没有 id 为 ${ref} 的任务（前缀至少 ${MIN_PREFIX} 个字符）`);
    return pick(await collapse(records.filter((record) => record.threadId.startsWith(ref))), ref);
  }

  async function get(ref, { query = null, trace: withTrace = false, signal } = {}) {
    const document = await store.read();
    const record = await resolve(document, { ref, query });
    const titles = await titlesMap();
    const { snapshot } = await snapshotOf(record, titles);
    signal?.throwIfAborted();
    return {
      hostId,
      revision: document.revision,
      task: projectTask(record, snapshot),
      ...(withTrace ? { trace: supportsTrace ? await readTrace(record.threadId) : null } : {})
    };
  }

  /** 任意一个宿主会话的快照（不要求在看板上，只读）。 */
  async function session(ref) {
    const id = await source.canonicalId(assertId(ref));
    const { snapshot } = await snapshotOf({ threadId: id, projectId: null }, await titlesMap());
    return { hostId, session: { ...snapshot, threadId: id } };
  }

  // 控制面列会话最多翻这么多页（每页 500），防止异常数据源无限分页。
  const SESSION_PAGE_SIZE = 500;
  const SESSION_PAGE_LIMIT = 40;

  /**
   * 数据源里符合「用户会话」资格的会话：支持分页 list()（SessionSource v2）时只用它——与自动发现同一套资格判断，
   * 不含子 Agent、旁聊、工作流步骤、宿主已归档的会话；老数据源没有 list() 时才退回 titles()。
   */
  async function eligibleSessions(signal) {
    if (typeof source.list !== "function") return [...(await titlesMap())].map(([threadId, title]) => ({ threadId, title }));
    const sessions = [];
    let cursor = null;
    for (let page = 0; page < SESSION_PAGE_LIMIT; page += 1) {
      signal?.throwIfAborted();
      const result = await source.list({ cursor, limit: SESSION_PAGE_SIZE, archived: false, signal });
      for (const entry of Array.isArray(result?.sessions) ? result.sessions : []) {
        if (typeof entry?.threadId !== "string" || entry.archived === true) continue;
        sessions.push({ threadId: entry.threadId, title: typeof entry.title === "string" ? entry.title : null });
      }
      cursor = typeof result?.nextCursor === "string" ? result.nextCursor : null;
      if (cursor === null) break;
    }
    return sessions;
  }

  /** 宿主里的会话（带看板归属），供 Agent 选择要加入看板的会话。 */
  async function sessions({ query = null, limit = 50, signal } = {}) {
    const [listed, document] = await Promise.all([eligibleSessions(signal), store.read()]);
    signal?.throwIfAborted();
    const onBoard = new Map(document.tasks.map((task) => [task.threadId, task]));
    const needle = typeof query === "string" && query.trim() ? query.trim().toLowerCase() : null;
    const seen = new Set();
    const entries = listed.filter(({ threadId }) => !seen.has(threadId) && seen.add(threadId)).map(({ threadId, title }) => ({
      threadId, title, onBoard: onBoard.has(threadId), archived: onBoard.get(threadId)?.archivedAt != null
    })).filter((entry) => !needle || entry.title?.toLowerCase().includes(needle) || entry.threadId.toLowerCase().includes(needle));
    return { hostId, total: entries.length, sessions: entries.slice(0, clamp(limit, 1, 500)) };
  }

  /**
   * 实时刷新：内容与 since 不同就立即返回；否则挂起到看板文件或会话记录变化，最多 waitMs。
   * 等待时带上本次视图读取前记下的基线，监听建立后立即复核，读视图与开始监听之间的变化不会漏掉。
   */
  async function watch({ since = null, waitMs = 20_000, signal } = {}) {
    if (since !== null && typeof since !== "string") throw boardError("INVALID_ARGUMENT", "since 无效");
    const deadline = now() + clamp(waitMs, 0, WATCH_MAX_MS);
    let { view, marks } = await project({ signal, withMarks: true });
    while (view.sig === since && now() < deadline) {
      // 进行中的任务长时间没有写入会转为 stalled：这种变化没有任何文件事件，按最早的到期时间唤醒重算。
      const wake = Math.min(deadline, nextStallAt(view));
      const { changed } = await hub.wait({ waitMs: wake - now(), signal, baseline: marks });
      if (!changed && wake >= deadline) break;
      ({ view, marks } = await project({ signal, withMarks: true }));
    }
    signal?.throwIfAborted();
    return view;
  }

  async function readTrace(id, maxTurns = DEFAULT_TRACE_TURNS) {
    let planFailed = false;
    const [raw, plan] = await Promise.all([
      source.trace(id),
      supportsPlan ? Promise.resolve().then(() => source.plan(id)).catch(() => { planFailed = true; return null; }) : null
    ]);
    // 计划这次没读出来：沿用看板上最近一次可信的计划，不让 Trace 的计划区闪空。
    return normalizeSessionTrace(raw, { threadId: id, plan: planFailed ? (trusted.get(id)?.plan ?? null) : plan, maxTurns });
  }

  /** 单个会话的 Trace（长轮询）：since 与当前签名不同立即返回，否则等会话记录变化或超时。读 Trace 前记下会话戳作为等待基线。 */
  async function trace(ref, { since = null, waitMs = 0, maxTurns = DEFAULT_TRACE_TURNS, signal } = {}) {
    if (!supportsTrace) throw boardError("UNSUPPORTED", "当前宿主不提供会话 Trace");
    const id = assertId(ref);
    if (since !== null && typeof since !== "string") throw boardError("INVALID_ARGUMENT", "since 无效");
    const turns = clamp(maxTurns, 1, 50);
    const deadline = now() + clamp(waitMs, 0, WATCH_MAX_MS);
    const readStamp = () => source.stamp(id);
    let stamp = await Promise.resolve().then(readStamp).catch(() => undefined);
    let current = await readTrace(id, turns);
    while (current.sig === since && now() < deadline) {
      const changed = await hub.waitStamp(`trace:${id}`, readStamp, { waitMs: deadline - now(), signal, baseline: stamp });
      if (!changed) break;
      stamp = await Promise.resolve().then(readStamp).catch(() => undefined);
      current = await readTrace(id, turns);
    }
    signal?.throwIfAborted();
    return { ...current, now: now() };
  }

  // ---- 写操作：锁外解析与查询，锁内只做确定性修改 ----

  async function prepare(command, document) {
    const { type } = command;
    if (type === "add") {
      const raw = assertId(command.threadId);
      const id = await source.canonicalId(raw);
      const aliases = [...new Set([raw, id, ...await source.aliases(id)])];
      const projectId = typeof command.projectId === "string" && command.projectId.length <= 1024 ? command.projectId
        : await Promise.resolve(source.projectOf?.(id)).catch(() => null) ?? null;
      return { id, aliases, projectId, title: normalizeName(command.title), auto: command.auto === true, key: typeof command.key === "string" ? command.key : null };
    }
    if (type === "restore") {
      if (typeof command.token !== "string" || !/^[A-Za-z0-9_-]{6,64}$/.test(command.token)) throw boardError("INVALID_ARGUMENT", "撤销令牌无效");
      return { token: command.token };
    }
    if (type === "reconcile") {
      // 归档策略：宿主已归档、看板未归档且用户没要求保留的任务移进看板归档；同一会话的重复条目只留先加入的那条。
      const active = document.tasks.filter((task) => task.archivedAt === null);
      const titles = await titlesMap();
      const results = await mapLimit(active, SNAPSHOT_CONCURRENCY, (record) => snapshotOf(record, titles));
      const archive = active.filter((record, index) => needsHostArchive(record, results[index].snapshot)).map((record) => record.threadId);
      const { duplicates } = dedupeByCanonical(active, results.map((result) => result.canonical));
      return { archive, duplicates };
    }
    const record = await resolve(document, { ref: command.threadId ?? command.ref ?? null, query: command.query ?? null });
    const prepared = { id: record.threadId };
    if (type === "rename") {
      if (command.name !== null && typeof command.name !== "string") throw boardError("INVALID_ARGUMENT", "名字无效");
      prepared.name = normalizeName(command.name);
    } else if (type === "group") {
      if (command.group !== null && typeof command.group !== "string") throw boardError("INVALID_ARGUMENT", "分组无效");
      prepared.group = normalizeName(command.group, GROUP_LIMIT);
    } else if (type === "color") {
      if (!Number.isInteger(command.color) || command.color < 0 || command.color >= COLOR_COUNT) throw boardError("INVALID_ARGUMENT", `颜色必须是 0–${COLOR_COUNT - 1}`);
      prepared.color = command.color;
    } else if (type === "pin") {
      prepared.pinned = command.pinned !== false;
    } else if (type === "read" || type === "close") {
      if (command.at !== undefined) {
        if (!Number.isSafeInteger(command.at) || command.at <= 0 || command.at > now() + SEEN_FUTURE_MS) throw boardError("INVALID_ARGUMENT", "已读时间无效");
        prepared.at = command.at;
      } else {
        // 已读水位推到最近已观察到的回合；不代替任何审批。
        const { snapshot } = await snapshotOf(record, new Map());
        prepared.at = Math.max(snapshot.turnAt ?? 0, record.seenAt) || now();
      }
    }
    return prepared;
  }

  function findRecord(draft, id) {
    const record = draft.tasks.find((task) => task.threadId === id);
    if (!record) throw boardError("NOT_FOUND", "任务已不在看板上");
    return record;
  }

  function apply(draft, type, prepared) {
    const at = now();
    const change = (value) => ({ changed: true, value });
    const same = (value) => ({ changed: false, value });
    switch (type) {
      case "add": {
        const aliasSet = new Set(prepared.aliases);
        const existing = draft.tasks.find((task) => aliasSet.has(task.threadId));
        if (prepared.auto && draft.suppressed.some((entry) => aliasSet.has(entry.threadId) || (prepared.key && entry.key === prepared.key))) {
          return same({ threadId: prepared.id, skipped: "suppressed" });
        }
        if (existing) {
          if (existing.archivedAt !== null && !prepared.auto) {
            existing.archivedAt = null;
            existing.keepArchived = true;
            return change({ threadId: existing.threadId, unarchived: true });
          }
          return same({ threadId: existing.threadId });
        }
        draft.suppressed = draft.suppressed.filter((entry) => !aliasSet.has(entry.threadId));
        draft.tasks.unshift({
          threadId: prepared.id, customName: null, suggestedName: prepared.title, projectId: prepared.projectId,
          group: null, color: pickColor(draft.tasks), pinned: false, addedAt: at, seenAt: at, archivedAt: null
        });
        return change({ threadId: prepared.id, added: true });
      }
      case "rename": {
        const record = findRecord(draft, prepared.id);
        if (record.customName === prepared.name) return same({ threadId: record.threadId });
        record.customName = prepared.name;
        return change({ threadId: record.threadId });
      }
      case "group": {
        const record = findRecord(draft, prepared.id);
        if (record.group === prepared.group) return same({ threadId: record.threadId });
        record.group = prepared.group;
        return change({ threadId: record.threadId });
      }
      case "color": {
        const record = findRecord(draft, prepared.id);
        if (record.color === prepared.color) return same({ threadId: record.threadId });
        record.color = prepared.color;
        return change({ threadId: record.threadId });
      }
      case "pin": {
        const record = findRecord(draft, prepared.id);
        if (record.pinned === prepared.pinned) return same({ threadId: record.threadId });
        record.pinned = prepared.pinned;
        return change({ threadId: record.threadId });
      }
      case "archive": {
        const record = findRecord(draft, prepared.id);
        if (record.archivedAt !== null) return same({ threadId: record.threadId });
        record.archivedAt = at;
        return change({ threadId: record.threadId });
      }
      case "unarchive": {
        const record = findRecord(draft, prepared.id);
        if (record.archivedAt === null) return same({ threadId: record.threadId });
        record.archivedAt = null;
        // 用户明确要它回到看板：宿主那边仍归档着也不再自动归档。
        record.keepArchived = true;
        return change({ threadId: record.threadId });
      }
      case "read":
      case "close": {
        const record = findRecord(draft, prepared.id);
        let changed = false;
        if (prepared.at > record.seenAt) { record.seenAt = prepared.at; changed = true; }
        if (type === "close" && record.archivedAt === null) { record.archivedAt = at; changed = true; }
        return { changed, value: { threadId: record.threadId, seenAt: record.seenAt } };
      }
      case "remove": {
        const index = draft.tasks.findIndex((task) => task.threadId === prepared.id);
        if (index < 0) throw boardError("NOT_FOUND", "任务已不在看板上");
        const [task] = draft.tasks.splice(index, 1);
        const token = randomUUID().replaceAll("-", "").slice(0, 16);
        draft.trash.push({ token, task, index, removedAt: at });
        // 手动移除留下 suppression：自动发现不会再把它加回来。
        draft.suppressed = [...draft.suppressed.filter((entry) => entry.threadId !== task.threadId), { threadId: task.threadId, at }];
        return change({ threadId: task.threadId, removed: { task, index, token } });
      }
      case "restore": {
        // 查找时直接校验有效期：过期的撤销记录即使还没被后续写入清扫，也不能再放回。
        const entry = draft.trash.find((item) => item.token === prepared.token && at - item.removedAt < TRASH_TTL_MS);
        if (!entry) throw boardError("NOT_FOUND", "撤销记录不存在或已过期");
        draft.trash = draft.trash.filter((item) => item !== entry);
        if (draft.tasks.some((task) => task.threadId === entry.task.threadId)) return change({ threadId: entry.task.threadId, restored: false });
        draft.tasks.splice(Math.min(entry.index, draft.tasks.length), 0, entry.task);
        draft.suppressed = draft.suppressed.filter((item) => item.threadId !== entry.task.threadId);
        return change({ threadId: entry.task.threadId, restored: true });
      }
      case "reconcile": {
        const archived = [];
        for (const id of prepared.archive) {
          const record = draft.tasks.find((task) => task.threadId === id);
          if (record && record.archivedAt === null && record.keepArchived !== true) { record.archivedAt = at; archived.push(id); }
        }
        const drop = new Set(prepared.duplicates);
        const removed = draft.tasks.filter((task) => drop.has(task.threadId)).map((task) => task.threadId);
        draft.tasks = draft.tasks.filter((task) => !drop.has(task.threadId));
        return { changed: archived.length > 0 || removed.length > 0, value: { archived, removed } };
      }
      default:
        throw boardError("UNSUPPORTED", `未知的看板操作 ${type}`);
    }
  }

  /**
   * 执行一次看板修改；ifRevision 给出时乐观并发校验。返回 { revision, changed, ...操作结果 }。
   * reconcile（宿主归档与重复条目归并）的提交始终绑定准备阶段读到的 revision：期间看板被改过就按新内容重新计算，
   * 绝不按旧快照删除并发修改后的任务。调用方显式给了 ifRevision 时，先确认它就是准备阶段的 revision
   * （不一致直接 REVISION_CONFLICT，不会出现「按 r5 准备、按 r6 提交」），冲突照常报出、不自动重试。
   */
  async function mutate(command, { ifRevision } = {}) {
    if (!command || !MUTATIONS.has(command.type)) throw boardError("UNSUPPORTED", `未知的看板操作 ${command?.type}`);
    if (ifRevision !== undefined && (!Number.isSafeInteger(ifRevision) || ifRevision < 0)) throw boardError("INVALID_ARGUMENT", "ifRevision 必须是非负整数");
    for (let attempt = 1; ; attempt += 1) {
      const document = await store.read();
      if (command.type === "reconcile" && ifRevision !== undefined && document.revision !== ifRevision) {
        throw boardError("REVISION_CONFLICT", `看板已更新到 revision ${document.revision}，请重新读取后再修改`, {
          revision: document.revision, expected: ifRevision
        });
      }
      const prepared = await prepare(command, document);
      const pinned = command.type === "reconcile" ? document.revision : ifRevision;
      let result;
      try {
        result = await store.transact((draft) => apply(draft, command.type, prepared), { ifRevision: pinned });
      } catch (error) {
        if (error?.code === "REVISION_CONFLICT" && command.type === "reconcile" && ifRevision === undefined && attempt < RECONCILE_ATTEMPTS) continue;
        throw error;
      }
      if (result.changed) hub.bump(command.type);
      return { hostId, revision: result.board.revision, changed: result.changed, ...(result.value ?? {}) };
    }
  }

  /**
   * 「打开」的实际落点（只读、无副作用）：`{ threadId, aliases, fallback }`。宿主没有改道（或没有提供 resolveOpenTarget、
   * 查询失败、给出的落点不合法）时 threadId 就是原会话、fallback 为 null，照原样打开；改道时 fallback 记下
   * `{ from, reason }`，由界面提示用户实际打开的是哪个会话。
   */
  async function resolveOpen(ref) {
    const id = assertId(ref);
    const canonical = await source.canonicalId(id);
    let target = null;
    if (typeof resolveOpenTarget === "function") {
      try { target = await resolveOpenTarget(canonical); }
      catch (error) {
        logger.warn?.(`[agent-companion] 解析会话打开落点失败，照原会话打开：${error?.message ?? error}`);
        target = null;
      }
    }
    const redirected = typeof target?.threadId === "string" && target.threadId !== canonical && isValidId(target.threadId)
      ? target.threadId : null;
    if (!redirected) return { threadId: canonical, aliases: await source.aliases(canonical), fallback: null };
    const reason = typeof target.reason === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(target.reason) ? target.reason : "redirect";
    return { threadId: redirected, aliases: await source.aliases(redirected), fallback: { from: canonical, reason } };
  }

  async function open(ref) {
    if (typeof openThread !== "function") throw boardError("UNSUPPORTED", `当前宿主不支持从看板打开会话`);
    const { threadId, fallback } = await resolveOpen(ref);
    await openThread(threadId);
    return fallback ? { opened: true, threadId, fallback } : { opened: true };
  }

  const supports = Object.freeze({
    plan: supportsPlan, trace: supportsTrace, discovery: supportsDiscovery, open: typeof openThread === "function",
    openFallback: typeof resolveOpenTarget === "function"
  });
  // 只读视图：Card Action 的读动作只拿到它（没有 mutate / visit / open / 新会话发现等任何写入或副作用方法）。
  const readOnly = Object.freeze({ hostId, hostInfo, supports, list, get, session, sessions, watch, trace, recent: () => store.readRecent() });

  return Object.freeze({
    hostId,
    hostInfo,
    paths: store.paths,
    supports,
    readOnly,
    list,
    get,
    session,
    sessions,
    watch,
    trace,
    mutate,
    open,
    resolveOpen,
    recent: () => store.readRecent(),
    visit: (id) => store.visit(assertId(id)),
    /** 新会话自动加入：开启后首轮只取基线，之后新开的用户会话加入看板（尊重手动移除留下的 suppression）。 */
    startDiscovery() {
      if (!supportsDiscovery) return Promise.resolve();
      discovery ??= createSessionDiscovery({
        listRecentUserSessions: (options) => source.listRecentUserSessions(options),
        isValidId,
        logger,
        ...discoveryOptions,
        onSession: async ({ threadId, key }) => {
          try { await mutate({ type: "add", threadId, auto: true, key }); }
          catch (error) {
            if (error?.code !== "TASK_BOARD_FULL") throw error;
            logger.warn?.(`[agent-companion] 看板已满，新会话没有自动加入`);
          }
        }
      });
      return discovery.start();
    },
    stopDiscovery() { discovery?.stop(); },
    get discovery() { return discovery; },
    dispose() {
      discovery?.stop();
      hub.dispose();
    }
  });
}
