import { execFile } from "node:child_process";
import { chmod, cp, mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { packageBuiltinCards } from "./package-cards.mjs";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const BINARY_NAME = "agent-companion";

export const TARGETS = {
  "linux-x64": { bun: "bun-linux-x64" },
  "linux-arm64": { bun: "bun-linux-arm64" }
};

// 红果 SDK 运行时只带这些文件；install.sh 的 LINUX_RUNTIME_FILES 必须与此一致，
// 升级与卸载据此确认安装目录里只有 Companion 自己的文件。
export const HONGGUO_RUNTIME_DIR = "openhongguo";
export const PACKAGED_CARDS_DIR = "cards";
// 独立 Agent Skill 随包放在二进制同级的 skills/（installer/skills.mjs 的 bundledSkillsDir）；install.sh 的 LINUX_SKILL_FILES 必须一致。
export const PACKAGED_SKILLS_DIR = "skills";
export const PACKAGED_SKILL_FILES = Object.freeze(["task-board/SKILL.md"]);
export const HONGGUO_RUNTIME_FILES = Object.freeze([
  "index.js", "package.json", "LICENSE", "GO_LICENSE", "dist/openhongguo.wasm", "dist/wasm_exec.js"
]);

export function parseArgs(argv, arch = process.arch) {
  const options = { target: `linux-${arch}`, outDir: join(repoRoot, "dist") };
  const args = [...argv];
  while (args.length > 0) {
    const arg = args.shift();
    if (arg === "--target" || arg === "--out") {
      const value = args.shift();
      if (!value || value.startsWith("--")) throw new Error(`${arg} 必须提供值`);
      options[arg === "--target" ? "target" : "outDir"] = value;
    }
    else throw new Error(`未知参数：${arg}`);
  }
  if (!TARGETS[options.target]) {
    throw new Error(`不支持的 target：${options.target}（可选：${Object.keys(TARGETS).join(", ")}）`);
  }
  return options;
}

// 产物为 <out>/<target>/agent-companion/ 目录：单文件后端与许可说明。
// Release 把该目录打成 agent-companion-<target>.tar.gz，install.sh 解压到用户目录后执行 agent install。
async function main() {
  const options = parseArgs(process.argv.slice(2));
  const target = TARGETS[options.target];

  console.log("[build-linux] 生成卡片目录与 renderer bundle…");
  await execFileAsync(process.execPath, [join(here, "generate-renderer.mjs")]);

  const root = join(resolve(options.outDir), options.target, BINARY_NAME);
  await rm(dirname(root), { recursive: true, force: true });
  await mkdir(root, { recursive: true });

  const bunBin = process.env.AGENT_COMPANION_BUN
    ?? join(repoRoot, "node_modules", "bun", "bin", "bun.exe");
  const binaryOut = join(root, BINARY_NAME);
  console.log(`[build-linux] bun --compile（${target.bun}）…`);
  await execFileAsync(bunBin, [
    "build", "--compile",
    `--target=${target.bun}`,
    join(repoRoot, "src", "cli.mjs"),
    "--outfile", binaryOut
  ]);
  await chmod(binaryOut, 0o755);

  // 内置卡片放在二进制同级的 cards/，与 macOS 的 Resources/cards 一致；install.sh 的归属检查按 PACKAGED_CARD_FILES。
  console.log("[build-linux] 打包内置卡片…");
  await packageBuiltinCards({ outDir: join(root, PACKAGED_CARDS_DIR), bunExecutable: bunBin });

  for (const file of PACKAGED_SKILL_FILES) {
    const destination = join(root, PACKAGED_SKILLS_DIR, file);
    await mkdir(dirname(destination), { recursive: true });
    await cp(join(repoRoot, "skills", file), destination);
  }

  // 与 macOS 包一致：附带项目及打包依赖的许可说明；FFmpeg 不进入分发物。
  // 红果 SDK 是 wasm 包，放在二进制同级的 openhongguo 目录，运行时动态 import；
  // 只复制清单内的运行时文件，不带文档与类型声明。
  for (const file of HONGGUO_RUNTIME_FILES) {
    const destination = join(root, HONGGUO_RUNTIME_DIR, file);
    await mkdir(dirname(destination), { recursive: true });
    await cp(join(repoRoot, "node_modules", "openhongguo", file), destination);
  }
  const licenses = [
    [join(repoRoot, "LICENSE"), "LICENSE"],
    [join(repoRoot, "THIRD_PARTY_NOTICES.md"), "THIRD_PARTY_NOTICES.md"],
    [join(repoRoot, "node_modules", "hls.js", "LICENSE"), "hls.js.LICENSE"],
    [join(repoRoot, "node_modules", "undici", "LICENSE"), "undici.LICENSE"],
    [join(repoRoot, "node_modules", "openhongguo", "LICENSE"), "openhongguo.LICENSE"],
    [join(repoRoot, "packaging", "licenses", "BUN-LICENSE.md"), "BUN-LICENSE.md"]
  ];
  for (const [source, destination] of licenses) {
    await cp(source, join(root, destination));
  }
  console.log(`[build-linux] 完成：${root}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[build-linux] 失败：${error.message}`);
    process.exitCode = 1;
  });
}
