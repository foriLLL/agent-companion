import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { skillInstallerFor } from "../src/installer/lifecycle.mjs";
import { bundledSkillsDir, readSkillBundle } from "../src/installer/skills.mjs";
import { companionDataDir } from "../src/platform/paths.mjs";
import { tempDir } from "./helpers/board.mjs";
import { assertMode } from "./helpers/permissions.mjs";

const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const execFileAsync = promisify(execFile);

async function fixture(t, { t3Providers = null, env: extraEnv = {} } = {}) {
  const home = await mkdtemp(join(tmpdir(), "skill-installer-"));
  const secrets = join(home, ".t3", "userdata", "secrets");
  t.after(async () => {
    await chmod(secrets, 0o700).catch(() => {});
    await rm(home, { recursive: true, force: true });
  });
  const env = { ...extraEnv };
  if (t3Providers) {
    await mkdir(secrets, { recursive: true });
    await writeFile(join(secrets, "token"), "must-not-read");
    // 凭证目录不可读：安装器只读 settings.json，绝不碰 secrets/。
    await chmod(secrets, 0o000);
    await writeFile(join(home, ".t3", "userdata", "settings.json"), JSON.stringify({ providerInstances: t3Providers }));
  }
  const installer = (options = {}) => skillInstallerFor({ home, env, ...options });
  const shared = join(home, ".agents", "skills", "task-board", "SKILL.md");
  // 安装器按真实路径记录目标（macOS 的临时目录在 /private 下）。
  return { home, realHome: await realpath(home), env, installer, shared, dataDir: companionDataDir(home, { env }) };
}

test("随包的独立 Skill：只有 SKILL.md 指导 Agent 调用 CLI，不引用 Core 运行时或底层数据", async () => {
  const [skill] = await readSkillBundle(bundledSkillsDir());
  assert.equal(skill.name, "task-board");
  const text = skill.files.find((file) => file.name === "SKILL.md").content.toString("utf8");
  assert.match(text, /^---\nname: task-board\ndescription: .+\n---\n/);
  assert.match(text, /agent-companion board hosts --json/);
  assert.match(text, /AMBIGUOUS_TASK/);
  assert.match(text, /--if-revision/);
  assert.doesNotMatch(text, /src\/|import |\.sqlite|task-board\.v2\.json/, "不教 Agent 直接读写文件或数据库");
});

test("Codex 与 Antigravity 共用 ~/.agents/skills：按真实目录只装一份，owners 记录两个宿主；sync 从不新增安装", async (t) => {
  const { installer, shared, dataDir } = await fixture(t);
  const synced = await installer().sync();
  assert.deepEqual(synced.results, [], "没装过时同步什么也不做");
  await assert.rejects(stat(join(dataDir, "skills")), { code: "ENOENT" }, "也不碰数据目录");

  const result = await installer().install({ hosts: ["codex", "antigravity"] });
  assert.deepEqual(result.results.map(({ action, hosts }) => [action, hosts]), [["installed", ["antigravity", "codex"]]]);
  assert.match(await readFile(shared, "utf8"), /name: task-board/);
  assertMode(await stat(shared), 0o644);
  const status = await installer().status({ hosts: ["codex", "antigravity"] });
  assert.deepEqual(status.entries.map(({ state, owners }) => [state, owners]), [["installed", ["antigravity", "codex"]]]);
  const manifest = JSON.parse(await readFile(join(dataDir, "skills", "installed.json"), "utf8"));
  assert.deepEqual(Object.keys(manifest.installs[0]).sort(), ["contentHash", "files", "installedAt", "owners", "path", "skill", "version"]);
  assert.deepEqual(Object.keys(manifest.installs[0].files), ["SKILL.md"]);
  assert.equal((await installer().install({ hosts: ["codex"] })).results[0].action, "unchanged");
});

test("T3 Code 按实际启用的 Provider Driver 解析：Codex Driver 复用共享目录，Claude Driver 用实例的 Claude Home，其它 Driver 跳过；不读 secrets", async (t) => {
  const { installer, home, realHome, shared } = await fixture(t, { t3Providers: {
    codex: { driver: "codex", enabled: true },
    claudeWork: { driver: "claudeAgent", enabled: true, displayName: "Claude（工作）", homePath: "~/claude-work" },
    gemini: { driver: "gemini", enabled: true },
    disabledClaude: { driver: "claudeAgent", enabled: false }
  } });
  const status = await installer().status({ hosts: ["t3-code"] });
  assert.deepEqual(status.entries.map(({ path }) => path).sort(), [join(realHome, ".agents", "skills", "task-board"), join(realHome, "claude-work", "skills", "task-board")].sort());
  assert.deepEqual(status.skipped.map(({ provider, driver }) => [provider, driver]), [["gemini", "gemini"]]);
  await installer().install({ hosts: ["t3-code"] });
  assert.match(await readFile(join(home, "claude-work", "skills", "task-board", "SKILL.md"), "utf8"), /name: task-board/);
  assert.match(await readFile(shared, "utf8"), /name: task-board/);
  await assert.rejects(stat(join(home, ".claude")), { code: "ENOENT" }, "没有配置的 Claude Home 不凭空创建");
});

