import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { createService } from "../cards/todo/service.mjs";
import { MAX_ITEMS, MAX_TEXT_LENGTH, normalizeItems, TodoStore } from "../cards/todo/todo-store.mjs";
import { AgentCompanionService } from "../src/agent-companion-service.mjs";
import { normalizeCompanionConfigV2 } from "../src/companion-config.mjs";
import { BUILTIN_SERVICES } from "./helpers/builtin-cards.mjs";
import { assertMode } from "./helpers/permissions.mjs";

const run = promisify(execFile);
const STORE_URL = new URL("../cards/todo/todo-store.mjs", import.meta.url).href;
const context = { signal: new AbortController().signal };

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), "todo-card-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const texts = (result) => result.items.map((item) => item.text);

test("待办存储：文件缺失为空清单；写入 0600 并能读回，revision 每次加一", async (t) => {
  const dir = await temporary(t);
  const store = new TodoStore({ dataDir: dir, now: () => 1000 });
  assert.deepEqual(await store.list(), { revision: 0, items: [] });
  const added = await store.add("  写周报 \n 发邮件 ");
  assert.equal(added.revision, 1);
  assert.deepEqual(added.items.map(({ text, done, createdAt }) => ({ text, done, createdAt })), [{ text: "写周报 发邮件", done: false, createdAt: 1000 }]);
  assertMode(await stat(join(dir, "todo.json")), 0o600);
  const again = new TodoStore({ dataDir: dir });
  assert.deepEqual(await again.list(), added);
  const raw = JSON.parse(await readFile(join(dir, "todo.json"), "utf8"));
  assert.equal(raw.version, 1);
  assert.equal(raw.revision, 1);
  // 不留下临时文件或锁文件。
  assert.deepEqual((await readdir(dir)).sort(), ["todo.json"]);
});

test("待办存储：新增排在未完成末尾；勾选移到已完成最上面，取消后回到未完成末尾；清除已完成", async (t) => {
  const store = new TodoStore({ dataDir: await temporary(t) });
  await store.add("a");
  await store.add("b");
  let state = await store.add("c");
  const [a, b, c] = state.items.map((item) => item.id);
  state = await store.update(a, { done: true });
  assert.deepEqual(texts(state), ["b", "c", "a"]);
  state = await store.update(c, { done: true });
  assert.deepEqual(texts(state), ["b", "c", "a"]);
  assert.deepEqual(state.items.map((item) => item.done), [false, true, true]);
  state = await store.add("d");
  assert.deepEqual(texts(state), ["b", "d", "c", "a"], "新增插在已完成之前");
  state = await store.update(a, { done: false });
  assert.deepEqual(texts(state), ["b", "d", "a", "c"]);
  state = await store.update(b, { text: "  b2 " });
  assert.equal(state.items[0].text, "b2");
  state = await store.clearDone();
  assert.deepEqual(texts(state), ["b2", "d", "a"]);
  state = await store.remove(b);
  assert.deepEqual(texts(state), ["d", "a"]);
  // 不存在的 id 不报错，只返回当前内容。
  assert.deepEqual(texts(await store.remove("missing")), ["d", "a"]);
  assert.deepEqual(texts(await store.update("missing", { done: true })), ["d", "a"]);
});

