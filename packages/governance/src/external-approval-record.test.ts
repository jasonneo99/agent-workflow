import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { externalApprovalFingerprint, verifyExternalApprovalRecord } from "./external-approval-record.js";

const pair = generateKeyPairSync("ed25519");
const trust = {
  issuer: "example-approver",
  audience: "example-workflow",
  publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
};
const action = {
  repository: "example/widgets", revision: "a".repeat(40), target: "origin/main",
  operation: "push", runId: "run-fixture", actionId: "action-fixture",
};
const record = {
  version: 1, issuer: trust.issuer, audience: trust.audience,
  action, fingerprint: externalApprovalFingerprint(action),
  approvalId: "decision-fixture", auditRef: "audit:decision-fixture",
  risk: "low", decision: "governance-auto", verification: "issuer-policy",
  approver: "issuer", interface: "policy", decidedAt: 980, issuedAt: 990, expiresAt: 1090,
};
function envelope(item: object, signingKey = pair.privateKey) {
  const payload = Buffer.from(JSON.stringify(item));
  return { payload: payload.toString("base64url"), signature: sign(null, payload, signingKey).toString("base64url") };
}

test("accepts exact low-risk push evidence", () => {
  const verified = verifyExternalApprovalRecord(envelope(record), trust, action, "low", 1000);
  assert.equal(verified?.decision, "governance-auto");
  assert.equal(verified?.approvalId, "decision-fixture");
});

test("rejects missing, unsigned, forged, stale and mismatched proof", () => {
  const valid = envelope(record);
  assert.equal(verifyExternalApprovalRecord(null, trust, action, "low", 1000), null);
  assert.equal(verifyExternalApprovalRecord({ payload: valid.payload }, trust, action, "low", 1000), null);
  const forged = envelope(record, generateKeyPairSync("ed25519").privateKey);
  assert.equal(verifyExternalApprovalRecord(forged, trust, action, "low", 1000), null);
  assert.equal(verifyExternalApprovalRecord(valid, trust, action, "low", 1090), null);
  for (const changed of [
    { revision: "b".repeat(40) }, { target: "origin/other" }, { runId: "other-run" },
    { actionId: "other-action" }, { operation: "deploy" },
  ]) {
    assert.equal(verifyExternalApprovalRecord(valid, trust, { ...action, ...changed }, "low", 1000), null);
  }
});

test("a high-risk action requires signed authenticated-owner evidence", () => {
  const deploy = { ...action, operation: "deploy" };
  const high = { ...record, action: deploy, fingerprint: externalApprovalFingerprint(deploy), risk: "high" };
  assert.equal(verifyExternalApprovalRecord(envelope(high), trust, deploy, "high", 1000), null);
  const explicit = { ...high, decision: "owner-explicit", verification: "authenticated-owner" };
  assert.equal(verifyExternalApprovalRecord(envelope(explicit), trust, deploy, "high", 1000)?.risk, "high");
});
