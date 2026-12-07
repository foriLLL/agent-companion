import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import {
  type AgentRef,
  type PluginHostNavigationActions,
  useAgent,
  useAgents,
  usePaseo,
  useSettings,
  useTranslation,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { Icon, Loading, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { companionSettings, DEFAULT_SETTINGS } from "../shared/contracts.ts";
import { CompanionSection, CountBadge, SectionIconButton, type Theme } from "./companion-section.tsx";
import {
  type BoardTask,
  boardDisplayTasks,
  boardOrderKey,
  boardTaskRank,
  boardTasks,
  createPaseoTaskSource,
  isOnBoard,
  type PaseoTaskSource,
  projectBasename,
  type RawAgent,
  TASK_COLORS,
  type TaskSourceClient,
  taskStatus,
} from "./drawer-tasks.ts";
import { messages } from "./i18n.ts";
import { compareTasks, HANDLED_KEY, isPendingAgent, nextInRotation, PIN_KEY } from "./tasks-model.ts";
import { TaskStripe } from "./tasks-view.tsx";

// 伴侣侧栏「下一个待处理」上次跳到的 Agent（ref.key），在多个待处理之间轮转。只活在本次客户端会话里。
let lastJumpedKey: string | null = null;

export interface TasksSectionProps {
  theme: Theme;
  hostId: string;
  navigation?: PluginHostNavigationActions;
  open: boolean;
  onToggle(): void;
}

interface BoardViewState {
  readonly tasks: readonly BoardTask[];
  readonly loading: boolean;
  readonly error: boolean;
}

type SetMetadataFn = (agentId: string, patch: Record<string, string | null>) => void;

/**
 * 点任务行：只切左边的对话，不带 focusHost——它会清掉用户在侧栏里设的项目 / 标签筛选。
 * 「下一个待处理」是命令式跳转，与「跳到下一个待处理」命令一致带 focusHost，确保目标在侧栏里可见。
 */
function openAgent(navigation: PluginHostNavigationActions, hostId: string, agentId: string, focusHost = false): void {
  navigation.openAgent(focusHost ? { agentId, serverId: hostId, focusHost: true } : { agentId, serverId: hostId });
}

/** 兜底路径（宿主没有 paseo.agents.list 时）把 useAgents 的快照转成与桌面端一致的 RawAgent 形状。 */
function snapshotToRaw(agent: PluginAgentSnapshot): RawAgent {
  return {
    id: agent.id,
    title: agent.title,
    status: agent.status,
    requiresAttention: agent.requiresAttention,
    attentionReason: agent.attentionReason,
    background: agent.background,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    lastUserMessageAt: agent.createdAt,
    metadata: agent.metadata,
    cwd: agent.cwd,
    workspaceId: agent.workspaceId,
    model: agent.model,
    parentAgentId: agent.parentAgentId,
    labels: agent.labels,
    backgroundWork: agent.backgroundWork,
  };
}

function compareBoardSnapshots(left: PluginAgentSnapshot, right: PluginAgentSnapshot): number {
  const leftRaw = snapshotToRaw(left);
  const rightRaw = snapshotToRaw(right);
  const rank = boardTaskRank(taskStatus(leftRaw)) - boardTaskRank(taskStatus(rightRaw));
  if (rank !== 0) return rank;
  const leftPinned = typeof left.metadata[PIN_KEY] === "string" ? Date.parse(left.metadata[PIN_KEY]) : Number.NaN;
  const rightPinned = typeof right.metadata[PIN_KEY] === "string" ? Date.parse(right.metadata[PIN_KEY]) : Number.NaN;
  const pinned = Number(Number.isFinite(rightPinned)) - Number(Number.isFinite(leftPinned));
  if (pinned !== 0) return pinned;
  if (Number.isFinite(leftPinned) && Number.isFinite(rightPinned) && rightPinned !== leftPinned) return rightPinned - leftPinned;
  const order = boardOrderKey(rightRaw) - boardOrderKey(leftRaw);
  if (order !== 0) return order;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * 伴侣侧栏的「任务」卡片（手机原生端）：直接复用桌面端全局抽屉的同一套任务看板数据模型
 * （drawer-tasks.ts：tasksAutoAdd、自定义改名、颜色、置顶、移出与稳定排序），两端看到的列表完全一致。
 */
export function TasksSection({ theme, hostId, navigation, open, onToggle }: TasksSectionProps) {
  const { t, locale } = useTranslation(messages);
  const settings = useSettings(companionSettings);
  const autoAdd = settings.status === "ready" ? settings.values.tasksAutoAdd : DEFAULT_SETTINGS.tasksAutoAdd;
  const hosts = useMemo(() => [hostId], [hostId]);
  const pending = useAgents({ hosts, where: isPendingAgent, orderBy: compareTasks });
  const title = t("plugin.tasks");

  const jumpNext = () => {
    if (!navigation) return;
    const target = nextInRotation(pending, lastJumpedKey, (ref) => ref.key);
    if (!target) return;
    lastJumpedKey = target.key;
    openAgent(navigation, target.hostId, target.id, true);
  };

  return (
    <CompanionSection
      id="tasks"
      title={title}
      icon="ListTodo"
      theme={theme}
      open={open}
      toggleLabel={t(open ? "companion.collapse" : "companion.expand", { card: title })}
      onToggle={onToggle}
      badge={<CountBadge count={pending.length} theme={theme} />}
      accessory={
        navigation && pending.length > 0 ? (
          <SectionIconButton icon="CircleArrowRight" label={t("tasks.nextShort")} theme={theme} onPress={jumpNext} />
        ) : null
      }
    >
      {open ? <BoardTasksBody theme={theme} hostId={hostId} hosts={hosts} autoAdd={autoAdd} locale={locale} navigation={navigation} /> : null}
    </CompanionSection>
  );
}

interface BoardBodyProps {
  theme: Theme;
  hostId: string;
  hosts: readonly string[];
  autoAdd: boolean;
  locale: string;
  navigation?: PluginHostNavigationActions;
}

function BoardTasksBody(props: BoardBodyProps) {
  const paseo = usePaseo();
  const agentsApi = paseo?.agents as { list?: unknown; subscribe?: unknown } | undefined;
  const hasLiveList = typeof agentsApi?.list === "function" && typeof agentsApi?.subscribe === "function";
  if (hasLiveList) return <LiveBoardList {...props} />;
  return <FallbackBoardList {...props} />;
}

/** 正式路径：与桌面抽屉共用 createPaseoTaskSource，读同一份 RawAgent（含 lastUserMessageAt / attentionTimestamp / metadata）。 */
function LiveBoardList({ theme, hostId, autoAdd, locale, navigation }: BoardBodyProps) {
  const { t } = useTranslation(messages);
  const paseo = usePaseo();
  const toast = useToast();
  const [state, setState] = useState({ tasks: [], loading: true, error: false } as BoardViewState);
  const sourceRef = useRef(null as PaseoTaskSource | null);
  const autoAddRef = useRef(autoAdd);
  autoAddRef.current = autoAdd;

  useEffect(() => {
    let cancelled = false;
    setState({ tasks: [], loading: true, error: false });
    const source = createPaseoTaskSource(
      { paseo: paseo as unknown as TaskSourceClient["paseo"] },
      { locale, autoAdd: autoAddRef.current, currentPollMs: 0 },
    );
    sourceRef.current = source;
    const sync = () => {
      if (cancelled) return;
      setState({ tasks: boardDisplayTasks(source.board().tasks), loading: false, error: false });
    };
    const unsubscribe = source.subscribeBoard(sync);
    source
      .rpc("list")
      .then(sync, () => {
        if (cancelled) return;
        setState((current) => (current.tasks.length > 0 ? { ...current, loading: false } : { tasks: [], loading: false, error: true }));
      });
    return () => {
      cancelled = true;
      unsubscribe();
      source.dispose();
      if (sourceRef.current === source) sourceRef.current = null;
    };
  }, [paseo, locale]);

  useEffect(() => {
    sourceRef.current?.setAutoAdd(autoAdd);
  }, [autoAdd]);

  const onRemove = useCallback(
    (task: BoardTask) => {
      sourceRef.current
        ?.rpc("remove", { threadId: task.threadId })
        .catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)));
    },
    [toast],
  );

  const onTogglePin = useCallback(
    (task: BoardTask) => {
      sourceRef.current
        ?.rpc("pin", { threadId: task.threadId, pinned: !task.pinned })
        .catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)));
    },
    [toast],
  );

  const muted = theme.colors.foregroundMuted;
  if (state.loading) {
    return (
      <View style={{ padding: 12 }}>
        <Loading />
      </View>
    );
  }
  if (state.error && state.tasks.length === 0) {
    return <Text style={{ color: muted, fontSize: 12, padding: 12, textAlign: "center" }}>{t("tasks.loadFailed")}</Text>;
  }
  if (state.tasks.length === 0) {
    return <Text style={{ color: muted, fontSize: 12, padding: 12, textAlign: "center" }}>{t("tasks.empty")}</Text>;
  }
  return (
    <View testID="tasks-board-list" style={{ paddingTop: 2, paddingBottom: 8, gap: 2 }}>
      {state.tasks.map((task) => (
        <BoardTaskRow
          key={task.threadId}
          task={task}
          theme={theme}
          onOpen={navigation ? () => openAgent(navigation, hostId, task.threadId) : undefined}
          onRemove={() => onRemove(task)}
          onTogglePin={() => onTogglePin(task)}
        />
      ))}
    </View>
  );
}

