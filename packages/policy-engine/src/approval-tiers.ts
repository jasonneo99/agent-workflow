/** Approval risk tiers.
 *
 * Every policy-allowed action that reaches the approval step is put in one
 * tier:
 *
 * - `protected`: deploys, destructive actions, policy changes, secrets,
 *   git push/publish and anything outside the project. Risk-based
 *   auto-approval never approves these, at any threshold; they keep
 *   requiring a human.
 * - `low`: read-only work, test/build/lint commands, and docs-only writes
 *   inside the project.
 * - `medium`: everything else.
 *
 * The categories are data (APPROVAL_TIERS) and a project can add its own
 * protected patterns with `actions.protected_command_patterns` and
 * `actions.protected_write_paths`; a project can never remove a built-in
 * protected category. */

export type ApprovalTier = "protected" | "low" | "medium";
export type ProtectedCategory = "deploy" | "destructive" | "policy-change" | "secrets" | "push-publish" | "outside-project" | "project-protected";
export type LowCategory = "read-only" | "test-build-lint" | "docs-only";

export interface TierDecision { tier: ApprovalTier; category: ProtectedCategory | LowCategory | "other"; reason: string }

export const APPROVAL_TIERS = {
  protected: {
    command: [
      { category: "push-publish", pattern: /(?:^|\s)git\s+push(?:\s|$)|(?:^|\s)(?:npm|pnpm|yarn)\s+publish(?:\s|$)|(?:^|\s)(?:cargo|gem|twine|poetry)\s+publish(?:\s|$)|(?:^|\s)(?:twine\s+upload|xcrun\s+altool|xcrun\s+notarytool\s+submit)(?:\s|$)/u },
      { category: "deploy", pattern: /(?:^|\s)(?:deploy|vercel|netlify|fly|flyctl|heroku|kubectl|helm|terraform|pulumi|wrangler|firebase\s+deploy|gcloud|aws|az|eb|serverless|sls|docker|podman|launchctl)(?:\s|$)|(?:^|\s)(?:npm|pnpm|yarn)\s+run\s+(?:deploy|release|publish)\S*/u },
      { category: "destructive", pattern: /(?:^|\s)(?:sudo|rm|rmdir|shred|dd|mkfs|chmod|chown|truncate|kill|killall|pkill)(?:\s|$)|(?:^|\s)git\s+(?:reset|clean|checkout|restore|rebase|filter-branch|filter-repo|branch\s+(?:-d|--delete|-m|-f)|tag\s+-d|stash\s+(?:drop|clear)|update-ref|reflog\s+expire|gc\s+--prune)(?:\s|$)|(?:^|\s)(?:prisma\s+migrate|drop\s+(?:table|database)|dropdb|psql|mysql|redis-cli\s+flushall)(?:\s|$)|(?:^|\s)find\s.*\s-delete(?:\s|$)/u },
      { category: "secrets", pattern: /(?:^|\s)(?:security\s+(?:find|dump)|gpg|ssh-keygen|ssh-add|op\s|pass\s|vault\s|aws\s+configure|gh\s+auth|npm\s+(?:token|login|adduser))(?:\s|$)?|\.env\b|id_rsa|id_ed25519|credentials|secret/u },
      // Network tools, home-relative paths and parent escapes. Absolute paths stay
      // with the write sandbox, which already confines them to the project.
      { category: "outside-project", pattern: /(?:^|\s)(?:curl|wget|ssh|scp|rsync|sftp|ftp|nc|telnet)(?:\s|$)|(?:^|\s)(?:~\S*|\.\.\/\S*|\S*\/\.\.\/\S*)/u },
    ],
    write: [
      { category: "policy-change", pattern: /^(?:\.agent-workflow\/(?:project\.ya?ml|policy[^/]*|approvals?[^/]*|.*\.env)|\.github\/workflows\/|CODEOWNERS$|\.gitlab-ci\.ya?ml$|\.claude\/settings[^/]*$|AGENTS\.md$|CLAUDE\.md$)/u },
      { category: "secrets", pattern: /(?:^|\/)(?:\.env(?:\..*)?|id_rsa|id_ed25519|.*\.pem|.*\.key|.*\.p12|secrets?|credentials?|tokens?)(?:\/|$)/iu },
      { category: "deploy", pattern: /(?:^|\/)(?:vercel\.json|netlify\.toml|fly\.toml|Procfile|app\.ya?ml|serverless\.ya?ml|wrangler\.toml|firebase\.json)$|(?:^|\/)(?:deploy|infra|terraform|k8s|helm)\//iu },
    ],
  },
  low: {
    command: [
      { category: "read-only", pattern: /^(?:git\s+(?:status|diff|log|show)\b|ls\b|cat\s|grep\s|rg\s|test\s+-[edfsr]\s|pwd$|wc\s|head\s|tail\s)/u },
      { category: "test-build-lint", pattern: /^(?:(?:npm|pnpm|yarn)\s+(?:test|run\s+(?:test|typecheck|lint|validate|check|build|format:check)(?::[\w:-]+)?|exec\s+tsc)\b|(?:npx\s+)?tsc\b|(?:python3?\s+-m\s+)?(?:pytest|unittest)\b|ruff\s+check\b|mypy\b|go\s+(?:test|build|vet)\b|cargo\s+(?:test|build|check|clippy)\b|swift\s+(?:test|build)\b|make\s+(?:test|check|lint|build)\b)/u },
    ],
    write: [
      // Project notes under .agent-workflow/ stay low risk as before; policy
      // files there are caught by the protected tier first.
      { category: "docs-only", pattern: /^\.agent-workflow\/(?!.*\.env).*$/u },
      { category: "docs-only", pattern: /^(?:docs?\/.*\.(?:md|mdx|rst|txt|adoc)|(?:[\w.-]+\/)*(?:README|CHANGELOG|CONTRIBUTING|NOTES)(?:\.[\w-]+)?\.(?:md|mdx|rst|txt))$/iu },
    ],
  },
} as const;

const LOW_WRITE_BYTES = 20_000;

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.trim().replace(/[.+^${}()|[\]\\]/gu, "\\$&").replace(/\*\*/gu, "\u0000").replace(/\*/gu, "[^/]*").replace(/\u0000/gu, ".*").replace(/\?/gu, ".");
  return new RegExp(`^${escaped}$`, "u");
}

