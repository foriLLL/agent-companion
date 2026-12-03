import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { MediaHost } from "../server/media-host.ts";
import { resultFromEnvelope } from "../shared/envelope.ts";

// 共享核心的构建产物（npm run build 生成；插件安装时 Paseo 编译的也是它）。
const core = await import("@agent-companion/companion-core/server");

test("共享核心：BUILD_INFO 指向构建时拷贝的 openhongguo 运行时，且能从文件位置动态加载", async () => {
  const dir = core.BUILD_INFO.openhongguoDir;
  assert.equal(typeof dir, "string");
  assert.ok(existsSync(join(dir, "index.js")), "运行时入口存在");
  assert.ok(readdirSync(join(dir, "dist")).some((name) => name.endsWith(".wasm")), "wasm 随运行时拷贝");
  const previous = core.hongguoRuntimeDir();
  try {
    core.setHongguoRuntimeDir(dir);
    assert.equal(core.hongguoRuntimeDir(), dir);
    const loaded = await import(pathToFileURL(join(dir, "index.js")).href);
    assert.ok(Object.keys(loaded).length > 0, "openhongguo 模块有导出");
  } finally {
    core.setHongguoRuntimeDir(previous === dir ? null : previous);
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
