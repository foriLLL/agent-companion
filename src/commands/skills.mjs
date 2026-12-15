import { skillInstallerFor } from "../installer/lifecycle.mjs";
import { errorPayload } from "./cli-errors.mjs";

// Skill 命令自己的错误码（结果本来就是用户本机的 Skill 目录，消息照样去掉绝对路径）。
const SKILL_ERROR_CODES = Object.freeze(["SKILLS_MANIFEST_CORRUPT", "SKILL_TARGET_UNSAFE", "SKILL_ENTRY_FAILED", "UNKNOWN_HOST", "INVALID_ARGUMENT", "UNSUPPORTED", "FILE_LOCKED"]);

/**
 * `agent-companion skills status|install|sync|uninstall [--host <宿主> …|--all] [--json]`：
 * 管理随包分发的独立 Agent Skill（skills/）。目标目录由各宿主适配器解析，指向同一真实目录的宿主只装一份。
 */
export const SKILLS_HELP = `用法：agent-companion skills <status|install|sync|uninstall> [--host <宿主> …|--all] [--json]

  status      查看每个宿主的 Skill 安装状态（缺省全部宿主）
  install     安装到指定宿主（--host 可写多次，或 --all）
  sync        把已经安装过的 Skill 更新到当前版本（不新增安装；缺省全部宿主）
  uninstall   从指定宿主卸载；共享目录还有其他宿主在用时保留，用户改过的文件不删`;

function parse(argv) {
  const hosts = [];
  let all = false;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") json = true;
    else if (arg === "--all") all = true;
    else if (arg === "--host" && argv[index + 1] && !argv[index + 1].startsWith("--")) hosts.push(argv[++index]);
    else throw Object.assign(new Error(`skills 不认识参数 ${arg}`), { code: "INVALID_ARGUMENT" });
  }
  if (all && hosts.length) throw Object.assign(new Error("--all 与 --host 不能同时使用"), { code: "INVALID_ARGUMENT" });
  return { hosts: hosts.length ? hosts : null, all, json };
}

function humanText(command, result) {
  if (command === "status") {
    const lines = result.entries.map((entry) => `${entry.skill}\t${entry.state}\t${entry.hosts.join(",")}\t${entry.path}`);
    for (const skip of result.skipped) lines.push(`（跳过）${skip.host}${skip.provider ? ` · ${skip.provider}` : ""}：${skip.reason}`);
    if (result.cli) lines.push(`CLI 入口\t${result.cli.onPath ? "agent-companion 在 PATH 上" : "agent-companion 不在 PATH 上"}\t${result.cli.entry ?? "（尚未生成，安装 Skill 时生成）"}`);
    return lines.join("\n");
  }
  const lines = result.results.map((entry) => `${entry.skill}\t${entry.action}\t${entry.path}`);
  for (const skip of result.skipped ?? []) lines.push(`（跳过）${skip.host}${skip.provider ? ` · ${skip.provider}` : ""}：${skip.reason}`);
  if (result.cli && result.cli.action !== "removed") {
    lines.push(`CLI 入口\t${result.cli.action}\t${result.cli.path}`);
    if (!result.cli.onPath) lines.push(`（提示）agent-companion 不在 PATH 上：Skill 会改用上面的受管入口；也可以把它链接进 PATH 里的目录。`);
  }
  return lines.join("\n") || "没有需要处理的 Skill";
}

export async function runSkillsCommand(argv, dependencies = {}) {
  const stdout = dependencies.stdout ?? ((text) => process.stdout.write(text));
  const stderr = dependencies.stderr ?? ((text) => process.stderr.write(text));
  const env = dependencies.env ?? process.env;
  const [command, ...rest] = argv;
  const json = rest.includes("--json");
  try {
    if (!["status", "install", "sync", "uninstall"].includes(command)) {
      stderr(`${SKILLS_HELP}\n`);
      const usage = !command || ["--help", "-h", "help"].includes(command);
      if (!usage) throw Object.assign(new Error(`未知的 skills 命令：${command}`), { code: "UNSUPPORTED" });
      return { exitCode: 0 };
    }
    const options = parse(rest);
    if (["install", "uninstall"].includes(command) && !options.hosts && !options.all) {
      throw Object.assign(new Error(`skills ${command} 需要 --host <宿主> 或 --all`), { code: "INVALID_ARGUMENT" });
    }
    const installer = skillInstallerFor({
      env,
      ...(dependencies.home ? { home: dependencies.home } : {}),
      ...(dependencies.dataDir ? { dataDir: dependencies.dataDir } : {}),
      ...(dependencies.bundleDir ? { bundleDir: dependencies.bundleDir } : {})
    });
    const result = await installer[command]({ hosts: options.hosts ?? undefined });
    stdout(json ? `${JSON.stringify(result)}\n` : `${humanText(command, result)}\n`);
    return { exitCode: 0, result };
  } catch (error) {
    const payload = errorPayload(error, { codes: SKILL_ERROR_CODES });
    if (json) stdout(`${JSON.stringify({ error: payload })}\n`);
    stderr(`agent-companion skills：${payload.code}：${payload.message}\n`);
    if (dependencies.stdout === undefined) process.exitCode = 1;
    return { exitCode: 1, error: payload };
  }
}
