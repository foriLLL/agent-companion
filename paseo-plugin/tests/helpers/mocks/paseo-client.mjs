// @getpaseo/plugin/client 替身：数据来自 globalThis.__PASEO__（测试在渲染前设置），记录 RPC / 订阅调用。
import { useMemo } from "react";

function state() {
  const value = globalThis.__PASEO__;
  if (!value) throw new Error("测试没有设置 globalThis.__PASEO__");
  return value;
}

export function defineTranslations(definition) {
  return { ...definition, message: (key) => ({ key }) };
}

export function useTranslation() {
  const locale = state().locale ?? "zh-CN";
  // 与宿主一致：同一语言下 t 是稳定的。
  return useMemo(() => ({ locale, t: (key, vars) => (vars ? `${key} ${JSON.stringify(vars)}` : key) }), [locale]);
}

export function useSettings() {
  return state().settings;
}

export function useAgents(query = {}) {
  const { agents } = state();
  state().agentQueries?.push(query);
  let list = agents.filter((agent) => !query.hosts || query.hosts.includes(agent.hostId));
  if (query.where) list = list.filter(query.where);
  if (typeof query.orderBy === "function") list = [...list].sort(query.orderBy);
  if (!query.groupBy) return list.map((agent) => agent.ref);
  const groups = new Map();
  for (const agent of list) {
    const key = query.groupBy(agent);
    if (!groups.has(key)) groups.set(key, { key, title: null, color: null, items: [] });
    groups.get(key).items.push(agent.ref);
  }
  return [...groups.values()];
}

export function useAgent(ref) {
  const key = typeof ref === "string" ? ref : ref.key;
  return state().agents.find((agent) => agent.ref.key === key || agent.id === key) ?? null;
}

export function useWorkspace(ref, selector) {
  const id = typeof ref === "string" ? ref : ref.id;
  const workspace = state().workspaces?.[id] ?? null;
  return workspace && selector ? selector(workspace) : workspace;
}

export function usePaseo() {
  return state().paseo;
}

export function useRpc(contract) {
  return state().rpc(contract.name);
}

export function useSubscription(contract, input, onEvent) {
  return state().subscribe(contract.name, input, onEvent);
}

/** 与宿主一致（@getpaseo/plugin/client 的 useTabState）：按 schema 校验 tab.state，无效时用默认值；写入交给 tab.setState。 */
export function useTabState(tab, schema, defaultState) {
  const parsed = schema.safeParse(tab.state);
  return [parsed.success ? parsed.data : defaultState, (next) => tab.setState(next)];
}
