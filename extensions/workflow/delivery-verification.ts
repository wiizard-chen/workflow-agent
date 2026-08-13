import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { EventBus, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import * as bd from "../bd.ts";
import {
  clearFinalReviewerCapabilityCeiling, registerFinalReviewerCapabilityCeiling, validateFinalReviewerBasePreflight,
  type FinalReviewerBasePreflightResult,
} from "./capabilities.ts";
import type { FinalStageInput, FinalStageResult } from "./autopilot-controller.ts";
import {
  readAutopilotState, type AutopilotContext, type AutopilotEvidenceRef, type AutopilotState,
} from "./autopilot-state.ts";
import { delegateForeground, DelegationClientError, type DelegationReceipt, type DelegationRequest, type DelegationUpdate } from "./delegation-client.ts";
import {
  DELIVERY_BINDING_FILE, readDeliveryBinding, readDeliveryManifestSnapshot, validateDeliveryBinding,
} from "./delivery.ts";
import { resolveEpicWorktreeLayout } from "./epic-worktrees.ts";
import { readPaneVerifyConfigSnapshot, samePaneVerifyConfigSnapshot, type PaneVerifyConfigSnapshot } from "./pane-config.ts";
import { inspectPaneTaskRun, type EventBusLike } from "./pane-task-primitives.ts";
import { loadDelegationApi, loadProjectPanesApi, type DelegationPublicApi } from "./project-pane-api.ts";
import { assertFinalReviewerRuntimeBoundary, bundledAgentsDir, workflowAgentConfig } from "./runtime.ts";
import { assertDefaultGitIndexFlags, canonicalVerifyCommand, executeVerifyCommands, parseVerifyCommand, resolveVerifyPlan, type VerifyArgv, type VerifyExecutionResult } from "./verify-command.ts";
import { readStableNoFollow, sha256Bytes, writeExclusiveJsonNoFollow, writeExclusiveNoFollow } from "./safe-artifacts.ts";
import { canonicalEvidenceDigest, canonicalEvidenceJson, captureDeliveryRuntimeAuthority, snapshotControllerMetadata, type DeliveryMetadataEntry, type DeliveryRuntimeAuthority } from "./delivery-authority.ts";
import { decideTransientRetry, type TransientFailureKind } from "./transient-failure.ts";

export const V2_FINAL_REVIEW_CONTRACT_MARKER = "pi-workflow-final-review-v2";
const FINAL_REVIEWER = "pi-workflow.final-reviewer";
const MAX_CAPTURE_BYTES = 16_384;
const MAX_DIFF_BYTES = 16 * 1024 * 1024;
const REVIEW_TIMEOUT_MS = 30 * 60_000;
const TERMINAL_RUNS = new Set(["absent", "completed", "review-failed"]);

type RoleConfig = { model: string; effort: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" };
type GitResult = { status: number; stdout: Buffer; stderr: Buffer; error?: string };

export interface DeliveryFinalVerificationDeps {
  children(repo: string, epicId: string): bd.BdIssue[];
  dependencyEdges(repo: string, ids: string[]): bd.DependencyEdge[];
  readAutopilot(context: AutopilotContext): AutopilotState | undefined;
  paneStatus(context: AutopilotContext): Promise<any>;
  inspectRun(context: AutopilotContext): ReturnType<typeof inspectPaneTaskRun>;
  verifyConfig(context: AutopilotContext): PaneVerifyConfigSnapshot | undefined;
  git(cwd: string, args: string[], options?: { maxBuffer?: number }): GitResult;
  execute(cwd: string, commands: readonly VerifyArgv[], reviewedHead: string, runtimeRoot?: string): Promise<VerifyExecutionResult>;
  loadDelegationApi(): Promise<DelegationPublicApi>;
  delegate(events: EventBusLike, api: DelegationPublicApi, request: DelegationRequest, options: { timeoutMs: number; sessionId?: string }): Promise<DelegationReceipt>;
  roleConfig(agent: string): RoleConfig;
  assertReviewerBoundary(repo: string): void;
  capabilityContext(): ExtensionCommandContext;
  registerCeiling(ctx: ExtensionCommandContext): void;
  clearCeiling(sessionId?: string): number;
  validatePreflight(input: DelegationRequest, ctx: ExtensionCommandContext, expected: { agentFile: string; cwd: string; model: string; effort: string }): Promise<FinalReviewerBasePreflightResult>;
  reserveTransientRetry(input: FinalStageInput): Promise<FinalStageInput> | FinalStageInput;
  id(): string;
  now(): string;
}

interface AcceptanceCheckV2 { criterion: string; status: "pass" | "fail"; evidence: string }
interface ReviewIssueV2 { severity: "blocker" | "major" | "minor"; title: string; description: string; file?: string; line?: number; suggestedFix?: string }
interface FinalReviewResultV2 {
  runId: string;
  verdict: "pass" | "fail";
  acceptanceChecks: AcceptanceCheckV2[];
  issues: ReviewIssueV2[];
  summary: string;
}

function run(command: string, args: string[], cwd: string, maxBuffer = 2 * 1024 * 1024): GitResult {
  const result = spawnSync(command, args, { cwd, encoding: null, stdio: ["ignore", "pipe", "pipe"], maxBuffer });
  return {
    status: result.status ?? 1,
    stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? ""),
    stderr: Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.from(result.stderr ?? ""),
    ...(result.error ? { error: result.error.message } : {}),
  };
}

const defaults: DeliveryFinalVerificationDeps = {
  children: (repo, epicId) => bd.children(repo, epicId),
  dependencyEdges: (repo, ids) => bd.dependencyEdges(repo, ids),
  readAutopilot: (context) => readAutopilotState(context),
  paneStatus: async (context) => (await loadProjectPanesApi()).getProjectPaneStatus({ cwd: context.worktreePath }),
  inspectRun: (context) => inspectPaneTaskRun({
    epicId: context.epicId, branch: context.branch, repositoryRoot: context.repositoryRoot,
    worktreeBase: context.worktreeBase, worktreePath: context.worktreePath, runtimeRoot: context.runtimeRoot,
    runsRoot: path.join(context.runtimeRoot, "runs"), statePath: path.join(context.runtimeRoot, "active.json"), lockPath: path.join(context.runtimeRoot, "active.lock"),
  }),
  verifyConfig: (context) => readPaneVerifyConfigSnapshot({
    epicId: context.epicId, branch: context.branch, repositoryRoot: context.repositoryRoot,
    worktreeBase: context.worktreeBase, worktreePath: context.worktreePath, runtimeRoot: context.runtimeRoot,
    runsRoot: path.join(context.runtimeRoot, "runs"), statePath: path.join(context.runtimeRoot, "active.json"), lockPath: path.join(context.runtimeRoot, "active.lock"),
  }),
  git: (cwd, args, options) => run("git", ["-C", cwd, ...args], cwd, options?.maxBuffer),
  execute: (cwd, commands, reviewedHead, runtimeRoot) => executeVerifyCommands(cwd, commands, reviewedHead, 2 * 1024 * 1024, runtimeRoot),
  loadDelegationApi: () => loadDelegationApi(),
  delegate: (events, api, request, options) => delegateForeground(events as EventBus, api, request, options),
  roleConfig: (agent) => workflowAgentConfig(agent) as RoleConfig,
  assertReviewerBoundary: (repo) => assertFinalReviewerRuntimeBoundary(repo),
  capabilityContext: () => ({ sessionManager: { getSessionId: () => process.env.PI_SUBAGENT_PARENT_SESSION } } as unknown as ExtensionCommandContext),
  registerCeiling: (ctx) => registerFinalReviewerCapabilityCeiling(ctx),
  clearCeiling: (sessionId) => clearFinalReviewerCapabilityCeiling(sessionId),
  validatePreflight: (input, ctx, expected) => validateFinalReviewerBasePreflight(input, ctx, expected),
  reserveTransientRetry: () => { throw new Error("final reviewer retry reservation requires controller authority"); },
  id: () => randomUUID(),
  now: () => new Date().toISOString(),
};

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && Object.keys(value).every((key) => keys.includes(key));
}
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function text(value: Buffer): string { return value.toString("utf8"); }
function bounded(value: Buffer, limit = MAX_CAPTURE_BYTES): { text: string; bytes: number; truncated: boolean } {
  const clipped = value.length > limit ? value.subarray(value.length - limit) : value;
  return { text: clipped.toString("utf8"), bytes: value.length, truncated: value.length > limit };
}
function requireHead(deps: DeliveryFinalVerificationDeps, cwd: string, label: string): string {
  const result = deps.git(cwd, ["rev-parse", "HEAD"]);
  const head = text(result.stdout).trim();
  if (result.status !== 0 || !/^[0-9a-f]{40}$/.test(head)) throw new Error(`${label} HEAD unavailable:${text(result.stderr).trim() || result.error || "unknown"}`);
  return head;
}
interface BranchAuthority { branchRef: string; branchHead: string; worktreeHead: string }
interface CleanSnapshot { metadata: DeliveryMetadataEntry[]; metadataDigest: string }
type RuntimeFingerprint = DeliveryRuntimeAuthority;
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
function canonicalDigest(value: unknown): string { return sha256Bytes(Buffer.from(canonicalJson(value))); }
function branchAuthority(deps: DeliveryFinalVerificationDeps, context: AutopilotContext, label: string): BranchAuthority {
  const symbolic = deps.git(context.worktreePath, ["symbolic-ref", "-q", "HEAD"]);
  const branchRef = text(symbolic.stdout).trim(); const expected = `refs/heads/${context.branch}`;
  if (symbolic.status !== 0 || branchRef !== expected) throw new Error(`${label} symbolic branch drift:expected=${expected},actual=${branchRef || "detached"}`);
  const worktreeHead = requireHead(deps, context.worktreePath, `${label} worktree`);
  const ref = deps.git(context.repositoryRoot, ["rev-parse", "--verify", expected]); const branchHead = text(ref.stdout).trim();
  if (ref.status !== 0 || !/^[0-9a-f]{40}$/.test(branchHead) || branchHead !== worktreeHead) throw new Error(`${label} branch ref/worktree HEAD drift`);
  return { branchRef, branchHead, worktreeHead };
}
function metadataSnapshot(cwd: string): DeliveryMetadataEntry[] { return snapshotControllerMetadata(cwd); }
function captureCleanSnapshot(deps: DeliveryFinalVerificationDeps, cwd: string, label: string): CleanSnapshot {
  assertDefaultGitIndexFlags(cwd);
  const tracked = deps.git(cwd, ["diff", "--name-only", "--", ".pi-subagents"]); const staged = deps.git(cwd, ["diff", "--cached", "--name-only", "--", ".pi-subagents"]);
  const listed = deps.git(cwd, ["ls-files", "--", ".pi-subagents"]);
  if (tracked.status !== 0 || staged.status !== 0 || listed.status !== 0 || text(tracked.stdout).trim() || text(staged.stdout).trim() || text(listed.stdout).trim()) throw new Error(`${label} controller metadata tracked/staged`);
  const status = deps.git(cwd, ["status", "--porcelain=v1", "--untracked-files=all", "--", ".", ":(exclude).pi-subagents", ":(exclude).pi-subagents/**"]);
  if (status.status !== 0 || text(status.stdout).trim()) throw new Error(`${label} worktree/index is dirty:${text(status.stdout).slice(0, 4096)}`);
  const metadata = metadataSnapshot(cwd); return { metadata, metadataDigest: canonicalEvidenceDigest(metadata) };
}
function assertCleanSnapshot(deps: DeliveryFinalVerificationDeps, cwd: string, expected: CleanSnapshot, label: string): void {
  const current = captureCleanSnapshot(deps, cwd, label); if (current.metadataDigest !== expected.metadataDigest || canonicalEvidenceJson(current.metadata) !== canonicalEvidenceJson(expected.metadata)) throw new Error(`${label} controller metadata snapshot drift`);
}
function runtimeFingerprint(status: any, active: ReturnType<typeof inspectPaneTaskRun>, context: AutopilotContext): RuntimeFingerprint {
  return captureDeliveryRuntimeAuthority(status, context, active);
}
async function assertRuntimeFingerprint(deps: DeliveryFinalVerificationDeps, context: AutopilotContext, expected: RuntimeFingerprint, label: string): Promise<void> {
  const actual = runtimeFingerprint(await deps.paneStatus(context), deps.inspectRun(context), context);
  if (actual.digest !== expected.digest || canonicalJson(actual) !== canonicalJson(expected)) throw new Error(`${label} pane/active runtime fingerprint drift`);
}
function assertConfigSnapshot(deps: DeliveryFinalVerificationDeps, context: AutopilotContext, expected: PaneVerifyConfigSnapshot, label: string): void {
  const current = deps.verifyConfig(context);
  if (!current || !samePaneVerifyConfigSnapshot(current, expected)) throw new Error(`${label} saved verify config authority drift`);
}
function assertClean(deps: DeliveryFinalVerificationDeps, cwd: string, label: string): void {
  captureCleanSnapshot(deps, cwd, label);
}
function readBound(file: string, expectedSha: string, label: string): Buffer {
  const read = readStableNoFollow(path.resolve(file), label, path.dirname(path.resolve(file)));
  if (read.sha256 !== expectedSha) throw new Error(`${label} SHA drift:expected=${expectedSha},actual=${read.sha256}`);
  return read.bytes;
}
function ensureEvidenceDir(context: AutopilotContext, category: string, runId: string): string {
  const parent = path.join(context.runtimeRoot, category);
  for (const dir of [context.runtimeRoot, parent]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== path.resolve(dir)) throw new Error(`unsafe evidence directory:${dir}`);
  }
  const dir = path.join(parent, runId);
  fs.mkdirSync(dir, { mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== path.resolve(dir)) throw new Error(`unsafe evidence attempt directory:${dir}`);
  return dir;
}
function assertOwnedIdlePane(status: any, context: AutopilotContext): void {
  const data = status?.data;
  const ids = [data?.binding?.paneId, data?.runtime?.paneId].filter(Boolean);
  if (!status?.ok || data?.state !== "open" || data?.ownership !== "verified" || data?.projectRoot !== context.worktreePath
    || data?.binding?.projectRoot !== context.worktreePath || ids.length !== 2 || new Set(ids).size !== 1 || data?.runtime?.agentStatus !== "idle") {
    throw new Error("delivery final verification requires the verified owned open idle epic pane");
  }
}
function assertActiveRun(active: ReturnType<typeof inspectPaneTaskRun>, state: AutopilotState, taskIds: Set<string>, children: bd.BdIssue[]): void {
  if (!TERMINAL_RUNS.has(active.paneStatus)) throw new Error(`blocking or unknown pane run:${active.paneStatus}`);
  if (active.paneStatus === "absent") return;
  if (!active.runId || !active.taskId || !active.kind || !active.controllerAttemptId || !active.commitSha
    || !taskIds.has(active.taskId) || children.find((item) => item.id === active.taskId)?.status !== "closed"
    || !state.attempt || ![state.attempt.runToAttentionId, state.attempt.previousControllerAttemptId].includes(active.controllerAttemptId)) {
    throw new Error("terminal pane run provenance/authority is incomplete or foreign");
  }
}
function assertFinalStageInput(input: FinalStageInput): void {
  const keys = ["schemaVersion", "initialStateRevision", "stateRevision", "initialTransientRetryCount", "transientRetryCount", "controllerAttemptId", "epicId", "deliveryManifestSha256", "deliveryBindingSha256", "prdSha256", "mainHead", "worktreeHead"];
  if (!record(input) || !exactKeys(input, keys) || input.schemaVersion !== 1
    || !Number.isInteger(input.initialStateRevision) || input.initialStateRevision < 1
    || !Number.isInteger(input.stateRevision) || input.stateRevision < input.initialStateRevision
    || !Number.isInteger(input.initialTransientRetryCount) || input.initialTransientRetryCount < 0 || input.initialTransientRetryCount > 2
    || !Number.isInteger(input.transientRetryCount) || input.transientRetryCount < input.initialTransientRetryCount || input.transientRetryCount > 2
    || input.stateRevision - input.initialStateRevision !== input.transientRetryCount - input.initialTransientRetryCount
    || typeof input.controllerAttemptId !== "string" || !input.controllerAttemptId || typeof input.epicId !== "string" || !input.epicId
    || !/^[0-9a-f]{64}$/.test(input.deliveryManifestSha256) || !/^[0-9a-f]{64}$/.test(input.deliveryBindingSha256) || !/^[0-9a-f]{64}$/.test(input.prdSha256)
    || !/^[0-9a-f]{40}$/.test(input.mainHead) || !/^[0-9a-f]{40}$/.test(input.worktreeHead)) {
    throw new Error("final stage input schema/retry progression invalid");
  }
}
function assertStateIdentity(actual: AutopilotState | undefined, expected: AutopilotState, input: FinalStageInput): void {
  assertFinalStageInput(input);
  if (!actual || !expected.attempt || input.initialStateRevision !== expected.revision || input.initialTransientRetryCount !== expected.attempt.transientRetryCount
    || actual.revision !== input.stateRevision || actual.ownerToken !== expected.ownerToken || actual.phase !== "running"
    || actual.attempt?.runToAttentionId !== input.controllerAttemptId || actual.attempt?.transientRetryCount !== input.transientRetryCount
    || actual.deliveryManifestSha256 !== input.deliveryManifestSha256 || actual.deliveryBindingSha256 !== input.deliveryBindingSha256
 || actual.prdSha256 !== input.prdSha256 || actual.control?.request) {
    throw new Error("autopilot delivery/state revision, owner, controller, or control identity drift");
  }
}

