import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as bd from "../bd.ts";
import { gitHead } from "../lib.ts";
import {
  DELIVERY_BINDING_FILE, readDeliveryBinding, readDeliveryManifestSnapshot, validateDeliveryBinding,
  type DeliveryBindingInspection,
} from "./delivery.ts";
import { resolveEpicWorktreeLayout, type EpicWorktreeOptions } from "./epic-worktrees.ts";
import type { PaneRunStatus } from "./pane-execution.ts";
import { canonicalEvidenceDigest, canonicalEvidenceJson, snapshotControllerMetadata } from "./delivery-authority.ts";
import { assertDefaultGitIndexFlags, canonicalVerifyCommand, parseVerifyCommand, resolveVerifyPlan, storedVerifyPlanDigest, type VerifyPlan } from "./verify-command.ts";
import { finalReviewerBaseProjectionDigest, validatePersistedFinalReviewerPublicPreflight, type FinalReviewerBaseProjection } from "./capabilities.ts";
import { captureDeliveryRuntimeAuthority } from "./delivery-authority.ts";
import { readStableNoFollow } from "./safe-artifacts.ts";

export const AUTOPILOT_SCHEMA_VERSION = 1 as const;
export const AUTOPILOT_STATE_FILE = "autopilot.json";

export type AutopilotPhase =
  | "planning-awaiting-split"
  | "prepared-awaiting-go"
  | "running"
  | "awaiting-human"
  | "complete-awaiting-close";
export type AutopilotSuspendedPhase = Exclude<AutopilotPhase, "awaiting-human" | "complete-awaiting-close">;

export type AutopilotAttentionCategory =
  | "product"
  | "architecture"
  | "security"
  | "compatibility"
  | "identity-drift"
  | "integration"
  | "provider"
  | "verification"
  | "pause-requested"
  | "stop-requested"
  | "restart-reconciliation";

export type AutopilotControlRequest = "pause" | "stop";

export interface AutopilotEvidenceRef {
  kind: string;
  path?: string;
  sha256?: string;
  runId?: string;
}

export interface AutopilotAttention {
  category: AutopilotAttentionCategory;
  reason: string;
  evidence: AutopilotEvidenceRef[];
}

export interface AutopilotControl {
  request: AutopilotControlRequest;
  requestedAt: string;
  reason: string;
}

export interface AutopilotAttempt {
  runToAttentionId: string;
  previousControllerAttemptId?: string;
  controllerAttempt: number;
  currentTaskId?: string;
  devAttempt: number;
  reviewAttempt: number;
  repairCount: number;
  transientRetryCount: number;
  issueFingerprint?: string;
  consecutiveFingerprint?: string;
  consecutiveCount?: number;
}

export interface AutopilotFinalEvidence {
  verify?: AutopilotEvidenceRef;
  review?: AutopilotEvidenceRef;
}

export interface DeliveryVerifyReceiptV1 {
  schemaVersion: 1;
  kind: "delivery-verify";
  runId: string;
  ok: true;
  epicId: string;
  preHead: string;
  postHead: string;
  reviewedHead: string;
}

export interface DeliveryVerifyReceiptV2 {
  schemaVersion: 2;
  kind: "delivery-verify";
  runId: string;
  ok: true;
  epicId: string;
  stateRevision: number;
  initialTransientRetryCount: number;
  ownerToken: string;
  controllerAttemptId: string;
  deliveryManifestPath: string;
  deliveryManifestSha256: string;
  deliveryBindingPath: string;
  deliveryBindingSha256: string;
  prdPath: string;
  prdSha256: string;
  splitPath: string;
  splitSha256: string;
  command: string;
  commandArgv: string[][];
  baselineHead: string;
  mainPreHead: string;
  mainPostHead: string;
  branchRef: string;
  branchPreHead: string;
  branchPostHead: string;
  preHead: string;
  postHead: string;
  reviewedHead: string;
  taskCounts: { closed: number; total: number };
  metadataSnapshot: Array<{ path: string; sha256: string; bytes: number }>;
  metadataSnapshotDigest: string;
  paneFingerprint: Record<string, unknown>;
  activeRunFingerprint: Record<string, unknown>;
  runtimeFingerprintDigest: string;
  configPath: string;
  configSha256: string;
  configBytes: number;
  configDev: number;
  configIno: number;
  configSize: number;
  configRevision: number;
  verifyCommandDigest: string;
  verifyPlanDigest: string;
  verifyPlan: VerifyPlan;
  executionEnvironment: Record<string, unknown>;
  executionTermination: {
    pid: number | null;
    pgid: number | null;
    descendantPids: number[];
    descendantPgids: number[];
    signals: Array<{ signal: "SIGTERM" | "SIGKILL"; targetPgid: number | null; attempted: boolean; delivered: boolean; error?: string }>;
    groupGone: boolean;
    timedOut: boolean;
  };
  executionCleanupErrors: string[];
  diffPath: string;
  diffSha256: string;
  diffBytes: number;
  exitCode: number;
  stdout: string;
  stdoutBytes: number;
  stdoutTruncated: boolean;
  stderr: string;
  stderrBytes: number;
  stderrTruncated: boolean;
  startedAt: string;
  completedAt: string;
}

export interface FinalReviewReceiptV1 {
  schemaVersion: 1;
  kind: "final-review";
  runId: string;
  verifyRunId: string;
  verdict: "pass";
  epicId: string;
  reviewedHead: string;
}

export interface FinalReviewReceiptV2 {
  schemaVersion: 2;
  kind: "final-review";
  runId: string;
  verifyRunId: string;
  verdict: "pass";
  epicId: string;
  reviewedHead: string;
  requestId: string;
  childRunId: string;
  agent: "pi-workflow.final-reviewer";
  model: string;
  effort: string;
  usage: Record<string, number>;
  baseLaunchContractDigest: string;
  actualLaunchContractDigest: string;
  basePreflightProjectionDigest: string;
  launchContractPath: string;
  launchContractSha256: string;
  runtimeBoundary: string;
  requestSha256: string;
  requestProjectionDigest: string;
  requestSchemaDigest: string;
  responsePath: string;
  responseSha256: string;
  ownerRunId: string;
  nodeId: string;
  stateRevision: number;
  transientRetryCount: number;
  verifySha256: string;
  prdSha256: string;
  diffSha256: string;
  acceptanceChecks: unknown[];
  issues: unknown[];
  summary: string;
  createdAt: string;
}

export interface AutopilotState {
  schemaVersion: typeof AUTOPILOT_SCHEMA_VERSION;
  revision: number;
  ownerToken: string;
  phase: AutopilotPhase;
  suspendedPhase?: AutopilotSuspendedPhase;
  repositoryRoot: string;
  epicId: string;
  branch: string;
  worktreePath: string;
  prdPath: string;
  prdSha256: string;
  planningBaseline: string;
  deliveryManifestPath?: string;
  deliveryManifestSha256?: string;
  deliveryBindingSha256?: string;
  attempt?: AutopilotAttempt;
  control?: AutopilotControl;
  attention?: AutopilotAttention;
  finalEvidence?: AutopilotFinalEvidence;
  createdAt: string;
  updatedAt: string;
}

export interface AutopilotContext {
  repositoryRoot: string;
  epicId: string;
  branch: string;
  worktreeBase: string;
  worktreePath: string;
  runtimeRoot: string;
  statePath: string;
  lockPath: string;
}

export interface DeliveryIdentityInspection {
  status: "passed";
  manifestSchemaVersion: 1;
  bindingSchemaVersion: 1;
  manifestStatus: "complete";
  graphStatus: "passed" | "failed";
  worktreeHead: string;
  worktreeHeadRelation: "exact-baseline" | "descendant";
  manifestSha256: string;
  bindingSha256: string;
  bindingManifestSha256: string;
  repositoryRoot: string;
  epicId: string;
  branch: string;
  worktreePath: string;
  prdPath: string;
  prdSha256: string;
  planningBaseline: string;
  graphInspection: DeliveryBindingInspection;
}

export interface AutopilotAuthorityOptions {
  inspectDeliveryIdentity?: (state: AutopilotState, context: AutopilotContext) => DeliveryIdentityInspection;
}

export class AutopilotStateError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "AutopilotStateError";
    this.code = code;
    this.details = details;
  }
}

