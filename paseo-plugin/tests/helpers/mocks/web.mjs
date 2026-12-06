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