export function extractPrdAcceptanceCriteria(prd: string): string[] {
  const lines = prd.split(/\r?\n/);
  let active = false;
  const criteria: string[] = [];
  for (const line of lines) {
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*$/);
    if (heading) {
      active = /acceptance|验收/i.test(heading[2]);
      continue;
    }
    if (!active) continue;
    const item = line.match(/^\s*(?:[-*+]\s+(?:\[[ xX]\]\s*)?|\d+[.)]\s+)(.+?)\s*$/);
    if (item?.[1]) criteria.push(item[1]);
  }
  const unique = [...new Set(criteria)];
  if (unique.length !== criteria.length) throw new Error("canonical PRD contains duplicate acceptance criteria");
  if (unique.length === 0) throw new Error("canonical PRD has no explicit acceptance criteria");
  if (unique.length > 256 || unique.some((criterion) => criterion.length > 4096)) throw new Error("PRD acceptance criteria exceed final-review bounds");
  return unique;
}

function reviewSchema(): Record<string, unknown> {
  return {
    type: "object", additionalProperties: false, required: ["runId", "verdict", "acceptanceChecks", "issues", "summary"],
    properties: {
      runId: { type: "string", minLength: 1, maxLength: 256 }, verdict: { enum: ["pass", "fail"] },
      acceptanceChecks: { type: "array", minItems: 1, maxItems: 256, items: { type: "object", additionalProperties: false, required: ["criterion", "status", "evidence"], properties: { criterion: { type: "string", minLength: 1, maxLength: 4096 }, status: { enum: ["pass", "fail"] }, evidence: { type: "string", minLength: 1, maxLength: 8192 } } } },
      issues: { type: "array", maxItems: 128, items: { type: "object", additionalProperties: false, required: ["severity", "title", "description"], properties: { severity: { enum: ["blocker", "major", "minor"] }, title: { type: "string", minLength: 1, maxLength: 512 }, description: { type: "string", minLength: 1, maxLength: 8192 }, file: { type: "string", minLength: 1, maxLength: 4096 }, line: { type: "integer", minimum: 1 }, suggestedFix: { type: "string", minLength: 1, maxLength: 8192 } } } },
      summary: { type: "string", minLength: 1, maxLength: 8192 },
    },
  };
}
function validIssue(value: unknown): value is ReviewIssueV2 {
  if (!record(value) || Object.keys(value).some((key) => !["severity", "title", "description", "file", "line", "suggestedFix"].includes(key))) return false;
  return ["blocker", "major", "minor"].includes(String(value.severity)) && typeof value.title === "string" && value.title.length > 0 && value.title.length <= 512
    && typeof value.description === "string" && value.description.length > 0 && value.description.length <= 8192
    && (value.file === undefined || (typeof value.file === "string" && value.file.length > 0 && value.file.length <= 4096))
    && (value.line === undefined || (Number.isInteger(value.line) && Number(value.line) >= 1))
    && (value.suggestedFix === undefined || (typeof value.suggestedFix === "string" && value.suggestedFix.length > 0 && value.suggestedFix.length <= 8192));
}
function validateReviewResult(value: unknown, verifyRunId: string, criteria: string[], verifyOk: boolean): FinalReviewResultV2 {
  if (!record(value) || !exactKeys(value, ["runId", "verdict", "acceptanceChecks", "issues", "summary"]) || value.runId !== verifyRunId
    || !["pass", "fail"].includes(String(value.verdict)) || !Array.isArray(value.acceptanceChecks) || !Array.isArray(value.issues)
    || typeof value.summary !== "string" || !value.summary || value.summary.length > 8192 || value.acceptanceChecks.length !== criteria.length
    || value.acceptanceChecks.length > 256 || value.issues.length > 128 || !value.issues.every(validIssue)) throw new Error("final reviewer structured response schema/runId/bounds invalid");
  const checks = value.acceptanceChecks as unknown[];
  const seen = new Set<string>();
  for (const check of checks) {
    if (!record(check) || !exactKeys(check, ["criterion", "status", "evidence"]) || typeof check.criterion !== "string"
      || !criteria.includes(check.criterion) || seen.has(check.criterion) || !["pass", "fail"].includes(String(check.status))
      || typeof check.evidence !== "string" || !check.evidence || check.evidence.length > 8192) throw new Error("final reviewer acceptance coverage is stale, duplicate, incomplete, or invalid");
    seen.add(check.criterion);
  }
  if (seen.size !== criteria.length || criteria.some((criterion) => !seen.has(criterion))) throw new Error("final reviewer acceptance coverage is incomplete");
  const blocking = (value.issues as ReviewIssueV2[]).some((issue) => issue.severity === "blocker" || issue.severity === "major");
  const failed = (checks as AcceptanceCheckV2[]).some((check) => check.status !== "pass");
  if (value.verdict === "pass" && (!verifyOk || failed || blocking)) throw new Error("final reviewer pass contradicts verify/checks/blocking issues");
  if (value.verdict === "fail" && !failed && !blocking) throw new Error("final reviewer fail lacks a failed check or blocking issue");
  return value as unknown as FinalReviewResultV2;
}
function childIds(receipt: DelegationReceipt): string[] {
  const started = record(receipt.started) && typeof receipt.started.runId === "string" ? receipt.started.runId : undefined;
  const response = receipt.response.runId;
  return [...new Set([started, ...(receipt.updates ?? []).map((update) => update.runId), response].filter((value): value is string => !!value))];
}
function toolActivity(updates: DelegationUpdate[]): boolean {
  return updates.some((update) => !!update.currentTool || Number(update.toolCount ?? 0) > 0 || (update.recentTools?.length ?? 0) > 0);
}
function validateResponseProvenance(receipt: DelegationReceipt, request: DelegationRequest, role: RoleConfig): string {
  const response = receipt.response;
  const children = childIds(receipt);
  if (response.status !== "completed" || response.exitCode !== undefined && response.exitCode !== 0 || !receipt.started || !response.runId || children.length !== 1 || children[0] !== response.runId) throw new Error("final reviewer status/one-child provenance invalid");
  if (response.agent !== FINAL_REVIEWER || response.model !== `${role.model}:${role.effort}` || response.thinking !== role.effort
    || !response.usage || !Number.isFinite(response.usage.turns) || !Number.isFinite(response.usage.toolCalls)
    || !response.launchContractDigest || !/^[0-9a-f]{64}$/.test(response.launchContractDigest) || response.result?.kind !== "structured") {
    throw new Error("final reviewer agent/model/effort/usage/launch digest provenance invalid");
  }
  if (response.requestId !== request.requestId || response.ownerRunId !== request.ownerRunId || response.nodeId !== request.nodeId) throw new Error("final reviewer request identity drift");
  return response.runId;
}
function buildPrompt(args: { runId: string; prdPath: string; verifyPath: string; diffPath: string; criteria: string[]; prdSha: string; verifySha: string; diffSha: string; reviewedHead: string }): string {
  return [
    `[${V2_FINAL_REVIEW_CONTRACT_MARKER}]`,
    "This is a fresh read-only V2 foreground final review. Return the strict structured response directly; do not write or rely on any output file. The extension submitted this leaf with artifacts:false and mission:false; do not create or attach durable controller metadata.",
    `runId: ${args.runId}`, `reviewedHead: ${args.reviewedHead}`,
    `canonicalPrd: ${args.prdPath}`, `prdSha256: ${args.prdSha}`,
    `deliveryVerifyEnvelope: ${args.verifyPath}`, `verifySha256: ${args.verifySha}`,
    `cumulativeDiff: ${args.diffPath}`, `diffSha256: ${args.diffSha}`,
    `acceptanceCriteriaExactJson: ${JSON.stringify(args.criteria)}`,
    "Read exactly the canonical PRD, delivery verify envelope, and cumulative diff above. Remain read-only and use no output-file channel.",
    "Do not call contact_supervisor, intercom, subagent, detach, or clarification paths. If evidence is insufficient, return fail bound to this runId.",
    "Return exactly runId, verdict(pass|fail), acceptanceChecks, issues, summary. acceptanceChecks must contain every listed criterion exactly once and no others. PASS requires every check pass, verify ok, and no blocker/major issue.",
  ].join("\n");
}
function buildRequest(runId: string, input: FinalStageInput, role: RoleConfig, task: string, cwd: string): DelegationRequest {
  return {
    requestId: runId, ownerRunId: input.controllerAttemptId, nodeId: `final-review:${input.epicId}:${runId}`,
    agent: FINAL_REVIEWER, task, context: "fresh", cwd, model: role.model, thinking: role.effort,
    timeoutMs: REVIEW_TIMEOUT_MS, artifacts: false, mission: false, result: { kind: "structured", schema: reviewSchema() },
  };
}
function transientKind(status: string): TransientFailureKind {
  return status === "failed" || status === "unavailable_context" ? "provider-transport-pre-mutation"
    : status === "timed_out" ? "timeout" : status === "cancelled" ? "aborted" : status === "interrupted" ? "interrupted" : "provenance";
}
function errorObservation(error: unknown): { requestEmitted: boolean; started: boolean; child: boolean; updates: DelegationUpdate[]; explicit: boolean; kind: TransientFailureKind } {
  if (!(error instanceof DelegationClientError)) return { requestEmitted: false, started: false, child: false, updates: [], explicit: false, kind: "unknown" };
  const updates = Array.isArray(error.details.updates) ? error.details.updates as DelegationUpdate[] : [];
  const child = Array.isArray(error.details.observedChildRunIds) && error.details.observedChildRunIds.length > 0;
  return { requestEmitted: error.details.requestEmitted === true, started: !!error.details.started, child, updates, explicit: error.code === "REQUEST_EMIT_FAILED", kind: error.code === "DELEGATION_TIMEOUT" ? "timeout" : error.code === "DELEGATION_ABORTED" ? "aborted" : error.code === "REQUEST_EMIT_FAILED" ? "provider-transport-pre-mutation" : "transport-ambiguous" };
}

