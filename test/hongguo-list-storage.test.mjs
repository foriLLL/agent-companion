import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HongguoListStorage } from "../cards/hongguo/hongguo-list-storage.mjs";

async function listStorage(testContext) {
  const directory = await mkdtemp(join(tmpdir(), "hongguo-list-test-"));
  testContext.after(() => rm(directory, { recursive: true, force: true }));
  return new HongguoListStorage({ path: join(directory, "list.json") });
}

test("多个存储实例并发收藏同一文件，所有新增条目均保留", async testContext => {
  const storage = await listStorage(testContext);
  const other = new HongguoListStorage({ path: storage.path });
  const ids = Array.from({ length: 20 }, (_, index) => String(index + 1));
  await Promise.all(ids.map((id, index) => (index % 2 ? storage : other).add({ id, name: `短剧 ${id}` })));
  assert.deepEqual(new Set((await storage.load()).map(item => item.id)), new Set(ids));
});

test("并发移除和收藏不会恢复已删除项或覆盖新增项", async testContext => {
  const storage = await listStorage(testContext);
  await storage.save([{ id: "1", name: "保留" }, { id: "2", name: "删除" }]);
  await Promise.all([storage.remove("2"), storage.add({ id: "3", name: "新增" })]);
  assert.deepEqual((await storage.load()).map(item => item.id), ["3", "1"]);
});

test("写入失败后释放串行队列，下一次收藏仍可正常保存", async testContext => {
  const storage = await listStorage(testContext);
  storage.randomUUIDImpl = () => "missing/subdirectory";
  await assert.rejects(storage.add({ id: "1" }), { code: "ENOENT" });
  storage.randomUUIDImpl = () => "next";
  await storage.add({ id: "2" });
  assert.deepEqual((await storage.load()).map(item => item.id), ["2"]);
});

test("两个进程并发收藏同一片单文件，跨进程锁内重读，所有新增条目均保留", async testContext => {
  const { spawn } = await import("node:child_process");
  const storage = await listStorage(testContext);
  const moduleUrl = new URL("../cards/hongguo/hongguo-list-storage.mjs", import.meta.url).href;
  const script = `
    const { HongguoListStorage } = await import(${JSON.stringify(moduleUrl)});
    const storage = new HongguoListStorage({ path: process.argv[1] });
    const offset = Number(process.argv[2]);
    await Promise.all(Array.from({ length: 15 }, (_, index) => storage.add({ id: String(offset + index), name: "短剧" })));
  `;
  const run = (offset) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, storage.path, String(offset)], { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`子进程退出码 ${code}`))));
  });
  await Promise.all([run(100), run(200)]);
  const ids = new Set((await storage.load()).map(item => item.id));
  assert.equal(ids.size, 30);
});
