/**
 * revision-decision — immutable Decision Record and fresh revision-reviewer
 * contracts for DSH lane PRD revisions.
 *
 * Decision Records are human-confirmed normative inputs. Once written they
 * are immutable; a new summary is a new record (and invalidates the current
 * unapproved candidate / reviewer verdict).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { readJson, sha256File } from "./fsutil.js";
import {
  readTransaction,
  revisionDir,
  RevisionError,
  sha256Json,
  transitionRevision,
} from "./revision.js";

export { RevisionError };

const DECISION_SCHEMA_VERSION = 1;
const REVIEW_SCHEMA_VERSION = 1;

export function decisionRecordPath(repo, epicId, requestId, config) {
  return path.join(revisionDir(repo, epicId, config), requestId, "decision-record.json");
}

export function reviewPath(repo, epicId, requestId, config) {
  return path.join(revisionDir(repo, epicId, config), requestId, "reviews", "revision-review.json");
}

export function buildDecisionRecord({ requestId, epicId, discovered = [], changes = [], invariants = [], outOfScope = [], acceptanceChanges = [], recommendation = "same-epic-revision", rationale = "" }) {
  const record = {
    schemaVersion: DECISION_SCHEMA_VERSION,
    requestId,
    epicId,
    discovered: discovered.map((s) => String(s)).slice(0, 200),
    changes: changes.map((s) => String(s)).slice(0, 200),
    invariants: invariants.map((s) => String(s)).slice(0, 200),
    outOfScope: outOfScope.map((s) => String(s)).slice(0, 200),
    acceptanceChanges: acceptanceChanges.map((s) => String(s)).slice(0, 200),
    recommendation: ["same-epic-revision", "successor-epic", "no-change"].includes(recommendation)
      ? recommendation
      : "same-epic-revision",
    rationale: String(rationale ?? "").slice(0, 20_000),
    confirmedAt: null,
  };
  return record;
}

export function writeImmutableDecisionRecord({ repo, epicId, requestId, record, confirmedBy = "human", config }) {
  if (!record || typeof record !== "object") throw new RevisionError("BAD_DECISION", "decision record must be an object");
  const file = decisionRecordPath(repo, epicId, requestId, config);
  if (fs.existsSync(file)) {
    throw new RevisionError("DECISION_IMMUTABLE", `Decision Record already exists and is immutable: ${file}`, { file });
  }
  const value = {
    ...record,
    schemaVersion: DECISION_SCHEMA_VERSION,
    requestId,
    epicId,
    confirmedAt: record.confirmedAt ?? new Date().toISOString(),
    confirmedBy: String(confirmedBy ?? "human"),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  const readback = readJson(file);
  return {
    record: readback,
    path: file,
    sha256: sha256File(file),
  };
}

export function readDecisionRecord({ repo, epicId, requestId, config }) {
  const file = decisionRecordPath(repo, epicId, requestId, config);
  const record = readJson(file);
  if (!record) return null;
  return { record, path: file, sha256: sha256File(file) };
}

export function validateReviewerResult(input) {
  if (!input || typeof input !== "object") {
    throw new RevisionError("BAD_REVIEW", "revision reviewer result must be an object", { input: null });
  }
  const bundleSha256 = String(input.bundleSha256 ?? "");
  const summary = String(input.summary ?? "").trim();
  const issues = Array.isArray(input.issues) ? input.issues : [];
  const checks = Array.isArray(input.acceptanceChecks) ? input.acceptanceChecks : [];
  if (!/^[a-f0-9]{64}$/.test(bundleSha256)) {
    throw new RevisionError("BAD_REVIEW", "revision reviewer result must bind exact bundleSha256", { bundleSha256 });
  }
  if (input.verdict === "pass") {
    if (!summary) throw new RevisionError("BAD_REVIEW", "pass review requires a non-empty summary");
    if (issues.some((issue) => ["blocker", "major"].includes(issue?.severity))) {
      throw new RevisionError("BAD_REVIEW", "pass review cannot contain blocker/major issues");
    }
    if (checks.length === 0 || checks.some((check) => check?.status !== "pass" || !String(check?.criterion ?? "").trim() || !String(check?.evidence ?? "").trim())) {
      throw new RevisionError("BAD_REVIEW", "pass review requires complete passing acceptanceChecks with criterion and evidence");
    }
  } else if (input.verdict === "fail") {
    if (issues.length === 0) throw new RevisionError("BAD_REVIEW", "fail review requires at least one issue");
  } else {
    throw new RevisionError("BAD_REVIEW", `reviewer verdict must be pass or fail, got ${String(input.verdict)}`);
  }
  return {
    schemaVersion: REVIEW_SCHEMA_VERSION,
    verdict: input.verdict,
    bundleSha256,
    summary,
    issues,
    acceptanceChecks: checks,
  };
}

export function writeReview({ repo, epicId, requestId, result, config }) {
  const normalized = validateReviewerResult(result);
  const file = reviewPath(repo, epicId, requestId, config);
  if (fs.existsSync(file)) {
    throw new RevisionError("REVIEW_IMMUTABLE", `Revision review already exists: ${file}`, { file });
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(normalized, null, 2) + "\n", { mode: 0o600 });
  return { review: normalized, path: file, sha256: sha256File(file) };
}

export function readReview({ repo, epicId, requestId, config }) {
  const file = reviewPath(repo, epicId, requestId, config);
  const review = readJson(file);
  if (!review) return null;
  return { review, path: file, sha256: sha256File(file) };
}

/**
 * New evidence invalidates an unapproved candidate/reviewer verdict and
 * returns the transaction to Decision Record refinement. Natural-language
 * chat is evidence, never approval.
 */
export function appendRevisionEvidence({ repo, epicId, requestId, evidence, config, actor = "agent" }) {
  const before = readTransaction({ repo, epicId, requestId, config });
  if (!["candidate-generating", "candidate-reviewing", "awaiting-approval"].includes(before.state)) {
    throw new RevisionError("ILLEGAL_EVIDENCE", `Cannot invalidate candidate from state ${before.state}`, { requestId, state: before.state });
  }
  const value = { text: String(evidence ?? "").slice(0, 20_000), at: new Date().toISOString(), actor: String(actor) };
  return transitionRevision({
    repo,
    epicId,
    requestId,
    from: before.state,
    to: "awaiting-decision-record",
    actor,
    reason: "new evidence invalidated unapproved candidate/reviewer verdict",
    fields: {
      evidence: [...(before.evidence ?? []), value],
      bundleSha256: null,
    },
    config,
  });
}

export function decisionRecordSha256({ repo, epicId, requestId, config }) {
  return sha256File(decisionRecordPath(repo, epicId, requestId, config));
}

export function reviewerVerdictSha256({ repo, epicId, requestId, config }) {
  return sha256File(reviewPath(repo, epicId, requestId, config));
}

export function decisionIdentity(repo, epicId, requestId, config) {
  return sha256Json({
    requestId,
    decisionSha256: decisionRecordSha256({ repo, epicId, requestId, config }),
    reviewSha256: reviewerVerdictSha256({ repo, epicId, requestId, config }),
  });
}
