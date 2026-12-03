// client/web.ts 替身：记录每次挂载与卸载，不碰 DOM。
export function mountMediaCard(_container, options) {
  const record = { options, disposed: false };
  globalThis.__PASEO__.mounts.push(record);
  return {
    dispose: async () => {
      record.disposed = true;
    },
    setTheme: () => {},
    isPlaying: () => globalThis.__PASEO__.playing === true,
    pauseMedia: () => {},
  };
}
export function isWebPlatform() {
  return true;
}
