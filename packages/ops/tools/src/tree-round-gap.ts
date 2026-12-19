import { strictIsoTimestamp } from "./as-of";

/** #94 Q9 A: elapsed milliseconds from verified pinned report completion to this round's start. */
export function roundGap(roundStartedAt: string, pinnedFinished: ReadonlyMap<string, unknown>) {
  const start = Date.parse(roundStartedAt);
  const measured: { node_id: string; gap_ms: number }[] = [];
  const unknown: string[] = [];
  for (const node_id of [...pinnedFinished.keys()].sort()) {
    try {
      const finished = Date.parse(strictIsoTimestamp(pinnedFinished.get(node_id), "report.finished"));
      const gap_ms = start - finished;
      if (Number.isFinite(gap_ms) && gap_ms >= 0) {
        measured.push({ node_id, gap_ms });
        continue;
      }
    } catch { /* Missing or invalid timestamps are unknown observations. */ }
    unknown.push(node_id);
  }
  const status = pinnedFinished.size === 0 ? "not_applicable"
    : measured.length === 0 ? "unknown"
    : unknown.length > 0 ? "partial" : "measured";
  return {
    basis: "pinned_report_finished" as const,
    unit: "ms" as const,
    status,
    max: measured.length ? Math.max(...measured.map((node) => node.gap_ms)) : null,
    measured,
    unknown,
  };
}
