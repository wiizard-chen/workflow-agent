import type { PaneRunStatus } from "./pane-execution.ts";

export type TransientRole = "writer" | "reviewer" | "splitter" | "final-reviewer";
export type TransientFailureKind =
  | "provider-transport-pre-mutation" | "transport-ambiguous" | "timeout" | "interrupted" | "aborted"
  | "dirty-or-mutated" | "provenance" | "invalid-result" | "partial-cleanup" | "integration-failed" | "unknown";

export interface TransientFailureEvidence {
  role: TransientRole;
  failureKind: TransientFailureKind;
  retryCount: number;
  maxRetries?: number;
  paneStatus: PaneRunStatus | "absent" | "unknown";
  explicitProviderOrTransportFailure: boolean;
  requestEmitted: boolean;
  startedObserved: boolean;
  childRunObserved: boolean;
  updatesObserved: boolean;
  toolActivityObserved: boolean;
  preMutationProven: boolean;
  preHead?: string;
  postHead?: string;
  preClean?: boolean;
  postClean?: boolean;
}

export interface TransientRetryDecision {
  retryable: boolean;
  humanAttentionRequired: boolean;
  retryCount: number;
  maxRetries: number;
  reason: "explicit-safe-transient" | "retry-budget-exhausted" | "unsafe-active-state" | "unproven-transient" | "forbidden-failure-class";
}

const UNSAFE_ACTIVE = new Set<TransientFailureEvidence["paneStatus"]>([
  "running", "paused", "awaiting-integration", "partial-cleanup", "integration-failed", "unknown",
]);
const FORBIDDEN = new Set<TransientFailureKind>([
  "transport-ambiguous", "timeout", "interrupted", "aborted", "dirty-or-mutated", "provenance", "invalid-result",
  "partial-cleanup", "integration-failed", "unknown",
]);

/** Pure, proof-carrying decision. Current ambiguous writer receipts fail closed. */
export function decideTransientRetry(evidence: TransientFailureEvidence): TransientRetryDecision {
  const maxRetries = evidence.maxRetries ?? 2;
  if (!Number.isInteger(evidence.retryCount) || evidence.retryCount < 0
    || !Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 2) throw new Error("invalid transient retry budget input");
  if (UNSAFE_ACTIVE.has(evidence.paneStatus)) return { retryable: false, humanAttentionRequired: true, retryCount: evidence.retryCount, maxRetries, reason: "unsafe-active-state" };
  if (FORBIDDEN.has(evidence.failureKind)) return { retryable: false, humanAttentionRequired: true, retryCount: evidence.retryCount, maxRetries, reason: "forbidden-failure-class" };
  if (evidence.retryCount >= maxRetries) return { retryable: false, humanAttentionRequired: true, retryCount: evidence.retryCount, maxRetries, reason: "retry-budget-exhausted" };

  const privilegedReadOnlyRole = evidence.role === "splitter" || evidence.role === "final-reviewer";
  const identityStable = !!evidence.preHead && evidence.preHead === evidence.postHead && evidence.preClean === true && evidence.postClean === true;
  const strictPreMutationProof = (evidence.role === "writer" || evidence.role === "reviewer") && evidence.preMutationProven && identityStable
    && !evidence.startedObserved && !evidence.childRunObserved && !evidence.updatesObserved && !evidence.toolActivityObserved;
  const readOnlyProof = privilegedReadOnlyRole && evidence.explicitProviderOrTransportFailure && identityStable;
  if (evidence.explicitProviderOrTransportFailure && (strictPreMutationProof || readOnlyProof)) {
    return { retryable: true, humanAttentionRequired: false, retryCount: evidence.retryCount, maxRetries, reason: "explicit-safe-transient" };
  }
  return { retryable: false, humanAttentionRequired: true, retryCount: evidence.retryCount, maxRetries, reason: "unproven-transient" };
}

export interface PaneRetrySafetyEvidence {
  paneStatus: PaneRunStatus | "absent" | "unknown";
  safeBoundary: boolean;
  humanAttentionRequired: boolean;
  reason: string;
}

export function inspectPaneRetrySafety(status: PaneRunStatus | "absent" | "unknown"): PaneRetrySafetyEvidence {
  if (status === "absent" || status === "completed" || status === "review-failed") {
    return { paneStatus: status, safeBoundary: true, humanAttentionRequired: false, reason: "fresh-attempt-boundary" };
  }
  return { paneStatus: status, safeBoundary: false, humanAttentionRequired: true, reason: "active-or-uncertain-pane-run" };
}
