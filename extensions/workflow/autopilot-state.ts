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

export interface FinalReviewReceiptV1 {
  schemaVersion: 1;
  kind: "final-review";
  runId: string;
  verifyRunId: string;
  verdict: "pass";
  epicId: string;
  reviewedHead: string;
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

function validateFinalEvidence(value: unknown, context: AutopilotContext): AutopilotFinalEvidence {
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
  const verifyKeys = ["schemaVersion", "kind", "runId", "ok", "epicId", "preHead", "postHead", "reviewedHead"] as const;
  if (!exactKeys(verifyReceipt, verifyKeys) || verifyReceipt.schemaVersion !== 1 || verifyReceipt.kind !== "delivery-verify"
    || verifyReceipt.runId !== verify.runId || verifyReceipt.ok !== true || verifyReceipt.epicId !== context.epicId
    || !isSha(verifyReceipt.reviewedHead, 40) || verifyReceipt.preHead !== verifyReceipt.reviewedHead || verifyReceipt.postHead !== verifyReceipt.reviewedHead) {
    throw new AutopilotStateError("INVALID_STATE", "delivery-verify receipt v1 identity/verdict/HEAD 无效");
  }
  const reviewReceipt = receipts.get("review")!;
  const reviewKeys = ["schemaVersion", "kind", "runId", "verifyRunId", "verdict", "epicId", "reviewedHead"] as const;
  if (!exactKeys(reviewReceipt, reviewKeys) || reviewReceipt.schemaVersion !== 1 || reviewReceipt.kind !== "final-review"
    || reviewReceipt.runId !== review.runId || reviewReceipt.verifyRunId !== verify.runId || reviewReceipt.verdict !== "pass"
    || reviewReceipt.epicId !== context.epicId || reviewReceipt.reviewedHead !== verifyReceipt.reviewedHead) {
    throw new AutopilotStateError("INVALID_STATE", "final-review receipt v1 identity/verdict/HEAD 无效");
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
  if (value.finalEvidence !== undefined) finalEvidence = validateFinalEvidence(value.finalEvidence, context);
  if (value.phase === "complete-awaiting-close") {
    if (!finalEvidence || control || attention) throw new AutopilotStateError("INVALID_STATE", "complete state 必须有强绑定 verify/review evidence 且无 control/attention");
  } else if (finalEvidence) {
    throw new AutopilotStateError("INVALID_STATE", "finalEvidence 只允许存在于 complete-awaiting-close");
  }
  if (!isTimestamp(value.createdAt) || !isTimestamp(value.updatedAt)) throw new AutopilotStateError("INVALID_STATE", "timestamps 无效");
  return value as unknown as AutopilotState;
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
  const worktreeHead = gitHead(context.worktreePath);
  if (!worktreeHead || !/^[0-9a-f]{40}$/.test(worktreeHead)) throw new AutopilotStateError("DELIVERY_IDENTITY_DRIFT", "delivery-bound worktree HEAD missing");
  const graphInspection = validateDeliveryBinding({
    manifest: snapshot.manifest, layout, repositoryRoot: context.repositoryRoot, children, dependencyEdges,
    head: gitHead(context.repositoryRoot), worktreeHead, receipt, manifestSha256: snapshot.sha256,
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
    transientRetryCount: 0,
    ...(policy.currentTask === "preserve" && previous.issueFingerprint && previous.consecutiveFingerprint && previous.consecutiveCount
      ? { issueFingerprint: previous.issueFingerprint, consecutiveFingerprint: previous.consecutiveFingerprint, consecutiveCount: previous.consecutiveCount }
      : {}),
  };
}

function isFreshResumedAttempt(previous: AutopilotAttempt, next: AutopilotAttempt): boolean {
  return next.runToAttentionId !== previous.runToAttentionId
    && next.previousControllerAttemptId === previous.runToAttentionId
    && next.controllerAttempt === previous.controllerAttempt + 1
    && next.devAttempt === 0 && next.reviewAttempt === 0 && next.transientRetryCount === 0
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
