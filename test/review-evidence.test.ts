import assert from "node:assert/strict";
import test from "node:test";
import {
  decideReviewRepair, normalizeReviewIssuesV1, reviewEvidenceToRetryFeedback, reviewIssueFingerprint,
  type ReviewEvidence,
} from "../extensions/workflow/review-evidence.ts";

test("V1 review normalization is deterministic and deliberately maps null/empty line to zero", () => {
  const left = [
    { severity: " Major ", file: "b.ts ", line: null, desc: " two   words " },
    { severity: "BLOCKER", file: "a.ts", line: "", desc: "x" },
  ];
  const right = [...left].reverse();
  const normalized = normalizeReviewIssuesV1(left);
  assert.deepEqual(normalized.map((issue) => issue.line), [0, 0]);
  assert.equal(reviewIssueFingerprint(left), reviewIssueFingerprint(right));
  assert.match(reviewIssueFingerprint(left), /^[0-9a-f]{64}$/);
});

test("repair budget refuses repair four and consecutive fingerprints stop at configured threshold", () => {
  assert.deepEqual(decideReviewRepair({ repairCount: 3, fingerprints: ["a", "b", "c"], maxRepairRounds: 3, sameIssueStopAfter: 2 }), {
    allowRepair: false, repairCount: 3, maxRepairRounds: 3, consecutiveSameIssues: 1, sameIssueStopAfter: 2, reason: "repair-budget-exhausted",
  });
  assert.equal(decideReviewRepair({ repairCount: 1, fingerprints: ["a", "x", "x"], sameIssueStopAfter: 2 }).reason, "same-issues-repeated");
  assert.equal(decideReviewRepair({ repairCount: 1, fingerprints: ["a", "b"], sameIssueStopAfter: 2 }).allowRepair, true);
});

test("typed review feedback is bounded, ordered and commit/fingerprint bound", () => {
  const evidence: ReviewEvidence = {
    taskId: "e.1", baseline: "a".repeat(40), commitSha: "b".repeat(40), verdict: "fail", summary: "fail",
    issues: [
      { severity: "minor", file: "z.ts", line: null, desc: "z" },
      { severity: "blocker", file: "a.ts", line: 2, desc: " a   problem " },
    ],
  };
  const lines = reviewEvidenceToRetryFeedback(evidence);
  assert.equal(lines[0], `previousReviewCommit: ${evidence.commitSha}`);
  assert.match(lines[1], /^previousReviewFingerprintV1: [0-9a-f]{64}$/);
  assert.deepEqual(lines.slice(2), ["blocker/a.ts/2: a problem", "minor/z.ts/0: z"]);
});

test("accepted review bounds propagate exactly and over-limit evidence is rejected", () => {
  const evidence: ReviewEvidence = {
    taskId: "e.1", baseline: "a".repeat(40), commitSha: "b".repeat(40), verdict: "fail", summary: "s".repeat(4_096),
    issues: Array.from({ length: 50 }, (_, index) => ({ severity: "major" as const, file: `f${index}.ts`, line: index + 1, desc: "d".repeat(512) })),
  };
  const lines = reviewEvidenceToRetryFeedback(evidence);
  assert.equal(lines.length, 52);
  assert.equal(lines.at(-1)?.endsWith("d".repeat(512)), true);
  assert.throws(() => reviewEvidenceToRetryFeedback({ ...evidence, issues: [...evidence.issues, evidence.issues[0]] }), /bounded propagation/);
  assert.throws(() => reviewEvidenceToRetryFeedback({ ...evidence, issues: [{ ...evidence.issues[0], desc: "x".repeat(513) }] }), /bounded propagation/);
  assert.throws(() => reviewEvidenceToRetryFeedback({ ...evidence, summary: "x".repeat(4_097) }), /bounded propagation/);
});
