/**
 * Card Action 控制协议（纯逻辑）：任何卡片都可以按统一 Schema 声明向上暴露给 Agent 的只读 / 写动作。
 * 同一份声明同时驱动 CLI（`agent-companion action <cardId> <action>`、`agent-companion board …`）与参数校验，
 * 将来接 MCP 只需把 describeActions() 的结果包成工具清单、把调用转给 invokeAction()，业务零重复。
 *
 * 动作声明：
 * {
 *   name: "rename", kind: "read" | "write",
 *   summary: { zh, en },
 *   requires: ["board"],                       // 需要卡片 api 上存在的后台接口
 *   params: [{ name, type, required?, positional?, flag?, nullable?, enum?, min?, max?, skipWith?, description? }],
 *   check?(params),                            // 跨参数校验（例如「给出 id 或 --query 二选一」）
 *   run(api, params, context)                  // context: { signal, ifRevision }
 * }
 * 写动作自动多一个可选参数 ifRevision（CLI `--if-revision`），用于乐观并发。
 * 位置参数的 skipWith 列出与它互斥的参数：命令行给了其中之一时跳过这个位置参数（例如给了 --query 就不再把
 * 第一个位置值当成任务 id，`rename --query 词 新名` 里的「新名」落到 name 上）。
 *
 * 调用时 api 按动作裁剪：只含动作 requires 声明的接口；读动作拿到的是接口的只读视图（接口对象上的 readOnly），
 * 没有只读视图的接口不交给读动作（UNSUPPORTED），读动作因此拿不到任何写方法。
 */

export const ACTION_KINDS = Object.freeze(["read", "write"]);
export const PARAM_TYPES = Object.freeze(["string", "integer", "boolean", "ref"]);
const NAME = /^[a-z][a-z0-9-]*$/;
const PARAM_NAME = /^[a-z][a-zA-Z0-9]*$/;
const MAX_STRING = 2000;

export function actionError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

const kebab = (name) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

const IF_REVISION = Object.freeze({
  name: "ifRevision", type: "integer", min: 0, flag: "if-revision",
  description: Object.freeze({ zh: "只在看板仍是这个 revision 时修改（乐观并发）", en: "Only apply when the revision still matches" })
});

function defineParam(raw, actionName) {
  if (!raw || typeof raw !== "object" || !PARAM_NAME.test(raw.name ?? "")) throw new TypeError(`动作 ${actionName} 的参数名无效`);
  if (!PARAM_TYPES.includes(raw.type)) throw new TypeError(`动作 ${actionName} 的参数 ${raw.name} 类型无效`);
  if (raw.enum !== undefined && (!Array.isArray(raw.enum) || raw.enum.length === 0)) throw new TypeError(`动作 ${actionName} 的参数 ${raw.name} 的 enum 无效`);
  if (raw.skipWith !== undefined && (!raw.positional || !Array.isArray(raw.skipWith) || !raw.skipWith.every((name) => PARAM_NAME.test(name)))) {
    throw new TypeError(`动作 ${actionName} 的参数 ${raw.name} 的 skipWith 无效（只用于位置参数）`);
  }
  return Object.freeze({
    name: raw.name,
    type: raw.type,
    required: raw.required === true,
    positional: raw.positional === true,
    nullable: raw.nullable === true,
    flag: raw.positional ? null : (raw.flag ?? kebab(raw.name)),
    ...(raw.enum ? { enum: Object.freeze([...raw.enum]) } : {}),
    ...(Number.isFinite(raw.min) ? { min: raw.min } : {}),
    ...(Number.isFinite(raw.max) ? { max: raw.max } : {}),
    ...(raw.skipWith ? { skipWith: Object.freeze([...raw.skipWith]) } : {}),
    ...(raw.description ? { description: Object.freeze({ ...raw.description }) } : {})
  });
}

export function defineAction(raw) {
  if (!raw || typeof raw !== "object" || !NAME.test(raw.name ?? "")) throw new TypeError(`动作名无效：${JSON.stringify(raw?.name)}`);
  if (!ACTION_KINDS.includes(raw.kind)) throw new TypeError(`动作 ${raw.name} 的 kind 必须是 read / write`);
  if (typeof raw.run !== "function") throw new TypeError(`动作 ${raw.name} 缺少 run`);
  const params = (raw.params ?? []).map((param) => defineParam(param, raw.name));
  if (raw.kind === "write" && !params.some((param) => param.name === "ifRevision")) params.push(IF_REVISION);
  const names = params.map((param) => param.name);
  if (new Set(names).size !== names.length) throw new TypeError(`动作 ${raw.name} 的参数名重复`);
  for (const param of params) {
    for (const other of param.skipWith ?? []) if (!names.includes(other)) throw new TypeError(`动作 ${raw.name} 的参数 ${param.name} 的 skipWith 指向不存在的参数 ${other}`);
  }
  return Object.freeze({
    name: raw.name,
    kind: raw.kind,
    summary: Object.freeze({ zh: raw.summary?.zh ?? raw.name, en: raw.summary?.en ?? raw.name }),
    requires: Object.freeze([...(raw.requires ?? [])]),
    params: Object.freeze(params),
    check: typeof raw.check === "function" ? raw.check : null,
    run: raw.run
  });
}

