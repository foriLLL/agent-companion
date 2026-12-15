import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, chmod, lstat, mkdir, open, readdir, readFile, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { withFileLock } from "../core/fs/file-lock.mjs";
import { replaceFile } from "../core/fs/replace-file.mjs";
import { searchPathCandidates } from "../platform/paths.mjs";
import { cliProgramArguments } from "./cli-entry.mjs";

/**
 * 独立 Agent Skill 的安装器（与 Core 运行时无关：只复制随包分发的 skills/<name>/ 文件）。
 *
 * - 目标目录由各宿主适配器解析（`resolveSkillTargets`），多个宿主指向同一个真实目录时只装一份，owners 记录全部宿主；
 * - 清单 `<数据目录>/skills/installed.json` 记录 `{ skill, path, owners, version, contentHash, files }`，逐项严格校验
 *   （结构、Skill 名、绝对且规范的路径、文件名不越出 Skill 目录、哈希格式），任何一项不合法都拒绝改写；
 * - 用户改过的文件不覆盖（与清单里的哈希不符即视为用户修改）；目录里本来就有、不是我们装的同名 Skill 一律不碰；
 * - 符号链接一律按 lstat 判断：Skill 目录或其中的路径被用户换成符号链接（例如指向外部 / 共享副本）时视为外来，
 *   不写穿、不删穿，绝不改动链接目标里的文件；
 * - 批量安装 / 同步按目标逐个落盘并立即记账：某个目标写到一半失败时回滚它这次的写入（新建的删掉、覆盖的恢复原文），
 *   之前已完成的目标照常留在清单里，清单与磁盘严格一致；
 * - 卸载只移除指定宿主的 owner，还有其他 owner 时不删文件；没有 owner 了也只删我们写入且未被修改的文件。
 * - 受管 CLI 入口：有安装时在数据目录 `bin/agent-companion`（Windows 为 `.cmd`）放一个启动本程序的小脚本，
 *   `agent-companion` 不在 PATH 上时 Skill 按固定位置找到它；同样按哈希记账，最后一个安装卸载时移除。
 */

export const SKILLS_MANIFEST_VERSION = 1;
const SKILL_NAME = /^[a-z][a-z0-9-]{0,63}$/;
const HOST_ID = /^[a-z][a-z0-9-]*$/;
const FILE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_SKILL_FILE = 256 * 1024;
export const CLI_ENTRY_NAME = "agent-companion";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const corruptManifest = (reason) => Object.assign(new Error(`Skill 安装清单无法识别（${reason}），已拒绝改写`), { code: "SKILLS_MANIFEST_CORRUPT" });
const unsafeTarget = (path, reason) => Object.assign(new Error(`Skill 目标 ${path} ${reason}，已拒绝写入`), { code: "SKILL_TARGET_UNSAFE", path });
// 受管 CLI 入口删不掉 / 撤不回（EBUSY、EPERM …）：受管登记保留，显式报告（消息不含路径，原因放在 cause / reason）。
const entryFailure = (error, cause = error) => Object.assign(new Error("受管 CLI 入口没能删除或恢复，登记已保留"), {
  code: "SKILL_ENTRY_FAILED", reason: typeof error?.code === "string" ? error.code : null, cause
});
// 文件已经不在：删除的目的已经达到。
const unlinkIfPresent = (path) => unlink(path).catch((error) => { if (error?.code !== "ENOENT") throw error; });

export function skillsManifestPath(dataDir) {
  return join(dataDir, "skills", "installed.json");
}

/** 受管 CLI 入口的位置（数据目录下 bin/）。 */
export function managedCliEntryPath(dataDir, { platform = process.platform } = {}) {
  return join(dataDir, "bin", platform === "win32" ? `${CLI_ENTRY_NAME}.cmd` : CLI_ENTRY_NAME);
}

/** 随包分发的 skills/ 目录：仓库根、单文件后端同级，或环境变量覆盖。 */
export function bundledSkillsDir({ env = process.env, execPath = process.execPath, moduleUrl = import.meta.url } = {}) {
  if (env.AGENT_COMPANION_SKILLS_DIR) return env.AGENT_COMPANION_SKILLS_DIR;
  if (/\$bunfs|~BUN/.test(moduleUrl)) return join(dirname(execPath), "skills");
  return fileURLToPath(new URL("../../skills/", moduleUrl));
}

