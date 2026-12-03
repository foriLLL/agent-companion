import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { EmbyError } from "./emby-client.mjs";
import { companionDataDir, createSecretStore, legacyCompanionDataDir, replaceFile, withFileLock } from "../../sdk/service.mjs";

const execFileAsync = promisify(execFile);
export const KEYCHAIN_SERVICE = "agent-companion.emby";
export const LEGACY_KEYCHAIN_SERVICE = "codex-hg.emby";
// 按新旧顺序查找：改名前（Codex Companion）的条目，再往前是 codex-hg 时代的条目。读到旧条目时写回新名字。
export const LEGACY_KEYCHAIN_SERVICES = Object.freeze(["codex-companion.emby", LEGACY_KEYCHAIN_SERVICE]);
const HOME_CACHE_FILE_LIMIT = 4 * 1024 * 1024;

export function defaultEmbyConfigPath(home = homedir()) {
  return join(companionDataDir(home), "emby.json");
}

export function defaultEmbyHomeCachePath(home = homedir()) {
  return join(companionDataDir(home), "emby-home.json");
}

export function legacyEmbyConfigPath(home = homedir()) {
  return join(legacyCompanionDataDir(home), "emby.json");
}

export function legacyEmbyHomeCachePath(home = homedir()) {
  return join(legacyCompanionDataDir(home), "emby-home.json");
}

export function keychainAccount(serverId, userId) {
  if (!serverId || !userId) throw new EmbyError("INVALID_ACCOUNT", "缺少 Emby ServerId 或 UserId");
  return `${serverId}:${userId}`;
}

export function embyServerKey(configOrServerId, userId) {
  const serverId = typeof configOrServerId === "object" ? configOrServerId?.serverId : configOrServerId;
  const resolvedUserId = typeof configOrServerId === "object" ? configOrServerId?.userId : userId;
  if (!serverId || !resolvedUserId) throw new EmbyError("INVALID_ACCOUNT", "缺少 Emby ServerId 或 UserId");
  return `${serverId}:${resolvedUserId}`;
}

function publicConfig(config) {
  if (!config || typeof config !== "object") return null;
  return {
    baseUrl: String(config.baseUrl ?? ""),
    serverId: String(config.serverId ?? ""),
    userId: String(config.userId ?? ""),
    username: String(config.username ?? ""),
    deviceId: String(config.deviceId ?? "")
  };
}

function homeData(value) {
  return value
    && typeof value === "object"
    && Array.isArray(value.views)
    && Array.isArray(value.resume)
    && Array.isArray(value.latest)
    ? { views: value.views, resume: value.resume, latest: value.latest }
    : null;
}

function publicState(state) {
  const servers = Array.isArray(state?.servers)
    ? state.servers.map(publicConfig).filter((config) => (
      config?.baseUrl && config.serverId && config.userId && config.username && config.deviceId
    ))
    : [];
  const keys = new Set(servers.map((config) => embyServerKey(config)));
  const requestedActiveKey = String(state?.activeServerKey ?? "");
  return {
    version: 2,
    activeServerKey: keys.has(requestedActiveKey) ? requestedActiveKey : (servers[0] ? embyServerKey(servers[0]) : null),
    servers
  };
}

export class EmbyStorage {
  constructor(options = {}) {
    this.configPath = options.configPath ?? defaultEmbyConfigPath();
    this.homeCachePath = options.homeCachePath ?? defaultEmbyHomeCachePath();
    this.legacyConfigPath = options.legacyConfigPath
      ?? (options.configPath === undefined ? legacyEmbyConfigPath() : null);
    this.legacyHomeCachePath = options.legacyHomeCachePath
      ?? (options.homeCachePath === undefined ? legacyEmbyHomeCachePath() : null);
    this.execFileImpl = options.execFileImpl ?? execFileAsync;
    this.platform = options.platform ?? process.platform;
    this.secretRunImpl = options.secretRunImpl ?? null;
    this.secretStore = options.secretStore ?? null;
    // strictSecrets：AccessToken 只进系统凭证库，Linux 没有密钥环时登录报错而不是明文落盘（Paseo 插件）。
    this.strictSecrets = options.strictSecrets === true;
    this.randomUUIDImpl = options.randomUUIDImpl ?? randomUUID;
  }

  async loadConfig() {
    const state = await this.loadState();
    if (!state?.activeServerKey) return null;
    return state.servers.find((config) => embyServerKey(config) === state.activeServerKey) ?? null;
  }

