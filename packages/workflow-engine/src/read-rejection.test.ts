import test from "node:test";
import assert from "node:assert/strict";
import { advisoryReadRejection } from "./read-rejection.js";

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
