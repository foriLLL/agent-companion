// 渲染测试用的 Node 加载钩子：把 .tsx 用 TypeScript 转成 JS，并把宿主模块（react-native、
// @getpaseo/plugin/client、@getpaseo/plugin/client/ui）与 client/web.ts 换成 tests/helpers/mocks 里的替身。
// 只在 tests/render.spec.mjs 里经 module.register 启用，不影响其它用例。
import { readFile } from "node:fs/promises";
import ts from "typescript";

const MOCKS = {
  "react-native": new URL("./mocks/react-native.mjs", import.meta.url).href,
  "@getpaseo/plugin/client": new URL("./mocks/paseo-client.mjs", import.meta.url).href,
  "@getpaseo/plugin/client/ui": new URL("./mocks/paseo-ui.mjs", import.meta.url).href,
};
const WEB_MOCK = new URL("./mocks/web.mjs", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (Object.hasOwn(MOCKS, specifier)) return { url: MOCKS[specifier], shortCircuit: true };
  if (specifier === "./web.ts" && context.parentURL?.includes("/client/")) return { url: WEB_MOCK, shortCircuit: true };
  if (specifier === "./client/web.ts" && context.parentURL?.endsWith("/index.client.tsx")) return { url: WEB_MOCK, shortCircuit: true };
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (!url.endsWith(".tsx")) return nextLoad(url, context);
  const source = await readFile(new URL(url), "utf8");
  const output = ts.transpileModule(source, {
    fileName: new URL(url).pathname,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      verbatimModuleSyntax: false,
      allowImportingTsExtensions: true,
      rewriteRelativeImportExtensions: false,
    },
  });
  return { format: "module", source: output.outputText, shortCircuit: true };
}
