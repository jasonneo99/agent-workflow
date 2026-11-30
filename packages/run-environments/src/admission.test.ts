import assert from "node:assert/strict";
import test from "node:test";

import { projectConfigSchema } from "../../agent-registry/src/schemas.js";
import { admissionPreflight, formatAdmissionGaps, hostAdmissionGaps, hostReadinessIssue, projectAdmissionGaps } from "./admission.js";
import { REPAIR_COMMIT_COMMAND } from "./repair-checkpoint.js";
import { ENVIRONMENT_COMMAND } from "./schema.js";

const nativeProfile = { kind: "native", platform: "darwin/arm64", source_paths: ["src"], readiness: [{ argv: ["node", "--version"] }],
  verification: [{ commands: ["npm test"], format: "node-test" }] };

test("an unconfigured project reports every gap with its fix in one pass", () => {
  const project = projectConfigSchema.parse({ project: { name: "Gaps", autonomy: 2 }, actions: { allowed_commands: ["npm test"], allowed_write_paths: [] } });
  const gaps = projectAdmissionGaps(project, "/work/gaps");
  assert.deepEqual(gaps.map(gap => gap.gate), ["repair-commit-capability", "environment-profiles", "environment-capability", "write-paths"]);
  assert.ok(gaps.every(gap => gap.level === "project" && gap.fix.length > 0));
  assert.match(gaps[0]!.fix, /execution\.repair_commits\.enabled: true/u);
  assert.match(gaps[0]!.fix, /repair-checkpoint/u);
  assert.match(gaps[1]!.fix, /project upgrade --project "\/work\/gaps" --write/u);
  const message = formatAdmissionGaps(gaps, "Gaps");
  assert.match(message, /^Admission preflight found 4 setup gaps for Gaps:\n1\. \[project\] /u);
  assert.equal(message.split("\n").length, 5);
});

test("a configured project has no gaps, and a missing literal test command is named", () => {
  const configured = projectConfigSchema.parse({ project: { name: "Ready", autonomy: 2 },
    execution: { repair_commits: { enabled: true }, environments: { default_profile: "node-tests", profiles: { "node-tests": nativeProfile } } },
    actions: { allowed_commands: [ENVIRONMENT_COMMAND, REPAIR_COMMIT_COMMAND, "npm test"], allowed_write_paths: ["src"] } });
  assert.deepEqual(projectAdmissionGaps(configured, "/work/ready"), []);
  const noTest = projectConfigSchema.parse({ ...configured, actions: { ...configured.actions, allowed_commands: [ENVIRONMENT_COMMAND, REPAIR_COMMIT_COMMAND] } });
  assert.deepEqual(projectAdmissionGaps(noTest, "/work/ready").map(gap => gap.gate), ["test-contract"]);
  const blocked = projectConfigSchema.parse({ ...configured, actions: { ...configured.actions, blocked_commands: ["npm run agentflow -- repair-checkpoint *"] } });
  const gap = projectAdmissionGaps(blocked, "/work/ready")[0]!;
  assert.equal(gap.gate, "repair-commit-capability");
  assert.match(gap.fix, /remove the actions\.blocked_commands pattern/u);
});

test("host problems are host-level and never reject admission", async () => {
  const project = projectConfigSchema.parse({ project: { name: "Host", autonomy: 2 },
    execution: { repair_commits: { enabled: true }, environments: { default_profile: "node-tests", profiles: {
      "node-tests": { ...nativeProfile, readiness: [{ argv: ["definitely-not-installed-agentflow-tool", "--version"] }] },
      linux: { kind: "container", platform: "linux/amd64", image: `node:22@sha256:${"a".repeat(64)}`, source_paths: ["src"], readiness: [{ argv: ["node", "--version"] }] } } } },
    actions: { allowed_commands: [ENVIRONMENT_COMMAND, REPAIR_COMMIT_COMMAND, "npm test"], allowed_write_paths: ["src"] } });
  const calls: string[][] = [];
  const probe = async (argv: string[]) => { calls.push(argv); return { ok: false, output: "failed to connect to the docker API at unix:///var/run/docker.sock" }; };
  const gaps = await hostAdmissionGaps(project, probe);
  assert.deepEqual(calls, [["docker", "--context", "default", "version", "--format", "{{.Server.Version}}"]]);
  assert.deepEqual(gaps.map(gap => [gap.gate, gap.level]), [["environment-health", "host"], ["environment-health", "host"]]);
  const report = await admissionPreflight(project, "/work/host", { probe });
  assert.equal(report.ok, true, "host gaps alone do not reject an item");
  assert.equal(report.gaps.length, 2);
});

test("preparation errors that describe the host are recognized", () => {
  assert.equal(hostReadinessIssue("Environment image build failed: failed to connect to the docker API at unix:///var/run/docker.sock; check if the daemon is running"), "docker-unreachable");
  assert.equal(hostReadinessIssue('unable to resolve docker endpoint: context "remote": context not found'), "docker-context-missing");
  assert.equal(hostReadinessIssue("spawn docker ENOENT"), "docker-missing");
  for (const reason of ["Repair commits are not enabled by the owning project's exact capability.", "Environment image build failed: exitCode=143, timedOut=true", "Verification command failed: npm test"]) {
    assert.equal(hostReadinessIssue(reason), null, reason);
  }
});