const PHASES = new Set<AutopilotPhase>([
  "planning-awaiting-split", "prepared-awaiting-go", "running", "awaiting-human", "complete-awaiting-close",
]);
const SUSPENDED_PHASES = new Set<AutopilotSuspendedPhase>(["planning-awaiting-split", "prepared-awaiting-go", "running"]);
const ATTENTION_CATEGORIES = new Set<AutopilotAttentionCategory>([
  "product", "architecture", "security", "compatibility", "identity-drift", "integration", "provider",
  "verification", "pause-requested", "stop-requested", "restart-reconciliation",
]);
const STATE_KEYS = new Set([
  "schemaVersion", "revision", "ownerToken", "phase", "suspendedPhase", "repositoryRoot", "epicId", "branch", "worktreePath",
  "prdPath", "prdSha256", "planningBaseline", "deliveryManifestPath", "deliveryManifestSha256",
  "deliveryBindingSha256", "attempt", "control", "attention", "finalEvidence", "createdAt", "updatedAt",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !Number.isNaN(Date.parse(value));
}
function isSha(value: unknown, length: 40 | 64): value is string {
  return typeof value === "string" && new RegExp(`^[0-9a-f]{${length}}$`).test(value);
}
function nonempty(value: unknown, max = 65_536): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !value.includes("\0");
}
function pathWithin(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}
function canonicalFuture(value: string): string {
  let cursor = path.resolve(value);
  const missing: string[] = [];
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) throw new AutopilotStateError("NONCANONICAL_PATH", `无法 canonicalize path:${value}`);
    missing.unshift(path.basename(cursor));
    cursor = parent;
  }
  return path.join(fs.realpathSync(cursor), ...missing);
}
function assertCanonicalDirectory(dir: string, label: string): void {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== path.resolve(dir)) {
    throw new AutopilotStateError("NONCANONICAL_PATH", `${label} 必须是 canonical real directory:${dir}`);
  }
}
function mkdirNoFollow(dir: string): void {
  const resolved = path.resolve(dir);
  const parsed = path.parse(resolved);
  let cursor = parsed.root;
  for (const part of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    try { assertCanonicalDirectory(cursor, "runtime path component"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      fs.mkdirSync(cursor, { mode: 0o700 });
    }
  }
}

function readCanonicalRegularFile(file: string, label: string): Buffer {
  const resolved = path.resolve(file);
  let before: fs.Stats;
  try { before = fs.lstatSync(resolved); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new AutopilotStateError("MISSING_ARTIFACT", `${label} 不存在:${resolved}`);
    throw error;
  }
  if (before.isSymbolicLink() || !before.isFile() || fs.realpathSync(resolved) !== resolved) {
    throw new AutopilotStateError("UNSAFE_ARTIFACT_PATH", `${label} 必须是 canonical no-follow regular file:${resolved}`);
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new AutopilotStateError("IDENTITY_DRIFT", `${label} inode drift before read`);
    }
    const bytes = fs.readFileSync(fd);
    const after = fs.lstatSync(resolved);
    if (after.isSymbolicLink() || !after.isFile() || after.dev !== opened.dev || after.ino !== opened.ino || fs.realpathSync(resolved) !== resolved) {
      throw new AutopilotStateError("IDENTITY_DRIFT", `${label} inode drift during read`);
    }
    return bytes;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function sha256Bytes(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }
function readHashedFile(file: string, expected: string, label: string): Buffer {
  const bytes = readCanonicalRegularFile(file, label);
  const actual = sha256Bytes(bytes);
  if (actual !== expected) throw new AutopilotStateError("IDENTITY_DRIFT", `${label} SHA-256 drift`, { expected, actual, file });
  return bytes;
}
function assertFileHash(file: string, expected: string, label: string): void {
  readHashedFile(file, expected, label);
}
function parseStrictReceipt(bytes: Buffer, label: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch (error) { throw new AutopilotStateError("INVALID_STATE", `${label} receipt JSON 无法解析:${(error as Error).message}`); }
  if (!isRecord(value)) throw new AutopilotStateError("INVALID_STATE", `${label} receipt 必须是 JSON object`);
  return value;
}
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && Object.keys(value).every((key) => keys.includes(key));
}

export function resolveAutopilotContext(repository: string, epicId: string, options: EpicWorktreeOptions = {}): AutopilotContext {
  const requested = path.resolve(repository);
  let invocationRoot: string;
  try { invocationRoot = fs.realpathSync(requested); }
  catch { throw new AutopilotStateError("NONCANONICAL_REPOSITORY", `repository/worktree 不存在:${requested}`); }
  if (requested !== invocationRoot) throw new AutopilotStateError("NONCANONICAL_REPOSITORY", `repository/worktree 必须使用 canonical path:${repository}`);
  const layout = resolveEpicWorktreeLayout(invocationRoot, epicId, options);
  const repositoryRoot = layout.repositoryRoot;
  if (invocationRoot !== repositoryRoot && invocationRoot !== path.resolve(layout.worktreePath)) {
    throw new AutopilotStateError("FOREIGN_CONTEXT", `只允许 canonical main repo 或 deterministic epic pane root:${invocationRoot}`);
  }
  const runtimeRoot = path.join(layout.worktreeBase, ".pi-workflow-runtime", epicId);
  if (pathWithin(runtimeRoot, repositoryRoot) || canonicalFuture(runtimeRoot) !== path.resolve(runtimeRoot)) {
    throw new AutopilotStateError("NON_EXTERNAL_RUNTIME", "autopilot runtime 必须是 canonical external layout");
  }
  return {
    repositoryRoot, epicId: layout.epicId, branch: layout.branch, worktreeBase: layout.worktreeBase,
    worktreePath: path.resolve(layout.worktreePath), runtimeRoot,
    statePath: path.join(runtimeRoot, AUTOPILOT_STATE_FILE), lockPath: path.join(runtimeRoot, "autopilot.lock"),
  };
}

function validateEvidence(value: unknown, label: string): AutopilotEvidenceRef {
  if (!isRecord(value) || Object.keys(value).some((key) => !["kind", "path", "sha256", "runId"].includes(key)) || !nonempty(value.kind, 256)) {
    throw new AutopilotStateError("INVALID_STATE", `${label} evidence shape 无效`);
  }
  if (value.path !== undefined && (!nonempty(value.path) || !path.isAbsolute(value.path))) throw new AutopilotStateError("INVALID_STATE", `${label}.path 必须是 absolute path`);
  if (value.sha256 !== undefined && !isSha(value.sha256, 64)) throw new AutopilotStateError("INVALID_STATE", `${label}.sha256 无效`);
  if (value.runId !== undefined && !nonempty(value.runId, 256)) throw new AutopilotStateError("INVALID_STATE", `${label}.runId 无效`);
  return { kind: value.kind, ...(value.path === undefined ? {} : { path: value.path }), ...(value.sha256 === undefined ? {} : { sha256: value.sha256 }), ...(value.runId === undefined ? {} : { runId: value.runId }) };
}

function extractAcceptanceCriteriaForState(prd: string): string[] {
  const criteria: string[] = []; let active = false;
  for (const line of prd.split(/\r?\n/)) {
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*$/); if (heading) { active = /acceptance|验收/i.test(heading[2]); continue; }
    if (!active) continue;
    const item = line.match(/^\s*(?:[-*+]\s+(?:\[[ xX]\]\s*)?|\d+[.)]\s+)(.+?)\s*$/); if (item?.[1]) criteria.push(item[1]);
  }
  if (criteria.length === 0 || new Set(criteria).size !== criteria.length || criteria.length > 256) throw new AutopilotStateError("INVALID_STATE", "PRD acceptance criteria invalid");
  return criteria;
}
function strictReviewIssue(value: unknown): boolean {
  if (!isRecord(value) || Object.keys(value).some((key) => !["severity", "title", "description", "file", "line", "suggestedFix"].includes(key))) return false;
  return ["blocker", "major", "minor"].includes(String(value.severity)) && nonempty(value.title, 512) && nonempty(value.description, 8192)
    && (value.file === undefined || nonempty(value.file, 4096)) && (value.line === undefined || Number.isInteger(value.line) && Number(value.line) >= 1)
    && (value.suggestedFix === undefined || nonempty(value.suggestedFix, 8192));
}

