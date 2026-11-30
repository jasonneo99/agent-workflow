/** PostgreSQL aborts one side of a lock cycle with SQLSTATE 40P01. The aborted
 * transaction has already rolled back, so running the whole transaction once
 * more is safe for callers whose transaction is self-contained. */
export const DEADLOCK_DETECTED = "40P01";

export function isDeadlockError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === DEADLOCK_DETECTED);
}

/** Run a complete transaction, retrying it once after a detected deadlock. */
export async function withDeadlockRetry<T>(transaction: () => Promise<T>, options: { delayMs?: number } = {}): Promise<T> {
  try {
    return await transaction();
  } catch (error) {
    if (!isDeadlockError(error)) throw error;
    await new Promise(resolve => setTimeout(resolve, options.delayMs ?? 25 + Math.floor(Math.random() * 75)));
    return transaction();
  }
}
