import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { listBoardHosts } from "../adapters/board-hosts.mjs";
import { describeActions, invokeAction, parseActionArgv, parseGlobalArgs } from "../core/actions/index.mjs";
import { createTaskBoardController } from "../core/board/controller.mjs";
import { CompanionConfig, defaultCompanionConfigPath } from "../companion-config.mjs";
import { ACTIONS_ENTRY, MANIFEST_ENTRY, defaultCardRoots } from "../platform/cards/roots.mjs";
import { companionDataDir } from "../platform/paths.mjs";
import { CARD_API_VERSION, effectiveCardCapabilities, matchesHost, validateManifest } from "../platform/registry/manifest.mjs";
import { hostInfoOf, resolveHost } from "./board.mjs";
import { errorPayload } from "./cli-errors.mjs";

/**
 * `agent-companion action <cardId> <action> [参数] [--host <宿主>] [--json]`：执行任意卡片按 Card Action 协议声明的动作。
 * `agent-companion action <cardId> --describe` 输出该卡片全部动作的参数 Schema（将来包成 MCP 工具清单即可）。
 *
 * 只执行 Card API v2（且不高于平台支持的版本）、在当前宿主可用且已启用的卡片的 actions.mjs：这些检查全部在
 * import 卡片代码之前完成，关闭的、版本过新的或当前宿主不提供的插件不会被 import。
 * 卡片拿到的 api 只含 manifest 声明过、且在命令行里可提供的后台接口（目前是 board），并按动作裁剪：
 * 读动作只拿到只读视图（没有任何写方法）。
 */

const GLOBALS = Object.freeze([
  { flag: "--host", value: true },
  { flag: "--json", value: false }
]);

function cliError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

async function exists(path) {
  try { return (await stat(path)).isFile(); } catch { return false; }
}

/** 按「用户目录覆盖内置」的顺序找卡片，只读 manifest 与入口文件是否存在。 */
async function locateCard(cardId, roots) {
  if (!/^[a-z][a-z0-9-]*$/.test(cardId) || cardId === "companion") throw cliError("INVALID_ARGUMENT", `无效的卡片 id：${cardId}`);
  for (const root of [...roots].reverse()) {
    const dir = join(root.dir, cardId);
    if (!await exists(join(dir, MANIFEST_ENTRY))) continue;
    let manifest;
    try { manifest = validateManifest(JSON.parse(await readFile(join(dir, MANIFEST_ENTRY), "utf8"))); }
    catch (error) { throw cliError("UNSUPPORTED", `卡片 ${cardId} 的 manifest 无效：${error.message}`); }
    if (manifest.id !== cardId) throw cliError("UNSUPPORTED", `卡片目录 ${cardId} 的 manifest id 不一致`);
    return { dir, manifest, source: root.source, actionsPath: await exists(join(dir, ACTIONS_ENTRY)) ? join(dir, ACTIONS_ENTRY) : null };
  }
  throw cliError("NOT_FOUND", `没有安装卡片 ${cardId}`);
}

// 只读配置：配置文件还不存在时按缺省值判断，不替用户创建或迁移配置（loadV2 会在缺失时初始化文件）。
async function readConfig(configStore) {
  try { return await configStore.readV2(); }
  catch (error) { if (error?.code === "ENOENT") return null; throw error; }
}

function cardEnabled(card, config) {
  if (config?.enabled === false) return false;
  const raw = config?.cards?.[card.manifest.id];
  const enabled = typeof raw === "boolean" ? raw : raw?.enabled;
  return enabled ?? (card.source === "builtin" && card.manifest.defaultEnabled === true);
}