test("待办存储：move 插到目标前面，null 挪到同组末尾，不跨越未完成 / 已完成分组", async (t) => {
  const store = new TodoStore({ dataDir: await temporary(t) });
  for (const text of ["a", "b", "c", "d"]) await store.add(text);
  let state = await store.list();
  const id = Object.fromEntries(state.items.map((item) => [item.text, item.id]));
  state = await store.move(id.d, id.a);
  assert.deepEqual(texts(state), ["d", "a", "b", "c"]);
  state = await store.move(id.d, null);
  assert.deepEqual(texts(state), ["a", "b", "c", "d"]);
  state = await store.move(id.a, id.c);
  assert.deepEqual(texts(state), ["b", "a", "c", "d"]);
  state = await store.update(id.d, { done: true });
  state = await store.update(id.c, { done: true });
  assert.deepEqual(texts(state), ["b", "a", "c", "d"]);
  // 未完成的拖到已完成中间：仍留在未完成组的末尾。
  state = await store.move(id.b, id.d);
  assert.deepEqual(texts(state), ["a", "b", "c", "d"]);
  // 已完成的挪到末尾 / 挪到未完成前面：留在已完成组内。
  state = await store.move(id.c, null);
  assert.deepEqual(texts(state), ["a", "b", "d", "c"]);
  state = await store.move(id.c, id.a);
  assert.deepEqual(texts(state), ["a", "b", "c", "d"]);
  // 目标已被别处删掉：退到同组末尾。
  state = await store.move(id.a, "gone");
  assert.deepEqual(texts(state), ["b", "a", "c", "d"]);
});

test("待办存储：参数校验与上限", async (t) => {
  const store = new TodoStore({ dataDir: await temporary(t) });
  await assert.rejects(store.add("   "), { code: "RPC_INVALID_PARAMS" });
  await assert.rejects(store.add(42), { code: "RPC_INVALID_PARAMS" });
  const { items: [item] } = await store.add("x".repeat(MAX_TEXT_LENGTH + 20));
  assert.equal(item.text.length, MAX_TEXT_LENGTH);
  await assert.rejects(store.update(item.id, {}), { code: "RPC_INVALID_PARAMS" });
  await assert.rejects(store.update(item.id, { done: "yes" }), { code: "RPC_INVALID_PARAMS" });
  await assert.rejects(store.update(item.id, { text: " " }), { code: "RPC_INVALID_PARAMS" });
  await assert.rejects(store.update("../x", { done: true }), { code: "RPC_INVALID_PARAMS" });
  await assert.rejects(store.move(item.id, item.id), { code: "RPC_INVALID_PARAMS" });
  const many = Array.from({ length: MAX_ITEMS + 5 }, (_, index) => ({ id: `i${index}`, text: `t${index}`, done: index % 2 === 0 }));
  const normalized = normalizeItems([...many, { id: "i1", text: "dup" }, null, { id: "bad id", text: "x" }]);
  assert.equal(normalized.length, MAX_ITEMS);
  assert.equal(normalized.findIndex((entry) => entry.done), normalized.filter((entry) => !entry.done).length, "已完成全部排在后面");
  await writeFile(store.path, JSON.stringify({ version: 1, revision: 3, items: many }));
  await assert.rejects(store.add("溢出"), { code: "TODO_FULL" });
});

test("待办存储：文件损坏时读到空清单且不改原文件；下一次写入先备份原文件", async (t) => {
  const dir = await temporary(t);
  const store = new TodoStore({ dataDir: dir, now: () => 42 });
  await writeFile(store.path, "{ broken");
  assert.deepEqual(await store.list(), { revision: 0, items: [] });
  assert.equal(await readFile(store.path, "utf8"), "{ broken");
  const state = await store.add("重新开始");
  assert.deepEqual(texts(state), ["重新开始"]);
  assert.equal(await readFile(join(dir, "todo.json.corrupt-42"), "utf8"), "{ broken");
});

test("待办存储：同一进程内两个实例并发修改不丢更新", async (t) => {
  const dir = await temporary(t);
  const first = new TodoStore({ dataDir: dir });
  const second = new TodoStore({ dataDir: dir });
  await Promise.all(Array.from({ length: 40 }, (_, index) => (index % 2 ? first : second).add(`item ${index}`)));
  const state = await first.list();
  assert.equal(state.items.length, 40);
  assert.equal(state.revision, 40);
  assert.equal(new Set(texts(state)).size, 40);
});