function validateFinalEvidence(value: unknown, context: AutopilotContext, expectedState?: AutopilotState): AutopilotFinalEvidence {
  if (!isRecord(value) || Object.keys(value).some((key) => !["verify", "review"].includes(key))) {
    throw new AutopilotStateError("INVALID_STATE", "finalEvidence shape 无效");
  }
  const verify = validateEvidence(value.verify, "finalEvidence.verify");
  const review = validateEvidence(value.review, "finalEvidence.review");
  const receipts = new Map<string, Record<string, unknown>>();
  for (const [label, evidence, expectedKind] of [["verify", verify, "delivery-verify"], ["review", review, "final-review"]] as const) {
    if (evidence.kind !== expectedKind || !evidence.path || !evidence.sha256 || !evidence.runId) {
      throw new AutopilotStateError("INVALID_STATE", `finalEvidence.${label} 必须绑定 kind/path/sha256/runId`);
    }
    const resolved = path.resolve(evidence.path);
    if (!pathWithin(resolved, context.runtimeRoot) || resolved === path.resolve(context.runtimeRoot) || canonicalFuture(resolved) !== resolved) {
      throw new AutopilotStateError("INVALID_STATE", `finalEvidence.${label}.path 必须位于 canonical runtime 下`);
    }
    receipts.set(label, parseStrictReceipt(readHashedFile(resolved, evidence.sha256, `finalEvidence.${label}`), `finalEvidence.${label}`));
  }
  if (verify.path === review.path || verify.runId === review.runId || verify.kind === review.kind) {
    throw new AutopilotStateError("INVALID_STATE", "verify/review evidence 必须使用 distinct kind/path/runId");
  }
  const verifyReceipt = receipts.get("verify")!;
  let reviewedHead: string;
  if (verifyReceipt.schemaVersion === 1) {
    const verifyKeys = ["schemaVersion", "kind", "runId", "ok", "epicId", "preHead", "postHead", "reviewedHead"] as const;
    if (!exactKeys(verifyReceipt, verifyKeys) || verifyReceipt.kind !== "delivery-verify"
      || verifyReceipt.runId !== verify.runId || verifyReceipt.ok !== true || verifyReceipt.epicId !== context.epicId
      || !isSha(verifyReceipt.reviewedHead, 40) || verifyReceipt.preHead !== verifyReceipt.reviewedHead || verifyReceipt.postHead !== verifyReceipt.reviewedHead) {
      throw new AutopilotStateError("INVALID_STATE", "delivery-verify receipt v1 identity/verdict/HEAD 无效");
    }
    reviewedHead = verifyReceipt.reviewedHead;
  } else {
    const verifyKeys = ["schemaVersion", "kind", "runId", "ok", "epicId", "stateRevision", "initialTransientRetryCount", "ownerToken", "controllerAttemptId",
      "deliveryManifestPath", "deliveryManifestSha256", "deliveryBindingPath", "deliveryBindingSha256", "prdPath", "prdSha256", "splitPath", "splitSha256",
      "command", "commandArgv", "baselineHead", "mainPreHead", "mainPostHead", "branchRef", "branchPreHead", "branchPostHead", "preHead", "postHead", "reviewedHead", "taskCounts",
      "metadataSnapshot", "metadataSnapshotDigest", "paneFingerprint", "activeRunFingerprint", "runtimeFingerprintDigest",
      "configPath", "configSha256", "configBytes", "configDev", "configIno", "configSize", "configRevision", "verifyCommandDigest", "verifyPlanDigest", "verifyPlan", "executionEnvironment", "executionTermination", "executionCleanupErrors",
      "diffPath", "diffSha256", "diffBytes", "exitCode", "stdout", "stdoutBytes", "stdoutTruncated", "stderr", "stderrBytes", "stderrTruncated", "startedAt", "completedAt"] as const;
    const counts = isRecord(verifyReceipt.taskCounts) ? verifyReceipt.taskCounts : undefined;
    const termination = isRecord(verifyReceipt.executionTermination) ? verifyReceipt.executionTermination : undefined;
    const signals = termination && Array.isArray(termination.signals) ? termination.signals : undefined;
    if (!exactKeys(verifyReceipt, verifyKeys) || verifyReceipt.schemaVersion !== 2 || verifyReceipt.kind !== "delivery-verify"
      || verifyReceipt.runId !== verify.runId || verifyReceipt.ok !== true || verifyReceipt.epicId !== context.epicId
      || !Number.isInteger(verifyReceipt.stateRevision) || Number(verifyReceipt.stateRevision) < 1
      || !Number.isInteger(verifyReceipt.initialTransientRetryCount) || Number(verifyReceipt.initialTransientRetryCount) < 0 || Number(verifyReceipt.initialTransientRetryCount) > 2
      || !nonempty(verifyReceipt.ownerToken, 256) || !nonempty(verifyReceipt.controllerAttemptId, 256)
      || !isSha(verifyReceipt.deliveryManifestSha256, 64) || !isSha(verifyReceipt.deliveryBindingSha256, 64) || !isSha(verifyReceipt.prdSha256, 64) || !isSha(verifyReceipt.splitSha256, 64)
      || !nonempty(verifyReceipt.command, 1000) || !Array.isArray(verifyReceipt.commandArgv) || verifyReceipt.commandArgv.length < 1
      || verifyReceipt.commandArgv.some((argv) => !Array.isArray(argv) || argv.length < 1 || argv.some((arg) => !nonempty(arg, 4096)))
      || !isSha(verifyReceipt.baselineHead, 40) || !isSha(verifyReceipt.reviewedHead, 40)
      || verifyReceipt.branchRef !== `refs/heads/${context.branch}` || verifyReceipt.branchPreHead !== verifyReceipt.reviewedHead || verifyReceipt.branchPostHead !== verifyReceipt.reviewedHead
      || verifyReceipt.preHead !== verifyReceipt.reviewedHead || verifyReceipt.postHead !== verifyReceipt.reviewedHead || verifyReceipt.mainPreHead !== verifyReceipt.mainPostHead
      || !counts || !exactKeys(counts, ["closed", "total"]) || !Number.isInteger(counts.closed) || counts.closed !== counts.total || Number(counts.total) < 1
      || !Array.isArray(verifyReceipt.metadataSnapshot) || !isSha(verifyReceipt.metadataSnapshotDigest, 64) || !isRecord(verifyReceipt.paneFingerprint)
      || !isRecord(verifyReceipt.activeRunFingerprint) || !isSha(verifyReceipt.runtimeFingerprintDigest, 64)
      || !nonempty(verifyReceipt.configPath) || !isSha(verifyReceipt.configSha256, 64) || !Number.isInteger(verifyReceipt.configBytes) || Number(verifyReceipt.configBytes) < 1
      || !Number.isInteger(verifyReceipt.configDev) || !Number.isInteger(verifyReceipt.configIno) || !Number.isInteger(verifyReceipt.configSize) || !Number.isInteger(verifyReceipt.configRevision)
      || !isSha(verifyReceipt.verifyCommandDigest, 64) || verifyReceipt.verifyCommandDigest !== createHash("sha256").update(String(verifyReceipt.command)).digest("hex")
      || !isSha(verifyReceipt.verifyPlanDigest, 64) || !isRecord(verifyReceipt.verifyPlan) || !isRecord(verifyReceipt.executionEnvironment)
      || !termination || !exactKeys(termination, ["pid", "pgid", "descendantPids", "descendantPgids", "signals", "groupGone", "timedOut"]) || !signals
      || (termination.pid !== null && (!Number.isInteger(termination.pid) || Number(termination.pid) < 1))
      || (termination.pgid !== null && (!Number.isInteger(termination.pgid) || Number(termination.pgid) < 1))
      || !Array.isArray(termination.descendantPids) || termination.descendantPids.some((pid) => !Number.isInteger(pid) || pid < 1)
      || !Array.isArray(termination.descendantPgids) || termination.descendantPgids.some((pgid) => !Number.isInteger(pgid) || pgid < 1)
      || termination.pid !== termination.pgid || termination.groupGone !== true || typeof termination.timedOut !== "boolean"
      || signals.length < 2 || signals.some((entry) => !isRecord(entry)
        || !exactKeys(entry, entry.error === undefined ? ["signal", "targetPgid", "attempted", "delivered"] : ["signal", "targetPgid", "attempted", "delivered", "error"])
        || !["SIGTERM", "SIGKILL"].includes(String(entry.signal)) || (entry.targetPgid !== null && (!Number.isInteger(entry.targetPgid) || Number(entry.targetPgid) < 1))
        || typeof entry.attempted !== "boolean" || typeof entry.delivered !== "boolean"
        || (entry.error !== undefined && !nonempty(entry.error, 4096)))
      || !Array.isArray(verifyReceipt.executionCleanupErrors)
      || verifyReceipt.executionCleanupErrors.length !== 0
      || !isSha(verifyReceipt.diffSha256, 64) || verifyReceipt.exitCode !== 0 || !Number.isInteger(verifyReceipt.diffBytes) || Number(verifyReceipt.diffBytes) < 0
      || typeof verifyReceipt.stdout !== "string" || verifyReceipt.stdout.length > 16_384 || !Number.isInteger(verifyReceipt.stdoutBytes) || typeof verifyReceipt.stdoutTruncated !== "boolean"
      || typeof verifyReceipt.stderr !== "string" || verifyReceipt.stderr.length > 16_384 || !Number.isInteger(verifyReceipt.stderrBytes) || typeof verifyReceipt.stderrTruncated !== "boolean"
      || !isTimestamp(verifyReceipt.startedAt) || !isTimestamp(verifyReceipt.completedAt)) {
      throw new AutopilotStateError("INVALID_STATE", "delivery-verify receipt v2 identity/verdict/HEAD 无效");
    }
    if (!nonempty(verifyReceipt.deliveryManifestPath) || path.resolve(verifyReceipt.deliveryManifestPath) !== path.join(context.runtimeRoot, "delivery.json")
      || !nonempty(verifyReceipt.prdPath) || !path.isAbsolute(verifyReceipt.prdPath)
      || !nonempty(verifyReceipt.deliveryBindingPath) || path.resolve(verifyReceipt.deliveryBindingPath) !== path.join(context.runtimeRoot, DELIVERY_BINDING_FILE)
      || !nonempty(verifyReceipt.splitPath) || !path.isAbsolute(verifyReceipt.splitPath) || !nonempty(verifyReceipt.diffPath)
      || path.dirname(path.resolve(verifyReceipt.diffPath)) !== path.dirname(path.resolve(verify.path!))) {
      throw new AutopilotStateError("INVALID_STATE", "delivery-verify receipt v2 artifact paths 无效");
    }
    const canonicalArgv = parseVerifyCommand(String(verifyReceipt.command));
    if (canonicalVerifyCommand(canonicalArgv) !== verifyReceipt.command || canonicalEvidenceJson(canonicalArgv) !== canonicalEvidenceJson(verifyReceipt.commandArgv)) {
      throw new AutopilotStateError("INVALID_STATE", "delivery-verify command canonical argv binding invalid");
    }
    // Static state validation proves the stored envelope is structurally self-consistent.
    // Live executable/config/input identities are independently reconstructed by
    // validateFinalEvidenceForPublication immediately before the completion CAS.
    if (storedVerifyPlanDigest(verifyReceipt.verifyPlan as any) !== verifyReceipt.verifyPlanDigest) {
      throw new AutopilotStateError("INVALID_STATE", "delivery-verify stored plan structural digest invalid");
    }
    const storedPlan = verifyReceipt.verifyPlan as Record<string, unknown>;
    const storedInventory = Array.isArray(storedPlan.inventory) ? storedPlan.inventory : undefined;
    if (storedPlan.schemaVersion !== 2 || storedPlan.cwd !== context.worktreePath || storedPlan.reviewedHead !== verifyReceipt.reviewedHead
      || storedPlan.canonicalCommand !== verifyReceipt.command || !storedInventory || !isSha(storedPlan.inventoryDigest, 64) || !isSha(storedPlan.digest, 64)) {
      throw new AutopilotStateError("INVALID_STATE", "delivery-verify reviewed-commit plan binding invalid");
    }
    const seenInputs = new Set<string>();
    for (const input of storedInventory) {
      if (!isRecord(input) || !exactKeys(input, ["path", "sha256", "dev", "ino", "size", "repositoryPath", "gitBlobOid", "gitMode"])
        || !nonempty(input.repositoryPath, 4096) || path.isAbsolute(String(input.repositoryPath)) || String(input.repositoryPath).includes("\\")
        || path.posix.normalize(String(input.repositoryPath)) !== input.repositoryPath || seenInputs.has(String(input.repositoryPath))
        || path.resolve(String(input.path)) !== path.join(context.worktreePath, ...String(input.repositoryPath).split("/"))
        || !isSha(input.sha256, 64) || !(isSha(input.gitBlobOid, 40) || isSha(input.gitBlobOid, 64)) || !["100644", "100755"].includes(String(input.gitMode))
        || !Number.isInteger(input.dev) || !Number.isInteger(input.ino) || !Number.isInteger(input.size) || Number(input.size) < 0) {
        throw new AutopilotStateError("INVALID_STATE", "delivery-verify Git/worktree input inventory invalid");
      }
      seenInputs.add(String(input.repositoryPath));
    }
    if (canonicalEvidenceDigest(storedInventory) !== storedPlan.inventoryDigest) throw new AutopilotStateError("INVALID_STATE", "delivery-verify input inventory digest invalid");
    const metadata = verifyReceipt.metadataSnapshot as unknown[]; const seenMetadata = new Set<string>();
    for (const entry of metadata) {
      if (!isRecord(entry) || !exactKeys(entry, ["path", "sha256", "bytes"]) || !nonempty(entry.path, 4096) || path.isAbsolute(entry.path)
        || !String(entry.path).startsWith(".pi-subagents/") || String(entry.path).includes("\\") || path.posix.normalize(String(entry.path)) !== entry.path
        || seenMetadata.has(String(entry.path)) || !isSha(entry.sha256, 64) || !Number.isInteger(entry.bytes) || Number(entry.bytes) < 0) {
        throw new AutopilotStateError("INVALID_STATE", "delivery-verify metadata entry invalid/duplicate/outside .pi-subagents");
      }
      seenMetadata.add(String(entry.path));
    }
    if (canonicalEvidenceDigest(metadata) !== verifyReceipt.metadataSnapshotDigest) throw new AutopilotStateError("INVALID_STATE", "delivery-verify metadata digest invalid");
    const freshMetadata = snapshotControllerMetadata(context.worktreePath);
    if (canonicalEvidenceJson(freshMetadata) !== canonicalEvidenceJson(metadata)) throw new AutopilotStateError("IDENTITY_DRIFT", "delivery-verify metadata no longer matches current authority");
    const paneKeys = ["apiVersion", "trust", "state", "ownership", "safeToClose", "projectRoot", "bindingPath", "binding", "runtime"];
    const activeKeys = ["paneStatus", "runId", "childRunId", "taskId", "kind", "controllerAttemptId", "commitSha", "artifactDir", "statePath", "error"];
    if (!exactKeys(verifyReceipt.paneFingerprint as Record<string, unknown>, paneKeys) || !exactKeys(verifyReceipt.activeRunFingerprint as Record<string, unknown>, activeKeys)
      || canonicalEvidenceDigest({ pane: verifyReceipt.paneFingerprint, active: verifyReceipt.activeRunFingerprint }) !== verifyReceipt.runtimeFingerprintDigest) {
      throw new AutopilotStateError("INVALID_STATE", "delivery-verify runtime fingerprint shape/digest invalid");
    }
    const configPath = path.resolve(String(verifyReceipt.configPath));
    let configRead: ReturnType<typeof readStableNoFollow>;
    try { configRead = readStableNoFollow(configPath, "delivery verify config", context.runtimeRoot); }
    catch (error) { throw new AutopilotStateError("IDENTITY_DRIFT", `delivery-verify config authority unreadable:${(error as Error).message}`); }
    let configValue: any;
    try { configValue = JSON.parse(configRead.bytes.toString("utf8")); } catch { throw new AutopilotStateError("INVALID_STATE", "delivery-verify config JSON invalid"); }
    if (configPath !== path.join(context.runtimeRoot, "config.json") || configRead.sha256 !== verifyReceipt.configSha256
      || configRead.bytes.length !== verifyReceipt.configBytes || configRead.dev !== verifyReceipt.configDev || configRead.ino !== verifyReceipt.configIno
      || configValue?.revision !== verifyReceipt.configRevision || configValue?.verifyCommandDigest !== verifyReceipt.verifyCommandDigest
      || configValue?.verifyCommand !== verifyReceipt.command) {
      throw new AutopilotStateError("IDENTITY_DRIFT", "delivery-verify config authority drift");
    }
    const diffBytes = readHashedFile(path.resolve(verifyReceipt.diffPath), verifyReceipt.diffSha256, "delivery cumulative diff");
    readHashedFile(path.resolve(verifyReceipt.splitPath), verifyReceipt.splitSha256, "delivery split manifest");
    readHashedFile(path.resolve(verifyReceipt.deliveryManifestPath), verifyReceipt.deliveryManifestSha256, "delivery manifest receipt binding");
    readHashedFile(path.resolve(verifyReceipt.deliveryBindingPath), verifyReceipt.deliveryBindingSha256, "delivery binding receipt binding");
    readHashedFile(path.resolve(verifyReceipt.prdPath), verifyReceipt.prdSha256, "delivery PRD receipt binding");
    if (diffBytes.length !== verifyReceipt.diffBytes
      || Buffer.byteLength(String(verifyReceipt.stdout), "utf8") > Number(verifyReceipt.stdoutBytes)
      || Buffer.byteLength(String(verifyReceipt.stderr), "utf8") > Number(verifyReceipt.stderrBytes)
      || (verifyReceipt.stdoutTruncated === false && Buffer.byteLength(String(verifyReceipt.stdout), "utf8") !== verifyReceipt.stdoutBytes)
      || (verifyReceipt.stderrTruncated === false && Buffer.byteLength(String(verifyReceipt.stderr), "utf8") !== verifyReceipt.stderrBytes)) throw new AutopilotStateError("INVALID_STATE", "delivery-verify byte/truncation invariants invalid");
    if (expectedState && (verifyReceipt.ownerToken !== expectedState.ownerToken
      || verifyReceipt.controllerAttemptId !== expectedState.attempt?.runToAttentionId || verifyReceipt.deliveryManifestPath !== expectedState.deliveryManifestPath
      || verifyReceipt.deliveryManifestSha256 !== expectedState.deliveryManifestSha256
      || verifyReceipt.deliveryBindingSha256 !== expectedState.deliveryBindingSha256 || verifyReceipt.prdPath !== expectedState.prdPath
      || verifyReceipt.prdSha256 !== expectedState.prdSha256 || verifyReceipt.baselineHead !== expectedState.planningBaseline
      || verifyReceipt.splitPath !== (readDeliveryManifestSnapshot(expectedState.deliveryManifestPath!)?.manifest.splitManifestPath)
      || verifyReceipt.splitSha256 !== (readDeliveryManifestSnapshot(expectedState.deliveryManifestPath!)?.manifest.splitSha256)
      || verifyReceipt.reviewedHead !== gitHead(context.worktreePath) || verifyReceipt.branchPostHead !== gitHead(context.worktreePath)
      || verifyReceipt.mainPostHead !== gitHead(context.repositoryRoot))) {
      throw new AutopilotStateError("INVALID_STATE", "delivery-verify receipt v2 state authority binding 无效");
    }
    reviewedHead = verifyReceipt.reviewedHead;
  }
  const reviewReceipt = receipts.get("review")!;
  if (reviewReceipt.schemaVersion === 1) {
    const reviewKeys = ["schemaVersion", "kind", "runId", "verifyRunId", "verdict", "epicId", "reviewedHead"] as const;
    if (!exactKeys(reviewReceipt, reviewKeys) || reviewReceipt.kind !== "final-review"
      || reviewReceipt.runId !== review.runId || reviewReceipt.verifyRunId !== verify.runId || reviewReceipt.verdict !== "pass"
      || reviewReceipt.epicId !== context.epicId || reviewReceipt.reviewedHead !== reviewedHead) {
      throw new AutopilotStateError("INVALID_STATE", "final-review receipt v1 identity/verdict/HEAD 无效");
    }
  } else {
    const reviewKeys = ["schemaVersion", "kind", "runId", "verifyRunId", "verdict", "epicId", "reviewedHead", "requestId", "ownerRunId", "nodeId", "childRunId", "agent", "model", "effort", "usage",
      "baseLaunchContractDigest", "basePreflightProjectionDigest", "actualLaunchContractDigest", "launchContractPath", "launchContractSha256", "runtimeBoundary", "requestSha256", "requestProjectionDigest", "requestSchemaDigest", "responsePath", "responseSha256",
      "verifySha256", "prdSha256", "diffSha256", "stateRevision", "transientRetryCount", "acceptanceChecks", "issues", "summary", "createdAt"] as const;
    if (!exactKeys(reviewReceipt, reviewKeys) || reviewReceipt.schemaVersion !== 2 || reviewReceipt.kind !== "final-review"
      || reviewReceipt.runId !== review.runId || reviewReceipt.verifyRunId !== verify.runId || reviewReceipt.verdict !== "pass"
      || reviewReceipt.epicId !== context.epicId || reviewReceipt.reviewedHead !== reviewedHead || reviewReceipt.requestId !== review.runId
      || reviewReceipt.ownerRunId !== verifyReceipt.controllerAttemptId || reviewReceipt.nodeId !== `final-review:${context.epicId}:${reviewReceipt.runId}`
      || !nonempty(reviewReceipt.childRunId, 256) || reviewReceipt.agent !== "pi-workflow.final-reviewer" || !nonempty(reviewReceipt.model, 256) || !nonempty(reviewReceipt.effort, 32)
      || !isRecord(reviewReceipt.usage) || Object.values(reviewReceipt.usage).some((item) => typeof item !== "number" || !Number.isFinite(item))
      || !isSha(reviewReceipt.baseLaunchContractDigest, 64) || !isSha(reviewReceipt.basePreflightProjectionDigest, 64) || !isSha(reviewReceipt.actualLaunchContractDigest, 64) || reviewReceipt.runtimeBoundary !== "exact-pinned-subagent-prompt-runtime"
      || !nonempty(reviewReceipt.launchContractPath) || !isSha(reviewReceipt.launchContractSha256, 64)
      || !isSha(reviewReceipt.requestSha256, 64) || !isSha(reviewReceipt.requestProjectionDigest, 64) || !isSha(reviewReceipt.requestSchemaDigest, 64)
      || !nonempty(reviewReceipt.responsePath) || !isSha(reviewReceipt.responseSha256, 64)
      || !Number.isInteger(reviewReceipt.stateRevision) || !Number.isInteger(reviewReceipt.transientRetryCount) || Number(reviewReceipt.transientRetryCount) < 0 || Number(reviewReceipt.transientRetryCount) > 2
      || reviewReceipt.verifySha256 !== verify.sha256
      || reviewReceipt.prdSha256 !== verifyReceipt.prdSha256 || !isSha(reviewReceipt.diffSha256, 64) || reviewReceipt.diffSha256 !== verifyReceipt.diffSha256
      || !Array.isArray(reviewReceipt.acceptanceChecks) || reviewReceipt.acceptanceChecks.length < 1 || !Array.isArray(reviewReceipt.issues)
      || reviewReceipt.issues.some((issue) => isRecord(issue) && ["blocker", "major"].includes(String(issue.severity)))
      || !nonempty(reviewReceipt.summary, 8192) || !isTimestamp(reviewReceipt.createdAt)) {
      throw new AutopilotStateError("INVALID_STATE", "final-review receipt v2 identity/verdict/evidence 无效");
    }
    const requestSha = reviewReceipt.requestSha256 as string; const launchPath = reviewReceipt.launchContractPath as string; const launchSha = reviewReceipt.launchContractSha256 as string;
    const responsePath = path.resolve(reviewReceipt.responsePath as string);
    if (path.dirname(responsePath) !== path.dirname(review.path!) || responsePath !== path.join(path.dirname(review.path!), "response.json")) throw new AutopilotStateError("INVALID_STATE", "final-review response path invalid");
    const request = parseStrictReceipt(readHashedFile(path.join(path.dirname(review.path!), "request.json"), requestSha, "final-review request"), "final-review request");
    const response = parseStrictReceipt(readHashedFile(responsePath, reviewReceipt.responseSha256 as string, "final-review response"), "final-review response");
    const launch = parseStrictReceipt(readHashedFile(path.resolve(launchPath), launchSha, "final-review launch contract"), "final-review launch contract");
    if (canonicalEvidenceDigest(request) !== reviewReceipt.requestProjectionDigest || canonicalEvidenceDigest(request.result && isRecord(request.result) ? request.result.schema : undefined) !== reviewReceipt.requestSchemaDigest
      || response.requestId !== reviewReceipt.requestId || response.ownerRunId !== reviewReceipt.ownerRunId || response.nodeId !== reviewReceipt.nodeId
      || response.runId !== reviewReceipt.childRunId || response.agent !== reviewReceipt.agent || response.model !== `${reviewReceipt.model}:${reviewReceipt.effort}`
      || response.thinking !== reviewReceipt.effort || response.launchContractDigest !== reviewReceipt.actualLaunchContractDigest || response.status !== "completed"
      || !isRecord(response.result) || response.result.kind !== "structured" || canonicalEvidenceJson(response.result.value) !== canonicalEvidenceJson({ runId: verify.runId, verdict: reviewReceipt.verdict, acceptanceChecks: reviewReceipt.acceptanceChecks, issues: reviewReceipt.issues, summary: reviewReceipt.summary })) {
      throw new AutopilotStateError("INVALID_STATE", "final-review raw response/request projection binding invalid");
    }
    if (request.requestId !== reviewReceipt.requestId || request.ownerRunId !== verifyReceipt.controllerAttemptId || request.nodeId !== `final-review:${context.epicId}:${reviewReceipt.runId}`
      || request.agent !== reviewReceipt.agent || request.context !== "fresh" || request.cwd !== context.worktreePath || request.model !== reviewReceipt.model || request.thinking !== reviewReceipt.effort
      || request.artifacts !== false || request.mission !== false || !isRecord(request.result) || request.result.kind !== "structured"
      || launch.schemaVersion !== 2 || launch.kind !== "final-reviewer-launch-contract" || launch.baseLaunchContractDigest !== reviewReceipt.baseLaunchContractDigest
      || launch.publicRecomputedLaunchContractDigest !== reviewReceipt.actualLaunchContractDigest
      || launch.baseLaunchContractDigest !== reviewReceipt.actualLaunchContractDigest
      || launch.basePreflightProjectionDigest !== reviewReceipt.basePreflightProjectionDigest || !isRecord(launch.basePreflightProjection)
      || !isRecord(launch.resolvedContractProjection) || !isSha(launch.resolvedContractProjectionDigest, 64)
      || finalReviewerBaseProjectionDigest(launch.basePreflightProjection as unknown as FinalReviewerBaseProjection) !== reviewReceipt.basePreflightProjectionDigest
      || finalReviewerBaseProjectionDigest(launch.resolvedContractProjection as unknown as FinalReviewerBaseProjection) !== launch.resolvedContractProjectionDigest
      || canonicalEvidenceJson(launch.resolvedContractProjection) !== canonicalEvidenceJson(launch.basePreflightProjection)
      || launch.actualLaunchContractDigest !== reviewReceipt.actualLaunchContractDigest) {
      throw new AutopilotStateError("INVALID_STATE", "final-review request/launch contract authority invalid");
    }
    const projection = launch.basePreflightProjection as unknown as FinalReviewerBaseProjection;
    if (projection.runId !== request.requestId || projection.agent.source !== "project"
      || projection.agent.filePath !== path.resolve(path.join(path.dirname(new URL(import.meta.url).pathname), "..", "..", ".pi", "agents", "final-reviewer.md"))
      || projection.context !== "fresh" || projection.model !== reviewReceipt.model || projection.thinking !== reviewReceipt.effort
      || projection.mission !== false || projection.roots.cwd !== context.worktreePath || projection.roots.outputPath !== null
      || canonicalEvidenceJson(projection.effectiveTools) !== canonicalEvidenceJson(["find", "grep", "ls", "read", "structured_output"])
      || canonicalEvidenceJson(projection.internalTools) !== canonicalEvidenceJson(["structured_output"])
      || projection.configuredExtensions.length !== 0 || projection.toolExtensionPaths.length !== 0 || projection.effectiveMcpTools.length !== 0
      || projection.disableAmbientExtensions !== true || projection.capabilityAudit.extensionsDenied !== true
      || canonicalEvidenceJson(projection.capabilityCeiling.allowedTools) !== canonicalEvidenceJson(["find", "grep", "ls", "read"])
      || canonicalEvidenceJson(projection.capabilityCeiling.allowedAgents) !== canonicalEvidenceJson(["pi-workflow.final-reviewer"])
      || projection.capabilityCeiling.denyExtensions !== true || !projection.capabilityCeiling.sources.includes("pi-workflow-final-reviewer")
      || canonicalEvidenceJson(projection.outputSchema) !== canonicalEvidenceJson(request.result.schema)) {
      throw new AutopilotStateError("INVALID_STATE", "final-review public base preflight projection invalid");
    }
    if (expectedState) {
      const candidateRevision = expectedState.revision;
      const reviewRevision = Number(reviewReceipt.stateRevision);
      const reviewRetryCount = Number(reviewReceipt.transientRetryCount);
      const verifyRevision = Number(verifyReceipt.stateRevision);
      const verifyRetryCount = Number(verifyReceipt.initialTransientRetryCount);
      const retryDelta = reviewRetryCount - verifyRetryCount;
      if (!expectedState.attempt || verifyRetryCount > reviewRetryCount || retryDelta < 0 || retryDelta > 2
        || reviewRevision !== verifyRevision + retryDelta
        || candidateRevision !== reviewRevision + 1
        || expectedState.attempt.transientRetryCount !== reviewRetryCount) {
        throw new AutopilotStateError("INVALID_STATE", "final-review retry/revision progression invalid");
      }
    }
    const criteria = extractAcceptanceCriteriaForState(readHashedFile(path.resolve(verifyReceipt.prdPath as string), verifyReceipt.prdSha256 as string, "final review PRD").toString("utf8"));
    const checks = reviewReceipt.acceptanceChecks as unknown[]; const seen = new Set<string>();
    for (const check of checks) {
      if (!isRecord(check) || !exactKeys(check, ["criterion", "status", "evidence"]) || typeof check.criterion !== "string" || !criteria.includes(check.criterion)
        || seen.has(check.criterion) || check.status !== "pass" || !nonempty(check.evidence, 8192)) throw new AutopilotStateError("INVALID_STATE", "final-review acceptance checks invalid");
      seen.add(check.criterion);
    }
    if (checks.length !== criteria.length || criteria.some((criterion) => !seen.has(criterion)) || reviewReceipt.issues.some((issue) => !strictReviewIssue(issue))) throw new AutopilotStateError("INVALID_STATE", "final-review exact acceptance/issue coverage invalid");
  }
  return { verify, review };
}

