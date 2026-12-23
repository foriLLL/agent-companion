// 看板分组视图的纯逻辑：把已经排好序的任务切成若干节，不碰 DOM，也不改组内顺序。
//
// 规则只有两条，看板上有没有任务设了 group 决定用哪一条，不会混用：
// - group：任一任务设了分组 → 按分组名分节，没设的归「未分组」，永远在最后；
// - status：所有任务都没设分组 → 按运行状态分节（待处理 / 进行中 / 空闲 / 已停止 / 其他）。

// 约定俗成的分组名（中英文）排在自定义分组前面：需要人处理 → 进行中 → 等待中。
const GROUP_TIERS = [
  ["待我处理", "待处理", "需要处理", "需要我处理", "待我确认", "待确认", "待回复", "待审批", "needs me", "needs attention", "needs action", "attention", "action required", "to review"],
  ["进行中", "处理中", "运行中", "in progress", "running", "doing", "active"],
  ["等待中", "等待", "阻塞", "阻塞中", "waiting", "blocked", "on hold", "pending"]
];
const CUSTOM_TIER = GROUP_TIERS.length;
const TIER_OF = new Map(GROUP_TIERS.flatMap((names, tier) => names.map((name) => [name, tier])));
const groupTier = (name) => TIER_OF.get(name.normalize("NFKC").toLowerCase().replace(/[\s_-]+/g, " ").trim()) ?? CUSTOM_TIER;

const STATUS_SECTIONS = [
  { id: "human", zh: "待处理", en: "Needs you", statuses: ["asking", "interrupted", "stalled"] },
  { id: "running", zh: "进行中", en: "Running", statuses: ["running"] },
  { id: "idle", zh: "空闲", en: "Idle", statuses: ["idle"] },
  { id: "stopped", zh: "已停止", en: "Stopped", statuses: ["stopped"] },
  // 已归档、找不到记录，以及以后新增而这里还不认识的状态。
  { id: "other", zh: "其他", en: "Other", statuses: [] }
];
const STATUS_SECTION_OF = new Map(STATUS_SECTIONS.flatMap(({ id, statuses }) => statuses.map((status) => [status, id])));

// 按首次出现的顺序归类（不用 Map.groupBy：Paseo 移动端的旧 WebView 没有）。
function bucketBy(tasks, keyOf) {
  const buckets = new Map();
  for (const task of tasks) {
    const key = keyOf(task);
    if (buckets.has(key)) buckets.get(key).push(task);
    else buckets.set(key, [task]);
  }
  return buckets;
}
const groupName = (task) => (typeof task.group === "string" ? task.group.trim() : "");

export function groupingMode(tasks) {
  return tasks.some((task) => groupName(task)) ? "group" : "status";
}

/**
 * 把任务分节。ordered 是看板显示顺序，组内原样保留；rankOf 给出任务的紧急档位（越小越急）。
 * key 带类型前缀：名叫「未分组」的自定义分组不会和真正没设分组的那一节共用折叠状态。
 * 自定义分组之间：组内最急的在前 → 有置顶的在前 → 按看板顺序最先出现的在前。
 */
export function groupTasks(ordered, { rankOf = () => 0, locale = "zh-CN" } = {}) {
  const en = locale === "en";
  if (groupingMode(ordered) === "status") {
    const buckets = bucketBy(ordered, (task) => STATUS_SECTION_OF.get(task.status) ?? "other");
    return STATUS_SECTIONS.filter(({ id }) => buckets.has(id))
      .map(({ id, zh, en: label }) => ({ key: `status:${id}`, label: en ? label : zh, tasks: buckets.get(id) }));
  }
  return [...bucketBy(ordered, groupName)].map(([name, tasks], index) => ({
    key: name ? `group:${name}` : "ungrouped",
    label: name || (en ? "Ungrouped" : "未分组"),
    tasks,
    order: [name ? groupTier(name) : CUSTOM_TIER + 1, Math.min(...tasks.map(rankOf)), tasks.some((task) => task.pinned) ? 0 : 1, index]
  })).sort((a, b) => {
    const at = a.order.findIndex((value, i) => value !== b.order[i]);
    return at < 0 ? 0 : a.order[at] - b.order[at];
  }).map(({ key, label, tasks }) => ({ key, label, tasks }));
}

// 存档：是否按组显示，以及收起了哪些组。暂时没有任务的组也记着，任务回来时仍是收起的；只留最近的若干个。
export const DEFAULT_GROUP_VIEW = Object.freeze({ grouped: false, collapsed: Object.freeze([]) });
const MAX_COLLAPSED = 100;

export function isGroupView(value) {
  return typeof value?.grouped === "boolean" && Array.isArray(value.collapsed) && value.collapsed.every((key) => typeof key === "string");
}

export function toggleCollapsed(collapsed, key) {
  return collapsed.includes(key) ? collapsed.filter((item) => item !== key) : [...collapsed, key].slice(-MAX_COLLAPSED);
}
