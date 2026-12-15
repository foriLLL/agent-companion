import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// 静态 import 图：只认字符串字面量的 import / export from / import()，足以约束仓库自己的模块边界。
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SPECIFIER = /(?:^|[^\w$.])(?:import|export)\s*(?:[^"'`;]*?\sfrom\s*)?["']([^"']+)["']|(?:^|[^\w$.])import\(\s*["']([^"']+)["']\s*\)/gm;

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

export function importsOf(file) {
  const source = stripComments(readFileSync(file, "utf8"));
  const specifiers = [];
  for (const match of source.matchAll(SPECIFIER)) specifiers.push(match[1] ?? match[2]);
  return specifiers;
}

export function resolveSpecifier(from, specifier) {
  if (!specifier.startsWith(".")) return null;
  const target = resolve(dirname(from), specifier);
  return existsSync(target) && statSync(target).isFile() ? target : null;
}

/** 从入口出发的可达模块集合（仓库内文件，绝对路径）与外部依赖（node: / 包名）。 */
export function importGraph(entries) {
  const files = new Set();
  const external = new Set();
  const edges = [];
  const queue = entries.map((entry) => resolve(ROOT, entry));
  while (queue.length) {
    const file = queue.pop();
    if (files.has(file)) continue;
    files.add(file);
    for (const specifier of importsOf(file)) {
      const target = resolveSpecifier(file, specifier);
      if (target) { edges.push([file, target]); queue.push(target); }
      else if (!specifier.startsWith(".")) external.add(specifier);
      else throw new Error(`${relative(ROOT, file)} 引用了不存在的模块 ${specifier}`);
    }
  }
  return { files, external, edges };
}

export const rel = (file) => relative(ROOT, file).split("\\").join("/");
export const under = (file, dir) => rel(file).startsWith(`${dir}/`);
/** 目录下全部手写 .mjs 源文件（不含生成产物）。 */
export function sourceFiles(dir) {
  const result = [];
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (path.endsWith(".mjs") && !path.endsWith(".generated.mjs")) result.push(path);
    }
  };
  walk(resolve(ROOT, dir));
  return result;
}