function phaseIdentity(value: Record<string, unknown>): AutopilotSuspendedPhase | "complete-awaiting-close" {
  return value.phase === "awaiting-human" ? value.suspendedPhase as AutopilotSuspendedPhase : value.phase as AutopilotSuspendedPhase | "complete-awaiting-close";
}

export function validateAutopilotState(value: unknown, context: AutopilotContext): AutopilotState {
  if (!isRecord(value) || Object.keys(value).some((key) => !STATE_KEYS.has(key))) throw new AutopilotStateError("INVALID_STATE", "autopilot state 必须是 strict object");
  if (value.schemaVersion !== AUTOPILOT_SCHEMA_VERSION || !Number.isInteger(value.revision) || Number(value.revision) < 1
    || typeof value.ownerToken !== "string" || !/^[0-9a-f-]{36}$/.test(value.ownerToken)
    || !PHASES.has(value.phase as AutopilotPhase)) throw new AutopilotStateError("INVALID_STATE", "autopilot schema/revision/owner/phase 无效");
  for (const [field, expected] of [["repositoryRoot", context.repositoryRoot], ["epicId", context.epicId], ["branch", context.branch], ["worktreePath", context.worktreePath]] as const) {
    if (value[field] !== expected) throw new AutopilotStateError("FOREIGN_STATE", `autopilot ${field} identity drift`, { expected, actual: value[field] });
  }
  if (!nonempty(value.prdPath) || !path.isAbsolute(value.prdPath) || !pathWithin(value.prdPath, context.repositoryRoot)
    || path.resolve(value.prdPath) !== value.prdPath || !isSha(value.prdSha256, 64) || !isSha(value.planningBaseline, 40)) {
    throw new AutopilotStateError("INVALID_STATE", "PRD path/hash 或 planning baseline 无效");
  }
  assertFileHash(value.prdPath, value.prdSha256, "PRD");

  const deliveryFields = [value.deliveryManifestPath, value.deliveryManifestSha256, value.deliveryBindingSha256];
  const hasDelivery = deliveryFields.some((item) => item !== undefined);
  if (hasDelivery && deliveryFields.some((item) => item === undefined)) throw new AutopilotStateError("INVALID_STATE", "delivery identity 必须完整绑定 manifest/path/binding hash");
  if (hasDelivery) {
    if (!nonempty(value.deliveryManifestPath) || path.resolve(value.deliveryManifestPath) !== path.join(context.runtimeRoot, "delivery.json")
      || !isSha(value.deliveryManifestSha256, 64) || !isSha(value.deliveryBindingSha256, 64)) {
      throw new AutopilotStateError("INVALID_STATE", "delivery manifest/binding identity 无效");
    }
    assertFileHash(value.deliveryManifestPath, value.deliveryManifestSha256, "delivery manifest");
    assertFileHash(path.join(context.runtimeRoot, DELIVERY_BINDING_FILE), value.deliveryBindingSha256, "delivery binding");
  }

  let attempt: AutopilotAttempt | undefined;
  if (value.attempt !== undefined) {
    const a = value.attempt;
    if (!isRecord(a) || Object.keys(a).some((key) => !["runToAttentionId", "previousControllerAttemptId", "controllerAttempt", "currentTaskId", "devAttempt", "reviewAttempt", "repairCount", "transientRetryCount", "issueFingerprint", "consecutiveFingerprint", "consecutiveCount"].includes(key))
      || !nonempty(a.runToAttentionId, 256) || (a.previousControllerAttemptId !== undefined && (!nonempty(a.previousControllerAttemptId, 256) || a.previousControllerAttemptId === a.runToAttentionId)) || !Number.isInteger(a.controllerAttempt) || Number(a.controllerAttempt) < 1
      || !Number.isInteger(a.devAttempt) || Number(a.devAttempt) < 0 || !Number.isInteger(a.reviewAttempt) || Number(a.reviewAttempt) < 0
      || !Number.isInteger(a.repairCount) || Number(a.repairCount) < 0 || Number(a.repairCount) > 3
      || !Number.isInteger(a.transientRetryCount) || Number(a.transientRetryCount) < 0 || Number(a.transientRetryCount) > 2
      || (a.currentTaskId !== undefined && !nonempty(a.currentTaskId, 256))
      || (a.issueFingerprint !== undefined && !isSha(a.issueFingerprint, 64))
      || (a.consecutiveFingerprint !== undefined && !isSha(a.consecutiveFingerprint, 64))
      || (a.consecutiveCount !== undefined && (!Number.isInteger(a.consecutiveCount) || Number(a.consecutiveCount) < 1 || Number(a.consecutiveCount) > 50))
      || ((a.consecutiveFingerprint === undefined) !== (a.consecutiveCount === undefined))
      || (a.issueFingerprint !== undefined && (a.consecutiveFingerprint === undefined || a.issueFingerprint !== a.consecutiveFingerprint))
      || (a.issueFingerprint === undefined && a.consecutiveFingerprint !== undefined)) {
      throw new AutopilotStateError("INVALID_STATE", "attempt/budget shape 无效");
    }
    attempt = a as unknown as AutopilotAttempt;
  }

  let control: AutopilotControl | undefined;
  if (value.control !== undefined) {
    const c = value.control;
    if (!isRecord(c) || Object.keys(c).some((key) => !["request", "requestedAt", "reason"].includes(key)) || !["pause", "stop"].includes(c.request as string) || !isTimestamp(c.requestedAt) || !nonempty(c.reason)) throw new AutopilotStateError("INVALID_STATE", "control request shape 无效");
    control = c as unknown as AutopilotControl;
  }
  if (control && !["running", "awaiting-human"].includes(value.phase as string)) throw new AutopilotStateError("INVALID_STATE", "control request 只允许存在于 running/awaiting-human");

  let attention: AutopilotAttention | undefined;
  if (value.attention !== undefined) {
    const a = value.attention;
    if (!isRecord(a) || Object.keys(a).some((key) => !["category", "reason", "evidence"].includes(key)) || !ATTENTION_CATEGORIES.has(a.category as AutopilotAttentionCategory) || !nonempty(a.reason) || !Array.isArray(a.evidence)) throw new AutopilotStateError("INVALID_STATE", "attention shape 无效");
    attention = { category: a.category as AutopilotAttentionCategory, reason: a.reason, evidence: a.evidence.map((item, index) => validateEvidence(item, `attention.evidence[${index}]`)) };
  }
  if (value.phase === "awaiting-human") {
    if (!attention || !SUSPENDED_PHASES.has(value.suspendedPhase as AutopilotSuspendedPhase)) throw new AutopilotStateError("INVALID_STATE", "awaiting-human 必须携带 attention 与 suspendedPhase");
  } else if (attention || value.suspendedPhase !== undefined) {
    throw new AutopilotStateError("INVALID_STATE", "attention/suspendedPhase 只允许存在于 awaiting-human");
  }
  if (control && attention && ((control.request === "pause" && attention.category !== "pause-requested") || (control.request === "stop" && attention.category !== "stop-requested"))) throw new AutopilotStateError("INVALID_STATE", "control 与 attention category 不一致");

  const effectivePhase = phaseIdentity(value);
  if (effectivePhase === "planning-awaiting-split") {
    if (hasDelivery || attempt) throw new AutopilotStateError("INVALID_STATE", "planning phase 不得保留 delivery/attempt identity");
  } else if (effectivePhase === "prepared-awaiting-go") {
    if (!hasDelivery || attempt) throw new AutopilotStateError("INVALID_STATE", "prepared phase 必须仅绑定 delivery identity");
  } else {
    if (!hasDelivery || !attempt) throw new AutopilotStateError("INVALID_STATE", `${effectivePhase} 必须绑定 delivery 与 attempt identity`);
  }

  let finalEvidence: AutopilotFinalEvidence | undefined;
  if (value.finalEvidence !== undefined) finalEvidence = validateFinalEvidence(value.finalEvidence, context, value as unknown as AutopilotState);
  if (value.phase === "complete-awaiting-close") {
    if (!finalEvidence || control || attention) throw new AutopilotStateError("INVALID_STATE", "complete state 必须有强绑定 verify/review evidence 且无 control/attention");
  } else if (finalEvidence) {
    throw new AutopilotStateError("INVALID_STATE", "finalEvidence 只允许存在于 complete-awaiting-close");
  }
  if (!isTimestamp(value.createdAt) || !isTimestamp(value.updatedAt)) throw new AutopilotStateError("INVALID_STATE", "timestamps 无效");
  return value as unknown as AutopilotState;
}