test("待办存储：多个进程同时写，经文件锁串行，全部写入都保留", async (t) => {
  const dir = await temporary(t);
  const script = `const { TodoStore } = await import(${JSON.stringify(STORE_URL)});
    const store = new TodoStore({ dataDir: process.argv[1], lockTimeoutMs: 20000 });
    for (let i = 0; i < 10; i += 1) await store.add(process.argv[2] + "-" + i);`;
  await Promise.all(["p0", "p1", "p2", "p3"].map((name) => run(process.execPath, ["--input-type=module", "-e", script, dir, name])));
  const state = await new TodoStore({ dataDir: dir }).list();
  assert.equal(state.items.length, 40);
  assert.equal(state.revision, 40);
  for (const name of ["p0", "p1", "p2", "p3"]) {
    // 每个进程自己的顺序保持不变。
    assert.deepEqual(texts(state).filter((text) => text.startsWith(`${name}-`)), Array.from({ length: 10 }, (_, i) => `${name}-${i}`));
  }
  assert.deepEqual((await readdir(dir)).sort(), ["todo.json"]);
});

test("待办服务：只接受白名单参数，尊重取消信号", async (t) => {
  const service = createService({ card: { dataDir: await temporary(t) } });
  const { methods } = service;
  assert.deepEqual(Object.keys(methods).sort(), ["add", "clearDone", "list", "move", "remove", "update"]);
  const added = await methods.add({ text: "a" }, context);
  await assert.rejects(methods.add({ text: "b", extra: 1 }, context), { code: "RPC_INVALID_PARAMS" });
  await assert.rejects(methods.list([], context), { code: "RPC_INVALID_PARAMS" });
  await assert.rejects(methods.remove("id", context), { code: "RPC_INVALID_PARAMS" });
  const aborted = new AbortController();
  aborted.abort(Object.assign(new Error("取消"), { code: "ABORTED" }));
  await assert.rejects(methods.add({ text: "c" }, { signal: aborted.signal }), { code: "ABORTED" });
  assert.deepEqual(texts(await methods.list(undefined, context)), ["a"]);
  const [{ id }] = added.items;
  assert.equal((await methods.update({ id, done: true }, context)).items[0].done, true);
  assert.deepEqual((await methods.clearDone({}, context)).items, []);
});

test("待办服务：经平台 RPC 路由，数据写在 card-data/todo/todo.json，三个宿主共用", async (t) => {
  const dataRoot = await temporary(t);
  const config = normalizeCompanionConfigV2({ cards: { todo: { enabled: true } } });
  const services = ["codex", "antigravity", "t3-code"].map((host) => {
    const service = new AgentCompanionService({ host, modules: BUILTIN_SERVICES, configStore: { loadV2: async () => config }, logger: { warn() {}, error() {}, info() {} }, dataRoot });
    t.after(() => service.dispose());
    return service;
  });
  const ctx = (generation) => ({ cardId: "todo", generation, targetId: "page", executionContextId: 1 });
  for (const service of services) assert.ok(service.manifests.some((manifest) => manifest.id === "todo"));
  await services[0].handleRpc("todo.add", { text: "来自 Codex" }, ctx(1));
  await services[1].handleRpc("todo.add", { text: "来自 Antigravity" }, ctx(1));
  const seen = await services[2].handleRpc("todo.list", {}, ctx(1));
  assert.deepEqual(texts(seen), ["来自 Codex", "来自 Antigravity"]);
  const file = JSON.parse(await readFile(join(dataRoot, "card-data", "todo", "todo.json"), "utf8"));
  assert.deepEqual(file.items.map((item) => item.text), ["来自 Codex", "来自 Antigravity"]);
});

test("待办界面：renderer 体积在 15 KB 以内", async () => {
  const code = await readFile(fileURLToPath(new URL("../cards/todo/renderer.js", import.meta.url)), "utf8");
  assert.ok(Buffer.byteLength(code) <= 15 * 1024, `renderer.js ${Buffer.byteLength(code)} B`);
});
