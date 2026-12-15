import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 本程序的命令行入口（不含子命令）：后台服务登记、受管 CLI 入口共用同一份规则。
 * - 启动脚本（Homebrew 等）用 AGENT_COMPANION_AGENT_PROGRAM 声明的固定入口：node 与源码的真实路径带版本号，升级后会失效；
 * - Bun 编译出的单文件后端：可执行文件自身；
 * - 源码运行（node / bun 解释器）：解释器 + src/cli.mjs。
 */
export function cliProgramArguments({ execPath = process.execPath,
  cliPath = fileURLToPath(new URL("../cli.mjs", import.meta.url)), isBun = typeof Bun !== "undefined", program } = {}) {
  if (program) return [resolve(program)];
  const compiled = isBun && !/^(?:node|nodejs|bun)(?:\.exe)?$/.test(basename(execPath));
  return compiled ? [resolve(execPath)] : [resolve(execPath), resolve(cliPath)];
}