test("用户改过的文件不覆盖；新版本只更新未修改的安装；目录里原有的同名 Skill 不碰", async (t) => {
  const { installer, home, realHome, shared } = await fixture(t, { t3Providers: { claude: { driver: "claudeAgent", enabled: true } } });
  // ~/.claude/skills/task-board 是用户自己的同名 Skill。
  const foreign = join(home, ".claude", "skills", "task-board", "SKILL.md");
  await mkdir(join(home, ".claude", "skills", "task-board"), { recursive: true });
  await writeFile(foreign, "我自己的 Skill");
  const first = await installer().install({ hosts: ["codex", "t3-code"] });
  assert.deepEqual(first.results.map(({ path, action }) => [path.startsWith(join(realHome, ".claude")) ? "claude" : "shared", action]).sort(),
    [["claude", "skipped-foreign"], ["shared", "installed"]]);
  assert.equal(await readFile(foreign, "utf8"), "我自己的 Skill");

  // 新版本：内容变化。未修改的安装随 sync 更新。
  const bundleDir = join(home, "bundle-v2");
  await cp(bundledSkillsDir(), bundleDir, { recursive: true });
  await writeFile(join(bundleDir, "task-board", "SKILL.md"), `${await readFile(join(bundleDir, "task-board", "SKILL.md"), "utf8")}\n新版本说明\n`);
  const updated = await installer({ bundleDir, version: "9.9.9" }).sync();
  assert.deepEqual(updated.results.filter(({ action }) => action !== "skipped-foreign").map(({ action }) => action), ["updated"]);
  assert.match(await readFile(shared, "utf8"), /新版本说明/);

  // 用户改过：再同步、再安装都不覆盖，状态标为 modified。
  await writeFile(shared, "用户改过的内容");
  const bundleDir3 = join(home, "bundle-v3");
  await cp(bundleDir, bundleDir3, { recursive: true });
  await writeFile(join(bundleDir3, "task-board", "SKILL.md"), "第三版");
  assert.equal((await installer({ bundleDir: bundleDir3 }).sync()).results.find(({ path }) => !path.includes(".claude")).action, "kept-modified");
  assert.equal((await installer({ bundleDir: bundleDir3 }).install({ hosts: ["codex"] })).results[0].action, "kept-modified");
  assert.equal(await readFile(shared, "utf8"), "用户改过的内容");
  assert.equal((await installer().status({ hosts: ["codex"] })).entries[0].state, "modified");
});

test("共享目录卸载安全：还有其他宿主在用时保留；最后一个宿主卸载时只删未被修改的文件", async (t) => {
  const { installer, shared, home } = await fixture(t, { t3Providers: { codex: { driver: "codex", enabled: true } } });
  await installer().install({ hosts: ["codex", "antigravity", "t3-code"] });
  let removed = await installer().uninstall({ hosts: ["codex"] });
  assert.deepEqual(removed.results.map(({ action, owners }) => [action, owners]), [["kept-shared", ["antigravity", "t3-code"]]]);
  assert.match(await readFile(shared, "utf8"), /name: task-board/);
  removed = await installer().uninstall({ hosts: ["antigravity", "t3-code"] });
  assert.deepEqual(removed.results.map(({ action }) => action), ["removed"]);
  await assert.rejects(stat(join(home, ".agents", "skills", "task-board")), { code: "ENOENT" }, "空目录一并移除");
  await stat(join(home, ".agents", "skills"));

  // 用户改过的安装：最后一个 owner 卸载时保留文件。
  await installer().install({ hosts: ["codex"] });
  await writeFile(shared, "改过");
  removed = await installer().uninstall({ hosts: ["codex"] });
  assert.deepEqual(removed.results.map(({ action }) => action), ["kept-modified"]);
  assert.equal(await readFile(shared, "utf8"), "改过");
  assert.deepEqual((await installer().status({ hosts: ["codex"] })).entries[0].state, "foreign", "清单不再登记，之后当作用户自己的文件");
});

test("不同路径指向同一真实目录（软链接）时按真实目录去重", async (t) => {
  const { installer, home } = await fixture(t, { env: { AGENT_COMPANION_ANTIGRAVITY_SKILLS_DIR: "gemini" } });
  await mkdir(join(home, ".agents", "skills"), { recursive: true });
  await mkdir(join(home, ".gemini", "config"), { recursive: true });
  await symlink(join(home, ".agents", "skills"), join(home, ".gemini", "config", "skills"));
  const result = await installer().install({ hosts: ["codex", "antigravity"] });
  assert.equal(result.results.length, 1);
  assert.deepEqual(result.results[0].hosts, ["antigravity", "codex"]);
});

test("skills CLI：JSON 只走 stdout，install / uninstall 需要 --host 或 --all，未知宿主报 UNKNOWN_HOST", { timeout: 30_000 }, async (t) => {
  const home = await tempDir(t, "skill-cli-");
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), APPDATA: join(home, "AppData") };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.AGENT_COMPANION_SKILLS_DIR;
  const run = async (...args) => {
    try { const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, "skills", ...args], { env }); return { code: 0, stdout, stderr }; }
    catch (error) { return { code: error.code, stdout: error.stdout, stderr: error.stderr }; }
  };
  const status = await run("status", "--json");
  assert.equal(status.code, 0);
  assert.equal(status.stderr, "");
  assert.equal(JSON.parse(status.stdout).entries[0].state, "missing");
  const missingHost = await run("install", "--json");
  assert.deepEqual([missingHost.code, JSON.parse(missingHost.stdout).error.code], [1, "INVALID_ARGUMENT"]);
  assert.equal(JSON.parse((await run("install", "--host", "vscode", "--json")).stdout).error.code, "UNKNOWN_HOST");
  const installed = await run("install", "--host", "codex", "--json");
  assert.equal(JSON.parse(installed.stdout).results[0].action, "installed");
  assert.equal(JSON.parse((await run("sync", "--json")).stdout).results[0].action, "unchanged");
  assert.equal(JSON.parse((await run("uninstall", "--all", "--json")).stdout).results[0].action, "removed");
});
