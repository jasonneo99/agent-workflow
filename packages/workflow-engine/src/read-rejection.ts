import { observationOnlyCommand } from "../../local-tools/src/read-only-commands.js";

/** A refused command that could only have observed the checkout leaves no required effect undone, so it is
 * advisory rather than blocking. Refusals by a blocked pattern stay blocking: the project protected them. */
export function advisoryReadRejection(action: unknown): boolean {
  if (!action || typeof action !== "object") return false;
  const value = action as { type?: unknown; commandLine?: unknown; error?: unknown };
  if (value.type !== "local_command_rejected" || typeof value.commandLine !== "string") return false;
  if (/blocked (?:path )?pattern/iu.test(String(value.error ?? ""))) return false;
  return observationOnlyCommand(value.commandLine);
}