async function runFinalReviewer(args: {
  context: AutopilotContext; state: AutopilotState; input: FinalStageInput; events: EventBusLike; deps: DeliveryFinalVerificationDeps;
  verifyRunId: string; verifyPath: string; verifySha: string; diffPath: string; diffSha: string; prdBytes: Buffer; criteria: string[]; reviewedHead: string;
  clean: CleanSnapshot; runtime: RuntimeFingerprint; verifyConfig: PaneVerifyConfigSnapshot; failureEvidence: AutopilotEvidenceRef[];
}): Promise<{ result: FinalReviewResultV2; evidence: AutopilotEvidenceRef; input: FinalStageInput }> {
  const { context, deps } = args;
  const role = deps.roleConfig(FINAL_REVIEWER);
  const api = await deps.loadDelegationApi();
  let currentInput = args.input;
  while (true) {
    assertStateIdentity(deps.readAutopilot(context), args.state, currentInput);
    const prdRead = readStableNoFollow(args.state.prdPath, "canonical PRD", path.dirname(args.state.prdPath));
    if (prdRead.sha256 !== args.state.prdSha256 || !prdRead.bytes.equals(args.prdBytes)) throw new Error("canonical PRD drift before final reviewer attempt");
    if (readStableNoFollow(args.verifyPath, "verify envelope", path.dirname(args.verifyPath)).sha256 !== args.verifySha
      || readStableNoFollow(args.diffPath, "cumulative diff", path.dirname(args.diffPath)).sha256 !== args.diffSha) throw new Error("verify evidence drift before final reviewer attempt");
    const reviewRunId = deps.id();
    const artifactDir = ensureEvidenceDir(context, "final-review", reviewRunId);
    const attemptRefs: AutopilotEvidenceRef[] = [];
    let emergencyIndex = 0;
    const save = (kind: string, name: string, value: unknown): void => {
      const file = path.join(artifactDir, name);
      try {
        const saved = writeExclusiveJsonNoFollow(file, value);
        attemptRefs.push({ kind, path: file, sha256: saved.sha256, runId: reviewRunId });
      } catch (error) {
        const emergency = path.join(path.dirname(artifactDir), `${reviewRunId}.emergency-${++emergencyIndex}.json`);
        try {
          const saved = writeExclusiveJsonNoFollow(emergency, { schemaVersion: 1, kind: "final-review-artifact-write-failure", reviewRunId, failedPath: file,
            message: error instanceof Error ? error.message : String(error), successfulRefs: attemptRefs });
          attemptRefs.push({ kind: "final-review-artifact-write-failure", path: emergency, sha256: saved.sha256, runId: reviewRunId });
        } catch { /* the successful refs below remain the only durable evidence */ }
        args.failureEvidence.push(...attemptRefs);
        throw error;
      }
    };
    const prompt = buildPrompt({ runId: args.verifyRunId, prdPath: args.state.prdPath, verifyPath: args.verifyPath, diffPath: args.diffPath,
      criteria: args.criteria, prdSha: args.state.prdSha256, verifySha: args.verifySha, diffSha: args.diffSha, reviewedHead: args.reviewedHead });
    const request = buildRequest(reviewRunId, currentInput, role, prompt, context.worktreePath);
    save("final-review-request", "request.json", request);
    const requestRead = readStableNoFollow(path.join(artifactDir, "request.json"), "final review request", artifactDir);
    let receipt: DelegationReceipt | undefined; let failure: unknown; let preflight: FinalReviewerBasePreflightResult | undefined; let postDelegatePreflight: FinalReviewerBasePreflightResult | undefined;
    let preHead: string | undefined; let preMain: string | undefined; let preBranch: BranchAuthority | undefined;
    let postHead: string | undefined; let postMain: string | undefined; let postBranch: BranchAuthority | undefined;
    const ceilingCtx = deps.capabilityContext();
    try {
      try {
        preHead = requireHead(deps, context.worktreePath, "pre-review epic"); preMain = requireHead(deps, context.repositoryRoot, "pre-review main");
        preBranch = branchAuthority(deps, context, "pre-review"); assertCleanSnapshot(deps, context.worktreePath, args.clean, "pre-review epic");
        assertConfigSnapshot(deps, context, args.verifyConfig, "pre-review");
        await assertRuntimeFingerprint(deps, context, args.runtime, "pre-review");
        save("final-review-boundary-preflight", "boundary-preflight.json", { schemaVersion: 1, ok: true, preHead, preMain, preBranch,
          stateRevision: currentInput.stateRevision, transientRetryCount: currentInput.transientRetryCount });
      } catch (error) {
        save("final-review-boundary-preflight", "boundary-preflight.json", { schemaVersion: 1, ok: false, message: error instanceof Error ? error.message : String(error) });
        throw error;
      }
      deps.registerCeiling(ceilingCtx); deps.assertReviewerBoundary(context.repositoryRoot);
      preflight = await deps.validatePreflight(request, ceilingCtx, { agentFile: path.join(bundledAgentsDir(), "final-reviewer.md"), cwd: context.worktreePath, model: role.model, effort: role.effort });
      save("final-review-preflight", "preflight.json", preflight);
      if (!preflight.ok) throw new Error(preflight.error);
      deps.assertReviewerBoundary(context.repositoryRoot);
      try { receipt = await deps.delegate(args.events, api, request, { timeoutMs: REVIEW_TIMEOUT_MS, sessionId: ceilingCtx.sessionManager?.getSessionId?.() });
        postDelegatePreflight = await deps.validatePreflight(request, ceilingCtx, { agentFile: path.join(bundledAgentsDir(), "final-reviewer.md"), cwd: context.worktreePath, model: role.model, effort: role.effort });
        save("final-review-public-recomputed-post-delegation", "public-recomputed-post-delegation.json", postDelegatePreflight);
        if (!postDelegatePreflight.ok || postDelegatePreflight.baseLaunchContractDigest !== preflight.baseLaunchContractDigest
          || receipt.response.launchContractDigest !== postDelegatePreflight.baseLaunchContractDigest) throw new Error("final reviewer actual launch digest differs from fresh pinned public recomputation");
      }
      catch (error) { failure = error; }
      deps.assertReviewerBoundary(context.repositoryRoot);
    } catch (error) { failure ??= error; }
    finally { deps.clearCeiling(ceilingCtx.sessionManager?.getSessionId?.()); }
    const partialStarted = failure instanceof DelegationClientError ? failure.details.started : undefined;
    if (receipt?.started || partialStarted) save("final-review-started", "started.json", receipt?.started ?? partialStarted);
    const updatesValue = receipt?.updates ?? (failure instanceof DelegationClientError && Array.isArray(failure.details.updates) ? failure.details.updates : []);
    save("final-review-updates", "updates.json", updatesValue);
    if (receipt?.response) save("final-review-response", "response.json", receipt.response);
    else if (failure instanceof DelegationClientError) save("final-review-client-error", "client-error.json", { schemaVersion: 1, name: failure.name, code: failure.code, message: failure.message, details: failure.details });
    else if (failure) save("final-review-thrown-error", "thrown-error.json", { schemaVersion: 1, name: failure instanceof Error ? failure.name : "unknown", message: failure instanceof Error ? failure.message : String(failure), stack: failure instanceof Error ? failure.stack ?? null : null });
    if (preflight?.ok) save("final-review-launch-contract", "launch-contract.json", { schemaVersion: 2, kind: "final-reviewer-launch-contract",
      baseLaunchContractDigest: preflight.baseLaunchContractDigest, publicRecomputedLaunchContractDigest: postDelegatePreflight?.ok ? postDelegatePreflight.baseLaunchContractDigest : null,
      basePreflightProjection: preflight.basePreflightProjection, basePreflightProjectionDigest: preflight.basePreflightProjectionDigest,
      resolvedContractProjection: postDelegatePreflight?.ok ? postDelegatePreflight.basePreflightProjection : preflight.basePreflightProjection,
      resolvedContractProjectionDigest: postDelegatePreflight?.ok ? postDelegatePreflight.basePreflightProjectionDigest : preflight.basePreflightProjectionDigest,
      actualLaunchContractDigest: receipt?.response.launchContractDigest ?? null });
    let postflightError: unknown;
    try {
      postHead = requireHead(deps, context.worktreePath, "post-review epic"); postMain = requireHead(deps, context.repositoryRoot, "post-review main"); postBranch = branchAuthority(deps, context, "post-review");
      assertCleanSnapshot(deps, context.worktreePath, args.clean, "post-review epic"); await assertRuntimeFingerprint(deps, context, args.runtime, "post-review");
      const postState = deps.readAutopilot(context);
      const evidenceStable = readStableNoFollow(args.verifyPath, "verify envelope", path.dirname(args.verifyPath)).sha256 === args.verifySha
        && readStableNoFollow(args.diffPath, "cumulative diff", path.dirname(args.diffPath)).sha256 === args.diffSha
        && readStableNoFollow(args.state.prdPath, "canonical PRD", path.dirname(args.state.prdPath)).sha256 === args.state.prdSha256
        && readStableNoFollow(path.join(artifactDir, "request.json"), "final review request", artifactDir).sha256 === requestRead.sha256;
      const stable = preHead === postHead && postHead === args.reviewedHead && preMain === postMain && postMain === currentInput.mainHead
        && preBranch?.branchRef === postBranch.branchRef && preBranch.branchHead === postBranch.branchHead && postBranch.branchHead === args.reviewedHead && evidenceStable
        && !!postState && postState.revision === currentInput.stateRevision && postState.ownerToken === args.state.ownerToken && postState.phase === "running"
        && postState.attempt?.runToAttentionId === currentInput.controllerAttemptId && postState.attempt?.transientRetryCount === currentInput.transientRetryCount && !postState.control?.request;
      if (!stable) throw new Error("final reviewer mutated worktree/HEAD/evidence or main/state authority drifted");
      save("final-review-postflight", "postflight.json", { schemaVersion: 1, ok: true, postHead, postMain, postBranch, evidenceStable, stateRevision: postState.revision, transientRetryCount: postState.attempt?.transientRetryCount });
    } catch (error) {
      postflightError = error; save("final-review-postflight", "postflight.json", { schemaVersion: 1, ok: false, message: error instanceof Error ? error.message : String(error), postHead: postHead ?? null, postMain: postMain ?? null, postBranch: postBranch ?? null });
    }
    if (postflightError) {
      save("final-review-failure", "failure.json", { schemaVersion: 1, classification: "postflight-drift", message: postflightError instanceof Error ? postflightError.message : String(postflightError) });
      args.failureEvidence.push(...attemptRefs); throw postflightError;
    }
    if (failure || receipt?.response.status !== "completed") {
      const observation = failure ? errorObservation(failure) : { requestEmitted: true, started: !!receipt!.started, child: childIds(receipt!).length > 0,
        updates: receipt!.updates ?? [], explicit: ["failed", "unavailable_context"].includes(receipt!.response.status), kind: transientKind(receipt!.response.status) };
      save("final-review-failure", "failure.json", { schemaVersion: 1, kind: "final-review-attempt-failure", reviewRunId, verifyRunId: args.verifyRunId,
        status: receipt?.response.status ?? (failure instanceof DelegationClientError ? failure.code : "threw"),
        message: receipt?.response.error ?? (failure instanceof Error ? failure.message : String(failure ?? "unknown")), observation });
      const decision = decideTransientRetry({ role: "final-reviewer", failureKind: observation.kind, retryCount: currentInput.transientRetryCount, maxRetries: 2,
        paneStatus: args.deps.inspectRun(context).paneStatus, explicitProviderOrTransportFailure: observation.explicit, requestEmitted: observation.requestEmitted,
        startedObserved: observation.started, childRunObserved: observation.child, updatesObserved: observation.updates.length > 0,
        toolActivityObserved: toolActivity(observation.updates), preMutationProven: false, preHead: preHead!, postHead: postHead!, preClean: true, postClean: true });
      let retryInput: FinalStageInput | undefined;
      if (decision.retryable) {
        try { retryInput = await deps.reserveTransientRetry(currentInput); }
        catch (error) { save("final-review-retry-reservation-failure", "retry-reservation-failure.json", { schemaVersion: 1, message: error instanceof Error ? error.message : String(error) }); }
      }
      save("final-review-retry-decision", "retry-decision.json", { schemaVersion: 1, kind: "final-review-retry-decision", retryCount: currentInput.transientRetryCount,
        decision: retryInput ? decision : { ...decision, retryable: false, reason: decision.retryable ? "durable-retry-reservation-failed" : decision.reason },
        nextStateRevision: retryInput?.stateRevision ?? null, nextTransientRetryCount: retryInput?.transientRetryCount ?? null });
      args.failureEvidence.push(...attemptRefs);
      if (retryInput) { currentInput = retryInput; continue; }
      throw new Error(`final reviewer provider/delegation failure:${decision.retryable ? "durable-retry-reservation-failed" : decision.reason}:${receipt?.response.error ?? (failure as Error)?.message ?? "unknown"}`);
    }
    let childRunId: string; let result: FinalReviewResultV2;
    try {
      childRunId = validateResponseProvenance(receipt, request, role);
      const structured = receipt.response.result;
      if (!structured || structured.kind !== "structured") throw new Error("final reviewer structured result missing after provenance validation");
      result = validateReviewResult(structured.value, args.verifyRunId, args.criteria, true);
    } catch (error) {
      save("final-review-validation-failure", "validation-failure.json", { schemaVersion: 1, kind: "final-review-validation-failure", classification: "response-validation", message: error instanceof Error ? error.message : String(error) });
      args.failureEvidence.push(...attemptRefs); throw error;
    }
    if (!preflight?.ok || !postDelegatePreflight?.ok || receipt.response.launchContractDigest !== preflight.baseLaunchContractDigest
      || receipt.response.launchContractDigest !== postDelegatePreflight.baseLaunchContractDigest) throw new Error("final reviewer successful response lacks exact fresh public launch recomputation");
    const responseRead = readStableNoFollow(path.join(artifactDir, "response.json"), "final review response", artifactDir);
    const launchRead = readStableNoFollow(path.join(artifactDir, "launch-contract.json"), "final review launch contract", artifactDir);
    const receiptValue = { schemaVersion: 2, kind: "final-review", runId: reviewRunId, verifyRunId: args.verifyRunId, verdict: result.verdict,
      epicId: context.epicId, reviewedHead: args.reviewedHead, requestId: request.requestId, ownerRunId: request.ownerRunId, nodeId: request.nodeId, childRunId,
      agent: FINAL_REVIEWER, model: role.model, effort: role.effort, usage: receipt.response.usage,
      baseLaunchContractDigest: preflight!.baseLaunchContractDigest, basePreflightProjectionDigest: preflight!.basePreflightProjectionDigest,
      actualLaunchContractDigest: receipt.response.launchContractDigest, launchContractPath: path.join(artifactDir, "launch-contract.json"), launchContractSha256: launchRead.sha256,
      runtimeBoundary: "exact-pinned-subagent-prompt-runtime", requestSha256: requestRead.sha256, requestProjectionDigest: canonicalEvidenceDigest(request),
      requestSchemaDigest: canonicalEvidenceDigest(reviewSchema()), responsePath: path.join(artifactDir, "response.json"), responseSha256: responseRead.sha256,
      verifySha256: args.verifySha, prdSha256: args.state.prdSha256, diffSha256: args.diffSha, stateRevision: currentInput.stateRevision,
      transientRetryCount: currentInput.transientRetryCount, acceptanceChecks: result.acceptanceChecks, issues: result.issues, summary: result.summary, createdAt: deps.now() };
    let receiptWriteError: unknown;
    try {
      const saved = writeExclusiveJsonNoFollow(path.join(artifactDir, "final-review-receipt.json"), receiptValue);
      attemptRefs.push({ kind: "final-review", path: path.join(artifactDir, "final-review-receipt.json"), sha256: saved.sha256, runId: reviewRunId });
      assertConfigSnapshot(deps, context, args.verifyConfig, "post-review receipt");
      return { result, input: currentInput, evidence: attemptRefs.at(-1)! };
    } catch (error) { receiptWriteError = error; }
    try { save("final-review-failure", "failure.json", { schemaVersion: 1, classification: "final-receipt-write", message: receiptWriteError instanceof Error ? receiptWriteError.message : String(receiptWriteError) }); }
    catch { /* save() already preserves emergency evidence */ }
    args.failureEvidence.push(...attemptRefs);
    throw receiptWriteError;
  }
}

