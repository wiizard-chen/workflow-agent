import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  appendRevisionEvidence,
  buildDecisionRecord,
  readDecisionRecord,
  readReview,
  RevisionError,
  validateReviewerResult,
  writeImmutableDecisionRecord,
  writeReview,
} from "../packages/dsh-workflow-tools/lib/decision-record.js";
import { createRevisionRequest, readTransaction, transitionRevision } from "../packages/dsh-workflow-tools/lib/revision.js";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-revision-decision-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  return { root, repo, config: { resultsRoot: ".workflow/dsh" } };
}

function expectCode(fn, code) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof RevisionError);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`Expected RevisionError ${code}`);
}

const PASS_REVIEW = {
  verdict: "pass",
  bundleSha256: "a".repeat(64),
  summary: "R2 faithfully reflects the human-confirmed decision",
  issues: [],
  acceptanceChecks: [{ status: "pass", criterion: "declared change has a task", evidence: "task t2 spec present" }],
};

test("decision record is immutable, hash-bound, and readback exact", () => {
  const { root, repo, config } = fixture();
  try {
    const requestId = "rev-test-1";
    const record = buildDecisionRecord({
      requestId,
      epicId: "epic-a",
      changes: ["change A"],
      recommendation: "same-epic-revision",
      rationale: "test",
    });
    const written = writeImmutableDecisionRecord({ repo, epicId: "epic-a", requestId, record, config });
    assert.equal(written.sha256.length, 64);
    assert.equal(readDecisionRecord({ repo, epicId: "epic-a", requestId, config }).sha256, written.sha256);
    expectCode(
      () => writeImmutableDecisionRecord({ repo, epicId: "epic-a", requestId, record: { ...record, changes: ["change B"] }, config }),
      "DECISION_IMMUTABLE",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("reviewer pass/fail contracts are strict and immutable per request", () => {
  const { root, repo, config } = fixture();
  try {
    const normalized = validateReviewerResult(PASS_REVIEW);
    assert.equal(normalized.verdict, "pass");
    const written = writeReview({ repo, epicId: "epic-a", requestId: "rev-test-1", result: PASS_REVIEW, config });
    assert.equal(written.sha256.length, 64);
    assert.equal(readReview({ repo, epicId: "epic-a", requestId: "rev-test-1", config }).sha256, written.sha256);
    expectCode(() => writeReview({ repo, epicId: "epic-a", requestId: "rev-test-1", result: { ...PASS_REVIEW, summary: "second" }, config }), "REVIEW_IMMUTABLE");
    expectCode(() => validateReviewerResult({ ...PASS_REVIEW, verdict: "pass", acceptanceChecks: [] }), "BAD_REVIEW");
    expectCode(() => validateReviewerResult({ verdict: "fail", bundleSha256: "b".repeat(64), summary: "", issues: [] }), "BAD_REVIEW");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("new evidence invalidates candidate/reviewer and returns to decision record", () => {
  const { root, repo, config } = fixture();
  try {
    const tx = createRevisionRequest({ repo, epicId: "epic-a", reason: "r1", config });
    for (const to of ["quiescing", "awaiting-decision-record", "candidate-generating", "candidate-reviewing", "awaiting-approval"]) {
      transitionRevision({ repo, epicId: "epic-a", requestId: tx.requestId, to, config });
    }
    const after = appendRevisionEvidence({ repo, epicId: "epic-a", requestId: tx.requestId, evidence: "new evidence", config });
    assert.equal(after.state, "awaiting-decision-record");
    assert.equal(after.bundleSha256, null);
    assert.equal(after.evidence.length, 1);
    expectCode(
      () => appendRevisionEvidence({ repo, epicId: "epic-a", requestId: tx.requestId, evidence: "again", config }),
      "ILLEGAL_EVIDENCE",
    );
    assert.equal(readTransaction({ repo, epicId: "epic-a", requestId: tx.requestId, config }).state, "awaiting-decision-record");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
