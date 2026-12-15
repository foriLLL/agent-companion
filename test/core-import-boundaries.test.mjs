import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT, importGraph, importsOf, rel, resolveSpecifier, sourceFiles, under } from "./helpers/import-graph.mjs";

// 依赖边界（docs 架构方案第 2.1 节）：Core 不得依赖 adapters / transports / agent / 卡片业务；
// 桌面共享层与传输层不得反向依赖组合入口（agent）。

function violations(files, allowed) {
  const found = [];
  for (const file of files) {
    for (const specifier of importsOf(file)) {
      const target = resolveSpecifier(file, specifier);
      if (!target && specifier.startsWith(".")) { found.push(`${rel(file)} → ${specifier}（不存在）`); continue; }
      if (!allowed(file, target, specifier)) found.push(`${rel(file)} → ${target ? rel(target) : specifier}`);
    }
  }
  return found;
}

test("src/core 只依赖 src/core 与 node: 内置模块", () => {
  const files = sourceFiles("src/core");
  assert.ok(files.length >= 4);
  assert.deepEqual(violations(files, (_file, target, specifier) => (target ? under(target, "src/core") : specifier.startsWith("node:"))), []);
});

test("src/core 的可达模块闭包里没有 adapters / transports / agent / cards", () => {
  const { files } = importGraph(sourceFiles("src/core").map(rel));
  const forbidden = [...files].filter((file) => ["src/adapters", "src/transports", "src/agent", "cards"].some((dir) => under(file, dir)));
  assert.deepEqual(forbidden.map(rel), []);
});

test("桌面共享层与 CDP 传输层不反向依赖组合入口 src/agent", () => {
  const files = [...sourceFiles("src/adapters/shared"), ...sourceFiles("src/transports")];
  assert.deepEqual(violations(files, (_file, target) => !target || !under(target, "src/agent")), []);
});

test("桌面监管器已移出 Core，旧的 Codex 专用入口不再存在", () => {
  for (const legacy of ["src/core/host-supervisor.mjs", "src/agent/adapter.mjs", "src/agent/antigravity-host.mjs", "src/agent/controller.mjs", "src/agent/codex-args.mjs"]) {
    assert.equal(existsSync(resolve(ROOT, legacy)), false, legacy);
  }
});

test("渲染端 Core（runtime / platform / shell / media）不依赖具体宿主适配器；只有入口 entry.mjs 认识注册表", () => {
  const files = ["src/renderer/runtime", "src/renderer/platform", "src/renderer/shell", "src/renderer/media"].flatMap(sourceFiles);
  assert.deepEqual(violations(files, (_file, target) => !target || !under(target, "src/adapters")), []);
});

test("Shell 与卡片样式不再引用宿主自己的 CSS 令牌，统一走 --cc-* 主题变量", () => {
  const files = [...sourceFiles("src/renderer/shell"), ...sourceFiles("cards")];
  const offenders = files.filter((file) => /var\(--(?:color-token|color-background|cubic-move)/.test(readFileSync(file, "utf8")));
  assert.deepEqual(offenders.map(rel), []);
});