async function listFiles(dir, base = dir) {
  const files = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    if (entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await listFiles(path, base));
    else if (entry.isFile()) files.push(relative(base, path).split(sep).join("/"));
  }
  return files;
}

/** 读取随包分发的全部 Skill：每个子目录一个，必须有 SKILL.md。 */
export async function readSkillBundle(dir) {
  const skills = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    if (!entry.isDirectory() || !SKILL_NAME.test(entry.name)) continue;
    const root = join(dir, entry.name);
    const names = await listFiles(root);
    if (!names.includes("SKILL.md")) continue;
    const files = [];
    for (const name of names) {
      if (!FILE_NAME.test(name)) throw new Error(`Skill ${entry.name} 的文件名 ${name} 不安全`);
      const content = await readFile(join(root, name));
      if (content.length > MAX_SKILL_FILE) throw new Error(`Skill ${entry.name} 的 ${name} 超过 256 KiB`);
      files.push({ name, content, hash: sha256(content) });
    }
    skills.push({ name: entry.name, files, contentHash: sha256(files.map(({ name, hash }) => `${name}:${hash}`).join("\n")) });
  }
  return skills;
}

function emptyManifest() {
  return { version: SKILLS_MANIFEST_VERSION, installs: [] };
}

/** Skill 内的相对文件名：只允许安全字符，不能是绝对路径、不能含 `..` 或空段，拼接后必须仍在 Skill 目录内。 */
function safeFileName(root, name) {
  if (typeof name !== "string" || !FILE_NAME.test(name) || name.split("/").some((part) => part === "." || part === "..")) return false;
  const target = resolve(root, ...name.split("/"));
  return target.startsWith(`${root}${sep}`);
}

/** 清单里一条安装记录的严格校验：路径必须绝对且规范、末段就是 Skill 名，文件名不越界，哈希格式正确。 */
function validateRecord(record, index) {
  const where = `installs[${index}]`;
  if (!record || typeof record !== "object" || Array.isArray(record)) throw corruptManifest(`${where} 不是对象`);
  if (typeof record.skill !== "string" || !SKILL_NAME.test(record.skill)) throw corruptManifest(`${where}.skill 无效`);
  if (typeof record.path !== "string" || !isAbsolute(record.path) || resolve(record.path) !== record.path || basename(record.path) !== record.skill) {
    throw corruptManifest(`${where}.path 无效`);
  }
  if (!Array.isArray(record.owners) || !record.owners.every((owner) => typeof owner === "string" && HOST_ID.test(owner))
    || new Set(record.owners).size !== record.owners.length) throw corruptManifest(`${where}.owners 无效`);
  if (!record.files || typeof record.files !== "object" || Array.isArray(record.files) || Object.keys(record.files).length === 0) throw corruptManifest(`${where}.files 无效`);
  for (const [name, hash] of Object.entries(record.files)) {
    if (!safeFileName(record.path, name) || typeof hash !== "string" || !SHA256.test(hash)) throw corruptManifest(`${where}.files 含不安全的条目`);
  }
  if (typeof record.contentHash !== "string" || !SHA256.test(record.contentHash)) throw corruptManifest(`${where}.contentHash 无效`);
  if (record.version !== undefined && record.version !== null && typeof record.version !== "string") throw corruptManifest(`${where}.version 无效`);
  if (record.installedAt !== undefined && !Number.isSafeInteger(record.installedAt)) throw corruptManifest(`${where}.installedAt 无效`);
  if (record.pendingCleanup !== undefined && (record.pendingCleanup !== true || record.owners.length !== 0)) throw corruptManifest(`${where}.pendingCleanup 无效`);
}

/** 清单里还有宿主在用的安装（待清理登记不算）：决定是否保留受管 CLI 入口、同步是否有事可做。 */
const hasActiveInstalls = (manifest) => manifest.installs.some((record) => record.owners.length > 0);

