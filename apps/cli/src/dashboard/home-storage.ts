/** Home keeps rendering when workflow storage cannot be read. Each storage read
 * falls back to its last successful value for this dashboard process, or to an
 * empty value, and the page says that the work it shows is stale or missing
 * rather than replacing everything with an error page. */
export type HomeStorageState = { unavailable: boolean; asOf: string | null; errors: string[] };

export function createHomeStorageReader(now: () => Date = () => new Date()) {
  const lastKnown = new Map<string, { value: unknown; at: string }>();
  return function beginHomeRequest() {
    const failures: Array<{ asOf: string | null; error: string }> = [];
    return {
      async read<T>(key: string, load: () => Promise<T>, empty: T): Promise<T> {
        try {
          const value = await load();
          lastKnown.set(key, { value, at: now().toISOString() });
          return value;
        } catch (error) {
          const known = lastKnown.get(key);
          failures.push({ asOf: known?.at ?? null, error: error instanceof Error ? error.message : String(error) });
          return known ? known.value as T : empty;
        }
      },
      state(): HomeStorageState {
        const stale = failures.map((failure) => failure.asOf);
        // Work is only "as of" a time when every failed read had a last-known value; the oldest one bounds it.
        const asOf = failures.length && stale.every((value): value is string => value !== null) ? [...stale].sort()[0]! : null;
        return { unavailable: failures.length > 0, asOf, errors: [...new Set(failures.map((failure) => failure.error))] };
      }
    };
  };
}

/** The Home "needs you" item for unreadable workflow storage, or null when storage was read. */
export function workflowStorageIntervention(state: HomeStorageState | undefined) {
  if (!state?.unavailable) return null;
  return {
    id: "runtime:workflow-state", severity: "bad" as const, kind: "runtime" as const, title: "Workflow state unavailable",
    detail: state.asOf
      ? `Workflow storage can't be read. Blocked work and approvals below are as of ${state.asOf} and may be out of date.`
      : "Workflow storage can't be read, so blocked work and approvals can't be listed until it is back.",
    href: "/server-readiness", action: "Runtime"
  };
}