export async function validateFinalEvidenceForPublication(
  state: AutopilotState,
  context: AutopilotContext,
  deps: {
    paneStatus(): Promise<unknown>;
    inspectRun(): any;
    validateReviewerPreflight?: (input: any, ctx: any, expected: { agentFile: string; cwd: string; model: string; effort: string; trustedRuntimeExtensions?: string[] }) => Promise<any>;
  },
): Promise<void> {
  const validated = (() => {
    try { assertDefaultGitIndexFlags(context.worktreePath); return validateAutopilotState(state, context); }
    catch (error) { if (error instanceof AutopilotStateError) throw error; throw new AutopilotStateError("IDENTITY_DRIFT", `repository index flag inspection failed:${(error as Error).message}`); }
  })();
  if (validated.phase !== "complete-awaiting-close" || !validated.finalEvidence?.verify?.path || !validated.finalEvidence.review?.path) throw new AutopilotStateError("INVALID_STATE", "publication requires exact complete final evidence");
  const verify = parseStrictReceipt(readHashedFile(validated.finalEvidence.verify.path, validated.finalEvidence.verify.sha256!, "publication verify"), "publication verify");
  const freshPlan = resolveVerifyPlan(context.worktreePath, parseVerifyCommand(String(verify.command)), String(verify.reviewedHead));
  if (canonicalEvidenceJson(freshPlan) !== canonicalEvidenceJson(verify.verifyPlan) || freshPlan.digest !== verify.verifyPlanDigest) {
    throw new AutopilotStateError("IDENTITY_DRIFT", "fresh verify executable/config/input inventory reconstruction drift");
  }
  const expected = { pane: verify.paneFingerprint, active: verify.activeRunFingerprint, digest: verify.runtimeFingerprintDigest };
  const fresh = captureDeliveryRuntimeAuthority(await deps.paneStatus(), context, deps.inspectRun());
  if (canonicalEvidenceJson(fresh) !== canonicalEvidenceJson(expected)) throw new AutopilotStateError("IDENTITY_DRIFT", "fresh public pane/active publication authority drift");
  const review = parseStrictReceipt(readHashedFile(validated.finalEvidence.review.path, validated.finalEvidence.review.sha256!, "publication review"), "publication review");
  const requestPath = path.join(path.dirname(validated.finalEvidence.review.path), "request.json");
  const request = parseStrictReceipt(readHashedFile(requestPath, String(review.requestSha256), "publication request"), "publication request");
  const launch = parseStrictReceipt(readHashedFile(String(review.launchContractPath), String(review.launchContractSha256), "publication launch"), "publication launch");
  const projection = launch.resolvedContractProjection as FinalReviewerBaseProjection;
  const result = deps.validateReviewerPreflight
    ? await deps.validateReviewerPreflight(request, { sessionManager: { getSessionId: () => undefined } }, {
      agentFile: projection.agent.filePath, cwd: context.worktreePath, model: String(review.model), effort: String(review.effort), trustedRuntimeExtensions: projection.runtimeExtensions,
    })
    : await validatePersistedFinalReviewerPublicPreflight(request, {
      agentFile: projection.agent.filePath, cwd: context.worktreePath, model: String(review.model), effort: String(review.effort), trustedRuntimeExtensions: projection.runtimeExtensions,
    }, projection);
  if (!result.ok || result.baseLaunchContractDigest !== review.actualLaunchContractDigest) throw new AutopilotStateError("IDENTITY_DRIFT", `fresh public launch publication recomputation failed:${result.ok ? "digest drift" : result.error}`);
}

