/**
 * 页面布局同步的统计（Adapter 诊断与 bench-renderer 用）：次数、总耗时、最大值、最近 200 次的耗时与其 P95。
 * 只记数字，不保留任何页面内容。
 */
export function createLayoutStats({ window: size = 200 } = {}) {
  const samples = [];
  const stats = { runs: 0, totalMs: 0, maxMs: 0 };
  return {
    record(elapsed) {
      stats.runs += 1;
      stats.totalMs += elapsed;
      stats.maxMs = Math.max(stats.maxMs, elapsed);
      samples.push(elapsed);
      if (samples.length > size) samples.shift();
    },
    /** fn 的一次同步执行计入统计（异常照常抛出）。 */
    measure(fn) {
      const startedAt = performance.now();
      try { return fn(); } finally { this.record(performance.now() - startedAt); }
    },
    snapshot() {
      const sorted = [...samples].sort((a, b) => a - b);
      const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] : 0;
      return { ...stats, p95Ms: p95, samples: samples.map((value) => Math.round(value * 100) / 100) };
    }
  };
}