async function readManifest(path, { dataDir, platform }) {
  let text;
  try { text = await readFile(path, "utf8"); } catch (error) { if (error?.code === "ENOENT") return emptyManifest(); throw error; }
  let data;
  try { data = JSON.parse(text); } catch { throw corruptManifest("不是有效 JSON"); }
  if (!data || typeof data !== "object" || data.version !== SKILLS_MANIFEST_VERSION || !Array.isArray(data.installs)) throw corruptManifest("版本或结构不符");
  data.installs.forEach(validateRecord);
  const keys = new Set(data.installs.map((record) => `${record.skill}\0${record.path}`));
  if (keys.size !== data.installs.length) throw corruptManifest("installs 含重复记录");
  if (data.entry !== undefined) {
    const expected = managedCliEntryPath(dataDir, { platform });
    if (!data.entry || data.entry.path !== expected || typeof data.entry.hash !== "string" || !SHA256.test(data.entry.hash)) throw corruptManifest("entry 无效");
  }
  return data;
}

async function writeAtomic(path, content, mode) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}-${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporary, "wx", mode);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = null;
    await replaceFile(temporary, path);
    await chmod(path, mode);
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/** 目标目录的真实路径（不存在时取最近一级存在的祖先的真实路径再拼回），用于识别指向同一处的多个目录。 */
async function canonicalPath(path) {
  const absolute = resolve(path);
  const missing = [];
  let current = absolute;
  while (true) {
    try { return join(await realpath(current), ...missing.reverse()); }
    catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(basename(current));
      current = parent;
    }
  }
}

async function lstatOrNull(path) {
  try { return await lstat(path); } catch (error) { if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null; throw error; }
}

/**
 * Skill 目录里某个文件的真实状态（不跟随符号链接）：从 Skill 目录逐级 lstat，任一级是符号链接或类型不对都算不安全。
 * 返回 `{ kind: "missing" | "file" | "unsafe", hash? }`。
 */
async function inspectManagedFile(root, name) {
  let current = root;
  const parts = name.split("/");
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const info = await lstatOrNull(current);
    if (!info) return { kind: "missing" };
    if (info.isSymbolicLink()) return { kind: "unsafe" };
    if (index < parts.length - 1 ? !info.isDirectory() : !info.isFile()) return { kind: "unsafe" };
  }
  return { kind: "file", hash: sha256(await readFile(current)) };
}

/** Skill 目录本身：不存在、真实目录，或被换成了符号链接 / 其它类型（外来，一律不碰）。 */
async function skillDirKind(path) {
  const info = await lstatOrNull(path);
  if (!info) return "missing";
  return info.isDirectory() && !info.isSymbolicLink() ? "directory" : "foreign";
}

/**
 * 卸载前确认登记的 Skill 目录仍归我们管：父目录必须是当前某个宿主解析出的受管根（规范化真实路径），
 * 清单里任意位置的同名绝对目录一律不认（unmanaged）；目录本身是真实目录、且真实路径就是登记路径
 * （任一级祖先——例如上级 skills/——被换成指向共享副本的符号链接时真实路径会变，视为外来）。
 * 返回 `{ kind: "unmanaged" | "missing" | "foreign" | "directory", identity? }`，identity 供删除时逐个复核。
 */
async function managedSkillDir(path, managedRoots) {
  if (!managedRoots.has(dirname(path))) return { kind: "unmanaged" };
  const info = await lstatOrNull(path);
  if (!info) return { kind: "missing" };
  if (info.isSymbolicLink() || !info.isDirectory()) return { kind: "foreign" };
  if (await realpath(path).catch(() => null) !== path) return { kind: "foreign" };
  return { kind: "directory", identity: { dev: info.dev, ino: info.ino } };
}

/** 删除前复核：Skill 目录仍是同一个真实目录（inode 未变、真实路径未变），没有被并发替换。 */
async function sameSkillDir(path, identity) {
  const info = await lstatOrNull(path);
  if (!info || info.isSymbolicLink() || !info.isDirectory() || info.dev !== identity.dev || info.ino !== identity.ino) return false;
  return await realpath(path).catch(() => null) === path;
}