/** 兜底路径：仅当宿主客户端未暴露 paseo.agents.list 时退回 useAgents，仍按同一套 boardTasks 规则过滤与排序。 */
function FallbackBoardList({ theme, hostId, hosts, autoAdd, locale, navigation }: BoardBodyProps) {
  const { t } = useTranslation(messages);
  const paseo = usePaseo();
  const toast = useToast();
  const where = useCallback((agent: PluginAgentSnapshot) => isOnBoard(snapshotToRaw(agent), autoAdd), [autoAdd]);
  const refs = useAgents({ hosts, where, orderBy: compareBoardSnapshots });

  const setMetadata: SetMetadataFn = useCallback(
    (agentId, patch) => {
      paseo.agents
        .ref(agentId)
        .setMetadata(patch)
        .catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)));
    },
    [paseo, toast],
  );

  if (refs.length === 0) {
    return <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, padding: 12, textAlign: "center" }}>{t("tasks.empty")}</Text>;
  }
  return (
    <View testID="tasks-board-list" style={{ paddingTop: 2, paddingBottom: 8, gap: 2 }}>
      {refs.map((ref) => (
        <FallbackBoardRow
          key={ref.key}
          agentRef={ref}
          hostId={hostId}
          autoAdd={autoAdd}
          locale={locale}
          theme={theme}
          navigation={navigation}
          setMetadata={setMetadata}
        />
      ))}
    </View>
  );
}

