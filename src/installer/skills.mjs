import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, realpath, rm, rmdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { withFileLock } from "../core/fs/file-lock.mjs";
import { replaceFile } from "../core/fs/replace-file.mjs";

/**
 * 独立 Agent Skill 的安装器（与 Core 运行时无关：只复制随包分发的 skills/<name>/ 文件）。
 *
 * - 目标目录由各宿主适配器解析（`resolveSkillTargets`），多个宿主指向同一个真实目录时只装一份，owners 记录全部宿主；
 * - 清单 `<数据目录>/skills/installed.json` 记录 `{ skill, path, owners, version, contentHash, files }`；
 * - 用户改过的文件不覆盖（与清单里的哈希不符即视为用户修改）；目录里本来就有、不是我们装的同名 Skill 一律不碰；
 * - 卸载只移除指定宿主的 owner，还有其他 owner 时不删文件；没有 owner 了也只删我们写入且未被修改的文件。
 */

export const SKILLS_MANIFEST_VERSION = 1;
const SKILL_NAME = /^[a-z][a-z0-9-]{0,63}$/;
const MAX_SKILL_FILE = 256 * 1024;

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

export function skillsManifestPath(dataDir) {
  return join(dataDir, "skills", "installed.json");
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

async function readManifest(path) {
  let text;
  try { text = await readFile(path, "utf8"); } catch (error) { if (error?.code === "ENOENT") return emptyManifest(); throw error; }
  const data = JSON.parse(text);
  if (data?.version !== SKILLS_MANIFEST_VERSION || !Array.isArray(data.installs)) {
    throw Object.assign(new Error("Skill 安装清单无法识别，已拒绝改写"), { code: "SKILLS_MANIFEST_CORRUPT" });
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

async function exists(path) {
  try { await stat(path); return true; } catch (error) { if (error?.code === "ENOENT") return false; throw error; }
}

async function fileHash(path) {
  try { return sha256(await readFile(path)); } catch (error) { if (error?.code === "ENOENT") return null; throw error; }
}

/** 已安装目录相对清单的状态：missing / installed / outdated / modified / foreign。 */
async function installState(record, skill, path) {
  if (!await exists(path)) return "missing";
  if (!record) return "foreign";
  for (const [name, hash] of Object.entries(record.files)) {
    if (await fileHash(join(path, name)) !== hash) return "modified";
  }
  return record.contentHash === skill.contentHash ? "installed" : "outdated";
}

/**
 * hosts：`[{ id, resolveSkillTargets }]`（来自控制面宿主注册表）。resolveSkillTargets({ home, env }) 返回
 * `[{ root, label }]`，可带 skipped（无法安装的原因）。
 */
export function createSkillInstaller({ dataDir, hosts, bundleDir = bundledSkillsDir(), version, home, env = process.env, now = Date.now, lockTimeoutMs = 5000 }) {
  if (!dataDir) throw new TypeError("Skill 安装器需要数据目录");
  const manifestPath = skillsManifestPath(dataDir);
  const hostById = new Map(hosts.map((host) => [host.id, host]));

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

  async function writeSkill(skill, path) {
    for (const file of skill.files) await writeAtomic(join(path, file.name), file.content, 0o644);
  }

  async function removeSkillFiles(record, path) {
    for (const name of Object.keys(record.files)) await rm(join(path, name), { force: true });
    // 只删我们留下的空目录，用户放进去的其它文件原样保留。
    const dirs = [...new Set(Object.keys(record.files).map((name) => dirname(join(path, name))))].sort((a, b) => b.length - a.length);
    for (const dir of [...dirs, path]) await rmdir(dir).catch(() => {});
  }

  // 清单在跨进程锁内读改写；内容没有变化时不写盘（例如 agent 启动时的同步什么也没更新）。
  function transaction(operation) {
    return withFileLock(manifestPath, async () => {
      const manifest = await readManifest(manifestPath);
      const before = JSON.stringify(manifest);
      const result = await operation(manifest);
      if (JSON.stringify(manifest) !== before) await writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 0o600);
      return result;
    }, { timeoutMs: lockTimeoutMs });
  }

  const recordFor = (manifest, skill, path) => manifest.installs.find((entry) => entry.skill === skill && entry.path === path) ?? null;

  /** 只读：每个宿主目标目录里每个 Skill 的状态。 */
  async function status({ hosts: hostIds } = {}) {
    const [skills, manifest, { roots, skipped }] = await Promise.all([bundle(), readManifest(manifestPath), plan(hostIds)]);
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
    return { version, skills: skills.map(({ name, contentHash }) => ({ name, contentHash })), entries, skipped };
  }

  /**
   * 安装（或在 updateOnly 时只更新已登记的安装）：缺失的写入、旧版本且未被修改的覆盖、用户修改过的保留、外来同名目录不碰。
   */
  async function install({ hosts: hostIds, updateOnly = false } = {}) {
    // 同步只更新已登记的安装：还没有任何安装时直接返回，不碰数据目录。
    if (updateOnly && (await readManifest(manifestPath)).installs.length === 0) return { version, results: [], skipped: [] };
    const [skills, { roots, skipped }] = await Promise.all([bundle(), plan(hostIds)]);
    return transaction(async (manifest) => {
      const results = [];
      for (const slot of roots.values()) {
        for (const skill of skills) {
          const path = join(slot.root, skill.name);
          const record = recordFor(manifest, skill.name, path);
          const state = await installState(record, skill, path);
          // 同步只跟上新版本，不替没要求安装的宿主登记归属。
          const owners = updateOnly ? [...(record?.owners ?? [])] : [...new Set([...(record?.owners ?? []), ...slot.owners])].sort();
          const files = Object.fromEntries(skill.files.map(({ name, hash }) => [name, hash]));
          let action;
          if (state === "foreign") action = "skipped-foreign";
          else if (updateOnly && !record) action = "not-installed";
          else if (state === "modified") action = "kept-modified";
          else if (state === "installed") action = "unchanged";
          else {
            await writeSkill(skill, path);
            action = state === "missing" ? "installed" : "updated";
          }
          if (["installed", "updated"].includes(action)) {
            const next = { skill: skill.name, path, owners, version, contentHash: skill.contentHash, files, installedAt: now() };
            if (record) Object.assign(record, next);
            else manifest.installs.push(next);
          } else if (record && action !== "not-installed") {
            record.owners = owners;
          }
          results.push({ skill: skill.name, path, hosts: [...slot.owners].sort(), action });
        }
      }
      return { version, results, skipped };
    });
  }

  /** 卸载：移除这些宿主的 owner；没有 owner 后只删除未被修改的、我们写入的文件。 */
  async function uninstall({ hosts: hostIds } = {}) {
    const selected = new Set(selectHosts(hostIds).map((host) => host.id));
    const skills = new Map((await bundle()).map((skill) => [skill.name, skill]));
    return transaction(async (manifest) => {
      const results = [];
      const keep = [];
      for (const record of manifest.installs) {
        if (!record.owners.some((owner) => selected.has(owner))) { keep.push(record); continue; }
        const owners = record.owners.filter((owner) => !selected.has(owner));
        if (owners.length > 0) {
          keep.push({ ...record, owners });
          results.push({ skill: record.skill, path: record.path, action: "kept-shared", owners });
          continue;
        }
        const state = await installState(record, skills.get(record.skill) ?? { contentHash: record.contentHash }, record.path);
        if (state === "modified") {
          results.push({ skill: record.skill, path: record.path, action: "kept-modified" });
          continue;
        }
        if (state !== "missing") await removeSkillFiles(record, record.path);
        results.push({ skill: record.skill, path: record.path, action: state === "missing" ? "already-removed" : "removed" });
      }
      manifest.installs = keep;
      return { results };
    });
  }

  return Object.freeze({
    manifestPath,
    status,
    install: (options) => install({ ...options, updateOnly: false }),
    /** 同步：只更新已经登记的安装（升级后跟上新版本），不新增任何安装。 */
    sync: (options) => install({ ...options, updateOnly: true }),
    uninstall
  });
}
