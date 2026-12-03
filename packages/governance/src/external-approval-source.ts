import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import {
  externalApprovalFingerprint, verifyExternalApprovalRecord,
  type ExternalApprovalAction, type ExternalApprovalTrust,
} from "./external-approval-record.js";

type Risk = "low" | "medium" | "high";
type VerifiedProof = NonNullable<ReturnType<typeof verifyExternalApprovalRecord>>;
export type ExternalApprovalLookup =
  | { status: "verified"; receipt: VerifiedProof }
  | { status: "fallback"; reason: "unconfigured" | "unavailable" | "invalid" };

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readPrivateJson(filename: string): Promise<unknown> {
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const metadata = await file.stat();
    const limit = 16384;
    if (!metadata.isFile() || metadata.uid !== process.getuid?.()
      || metadata.nlink !== 1 || (metadata.mode & 0o077) !== 0 || metadata.size > limit) {
      throw new Error("Untrusted approval source file");
    }
    const bytes = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > limit) throw new Error("Approval source file too large");
    return JSON.parse(bytes.subarray(0, offset).toString("utf8"));
  } finally {
    await file.close();
  }
}

/** Read a proof deposited by an operator or an authenticated transport.
 * The directory must come from trusted worker configuration, never a provider
 * response or repository-controlled setting. The trust entry is keyed by the
 * canonical project root and pins the only repository this source can govern.
 */
export async function lookupExternalApproval(input: {
  operatorDirectory?: string;
  canonicalProjectRoot: string;
  action: ExternalApprovalAction;
  minimumRisk: Risk;
  now?: number;
}): Promise<ExternalApprovalLookup> {
  if (!input.operatorDirectory) return { status: "fallback", reason: "unconfigured" };
  try {
    const directory = path.resolve(input.operatorDirectory);
    const metadata = await lstat(directory);
    if (!metadata.isDirectory() || await realpath(directory) !== directory
      || metadata.uid !== process.getuid?.() || (metadata.mode & 0o077) !== 0) {
      return { status: "fallback", reason: "invalid" };
    }
    const projectHash = createHash("sha256").update(input.canonicalProjectRoot).digest("hex");
    const configured = await readPrivateJson(path.join(directory, `trust-${projectHash}.json`));
    if (!object(configured) || configured.repository !== input.action.repository
      || typeof configured.issuer !== "string" || typeof configured.audience !== "string"
      || typeof configured.publicKeyPem !== "string") {
      return { status: "fallback", reason: "invalid" };
    }
    const trust: ExternalApprovalTrust = {
      issuer: configured.issuer, audience: configured.audience, publicKeyPem: configured.publicKeyPem,
    };
    const proofHash = externalApprovalFingerprint(input.action);
    const proof = await readPrivateJson(path.join(directory, `proof-${proofHash}.json`));
    const receipt = verifyExternalApprovalRecord(proof, trust, input.action, input.minimumRisk, input.now);
    return receipt ? { status: "verified", receipt } : { status: "fallback", reason: "invalid" };
  } catch (error) {
    return { status: "fallback", reason: object(error) && error.code === "ENOENT" ? "unavailable" : "invalid" };
  }
}

/** A command recipe is configured by the worker operator, never by an agent.
 * The matching command is still subject to the ordinary execution policy.
 */
export async function lookupExternalCommandApproval(input: {
  operatorDirectory?: string;
  canonicalProjectRoot: string;
  commandLine: string;
  runId: string;
  actionId: string;
  observeRevision: () => Promise<string | null>;
  now?: number;
}): Promise<ExternalApprovalLookup & { matchedRecipe?: true }> {
  if (!input.operatorDirectory) return { status: "fallback", reason: "unconfigured" };
  try {
    const directory = path.resolve(input.operatorDirectory);
    const metadata = await lstat(directory);
    if (!metadata.isDirectory() || await realpath(directory) !== directory
      || metadata.uid !== process.getuid?.() || (metadata.mode & 0o077) !== 0) {
      return { status: "fallback", reason: "invalid" };
    }
    const projectHash = createHash("sha256").update(input.canonicalProjectRoot).digest("hex");
    const policy = await readPrivateJson(path.join(directory, `commands-${projectHash}.json`));
    if (!object(policy) || !Array.isArray(policy.recipes) || policy.recipes.length > 50) {
      return { status: "fallback", reason: "invalid" };
    }
    const matches = policy.recipes.filter(recipe => object(recipe) && recipe.commandLine === input.commandLine);
    if (matches.length !== 1) return { status: "fallback", reason: matches.length ? "invalid" : "unconfigured" };
    const recipe: unknown = matches[0];
    if (!object(recipe) || typeof recipe.repository !== "string" || typeof recipe.revision !== "string"
      || typeof recipe.target !== "string" || typeof recipe.operation !== "string"
      || (recipe.minimumRisk !== "low" && recipe.minimumRisk !== "medium" && recipe.minimumRisk !== "high")) {
      return { status: "fallback", reason: "invalid" };
    }
    if (await input.observeRevision() !== recipe.revision) {
      return { status: "fallback", reason: "invalid", matchedRecipe: true };
    }
    const result = await lookupExternalApproval({
      operatorDirectory: directory,
      canonicalProjectRoot: input.canonicalProjectRoot,
      action: {
        repository: recipe.repository, revision: recipe.revision,
        target: recipe.target, operation: recipe.operation, runId: input.runId, actionId: input.actionId,
      },
      minimumRisk: recipe.minimumRisk,
      now: input.now,
    });
    return { ...result, matchedRecipe: true };
  } catch (error) {
    return { status: "fallback", reason: object(error) && error.code === "ENOENT" ? "unavailable" : "invalid" };
  }
}
