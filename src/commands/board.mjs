import { listBoardHosts, requireBoardHost } from "../adapters/board-hosts.mjs";
import { describeActions, invokeAction, parseActionArgv, parseGlobalArgs } from "../core/actions/index.mjs";
import { boardActions } from "../core/board/actions.mjs";
import { createTaskBoardController } from "../core/board/controller.mjs";
import { BoardStore, boardPaths } from "../core/board/store.mjs";
import { companionDataDir } from "../platform/paths.mjs";

/**
 * `agent-companion board …`：任务看板的轻量控制面。一次执行一次退出，不需要后台服务，不连 CDP，
 * 也不启动、注入或重启任何宿主；读操作（hosts / list / get / sessions）不写盘。
 *
 * 输出：带 --json 时 stdout 只有一行机器可读 JSON（成功为结果，失败为 { error }），诊断信息全部走 stderr。
 * 退出码：成功 0，失败 1。
 */

export const BOARD_HELP = `用法：agent-companion board <命令> [参数] [--host <宿主>] [--json]

  hosts                         列出看板宿主与各自的看板文件状态
  sessions [--query <词>] [--limit <n>]
  list [--archived] [--query <词>]
  get <id> [--trace] | get --query <词>
  add <会话 id> [--title <名字>]
  rename <id> <新名字> | rename <id> --reset
  archive <id> | unarchive <id> | remove <id> | restore <撤销令牌>
  group <id> <分组> | group <id> --reset
  color <id> <0-7> | read <id> | close <id> | pin <id> [--off]
  --describe                    以 JSON 输出全部动作的参数 Schema

<id> 可以是完整 id、别名或唯一前缀；也可以用 --query 按名字匹配（多个候选时报 AMBIGUOUS_TASK 并列出候选），
  例如 rename --query <词> <新名字>、group --query <词> <分组>、color --query <词> <0-7>。
写操作可加 --if-revision <n>，看板已被别人改过时报 REVISION_CONFLICT 且不写入。
只有一个宿主有看板时可省略 --host；多宿主时请用 --host 或 AGENT_COMPANION_BOARD_HOST 指定。`;

const GLOBALS = Object.freeze([
  { flag: "--host", value: true },
  { flag: "--json", value: false }
]);

function cliError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

export function hostInfoOf(boardHost) {
  const { id, displayName, capabilities, storageSuffix } = boardHost.descriptor;
  return { id, displayName, capabilities, storageSuffix };
}

/** 某个宿主的看板文件状态（只读）。 */
async function boardStatus(boardHost, dataDir) {
  const { descriptor } = boardHost;
  const paths = boardPaths({ dataDir, storageSuffix: descriptor.storageSuffix });
  const store = new BoardStore({ paths, isValidId: descriptor.isValidSessionId });
  try {
    const document = await store.read();
    const active = document.tasks.filter((task) => task.archivedAt === null).length;
    return { path: paths.board, exists: document.source !== "empty", format: document.source === "empty" ? "none" : document.source,
      revision: document.revision, active, archived: document.tasks.length - active };
  } catch (error) {
    return { path: paths.board, exists: true, format: "corrupt", error: { code: error.code ?? "BOARD_CORRUPT", message: error.message } };
  }
}

async function listHostStatus(dataDir) {
  return Promise.all(listBoardHosts().map(async (boardHost) => ({
    id: boardHost.id,
    displayName: boardHost.descriptor.displayName,
    capabilities: {
      trace: boardHost.descriptor.capabilities.sessionTrace === true,
      plan: boardHost.descriptor.capabilities.sessionPlan === true,
      discovery: boardHost.descriptor.capabilities.sessionDiscovery === true
    },
    board: await boardStatus(boardHost, dataDir)
  })));
}

/** 宿主上下文：--host > AGENT_COMPANION_BOARD_HOST > 唯一已有看板的宿主；其余情况要求明确指定。 */
export async function resolveHost(flag, { env, dataDir }) {
  const explicit = flag ?? env.AGENT_COMPANION_BOARD_HOST ?? null;
  if (explicit) return requireBoardHost(explicit);
  const hosts = await listHostStatus(dataDir);
  const existing = hosts.filter((host) => host.board.exists);
  if (existing.length === 1) return requireBoardHost(existing[0].id);
  throw cliError("UNKNOWN_HOST", existing.length
    ? `有 ${existing.length} 个宿主都有看板，请用 --host 指定要操作的宿主`
    : "还没有任何宿主的看板，请用 --host 指定宿主", { candidates: hosts.map(({ id, displayName, board }) => ({ id, displayName, exists: board.exists })) });
}

// ---- 人读输出 ----

const STATUS_TEXT = {
  running: "进行中", asking: "待回复", idle: "已回复", stopped: "已停止", interrupted: "已中断",
  stalled: "没动静", archived: "宿主已归档", missing: "找不到会话"
};

function taskLine(task) {
  const flags = [task.pinned ? "置顶" : null, task.group ? `分组:${task.group}` : null, task.unread ? "未读" : null, task.archived ? "已归档" : null]
    .filter(Boolean).join(" ");
  const activity = task.status === "running" && task.activity?.label ? ` · ${task.activity.label}` : "";
  const plan = task.plan ? ` · 计划 ${task.plan.completed}/${task.plan.total}` : "";
  return `${task.threadId}  ${task.name}  [${STATUS_TEXT[task.status] ?? task.status}${activity}${plan}]${flags ? `  ${flags}` : ""}`;
}

