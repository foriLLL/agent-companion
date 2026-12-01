import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const darwinTargets = { "darwin-arm64": "arm64-apple-macos13", "darwin-x64": "x86_64-apple-macos13" };
const windowsTargets = { "win32-x64": "anycpu", "win32-arm64": "anycpu" };

// Windows 上正在运行的 exe 不能直接覆盖，但 NTFS 允许先重命名为 .old 再放入新产物；
// 这样升级运行 `npm start` 时，后台服务仍在运行也能完成编译，随后 `agent install` 会重启切到新版本。
async function compileWindowsExe({ csc, flags, sources, output, execFileImpl }) {
  const execAsync = promisify(execFileImpl);
  if (execFileImpl !== execFile) {
    // 测试注入的桩直接用目标路径，保持参数契约简单可断言。
    await execAsync(csc, [...flags, `/out:${output}`, ...sources], { timeout: 120_000, maxBuffer: 1024 * 1024, windowsHide: true });
    return;
  }
  const staged = `${output}.${process.pid}.tmp.exe`;
  // 上次换下来的旧文件若仍被没退出的旧进程占着就删不掉；每次用新名字，删得掉的旧备份顺手清理。
  const oldBackup = `${output}.${process.pid}.${Date.now()}.old`;
  const prefix = `${basename(output)}.`;
  for (const name of await readdir(dirname(output)).catch(() => [])) {
    if (name.startsWith(prefix) && name.endsWith(".old")) await unlink(join(dirname(output), name)).catch(() => {});
  }
  try {
    await execAsync(csc, [...flags, `/out:${staged}`, ...sources], { timeout: 120_000, maxBuffer: 1024 * 1024, windowsHide: true });
    try {
      await rename(staged, output);
    } catch (error) {
      if (!["EPERM", "EACCES", "EBUSY", "EEXIST"].includes(error?.code)) throw error;
      if (existsSync(output)) {
        await rename(output, oldBackup);
      }
      await rename(staged, output);
      await unlink(oldBackup).catch(() => {});
    }
  } finally {
    await unlink(staged).catch(() => {});
  }
}

export function findWindowsCsc({ env = process.env, exists = existsSync } = {}) {
  const custom = env.CSC_PATH?.trim();
  if (custom && exists(custom)) return custom;
  const systemRoot = env.SystemRoot || env.WINDIR || "C:\\Windows";
  const candidates = [
    join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(systemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe")
  ];
  return candidates.find((candidate) => exists(candidate)) ?? "csc.exe";
}

export async function buildWindowsRunner({
  target = `win32-${process.arch}`, outputPath, execFileImpl = execFile, cscPath = findWindowsCsc()
} = {}) {
  if (!windowsTargets[target]) throw new Error(`不支持的 target：${target}`);
  const output = outputPath ?? join(repoRoot, "dist", "native", target, "agent-runner.exe");
  await mkdir(dirname(output), { recursive: true });
  await compileWindowsExe({
    csc: cscPath,
    flags: [
      "/nologo", "/optimize+", `/platform:${windowsTargets[target]}`, "/target:winexe",
      "/reference:System.Web.Extensions.dll"
    ],
    sources: [join(repoRoot, "packaging/win-app/Native/AgentRunner.cs")],
    output,
    execFileImpl
  });
  return output;
}

// 冒烟把输出放到临时目录；打包默认使用契约规定的位置。
export async function buildNative({
  target = `${process.platform === "win32" ? "win32" : "darwin"}-${process.arch}`,
  outputPath,
  runnerOutputPath,
  includeRunner = outputPath === undefined,
  execFileImpl = execFile,
  cscPath
} = {}) {
  if (darwinTargets[target]) {
    const output = outputPath ?? join(repoRoot, "dist", "native", target, "companion-native");
    await mkdir(dirname(output), { recursive: true });
    await promisify(execFileImpl)("swiftc", [
      "-O", "-target", darwinTargets[target], "-framework", "AppKit", "-framework", "ApplicationServices",
      join(repoRoot, "packaging/mac-app/Native/NativeGuards.swift"),
      join(repoRoot, "packaging/mac-app/Native/main.swift"), "-o", output
    ], { timeout: 120_000, maxBuffer: 1024 * 1024 });
    return output;
  }
  if (windowsTargets[target]) {
    const csc = cscPath ?? findWindowsCsc();
    const output = outputPath ?? join(repoRoot, "dist", "native", target, "companion-native.exe");
    await mkdir(dirname(output), { recursive: true });
    await compileWindowsExe({
      csc,
      flags: [
        "/nologo", "/optimize+", `/platform:${windowsTargets[target]}`, "/target:exe",
        "/reference:System.Web.Extensions.dll"
      ],
      sources: [
        join(repoRoot, "packaging/win-app/Native/NativeGuards.cs"),
        join(repoRoot, "packaging/win-app/Native/CompanionNative.cs")
      ],
      output,
      execFileImpl
    });
    if (includeRunner || runnerOutputPath) {
      await buildWindowsRunner({
        target,
        outputPath: runnerOutputPath ?? join(dirname(output), "agent-runner.exe"),
        execFileImpl,
        cscPath: csc
      });
    }
    return output;
  }
  throw new Error(`不支持的 target：${target}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  Promise.resolve().then(() => {
    if (args.length !== 0 && (args.length !== 2 || args[0] !== "--target")) {
      throw new Error("用法：node scripts/build-native.mjs [--target darwin-arm64|darwin-x64|win32-x64|win32-arm64]");
    }
    return buildNative({ target: args[1] });
  }).then((output) => console.log(`[build-native] ${output}`)).catch((error) => {
    console.error(`[build-native] ${error.message}`);
    process.exitCode = 1;
  });
}
