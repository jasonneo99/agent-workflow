import { observationOnlyCommand } from "../../local-tools/src/read-only-commands.js";

type Rejection = { type?: unknown; commandLine?: unknown; error?: unknown };

const rejectedCommand = (action: unknown): { commandLine: string; error: string } | null => {
  if (!action || typeof action !== "object") return null;
  const value = action as Rejection;
  if (value.type !== "local_command_rejected" || typeof value.commandLine !== "string") return null;
  const error = String(value.error ?? "");
  // Refusals by a blocked pattern stay blocking: the project protected them.
  if (/blocked (?:path )?pattern/iu.test(error)) return null;
  return { commandLine: value.commandLine, error };
};

/** A refused command that could only have observed the checkout leaves no required effect undone, so it is
 * advisory rather than blocking. */
export function advisoryReadRejection(action: unknown): boolean {
  const rejected = rejectedCommand(action);
  return rejected !== null && observationOnlyCommand(rejected.commandLine);
}

/** Local working-tree Git changes the prepared runtime makes itself: it checks out submodules, stages,
 * commits and integrates the run's writes. Pushing and any other remote effect are not among them. */
const RUNTIME_OWNED_GIT = new Set(["add", "commit", "checkout", "switch", "restore", "reset", "stash", "submodule", "rm", "mv",
  "clean", "apply", "merge", "rebase", "cherry-pick", "revert", "branch", "tag", "worktree", "fetch", "pull", "init"]);

/** A model-requested Git change the runtime refused because it owns that change. Nothing ran, and the
 * runtime still does what the request was after, so the refusal is advisory: the agent sees it in its
 * round's results and the stage records it, but it does not block. Refusals for any other reason,
 * including global options such as `git -c`, stay blocking. */
export function runtimeOwnedGitRejection(action: unknown): boolean {
  const rejected = rejectedCommand(action);
  if (!rejected || !/Source-control mutations are owned by the prepared runtime/u.test(rejected.error)) return false;
  const argv = rejected.commandLine.trim().split(/\s+/u);
  if (argv[0] !== "git") return false;
  const subcommand = argv[1] === "-C" ? argv[3] : argv[1];
  return RUNTIME_OWNED_GIT.has(subcommand ?? "");
}

export const advisoryCommandRejection = (action: unknown) => advisoryReadRejection(action) || runtimeOwnedGitRejection(action);

/** The receipt for the stage's advisory refusals, or null when there are none. */
export function advisoryRejectionReceipt(actionResults: readonly unknown[]) {
  const reads = actionResults.filter(advisoryReadRejection) as Array<{ commandLine: string; error?: string }>;
  const git = actionResults.filter(runtimeOwnedGitRejection) as Array<{ commandLine: string; error?: string }>;
  if (!reads.length && !git.length) return null;
  const parts = [reads.length ? `${reads.length} refused read-only command(s) did not block the stage: nothing they could have changed is left undone.` : "",
    git.length ? `${git.length} refused Git change(s) did not block the stage: nothing ran, and the prepared runtime makes those changes itself.` : ""].filter(Boolean);
  return { actionType: reads.length ? "read_rejection_advisory" : "runtime_git_rejection_advisory", artifactKind: "read_rejection_advisory",
    summary: parts.join(" "),
    artifactContent: { commands: reads.map(read => ({ commandLine: read.commandLine, error: read.error })),
      runtimeOwnedGit: git.map(item => ({ commandLine: item.commandLine, error: item.error })) } };
}