function FallbackBoardRow({
  agentRef,
  hostId,
  autoAdd,
  locale,
  theme,
  navigation,
  setMetadata,
}: {
  agentRef: AgentRef;
  hostId: string;
  autoAdd: boolean;
  locale: string;
  theme: Theme;
  navigation?: PluginHostNavigationActions;
  setMetadata: SetMetadataFn;
}) {
  const agent = useAgent(agentRef);
  if (!agent) return null;
  const task = boardTasks([snapshotToRaw(agent)], locale, autoAdd)[0];
  if (!task) return null;
  return (
    <BoardTaskRow
      task={task}
      theme={theme}
      onOpen={navigation ? () => openAgent(navigation, hostId, task.threadId) : undefined}
      onRemove={() => setMetadata(task.threadId, { [HANDLED_KEY]: new Date().toISOString() })}
      onTogglePin={() => setMetadata(task.threadId, { [PIN_KEY]: task.pinned ? null : new Date().toISOString() })}
    />
  );
}

type StatusKind = "asking" | "interrupted" | "running" | "unread";
type StatusLabelKey = "badge.permission" | "badge.failed" | "tasks.running" | "tasks.unread";

function statusMeta(task: BoardTask, theme: Theme): { kind: StatusKind; labelKey: StatusLabelKey; color: string } | null {
  if (task.status === "asking") return { kind: "asking", labelKey: "badge.permission", color: theme.colors.statusWarning };
  if (task.status === "interrupted") return { kind: "interrupted", labelKey: "badge.failed", color: theme.colors.statusDanger };
  if (task.status === "running") return { kind: "running", labelKey: "tasks.running", color: theme.colors.accent };
  if (task.status === "idle" && task.unread) return { kind: "unread", labelKey: "tasks.unread", color: theme.colors.statusSuccess };
  return null;
}

