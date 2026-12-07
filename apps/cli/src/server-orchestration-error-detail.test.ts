import assert from "node:assert/strict";
import test from "node:test";
import { redactServerErrorDetail, ServerRequestStageError } from "./lib/builders-server.js";
import { buildServerRequestBodyErrorAuditEvent } from "./dashboard/pages/server/view.js";

// 2026-12-07: every assistant-client orchestration came back as the same generic
// "invalid" 400 and the audit log said only "request_error". A failure inside
// the processor now names its stage and a redacted reason.

// Synthetic host paths, built at runtime so no literal home path is committed.
const hostPath = ["", "home", "example-user", "Projects", "example-app"].join("/");
const macPath = ["", "Users", "example-user", "Projects", "x", "file.ts"].join("/");

function fakeRequest() {
  return { method: "POST", url: "/api/server-orchestrations", headers: { "content-length": "42" }, socket: { remoteAddress: "127.0.0.1" } } as never;
}

test("a stage error keeps the cause message and names the stage", () => {
  const error = new ServerRequestStageError("existing run scan", new TypeError("boom"));
  assert.equal(error.stage, "existing run scan");
  assert.equal(error.message, "boom");
});

test("the audit event records the stage and a credential-free reason", () => {
  const event = buildServerRequestBodyErrorAuditEvent(fakeRequest(), new ServerRequestStageError("queue", new Error("connect failed postgres://agent:hunter2@db:5432/x token=abc123 at " + hostPath)), "/api/server-orchestrations");
  assert.equal(event.checks.length, 1);
  assert.equal(event.checks[0].label, "Request stage: queue");
  assert.equal(event.checks[0].status, "fail");
  const detail = event.checks[0].detail ?? "";
  assert.match(detail, /connect failed/);
  assert.doesNotMatch(detail, /hunter2|abc123/);
  assert.ok(detail.includes(hostPath), "the local audit log keeps host paths");
});

test("a body error keeps the old single check", () => {
  const event = buildServerRequestBodyErrorAuditEvent(fakeRequest(), new SyntaxError("Unexpected token"), "/api/server-orchestrations");
  assert.deepEqual(event.checks, [{ label: "Request body", status: "fail" }]);
  assert.equal(event.auth.errorCode, "invalid_json");
});

test("the client-facing detail drops credentials and host paths", () => {
  const text = redactServerErrorDetail(`Bearer sk-abcdefghijklmnop failed reading ${macPath} with password: swordfish`);
  assert.doesNotMatch(text, /abcdefghijklmnop|swordfish|\/Users\//);
  assert.match(text, /\[path\]/);
  assert.ok(redactServerErrorDetail("x".repeat(1000)).length <= 240);
});
