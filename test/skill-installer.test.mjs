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

// ---- 符号链接保护、批量失败恢复、清单逐项校验与受管 CLI 入口 ----

import { lstat, readdir, readlink, unlink } from "node:fs/promises";

test("安装后用户把 Skill 目录换成指向外部 / 共享副本的符号链接：status 视为外来，sync 不写穿，uninstall 不删链接目标", async (t) => {
  const { installer, home, shared, dataDir } = await fixture(t);
  await installer().install({ hosts: ["codex"] });
  const skillDir = join(home, ".agents", "skills", "task-board");
  const external = join(home, "shared-copy", "task-board");
  await cp(skillDir, external, { recursive: true });
  const externalText = await readFile(join(external, "SKILL.md"), "utf8");
  await rm(skillDir, { recursive: true });
  await symlink(external, skillDir, "dir");

  assert.equal((await installer().status({ hosts: ["codex"] })).entries[0].state, "foreign", "内容一样也按外来处理");
  const bundleDir = join(home, "bundle-v2");
  await cp(bundledSkillsDir(), bundleDir, { recursive: true });
  await writeFile(join(bundleDir, "task-board", "SKILL.md"), "新版本内容");
  assert.equal((await installer({ bundleDir }).sync()).results[0].action, "skipped-foreign");
  assert.equal(await readFile(join(external, "SKILL.md"), "utf8"), externalText, "不写穿到链接目标");
  const removed = await installer().uninstall({ hosts: ["codex"] });
  assert.deepEqual(removed.results.map(({ action }) => action), ["kept-foreign"]);
  assert.equal(await readFile(join(external, "SKILL.md"), "utf8"), externalText, "不删链接目标里的文件");
  assert.equal((await lstat(skillDir)).isSymbolicLink(), true, "用户的符号链接原样保留");
  const manifest = JSON.parse(await readFile(join(dataDir, "skills", "installed.json"), "utf8"));
  assert.deepEqual(manifest.installs, [], "清单不再登记");
  assert.ok(shared);
});

test("Skill 目录里的单个文件被换成符号链接：视为外来，卸载不删链接目标；安装器也拒绝写穿", async (t) => {
  const { installer, home } = await fixture(t);
  await installer().install({ hosts: ["codex"] });
  const skillFile = join(home, ".agents", "skills", "task-board", "SKILL.md");
  const outside = join(home, "outside.md");
  await writeFile(outside, "外部文件，不能被删");
  await unlink(skillFile);
  await symlink(outside, skillFile);
  assert.equal((await installer().status({ hosts: ["codex"] })).entries[0].state, "foreign");
  assert.equal((await installer().install({ hosts: ["codex"] })).results[0].action, "skipped-foreign");
  assert.deepEqual((await installer().uninstall({ hosts: ["codex"] })).results.map(({ action }) => action), ["kept-foreign"]);
  assert.equal(await readFile(outside, "utf8"), "外部文件，不能被删");
  assert.equal(await readlink(skillFile), outside);
});

test("批量安装中途失败：已完成的目标立即记账，失败目标回滚本次写入；清单与磁盘严格一致，重试后补齐", async (t) => {
  const { installer, home, realHome, dataDir } = await fixture(t, { t3Providers: {
    codex: { driver: "codex", enabled: true }, claude: { driver: "claudeAgent", enabled: true, homePath: "~/claude-home" }
  } });
  const claudeDir = join(realHome, "claude-home", "skills", "task-board");
  const failing = installer({ testHooks: { beforeWrite: ({ path }) => { if (path === claudeDir) throw Object.assign(new Error("磁盘满了"), { code: "ENOSPC" }); } } });
  await assert.rejects(failing.install({ hosts: ["codex", "t3-code"] }), { code: "ENOSPC" });
  const manifest = JSON.parse(await readFile(join(dataDir, "skills", "installed.json"), "utf8"));
  assert.deepEqual(manifest.installs.map(({ path }) => path), [join(realHome, ".agents", "skills", "task-board")], "先完成的目标已记账");
  assert.match(await readFile(join(home, ".agents", "skills", "task-board", "SKILL.md"), "utf8"), /name: task-board/);
  await assert.rejects(stat(claudeDir), { code: "ENOENT" }, "失败目标新建的文件与目录全部回滚");
  await assert.rejects(stat(join(realHome, "claude-home")), { code: "ENOENT" }, "连同为它新建的上级目录");
  // 重试：已完成的不重复写，失败的补上。
  const retry = await installer().install({ hosts: ["codex", "t3-code"] });
  assert.deepEqual(retry.results.map(({ path, action }) => [path === claudeDir ? "claude" : "shared", action]).sort(), [["claude", "installed"], ["shared", "unchanged"]]);
});