  async loadState() {
    let contents;
    let loadedPath = this.configPath;
    try {
      contents = await readFile(this.configPath, "utf8");
    } catch (error) {
      if (error.code === "ENOENT" && this.legacyConfigPath) {
        loadedPath = this.legacyConfigPath;
        try {
          contents = await readFile(loadedPath, "utf8");
        } catch (legacyError) {
          if (legacyError.code === "ENOENT") return null;
          throw new EmbyError("CONFIG_READ_FAILED", "无法读取旧版 Emby 配置", { cause: legacyError });
        }
      } else if (error.code === "ENOENT") {
        return null;
      } else {
        throw new EmbyError("CONFIG_READ_FAILED", "无法读取 Emby 配置", { cause: error });
      }
    }

    let parsed;
    try {
      parsed = JSON.parse(contents);
    } catch (cause) {
      throw new EmbyError("CONFIG_INVALID", "Emby 配置文件不是有效 JSON", { cause });
    }
    let state;
    if (parsed?.version === 2 || Array.isArray(parsed?.servers)) {
      state = publicState(parsed);
      if (parsed?.servers?.length > 0 && state.servers.length !== parsed.servers.length) {
        throw new EmbyError("CONFIG_INVALID", "Emby 服务器列表包含不完整配置");
      }
    } else {
      const config = publicConfig(parsed);
      if (!config?.deviceId) throw new EmbyError("CONFIG_INVALID", "Emby 配置缺少 DeviceId");
      state = publicState({ activeServerKey: embyServerKey(config), servers: [config] });
    }
    await chmod(loadedPath, 0o600);
    if (loadedPath !== this.configPath) await this.saveState(state);
    return state;
  }

  async saveConfig(config) {
    const safe = publicConfig(config);
    if (!safe?.baseUrl || !safe.serverId || !safe.userId || !safe.username || !safe.deviceId) {
      throw new EmbyError("CONFIG_INVALID", "Emby 连接配置不完整");
    }

    const current = await this.loadState();
    const key = embyServerKey(safe);
    const servers = current?.servers ? [...current.servers] : [];
    const existingIndex = servers.findIndex((entry) => embyServerKey(entry) === key);
    if (existingIndex >= 0) servers[existingIndex] = safe;
    else servers.push(safe);
    await this.saveState({ activeServerKey: key, servers });
    return safe;
  }

  /**
   * 跨进程「加锁、重读、合并、写回」：mutator 拿到磁盘上的最新状态，返回要写入的新状态。
   * Codex 注入版与 Paseo 插件共用 emby.json，各自只改动自己这次操作涉及的服务器，
   * 不会用旧快照覆盖对方刚加的服务器。返回写入后的状态。
   */
  async updateState(mutator) {
    return this.withLock(async (transaction) => transaction.saveState(await mutator(await transaction.loadState())));
  }

  /**
   * 持有 emby.json 的跨进程锁执行 operation(transaction)。同一账号的凭证写入 / 删除与配置提交、失败回滚都放在
   * 这一把锁里：另一个进程的登录、移除、401 清理不会插进「改配置」与「改凭证」之间。
   * transaction 的 loadState / saveState 不再加锁（已经持有）；凭证仍用 readToken / saveToken / deleteToken。
   */
  async withLock(operation) {
    return withFileLock(this.configPath, () => operation({
      loadState: async () => await this.loadState() ?? { version: 2, activeServerKey: null, servers: [] },
      saveState: (state) => this.saveState(state)
    }), {
      timeoutMs: 5000,
      randomUUIDImpl: this.randomUUIDImpl,
      onTimeout: () => new EmbyError("CONFIG_LOCKED", "Emby 配置正被其他进程写入，请稍后重试", { retryable: true })
    });
  }

