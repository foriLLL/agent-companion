#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { normalizeLegacyEnv } from "./platform/legacy-names.mjs";

/**
 * 命令行入口：按命令动态 import，一次执行一次退出。
 * - board / action / skills：Agent 控制面与 Skill 管理，导入图只含 Core、看板与轻量宿主描述（不含页面渲染产物、
 *   CDP、媒体、主动控制宿主的模块），也不迁移数据目录、不启动或重启任何宿主；
 * - 其余命令（agent、cards、launch、inject …）交给 commands/app.mjs。
 */
const LIGHT_COMMANDS = Object.freeze({
  board: async () => (await import("./commands/board.mjs")).runBoardCommand,
  action: async () => (await import("./commands/action.mjs")).runActionCommand,
  skills: async () => (await import("./commands/skills.mjs")).runSkillsCommand
});

export async function runCli(argv = process.argv.slice(2), dependencies = {}) {
  const light = LIGHT_COMMANDS[argv[0]];
  if (light) return (await light())(argv.slice(1), dependencies);
  const { runAppCommand } = await import("./commands/app.mjs");
  return runAppCommand(argv, dependencies);
}

// Bun 编译时多个模块共用入口 URL；import.meta.main 才能区分被导入与直接执行。
// 只有真实进程入口为常驻 agent 开启主线程看门狗与宿主启用策略；测试直接调用 runCli 时不启用。
// 调试时在断点停住超过 30 秒会被看门狗终止，可用 AGENT_COMPANION_WATCHDOG=0 关闭。
if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  // 改名兼容：先把旧环境变量映射过来。
  normalizeLegacyEnv(process.env);
  const argv = process.argv.slice(2);
  const run = LIGHT_COMMANDS[argv[0]]
    ? runCli(argv)
    : (async () => {
      // 应用命令在读任何配置前先把旧数据目录搬到新位置；控制面命令只读，不做迁移。
      const { migrateLegacyDataDir } = await import("./platform/legacy-names.mjs");
      try {
        const result = await migrateLegacyDataDir();
        if (result.migrated) console.error(`[agent-companion] 数据目录已从 ${result.from} 迁移到 ${result.to}`);
        if (result.conflicts?.length) console.error(`[agent-companion] 旧数据目录 ${result.from} 里这些项与新目录不同，已保留未合并：${result.conflicts.join("、")}`);
      } catch (error) {
        console.error(`[agent-companion] 旧数据目录迁移失败，继续使用新目录：${error.message}`);
      }
      const { realProcessOptions, runAppCommand } = await import("./commands/app.mjs");
      return runAppCommand(argv, realProcessOptions());
    })();
  run.catch((error) => {
    console.error(JSON.stringify({ error: { code: error.code ?? "CLI_ERROR", message: error.message, ...(error.revision === undefined ? {} : { revision: error.revision }) } }));
    process.exitCode = 1;
  });
}
