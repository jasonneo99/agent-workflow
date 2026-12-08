import { selectApprovedFileMutation } from "../../../../packages/local-tools/src/approved-file-mutation.js";

interface ApprovalBinding {
  id: string; runId: string; taskId: string | null; actionType: string; target: string; payload: Record<string, unknown>;
}
interface CheckpointArtifact {
  runId: string; taskId: string | null; kind: string; uri: string; content: Record<string, unknown>;
}

/** Proposal recovery only. The caller still owns approval, role, claim and policy gates. */
export function selectSuspendedFileProposal(approval: ApprovalBinding, artifact: CheckpointArtifact | null) {
  const checkpoint = artifact?.content;
  const wait = checkpoint?.approvalWait as { version?: unknown; state?: unknown; approvalIds?: unknown } | undefined;
  if (!approval.taskId || approval.actionType !== "file_write"
    || !/^[a-f0-9]{64}$/u.test(String(approval.payload.payloadHash ?? ""))
    || approval.payload.relativePath !== approval.target
    || !["patch", "replace"].includes(String(approval.payload.mode))
    || artifact?.runId !== approval.runId || artifact.taskId !== approval.taskId
    || artifact.kind !== "stage_continuation" || artifact.uri !== `db://workflow_tasks/${approval.taskId}/continuation`
    || checkpoint?.version !== 1 || wait?.version !== 1 || !["waiting", "resolved"].includes(String(wait.state))
    || !Array.isArray(wait.approvalIds) || !wait.approvalIds.includes(approval.id)
    || !Array.isArray(checkpoint.actionResults) || !checkpoint.actionResults.some((value: unknown) => {
      const action = value as { approvalId?: unknown; path?: unknown; type?: unknown; originalType?: unknown } | null;
      return action?.approvalId === approval.id && action.path === approval.target
        && (action.type === "file_write_approval_pending" || action.type === "action_approval_resolved" && action.originalType === "file_write_approval_pending");
    })) throw new Error("Exact suspended file proposal approval binding is unavailable.");
  const pending = checkpoint.pendingOutput as { requestedFileWrites?: unknown } | undefined;
  const writes = Array.isArray(pending?.requestedFileWrites) ? pending.requestedFileWrites : [];
  return selectApprovedFileMutation(approval.target, approval.payload, writes);
}