/** 一张卡片的动作集合（按名字索引，保持声明顺序）。 */
export function defineCardActions(specs) {
  const actions = specs.map(defineAction);
  const byName = new Map(actions.map((action) => [action.name, action]));
  if (byName.size !== actions.length) throw new TypeError("卡片动作名重复");
  return Object.freeze({ list: Object.freeze(actions), get: (name) => byName.get(name) ?? null });
}

/** JSON 可序列化的动作描述（CLI `--describe`、将来的 MCP 工具清单）。 */
export function describeActions(actions) {
  return actions.list.map(({ name, kind, summary, requires, params }) => ({
    name, kind, summary, requires: [...requires],
    params: params.map(({ name: paramName, type, required, positional, nullable, flag, enum: values, min, max, skipWith, description }) => ({
      name: paramName, type, required, positional, nullable, ...(flag ? { flag: `--${flag}` } : {}),
      ...(values ? { enum: [...values] } : {}), ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}),
      ...(skipWith ? { skipWith: [...skipWith] } : {}),
      ...(description ? { description } : {})
    }))
  }));
}

function coerce(param, value) {
  if (value === null || value === undefined) {
    if (value === null && !param.nullable) throw actionError("INVALID_ARGUMENT", `参数 ${param.name} 不能为空`);
    return value;
  }
  switch (param.type) {
    case "boolean":
      if (typeof value !== "boolean") throw actionError("INVALID_ARGUMENT", `参数 ${param.name} 必须是布尔值`);
      return value;
    case "integer": {
      const number = typeof value === "string" && /^-?\d+$/.test(value) ? Number(value) : value;
      if (!Number.isSafeInteger(number)) throw actionError("INVALID_ARGUMENT", `参数 ${param.name} 必须是整数`);
      if ((param.min !== undefined && number < param.min) || (param.max !== undefined && number > param.max)) {
        throw actionError("INVALID_ARGUMENT", `参数 ${param.name} 超出范围 ${param.min ?? "-∞"}–${param.max ?? "∞"}`);
      }
      return number;
    }
    default: {
      if (typeof value !== "string" || value.length > MAX_STRING) throw actionError("INVALID_ARGUMENT", `参数 ${param.name} 必须是不超过 ${MAX_STRING} 字符的字符串`);
      if (param.enum && !param.enum.includes(value)) throw actionError("INVALID_ARGUMENT", `参数 ${param.name} 必须是 ${param.enum.join(" / ")}`);
      if (param.type === "ref" && !/^[A-Za-z0-9_.:%-]{1,512}$/.test(value)) throw actionError("INVALID_ID", `参数 ${param.name} 不是合法的会话 id 或前缀`);
      return value;
    }
  }
}

/** 严格校验参数：不允许多余字段，类型 / 范围 / 枚举不符报 INVALID_ARGUMENT，缺必需参数同样报错。 */
export function normalizeActionParams(action, input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw actionError("INVALID_ARGUMENT", "参数必须是对象");
  const known = new Map(action.params.map((param) => [param.name, param]));
  for (const key of Object.keys(input)) if (!known.has(key)) throw actionError("INVALID_ARGUMENT", `动作 ${action.name} 不接受参数 ${key}`);
  const params = {};
  for (const param of action.params) {
    const value = coerce(param, input[param.name]);
    if (value === undefined) {
      if (param.required) throw actionError("INVALID_ARGUMENT", `动作 ${action.name} 缺少参数 ${param.name}`);
      continue;
    }
    params[param.name] = value;
  }
  action.check?.(params);
  return params;
}

const splitFlag = (arg) => (arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined]);

// 取标志的值：--flag=value 或下一个参数；缺值、空值、或下一个参数本身是 --标志 时报错（不把 --json 之类误当成取值）。
function flagValue(argv, index, flag, inline) {
  if (inline !== undefined) {
    if (inline === "") throw actionError("INVALID_ARGUMENT", `${flag} 的取值不能为空`);
    return { value: inline, next: index };
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw actionError("INVALID_ARGUMENT", `${flag} 需要取值`);
  if (value === "") throw actionError("INVALID_ARGUMENT", `${flag} 的取值不能为空`);
  return { value, next: index + 1 };
}

/**
 * 先取出全局参数（例如 --host、--json），在加载任何动作代码之前就能确定宿主等上下文。
 * globals：`[{ flag, value }]`。重复、缺值、空值一律报 INVALID_ARGUMENT（不静默取第一个）。
 * 返回 `{ values: Map<flag, string | true>, rest }`；`--` 之后的参数原样留在 rest 里。
 */
export function parseGlobalArgs(argv, globals = []) {
  const values = new Map();
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") { rest.push(...argv.slice(index)); break; }
    const [flag, inline] = splitFlag(arg);
    const global = globals.find((entry) => entry.flag === flag);
    if (!global) { rest.push(arg); continue; }
    if (values.has(flag)) throw actionError("INVALID_ARGUMENT", `${flag} 重复给出`);
    if (global.value) {
      const { value, next } = flagValue(argv, index, flag, inline);
      values.set(flag, value);
      index = next;
    } else {
      if (inline !== undefined) throw actionError("INVALID_ARGUMENT", `${flag} 不接受取值`);
      values.set(flag, true);
    }
  }
  return { values, rest };
}

