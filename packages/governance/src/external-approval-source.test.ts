import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { externalApprovalFingerprint } from "./external-approval-record.js";
import { lookupExternalApproval, lookupExternalCommandApproval } from "./external-approval-source.js";

test("trust is scoped to a project and only exact private signed proofs satisfy lookup", async () => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "external-approval-"));
  try {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const trust = {
      repository: "example/widgets", issuer: "fixture-issuer", audience: "fixture-worker",
      publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    };
    const projectRoot = path.join(directory, "project");
    const action = {
      repository: trust.repository, revision: "a".repeat(40), target: "origin/main",
      operation: "push", runId: "fixture-run", actionId: "fixture-action",
    };
    const lookup = { operatorDirectory: directory, canonicalProjectRoot: projectRoot,
                     action, minimumRisk: "low" as const, now: 1000 };
    const projectHash = createHash("sha256").update(projectRoot).digest("hex");
    await fs.writeFile(path.join(directory, `trust-${projectHash}.json`), JSON.stringify(trust), { mode: 0o600 });
    assert.deepEqual(await lookupExternalApproval(lookup), { status: "fallback", reason: "unavailable" });
    const fingerprint = externalApprovalFingerprint(action);
    const payload = Buffer.from(JSON.stringify({
      version: 1, issuer: trust.issuer, audience: trust.audience, action, fingerprint,
      approvalId: "fixture-approval", auditRef: "audit:fixture-approval", approver: "fixture-issuer",
      interface: "policy", decision: "governance-auto", verification: "issuer-policy", risk: "low",
      decidedAt: 980, issuedAt: 990, expiresAt: 1090,
    }));
    const proofPath = path.join(directory, `proof-${fingerprint}.json`);
    await fs.writeFile(proofPath, JSON.stringify({
      payload: payload.toString("base64url"), signature: sign(null, payload, privateKey).toString("base64url"),
    }), { mode: 0o600 });
    const commandLine = "git push https://github.example.test/example/widgets " + action.revision + ":refs/heads/main";
    const command = {
      operatorDirectory: directory, canonicalProjectRoot: projectRoot,
      commandLine, runId: action.runId, actionId: action.actionId, now: 1000,
      observeRevision: async () => action.revision,
    };
    await fs.writeFile(path.join(directory, `commands-${projectHash}.json`), JSON.stringify({
      recipes: [{ commandLine, ...action, minimumRisk: "low" }],
    }), { mode: 0o600 });
    assert.equal((await lookupExternalCommandApproval(command)).status, "verified");
    assert.equal((await lookupExternalCommandApproval({
      ...command, observeRevision: async () => "b".repeat(40),
    })).status, "fallback");
    assert.deepEqual(await lookupExternalCommandApproval({ ...command, commandLine: commandLine + " --force" }),
      { status: "fallback", reason: "unconfigured" });
    assert.equal((await lookupExternalCommandApproval({ ...command, actionId: "different-action" })).status, "fallback");

    const verified = await lookupExternalApproval(lookup);
    assert.equal(verified.status, "verified");
    if (verified.status === "verified") assert.equal(verified.receipt.approvalId, "fixture-approval");
    assert.equal((await lookupExternalApproval({ ...lookup, minimumRisk: "high" })).status, "fallback");
    assert.equal((await lookupExternalApproval({ ...lookup, canonicalProjectRoot: projectRoot + "-other" })).status, "fallback");
    await fs.chmod(proofPath, 0o644);
    assert.deepEqual(await lookupExternalApproval(lookup), { status: "fallback", reason: "invalid" });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
