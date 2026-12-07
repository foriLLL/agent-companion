// client/web.ts 替身：不碰 DOM。startCompanionDrawer 记录调用，把一个假的抽屉控制器登记到桥上，
// 返回的停止函数撤下控制器并记一笔，供入口路由测试检查「网页端启动抽屉、原生端不启动」。
export function startCompanionDrawer(client, options) {
  const record = { client, options, stopped: false, toggles: 0, opens: 0, open: false, theme: null, headerPresent: null, workspaceId: null };
  const controller = {
    open: () => {
      record.opens += 1;
      record.open = true;
    },
    close: () => {
      record.open = false;
    },
    toggle: () => {
      record.toggles += 1;
      record.open = !record.open;
      return record.open;
    },
    isOpen: () => record.open,
    setTheme: (theme) => {
      record.theme = theme;
    },
    setHeaderPresent: (present) => {
      record.headerPresent = present;
    },
    setWorkspace: (workspaceId) => {
      record.workspaceId = workspaceId;
    },
  };
  record.controller = controller;
  (globalThis.__DRAWERS__ ??= []).push(record);
  options.bridge.attach(controller);
  return async () => {
    record.stopped = true;
    options.bridge.detach(controller);
  };
}
export function isWebPlatform() {
  return true;
}
export function drawerLocale(locale) {
  return /^zh/i.test(locale ?? "") ? "zh-CN" : "en";
}
/** 测试环境没有页面信号。 */
export function webFocusSignals() {
  return undefined;
}
export function sidebarRowKey(hostId, workspaceId) {
  return `${hostId}:${workspaceId}`;
}
/** 侧栏任务色竖条替身：记下每行键当前的颜色，dispose 记一笔；入口测试检查「网页端建、原生端不建、停止时撤掉」。 */
export function startSidebarTaskBars() {
  const record = { rows: new Map(), tabs: new Map(), calls: [], tabCalls: [], disposed: false };
  (globalThis.__SIDEBAR_BARS__ ??= []).push(record);
  return {
    set(key, colors) {
      record.calls.push([key, colors]);
      if (colors?.length) record.rows.set(key, [...colors]);
      else record.rows.delete(key);
    },
    setTabs(entries) {
      const list = [...(entries ?? [])];
      record.tabCalls.push(list);
      record.tabs.clear();
      for (const [id, color] of list) if (color) record.tabs.set(id, color);
    },
    flush() {},
    get size() {
      return record.rows.size;
    },
    get tabSize() {
      return record.tabs.size;
    },
    dispose() {
      record.disposed = true;
      record.rows.clear();
      record.tabs.clear();
    },
  };
}