/**
 * 把命令行参数解析成动作参数：位置参数按声明顺序（给了 skipWith 里的参数时跳过对应位置参数），
 * 其余是 `--flag value` / `--flag`（布尔）。重复、缺值、空值、不认识的参数一律报 INVALID_ARGUMENT。
 * globals（例如 --host、--json）与动作参数在**同一遍**里按原始 argv 解析，参数边界不会因先摘掉全局参数而错位：
 * `--query --host codex release` 中 --query 后紧跟的是标志，报缺值，绝不把 release 当成 --query 的取值。
 * 返回 { params, globals, rest }：globals 是 Map<flag, string | true>，rest 是同样内容的 argv 形式（兼容旧调用方）。
 */
export function parseActionArgv(action, argv, { globals = [] } = {}) {
  const params = {};
  const globalValues = new Map();
  const flags = new Map(action.params.filter((param) => param.flag).map((param) => [`--${param.flag}`, param]));
  const values = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") { values.push(...argv.slice(index + 1)); break; }
    const [flag, inline] = splitFlag(arg);
    const global = globals.find((entry) => entry.flag === flag);
    if (global) {
      if (globalValues.has(flag)) throw actionError("INVALID_ARGUMENT", `${flag} 重复给出`);
      if (global.value) {
        const { value, next } = flagValue(argv, index, flag, inline);
        globalValues.set(flag, value);
        index = next;
      } else {
        if (inline !== undefined) throw actionError("INVALID_ARGUMENT", `${flag} 不接受取值`);
        globalValues.set(flag, true);
      }
      continue;
    }
    const param = flags.get(flag);
    if (param) {
      if (Object.hasOwn(params, param.name)) throw actionError("INVALID_ARGUMENT", `${flag} 重复给出`);
      if (param.type === "boolean") {
        if (inline !== undefined) throw actionError("INVALID_ARGUMENT", `${flag} 不接受取值`);
        params[param.name] = true;
      } else {
        const { value, next } = flagValue(argv, index, flag, inline);
        params[param.name] = value;
        index = next;
      }
      continue;
    }
    if (arg.startsWith("--")) throw actionError("INVALID_ARGUMENT", `动作 ${action.name} 不认识参数 ${flag}`);
    values.push(arg);
  }
  // 给了互斥参数（例如 --query）的位置参数不再占位：后面的位置值依次落到下一个位置参数上。
  const positional = action.params.filter((param) => param.positional && !(param.skipWith ?? []).some((name) => Object.hasOwn(params, name)));
  if (values.length > positional.length) throw actionError("INVALID_ARGUMENT", `动作 ${action.name} 多出了参数 ${values.slice(positional.length).join(" ")}`);
  values.forEach((value, index) => { params[positional[index].name] = value; });
  const rest = [];
  for (const [flag, value] of globalValues) rest.push(...(value === true ? [flag] : [flag, value]));
  return { params, globals: globalValues, rest };
}

const API_CONTEXT = Object.freeze(["apiVersion", "card", "host", "hostInfo"]);

/**
 * 按动作裁剪 api：只交出动作 requires 声明的接口（外加宿主与卡片的只读描述）；读动作只拿接口的只读视图。
 * 接口对象的 readOnly 是它自己声明的只读视图（例如看板控制面的 list / get / sessions / trace），没有时读动作拿不到这个接口。
 */
export function scopeActionApi(action, api) {
  const scoped = {};
  for (const key of API_CONTEXT) if (api?.[key] !== undefined) scoped[key] = api[key];
  for (const requirement of action.requires) {
    const value = api?.[requirement];
    if (!value) continue;
    if (action.kind === "write") scoped[requirement] = value;
    else if (value.readOnly && typeof value.readOnly === "object") scoped[requirement] = value.readOnly;
  }
  return Object.freeze(scoped);
}

/** 调用动作：按动作裁剪 api、检查所需接口（UNSUPPORTED），校验参数，再执行。 */
export async function invokeAction(actions, name, { api, params = {}, signal } = {}) {
  const action = actions.get(name);
  if (!action) throw actionError("UNSUPPORTED", `没有名为 ${name} 的动作`);
  const scoped = scopeActionApi(action, api);
  const missing = action.requires.filter((requirement) => !scoped[requirement]);
  if (missing.length > 0) throw actionError("UNSUPPORTED", `当前宿主不提供动作 ${name} 需要的接口：${missing.join(", ")}`);
  const normalized = normalizeActionParams(action, params);
  signal?.throwIfAborted();
  return action.run(scoped, normalized, { signal });
}
