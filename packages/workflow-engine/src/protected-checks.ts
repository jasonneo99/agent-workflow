import type { StructuredAcceptanceContract } from "../../model-providers/src/types.js";
import { sourceSubjectHash } from "./source-subject.js";

type Binding = NonNullable<StructuredAcceptanceContract["protectedChecks"]>;

export function validProtectedChecks(value: unknown): value is Binding {
  const binding = value as Binding | null;
  return !!binding && /^[a-f0-9]{64}$/u.test(binding.subjectHash)
    && Array.isArray(binding.paths) && binding.paths.length > 0 && binding.paths.length <= 1000
    && new Set(binding.paths).size === binding.paths.length
    && binding.paths.every(file => typeof file === "string" && !!file && !file.includes("\\")
      && !file.startsWith("/") && !file.split("/").some(part => !part || part === "." || part === ".."));
}

export async function captureProtectedChecks(root: string, paths: string[]): Promise<Binding> {
  if (!validProtectedChecks({ paths, subjectHash: "0".repeat(64) })) throw new Error("Invalid protected check scope.");
  return { paths: [...paths], subjectHash: await sourceSubjectHash(root, paths) };
}

export async function assertProtectedChecks(root: string, binding: Binding): Promise<void> {
  if (!validProtectedChecks(binding) || await sourceSubjectHash(root, binding.paths) !== binding.subjectHash) {
    throw new Error("Protected acceptance checks changed or are invalid.");
  }
}

/** Missing observations are not evidence, including receipts created before enrollment. */
export function protectedCheckEvidenceMatches(binding: Binding, content: Record<string, unknown>): boolean {
  return validProtectedChecks(binding) && JSON.stringify(content.protectedCheckPaths) === JSON.stringify(binding.paths)
    && content.protectedChecksBefore === binding.subjectHash && content.protectedChecksAfter === binding.subjectHash;
}