function assertContext(context: AutopilotContext): void {
  const resolved = resolveAutopilotContext(context.repositoryRoot, context.epicId, { worktreeRoot: context.worktreeBase });
  for (const key of ["repositoryRoot", "epicId", "branch", "worktreeBase", "worktreePath", "runtimeRoot", "statePath", "lockPath"] as const) {
    if (resolved[key] !== context[key] && !(key === "lockPath" && path.dirname(context[key]) === context.runtimeRoot && path.basename(context[key]) === "controller-run.lock")) throw new AutopilotStateError("FOREIGN_CONTEXT", `autopilot context drift:${key}`);
  }
  if (canonicalFuture(context.runtimeRoot) !== path.resolve(context.runtimeRoot) || pathWithin(context.runtimeRoot, context.repositoryRoot)) throw new AutopilotStateError("NON_EXTERNAL_RUNTIME", "autopilot runtime layout 无效");
}
function ensureRuntime(context: AutopilotContext): void {
  mkdirNoFollow(context.runtimeRoot);
  assertCanonicalDirectory(path.dirname(context.runtimeRoot), "runtime parent");
  assertCanonicalDirectory(context.runtimeRoot, "runtime root");
  assertContext(context);
}

export function assertCurrentDeliveryBranch(state: AutopilotState, context: AutopilotContext): { branchRef: string; branchHead: string; worktreeHead: string; mainHead: string } {
  const run = (cwd: string, args: string[]): string => {
    const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    if (result.status !== 0) throw new AutopilotStateError("DELIVERY_IDENTITY_DRIFT", `git ${args[0]} failed:${result.stderr.trim()}`);
    return result.stdout.trim();
  };
  const branchRef = run(context.worktreePath, ["symbolic-ref", "-q", "HEAD"]); const expected = `refs/heads/${state.branch}`;
  const worktreeHead = run(context.worktreePath, ["rev-parse", "HEAD"]); const branchHead = run(context.repositoryRoot, ["rev-parse", "--verify", expected]); const mainHead = run(context.repositoryRoot, ["rev-parse", "HEAD"]);
  if (branchRef !== expected || branchHead !== worktreeHead || !isSha(branchHead, 40) || !isSha(mainHead, 40)) throw new AutopilotStateError("DELIVERY_IDENTITY_DRIFT", "delivery symbolic branch/ref/HEAD drift");
  return { branchRef, branchHead, worktreeHead, mainHead };
}