function humanText(action, result) {
  if (action === "hosts") {
    return result.hosts.map((host) => `${host.id}\t${host.displayName}\t${host.board.format}${host.board.exists && host.board.format !== "corrupt" ? `\trevision ${host.board.revision}\t活跃 ${host.board.active}\t归档 ${host.board.archived}` : ""}${host.id === result.context ? "\t（当前）" : ""}`).join("\n");
  }
  if (action === "list") {
    const head = `${result.hostId} · revision ${result.revision} · 活跃 ${result.activeCount} · 归档 ${result.archivedCount}`;
    return [head, ...result.tasks.map(taskLine)].join("\n");
  }
  if (action === "get") {
    const { task } = result;
    const lines = [taskLine(task), `revision ${result.revision}`];
    if (task.plan) lines.push(...task.plan.steps.map((step, index) => `  ${step.status === "completed" ? "✓" : step.status === "in_progress" ? "▶" : "○"} ${index + 1}. ${step.text}`));
    if (task.summary) lines.push(`摘要：${task.summary}`);
    if (result.trace) lines.push(`Trace：${result.trace.turns.length} 个回合${result.trace.truncated ? "（已截断）" : ""}`);
    return lines.join("\n");
  }
  if (action === "sessions") {
    return [`${result.hostId} · ${result.total} 个会话`, ...result.sessions.map((session) => `${session.threadId}  ${session.title ?? ""}${session.onBoard ? `  （${session.archived ? "看板归档" : "已在看板"}）` : ""}`)].join("\n");
  }
  const what = result.task ? `${result.task.name}（${result.task.threadId}）` : result.threadId ?? "";
  if (result.removed) return `已从看板移除 ${result.threadId}，revision ${result.revision}；撤销令牌：${result.removed.token}`;
  return result.changed ? `已更新 ${what}，revision ${result.revision}` : `没有变化：${what}，revision ${result.revision}`;
}

export function errorPayload(error) {
  return {
    code: typeof error?.code === "string" ? error.code : "CLI_ERROR",
    message: error?.message ?? String(error),
    ...(error?.candidates ? { candidates: error.candidates } : {}),
    ...(error?.revision !== undefined ? { revision: error.revision } : {})
  };
}

/**
 * 执行一条 board 命令。dependencies 只供测试替换：stdout / stderr、env、dataDir、hosts（宿主 id → { createSessions }）。
 * 返回 { exitCode, result? }，并设置 process.exitCode（真实进程入口）。
 */
export async function runBoardCommand(argv, dependencies = {}) {
  const stdout = dependencies.stdout ?? ((text) => process.stdout.write(text));
  const stderr = dependencies.stderr ?? ((text) => process.stderr.write(text));
  const env = dependencies.env ?? process.env;
  const json = argv.includes("--json");
  const [command, ...rest] = argv;
  let controller = null;
  try {
    if (!command || command === "--help" || command === "-h" || command === "help") {
      stderr(`${BOARD_HELP}\n`);
      if (!command && dependencies.stdout === undefined) process.exitCode = 1;
      return { exitCode: command ? 0 : 1 };
    }
    const dataDir = dependencies.dataDir ?? companionDataDir(undefined, { env });
    let result;
    let action = command;
    if (command === "--describe") {
      result = { actions: describeActions(boardActions) };
      action = "describe";
    } else if (command === "hosts") {
      const { values, rest: extra } = parseGlobalArgs(rest, GLOBALS);
      if (extra.length > 0) throw cliError("INVALID_ARGUMENT", `board hosts 不认识参数 ${extra[0]}`);
      const hostFlag = values.get("--host") ?? null;
      let context = null;
      try { context = (await resolveHost(hostFlag, { env, dataDir })).id; } catch (error) { if (error.code !== "UNKNOWN_HOST" || hostFlag) throw error; }
      result = { hosts: await listHostStatus(dataDir), context };
    } else {
      const spec = boardActions.get(command);
      if (!spec) throw cliError("UNSUPPORTED", `未知的 board 命令：${command}（见 agent-companion board --help）`);
      // 全局参数先单独解析：重复 / 缺值 / 空值的 --host、--json 直接报错，不静默取第一个。
      const { values: globals, rest: actionArgs } = parseGlobalArgs(rest, GLOBALS);
      const { params } = parseActionArgv(spec, actionArgs);
      const boardHost = await resolveHost(globals.get("--host") ?? null, { env, dataDir });
      const override = dependencies.hosts?.[boardHost.id];
      controller = createTaskBoardController({
        hostInfo: hostInfoOf(boardHost),
        source: (override?.createSessions ?? boardHost.createSessions)(),
        dataDir,
        isValidId: boardHost.descriptor.isValidSessionId,
        logger: { info() {}, warn: (message) => stderr(`${message}\n`) }
      });
      // invokeAction 按动作裁剪：读动作只拿到控制面的只读视图。
      result = await invokeAction(boardActions, command, { api: { board: controller }, params });
    }
    stdout(json || action === "describe" ? `${JSON.stringify(result)}\n` : `${humanText(action, result)}\n`);
    return { exitCode: 0, result };
  } catch (error) {
    const payload = errorPayload(error);
    if (json) stdout(`${JSON.stringify({ error: payload })}\n`);
    stderr(`agent-companion board：${payload.code}：${payload.message}\n`);
    if (payload.candidates) for (const candidate of payload.candidates) stderr(`  ${candidate.threadId ?? candidate.id}  ${candidate.name ?? candidate.displayName ?? ""}\n`);
    if (dependencies.stdout === undefined) process.exitCode = 1;
    return { exitCode: 1, error: payload };
  } finally {
    controller?.dispose();
  }
}
