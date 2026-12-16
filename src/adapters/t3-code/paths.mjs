import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** T3 Code 的本机数据目录（~/.t3/userdata；测试与基准可用 AGENT_COMPANION_T3_DATA_DIR 换成绝对路径）。 */
export function defaultT3CodeDataDir({ env = process.env, home = homedir() } = {}) {
  const custom = env.AGENT_COMPANION_T3_DATA_DIR;
  return custom && isAbsolute(custom) ? custom : join(home, ".t3", "userdata");
}