function defaultDeliveryIdentityInspection(state: AutopilotState, context: AutopilotContext): DeliveryIdentityInspection {
  if (!state.deliveryManifestPath || !state.deliveryManifestSha256 || !state.deliveryBindingSha256) {
    throw new AutopilotStateError("DELIVERY_IDENTITY_REQUIRED", "authoritative delivery inspection requires complete stored identity");
  }
  const snapshot = readDeliveryManifestSnapshot(state.deliveryManifestPath);
  if (!snapshot) throw new AutopilotStateError("DELIVERY_IDENTITY_REQUIRED", "delivery manifest 不存在");
  const receipt = readDeliveryBinding(path.join(context.runtimeRoot, DELIVERY_BINDING_FILE));
  if (!receipt) throw new AutopilotStateError("DELIVERY_IDENTITY_REQUIRED", "delivery binding 不存在");
  const manifest = snapshot.manifest;
  const bindingSha256 = sha256Bytes(readCanonicalRegularFile(path.join(context.runtimeRoot, DELIVERY_BINDING_FILE), "delivery binding"));
  if (snapshot.sha256 !== state.deliveryManifestSha256 || bindingSha256 !== state.deliveryBindingSha256 || receipt.manifestSha256 !== snapshot.sha256
    || manifest.status !== "complete" || manifest.schemaVersion !== 1 || receipt.schemaVersion !== 1
    || manifest.repositoryRoot !== state.repositoryRoot || receipt.repositoryRoot !== state.repositoryRoot
    || manifest.epicId !== state.epicId || receipt.epicId !== state.epicId
    || manifest.branch !== state.branch || receipt.branch !== state.branch
    || path.resolve(manifest.worktreePath) !== path.resolve(state.worktreePath) || path.resolve(receipt.worktreePath) !== path.resolve(state.worktreePath)
    || path.resolve(manifest.prdPath) !== path.resolve(state.prdPath) || manifest.prdSha256 !== state.prdSha256
    || manifest.baselineHead !== state.planningBaseline || receipt.baselineHead !== state.planningBaseline) {
    throw new AutopilotStateError("DELIVERY_IDENTITY_DRIFT", "delivery manifest/binding identity 与 autopilot state 不匹配");
  }
  const layout = resolveEpicWorktreeLayout(context.repositoryRoot, context.epicId, { worktreeRoot: context.worktreeBase });
  const children = bd.children(context.repositoryRoot, context.epicId);
  const dependencyEdges = bd.dependencyEdges(context.repositoryRoot, snapshot.manifest.tasks.map((task) => task.id));
  const authority = assertCurrentDeliveryBranch(state, context);
  const worktreeHead = authority.worktreeHead;
  if (!worktreeHead || !/^[0-9a-f]{40}$/.test(worktreeHead)) throw new AutopilotStateError("DELIVERY_IDENTITY_DRIFT", "delivery-bound worktree HEAD missing");
  const graphInspection = validateDeliveryBinding({
    manifest: snapshot.manifest, layout, repositoryRoot: context.repositoryRoot, children, dependencyEdges,
    head: authority.mainHead, worktreeHead, receipt, manifestSha256: snapshot.sha256,
  });
  const effectivePhase = state.phase === "awaiting-human" ? state.suspendedPhase : state.phase;
  const worktreeHeadRelation = worktreeHead === state.planningBaseline ? "exact-baseline" : "descendant";
  if (effectivePhase === "prepared-awaiting-go" && worktreeHeadRelation !== "exact-baseline") {
    throw new AutopilotStateError("DELIVERY_IDENTITY_DRIFT", `prepared-awaiting-go requires exact planning baseline HEAD:${worktreeHead}`);
  }
  return {
    status: "passed", manifestSchemaVersion: snapshot.manifest.schemaVersion, bindingSchemaVersion: receipt.schemaVersion,
    manifestStatus: "complete",
    graphStatus: "passed",
    worktreeHead, worktreeHeadRelation,
    manifestSha256: snapshot.sha256,
    bindingSha256,
    bindingManifestSha256: receipt.manifestSha256,
    repositoryRoot: manifest.repositoryRoot, epicId: manifest.epicId, branch: manifest.branch,
    worktreePath: manifest.worktreePath, prdPath: manifest.prdPath, prdSha256: manifest.prdSha256,
    planningBaseline: manifest.baselineHead, graphInspection,
  };
}

function assertDeliveryIdentityInspection(state: AutopilotState, context: AutopilotContext, options: AutopilotAuthorityOptions): void {
  if (!state.deliveryManifestPath) return;
  const inspection = (options.inspectDeliveryIdentity ?? defaultDeliveryIdentityInspection)(state, context);
  if (inspection.status !== "passed" || inspection.manifestSchemaVersion !== 1 || inspection.bindingSchemaVersion !== 1
    || inspection.manifestStatus !== "complete" || inspection.graphStatus !== "passed"
    || inspection.worktreeHeadRelation !== ((state.phase === "prepared-awaiting-go" || (state.phase === "awaiting-human" && state.suspendedPhase === "prepared-awaiting-go")) ? "exact-baseline" : inspection.worktreeHeadRelation)
    || !/^[0-9a-f]{40}$/.test(inspection.worktreeHead) || inspection.manifestSha256 !== state.deliveryManifestSha256
    || inspection.bindingSha256 !== state.deliveryBindingSha256
    || inspection.bindingManifestSha256 !== state.deliveryManifestSha256
    || inspection.repositoryRoot !== state.repositoryRoot || inspection.epicId !== state.epicId
    || inspection.branch !== state.branch || path.resolve(inspection.worktreePath) !== path.resolve(state.worktreePath)
    || path.resolve(inspection.prdPath) !== path.resolve(state.prdPath) || inspection.prdSha256 !== state.prdSha256
    || inspection.planningBaseline !== state.planningBaseline || inspection.graphInspection.manifest.status !== "complete") {
    throw new AutopilotStateError("DELIVERY_IDENTITY_DRIFT", "delivery semantic identity inspection failed", { inspection });
  }
}

function readStateFile(context: AutopilotContext, options: AutopilotAuthorityOptions): AutopilotState | undefined {
  let bytes: Buffer;
  try { bytes = readCanonicalRegularFile(context.statePath, "autopilot state"); }
  catch (error) { if (error instanceof AutopilotStateError && error.code === "MISSING_ARTIFACT") return undefined; throw error; }
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch (error) { throw new AutopilotStateError("INVALID_STATE", `autopilot JSON 无法解析:${(error as Error).message}`); }
  const state = validateAutopilotState(value, context);
  assertDeliveryIdentityInspection(state, context, options);
  return state;
}

export function readAutopilotState(context: AutopilotContext, options: AutopilotAuthorityOptions = {}): AutopilotState | undefined {
  assertContext(context);
  return readStateFile(context, options);
}

function immutableIdentity(state: AutopilotState): string {
  return JSON.stringify({ ownerToken: state.ownerToken, repositoryRoot: state.repositoryRoot, epicId: state.epicId, branch: state.branch, worktreePath: state.worktreePath, prdPath: state.prdPath, prdSha256: state.prdSha256, planningBaseline: state.planningBaseline, createdAt: state.createdAt });
}
function assertIdentityStable(current: AutopilotState, next: AutopilotState): void {
  if (immutableIdentity(current) !== immutableIdentity(next)) throw new AutopilotStateError("IDENTITY_DRIFT", "autopilot immutable identity drift");
  if (current.deliveryManifestPath !== undefined && (current.deliveryManifestPath !== next.deliveryManifestPath
    || current.deliveryManifestSha256 !== next.deliveryManifestSha256 || current.deliveryBindingSha256 !== next.deliveryBindingSha256)) {
    throw new AutopilotStateError("IDENTITY_DRIFT", "autopilot delivery identity drift");
  }
}

export interface FreshResumeAttemptPolicy {
  runToAttentionId: string;
  currentTask: "preserve" | "clear";
  repairCount: "preserve" | "reset";
}

/** Create the only coherent running attempt for an awaiting-human resume. */
export function freshResumedAutopilotAttempt(previous: AutopilotAttempt, policy: FreshResumeAttemptPolicy): AutopilotAttempt {
  if (!nonempty(policy.runToAttentionId, 256) || policy.runToAttentionId === previous.runToAttentionId) {
    throw new AutopilotStateError("INVALID_ATTEMPT", "resume 必须使用新的 runToAttentionId");
  }
  return {
    runToAttentionId: policy.runToAttentionId,
    previousControllerAttemptId: previous.runToAttentionId,
    controllerAttempt: previous.controllerAttempt + 1,
    ...(policy.currentTask === "preserve" && previous.currentTaskId ? { currentTaskId: previous.currentTaskId } : {}),
    devAttempt: 0,
    reviewAttempt: 0,
    repairCount: policy.repairCount === "preserve" ? previous.repairCount : 0,
    transientRetryCount: previous.transientRetryCount,
    ...(policy.currentTask === "preserve" && previous.issueFingerprint && previous.consecutiveFingerprint && previous.consecutiveCount
      ? { issueFingerprint: previous.issueFingerprint, consecutiveFingerprint: previous.consecutiveFingerprint, consecutiveCount: previous.consecutiveCount }
      : {}),
  };
}

function isFreshResumedAttempt(previous: AutopilotAttempt, next: AutopilotAttempt): boolean {
  return next.runToAttentionId !== previous.runToAttentionId
    && next.previousControllerAttemptId === previous.runToAttentionId
    && next.controllerAttempt === previous.controllerAttempt + 1
    && next.devAttempt === 0 && next.reviewAttempt === 0 && next.transientRetryCount === previous.transientRetryCount
    && (next.currentTaskId === previous.currentTaskId || next.currentTaskId === undefined)
    && (next.currentTaskId === previous.currentTaskId
      ? next.issueFingerprint === previous.issueFingerprint
        && next.consecutiveFingerprint === previous.consecutiveFingerprint
        && next.consecutiveCount === previous.consecutiveCount
      : next.issueFingerprint === undefined && next.consecutiveFingerprint === undefined && next.consecutiveCount === undefined)
    && (next.repairCount === previous.repairCount || next.repairCount === 0);
}

export function isLegalAutopilotTransition(from: AutopilotPhase, to: AutopilotPhase): boolean {
  if (from === "complete-awaiting-close") return false;
  if (from === "planning-awaiting-split") return ["planning-awaiting-split", "prepared-awaiting-go", "awaiting-human"].includes(to);
  if (from === "prepared-awaiting-go") return ["prepared-awaiting-go", "running", "awaiting-human"].includes(to);
  if (from === "running") return ["running", "awaiting-human", "complete-awaiting-close"].includes(to);
  return ["planning-awaiting-split", "prepared-awaiting-go", "running", "awaiting-human"].includes(to);
}
function evidencePrefixMatches(previous: AutopilotEvidenceRef[], next: AutopilotEvidenceRef[]): boolean {
  return next.length >= previous.length && previous.every((item, index) => JSON.stringify(item) === JSON.stringify(next[index]));
}

