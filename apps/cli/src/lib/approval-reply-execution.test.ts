import assert from "node:assert/strict";
import test from "node:test";

import { approvalExecutesOnApprove } from "./builders-approvals.js";

test("a reply approval executes only unprotected commands, writes and adapters", () => {
  const run = (actionType: string, target: string, actions = {}) => approvalExecutesOnApprove({ actionType, target } as never, { actions } as never).execute;
  assert.equal(run("local_command", "npm test"), true);
  assert.equal(run("file_write", "docs/notes.md"), true);
  assert.equal(run("executor_adapter", "codex"), true);
  assert.equal(run("local_command", "git push origin main"), false, "push/publish is protected");
  assert.equal(run("local_command", "rm -rf build"), false, "destructive is protected");
  assert.equal(run("file_write", "../outside.txt"), false, "outside the project is protected");
  assert.equal(run("local_command", "make release", { protected_command_patterns: ["make release"] }), false, "project-protected pattern");
  assert.equal(run("project_policy_change", "actions.allowed_commands:npm test"), false, "policy changes need an explicit execute");
  assert.equal(run("partner_recovery_admission", "x"), false);
  assert.equal(run("artifact_prune", "x"), false);
  assert.match(approvalExecutesOnApprove({ actionType: "project_policy_change", target: "x" } as never).reason, /explicit execute/u);
});
