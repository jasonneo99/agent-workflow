import fs from "node:fs/promises";
import path from "node:path";

/** Completion receipts are run bookkeeping, not buildable source: no environment
 * profile builds or tests them, so they need no environment binding. Project
 * write policy (allowed and blocked paths) still applies to them. */
export const RUN_RECEIPT_DIRECTORY = ".agent-workflow/receipts";
const MAX_RECEIPT_BYTES = 1_000_000;

export function isRunReceiptPath(relative: string): boolean {
  const parts = relative.split("/");
  return relative.startsWith(`${RUN_RECEIPT_DIRECTORY}/`) && parts.length >= 3 &&
    parts.every(part => part !== "" && part !== "." && part !== "..") && !/[\\\x00-\x1f]/u.test(relative);
}

/** Receipts a commit may carry without test evidence: notes and records only.
 * Anything that could be executed or imported still needs a tested snapshot. */
export function isCommittableRunReceiptPath(relative: string): boolean {
  return isRunReceiptPath(relative) && /\.(?:md|json)$/u.test(relative) && !relative.startsWith(`${RUN_RECEIPT_DIRECTORY}/context-gateway/`);
}

/** The path alone is not enough: refuse links, executables, oversized files and deletions. */
export async function assertCommittableRunReceipt(root: string, relative: string): Promise<void> {
  const absolute = path.join(root, relative);
  const stat = await fs.lstat(absolute).catch(() => null);
  if (!isCommittableRunReceiptPath(relative) || !stat?.isFile() || stat.mode & 0o111 || stat.size > MAX_RECEIPT_BYTES || await fs.realpath(absolute) !== absolute) {
    throw Error(`Run receipt is not a plain, bounded .md or .json file: ${relative}`);
  }
}