function assertCoherentTransition(current: AutopilotState, next: AutopilotState): void {
  if (current.phase === "running" && next.phase === "running" && current.attempt && next.attempt) {
    if (current.attempt.runToAttentionId !== next.attempt.runToAttentionId
      || current.attempt.previousControllerAttemptId !== next.attempt.previousControllerAttemptId
      || current.attempt.controllerAttempt !== next.attempt.controllerAttempt) {
      throw new AutopilotStateError("ILLEGAL_TRANSITION", "running → running 不得改变 controller attempt identity");
    }
  }
  if (next.phase === "awaiting-human") {
    const expected = current.phase === "awaiting-human" ? current.suspendedPhase : current.phase;
    if (next.suspendedPhase !== expected) throw new AutopilotStateError("ILLEGAL_TRANSITION", `attention suspendedPhase 必须保持 ${expected}`);
    if (current.phase === "awaiting-human" && current.attention && next.attention
      && !evidencePrefixMatches(current.attention.evidence, next.attention.evidence)) {
      throw new AutopilotStateError("ILLEGAL_TRANSITION", "awaiting-human attention evidence 必须 append-only，禁止删除、重排或替换");
    }
    return;
  }
  if (current.phase === "awaiting-human") {
    if (next.phase !== current.suspendedPhase || next.attention !== undefined || next.suspendedPhase !== undefined || next.control !== undefined) {
      throw new AutopilotStateError("ILLEGAL_TRANSITION", `awaiting-human 只能清除 attention/control 并恢复 ${current.suspendedPhase}`);
    }
    if (current.suspendedPhase === "running") {
      if (!current.attempt || !next.attempt || !isFreshResumedAttempt(current.attempt, next.attempt)) {
        throw new AutopilotStateError("ILLEGAL_TRANSITION", "awaiting-human → running 必须创建 fresh controller attempt");
      }
    }
  }
}

interface AutopilotLockRecord {
  schemaVersion: 1;
  pid: number;
  token: string;
  runtimeRoot: string;
  statePath: string;
  lockPath: string;
  createdAt: string;
}
function lockRecord(context: AutopilotContext): AutopilotLockRecord {
  return { schemaVersion: 1, pid: process.pid, token: randomUUID(), runtimeRoot: context.runtimeRoot, statePath: context.statePath, lockPath: context.lockPath, createdAt: new Date().toISOString() };
}
function validLockRecord(value: unknown, context: AutopilotContext): value is AutopilotLockRecord {
  return isRecord(value) && Object.keys(value).length === 7 && Object.keys(value).every((key) => ["schemaVersion", "pid", "token", "runtimeRoot", "statePath", "lockPath", "createdAt"].includes(key))
    && value.schemaVersion === 1 && Number.isInteger(value.pid) && Number(value.pid) > 0
    && typeof value.token === "string" && /^[0-9a-f-]{36}$/.test(value.token) && isTimestamp(value.createdAt)
    && value.runtimeRoot === context.runtimeRoot && value.statePath === context.statePath && value.lockPath === context.lockPath;
}
function processIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    return true;
  }
}
function reclaimDeadLock(context: AutopilotContext): boolean {
  let before: fs.Stats;
  let bytes: Buffer;
  try {
    before = fs.lstatSync(context.lockPath);
    bytes = readCanonicalRegularFile(context.lockPath, "autopilot lock");
  } catch (error) {
    throw new AutopilotStateError("LOCKED", `autopilot lock 无法安全验证:${context.lockPath}`, { cause: (error as Error).message });
  }
  let record: unknown;
  try { record = JSON.parse(bytes.toString("utf8")); }
  catch { throw new AutopilotStateError("LOCKED", `autopilot lock record 无效:${context.lockPath}`); }
  if (!validLockRecord(record, context)) throw new AutopilotStateError("LOCKED", `autopilot lock record/path identity 无效:${context.lockPath}`);
  if (processIsAlive(record.pid)) throw new AutopilotStateError("LOCKED", `autopilot state 由 live pid ${record.pid} 锁定:${context.lockPath}`);
  const after = fs.lstatSync(context.lockPath);
  if (after.dev !== before.dev || after.ino !== before.ino || after.isSymbolicLink()) throw new AutopilotStateError("LOCKED", "autopilot lock identity drift during stale recovery");
  fs.unlinkSync(context.lockPath);
  return true;
}
function removeOwnedLock(context: AutopilotContext, owned: fs.Stats, token: string): void {
  let current: fs.Stats;
  try { current = fs.lstatSync(context.lockPath); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (current.isSymbolicLink() || current.dev !== owned.dev || current.ino !== owned.ino) return;
  let value: unknown;
  try { value = JSON.parse(readCanonicalRegularFile(context.lockPath, "autopilot lock cleanup").toString("utf8")); }
  catch { return; }
  if (!validLockRecord(value, context) || value.token !== token) return;
  const after = fs.lstatSync(context.lockPath);
  if (after.dev === owned.dev && after.ino === owned.ino && !after.isSymbolicLink()) fs.unlinkSync(context.lockPath);
}

export function withAutopilotStateLock<T>(context: AutopilotContext, fn: () => T): T {
  ensureRuntime(context);
  const candidate = path.join(context.runtimeRoot, `.autopilot-lock-${randomUUID()}.tmp`);
  const record = lockRecord(context);
  let fd: number | undefined;
  let acquired = false;
  let owned: fs.Stats | undefined;
  const cleanup = (): void => {
    if (fd !== undefined) { fs.closeSync(fd); fd = undefined; }
    fs.rmSync(candidate, { force: true });
    if (acquired && owned) removeOwnedLock(context, owned, record.token);
  };
  try {
    fd = fs.openSync(candidate, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(record)}\n`);
    fs.fsyncSync(fd);
    for (let attempt = 0; attempt < 2 && !acquired; attempt++) {
      try {
        // Publish only a complete, fsynced ownership record. A crash before this
        // link leaves no lock; a crash after it leaves a valid reclaimable lock.
        fs.linkSync(candidate, context.lockPath);
        owned = fs.fstatSync(fd);
        acquired = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (attempt > 0) throw new AutopilotStateError("LOCKED", `autopilot state 已锁定:${context.lockPath}`);
        reclaimDeadLock(context);
      }
    }
    if (!acquired) throw new AutopilotStateError("LOCKED", `autopilot state 已锁定:${context.lockPath}`);
    fs.unlinkSync(candidate);
    const result = fn();
    if (result && typeof (result as any).then === "function") {
      return (result as any).finally(cleanup) as T;
    }
    cleanup();
    return result;
  } catch (error) {
    cleanup();
    throw error;
  }
}
function fsyncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, fs.constants.O_RDONLY);
    try { fs.fsyncSync(fd); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Some kernels/filesystems explicitly report directory fsync as unsupported.
      if (code !== "EINVAL" && code !== "ENOTSUP" && code !== "EOPNOTSUPP") throw error;
    }
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function withAutopilotControllerLease<T>(context: AutopilotContext, fn: () => T): T {
  return withAutopilotStateLock({ ...context, lockPath: path.join(context.runtimeRoot, "controller-run.lock") }, fn);
}
export function writeAutopilotState(context: AutopilotContext, state: AutopilotState, options: AutopilotAuthorityOptions = {}): void {
  withAutopilotStateLock(context, () => {
    validateAutopilotState(state, context);
    assertDeliveryIdentityInspection(state, context, options);
    const current = readStateFile(context, options);
    if (!current) {
      if (state.revision !== 1) throw new AutopilotStateError("STALE_REVISION", "initial autopilot revision 必须为 1");
      if (state.phase !== "planning-awaiting-split") throw new AutopilotStateError("ILLEGAL_TRANSITION", "initial autopilot state 必须是 planning-awaiting-split");
    } else {
      assertIdentityStable(current, state);
      if (state.revision !== current.revision + 1) throw new AutopilotStateError("STALE_REVISION", "autopilot CAS revision failed", { currentRevision: current.revision, attemptedRevision: state.revision });
      if (!isLegalAutopilotTransition(current.phase, state.phase)) throw new AutopilotStateError("ILLEGAL_TRANSITION", `autopilot phase cannot transition ${current.phase} → ${state.phase}`);
      assertCoherentTransition(current, state);
    }
    ensureRuntime(context);
    const temp = path.join(context.runtimeRoot, `.autopilot-${randomUUID()}.tmp`);
    let fd: number | undefined;
    try {
      fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      fs.writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`);
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = undefined;
      const existing = (() => { try { return fs.lstatSync(context.statePath); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; } })();
      if (existing && (existing.isSymbolicLink() || !existing.isFile())) throw new AutopilotStateError("UNSAFE_STATE_PATH", "拒绝覆盖非 regular autopilot state");
      fs.renameSync(temp, context.statePath);
      fsyncDirectory(context.runtimeRoot);
    } catch (error) {
      if (fd !== undefined) fs.closeSync(fd);
      fs.rmSync(temp, { force: true });
      throw error;
    }
  });
}

export function createAutopilotState(context: AutopilotContext, input: Pick<AutopilotState, "prdPath" | "prdSha256" | "planningBaseline"> & { now?: string }): AutopilotState {
  const now = input.now ?? new Date().toISOString();
  return validateAutopilotState({
    schemaVersion: AUTOPILOT_SCHEMA_VERSION, revision: 1, ownerToken: randomUUID(), phase: "planning-awaiting-split",
    repositoryRoot: context.repositoryRoot, epicId: context.epicId, branch: context.branch, worktreePath: context.worktreePath,
    prdPath: path.resolve(input.prdPath), prdSha256: input.prdSha256, planningBaseline: input.planningBaseline,
    createdAt: now, updatedAt: now,
  }, context);
}

export function nextAutopilotState(state: AutopilotState, patch: Partial<Omit<AutopilotState, "schemaVersion" | "revision" | "ownerToken" | "repositoryRoot" | "epicId" | "branch" | "worktreePath" | "prdPath" | "prdSha256" | "planningBaseline" | "createdAt">>, now = new Date().toISOString()): AutopilotState {
  return { ...state, ...patch, revision: state.revision + 1, updatedAt: now };
}

export type RestartReconciliation =
  | { kind: "not-running"; mayStartFreshController: boolean }
  | { kind: "safe-boundary"; mayStartFreshController: true; requiresNewChild: true }
  | { kind: "awaiting-human"; mayStartFreshController: false; category: "restart-reconciliation"; reason: string };

export type RestartActiveRunEvidence = "absent" | "unknown" | PaneRunStatus;
const SAFE_RESTART_BOUNDARIES = new Set<RestartActiveRunEvidence>(["absent", "completed", "review-failed"]);
export function reconcileAutopilotRestart(state: AutopilotState, evidence: { identityMatches: boolean; activeRun: RestartActiveRunEvidence }): RestartReconciliation {
  if (state.phase !== "running") {
    return { kind: "not-running", mayStartFreshController: state.phase === "planning-awaiting-split" || state.phase === "prepared-awaiting-go" };
  }
  if (!evidence.identityMatches) return { kind: "awaiting-human", mayStartFreshController: false, category: "restart-reconciliation", reason: "durable running state identity drift" };
  if (!SAFE_RESTART_BOUNDARIES.has(evidence.activeRun)) {
    return { kind: "awaiting-human", mayStartFreshController: false, category: "restart-reconciliation", reason: `previous child state is unsafe or unresolved:${evidence.activeRun}` };
  }
  return { kind: "safe-boundary", mayStartFreshController: true, requiresNewChild: true };
}
