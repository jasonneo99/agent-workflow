export type GraphPendingApprovalCount = { runId: string; count: number | null };

/** Only query runs already selected by the graph; failed reads are not zero. */
export async function loadGraphPendingApprovals(
  runIds: string[],
  countPending: (input: { runId: string; status: "pending" }) => Promise<number>
): Promise<GraphPendingApprovalCount[]> {
  const ids = [...new Set(runIds)];
  const rows: GraphPendingApprovalCount[] = [];
  for (let offset = 0; offset < ids.length; offset += 8) {
    rows.push(...await Promise.all(ids.slice(offset, offset + 8).map(async runId => {
      try {
        const count = await countPending({ runId, status: "pending" });
        return { runId, count: Number.isSafeInteger(count) && count >= 0 ? count : null };
      } catch { return { runId, count: null }; }
    })));
  }
  return rows;
}
