// react-native 替身：只把组件渲染成同名宿主元素，Platform.OS 由测试经 globalThis.__RN_OS__ 指定。
import { createElement, forwardRef } from "react";

const host = (name) => {
  const Component = forwardRef((props, ref) => createElement(name, { ...props, ref }));
  Component.displayName = name;
  return Component;
};

export const View = host("View");
export const Text = host("Text");
export const Pressable = host("Pressable");
export const Image = host("Image");
export const Platform = {
  get OS() {
    return globalThis.__RN_OS__ ?? "web";
  },
};