  async saveState(state) {
    const safe = publicState(state);
    if ((state?.servers?.length ?? 0) !== safe.servers.length) {
      throw new EmbyError("CONFIG_INVALID", "Emby 服务器连接配置不完整");
    }
    const directory = dirname(this.configPath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, `.emby-${process.pid}-${this.randomUUIDImpl()}.tmp`);
    try {
      await writeFile(temporary, `${JSON.stringify(safe, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      await replaceFile(temporary, this.configPath);
      await chmod(this.configPath, 0o600);
    } catch (cause) {
      await unlink(temporary).catch(() => {});
      throw new EmbyError("CONFIG_WRITE_FAILED", "无法保存 Emby 配置", { cause });
    }
    return safe;
  }

  async loadHomeCache(serverId, userId) {
    let contents;
    let loadedPath = this.homeCachePath;
    try {
      contents = await readFile(this.homeCachePath, "utf8");
    } catch (error) {
      if (error.code === "ENOENT" && this.legacyHomeCachePath) {
        loadedPath = this.legacyHomeCachePath;
        try {
          contents = await readFile(loadedPath, "utf8");
        } catch (legacyError) {
          if (legacyError.code === "ENOENT") return null;
          throw new EmbyError("CACHE_READ_FAILED", "无法读取旧版 Emby 首页缓存", { cause: legacyError });
        }
      } else if (error.code === "ENOENT") {
        return null;
      } else {
        throw new EmbyError("CACHE_READ_FAILED", "无法读取 Emby 首页缓存", { cause: error });
      }
    }
    if (Buffer.byteLength(contents) > HOME_CACHE_FILE_LIMIT) return null;
    let parsed;
    try {
      parsed = JSON.parse(contents);
    } catch {
      return null;
    }
    const at = Number(parsed?.at);
    const data = homeData(parsed?.data);
    if (
      !Number.isFinite(at)
      || at <= 0
      || String(parsed?.serverId ?? "") !== String(serverId)
      || String(parsed?.userId ?? "") !== String(userId)
      || !data
    ) return null;
    await chmod(loadedPath, 0o600);
    const snapshot = { at, data };
    if (loadedPath !== this.homeCachePath) await this.saveHomeCache(serverId, userId, snapshot);
    return snapshot;
  }

  async saveHomeCache(serverId, userId, snapshot) {
    const at = Number(snapshot?.at);
    const data = homeData(snapshot?.data);
    if (!serverId || !userId || !Number.isFinite(at) || at <= 0 || !data) return;
    const serialized = `${JSON.stringify({ serverId, userId, at, data })}\n`;
    if (Buffer.byteLength(serialized) > HOME_CACHE_FILE_LIMIT) return;

    const directory = dirname(this.homeCachePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, `.emby-home-${process.pid}-${this.randomUUIDImpl()}.tmp`);
    try {
      await writeFile(temporary, serialized, { mode: 0o600, flag: "wx" });
      await replaceFile(temporary, this.homeCachePath);
      await chmod(this.homeCachePath, 0o600);
    } catch (cause) {
      await unlink(temporary).catch(() => {});
      throw new EmbyError("CACHE_WRITE_FAILED", "无法保存 Emby 首页缓存", { cause });
    }
  }

  // 登出时清掉磁盘上的首页缓存，避免私有库标题/缩略图在盘上残留。
  // 首页缓存文件同一时刻只存一个服务器的数据；删除是幂等的。
  async clearHomeCache() {
    for (const path of [this.homeCachePath, this.legacyHomeCachePath]) {
      if (!path) continue;
      try {
        await unlink(path);
      } catch (error) {
        if (error?.code !== "ENOENT") {
          throw new EmbyError("CACHE_DELETE_FAILED", "无法删除 Emby 首页缓存", { cause: error });
        }
      }
    }
  }

  createDeviceId(existingConfig = null) {
    return existingConfig?.deviceId || this.randomUUIDImpl();
  }

  // 凭证后端按平台选择（见 platform/secret-store.mjs）；首次使用时创建。
  get secrets() {
    this.secretStore ??= createSecretStore({
      platform: this.platform,
      dataDir: dirname(this.configPath),
      execFileImpl: this.execFileImpl,
      strict: this.strictSecrets,
      ...(this.secretRunImpl ? { runImpl: this.secretRunImpl } : {})
    });
    return this.secretStore;
  }

  async readToken(serverId, userId) {
    const account = keychainAccount(serverId, userId);
    for (const service of [KEYCHAIN_SERVICE, ...LEGACY_KEYCHAIN_SERVICES]) {
      let token;
      try {
        token = await this.secrets.read(service, account);
      } catch (cause) {
        throw new EmbyError("CREDENTIAL_READ_FAILED", `无法从${this.secrets.label}读取 Emby 登录信息`, { cause });
      }
      if (!token) continue;
      if (service !== KEYCHAIN_SERVICE) await this.saveToken(serverId, userId, token);
      return token;
    }
    return null;
  }

  async saveToken(serverId, userId, token) {
    if (!token) throw new EmbyError("INVALID_TOKEN", "Emby AccessToken 为空");
    const account = keychainAccount(serverId, userId);
    try {
      await this.secrets.write(KEYCHAIN_SERVICE, account, token);
    } catch (cause) {
      if (cause?.code === "SECRET_STORE_UNAVAILABLE") {
        throw new EmbyError("CREDENTIAL_STORE_UNAVAILABLE", cause.message, { cause });
      }
      throw new EmbyError("CREDENTIAL_WRITE_FAILED", `无法写入${this.secrets.label}`, { cause });
    }
  }

  async deleteToken(serverId, userId) {
    const account = keychainAccount(serverId, userId);
    let deleted = false;
    for (const service of [KEYCHAIN_SERVICE, ...LEGACY_KEYCHAIN_SERVICES]) {
      try {
        if (await this.secrets.delete(service, account)) deleted = true;
      } catch (cause) {
        throw new EmbyError("CREDENTIAL_DELETE_FAILED", `无法删除${this.secrets.label}中的 Emby 登录信息`, { cause });
      }
    }
    return deleted;
  }
}
