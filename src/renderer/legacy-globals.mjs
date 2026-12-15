// 改名与平台化之前注入过的页面全局：只用于识别和清理，新代码不要写入它们（见 AGENTS.md「改名兼容」）。
export function cleanupLegacyGlobals(doc = document) {
  try { globalThis.__CODEX_HG__?.unmount?.(); } catch {}
  delete globalThis.__CODEX_HG__;
  for (const id of ["codex-hg-root", "codex-hg-rail"]) doc.getElementById(id)?.remove();
  // 改名前（Codex Companion）注入的 runtime：自动更新只重启 agent、不重启宿主，页面里可能还留着它。
  try { globalThis.__CODEX_COMPANION_RENDERER__?.cancelPending?.(); } catch {}
  try { globalThis.__CODEX_COMPANION__?.unmount?.(); } catch {}
  delete globalThis.__CODEX_COMPANION_RENDERER__;
  delete globalThis.__CODEX_COMPANION__;
  for (const id of ["codex-companion-root", "codex-companion-rail"]) doc.getElementById(id)?.remove();
}
