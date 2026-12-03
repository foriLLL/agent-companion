// 插件包的自包含性：Paseo 托管安装先在临时目录 build，再把整个目录 rename 到插件目录、最后才编译。
// 共享核心必须以真实目录装在插件的 node_modules 里（不能是 file: 链接 / Windows junction），
// 整个 paseo-plugin/ 搬走并删掉原位置后，两个入口都要能从新位置编译。
import assert from "node:assert/strict";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const pluginDir = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const corePackage = join(pluginDir, "node_modules", "@agent-companion", "companion-core");

// 与 Paseo 0.18.2 的编译器一致：这些由宿主提供，不从插件目录解析。
const HOST_MODULES = [
  "@getpaseo/plugin",
  "@getpaseo/plugin/*",
  "zod",
  "zod/*",
  "react",
  "react/*",
  "react-native",
  "react-native/*",
  "@tanstack/react-query",
];

function inside(directory, file) {
  const path = relative(directory, file);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

function filesUnder(directory) {
  const out = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(path));
    else out.push(path);
  }
  return out;
}

/** Paseo 编译器的目录归属（compiler-build.js 的 directoryTarget）。 */
function ownerOf(directory, file) {
  const path = relative(directory, file);
  const segments = path.split(sep);
  if (segments.includes("node_modules")) return null;
  if (["client", "server", "shared"].includes(segments[0])) return segments[0];
  if (/^index\.client\.tsx?$/.test(path)) return "client";
  if (/^index\.server\.tsx?$/.test(path)) return "server";
  return "invalid";
}

async function compileEntries(location) {
  const directory = realpathSync(location);
  const common = { bundle: true, write: false, metafile: true, absWorkingDir: directory, logLevel: "silent", external: HOST_MODULES };
  const server = await build({ ...common, entryPoints: [join(directory, "index.server.ts")], platform: "node", format: "cjs" });
  const client = await build({ ...common, entryPoints: [join(directory, "index.client.tsx")], platform: "browser", format: "esm", jsx: "automatic" });
  for (const [target, result] of [["server", server], ["client", client]]) {
    for (const input of Object.keys(result.metafile.inputs)) {
      const file = join(directory, input);
      assert.ok(inside(directory, file), `${target} 入口引用了插件目录之外的文件：${input}`);
      const owner = ownerOf(directory, realpathSync(file));
      assert.notEqual(owner, "invalid", `${input} 不在 client/、server/、shared/ 或依赖包里`);
      assert.ok(owner === null || owner === "shared" || owner === target, `${target} 入口引用了 ${owner}-only 文件：${input}`);
    }
  }
  return { server, client };
}

test("R2-P0-01：共享核心以真实目录装在插件里，插件包不含任何指向外部的链接依赖", () => {
  const manifest = JSON.parse(readFileSync(join(pluginDir, "package.json"), "utf8"));
  for (const field of ["dependencies", "optionalDependencies", "devDependencies"]) {
    for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
      assert.doesNotMatch(String(spec), /^(file|link|portal):/, `${field}.${name} 不能是目录链接`);
    }
  }
  const lock = JSON.parse(readFileSync(join(pluginDir, "package-lock.json"), "utf8"));
  for (const [path, entry] of Object.entries(lock.packages)) {
    assert.notEqual(entry.link, true, `锁文件里的 ${path} 是链接`);
    assert.ok(!path.startsWith(".."), `锁文件引用了插件目录之外的 ${path}`);
  }
  assert.ok(existsSync(corePackage), "先 npm run build");
  assert.equal(lstatSync(corePackage).isSymbolicLink(), false, "companion-core 不是 symlink / junction");
  for (const file of filesUnder(corePackage)) {
    assert.equal(lstatSync(file).isSymbolicLink(), false, `${file} 是链接`);
    assert.ok(inside(pluginDir, realpathSync(file)), `${file} 解析到了插件目录之外`);
  }
  for (const file of ["package.json", "dist/server.mjs", "dist/web.mjs", "types/server.d.ts", "types/web.d.ts"]) {
    assert.ok(existsSync(join(corePackage, file)), `缺少 ${file}`);
  }
});

test("R2-P1-08：托管构建步骤显式安装开发依赖（Bun），生产 npm 环境下也能构建", () => {
  const { build: steps } = JSON.parse(readFileSync(join(pluginDir, "paseo-plugin.json"), "utf8"));
  const install = steps.find((step) => step[0] === "npm" && step[1] === "ci");
  assert.ok(install, "有安装依赖的步骤");
  assert.ok(install.includes("--include=dev"), "npm ci 带 --include=dev，NODE_ENV=production / omit=dev 时也装 Bun");
  assert.deepEqual(steps.at(-1), ["npm", "run", "build"]);
  const rootManifest = JSON.parse(readFileSync(join(pluginDir, "..", "package.json"), "utf8"));
  assert.ok(rootManifest.devDependencies?.bun, "构建用的 Bun 来自根目录的 devDependencies");
});

test("R2-P0-01 回归：整个 paseo-plugin/ 搬走并删除原目录后，两个入口都能从新位置编译", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-companion-plugin-move-"));
  const previousEnv = process.env.NODE_ENV;
  try {
    // 模拟 Paseo：候选目录里 build 完，整体 rename 到插件目录。链接原样保留（verbatimSymlinks），
    // 这样 file: 依赖的链接 / junction 会和真实搬移一样失效。插件自己的开发依赖不需要：宿主模块由 Paseo 提供。
    const staging = join(root, "staging", "checkout", "paseo-plugin");
    cpSync(pluginDir, staging, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (source) => {
        const path = relative(pluginDir, source);
        if (!path.startsWith(`node_modules${sep}`) && path !== "node_modules") return true;
        return path === "node_modules" || path === join("node_modules", "@agent-companion") || path.startsWith(join("node_modules", "@agent-companion") + sep);
      },
    });
    const installed = join(root, "plugins", "agent-companion", "version-1");
    mkdirSync(join(root, "plugins", "agent-companion"), { recursive: true });
    renameSync(staging, installed);
    rmSync(join(root, "staging"), { recursive: true, force: true });
    assert.equal(existsSync(staging), false, "原目录已删除");

    process.env.NODE_ENV = "production";
    const { server, client } = await compileEntries(installed);
    const serverInputs = Object.keys(server.metafile.inputs);
    const clientInputs = Object.keys(client.metafile.inputs);
    assert.ok(serverInputs.some((input) => input.includes("@agent-companion/companion-core/dist/server.mjs")), "后台入口编进了共享核心");
    assert.ok(clientInputs.some((input) => input.includes("@agent-companion/companion-core")), "客户端入口能解析共享核心");
  } finally {
    if (previousEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnv;
    rmSync(root, { recursive: true, force: true });
  }
});