/** Put one action in a tier. Executor adapters are always medium or higher. */
export function classifyApprovalTier(input: {
  actionType: "local_command" | "file_write" | "executor_adapter";
  target: string;
  bytes?: number;
  projectProtected?: { commands?: readonly string[]; writePaths?: readonly string[] };
}): TierDecision {
  if (input.actionType === "executor_adapter") return { tier: "medium", category: "other", reason: "executor adapters are never low risk" };
  if (input.actionType === "local_command") {
    const command = input.target.trim().replace(/\s+/gu, " ");
    const lower = command.toLowerCase();
    for (const rule of APPROVAL_TIERS.protected.command) if (rule.pattern.test(lower)) return { tier: "protected", category: rule.category, reason: `protected: ${rule.category}` };
    for (const pattern of input.projectProtected?.commands ?? []) if (globToRegExp(pattern.replace(/\s+/gu, " ")).test(command)) return { tier: "protected", category: "project-protected", reason: `protected by project pattern ${pattern}` };
    for (const rule of APPROVAL_TIERS.low.command) if (rule.pattern.test(command)) return { tier: "low", category: rule.category, reason: `low risk: ${rule.category}` };
    return { tier: "medium", category: "other", reason: "not in a low-risk category" };
  }
  const raw = input.target.replace(/\\/gu, "/").trim();
  if (!raw || raw.startsWith("/") || /^[a-z]:\//iu.test(raw) || raw.startsWith("~") || raw.split("/").includes("..")) return { tier: "protected", category: "outside-project", reason: "protected: path outside the project" };
  const target = raw.replace(/^\.\//u, "");
  for (const rule of APPROVAL_TIERS.protected.write) if (rule.pattern.test(target)) return { tier: "protected", category: rule.category, reason: `protected: ${rule.category}` };
  for (const pattern of input.projectProtected?.writePaths ?? []) if (globToRegExp(pattern).test(target)) return { tier: "protected", category: "project-protected", reason: `protected by project path ${pattern}` };
  for (const rule of APPROVAL_TIERS.low.write) if (rule.pattern.test(target) && (input.bytes ?? 0) <= LOW_WRITE_BYTES) return { tier: "low", category: rule.category, reason: `low risk: ${rule.category}` };
  return { tier: "medium", category: "other", reason: "not in a low-risk category" };
}
