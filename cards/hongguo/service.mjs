import { HongguoService } from "./hongguo-service.mjs";

export const HONGGUO_OPERATIONS = Object.freeze([
  "home", "feed.next", "search", "list.get", "list.add", "list.remove", "detail", "image.load",
  "playback.open", "playback.switch", "playback.hls.fetch", "playback.stop"
]);

export function createService({ hongguoService, config } = {}) {
  const engine = hongguoService ?? new HongguoService({ loadConfig: config?.load });
  return {
    methods: Object.fromEntries(HONGGUO_OPERATIONS.map(operation => [operation, (params, context) => engine.handleRpc(`hongguo.${operation}`, params, context)])),
    cleanupMethods: ["playback.stop"],
    disposeTarget: targetId => engine.disposeTarget?.(targetId),
    dispose: () => engine.dispose?.()
  };
}
