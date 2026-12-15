import { homedir } from "node:os";
import packageInfo from "../../package.json" with { type: "json" };
import { listBoardHosts } from "../adapters/board-hosts.mjs";
import { companionDataDir } from "../platform/paths.mjs";
import { createSkillInstaller } from "./skills.mjs";

/**
 * 安装 / 升级 / 卸载流程里的 Skill 维护（组合各宿主的目录解析与安装器）：
 * - agent install 与 agent 启动（含自动更新后的新版本）只同步已经装过的 Skill，从不新增安装；
 * - agent uninstall 撤下全部宿主的安装，共享目录与用户改过的文件按安装器规则保留。
 * 测试或隔离环境传入 home 时不读当前进程的环境变量。
 */
export function skillInstallerFor({ home = homedir(), env, dataDir, ...options } = {}) {
  const environment = env ?? (home === homedir() ? process.env : {});
  return createSkillInstaller({
    dataDir: dataDir ?? companionDataDir(home, { env: environment }),
    hosts: listBoardHosts(),
    version: packageInfo.version,
    home,
    env: environment,
    ...options
  });
}

export async function syncInstalledSkills({ logger = console, ...options } = {}) {
  try {
    const { results } = await skillInstallerFor(options).sync();
    return results.filter((entry) => entry.action === "updated");
  } catch (error) {
    logger.warn?.(`[agent-companion] 同步 Agent Skill 失败：${error?.message ?? error}`);
    return [];
  }
}

export async function removeInstalledSkills({ logger = console, ...options } = {}) {
  try {
    const { results } = await skillInstallerFor(options).uninstall();
    return results;
  } catch (error) {
    logger.warn?.(`[agent-companion] 撤下 Agent Skill 失败：${error?.message ?? error}`);
    return [];
  }
}
