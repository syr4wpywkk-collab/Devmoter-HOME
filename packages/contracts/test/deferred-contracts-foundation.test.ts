import test from "node:test";
import assert from "node:assert/strict";
import {
  validateTaskHandoffEnvelope,
  validateHomeControlRequest,
  validateCrossModuleProjectRef,
  checkProjectRefDeletionIntegrity,
} from "../src/integration/index.ts";

test("task handoff foundation accepts valid explicitly-approved envelope and rejects unapproved or secret-carrying payloads", () => {
  const valid = validateTaskHandoffEnvelope({
    schemaVersion: 1,
    idempotencyKey: "handoff-20261202-001",
    sourceModule: "fast",
    sourcePrincipal: "service:fast",
    targetModule: "devagent",
    taskId: "task-123",
    explicitApproval: true,
    approvedBy: "owner:local",
    cancellationOwner: "fast",
    terminalStateOwner: "devagent",
    capabilityCeilings: ["read", "tool_execution"],
    requestId: "req-01",
  });
  assert.equal(valid.ok, true);

  const unapproved = validateTaskHandoffEnvelope({
    schemaVersion: 1,
    idempotencyKey: "handoff-20261202-002",
    sourceModule: "fast",
    sourcePrincipal: "service:fast",
    targetModule: "devagent",
    taskId: "task-123",
    explicitApproval: false,
    approvedBy: "owner:local",
    cancellationOwner: "fast",
    terminalStateOwner: "devagent",
    capabilityCeilings: [],
  });
  assert.equal(unapproved.ok, false);
  assert.ok(unapproved.issues.some((i) => i.code === "approval_required"));

  const selfHandoff = validateTaskHandoffEnvelope({
    schemaVersion: 1,
    idempotencyKey: "handoff-20261202-003",
    sourceModule: "fast",
    sourcePrincipal: "service:fast",
    targetModule: "fast",
    taskId: "task-123",
    explicitApproval: true,
    approvedBy: "owner:local",
    cancellationOwner: "fast",
    terminalStateOwner: "fast",
    capabilityCeilings: [],
    apiKey: "secret-leak",
  });
  assert.equal(selfHandoff.ok, false);
  assert.ok(selfHandoff.issues.some((i) => i.code === "self_handoff_forbidden"));
  assert.ok(selfHandoff.issues.some((i) => i.code === "secret_field_forbidden"));
});

test("home-control foundation enforces allowlisted operations, loopback-only host, and explicit approval for mutations", () => {
  const readStatus = validateHomeControlRequest({
    schemaVersion: 1,
    principal: "service:home",
    targetModule: "fast",
    operation: "status",
    targetHost: "loopback",
    explicitApproval: false,
  });
  assert.equal(readStatus.ok, true);

  const mutatingUnapproved = validateHomeControlRequest({
    schemaVersion: 1,
    principal: "service:home",
    targetModule: "fast",
    operation: "restart",
    targetHost: "loopback",
    explicitApproval: false,
  });
  assert.equal(mutatingUnapproved.ok, false);
  assert.ok(mutatingUnapproved.issues.some((i) => i.code === "approval_required"));

  const arbitraryHost = validateHomeControlRequest({
    schemaVersion: 1,
    principal: "service:home",
    targetModule: "fast",
    operation: "start",
    targetHost: "192.168.1.50",
    explicitApproval: true,
  });
  assert.equal(arbitraryHost.ok, false);
  assert.ok(arbitraryHost.issues.some((i) => i.code === "arbitrary_host_forbidden"));
});

test("cross-module project ref foundation validates safe IDs, ownership, and deletion integrity", () => {
  const validRef = validateCrossModuleProjectRef({
    schemaVersion: 1,
    ownerModule: "fast",
    ownerPrincipal: "service:fast",
    projectId: "proj-alpha-01",
    consumerModule: "devagent",
  });
  assert.equal(validRef.ok, true);

  const traversalRef = validateCrossModuleProjectRef({
    schemaVersion: 1,
    ownerModule: "fast",
    ownerPrincipal: "service:fast",
    projectId: "../etc/passwd",
    consumerModule: "devagent",
  });
  assert.equal(traversalRef.ok, false);
  assert.ok(traversalRef.issues.some((i) => i.code === "invalid_project_id"));

  const integrityBlocked = checkProjectRefDeletionIntegrity("fast", "proj-alpha-01", [
    {
      schemaVersion: 1,
      ownerModule: "fast",
      ownerPrincipal: "service:fast",
      projectId: "proj-alpha-01",
      consumerModule: "devagent",
    },
  ]);
  assert.deepEqual(integrityBlocked, { ok: false, danglingConsumers: ["devagent"] });

  const integrityClear = checkProjectRefDeletionIntegrity("fast", "proj-alpha-01", []);
  assert.deepEqual(integrityClear, { ok: true });
});
