#!/usr/bin/env node
// 按 paseo-plugin/paseo-plugin.json 的 build 步骤构建插件（与 Paseo 托管安装执行的命令相同，cwd 为插件目录）。
// CI 用它验证托管构建，避免在工作流里另抄一份命令。
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pluginDir = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "paseo-plugin");
const { build = [] } = JSON.parse(readFileSync(join(pluginDir, "paseo-plugin.json"), "utf8"));
for (const [command, ...args] of build) {
  console.log(`[paseo-plugin build] ${[command, ...args].join(" ")}`);
  // Windows 上 npm 是 npm.cmd，需要经 shell 启动。
  const result = spawnSync(command, args, { cwd: pluginDir, stdio: "inherit", shell: process.platform === "win32" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
