import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { MediaHost } from "../server/media-host.ts";
import { resultFromEnvelope } from "../shared/envelope.ts";

// 共享核心的构建产物（npm run build 生成；插件安装时 Paseo 编译的也是它）。
const core = await import("@agent-companion/companion-core/server");

test("P1-08 回归：产物不含构建机路径；整个包移动并删除原目录后，内嵌的红果运行时仍能解出并初始化 WASM", async () => {
  const builtPath = fileURLToPath(import.meta.resolve("@agent-companion/companion-core/server"));
  const source = readFileSync(builtPath, "utf8");
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
  assert.equal(source.includes(repoRoot), false, "产物里没有仓库（worktree）绝对路径");
  assert.equal(source.includes(homedir()), false, "产物里没有用户目录路径");
  assert.equal("openhongguoDir" in core.BUILD_INFO, false);
  assert.equal(typeof core.BUILD_INFO.openhongguo?.hash, "string", "构建时内嵌了红果运行时");

  const root = mkdtempSync(join(tmpdir(), "agent-companion-move-"));
  try {
    // 模拟「在 worktree 构建、装回主仓库、删掉 worktree」：拷到 A，整体改名为 B，A 不复存在。
    const before = join(root, "worktree", "companion-core", "dist");
    mkdirSync(before, { recursive: true });
    copyFileSync(builtPath, join(before, "server.mjs"));
    const after = join(root, "main", "companion-core");
    mkdirSync(join(root, "main"));
    renameSync(join(root, "worktree", "companion-core"), after);
    rmSync(join(root, "worktree"), { recursive: true, force: true });
    assert.equal(existsSync(before), false);

    const moved = await import(pathToFileURL(join(after, "dist", "server.mjs")).href);
    const baseDir = join(root, "data", "openhongguo");
    const dir = await moved.ensureHongguoRuntime({ baseDir });
    assert.ok(dir.startsWith(baseDir), "运行时解到数据目录，与插件目录在哪无关");
    assert.equal(await moved.ensureHongguoRuntime({ baseDir }), dir, "同一内容哈希重复调用复用同一目录");
    moved.setHongguoRuntimeDir(dir);
    assert.equal(moved.hongguoRuntimeDir(), dir);

    const runtime = await import(pathToFileURL(join(dir, "index.js")).href);
    const offline = async () => {
      throw new Error("测试不联网");
    };
    // createClient 会加载并启动 WASM；不发网络请求。
    const client = await runtime.createClient({ profile: runtime.memoryProfileStore(), transport: offline });
    assert.ok(client, "WASM 初始化成功");
    moved.setHongguoRuntimeDir(null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P1-08：解出的运行时被篡改（哈希不符）时重新解压", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-companion-runtime-"));
  try {
    const dir = await core.ensureHongguoRuntime({ baseDir: root });
    rmSync(join(dir, "index.js"));
    const again = await core.ensureHongguoRuntime({ baseDir: root });
    assert.ok(existsSync(join(again, "index.js")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R2-P2-02：缓存里任何一个必需文件缺失或被改动都重新解压，不只看标记和 index.js", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-companion-runtime-"));
  try {
    const dir = await core.ensureHongguoRuntime({ baseDir: root });
    const files = core.embeddedHongguoRuntime().files;
    assert.ok(files.some((file) => file.endsWith(".wasm")), "内嵌清单含 wasm");
    for (const file of files) {
      const path = join(dir, file);
      const original = readFileSync(path);
      rmSync(path);
      assert.equal(await core.ensureHongguoRuntime({ baseDir: root }), dir);
      assert.deepEqual(readFileSync(path), original, `${file} 丢失后被补回`);
      writeFileSync(path, Buffer.concat([original, Buffer.from("x")]));
      await core.ensureHongguoRuntime({ baseDir: root });
      assert.deepEqual(readFileSync(path), original, `${file} 被改动后被修复`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R2-P2-02：多个修复者同时遇到坏缓存时串行修复，最后得到完整目录且没有遗留临时目录", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-companion-runtime-"));
  try {
    const dir = await core.ensureHongguoRuntime({ baseDir: root });
    const wasm = core.embeddedHongguoRuntime().files.find((file) => file.endsWith(".wasm"));
    rmSync(join(dir, wasm));
    const results = await Promise.all(Array.from({ length: 6 }, () => core.ensureHongguoRuntime({ baseDir: root })));
    assert.ok(results.every((result) => result === dir));
    assert.ok(existsSync(join(dir, wasm)));
    assert.deepEqual(readdirSync(root).filter((name) => name.startsWith(".tmp-") || name.endsWith(".lock")), []);
    const runtime = await import(pathToFileURL(join(dir, "index.js")).href + "?repair");
    const client = await runtime.createClient({ profile: runtime.memoryProfileStore(), transport: async () => { throw new Error("测试不联网"); } });
    assert.ok(client, "修复后的运行时能初始化 WASM");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("共享核心：Node 产物在 Paseo 的 CJS / eval 环境里优先用传入的 require", () => {
  const source = readFileSync(new URL(import.meta.resolve("@agent-companion/companion-core/server")), "utf8");
  assert.match(source, /typeof require === "function" \? require : createRequire\(import\.meta\.url\)/);
  assert.doesNotMatch(source, /__COMPANION_CORE_BUILD_JSON__/);
  const web = readFileSync(new URL(import.meta.resolve("@agent-companion/companion-core/web")), "utf8");
  assert.doesNotMatch(web, /from "node:|createRequire|import\.meta/);
});

test("红果：插件经 MediaHost 调真实卡片服务，二进制方法带 binaryResponse 直达引擎", async () => {
  const calls = [];
  const engine = {
    async handleRpc(method, params, context) {
      calls.push([method, context.binaryResponse, context.targetId]);
      return { data: new Uint8Array([1, 2, 3]), encoding: "binary", contentType: "image/jpeg" };
    },
    disposeTarget: (targetId) => calls.push(["disposeTarget", targetId]),
    dispose: () => calls.push(["dispose"]),
  };
  const host = new MediaHost({
    createService: () => core.createHongguoCardService({ hongguoService: engine }),
    isEnabled: () => true,
  });
  const controller = new AbortController();
  await host.openSession("hongguo", "tCoreTest0001", controller.signal, () => {});
  const image = resultFromEnvelope(await host.callBytes({ card: "hongguo", targetId: "tCoreTest0001", operation: "image.load", params: { url: "https://p.example/x.jpg" } }));
  assert.deepEqual([...image.data], [1, 2, 3]);
  assert.deepEqual(calls[0], ["hongguo.image.load", true, "tCoreTest0001"]);
  await host.dispose();
  assert.deepEqual(calls.slice(1), [["disposeTarget", "tCoreTest0001"], ["dispose"]]);
  assert.ok(core.HONGGUO_OPERATIONS.includes("playback.hls.fetch"));
  assert.ok(core.EMBY_OPERATIONS.includes("resource.load"));
});

test("Emby：登录后 AccessToken 只进凭证库，不进连接文件、回包与日志", async () => {
  const TOKEN = "tok_ABCDEF0123456789";
  const dir = mkdtempSync(join(tmpdir(), "agent-companion-paseo-"));
  const secrets = new Map();
  const secretStore = {
    label: "测试凭证库",
    async read(service, account) {
      return secrets.get(`${service}/${account}`) ?? null;
    },
    async write(service, account, value) {
      secrets.set(`${service}/${account}`, value);
    },
    async delete(service, account) {
      return secrets.delete(`${service}/${account}`);
    },
  };
  const logs = [];
  const logger = {
    info: (...args) => logs.push(JSON.stringify(args)),
    warn: (...args) => logs.push(JSON.stringify(args)),
    error: (...args) => logs.push(JSON.stringify(args)),
  };
  const fakeClient = {
    async authenticate() {
      return { AccessToken: TOKEN, ServerId: "server-1", User: { Id: "user-1" } };
    },
    close() {},
  };
  try {
    const embyService = new core.EmbyService({
      storage: new core.EmbyStorage({ configPath: join(dir, "emby.json"), homeCachePath: join(dir, "emby-home.json"), secretStore }),
      clientFactory: () => fakeClient,
      loginHostGuard: async () => {},
      hlsProxyFactory: null,
      ffmpegAvailable: false,
      logger,
    });
    const host = new MediaHost({ createService: () => core.createEmbyCardService({ embyService, logger }), isEnabled: () => true });
    const controller = new AbortController();
    await host.openSession("emby", "tCoreTest0002", controller.signal, () => {});
    const reply = await host.callJson({
      card: "emby",
      targetId: "tCoreTest0002",
      operation: "auth.login",
      params: { baseUrl: "https://emby.example.com", username: "me", password: "pw" },
    });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.equal(JSON.stringify(reply).includes(TOKEN), false, "回包不含 token");
    assert.deepEqual([...secrets.values()], [TOKEN], "token 只写进凭证库");
    for (const name of readdirSync(dir)) {
      assert.equal(readFileSync(join(dir, name), "utf8").includes(TOKEN), false, `${name} 不含 token`);
    }
    assert.equal(logs.some((line) => line.includes(TOKEN) || line.includes("pw")), false, "日志不含 token 与密码");
    await host.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-02 回归：插件路径（strictSecrets）在 Linux 没有密钥环时登录报错，AccessToken 绝不明文落盘", async () => {
  const TOKEN = "tok_STRICT0123456789";
  const dir = mkdtempSync(join(tmpdir(), "agent-companion-strict-"));
  const fakeClient = {
    async authenticate() {
      return { AccessToken: TOKEN, ServerId: "server-1", User: { Id: "user-1" } };
    },
    close() {},
  };
  // 没装 secret-tool：spawn 失败（ENOENT）。
  const missingSecretTool = async () => {
    throw Object.assign(new Error("spawn secret-tool ENOENT"), { code: "ENOENT" });
  };
  try {
    const embyService = new core.EmbyService({
      storage: new core.EmbyStorage({
        configPath: join(dir, "emby.json"),
        homeCachePath: join(dir, "emby-home.json"),
        platform: "linux",
        secretRunImpl: missingSecretTool,
        strictSecrets: true,
      }),
      clientFactory: () => fakeClient,
      loginHostGuard: async () => {},
      hlsProxyFactory: null,
      ffmpegAvailable: false,
      logger: { info() {}, warn() {}, error() {} },
    });
    const host = new MediaHost({ createService: () => core.createEmbyCardService({ embyService }), isEnabled: () => true });
    const controller = new AbortController();
    await host.openSession("emby", "tCoreTest0003", controller.signal, () => {});
    const reply = await host.callJson({
      card: "emby",
      targetId: "tCoreTest0003",
      operation: "auth.login",
      params: { baseUrl: "https://emby.example.com", username: "me", password: "pw" },
    });
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, "CREDENTIAL_STORE_UNAVAILABLE");
    assert.equal(existsSync(join(dir, "credentials.json")), false, "没有明文凭证文件");
    for (const name of readdirSync(dir)) {
      assert.equal(readFileSync(join(dir, name), "utf8").includes(TOKEN), false, `${name} 不含 token`);
    }
    await host.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
