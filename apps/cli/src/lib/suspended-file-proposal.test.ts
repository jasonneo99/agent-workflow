import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { selectSuspendedFileProposal } from "./suspended-file-proposal.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
function fixture() {
  const request = { path: "source.txt", patch: "@@ -1 +1 @@\n-old\n+new\n", expectedHash: hash("old\n") };
  const approval = { id: "approval", runId: "run", taskId: "task", actionType: "file_write", target: request.path,
    payload: { mode: "patch", relativePath: request.path, payloadHash: hash(request.patch), expectedHash: request.expectedHash } };
  const artifact = { runId: "run", taskId: "task", kind: "stage_continuation", uri: "db://workflow_tasks/task/continuation",
    content: { version: 1, approvalWait: { version: 1, state: "waiting", approvalIds: [approval.id] },
      actionResults: [{ type: "file_write_approval_pending", path: request.path, approvalId: approval.id }],
      pendingOutput: { requestedFileWrites: [request] } } };
  return { approval, artifact, request };
}

test("exact pending and resolved checkpoints recover the sealed patch, not new authority", () => {
  const { approval, artifact, request } = fixture();
  assert.equal(selectSuspendedFileProposal(approval, artifact).payload, request.patch);
  artifact.content.approvalWait.state = "resolved";
  Object.assign(artifact.content.actionResults[0], { type: "action_approval_resolved", originalType: "file_write_approval_pending" });
  assert.equal(selectSuspendedFileProposal(approval, artifact).expectedHash, request.expectedHash);
});

for (const field of ["run", "task", "uri", "kind", "version", "waitId", "waitState", "actionId", "actionPath", "actionType", "path", "payload", "preimage", "mode", "unsealed"]) {
  test(`suspended proposal rejects ${field} mismatch`, () => {
    const { approval, artifact } = fixture();
    if (field === "run") artifact.runId = "foreign";
    if (field === "task") artifact.taskId = "foreign";
    if (field === "uri") artifact.uri += "/foreign";
    if (field === "kind") artifact.kind = "stage_output";
    if (field === "version") artifact.content.version = 2;
    if (field === "waitId") artifact.content.approvalWait.approvalIds = ["foreign"];
    if (field === "waitState") artifact.content.approvalWait.state = "declined";
    if (field === "actionId") artifact.content.actionResults[0].approvalId = "foreign";
    if (field === "actionPath") artifact.content.actionResults[0].path = "foreign";
    if (field === "actionType") artifact.content.actionResults[0].type = "peer_consent";
    if (field === "path") artifact.content.pendingOutput.requestedFileWrites[0].path = "foreign";
    if (field === "payload") artifact.content.pendingOutput.requestedFileWrites[0].patch += "\n";
    if (field === "preimage") artifact.content.pendingOutput.requestedFileWrites[0].expectedHash = hash("foreign");
    if (field === "mode") approval.payload.mode = "replace";
    if (field === "unsealed") approval.payload.payloadHash = "";
    assert.throws(() => selectSuspendedFileProposal(approval, artifact));
  });
}

test("replacement checkpoints require the same explicit content hash and mode", () => {
  const { approval, artifact } = fixture();
  const request = { path: "source.txt", content: "replacement" };
  const changed = { ...approval, payload: { relativePath: request.path, mode: "replace", payloadHash: hash(request.content) } };
  const checkpoint = { ...artifact, content: { ...artifact.content, pendingOutput: { requestedFileWrites: [request] } } };
  assert.equal(selectSuspendedFileProposal(changed, checkpoint).payload, request.content);
  assert.throws(() => selectSuspendedFileProposal({ ...changed, payload: {} }, checkpoint));
});
