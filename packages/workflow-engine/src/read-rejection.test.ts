import test from "node:test";
import assert from "node:assert/strict";
import { advisoryCommandRejection, advisoryReadRejection, advisoryRejectionReceipt, runtimeOwnedGitRejection } from "./read-rejection.js";

const rejected = (commandLine: string, error = "Source-control mutations are owned by the prepared runtime, not model-requested commands.") =>
  ({ type: "local_command_rejected", commandLine, artifactUri: "db://x", error });

test("a refused read-only command is advisory and does not block the stage", () => {
  for (const commandLine of ["git grep -n -e needle -- roles", "git submodule status vendor/lib", "git -C vendor/lib log -1", "cat README.md", "grep -n needle src/a.ts", "ls docs"])
    assert.equal(advisoryReadRejection(rejected(commandLine)), true, commandLine);
});

test("refused writes, shell compositions and policy-protected reads still block", () => {
  for (const commandLine of ["git commit -m x", "git submodule update --init", "git -c core.pager=x log", "npm --cache /tmp/x run check", "rm -rf build",
    "cat a.txt > b.txt", "grep needle src/a.ts | tee out", "sed -i s/a/b/ file", "find . -delete"])
    assert.equal(advisoryReadRejection(rejected(commandLine)), false, commandLine);
  assert.equal(advisoryReadRejection(rejected("cat secrets.env", "File read rejected by blocked path pattern: *.env")), false);
  assert.equal(advisoryReadRejection(rejected("git log", "Command rejected by blocked pattern: git log*")), false);
  assert.equal(advisoryReadRejection({ type: "local_command_approval_pending", commandLine: "cat README.md" }), false);
  assert.equal(advisoryReadRejection({ type: "file_write_rejected", commandLine: "cat README.md" }), false);
});

test("a refused Git change the prepared runtime owns is advisory; other refusals still block", () => {
  for (const commandLine of ["git submodule update --init -- vendor/lib", "git add roles/a.yml", "git commit -m x", "git -C vendor/lib checkout main", "git reset --hard", "git stash"]) {
    assert.equal(runtimeOwnedGitRejection(rejected(commandLine)), true, commandLine);
    assert.equal(advisoryCommandRejection(rejected(commandLine)), true, commandLine);
  }
  for (const commandLine of ["git push origin main", "git -c core.pager=x log", "git config user.name x", "npm --cache /tmp/x run check", "rm -rf build"])
    assert.equal(advisoryCommandRejection(rejected(commandLine)), false, commandLine);
  assert.equal(runtimeOwnedGitRejection(rejected("git commit -m x", "Command rejected by blocked pattern: git commit*")), false, "a project-protected pattern still blocks");
  assert.equal(runtimeOwnedGitRejection(rejected("git commit -m x", "Command is not allowed by project policy: git commit -m x")), false, "only the runtime-ownership refusal is advisory");
  assert.equal(runtimeOwnedGitRejection({ type: "local_command_approval_pending", commandLine: "git commit -m x" }), false);
});

test("the stage records one advisory receipt naming each refused read and runtime-owned Git change", () => {
  assert.equal(advisoryRejectionReceipt([rejected("rm -rf build")]), null);
  const receipt = advisoryRejectionReceipt([rejected("git grep -n x"), rejected("git submodule update --init -- vendor/lib"), rejected("git push origin main")]);
  assert.equal(receipt?.actionType, "read_rejection_advisory");
  assert.match(receipt!.summary, /1 refused read-only command.*1 refused Git change/su);
  assert.deepEqual(receipt!.artifactContent.runtimeOwnedGit.map(item => item.commandLine), ["git submodule update --init -- vendor/lib"]);
  assert.equal(advisoryRejectionReceipt([rejected("git add a")])?.actionType, "runtime_git_rejection_advisory");
});