test("多文件 Skill 升级到一半失败：已覆盖的文件恢复原文，清单仍是旧版本记录（状态 outdated），与磁盘一致", async (t) => {
  const { installer, home, dataDir } = await fixture(t);
  const v1 = join(home, "bundle-v1");
  await cp(bundledSkillsDir(), v1, { recursive: true });
  await mkdir(join(v1, "task-board", "references"), { recursive: true });
  await writeFile(join(v1, "task-board", "references", "notes.md"), "v1 notes");
  await installer({ bundleDir: v1 }).install({ hosts: ["codex"] });
  const dir = join(home, ".agents", "skills", "task-board");
  const before = { skill: await readFile(join(dir, "SKILL.md"), "utf8"), notes: await readFile(join(dir, "references", "notes.md"), "utf8") };
  const v2 = join(home, "bundle-v2");
  await cp(v1, v2, { recursive: true });
  await writeFile(join(v2, "task-board", "SKILL.md"), `${before.skill}\nv2`);
  await writeFile(join(v2, "task-board", "references", "notes.md"), "v2 notes");
  const failing = installer({ bundleDir: v2, testHooks: { beforeWrite: ({ file }) => { if (file === "references/notes.md") throw new Error("写入中断"); } } });
  await assert.rejects(failing.sync(), /写入中断/);
  assert.deepEqual({ skill: await readFile(join(dir, "SKILL.md"), "utf8"), notes: await readFile(join(dir, "references", "notes.md"), "utf8") }, before, "已经覆盖的 SKILL.md 恢复原文");
  assert.equal((await installer({ bundleDir: v2 }).status({ hosts: ["codex"] })).entries[0].state, "outdated", "清单仍是 v1 记录，磁盘也是 v1");
  const manifest = JSON.parse(await readFile(join(dataDir, "skills", "installed.json"), "utf8"));
  assert.deepEqual(Object.keys(manifest.installs[0].files).sort(), ["SKILL.md", "references/notes.md"]);
  assert.equal((await installer({ bundleDir: v2 }).sync()).results[0].action, "updated");
  assert.equal(await readFile(join(dir, "references", "notes.md"), "utf8"), "v2 notes");
});

test("清单逐项校验：越界路径、不安全文件名、错误哈希、重复记录一律 SKILLS_MANIFEST_CORRUPT，拒绝改写且不碰任何文件", async (t) => {
  const { installer, home, dataDir } = await fixture(t);
  await installer().install({ hosts: ["codex"] });
  const manifestFile = join(dataDir, "skills", "installed.json");
  const good = JSON.parse(await readFile(manifestFile, "utf8"));
  const victim = join(home, "victim.txt");
  await writeFile(victim, "不能被删");
  const record = good.installs[0];
  const tampered = [
    { ...record, path: `${home}/../elsewhere/task-board` },
    { ...record, path: "relative/task-board" },
    { ...record, path: join(home, "victim-dir") },
    { ...record, files: { "../../victim.txt": record.files["SKILL.md"] } },
    { ...record, files: { "/etc/passwd": record.files["SKILL.md"] } },
    { ...record, files: { "SKILL.md": "not-a-hash" } },
    { ...record, skill: "../task-board" },
    { ...record, owners: ["codex", "codex"] }
  ];
  for (const install of tampered) {
    const text = JSON.stringify({ ...good, installs: [install] });
    await writeFile(manifestFile, text);
    await assert.rejects(installer().uninstall({ hosts: ["codex"] }), { code: "SKILLS_MANIFEST_CORRUPT" }, JSON.stringify(install).slice(0, 120));
    await assert.rejects(installer().install({ hosts: ["codex"] }), { code: "SKILLS_MANIFEST_CORRUPT" });
    assert.equal(await readFile(manifestFile, "utf8"), text, "拒绝改写");
  }
  await writeFile(manifestFile, JSON.stringify({ ...good, installs: [record, record] }));
  await assert.rejects(installer().status({ hosts: ["codex"] }), { code: "SKILLS_MANIFEST_CORRUPT" });
  assert.equal(await readFile(victim, "utf8"), "不能被删");
});

