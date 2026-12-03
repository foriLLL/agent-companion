// @getpaseo/plugin/client/ui 替身。SidebarRow 与 Paseo 0.18.2 一致：不在侧栏条目上下文里渲染时抛错
// （宿主的 useSidebarItemFrame("SidebarRow")），用来复现 P0-01。
import { createElement } from "react";

const host = (name) => {
  const Component = (props) => createElement(name, props, props.children);
  Component.displayName = name;
  return Component;
};

export function SidebarRow() {
  throw new Error("SidebarRow must render inside a sidebar item");
}
export const Icon = host("Icon");
export const ScrollView = host("ScrollView");
export const Loading = host("Loading");
export const WorkspaceRowBadge = host("WorkspaceRowBadge");
export const SettingsSection = host("SettingsSection");
export const SettingsCard = host("SettingsCard");
export const SettingsRow = host("SettingsRow");
export const SettingsSelect = host("SettingsSelect");
export const SettingsSwitch = host("SettingsSwitch");
export const SettingsAction = host("SettingsAction");
export const Modal = Object.assign(host("Modal"), { Content: host("ModalContent") });
export function useToast() {
  return globalThis.__PASEO__.toast;
}
