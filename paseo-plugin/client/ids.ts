// 播放面板的 targetId：后台按它归属播放会话与临时文件。不依赖 crypto（Hermes 上不一定有）。
export function createTargetId(random: () => number = Math.random, now: () => number = Date.now): string {
  let suffix = "";
  while (suffix.length < 16) suffix += Math.floor(random() * 36 ** 4).toString(36).padStart(4, "0");
  return `t${now().toString(36)}${suffix.slice(0, 16)}`;
}

/** 与 Paseo 的 createEntityRefs 同形（key = JSON.stringify([hostId, id])），按 host 精确定位工作区。 */
export function hostWorkspaceRef(hostId: string, id: string) {
  return Object.freeze({ kind: "workspace" as const, key: JSON.stringify([hostId, id]), hostId, id });
}
