/**
 * 页面布局同步的统计（Adapter 诊断与 bench-renderer 用）：次数、总耗时、最大值、最近 200 次的耗时与其 P95，
 * 另按种类（full 完整扫描 / geometry 几何跟随 / probe 留白探测 …）分别汇总。嵌套的计时计入外层样本，只另记分类汇总。
 * 只记数字，不保留任何页面内容。
 */
export function createLayoutStats({ window: size = 200 } = {}) {
  const samples = [];
  const stats = { runs: 0, totalMs: 0, maxMs: 0 };
  const kinds = new Map();
  let depth = 0;
  const p95Of = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] : 0;
  };
  const recordKind = (kind, elapsed) => {
    const entry = kinds.get(kind) ?? { runs: 0, totalMs: 0, maxMs: 0, samples: [] };
    entry.runs += 1;
    entry.totalMs += elapsed;
    entry.maxMs = Math.max(entry.maxMs, elapsed);
    entry.samples.push(elapsed);
    if (entry.samples.length > size) entry.samples.shift();
    kinds.set(kind, entry);
  };
  return {
    record(elapsed, kind = "full") {
      recordKind(kind, elapsed);
      stats.runs += 1;
      stats.totalMs += elapsed;
      stats.maxMs = Math.max(stats.maxMs, elapsed);
      samples.push(elapsed);
      if (samples.length > size) samples.shift();
    },
    /** fn 的一次同步执行计入统计（异常照常抛出）；嵌套在另一次计时里的只计入分类汇总。 */
    measure(fn, kind = "full") {
      const startedAt = performance.now();
      depth += 1;
      try { return fn(); } finally {
        depth -= 1;
        const elapsed = performance.now() - startedAt;
        if (depth === 0) this.record(elapsed, kind);
        else recordKind(kind, elapsed);
      }
    },
    snapshot() {
      return {
        ...stats, p95Ms: p95Of(samples), samples: samples.map((value) => Math.round(value * 100) / 100),
        byKind: Object.fromEntries([...kinds].map(([kind, entry]) => [kind, {
          runs: entry.runs, totalMs: Math.round(entry.totalMs * 100) / 100, maxMs: Math.round(entry.maxMs * 100) / 100, p95Ms: Math.round(p95Of(entry.samples) * 100) / 100
        }]))
      };
    }
  };
}