/** 已安装目录相对清单的状态：missing / installed / outdated / modified / foreign。 */
async function installState(record, skill, path) {
  const kind = await skillDirKind(path);
  if (kind === "missing") return "missing";
  if (kind === "foreign" || !record) return "foreign";
  for (const [name, hash] of Object.entries(record.files)) {
    const file = await inspectManagedFile(path, name);
    if (file.kind === "unsafe") return "foreign";
    if (file.kind !== "file" || file.hash !== hash) return "modified";
  }
  return record.contentHash === skill.contentHash ? "installed" : "outdated";
}

/**
 * 逐级建立（或确认）真实目录：root 是已规范化（realpath）的目标根，缺失时连同祖先一起建立；root 之下逐级 lstat，
 * 任一级是符号链接或不是目录都拒绝。本次新建的目录按建立顺序记入 created（回滚用）。
 */
async function ensureRealDirectory(root, path, created) {
  if (!await lstatOrNull(root)) {
    const first = await mkdir(root, { recursive: true, mode: 0o755 });
    if (first) {
      const chain = [];
      for (let current = root; ; current = dirname(current)) { chain.unshift(current); if (current === first || dirname(current) === current) break; }
      created.push(...chain);
    }
  }
  const rootInfo = await lstat(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw unsafeTarget(root, "是符号链接或不是目录");
  let current = root;
  for (const part of relative(root, path).split(sep).filter(Boolean)) {
    current = join(current, part);
    const info = await lstatOrNull(current);
    if (!info) {
      try { await mkdir(current, { mode: 0o755 }); created.push(current); continue; }
      catch (error) { if (error?.code !== "EEXIST") throw error; }
    }
    const again = info ?? await lstat(current);
    if (again.isSymbolicLink() || !again.isDirectory()) throw unsafeTarget(current, "是符号链接或不是目录");
  }
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

/** 受管 CLI 入口脚本：只负责以原样参数启动本程序。 */
export function cliEntryScript(program, { platform = process.platform } = {}) {
  if (platform === "win32") {
    if (program.some((arg) => /["%\r\n]/.test(arg))) throw new Error("CLI 入口路径含有无法安全写入 .cmd 的字符");
    return `@echo off\r\nrem Agent Companion 受管 CLI 入口：由 agent-companion skills install / sync 生成，最后一个 Skill 卸载时移除。\r\n${program.map((arg) => `"${arg}"`).join(" ")} %*\r\n`;
  }
  return `#!/bin/sh\n# Agent Companion 受管 CLI 入口：由 agent-companion skills install / sync 生成，最后一个 Skill 卸载时移除。\nexec ${program.map(shellQuote).join(" ")} "$@"\n`;
}

/**
 * hosts：`[{ id, resolveSkillTargets }]`（来自控制面宿主注册表）。resolveSkillTargets({ home, env }) 返回
 * `[{ root, label }]`，可带 skipped（无法安装的原因）。testHooks 只供测试注入写入失败。
 */
export function createSkillInstaller({
  dataDir, hosts, bundleDir = bundledSkillsDir(), version, home, env = process.env, now = Date.now, lockTimeoutMs = 5000,
  platform = process.platform, program = null, testHooks = null
}) {
  if (!dataDir) throw new TypeError("Skill 安装器需要数据目录");
  const manifestPath = skillsManifestPath(dataDir);
  const entryPath = managedCliEntryPath(dataDir, { platform });
  const hostById = new Map(hosts.map((host) => [host.id, host]));
  const load = () => readManifest(manifestPath, { dataDir, platform });

  function selectHosts(ids) {
    const selected = ids ?? [...hostById.keys()];
    return selected.map((id) => {
      const host = hostById.get(id);
      if (!host) throw Object.assign(new Error(`未知宿主：${id}`), { code: "UNKNOWN_HOST", hostId: id });
      return host;
    });
  }

  /** 按真实路径合并各宿主的目标目录：Map<canonicalRoot, { root, labels, owners }>，另附跳过原因。 */
  async function plan(hostIds) {
    const roots = new Map();
    const skipped = [];
    for (const host of selectHosts(hostIds)) {
      const targets = await host.resolveSkillTargets({ home, env });
      for (const entry of targets.skipped ?? []) skipped.push({ host: host.id, ...entry });
      for (const target of targets) {
        const canonical = await canonicalPath(target.root);
        const slot = roots.get(canonical) ?? { root: canonical, labels: [], owners: new Set() };
        slot.labels.push(target.label);
        slot.owners.add(host.id);
        roots.set(canonical, slot);
      }
    }
    return { roots, skipped };
  }

  async function bundle() {
    return readSkillBundle(bundleDir);
  }

  /**
   * 写入一个目标的全部文件；中途失败时回滚本次写入：新建的文件删掉、覆盖的文件恢复原文、新建的目录删掉。
   * 目标路径上任何一级是符号链接都拒绝（不写穿到链接目标）。
   * 更新已登记的安装时，新版本新增、但磁盘上已有同名文件（没登记过，是用户自己放的）：按外来文件保留，不覆盖也不登记，
   * 卸载时也就不会删它。返回 `{ kept, rollback }`：kept 是这样保留下来的文件名；rollback 撤销本次写入
   * （清单持久化失败时调用，保证磁盘上不留没记账的文件）。
   */
  async function writeSkill(skill, path, record) {
    const created = [];
    const journal = [];
    const kept = [];
    const registered = record?.files ?? {};
    const rollback = async () => {
      for (const { target, previous } of journal.splice(0).reverse()) {
        if (previous) await writeAtomic(target, previous.content, previous.mode).catch(() => {});
        else await rm(target, { force: true }).catch(() => {});
      }
      for (const dir of created.splice(0).reverse()) await rmdir(dir).catch(() => {});
    };
    try {
      await ensureRealDirectory(dirname(path), path, created);
      for (const file of skill.files) {
        const target = join(path, ...file.name.split("/"));
        await ensureRealDirectory(path, dirname(target), created);
        const current = await lstatOrNull(target);
        if (current && (current.isSymbolicLink() || !current.isFile())) throw unsafeTarget(target, "是符号链接或不是普通文件");
        if (current && !Object.hasOwn(registered, file.name)) { kept.push(file.name); continue; }
        journal.push({ target, previous: current ? { content: await readFile(target), mode: current.mode & 0o777 } : null });
        await testHooks?.beforeWrite?.({ skill: skill.name, path, file: file.name });
        await writeAtomic(target, file.content, 0o644);
      }
    } catch (error) {
      await rollback();
      throw error;
    }
    return { kept, rollback };
  }

  /**
   * 只删我们写入且未被修改的普通文件；Skill 目录或任一级是符号链接时一个也不删（不删穿到链接目标）。
   * 每删一个文件 / 目录前复核 Skill 目录身份（identity 来自 managedSkillDir），期间被替换就停下。
   */
  async function removeSkillFiles(record, path, identity) {
    for (const [name, hash] of Object.entries(record.files)) {
      if (!await sameSkillDir(path, identity)) return false;
      const file = await inspectManagedFile(path, name);
      if (file.kind === "file" && file.hash === hash) await unlink(join(path, ...name.split("/")));
    }
    // 只删我们留下的空目录，用户放进去的其它文件原样保留。
    // 由深到浅，Skill 目录本身最后（去重后它最短）。
    const dirs = [...new Set([...Object.keys(record.files).map((name) => dirname(join(path, ...name.split("/")))), path])].sort((a, b) => b.length - a.length);
    for (const dir of dirs) {
      if (!await sameSkillDir(path, identity)) return false;
      if (dir === path || (await lstatOrNull(dir))?.isDirectory()) await rmdir(dir).catch(() => {});
    }
    return true;
  }

  // 清单在跨进程锁内读改写；内容有变化时立即落盘（批量操作里每完成一个目标就记一次账）。
  function transaction(operation) {
    return withFileLock(manifestPath, async () => {
      const manifest = await load();
      let saved = JSON.stringify(manifest);
      const persist = async () => {
        const text = JSON.stringify(manifest);
        if (text === saved) return;
        await testHooks?.beforePersist?.({ manifest });
        await writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 0o600);
        saved = text;
      };
      try { return await operation(manifest, persist); }
      finally { await persist(); }
    }, { timeoutMs: lockTimeoutMs });
  }

  const recordFor = (manifest, skill, path) => manifest.installs.find((entry) => entry.skill === skill && entry.path === path) ?? null;

  /** 受管 CLI 入口的期望内容与当前状态。 */
  async function cliEntryStatus(manifest) {
    const content = cliEntryScript(cliProgramArguments({ program: program ?? env.AGENT_COMPANION_AGENT_PROGRAM }), { platform });
    const file = await lstatOrNull(entryPath);
    const hash = file?.isFile() && !file.isSymbolicLink() ? sha256(await readFile(entryPath)) : null;
    let onPath = false;
    for (const candidate of searchPathCandidates(platform === "win32" ? [`${CLI_ENTRY_NAME}.cmd`, `${CLI_ENTRY_NAME}.exe`] : [CLI_ENTRY_NAME], { platform, env })) {
      if (candidate === entryPath) continue;
      try { await access(candidate, fsConstants.X_OK); onPath = true; break; } catch {}
    }
    return { content, hash, exists: Boolean(file), recorded: manifest.entry ?? null, onPath };
  }

  // 有安装时保持受管 CLI 入口为当前版本；用户改过或本来就有的同名文件不覆盖。
  // 与 Skill 同一套回滚：入口写好后清单写不进去（例如 ENOSPC）时，入口恢复原样（新建的删掉、升级的写回旧版本），
  // 内存里的清单也恢复——磁盘上不会留下没记账的入口，下次安装也就不会把它当成外来文件跳过。
  async function syncCliEntry(manifest, persist) {
    if (!hasActiveInstalls(manifest)) return removeCliEntry(manifest, persist);
    const state = await cliEntryStatus(manifest);
    const wanted = sha256(state.content);
    if (state.exists && (!state.recorded || state.hash !== state.recorded.hash)) return { path: entryPath, action: state.recorded ? "kept-modified" : "skipped-foreign", onPath: state.onPath };
    if (state.hash === wanted && state.recorded?.hash === wanted) return { path: entryPath, action: "unchanged", onPath: state.onPath };
    const previousContent = state.exists ? await readFile(entryPath) : null;
    const previousEntry = manifest.entry ? { ...manifest.entry } : null;
    const binExisted = Boolean(await lstatOrNull(dirname(entryPath)));
    await writeAtomic(entryPath, state.content, 0o755);
    manifest.entry = { path: entryPath, hash: wanted };
    try { await persist(); }
    catch (error) {
      try {
        if (previousContent) await writeAtomic(entryPath, previousContent, 0o755);
        else {
          await unlinkIfPresent(entryPath);
          // bin/ 里还有别的文件（ENOTEMPTY）时留着目录，不影响一致性。
          if (!binExisted) await rmdir(dirname(entryPath)).catch(() => {});
        }
      } catch (rollbackError) {
        // 入口撤不回去：磁盘上是这次写的新入口，内存里的清单保留新的受管登记（事务收尾时再尝试落盘），
        // 绝不让它变成没记账、下次被当成外来文件跳过的入口；显式报告失败。
        throw entryFailure(rollbackError, error);
      }
      if (previousEntry) manifest.entry = previousEntry;
      else delete manifest.entry;
      throw error;
    }
    return { path: entryPath, action: state.exists ? "updated" : "installed", onPath: state.onPath };
  }

  async function removeCliEntry(manifest, persist) {
    if (!manifest.entry) return null;
    const state = await cliEntryStatus(manifest);
    const ours = state.exists && state.hash === manifest.entry.hash;
    const content = ours ? await readFile(entryPath) : null;
    // 删不掉（EBUSY、EPERM …）：入口还在磁盘上，受管登记原样保留（之后卸载 / 安装时再处理），显式报告失败。
    if (ours) {
      try { await unlinkIfPresent(entryPath); }
      catch (error) { throw entryFailure(error); }
    }
    const action = state.exists && !ours ? "kept-modified" : "removed";
    const previousEntry = { ...manifest.entry };
    delete manifest.entry;
    try { await persist(); }
    catch (error) {
      // 清单还记着入口：把删掉的入口放回去，磁盘与清单一致。放不回去时登记仍保留（下次安装按「入口缺失」重新生成，
      // 卸载按「已删除」撤登记），并显式报告。
      manifest.entry = previousEntry;
      if (content) {
        try { await writeAtomic(entryPath, content, 0o755); }
        catch (restoreError) { throw entryFailure(restoreError, error); }
      }
      throw error;
    }
    await rmdir(dirname(entryPath)).catch(() => {});
    return { path: entryPath, action, onPath: state.onPath };
  }

  /** 只读：每个宿主目标目录里每个 Skill 的状态，以及 CLI 入口的可发现性。 */
  async function status({ hosts: hostIds } = {}) {
    const [skills, manifest, { roots, skipped }] = await Promise.all([bundle(), load(), plan(hostIds)]);
    const entries = [];
    for (const slot of roots.values()) {
      for (const skill of skills) {
        const path = join(slot.root, skill.name);
        const record = recordFor(manifest, skill.name, path);
        entries.push({
          skill: skill.name, path, hosts: [...slot.owners].sort(), labels: slot.labels,
          state: await installState(record, skill, path),
          owners: record?.owners ?? [], installedVersion: record?.version ?? null, bundledVersion: version
        });
      }
    }
    const entry = await cliEntryStatus(manifest);
    return {
      version, skills: skills.map(({ name, contentHash }) => ({ name, contentHash })), entries, skipped,
      cli: { onPath: entry.onPath, entry: entry.recorded && entry.hash === entry.recorded.hash ? entryPath : null }
    };
  }

  /**
   * 安装（或在 updateOnly 时只更新已登记的安装）：缺失的写入、旧版本且未被修改的覆盖、用户修改过的保留、外来同名目录不碰。
   * 每个目标写完立即记账；某个目标失败时回滚它这次的写入并停止，之前完成的目标留在清单里。
   */
  async function install({ hosts: hostIds, updateOnly = false } = {}) {
    // 同步只更新已登记的安装：还没有任何安装时直接返回，不碰数据目录。
    if (updateOnly && !hasActiveInstalls(await load())) return { version, results: [], skipped: [] };
    const [skills, { roots, skipped }] = await Promise.all([bundle(), plan(hostIds)]);
    return transaction(async (manifest, persist) => {
      const results = [];
      for (const slot of roots.values()) {
        for (const skill of skills) {
          const path = join(slot.root, skill.name);
          const record = recordFor(manifest, skill.name, path);
          const state = await installState(record, skill, path);
          // 同步只跟上新版本，不替没要求安装的宿主登记归属。
          const owners = updateOnly ? [...(record?.owners ?? [])] : [...new Set([...(record?.owners ?? []), ...slot.owners])].sort();
          let action;
          let written = null;
          if (state === "foreign") action = "skipped-foreign";
          // 待清理登记（owners 为空）不是在用的安装：同步不替它写入。
          else if (updateOnly && (!record || record.owners.length === 0)) action = "not-installed";
          else if (state === "modified") action = "kept-modified";
          else if (state === "installed") action = "unchanged";
          else {
            written = await writeSkill(skill, path, record);
            action = state === "missing" ? "installed" : "updated";
          }
          const previous = record ? { ...record } : null;
          if (written) {
            // 保留下来的外来同名文件不登记：清单只认我们实际写入的文件。
            const files = Object.fromEntries(skill.files.filter(({ name }) => !written.kept.includes(name)).map(({ name, hash }) => [name, hash]));
            const next = { skill: skill.name, path, owners, version, contentHash: skill.contentHash, files, installedAt: now() };
            if (record) { Object.assign(record, next); if (owners.length) delete record.pendingCleanup; }
            else manifest.installs.push(next);
          } else if (record && !["not-installed", "skipped-foreign"].includes(action)) {
            record.owners = owners;
            if (owners.length) delete record.pendingCleanup;
          }
          // 每个目标完成后立即落盘：后面的目标失败也不会留下没记账的文件。清单本身写不进去（例如 ENOSPC）时，
          // 撤销这个目标本次写入的文件并把内存里的清单恢复原样，磁盘与清单仍严格一致。
          try { await persist(); }
          catch (error) {
            await written?.rollback();
            if (previous) { for (const key of Object.keys(record)) delete record[key]; Object.assign(record, previous); }
            else if (written) manifest.installs = manifest.installs.filter((entry) => !(entry.skill === skill.name && entry.path === path));
            throw error;
          }
          results.push({ skill: skill.name, path, hosts: [...slot.owners].sort(), action, ...(written?.kept.length ? { keptFiles: written.kept } : {}) });
        }
      }
      const cli = await syncCliEntry(manifest, persist);
      return { version, results, skipped, ...(cli ? { cli } : {}) };
    });
  }

  /**
   * 卸载：移除这些宿主的 owner；没有 owner 后只删除未被修改的、我们写入的文件（符号链接目录一律不删）。
   * 删除前确认目录仍在受管根下、真实路径与祖先未被替换。
   * 当前确认不了是受管目录的记录（Provider 已停用、上级被换成链接、清单被改成任意同名目录）：不删任何文件，
   * 保留为待清理登记（owners 为空、pendingCleanup）——之后受管根恢复时再按同样的检查清理，不会丢掉原来的登记、
   * 也不会让下次安装把我们写过的文件当成外来文件。目录已被换成别的东西（foreign）时才撤登记。
   */
  async function uninstall({ hosts: hostIds } = {}) {
    const selected = new Set(selectHosts(hostIds).map((host) => host.id));
    const skills = new Map((await bundle()).map((skill) => [skill.name, skill]));
    const managedRoots = new Set((await plan()).roots.keys());
    return transaction(async (manifest, persist) => {
      const results = [];
      const keep = [];
      for (const record of manifest.installs) {
        const pending = record.pendingCleanup === true && record.owners.length === 0;
        if (!pending && !record.owners.some((owner) => selected.has(owner))) { keep.push(record); continue; }
        const owners = record.owners.filter((owner) => !selected.has(owner));
        if (owners.length > 0) {
          keep.push({ ...record, owners });
          results.push({ skill: record.skill, path: record.path, action: "kept-shared", owners });
          continue;
        }
        const where = await managedSkillDir(record.path, managedRoots);
        if (where.kind === "unmanaged") {
          keep.push({ ...record, owners: [], pendingCleanup: true });
          // 之前就挂着的待清理登记仍确认不了：安静保留，不重复报告。
          if (!pending) results.push({ skill: record.skill, path: record.path, action: "kept-unmanaged" });
          continue;
        }
        if (where.kind === "foreign") {
          results.push({ skill: record.skill, path: record.path, action: "kept-foreign" });
          continue;
        }
        const state = where.kind === "missing" ? "missing" : await installState(record, skills.get(record.skill) ?? { contentHash: record.contentHash }, record.path);
        if (state === "modified" || state === "foreign") {
          results.push({ skill: record.skill, path: record.path, action: state === "modified" ? "kept-modified" : "kept-foreign" });
          continue;
        }
        const removed = state === "missing" || await removeSkillFiles(record, record.path, where.identity);
        results.push({ skill: record.skill, path: record.path, action: state === "missing" ? "already-removed" : removed ? "removed" : "kept-foreign" });
      }
      manifest.installs = keep;
      await persist();
      const cli = !hasActiveInstalls(manifest) ? await removeCliEntry(manifest, persist) : null;
      return { results, ...(cli ? { cli } : {}) };
    });
  }

  return Object.freeze({
    manifestPath,
    cliEntryPath: entryPath,
    status,
    install: (options) => install({ ...options, updateOnly: false }),
    /** 同步：只更新已经登记的安装（升级后跟上新版本），不新增任何安装。 */
    sync: (options) => install({ ...options, updateOnly: true }),
    uninstall
  });
}
