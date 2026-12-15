import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireHost } from "../../src/adapters/index.mjs";
import { createTaskBoardController } from "../../src/core/board/controller.mjs";
import { BoardStore, boardPaths } from "../../src/core/board/store.mjs";
import { createService } from "../../cards/tasks/service.mjs";

export async function tempDir(t, prefix = "companion-board-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * 测试用看板控制面：宿主信息取自注册表里的真实描述符（可覆盖能力），数据目录在临时目录里。
 * 返回 { controller, store, paths }；测试结束时释放监听。
 */
export function createTestBoard(t, { dataDir, source, hostId = "codex", capabilities = {}, isValidId, openThread = null, now, watchOptions, discoveryOptions, logger = { info() {}, warn() {} } } = {}) {
  const descriptor = requireHost(hostId).descriptor;
  const hostInfo = { id: descriptor.id, displayName: descriptor.displayName, capabilities: { ...descriptor.capabilities, ...capabilities }, storageSuffix: descriptor.storageSuffix };
  const validId = isValidId ?? descriptor.isValidSessionId;
  const paths = boardPaths({ dataDir, storageSuffix: descriptor.storageSuffix });
  const store = new BoardStore({ paths, isValidId: validId, ...(now ? { now } : {}) });
  const controller = createTaskBoardController({
    hostInfo, source, dataDir, isValidId: validId, openThread, store, logger,
    ...(now ? { now } : {}), ...(watchOptions ? { watchOptions } : {}), ...(discoveryOptions ? { discoveryOptions } : {})
  });
  t.after(() => controller.dispose());
  return { controller, store, paths, hostInfo };
}

/** 任务卡片服务 + RPC 调用简写。 */
export function createTestTasksService(controller, options = {}) {
  const service = createService({ board: controller, ...options });
  const context = { signal: new AbortController().signal };
  return { service, call: (method, params = {}) => service.methods[method](params, context) };
}
