import { createHash } from "node:crypto";

export const REVIEW_MAX_ISSUES = 50;
export const REVIEW_MAX_FILE_CHARS = 512;
export const REVIEW_MAX_DESC_CHARS = 512;
export const REVIEW_MAX_SUMMARY_CHARS = 4_096;

export interface ReviewIssue {
  severity: "blocker" | "major" | "minor";
  file: string;
  line: number | null;
  desc: string;
}

export interface ReviewEvidence {
  taskId: string;
  baseline: string;
  commitSha: string;
  verdict: "pass" | "fail";
  issues: ReviewIssue[];
  summary: string;
}

export interface NormalizedReviewIssue {
  severity: string;
  file: string;
  line: number | null;
  desc: string;
}

/**
 * V1-compatible normalization. Deliberately preserves the legacy Number()
 * coercion where null and the empty string normalize to line 0. Changing that
 * would require a fingerprint version migration for persisted V1 feedback.
 */
export function normalizeReviewIssuesV1(issues: readonly unknown[]): NormalizedReviewIssue[] {
  return issues.map((issue: any) => ({
    severity: String(issue?.severity || "").trim().toLowerCase(),
    file: String(issue?.file || "").trim(),
    line: Number.isFinite(Number(issue?.line)) ? Number(issue.line) : null,
    desc: String(issue?.desc || "").replace(/\s+/g, " ").trim(),
  })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

export const normalizeReviewIssues = normalizeReviewIssuesV1;

export function reviewIssueFingerprint(issues: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(normalizeReviewIssuesV1(issues))).digest("hex");
}

export interface ReviewRepairDecision {
  allowRepair: boolean;
  repairCount: number;
  maxRepairRounds: number;
  consecutiveSameIssues: number;
  sameIssueStopAfter: number;
  reason: "within-budget" | "repair-budget-exhausted" | "same-issues-repeated";
}

export function decideReviewRepair(input: {
  repairCount: number;
  fingerprints: readonly string[];
  maxRepairRounds?: number;
  sameIssueStopAfter: number;
}): ReviewRepairDecision {
  const maxRepairRounds = input.maxRepairRounds ?? 3;
  if (!Number.isInteger(input.repairCount) || input.repairCount < 0
    || !Number.isInteger(maxRepairRounds) || maxRepairRounds < 0 || maxRepairRounds > 3
    || !Number.isInteger(input.sameIssueStopAfter) || input.sameIssueStopAfter < 1) {
    throw new Error("invalid review repair budget input");
  }
  const latest = input.fingerprints.at(-1);
  let consecutiveSameIssues = 0;
  if (latest) {
    for (let index = input.fingerprints.length - 1; index >= 0 && input.fingerprints[index] === latest; index--) consecutiveSameIssues++;
  }
  const budgetExhausted = input.repairCount >= maxRepairRounds;
  const sameIssuesRepeated = !!latest && consecutiveSameIssues >= input.sameIssueStopAfter;
  return {
    allowRepair: !budgetExhausted && !sameIssuesRepeated,
    repairCount: input.repairCount, maxRepairRounds, consecutiveSameIssues, sameIssueStopAfter: input.sameIssueStopAfter,
    reason: sameIssuesRepeated ? "same-issues-repeated" : budgetExhausted ? "repair-budget-exhausted" : "within-budget",
  };
}

export function assertReviewEvidenceBounds(evidence: ReviewEvidence): void {
  if (!Array.isArray(evidence.issues) || evidence.issues.length > REVIEW_MAX_ISSUES
    || typeof evidence.summary !== "string" || evidence.summary.length > REVIEW_MAX_SUMMARY_CHARS
    || evidence.issues.some((issue) => typeof issue.file !== "string" || issue.file.length > REVIEW_MAX_FILE_CHARS
      || typeof issue.desc !== "string" || issue.desc.length > REVIEW_MAX_DESC_CHARS)) {
    throw new Error("review evidence exceeds bounded propagation contract");
  }
}

export function reviewEvidenceToRetryFeedback(evidence: ReviewEvidence): string[] {
  assertReviewEvidenceBounds(evidence);
  const normalized = normalizeReviewIssuesV1(evidence.issues);
  return [
    `previousReviewCommit: ${evidence.commitSha}`,
    `previousReviewFingerprintV1: ${reviewIssueFingerprint(evidence.issues)}`,
    ...normalized.map((issue) => `${issue.severity}/${issue.file}/${issue.line === null ? "null" : issue.line}: ${issue.desc}`),
  ];
}
