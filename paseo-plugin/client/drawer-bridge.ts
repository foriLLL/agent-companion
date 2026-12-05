// 全局伴侣抽屉与 React 组件之间的桥：抽屉控制器（client/web.ts 创建，只在桌面 / 网页端存在）登记到这里，
// 顶栏图标组件、占位面板、标题栏按钮与命令面板通过它切换抽屉、推送实时主题与「当前页有顶栏按钮」。
// 纯逻辑，不碰 DOM；原生端没有控制器，所有调用都是空操作。
import type { CompanionThemeColors } from "@agent-companion/companion-core/web";

/** 桥用到的那部分抽屉控制器（测试里用假的）。 */
export interface DrawerControllerLike {
  open(): void;
  close(): void;
  toggle(): boolean;
  isOpen(): boolean;
  setTheme(colors: CompanionThemeColors): void;
  setHeaderPresent(present: boolean): void;
  setWorkspace(workspaceId: string | null): void;
}

interface HeaderEntry {
  workspaceId: string;
  theme: CompanionThemeColors;
}

export class DrawerBridge {
  #controller: DrawerControllerLike | null = null;
  readonly #headers = new Map<number, HeaderEntry>();
  #sequence = 0;
  #theme: CompanionThemeColors | null = null;
  #workspaceId: string | null = null;

  get attached(): boolean {
    return this.#controller !== null;
  }

  get headerCount(): number {
    return this.#headers.size;
  }

  /** 控制器登记：把已经知道的主题、工作区与顶栏状态补发给它。 */
  attach(controller: DrawerControllerLike): void {
    this.#controller = controller;
    if (this.#theme) controller.setTheme(this.#theme);
    controller.setWorkspace(this.#workspaceId);
    controller.setHeaderPresent(this.#headers.size > 0);
  }

  /** 只撤下自己登记的那个（热重载时新控制器可能已经先登记）。 */
  detach(controller: DrawerControllerLike): void {
    if (this.#controller === controller) this.#controller = null;
  }

  /** 切换抽屉；没有控制器（原生端、尚未就绪）时返回 false。 */
  toggle(): boolean {
    return this.#controller?.toggle() ?? false;
  }

  open(): boolean {
    if (!this.#controller) return false;
    this.#controller.open();
    return true;
  }

  isOpen(): boolean {
    return this.#controller?.isOpen() ?? false;
  }

  /** 顶栏图标组件挂载：记下它的工作区与实时主题，返回之后更新 / 卸载用的标记。 */
  headerMounted(workspaceId: string, theme: CompanionThemeColors): number {
    const token = ++this.#sequence;
    this.#headers.set(token, { workspaceId, theme });
    this.#publish(workspaceId, theme);
    this.#controller?.setHeaderPresent(true);
    return token;
  }

  headerUpdated(token: number | null, workspaceId: string, theme: CompanionThemeColors): void {
    if (token === null || !this.#headers.has(token)) return;
    this.#headers.set(token, { workspaceId, theme });
    this.#publish(workspaceId, theme);
  }

  headerUnmounted(token: number | null): void {
    if (token === null || !this.#headers.delete(token)) return;
    const latest = [...this.#headers.values()].at(-1);
    if (latest) this.#publish(latest.workspaceId, latest.theme);
    this.#controller?.setHeaderPresent(this.#headers.size > 0);
  }

  #publish(workspaceId: string, theme: CompanionThemeColors): void {
    this.#workspaceId = workspaceId;
    this.#controller?.setWorkspace(workspaceId);
    if (theme !== this.#theme) {
      this.#theme = theme;
      this.#controller?.setTheme(theme);
    }
  }
}

/** 本客户端唯一的桥（抽屉是页面级单例）。 */
export const drawerBridge = new DrawerBridge();