export async function runDeliveryFinalVerification(
  context: AutopilotContext,
  state: AutopilotState,
  input: FinalStageInput,
  events: EventBusLike,
  overrides: Partial<DeliveryFinalVerificationDeps> = {},
): Promise<FinalStageResult> {
  assertFinalStageInput(input);
  const deps = { ...defaults, ...overrides };
  const failureEvidence: AutopilotEvidenceRef[] = [];
  let finalizeVerifyFailure: ((error: unknown) => void) | undefined;
  try {
    assertDefaultGitIndexFlags(context.worktreePath);
    assertStateIdentity(deps.readAutopilot(context), state, input);
    deps.assertReviewerBoundary(context.repositoryRoot);
    if (!state.deliveryManifestPath || !state.deliveryManifestSha256 || !state.deliveryBindingSha256) throw new Error("delivery identity is incomplete");
    const snapshot = readDeliveryManifestSnapshot(state.deliveryManifestPath);
    const bindingPath = path.join(context.runtimeRoot, DELIVERY_BINDING_FILE);
    const binding = readDeliveryBinding(bindingPath);
    if (!snapshot || !binding) throw new Error("delivery manifest/binding missing");
    if (snapshot.sha256 !== input.deliveryManifestSha256 || snapshot.sha256 !== state.deliveryManifestSha256
      || sha256Bytes(readStableNoFollow(bindingPath, "delivery binding", context.runtimeRoot).bytes) !== input.deliveryBindingSha256) throw new Error("delivery manifest/binding hash drift");
    const children = deps.children(context.repositoryRoot, context.epicId);
    const taskIds = new Set(snapshot.manifest.tasks.map((task) => task.id));
    const deliveryTasks = children.filter((child) => child.issue_type === "task");
    if (deliveryTasks.length !== taskIds.size || deliveryTasks.some((task) => !taskIds.has(task.id)) || deliveryTasks.some((task) => task.status !== "closed")) throw new Error("all exact delivery tasks must be closed");
    const mainHead = requireHead(deps, context.repositoryRoot, "main");
    const epicHead = requireHead(deps, context.worktreePath, "epic");
    const initialBranch = branchAuthority(deps, context, "initial");
    if (mainHead !== input.mainHead || epicHead !== input.worktreeHead || initialBranch.branchHead !== epicHead) throw new Error("final stage input HEAD drift");
    const clean = captureCleanSnapshot(deps, context.worktreePath, "epic");
    validateDeliveryBinding({ manifest: snapshot.manifest, manifestSha256: snapshot.sha256,
      layout: resolveEpicWorktreeLayout(context.repositoryRoot, context.epicId, { worktreeRoot: context.worktreeBase }), repositoryRoot: context.repositoryRoot,
      children, dependencyEdges: deps.dependencyEdges(context.repositoryRoot, [...taskIds]), head: mainHead, worktreeHead: epicHead, receipt: binding });
    const prdBytes = readBound(state.prdPath, state.prdSha256, "canonical PRD");
    readBound(snapshot.manifest.splitManifestPath, snapshot.manifest.splitSha256, "split manifest");
    const initialPane = await deps.paneStatus(context); const initialActive = deps.inspectRun(context);
    assertActiveRun(initialActive, state, taskIds, deliveryTasks);
    const runtime = runtimeFingerprint(initialPane, initialActive, context);
    const verifyConfig = deps.verifyConfig(context);
    if (!verifyConfig) throw new Error("pane has no explicitly saved delivery verify command; no fallback is allowed");
    const commandText = verifyConfig.verifyCommand;
    const commands = parseVerifyCommand(commandText); const command = canonicalVerifyCommand(commands);
    if (verifyConfig.verifyCommandDigest !== sha256Bytes(Buffer.from(command))) throw new Error("saved verify config command identity is not canonical");
    const finalPlan = resolveVerifyPlan(context.worktreePath, commands, epicHead);

    const verifyRunId = deps.id();
    const verifyDir = ensureEvidenceDir(context, "delivery-verification", verifyRunId);
    const attemptRefs: AutopilotEvidenceRef[] = [];
    let emergencyIndex = 0;
    const saveJson = (kind: string, name: string, value: unknown) => {
      const file = path.join(verifyDir, name);
      try { const saved = writeExclusiveJsonNoFollow(file, value); const ref = { kind, path: file, sha256: saved.sha256, runId: verifyRunId }; attemptRefs.push(ref); failureEvidence.push(ref); return saved; }
      catch (error) {
        const emergency = path.join(path.dirname(verifyDir), `${verifyRunId}.emergency-${++emergencyIndex}.json`);
        try { const saved = writeExclusiveJsonNoFollow(emergency, { schemaVersion: 1, kind: "delivery-verify-artifact-write-failure", verifyRunId, failedPath: file,
          message: error instanceof Error ? error.message : String(error), successfulRefs: attemptRefs }); attemptRefs.push({ kind: "delivery-verify-artifact-write-failure", path: emergency, sha256: saved.sha256, runId: verifyRunId }); } catch {}
        failureEvidence.push(...attemptRefs); throw error;
      }
    };
    finalizeVerifyFailure = (error: unknown): void => {
      if (fs.existsSync(path.join(verifyDir, "failure.json"))) return;
      try { saveJson("delivery-verify-failure", "failure.json", { schemaVersion: 1, classification: "attempt-failure", message: error instanceof Error ? error.message : String(error) }); } catch {}
    };
    saveJson("delivery-verify-request", "request.json", { schemaVersion: 1, verifyRunId, stateRevision: input.stateRevision, controllerAttemptId: input.controllerAttemptId,
      command, commandArgv: commands, config: verifyConfig, runtimeFingerprint: runtime, deliveryManifestSha256: snapshot.sha256, deliveryBindingSha256: state.deliveryBindingSha256 });
    const beforeDiffMain = requireHead(deps, context.repositoryRoot, "pre-diff main");
    const beforeDiffEpic = requireHead(deps, context.worktreePath, "pre-diff epic");
    const beforeDiffBranch = branchAuthority(deps, context, "pre-diff");
    assertCleanSnapshot(deps, context.worktreePath, clean, "pre-diff epic"); assertConfigSnapshot(deps, context, verifyConfig, "pre-diff"); await assertRuntimeFingerprint(deps, context, runtime, "pre-diff");
    saveJson("delivery-verify-boundary-preflight", "boundary-preflight.json", { schemaVersion: 1, ok: true, beforeDiffMain, beforeDiffEpic, beforeDiffBranch, runtime, configSha256: verifyConfig.sha256 });
    if (beforeDiffMain !== input.mainHead || beforeDiffEpic !== epicHead || beforeDiffBranch.branchHead !== epicHead) throw new Error("HEAD drift before cumulative diff capture");
    const diffResult = deps.git(context.worktreePath, ["diff", "--binary", "--full-index", state.planningBaseline, epicHead], { maxBuffer: MAX_DIFF_BYTES + 1 });
    saveJson("delivery-verify-diff-observation", "diff-observation.json", { schemaVersion: 1, status: diffResult.status, stdoutBytes: diffResult.stdout.length,
      stderr: bounded(diffResult.stderr).text, error: diffResult.error ?? null, limit: MAX_DIFF_BYTES });
    if (diffResult.status !== 0 || diffResult.stdout.length > MAX_DIFF_BYTES) throw new Error(`cumulative diff failed or exceeds ${MAX_DIFF_BYTES} bytes:${text(diffResult.stderr).slice(-4096)}`);
    const afterDiffMain = requireHead(deps, context.repositoryRoot, "post-diff main");
    const afterDiffEpic = requireHead(deps, context.worktreePath, "post-diff epic");
    const afterDiffBranch = branchAuthority(deps, context, "post-diff");
    assertCleanSnapshot(deps, context.worktreePath, clean, "post-diff epic"); assertConfigSnapshot(deps, context, verifyConfig, "post-diff"); await assertRuntimeFingerprint(deps, context, runtime, "post-diff");
    if (afterDiffMain !== beforeDiffMain || afterDiffEpic !== beforeDiffEpic || afterDiffBranch.branchHead !== beforeDiffBranch.branchHead) throw new Error("HEAD/worktree drift during cumulative diff capture");
    const diffPath = path.join(verifyDir, "cumulative.diff");
    let diffSaved: ReturnType<typeof writeExclusiveNoFollow>;
    try { diffSaved = writeExclusiveNoFollow(diffPath, diffResult.stdout); const ref = { kind: "cumulative-diff", path: diffPath, sha256: diffSaved.sha256, runId: verifyRunId }; attemptRefs.push(ref); failureEvidence.push(ref); }
    catch (error) { saveJson("delivery-verify-failure", "failure.json", { schemaVersion: 1, classification: "diff-write", message: error instanceof Error ? error.message : String(error) }); throw error; }
    const preMainHead = requireHead(deps, context.repositoryRoot, "pre-verify main");
    const preHead = requireHead(deps, context.worktreePath, "pre-verify epic");
    const preBranch = branchAuthority(deps, context, "pre-verify");
    assertCleanSnapshot(deps, context.worktreePath, clean, "pre-verify epic"); assertConfigSnapshot(deps, context, verifyConfig, "pre-verify"); await assertRuntimeFingerprint(deps, context, runtime, "pre-verify");
    saveJson("delivery-verify-executable", "execution-preflight.json", { schemaVersion: 1, config: verifyConfig, plan: finalPlan });
    const startedAt = deps.now();
    let verify: VerifyExecutionResult;
    try { verify = await deps.execute(context.worktreePath, commands, epicHead, context.runtimeRoot); }
    catch (error) { saveJson("delivery-verify-execution-error", "execution-error.json", { schemaVersion: 1, message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack ?? null : null }); throw error; }
    const completedAt = deps.now();
    saveJson("delivery-verify-execution-observation", "execution-observation.json", { schemaVersion: 1, status: verify.status, error: verify.error ?? null,
      stdout: bounded(verify.stdout), stderr: bounded(verify.stderr), plan: verify.plan, identityBefore: verify.identityBefore, identityAfter: verify.identityAfter,
      environment: verify.environment, termination: verify.termination, cleanupErrors: verify.cleanupErrors });
    assertConfigSnapshot(deps, context, verifyConfig, "post-execute");
    const postMainHead = requireHead(deps, context.repositoryRoot, "post-verify main");
    const postHead = requireHead(deps, context.worktreePath, "post-verify epic");
    const postBranch = branchAuthority(deps, context, "post-verify");
    let postClean = true; try { assertCleanSnapshot(deps, context.worktreePath, clean, "post-verify epic"); } catch { postClean = false; }
    let postRuntime = true; try { await assertRuntimeFingerprint(deps, context, runtime, "post-verify"); } catch { postRuntime = false; }
    const stdout = bounded(verify.stdout); const stderr = bounded(verify.stderr);
    const stable = preMainHead === postMainHead && postMainHead === input.mainHead && preHead === postHead && postHead === epicHead && postClean && postRuntime
      && preBranch.branchRef === postBranch.branchRef && preBranch.branchHead === postBranch.branchHead && postBranch.branchHead === epicHead
      && verify.plan.reviewedHead === epicHead && verify.plan.digest === finalPlan.digest && canonicalJson(verify.plan) === canonicalJson(finalPlan);
    const verifyEnvelope = {
      schemaVersion: 2, kind: "delivery-verify", runId: verifyRunId, ok: verify.status === 0 && stable,
      epicId: context.epicId, stateRevision: input.initialStateRevision, initialTransientRetryCount: input.initialTransientRetryCount,
      ownerToken: state.ownerToken, controllerAttemptId: input.controllerAttemptId,
      deliveryManifestPath: state.deliveryManifestPath, deliveryManifestSha256: snapshot.sha256,
      deliveryBindingPath: bindingPath, deliveryBindingSha256: state.deliveryBindingSha256,
      prdPath: state.prdPath, prdSha256: state.prdSha256, splitPath: snapshot.manifest.splitManifestPath, splitSha256: snapshot.manifest.splitSha256,
      command, commandArgv: commands, baselineHead: state.planningBaseline, mainPreHead: preMainHead, mainPostHead: postMainHead,
      branchRef: preBranch.branchRef, branchPreHead: preBranch.branchHead, branchPostHead: postBranch.branchHead,
      preHead, postHead, reviewedHead: epicHead, taskCounts: { closed: deliveryTasks.length, total: deliveryTasks.length },
      metadataSnapshot: clean.metadata, metadataSnapshotDigest: clean.metadataDigest, paneFingerprint: runtime.pane, activeRunFingerprint: runtime.active, runtimeFingerprintDigest: runtime.digest,
      configPath: verifyConfig.path, configSha256: verifyConfig.sha256, configBytes: verifyConfig.bytes, configDev: verifyConfig.dev, configIno: verifyConfig.ino,
      configSize: verifyConfig.size, configRevision: verifyConfig.revision, verifyCommandDigest: verifyConfig.verifyCommandDigest, verifyPlanDigest: verify.plan.digest, verifyPlan: verify.plan,
      executionEnvironment: verify.environment, executionTermination: verify.termination, executionCleanupErrors: verify.cleanupErrors,
      diffPath, diffSha256: diffSaved.sha256, diffBytes: diffSaved.bytes.length,
      exitCode: verify.status, stdout: stdout.text, stdoutBytes: stdout.bytes, stdoutTruncated: stdout.truncated,
      stderr: stderr.text, stderrBytes: stderr.bytes, stderrTruncated: stderr.truncated, startedAt, completedAt,
    };
    const verifyPath = path.join(verifyDir, "verify-envelope.json");
    const verifySaved = saveJson("delivery-verify", "verify-envelope.json", verifyEnvelope);
    const verifyEvidence: AutopilotEvidenceRef = { kind: "delivery-verify", path: verifyPath, sha256: verifySaved.sha256, runId: verifyRunId };
    if (!stable) throw new Error("verify command mutated main/epic HEAD or real index/worktree");
    if (verify.status !== 0) throw new Error(`saved delivery verify command failed with exit ${verify.status}`);
    assertStateIdentity(deps.readAutopilot(context), state, input);
    assertActiveRun(deps.inspectRun(context), state, taskIds, deliveryTasks);
    await assertRuntimeFingerprint(deps, context, runtime, "post-verify boundary");

    const criteria = extractPrdAcceptanceCriteria(prdBytes.toString("utf8"));
    const review = await runFinalReviewer({ context, state, input, events, deps, verifyRunId, verifyPath, verifySha: verifySaved.sha256,
      diffPath, diffSha: diffSaved.sha256, prdBytes, criteria, reviewedHead: epicHead, clean, runtime, verifyConfig, failureEvidence });
    failureEvidence.push(review.evidence);
    if (readStableNoFollow(verifyPath, "verify envelope", verifyDir).sha256 !== verifySaved.sha256
      || readStableNoFollow(diffPath, "cumulative diff", verifyDir).sha256 !== diffSaved.sha256
      || readStableNoFollow(state.prdPath, "canonical PRD", path.dirname(state.prdPath)).sha256 !== state.prdSha256) throw new Error("final evidence changed after review");
    assertConfigSnapshot(deps, context, verifyConfig, "post-final-review");
    assertCleanSnapshot(deps, context.worktreePath, clean, "post-final-review epic");
    const publicationPlan = resolveVerifyPlan(context.worktreePath, commands, epicHead);
    if (canonicalJson(publicationPlan) !== canonicalJson(verify.plan)) throw new Error("reviewed verify plan drift before publication");
    const finalBranch = branchAuthority(deps, context, "post-final-review");
    if (requireHead(deps, context.repositoryRoot, "post-final-review main") !== input.mainHead || requireHead(deps, context.worktreePath, "post-final-review epic") !== epicHead || finalBranch.branchHead !== epicHead) throw new Error("HEAD drift after final review");
    assertStateIdentity(deps.readAutopilot(context), state, review.input);
    const finalChildren = deps.children(context.repositoryRoot, context.epicId);
    const finalTasks = finalChildren.filter((child) => child.issue_type === "task");
    if (finalTasks.length !== taskIds.size || finalTasks.some((task) => !taskIds.has(task.id) || task.status !== "closed")) throw new Error("delivery task authority drift after final review");
    validateDeliveryBinding({ manifest: snapshot.manifest, manifestSha256: snapshot.sha256,
      layout: resolveEpicWorktreeLayout(context.repositoryRoot, context.epicId, { worktreeRoot: context.worktreeBase }), repositoryRoot: context.repositoryRoot,
      children: finalChildren, dependencyEdges: deps.dependencyEdges(context.repositoryRoot, [...taskIds]), head: input.mainHead, worktreeHead: epicHead, receipt: binding });
    await assertRuntimeFingerprint(deps, context, runtime, "post-final-review");
    assertActiveRun(deps.inspectRun(context), state, taskIds, finalTasks);
    if (review.result.verdict !== "pass") return { ...review.input, kind: "awaiting-human", reason: `final reviewer failed:${review.result.summary}`, failureEvidence } as FinalStageResult;
    return { ...review.input, kind: "complete-awaiting-close", evidence: { verify: verifyEvidence, review: review.evidence }, runtimeFingerprint: runtime } as FinalStageResult;
  } catch (error) {
    finalizeVerifyFailure?.(error);
    const latest = deps.readAutopilot(context);
    const resultInput = latest?.phase === "running" && latest.attempt?.runToAttentionId === input.controllerAttemptId
      ? { ...input, stateRevision: latest.revision, transientRetryCount: latest.attempt.transientRetryCount }
      : input;
    return { ...resultInput, kind: "awaiting-human", reason: error instanceof Error ? error.message : String(error), ...(failureEvidence.length ? { failureEvidence } : {}) } as FinalStageResult;
  }
}