test("受管 CLI 入口：安装 Skill 时在数据目录 bin/ 生成可执行的入口，agent-companion 不在 PATH 时 Skill 用它；最后一个安装卸载时移除", { skip: process.platform === "win32" && "POSIX 入口脚本" }, async (t) => {
  const { installer, dataDir } = await fixture(t, { env: { PATH: "/usr/bin:/bin" } });
  const entry = join(dataDir, "bin", "agent-companion");
  const installed = await installer().install({ hosts: ["codex", "antigravity"] });
  assert.deepEqual([installed.cli.path, installed.cli.action, installed.cli.onPath], [entry, "installed", false]);
  assertMode(await stat(entry), 0o755);
  const script = await readFile(entry, "utf8");
  assert.match(script, /^#!\/bin\/sh\n/);
  assert.ok(script.includes(process.execPath) && script.includes("cli.mjs"), "启动的就是当前程序");
  // 真正执行一次：经入口调用控制面（只读命令）。
  const { stdout } = await execFileAsync(entry, ["board", "--describe"], { env: { ...process.env, HOME: dataDir } });
  assert.ok(JSON.parse(stdout).actions.some((action) => action.name === "list"));
  const status = await installer().status({ hosts: ["codex"] });
  assert.deepEqual(status.cli, { onPath: false, entry });
  assert.equal((await installer().sync()).cli.action, "unchanged");
  // 还有 owner 时保留；最后一个安装卸载后移除入口与空的 bin/。
  await installer().uninstall({ hosts: ["codex"] });
  await stat(entry);
  const removed = await installer().uninstall({ hosts: ["antigravity"] });
  assert.equal(removed.cli.action, "removed");
  await assert.rejects(stat(join(dataDir, "bin")), { code: "ENOENT" });
  // 用户改过的入口：卸载时保留。
  await installer().install({ hosts: ["codex"] });
  await writeFile(entry, "#!/bin/sh\necho 我自己的入口\n");
  assert.equal((await installer().uninstall({ hosts: ["codex"] })).cli.action, "kept-modified");
  assert.match(await readFile(entry, "utf8"), /我自己的入口/);
  assert.deepEqual((await readdir(join(dataDir, "skills"))).filter((name) => name.endsWith(".tmp")), []);
});

// ---- Stage 1 CR 第 2 轮回归 ----

test("上级 skills/ 被换成指向共享副本的符号链接：卸载不删链接目标里的文件；清单改成任意同名绝对目录同样不删", async (t) => {
  const { installer, home, realHome, dataDir } = await fixture(t);
  await installer().install({ hosts: ["codex"] });
  const skillsDir = join(home, ".agents", "skills");
  const sharedCopy = join(home, "shared-skills");
  await cp(skillsDir, sharedCopy, { recursive: true });
  await rm(skillsDir, { recursive: true });
  await symlink(sharedCopy, skillsDir, "dir");
  const sharedFile = join(sharedCopy, "task-board", "SKILL.md");
  const sharedText = await readFile(sharedFile, "utf8");
  const removed = await installer().uninstall({ hosts: ["codex"] });
  assert.deepEqual(removed.results.map(({ action }) => action), ["kept-unmanaged"]);
  assert.equal(await readFile(sharedFile, "utf8"), sharedText, "共享副本里内容相同的文件也不删");
  // 确认不了的目录保留为待清理登记（Stage 2 CR P1-16），不再直接丢掉登记。
  assert.deepEqual(JSON.parse(await readFile(join(dataDir, "skills", "installed.json"), "utf8")).installs.map(({ owners, pendingCleanup }) => [owners, pendingCleanup]), [[[], true]]);

  // 清单被改成指向任意位置的同名目录（内容与我们装的完全一样）：不在任何受管根下，一律不删。
  await rm(skillsDir);
  await installer().install({ hosts: ["codex"] });
  const manifestFile = join(dataDir, "skills", "installed.json");
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  const elsewhere = join(realHome, "Documents", "task-board");
  await cp(join(realHome, ".agents", "skills", "task-board"), elsewhere, { recursive: true });
  manifest.installs.push({ ...manifest.installs[0], path: elsewhere });
  await writeFile(manifestFile, JSON.stringify(manifest));
  const result = await installer().uninstall({ hosts: ["codex"] });
  assert.deepEqual(result.results.map(({ path, action }) => [path === elsewhere ? "elsewhere" : "managed", action]).sort(), [["elsewhere", "kept-unmanaged"], ["managed", "removed"]]);
  assert.match(await readFile(join(elsewhere, "SKILL.md"), "utf8"), /name: task-board/, "任意同名目录里的文件原样保留");
});

test("清单持久化失败（ENOSPC）纳入同一目标的回滚：新装的文件清掉、升级覆盖的文件恢复原文，磁盘与清单一致", async (t) => {
  const { installer, home, dataDir } = await fixture(t);
  const skillDir = join(home, ".agents", "skills", "task-board");
  const manifestFile = join(dataDir, "skills", "installed.json");
  const noSpace = { beforePersist: () => { throw Object.assign(new Error("磁盘满了"), { code: "ENOSPC" }); } };
  await assert.rejects(installer({ testHooks: noSpace }).install({ hosts: ["codex"] }), { code: "ENOSPC" });
  await assert.rejects(stat(skillDir), { code: "ENOENT" }, "没记账的新文件与新建目录全部清理");
  await assert.rejects(stat(manifestFile), { code: "ENOENT" });

  await installer().install({ hosts: ["codex"] });
  const before = await readFile(join(skillDir, "SKILL.md"), "utf8");
  const manifestBefore = await readFile(manifestFile, "utf8");
  const v2 = join(home, "bundle-v2");
  await cp(bundledSkillsDir(), v2, { recursive: true });
  await writeFile(join(v2, "task-board", "SKILL.md"), `${before}\nv2`);
  await mkdir(join(v2, "task-board", "references"), { recursive: true });
  await writeFile(join(v2, "task-board", "references", "extra.md"), "v2 新增");
  await assert.rejects(installer({ bundleDir: v2, testHooks: noSpace }).sync(), { code: "ENOSPC" });
  assert.equal(await readFile(join(skillDir, "SKILL.md"), "utf8"), before, "覆盖的文件恢复原文");
  await assert.rejects(stat(join(skillDir, "references")), { code: "ENOENT" }, "新增的文件与目录清理");
  assert.equal(await readFile(manifestFile, "utf8"), manifestBefore, "清单保持旧版本");
  assert.equal((await installer({ bundleDir: v2 }).status({ hosts: ["codex"] })).entries[0].state, "outdated");
});

test("sync 遇到新版本新增、但用户已经放了同名文件：按外来文件保留不覆盖、不登记，卸载也不删", async (t) => {
  const { installer, home, dataDir } = await fixture(t);
  await installer().install({ hosts: ["codex"] });
  const skillDir = join(home, ".agents", "skills", "task-board");
  await mkdir(join(skillDir, "references"), { recursive: true });
  await writeFile(join(skillDir, "references", "notes.md"), "我自己的笔记");
  const v2 = join(home, "bundle-v2");
  await cp(bundledSkillsDir(), v2, { recursive: true });
  await writeFile(join(v2, "task-board", "SKILL.md"), `${await readFile(join(skillDir, "SKILL.md"), "utf8")}\nv2`);
  await mkdir(join(v2, "task-board", "references"), { recursive: true });
  await writeFile(join(v2, "task-board", "references", "notes.md"), "v2 自带的笔记");
  const synced = await installer({ bundleDir: v2 }).sync();
  assert.deepEqual(synced.results.map(({ action, keptFiles }) => [action, keptFiles]), [["updated", ["references/notes.md"]]]);
  assert.equal(await readFile(join(skillDir, "references", "notes.md"), "utf8"), "我自己的笔记", "不覆盖用户文件");
  assert.match(await readFile(join(skillDir, "SKILL.md"), "utf8"), /v2$/);
  const record = JSON.parse(await readFile(join(dataDir, "skills", "installed.json"), "utf8")).installs[0];
  assert.deepEqual(Object.keys(record.files), ["SKILL.md"], "外来文件不登记");
  assert.equal((await installer({ bundleDir: v2 }).sync()).results[0].action, "unchanged");
  assert.deepEqual((await installer({ bundleDir: v2 }).uninstall({ hosts: ["codex"] })).results.map(({ action }) => action), ["removed"]);
  assert.equal(await readFile(join(skillDir, "references", "notes.md"), "utf8"), "我自己的笔记", "卸载不删用户文件");
  await assert.rejects(stat(join(skillDir, "SKILL.md")), { code: "ENOENT" });
});

// ---- Stage 2 CR P1-16 ----

test("受管 CLI 入口与 Skill 同一套回滚：入口写好后清单写不进去时入口被撤销，下次安装照常装上而不是当成外来文件跳过", { skip: process.platform === "win32" && "POSIX 入口脚本" }, async (t) => {
  const { installer, dataDir } = await fixture(t, { env: { PATH: "/usr/bin:/bin" } });
  const entry = join(dataDir, "bin", "agent-companion");
  // 只让「登记入口」那一次持久化失败（Skill 本身的记账照常成功）。
  let failed = false;
  const failOnEntry = { beforePersist: ({ manifest }) => {
    if (manifest.entry && !failed) { failed = true; throw Object.assign(new Error("磁盘满了"), { code: "ENOSPC" }); }
  } };
  await assert.rejects(installer({ testHooks: failOnEntry }).install({ hosts: ["codex"] }), { code: "ENOSPC" });
  await assert.rejects(stat(entry), { code: "ENOENT" }, "没记账的入口被撤销");
  await assert.rejects(stat(join(dataDir, "bin")), { code: "ENOENT" }, "新建的 bin/ 一起清理");
  const manifest = JSON.parse(await readFile(join(dataDir, "skills", "installed.json"), "utf8"));
  assert.equal(manifest.entry, undefined);
  const again = await installer().install({ hosts: ["codex"] });
  assert.equal(again.cli.action, "installed", "下次安装照常装上入口，不是 skipped-foreign");

  // 卸载时入口删掉后清单写不进去：入口放回原处，清单仍记着它。
  let failRemove = false;
  const failOnRemove = { beforePersist: ({ manifest: next }) => {
    if (!next.entry && next.installs.length === 0 && !failRemove) { failRemove = true; throw Object.assign(new Error("磁盘满了"), { code: "ENOSPC" }); }
  } };
  await assert.rejects(installer({ testHooks: failOnRemove }).uninstall({ hosts: ["codex"] }), { code: "ENOSPC" });
  await stat(entry);
  assert.ok(JSON.parse(await readFile(join(dataDir, "skills", "installed.json"), "utf8")).entry, "清单仍记着入口");
  assert.equal((await installer().uninstall({ hosts: ["codex"] })).cli.action, "removed");
});

test("T3 Provider 停用后卸载：确认不了受管目录时不删文件、保留待清理登记；Provider 恢复后再卸载才清理", async (t) => {
  const claudeHome = "claude-home";
  const { installer, home, dataDir } = await fixture(t, { t3Providers: {
    claude: { driver: "claudeAgent", enabled: true, usageAccess: "allowed", config: { homePath: `~/${claudeHome}` } }
  } });
  const settingsFile = join(home, ".t3", "userdata", "settings.json");
  const installed = await installer().install({ hosts: ["t3-code"] });
  assert.deepEqual(installed.results.map(({ action }) => action), ["installed"]);
  const skillFile = join(home, claudeHome, "skills", "task-board", "SKILL.md");
  const text = await readFile(skillFile, "utf8");
  // Provider 停用：它的 Skill 目录不再在受管根里。
  await writeFile(settingsFile, JSON.stringify({ providerInstances: { claude: { driver: "claudeAgent", enabled: false, usageAccess: "allowed", config: { homePath: `~/${claudeHome}` } } } }));
  const removed = await installer().uninstall({ hosts: ["t3-code"] });
  assert.deepEqual(removed.results.map(({ action }) => action), ["kept-unmanaged"]);
  assert.equal(await readFile(skillFile, "utf8"), text, "确认不了是受管目录：一个文件也不删");
  const manifestFile = join(dataDir, "skills", "installed.json");
  const pending = JSON.parse(await readFile(manifestFile, "utf8")).installs;
  assert.deepEqual(pending.map(({ owners, pendingCleanup }) => [owners, pendingCleanup]), [[[], true]], "登记保留为待清理");
  assert.deepEqual((await installer().uninstall({ hosts: ["t3-code"] })).results, [], "仍确认不了时安静保留，不重复报告");
  // Provider 恢复：同样的检查通过后清理掉，登记也随之撤销。
  await writeFile(settingsFile, JSON.stringify({ providerInstances: { claude: { driver: "claudeAgent", enabled: true, usageAccess: "allowed", config: { homePath: `~/${claudeHome}` } } } }));
  const cleaned = await installer().uninstall({ hosts: ["codex"] });
  assert.deepEqual(cleaned.results.map(({ action }) => action), ["removed"]);
  await assert.rejects(stat(skillFile), { code: "ENOENT" });
  assert.deepEqual(JSON.parse(await readFile(manifestFile, "utf8")).installs, []);
});

// ---- Stage 2 终审 P1-16：入口删不掉 / 撤不回时不吞错 ----

async function withUnlinkFailure(t, shouldFail) {
  const { createRequire, syncBuiltinESMExports } = await import("node:module");
  const fsp = createRequire(import.meta.url)("node:fs/promises");
  const original = fsp.unlink;
  fsp.unlink = function patched(path, ...rest) {
    if (shouldFail(String(path))) return Promise.reject(Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${path}'`), { code: "EBUSY", path: String(path) }));
    return original.call(this, path, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => { fsp.unlink = original; syncBuiltinESMExports(); });
}

test("卸载最后一个安装时 CLI 入口删不掉（EBUSY）：受管登记保留，显式报 SKILL_ENTRY_FAILED；之后照常删除", { skip: process.platform === "win32" && "POSIX 入口脚本" }, async (t) => {
  const { installer, dataDir } = await fixture(t, { env: { PATH: "/usr/bin:/bin" } });
  const entry = join(dataDir, "bin", "agent-companion");
  await installer().install({ hosts: ["codex"] });
  let busy = true;
  await withUnlinkFailure(t, (path) => busy && path === entry);
  await assert.rejects(installer().uninstall({ hosts: ["codex"] }), (error) => error.code === "SKILL_ENTRY_FAILED" && error.reason === "EBUSY");
  await stat(entry);
  const manifest = JSON.parse(await readFile(join(dataDir, "skills", "installed.json"), "utf8"));
  assert.ok(manifest.entry, "入口还在：受管登记保留，不会变成没记账的外来文件");
  assert.deepEqual(manifest.installs, [], "Skill 本身的卸载照常记账");
  busy = false;
  const retried = await installer().uninstall({ hosts: ["codex"] });
  assert.equal(retried.cli.action, "removed", "占用解除后再卸载照常删除");
  await assert.rejects(stat(entry), { code: "ENOENT" });
});

test("安装时入口写好、清单写不进去、入口又撤不回去：内存里保留新的受管登记并显式报错，不吞掉回滚失败", { skip: process.platform === "win32" && "POSIX 入口脚本" }, async (t) => {
  const { installer, dataDir } = await fixture(t, { env: { PATH: "/usr/bin:/bin" } });
  const entry = join(dataDir, "bin", "agent-companion");
  let failures = 0;
  const failOnce = { beforePersist: ({ manifest }) => {
    if (manifest.entry && failures === 0) { failures += 1; throw Object.assign(new Error("磁盘满了"), { code: "ENOSPC" }); }
  } };
  await withUnlinkFailure(t, (path) => path === entry);
  await assert.rejects(installer({ testHooks: failOnce }).install({ hosts: ["codex"] }), { code: "SKILL_ENTRY_FAILED" });
  await stat(entry);
  // 事务收尾时再落盘一次（这次成功）：磁盘上的入口有登记，下次不会被当成外来文件跳过。
  const manifest = JSON.parse(await readFile(join(dataDir, "skills", "installed.json"), "utf8"));
  assert.ok(manifest.entry, "撤不回的入口仍有受管登记");
  assert.equal((await installer().sync()).cli.action, "unchanged");
});

test("skills 命令：SKILL_ENTRY_FAILED 用写死的安全模板输出，不带路径", async () => {
  const { errorPayload } = await import("../src/commands/cli-errors.mjs");
  const error = Object.assign(new Error("受管 CLI 入口没能删除或恢复，登记已保留"), { code: "SKILL_ENTRY_FAILED", reason: "EBUSY", cause: new Error("EBUSY /Users/Foo Bar/x") });
  const payload = errorPayload(error, { codes: ["SKILL_ENTRY_FAILED"] });
  assert.equal(payload.code, "SKILL_ENTRY_FAILED");
  assert.match(payload.message, /^受管 CLI 入口没能删除或恢复/);
  assert.ok(!payload.message.includes("/"));
});
