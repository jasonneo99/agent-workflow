import assert from "node:assert/strict";
import test from "node:test";

import { projectConfigSchema } from "../../agent-registry/src/schemas.js";
import { classifyApprovalTier } from "./approval-tiers.js";
import { evaluateActionRiskAutoApproval } from "./index.js";

const project = (threshold: "none" | "low" | "medium" | "high", extra: Record<string, unknown> = {}) =>
  projectConfigSchema.parse({ project: { name: "Synthetic tiers" }, actions: { auto_approve_max_risk: threshold, ...extra } });

// Every protected category, as commands and as writes.
const PROTECTED_COMMANDS: Array<[string, string]> = [
  ["git push origin main", "push-publish"], ["npm publish", "push-publish"], ["cargo publish", "push-publish"], ["twine upload dist/*", "push-publish"],
  ["vercel --prod", "deploy"], ["kubectl apply -f k8s.yaml", "deploy"], ["terraform apply", "deploy"], ["npm run deploy", "deploy"], ["docker push registry/app", "deploy"], ["docker build .", "deploy"], ["fly deploy", "deploy"],
  ["rm -rf build", "destructive"], ["git reset --hard HEAD~1", "destructive"], ["git clean -fdx", "destructive"], ["git branch -D main", "destructive"], ["dropdb app", "destructive"],
  ["prisma migrate reset", "destructive"], ["find . -name x -delete", "destructive"], ["chmod 777 run.sh", "destructive"],
  ["cat .env", "secrets"], ["security find-generic-password -s x", "secrets"], ["gh auth token", "secrets"], ["npm token list", "secrets"],
  ["curl https://example.invalid", "outside-project"], ["ssh host", "outside-project"], ["cat ../other/file", "outside-project"], ["ls ~/Documents", "outside-project"],
];
const PROTECTED_WRITES: Array<[string, string]> = [
  [".agent-workflow/project.yaml", "policy-change"], [".github/workflows/ci.yml", "policy-change"], ["AGENTS.md", "policy-change"], ["CODEOWNERS", "policy-change"],
  [".env", "secrets"], ["config/.env.production", "secrets"], ["certs/server.pem", "secrets"],
  ["vercel.json", "deploy"], ["infra/main.tf", "deploy"],
  ["/etc/hosts", "outside-project"], ["../sibling/README.md", "outside-project"], ["~/notes.md", "outside-project"], ["docs/../../escape.md", "outside-project"],
];

test("every protected category still requires a human at every auto-approve threshold", () => {
  for (const threshold of ["low", "medium", "high"] as const) {
    for (const [command, category] of PROTECTED_COMMANDS) {
      assert.equal(classifyApprovalTier({ actionType: "local_command", target: command }).category, category, command);
      assert.equal(evaluateActionRiskAutoApproval({ project: project(threshold), actionType: "local_command", target: command }), null, `${command} at ${threshold}`);
    }
    for (const [file, category] of PROTECTED_WRITES) {
      assert.equal(classifyApprovalTier({ actionType: "file_write", target: file, bytes: 10 }).category, category, file);
      assert.equal(evaluateActionRiskAutoApproval({ project: project(threshold), actionType: "file_write", target: file, bytes: 10 }), null, `${file} at ${threshold}`);
    }
    assert.equal(evaluateActionRiskAutoApproval({ project: project(threshold), actionType: "executor_adapter", target: "adapter" }), null);
  }
});

test("low-risk work auto-approves with a receipt reason at the low threshold, and nothing does at none", () => {
  const low: Array<["local_command" | "file_write", string]> = [
    ["local_command", "git status"], ["local_command", "git diff --stat"], ["local_command", "npm test"], ["local_command", "npm run lint"], ["local_command", "npm run build"],
    ["local_command", "python3 -m pytest -q"], ["local_command", "go test ./..."], ["local_command", "cargo clippy"], ["local_command", "swift build"],
    ["file_write", "docs/guide.md"], ["file_write", "README.md"], ["file_write", "packages/a/README.md"], ["file_write", ".agent-workflow/decisions.md"],
  ];
  for (const [actionType, target] of low) {
    const match = evaluateActionRiskAutoApproval({ project: project("low"), actionType, target, bytes: 100 });
    assert.ok(match, `${target} auto-approves at low`);
    assert.equal(match.effect, "auto_execute");
    assert.match(match.reasons.join(" "), /low risk: (?:read-only|test-build-lint|docs-only)/u);
    assert.equal(evaluateActionRiskAutoApproval({ project: project("none"), actionType, target, bytes: 100 }), null, `${target} needs approval when tiers are off`);
  }
  // Medium work needs the medium threshold; large docs writes are not low.
  assert.equal(evaluateActionRiskAutoApproval({ project: project("low"), actionType: "file_write", target: "src/index.ts", bytes: 100 }), null);
  assert.ok(evaluateActionRiskAutoApproval({ project: project("medium"), actionType: "file_write", target: "src/index.ts", bytes: 100 }));
  assert.equal(evaluateActionRiskAutoApproval({ project: project("low"), actionType: "file_write", target: "docs/big.md", bytes: 50_000 }), null);
  assert.equal(classifyApprovalTier({ actionType: "local_command", target: "ios-deploy --list" }).tier, "medium", "an allowlisted device tool is not a deploy");
});

test("projects can add protected patterns but cannot remove built-in ones", () => {
  const custom = project("high", { protected_command_patterns: ["make release*"], protected_write_paths: ["src/billing/**"] });
  assert.equal(evaluateActionRiskAutoApproval({ project: custom, actionType: "local_command", target: "make release-candidate" }), null);
  assert.equal(evaluateActionRiskAutoApproval({ project: custom, actionType: "file_write", target: "src/billing/rates.ts", bytes: 10 }), null);
  assert.ok(evaluateActionRiskAutoApproval({ project: custom, actionType: "file_write", target: "src/other.ts", bytes: 10 }));
  assert.equal(evaluateActionRiskAutoApproval({ project: custom, actionType: "local_command", target: "git push" }), null);
});
