import { createThemeMirror } from "./mirror-theme.mjs";

// 卡片抽屉之外、页面最顶层的浮层，例如快捷键唤出的面板。抽屉收起时整块 display:none + inert，
// 放在卡片自己 ShadowRoot 里的浮层（含 popover）都显示不出来，所以由平台在文档根上另开一层。
// 宿主节点第一次取 root 时才创建，被移走后下次取时重建；卡片卸载时由 effects 移除。
// 宿主本身不接收指针事件，业务在浮层里需要交互的元素自行设置 pointer-events。
// 默认在文档根上、层级最高（Codex / Antigravity 注入版）。嵌入别的宿主时可以传 zIndex 与 place(host)：
// 例如 Paseo 抽屉把浮层放在自己旁边、宿主 #overlay-root 之前，宿主的弹窗和菜单照常盖在上面；
// 这时 topLayer 为 false，卡片也不该再用 popover 之类的顶层元素（顶层会盖住宿主弹窗）。
export function createOverlayLayer({ document: doc, cardId, effects, source = null, zIndex = 2147483647, place = null }) {
  let host = null;
  let root = null;
  let disposed = false;
  const mirror = createThemeMirror({ doc, source });

  effects.add(() => {
    disposed = true;
    mirror.disconnect();
    host?.remove();
    host = null;
    root = null;
  });
  return Object.freeze({
    /** 浮层是否在页面最顶层（盖住宿主自己的弹窗）。 */
    topLayer: typeof place !== "function",
    get root() {
      if (disposed) throw Object.assign(new Error("卡片实例已卸载"), { code: "STATE_DISPOSED" });
      if (!host?.isConnected) {
        host?.remove();
        host = doc.createElement("div");
        host.id = `agent-companion-overlay-${cardId}`;
        // 默认高于卡片抽屉（2147483646）；color-scheme 让浮层里的系统色随宿主明暗切换。
        host.style.cssText = `all:initial !important;position:fixed !important;inset:0 !important;z-index:${zIndex} !important;`
          + "pointer-events:none !important;color-scheme:light dark !important";
        root = host.attachShadow({ mode: "open" });
        if (typeof place === "function") place(host);
        if (!host.isConnected) doc.documentElement.append(host);
      }
      mirror.attach(host);
      return root;
    }
  });
}
