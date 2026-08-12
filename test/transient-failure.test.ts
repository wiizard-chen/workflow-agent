import assert from "node:assert/strict";
import test from "node:test";
import { decideTransientRetry, inspectPaneRetrySafety, type TransientFailureEvidence } from "../extensions/workflow/transient-failure.ts";

const safe: TransientFailureEvidence = {
  role: "writer", failureKind: "provider-transport-pre-mutation", retryCount: 0, paneStatus: "absent",
  explicitProviderOrTransportFailure: true, requestEmitted: false, startedObserved: false, childRunObserved: false,
  updatesObserved: false, toolActivityObserved: false, preMutationProven: true,
  preHead: "a".repeat(40), postHead: "a".repeat(40), preClean: true, postClean: true,
};

test("transient retry requires explicit proof and stops after two", () => {
  assert.deepEqual(decideTransientRetry(safe), {
    retryable: true, humanAttentionRequired: false, retryCount: 0, maxRetries: 2, reason: "explicit-safe-transient",
  });
  assert.equal(decideTransientRetry({ ...safe, retryCount: 2 }).reason, "retry-budget-exhausted");
  assert.equal(decideTransientRetry({ ...safe, startedObserved: true }).reason, "unproven-transient");
  assert.equal(decideTransientRetry({ ...safe, preHead: undefined, postHead: undefined }).retryable, false);
});

test("ordinary task reviewer requires strict pre-mutation proof; splitter/final reviewer retain read-only shortcut", () => {
  const review = { ...safe, role: "reviewer" as const, startedObserved: true, childRunObserved: true, preMutationProven: false };
  assert.equal(decideTransientRetry(review).retryable, false);
  assert.equal(decideTransientRetry({ ...review, startedObserved: false, childRunObserved: false, preMutationProven: true }).retryable, true);
  const splitter = { ...review, role: "splitter" as const };
  assert.equal(decideTransientRetry(splitter).retryable, true);
  assert.equal(decideTransientRetry({ ...splitter, explicitProviderOrTransportFailure: false }).retryable, false);
  assert.equal(decideTransientRetry({ ...splitter, postClean: false }).retryable, false);
});

test("timeout interrupted dirty partial integration and unknown never retry", () => {
  for (const failureKind of ["timeout", "interrupted", "aborted", "dirty-or-mutated", "partial-cleanup", "integration-failed", "unknown"] as const) {
    assert.equal(decideTransientRetry({ ...safe, failureKind }).retryable, false, failureKind);
  }
});

test("unsafe active pane states always produce human-attention evidence", () => {
  for (const status of ["running", "paused", "awaiting-integration", "partial-cleanup", "integration-failed", "unknown"] as const) {
    const result = inspectPaneRetrySafety(status);
    assert.equal(result.safeBoundary, false, status);
    assert.equal(result.humanAttentionRequired, true, status);
  }
  for (const status of ["absent", "completed", "review-failed"] as const) assert.equal(inspectPaneRetrySafety(status).safeBoundary, true, status);
});