/** 看板任务行：与桌面端抽屉一致——左侧 3px 彩色竖条、自定义改名优先、工作区/摘要副标题、行内状态与移出/置顶按钮。 */
function BoardTaskRow({
  task,
  theme,
  onOpen,
  onRemove,
  onTogglePin,
}: {
  task: BoardTask;
  theme: Theme;
  onOpen?: () => void;
  onRemove(): void;
  onTogglePin(): void;
}) {
  const { t } = useTranslation(messages);
  const workspaceName = useWorkspace(task.workspaceId ?? "", (workspace) => workspace.title ?? workspace.name);
  const title = task.customName || task.name || t("tasks.untitled");
  const subtitle = task.summary || task.activity || workspaceName || projectBasename(task.projectId);
  const status = statusMeta(task, theme);
  const colors = theme.colors;
  const muted = colors.foregroundMuted;
  const asking = task.status === "asking";

  return (
    <View style={{ flexDirection: "row", alignItems: "center", marginHorizontal: 6, borderRadius: 7, overflow: "hidden" }}>
      {asking ? (
        <View
          testID="task-pending-tint"
          style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.statusWarning, opacity: 0.1 }}
        />
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={subtitle ? `${title} · ${subtitle}` : title}
        accessibilityState={{ disabled: !onOpen }}
        disabled={!onOpen}
        style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 6, paddingRight: 4, paddingVertical: 6 }}
        onPress={onOpen}
      >
        <TaskStripe color={TASK_COLORS[task.color] ?? TASK_COLORS[0]} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: 12.5, fontWeight: "500" }}>
              {title}
            </Text>
            {status ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
                <View testID={`task-status-${status.kind}`} style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: status.color }} />
                <Text numberOfLines={1} style={{ color: status.color, fontSize: 10.5, fontWeight: "500" }}>
                  {t(status.labelKey)}
                </Text>
              </View>
            ) : null}
          </View>
          {subtitle ? (
            <Text numberOfLines={1} style={{ color: muted, fontSize: 10.5, opacity: 0.8 }}>
              {subtitle}
            </Text>
          ) : null}
        </View>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("tasks.handled")}
        hitSlop={6}
        style={{ paddingHorizontal: 4, paddingVertical: 6, opacity: 0.5 }}
        onPress={onRemove}
      >
        <Icon name="Check" size={12} color={muted} />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={task.pinned ? t("tasks.unpin") : t("tasks.pin")}
        accessibilityState={{ selected: task.pinned }}
        hitSlop={6}
        style={{ paddingLeft: 4, paddingRight: 8, paddingVertical: 6, opacity: task.pinned ? 1 : 0.35 }}
        onPress={onTogglePin}
      >
        <Icon name="Pin" size={12} color={task.pinned ? colors.accent : muted} />
      </Pressable>
    </View>
  );
}