export async function runActionCommand(argv, dependencies = {}) {
  const stdout = dependencies.stdout ?? ((text) => process.stdout.write(text));
  const stderr = dependencies.stderr ?? ((text) => process.stderr.write(text));
  const env = dependencies.env ?? process.env;
  const json = argv.includes("--json");
  const [cardId, actionName, ...rest] = argv;
  let controller = null;
  try {
    if (!cardId || cardId === "--help" || cardId === "-h") {
      stderr("用法：agent-companion action <卡片 id> <动作> [参数] [--host <宿主>] [--json]\n      agent-companion action <卡片 id> --describe\n");
      return { exitCode: cardId ? 0 : 1 };
    }
    const describing = actionName === "--describe" || actionName === undefined;
    // 全局参数先预解析（重复 / 缺值 / 空值直接报错），宿主上下文在加载任何卡片代码之前确定；
    // 动作参数拿到声明后再按原始 argv 与全局参数一次解析，保留参数边界。
    const { values: globals, rest: describeArgs } = parseGlobalArgs(describing ? argv.slice(2) : rest, GLOBALS);
    if (describing && describeArgs.length > 0) throw cliError("INVALID_ARGUMENT", `--describe 不接受参数 ${describeArgs[0]}`);
    const dataDir = dependencies.dataDir ?? companionDataDir(undefined, { env });
    const card = await locateCard(cardId, dependencies.roots ?? defaultCardRoots({ env, dataDir }));
    const apiVersion = card.manifest.apiVersion ?? 1;
    if (apiVersion < 2 || !card.actionsPath) throw cliError("UNSUPPORTED", `卡片 ${cardId} 没有声明动作（需要 Card API v2 与 ${ACTIONS_ENTRY}）`);
    if (apiVersion > CARD_API_VERSION) {
      throw cliError("UNSUPPORTED", `卡片 ${cardId} 需要平台接口 v${apiVersion}，当前最高 v${CARD_API_VERSION}，请先更新 Agent Companion`);
    }
    const configStore = dependencies.configStore ?? new CompanionConfig({ path: env.AGENT_COMPANION_CONFIG_PATH ?? defaultCompanionConfigPath() });
    if (!cardEnabled(card, await readConfig(configStore))) throw cliError("CARD_DISABLED", `卡片 ${cardId} 已关闭`);
    // 宿主资格：执行动作时按确定的宿主判断；只看动作说明时，卡片至少要在一个（或指定的）宿主上可用。
    let boardHost = null;
    if (!describing || globals.has("--host")) {
      boardHost = await resolveHost(globals.get("--host") ?? null, { env, dataDir });
      if (!matchesHost(card.manifest, boardHost.descriptor)) throw cliError("UNSUPPORTED", `卡片 ${cardId} 不在宿主 ${boardHost.id} 上提供`);
    } else if (!listBoardHosts().some((host) => matchesHost(card.manifest, host.descriptor))) {
      throw cliError("UNSUPPORTED", `卡片 ${cardId} 不在任何宿主上提供`);
    }
    const { actions } = await import(pathToFileURL(card.actionsPath).href);
    if (typeof actions?.get !== "function" || !Array.isArray(actions?.list)) throw cliError("UNSUPPORTED", `卡片 ${cardId} 的 ${ACTIONS_ENTRY} 没有导出 actions`);
    let result;
    if (describing) {
      result = { cardId, actions: describeActions(actions) };
    } else {
      const spec = actions.get(actionName);
      if (!spec) throw cliError("UNSUPPORTED", `卡片 ${cardId} 没有动作 ${actionName}`);
      const { params } = parseActionArgv(spec, rest, { globals: GLOBALS });
      const granted = effectiveCardCapabilities(card.manifest, boardHost.descriptor.capabilities).service;
      const api = { apiVersion: 2, card: { id: cardId }, host: boardHost.id, hostInfo: hostInfoOf(boardHost) };
      if (granted.includes("board") && spec.requires.includes("board")) {
        controller = createTaskBoardController({
          hostInfo: hostInfoOf(boardHost), source: (dependencies.hosts?.[boardHost.id]?.createSessions ?? boardHost.createSessions)(),
          dataDir, isValidId: boardHost.descriptor.isValidSessionId, logger: { info() {}, warn: (message) => stderr(`${message}\n`) }
        });
        api.board = controller;
      }
      result = await invokeAction(actions, actionName, { api: Object.freeze(api), params });
    }
    stdout(`${json ? JSON.stringify(result) : JSON.stringify(result, null, 2)}\n`);
    return { exitCode: 0, result };
  } catch (error) {
    const payload = errorPayload(error);
    if (json) stdout(`${JSON.stringify({ error: payload })}\n`);
    stderr(`agent-companion action：${payload.code}：${payload.message}\n`);
    if (dependencies.stdout === undefined) process.exitCode = 1;
    return { exitCode: 1, error: payload };
  } finally {
    controller?.dispose();
  }
}
