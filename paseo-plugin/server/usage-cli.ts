// 经本机 Paseo 命令行刷新额度：插件 API（0.19.2）只给旧版 providers.listUsage——只读 daemon 缓存、不触发刷新，
// 还会把手动刷新的额度源（如 Antigravity，refresh: "manual"）在第一次手动刷新之前的 not_fetched 报告整条丢掉。
// 真正的刷新（usage.list_reports.request + forceRefresh）只有 `paseo usage --refresh` 能发；这里只负责跑命令：
// - 命令用 daemon 交给插件进程的 PASEO_CLI（桌面版自带），没有时退回 PATH 上的 paseo；参数固定，不带任何凭证；
// - 子进程继承插件进程的环境（PASEO_HOME 等），连的就是本插件所在的 daemon；
// - 有超时、可被 AbortSignal 结束；输出只用来数 not_fetched，错误原文（可能含路径、命令输出）不外传、不进日志。
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";

export const USAGE_CLI_TIMEOUT_MS = 45_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/** 额度刷新器（测试里用假的）。 */
export interface UsageRefresherLike {
  /** `paseo usage --json`：还没拉取过的手动额度源个数（daemon 的旧版列表看不到它们）。 */
  probe(signal: AbortSignal): Promise<number>;
  /** `paseo usage --refresh --json`：让 daemon 重新拉取全部额度源（含手动源），结果进 daemon 缓存。 */
  refresh(signal: AbortSignal): Promise<void>;
}

/** 跑一次命令，返回 stdout（测试里替换）。 */
export type RunCommand = (command: string, args: readonly string[], options: { signal: AbortSignal; timeoutMs: number; env: NodeJS.ProcessEnv }) => Promise<string>;

/** 命令行失败：只带固定文案的分类，不带原始输出。 */
export class UsageCliError extends Error {
  readonly code: "CLI_NOT_FOUND" | "CLI_TIMEOUT" | "CLI_ABORTED" | "CLI_FAILED" | "CLI_BAD_OUTPUT";
  constructor(code: UsageCliError["code"]) {
    super(
      {
        CLI_NOT_FOUND: "没有找到 Paseo 命令行",
        CLI_TIMEOUT: "Paseo 额度刷新超时",
        CLI_ABORTED: "Paseo 额度刷新已取消",
        CLI_FAILED: "Paseo 额度刷新失败",
        CLI_BAD_OUTPUT: "Paseo 额度输出无法识别",
      }[code],
    );
    this.name = "UsageCliError";
    this.code = code;
  }
}

/** daemon 交给插件进程的 Paseo 命令行（绝对路径且存在），否则 PATH 上的 paseo。 */
export function paseoCliCommand(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): string {
  const cli = env.PASEO_CLI;
  if (typeof cli === "string" && cli && isAbsolute(cli) && exists(cli)) return cli;
  return "paseo";
}

/** `paseo usage --json` 的输出（报告数组）里 not_fetched 的个数。 */
export function countNotFetched(stdout: string): number {
  let reports: unknown;
  try {
    reports = JSON.parse(stdout);
  } catch {
    throw new UsageCliError("CLI_BAD_OUTPUT");
  }
  if (!Array.isArray(reports)) throw new UsageCliError("CLI_BAD_OUTPUT");
  return reports.filter((entry) => (entry as { report?: { status?: unknown } } | null)?.report?.status === "not_fetched").length;
}

/**
 * Windows 上怎么启动命令：.cmd / .bat 只能经 cmd.exe 执行；PATH 上的裸命令（paseo → paseo.cmd）也要靠 shell 按 PATHEXT 查找。
 * 走 shell 时 Node 把命令和参数直接拼成一行，路径带空格要自己加引号；参数都是固定常量（usage / --refresh / --json），没有注入面。
 */
export function execTarget(command: string, platform: NodeJS.Platform = process.platform): { file: string; shell: boolean } {
  if (platform !== "win32") return { file: command, shell: false };
  const shell = /\.(cmd|bat)$/i.test(command) || !/[\\/]/.test(command);
  if (!shell) return { file: command, shell: false };
  return { file: /\s/.test(command) && !command.startsWith('"') ? `"${command}"` : command, shell: true };
}

/** cmd.exe 找不到命令时的退出码。 */
const WINDOWS_COMMAND_NOT_FOUND = 9009;

const runWithExecFile: RunCommand = (command, args, options) =>
  new Promise((resolve, reject) => {
    const target = execTarget(command);
    execFile(
      target.file,
      [...args],
      {
        env: options.env,
        signal: options.signal,
        timeout: options.timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
        shell: target.shell,
      },
      (error, stdout) => {
        if (!error) {
          resolve(String(stdout));
          return;
        }
        const failure = error as Omit<NodeJS.ErrnoException, "code"> & { code?: string | number; killed?: boolean; signal?: string | null };
        if (failure.code === "ENOENT" || (target.shell && failure.code === WINDOWS_COMMAND_NOT_FOUND)) reject(new UsageCliError("CLI_NOT_FOUND"));
        else if (options.signal.aborted || failure.name === "AbortError") reject(new UsageCliError("CLI_ABORTED"));
        else if (failure.killed || failure.signal === "SIGTERM") reject(new UsageCliError("CLI_TIMEOUT"));
        else reject(new UsageCliError("CLI_FAILED"));
      },
    );
  });

export interface CliUsageRefresherOptions {
  env?: NodeJS.ProcessEnv;
  command?: string;
  timeoutMs?: number;
  run?: RunCommand;
}

export function createCliUsageRefresher(options: CliUsageRefresherOptions = {}): UsageRefresherLike {
  const env = options.env ?? process.env;
  const command = options.command ?? paseoCliCommand(env);
  const timeoutMs = options.timeoutMs ?? USAGE_CLI_TIMEOUT_MS;
  const run = options.run ?? runWithExecFile;
  const usage = (extra: readonly string[], signal: AbortSignal) => {
    if (signal.aborted) return Promise.reject(new UsageCliError("CLI_ABORTED"));
    return run(command, ["usage", ...extra, "--json"], { signal, timeoutMs, env });
  };
  return {
    probe: async (signal) => countNotFetched(await usage([], signal)),
    refresh: async (signal) => {
      await usage(["--refresh"], signal);
    },
  };
}
