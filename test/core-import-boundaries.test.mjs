import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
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

test("具体宿主适配器之间没有横向依赖：codex / antigravity / t3-code 只经 src/adapters/shared 共享代码", () => {
  const concrete = ["codex", "antigravity", "t3-code"];
  const offenders = [];
  for (const host of concrete) {
    const others = concrete.filter((other) => other !== host).map((other) => `src/adapters/${other}`);
    offenders.push(...violations(sourceFiles(`src/adapters/${host}`), (_file, target) => !target || !others.some((dir) => under(target, dir))));
  }
  assert.deepEqual(offenders, []);
  // 传递闭包同样不越界：从某个宿主出发只能经 shared 等公共模块，绕回另一个具体宿主也算横向依赖。
  for (const host of concrete) {
    const { files } = importGraph(sourceFiles(`src/adapters/${host}`).map(rel));
    const reached = [...files].map(rel).filter((file) => concrete.some((other) => other !== host && file.startsWith(`src/adapters/${other}/`)));
    assert.deepEqual(reached, [], `${host} 的导入闭包不得进入其它具体宿主`);
  }
  assert.ok(sourceFiles("src/adapters/shared/sessions").length > 0, "共享的会话辅助在 src/adapters/shared/sessions");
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

const CLI_FORBIDDEN = Object.freeze([
  // 页面渲染产物与注入
  "src/renderer-embedded.generated.mjs", "src/injection.mjs", "src/renderer/", "src/rpc-bridge.mjs",
  // CDP 传输
  "src/transports/",
  // 媒体
  "src/platform/media/", "sdk/media.mjs", "sdk/renderer-media.mjs",
  // 主动控制宿主（桌面进程、原生助手、启动 / 退出、注入会话、完整适配器）
  "src/adapters/shared/desktop/", "src/launcher.mjs", "src/daemon.mjs", "src/agent/", "src/adapters/index.mjs",
  "src/adapters/codex/index.mjs", "src/adapters/antigravity/index.mjs", "src/adapters/t3-code/index.mjs",
  "src/agent-companion-service.mjs", "src/platform/services/", "src/commands/app.mjs"
]);

function forbiddenIn(files) {
  return [...files].map(rel).filter((file) => CLI_FORBIDDEN.some((prefix) => (prefix.endsWith("/") ? file.startsWith(prefix) : file === prefix)));
}

test("CLI 入口静态只依赖改名兼容模块；控制面命令（board / action / skills）的完整导入图不含渲染产物、CDP、媒体与主动宿主控制", () => {
  const entry = resolve(ROOT, "src/cli.mjs");
  const staticImports = [...new Set(importsOf(entry).filter((specifier) => !specifier.startsWith("./commands/")))];
  assert.deepEqual(staticImports.sort(), ["./platform/legacy-names.mjs", "node:url"]);
  const { files, external } = importGraph(["src/commands/board.mjs", "src/commands/action.mjs", "src/commands/skills.mjs", "cards/tasks/actions.mjs"]);
  assert.deepEqual(forbiddenIn(files), []);
  // node: 与 bun:（Bun 编译版的运行时内置模块，例如 bun:sqlite）都不是 npm 依赖。
  assert.deepEqual([...external].filter((name) => !name.startsWith("node:") && !name.startsWith("bun:")), [], "不引入任何 npm 依赖");
});

test("独立 Skill 与 Core 互不耦合：skills/ 里只有文档，Core / 运行时代码不内嵌 Skill 文本、不引用 skills/ 目录", () => {
  const skillFiles = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else skillFiles.push(rel(path));
    }
  };
  walk(resolve(ROOT, "skills"));
  assert.ok(skillFiles.length > 0);
  assert.deepEqual(skillFiles.filter((file) => !file.endsWith(".md")), [], "Skill 只含 Markdown，不含可执行代码");
  const runtime = [...sourceFiles("src/core"), ...sourceFiles("src/agent"), ...sourceFiles("src/renderer"), ...sourceFiles("src/platform")];
  const offenders = runtime.filter((file) => /name: task-board|skills\/task-board|SKILL\.md/.test(readFileSync(file, "utf8")));
  assert.deepEqual(offenders.map(rel), []);
});
