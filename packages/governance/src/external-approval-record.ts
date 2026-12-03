import { createHash, createPublicKey, verify } from "node:crypto";

const RISK_RANK = { low: 0, medium: 1, high: 2 } as const;
type Risk = keyof typeof RISK_RANK;

export type ExternalApprovalAction = {
  repository: string;
  revision: string;
  target: string;
  operation: string;
  runId: string;
  actionId: string;
};

export type ExternalApprovalTrust = {
  issuer: string;
  audience: string;
  publicKeyPem: string;
};

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512
    && /^[\x20-\x7e]+$/u.test(value);
}

function isRisk(value: unknown): value is Risk {
  return typeof value === "string" && Object.hasOwn(RISK_RANK, value);
}

function actionTuple(action: ExternalApprovalAction): string[] {
  return [action.repository, action.revision, action.target, action.operation, action.runId, action.actionId];
}

export function externalApprovalFingerprint(action: ExternalApprovalAction): string {
  return createHash("sha256").update(JSON.stringify(actionTuple(action))).digest("hex");
}

function decode(value: unknown, limit: number): Buffer | null {
  if (typeof value !== "string" || value.length > limit || !/^[A-Za-z0-9_-]+$/u.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  return bytes.toString("base64url") === value ? bytes : null;
}

export function verifyExternalApprovalRecord(
  envelope: unknown,
  trust: ExternalApprovalTrust,
  expected: ExternalApprovalAction,
  minimumRisk: Risk,
  now = Math.floor(Date.now() / 1_000),
) {
  if (!object(envelope) || !actionTuple(expected).every(safeText)
    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(expected.revision) || !isRisk(minimumRisk)) return null;
  const payload = decode(envelope.payload, 8192);
  const signature = decode(envelope.signature, 86);
  if (!payload || signature?.length !== 64) return null;
  let record: unknown;
  try {
    const key = createPublicKey(trust.publicKeyPem);
    if (key.asymmetricKeyType !== "ed25519" || !verify(null, payload, key, signature)) return null;
    record = JSON.parse(payload.toString("utf8"));
  } catch {
    return null;
  }
  if (!object(record) || record.version !== 1 || record.issuer !== trust.issuer || record.audience !== trust.audience
    || record.fingerprint !== externalApprovalFingerprint(expected) || !object(record.action)
    || Object.keys(expected).length !== 6 || Object.keys(record.action).length !== 6
    || Object.entries(expected).some(([field, value]) => !object(record.action) || record.action[field] !== value)
    || !safeText(record.approvalId) || !safeText(record.auditRef)
    || !safeText(record.approver) || !safeText(record.interface)
    || !isRisk(record.risk) || RISK_RANK[record.risk] < RISK_RANK[minimumRisk]) return null;
  const { decidedAt, issuedAt, expiresAt } = record;
  if (typeof decidedAt !== "number" || typeof issuedAt !== "number" || typeof expiresAt !== "number"
    || ![decidedAt, issuedAt, expiresAt, now].every(Number.isSafeInteger)
    || decidedAt > issuedAt || issuedAt > now + 30 || expiresAt <= now || expiresAt <= issuedAt
    || expiresAt - issuedAt > 900 || now - decidedAt > 7 * 86400) return null;
  const explicit = record.decision === "owner-explicit" && record.verification === "authenticated-owner";
  const automatic = record.decision === "governance-auto" && record.verification === "issuer-policy"
    && record.risk !== "high";
  if (!explicit && !automatic) return null;
  return {
    issuer: trust.issuer, approvalId: record.approvalId, auditRef: record.auditRef,
    fingerprint: record.fingerprint, decision: record.decision,
    risk: record.risk, decidedAt, expiresAt,
  };
}
