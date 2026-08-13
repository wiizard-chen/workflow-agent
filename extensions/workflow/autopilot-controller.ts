import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as bd from "../bd.ts";
import {
  freshResumedAutopilotAttempt, nextAutopilotState, readAutopilotState, resolveAutopilotContext,
  validateAutopilotState, validateFinalEvidenceForPublication, writeAutopilotState, withAutopilotControllerLease, type AutopilotAttentionCategory, type AutopilotContext,
  type AutopilotEvidenceRef, type AutopilotState,
} from "./autopilot-state.ts";
import { readDeliveryManifestSnapshot, readDeliveryBinding, validateDeliveryBinding, DELIVERY_BINDING_FILE, type DeliveryBindingReceipt } from "./delivery.ts";
import {
  inspectPaneTaskRun, loadPriorReviewEvidence, runPaneDevTask, runPaneReviewTask, type EventBusLike, type PaneDevTaskResult,
  type PaneReviewTaskResult, type PaneTaskDeps, type PaneRunInspection,
} from "./pane-task-primitives.ts";
import { readPaneVerifyConfigSnapshot, withPaneConfigLease } from "./pane-config.ts";
import { resolveCurrentEpicPane, withPaneLifecycleLease, type PaneExecutionContext, type PaneRunStatus } from "./pane-execution.ts";
import { resolveEpicWorktreeLayout } from "./epic-worktrees.ts";
import { CONFIG } from "./runtime.ts";
import { decideReviewRepair } from "./review-evidence.ts";
import { readStableNoFollow, writeExclusiveJsonNoFollow } from "./safe-artifacts.ts";
import { runDeliveryFinalVerification, type DeliveryFinalVerificationDeps } from "./delivery-verification.ts";
import { captureDeliveryRuntimeAuthority } from "./delivery-authority.ts";

const DEV = "pi-workflow.dev";
const REVIEW = "pi-workflow.reviewer";
const TERMINAL_RUNS = new Set<PaneRunStatus | "absent">(["absent", "completed", "review-failed"]);
const MAX_CAS_ATTEMPTS = 5;

export interface ControllerDeps {
  resolvePane(cwd: string): PaneExecutionContext;
  resolveAutopilot(repo: string, epicId: string): AutopilotContext;
  readAutopilot(context: AutopilotContext): AutopilotState | undefined;
  writeAutopilot(context: AutopilotContext, state: AutopilotState): void;
  children(repo: string, epicId: string): bd.BdIssue[];
  show(repo: string, id: string): bd.BdIssue;
  readyTasks(repo: string): bd.BdIssue[];
  dependencyEdges(repo: string, ids: string[]): bd.DependencyEdge[];
  resolveLayout(context: PaneExecutionContext): ReturnType<typeof resolveEpicWorktreeLayout>;
  validateDelivery(args: Parameters<typeof validateDeliveryBinding>[0]): ReturnType<typeof validateDeliveryBinding>;
  readDeliverySnapshot(file: string): ReturnType<typeof readDeliveryManifestSnapshot>;
  readDeliveryBinding(file: string): ReturnType<typeof readDeliveryBinding>;
  paneStatus(context: PaneExecutionContext): Promise<any>;
  inspectRun(context: PaneExecutionContext): PaneRunInspection;
  git(command: string, args: string[], cwd: string): { status: number; stdout: string; stderr: string };
  taskDeps?: Partial<PaneTaskDeps>;
  runDev(input: Parameters<typeof runPaneDevTask>[0], deps?: Partial<PaneTaskDeps>): Promise<PaneDevTaskResult>;
  runReview(input: Parameters<typeof runPaneReviewTask>[0], deps?: Partial<PaneTaskDeps>): Promise<PaneReviewTaskResult>;
  priorReview(context: PaneExecutionContext, taskId: string): ReturnType<typeof loadPriorReviewEvidence>;
  capabilityContext(): ExtensionCommandContext;
  deliveryFinalDeps?: Partial<DeliveryFinalVerificationDeps>;
  finalStage?(context: AutopilotContext, state: AutopilotState, input: FinalStageInput, reserveTransientRetry: (input: FinalStageInput) => FinalStageInput): Promise<FinalStageResult> | FinalStageResult;
  validateFinalPublication(state: AutopilotState, context: AutopilotContext, deps: { paneStatus(): Promise<unknown>; inspectRun(): any; validateReviewerPreflight?: Parameters<typeof validateFinalEvidenceForPublication>[2]["validateReviewerPreflight"] }): Promise<void>;
  validateFinalState(state: AutopilotState, context: AutopilotContext): void;
  id(): string;
  now(): string;
  comment(repo: string, id: string, text: string): void;
  latestComment(repo: string, id: string): string;
  withControllerLease<T>(context: AutopilotContext, fn: () => Promise<T>): Promise<T>;
  withPaneLifecycleLease<T>(context: PaneExecutionContext, fn: () => Promise<T> | T): Promise<T>;
  withPaneConfigLease<T>(context: PaneExecutionContext, fn: () => Promise<T> | T): Promise<T>;
}

export interface FinalStageInput {
  schemaVersion: 1;
  initialStateRevision: number;
  stateRevision: number;
  initialTransientRetryCount: number;
  transientRetryCount: number;
  controllerAttemptId: string;
  epicId: string;
  deliveryManifestSha256: string;
  deliveryBindingSha256: string;
  prdSha256: string;
  mainHead: string;
  worktreeHead: string;
}

export interface FinalStageResult extends FinalStageInput {
  kind: "awaiting-human" | "complete-awaiting-close";
  reason?: string;
  evidence?: AutopilotState["finalEvidence"];
  failureEvidence?: AutopilotEvidenceRef[];
  runtimeFingerprint?: { pane: Record<string, unknown>; active: Record<string, unknown>; digest: string };
}

export interface ControllerResult {
  ok: boolean;
  phase?: AutopilotState["phase"];
  epicId?: string;
  taskId?: string;
  summary: string;
  error?: string;
  authoritativeControl?: "pause" | "stop";
  guidance?: string;
}

interface AttentionReceiptV1 {
  schemaVersion: 1;
  kind: "controller-attention" | "decision-attempt";
  receiptId: string;
  createdAt: string;
  category: AutopilotAttentionCategory;
  reason: string;
  failureClass?: string;
  controllerAttemptId?: string;
  taskId?: string;
  role?: "dev" | "review" | "controller" | "final";
  runId?: string;
  childRunId?: string;
  paneStatus: string;
  delegation?: unknown;
  preHead?: string;
  postHead?: string;
  preClean?: boolean;
  postClean?: boolean;
  artifacts: unknown;
  reviewFingerprint?: string;
  repairDecision?: unknown;
  activeRun?: unknown;
  authority?: unknown;
  priorAttention?: AutopilotEvidenceRef[];
  priorEvidenceDigest?: string;
  decision?: string;
  decisionReceipt?: string;
  partialStage?: string;
}

function finalStageInput(state: AutopilotState, mainHead: string, worktreeHead: string): FinalStageInput {
  if (!state.attempt || !state.deliveryManifestSha256 || !state.deliveryBindingSha256) throw new Error("final stage input lacks authoritative identity");
  return {
    schemaVersion: 1, initialStateRevision: state.revision, stateRevision: state.revision,
    initialTransientRetryCount: state.attempt.transientRetryCount, transientRetryCount: state.attempt.transientRetryCount,
    controllerAttemptId: state.attempt.runToAttentionId,
    epicId: state.epicId, deliveryManifestSha256: state.deliveryManifestSha256,
    deliveryBindingSha256: state.deliveryBindingSha256, prdSha256: state.prdSha256, mainHead, worktreeHead,
  };
}
function validFinalStageResult(value: unknown, expected: FinalStageInput): value is FinalStageResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  const allowed = new Set([...Object.keys(expected), "kind", "reason", "evidence", "failureEvidence", "runtimeFingerprint"]);
  if (Object.keys(result).some((key) => !allowed.has(key)) || !["awaiting-human", "complete-awaiting-close"].includes(String(result.kind))) return false;
  const immutable = ["schemaVersion", "initialStateRevision", "initialTransientRetryCount", "controllerAttemptId", "epicId", "deliveryManifestSha256", "deliveryBindingSha256", "prdSha256", "mainHead", "worktreeHead"];
  for (const key of immutable) if (result[key] !== (expected as any)[key]) return false;
  if (!Number.isInteger(result.stateRevision) || !Number.isInteger(result.transientRetryCount)
    || Number(result.stateRevision) < expected.stateRevision || Number(result.transientRetryCount) < expected.transientRetryCount
    || Number(result.transientRetryCount) > 2
    || Number(result.stateRevision) - expected.stateRevision !== Number(result.transientRetryCount) - expected.transientRetryCount) return false;
  if (result.reason !== undefined && (typeof result.reason !== "string" || !result.reason)) return false;
  if (result.failureEvidence !== undefined && (!Array.isArray(result.failureEvidence) || result.failureEvidence.some((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return true;
    const ref = item as Record<string, unknown>;
    return typeof ref.kind !== "string" || !ref.kind || (ref.path !== undefined && (typeof ref.path !== "string" || !path.isAbsolute(ref.path)))
      || (ref.sha256 !== undefined && (typeof ref.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(ref.sha256)))
      || (ref.runId !== undefined && (typeof ref.runId !== "string" || !ref.runId));
  }))) return false;
  if (result.kind === "complete-awaiting-close" && (!result.evidence || !result.runtimeFingerprint)) return false;
  return true;
}

function defaultDeps(): ControllerDeps {
  return {
    resolvePane: (cwd) => resolveCurrentEpicPane(cwd),
    resolveAutopilot: (repo, epicId) => resolveAutopilotContext(repo, epicId),
    readAutopilot: (context) => readAutopilotState(context),
    writeAutopilot: (context, state) => writeAutopilotState(context, state),
    children: (repo, epicId) => bd.children(repo, epicId),
    show: (repo, id) => bd.show(repo, id),
    readyTasks: (repo) => bd.readyTasks(repo),
    dependencyEdges: (repo, ids) => bd.dependencyEdges(repo, ids),
    resolveLayout: (context) => resolveEpicWorktreeLayout(context.repositoryRoot, context.epicId, { worktreeRoot: context.worktreeBase }),
    validateDelivery: (args) => validateDeliveryBinding(args),
    readDeliverySnapshot: (file) => readDeliveryManifestSnapshot(file),
    readDeliveryBinding: (file) => readDeliveryBinding(file),
    paneStatus: async (context) => (await (await import("./project-pane-api.ts")).loadProjectPanesApi()).getProjectPaneStatus({ cwd: context.worktreePath }),
    inspectRun: (context) => inspectPaneTaskRun(context),
    git: (command, args, cwd) => {
      const result = spawnSync(command, ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    },
    runDev: (input, deps) => runPaneDevTask(input, deps),
    runReview: (input, deps) => runPaneReviewTask(input, deps),
    priorReview: (context, taskId) => loadPriorReviewEvidence(context, taskId),
    capabilityContext: () => ({ sessionManager: { getSessionId: () => process.env.PI_SUBAGENT_PARENT_SESSION } } as unknown as ExtensionCommandContext),
    validateFinalPublication: (state, context, publicationDeps) => validateFinalEvidenceForPublication(state, context, publicationDeps),
    validateFinalState: (state, context) => { validateAutopilotState(state, context); },
    id: () => randomUUID(),
    now: () => new Date().toISOString(),
    comment: (repo, id, text) => bd.comment(repo, id, text),
    latestComment: (repo, id) => bd.latestComment(repo, id),
    withControllerLease: (context, fn) => withAutopilotControllerLease({ ...context, lockPath: path.join(context.runtimeRoot, "controller-run.lock") }, fn),
    withPaneLifecycleLease: (context, fn) => withPaneLifecycleLease(context, fn),
    withPaneConfigLease: (context, fn) => Promise.resolve(withPaneConfigLease(context, fn)),
  };
}
function depsWith(overrides: Partial<ControllerDeps>): ControllerDeps { return { ...defaultDeps(), ...overrides }; }
function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function bounded(value: unknown, maximum = 4096): string { return String(value ?? "unknown").slice(0, maximum); }
function isStale(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as { code?: unknown }).code === "STALE_REVISION";
}
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
function sha256Canonical(value: unknown): string { return createHash("sha256").update(canonicalJson(value)).digest("hex"); }

function mutateLatest(
  context: AutopilotContext,
  deps: ControllerDeps,
  mutation: (latest: AutopilotState) => AutopilotState | undefined,
): AutopilotState {
  let stale: unknown;
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const latest = deps.readAutopilot(context);
    if (!latest) throw new Error("autopilot state missing");
    const next = mutation(latest);
    if (!next) return latest;
    try { deps.writeAutopilot(context, next); return next; }
    catch (error) { if (!isStale(error)) throw error; stale = error; }
  }
  throw stale ?? new Error("autopilot CAS retry budget exhausted");
}

function categoryForFailure(failureClass: string): AutopilotAttentionCategory {
  if (["dirty-or-mutated", "active-run-unsafe", "precondition", "provenance", "claim-failed"].includes(failureClass)) return "identity-drift";
  if (["integration-failed", "partial-cleanup", "beads-finalization"].includes(failureClass)) return "integration";
  if (["transport-ambiguous", "timeout", "interrupted", "aborted", "provider-transport-pre-mutation"].includes(failureClass)) return "provider";
  return "verification";
}
function receiptDirectory(context: AutopilotContext): string {
  const root = fs.lstatSync(context.runtimeRoot);
  if (!root.isDirectory() || root.isSymbolicLink() || fs.realpathSync(context.runtimeRoot) !== path.resolve(context.runtimeRoot)) throw new Error(`unsafe runtime root:${context.runtimeRoot}`);
  const dir = path.join(context.runtimeRoot, "controller-attention");
  try { fs.mkdirSync(dir, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== path.resolve(dir)) throw new Error(`unsafe attention receipt directory:${dir}`);
  return dir;
}
function persistReceipt(context: AutopilotContext, deps: ControllerDeps, receipt: Omit<AttentionReceiptV1, "schemaVersion" | "receiptId" | "createdAt">): AutopilotEvidenceRef {
  const receiptId = deps.id();
  const file = path.join(receiptDirectory(context), `${receiptId}.json`);
  const stable = writeExclusiveJsonNoFollow(file, { schemaVersion: 1, receiptId, createdAt: deps.now(), ...receipt });
  return { kind: receipt.kind, path: file, sha256: stable.sha256, runId: receiptId };
}
function attentionEvidenceDigest(attention: NonNullable<AutopilotState["attention"]>): string {
  return sha256Canonical(attention);
}
function validateAttentionHistory(context: AutopilotContext, state: AutopilotState): void {
  if (!state.attention || state.attention.evidence.length === 0) throw new Error("awaiting-human lacks durable attention evidence");
  let prior: AutopilotEvidenceRef[] = [];
  for (const ref of state.attention.evidence) {
    if (!ref.path || !ref.sha256 || !ref.runId || path.dirname(ref.path) !== path.join(context.runtimeRoot, "controller-attention")) throw new Error("attention evidence ref is not canonical");
    const read = readStableNoFollow(ref.path, "attention receipt", path.dirname(ref.path));
    if (read.sha256 !== ref.sha256) throw new Error("attention receipt hash drift");
    const value = JSON.parse(read.bytes.toString("utf8"));
    if (value?.schemaVersion !== 1 || value?.kind !== ref.kind || value?.receiptId !== ref.runId) throw new Error("attention receipt provenance invalid");
    if (ref.kind === "controller-attention") {
      if (JSON.stringify(value.priorAttention ?? []) !== JSON.stringify(prior)
        || value.priorEvidenceDigest !== sha256Canonical(prior)) throw new Error("controller attention evidence chain invalid");
    } else if (ref.kind !== "decision-attempt") throw new Error(`unsupported attention evidence kind:${ref.kind}`);
    prior.push(ref);
  }
}
function resultReceipt(
  state: AutopilotState,
  category: AutopilotAttentionCategory,
  reason: string,
  result?: any,
  extra: Partial<AttentionReceiptV1> = {},
): Omit<AttentionReceiptV1, "schemaVersion" | "receiptId" | "createdAt"> {
  const delegation = result?.delegation;
  return {
    kind: "controller-attention", category, reason: bounded(reason), failureClass: result?.failureClass,
    controllerAttemptId: state.attempt?.runToAttentionId, taskId: result?.taskId ?? state.attempt?.currentTaskId,
    role: result?.kind === "review" ? "review" : result?.kind === "dev" ? "dev" : "controller",
    runId: result?.runId, childRunId: result?.childRunId, paneStatus: result?.paneStatus ?? "absent",
    delegation, preHead: delegation?.preHead, postHead: delegation?.postHead, preClean: delegation?.preClean, postClean: delegation?.postClean,
    artifacts: result?.artifacts ?? {}, reviewFingerprint: result?.fingerprint, activeRun: result?.observedRun,
    priorAttention: state.attention?.evidence ?? [], priorEvidenceDigest: sha256Canonical(state.attention?.evidence ?? []),
    ...extra,
  };
}
function writeAttention(
  context: AutopilotContext,
  category: AutopilotAttentionCategory,
  reason: string,
  deps: ControllerDeps,
  options: { control?: "pause" | "stop"; result?: any; extra?: Partial<AttentionReceiptV1>; preserveControl?: boolean } = {},
): AutopilotState {
  return mutateLatest(context, deps, (latest) => {
    if (latest.phase !== "running" && latest.phase !== "prepared-awaiting-go" && latest.phase !== "awaiting-human") throw new Error(`cannot write attention from ${latest.phase}`);
    if (latest.phase === "awaiting-human" && !options.control && latest.attention?.category === category && latest.attention.reason === bounded(reason)) return undefined;
    if (latest.control?.request && !options.control) {
      const request = latest.control.request;
      category = request === "pause" ? "pause-requested" : "stop-requested";
      reason = latest.control.reason;
      options.control = request;
    }
    const receipt = persistReceipt(context, deps, resultReceipt(latest, category, reason, options.result, options.extra));
    return nextAutopilotState(latest, {
      phase: "awaiting-human", suspendedPhase: latest.phase === "awaiting-human" ? latest.suspendedPhase : latest.phase,
      attention: { category, reason: bounded(reason), evidence: [...(latest.attention?.evidence ?? []), receipt] },
      ...(options.control ? { control: { request: options.control, requestedAt: deps.now(), reason: bounded(reason) } } : options.preserveControl ? {} : { control: undefined }),
    }, deps.now());
  });
}
function attentionControllerResult(context: AutopilotContext, state: AutopilotState, reason: string): ControllerResult {
  return { ok: false, phase: state.phase, epicId: context.epicId, taskId: state.attempt?.currentTaskId, summary: `awaiting-human:${reason}`, error: reason };
}

function normalizedFinalFingerprint(status: any, active: PaneRunInspection, context: PaneExecutionContext): { pane: Record<string, unknown>; active: Record<string, unknown>; digest: string } {
  return captureDeliveryRuntimeAuthority(status, context as AutopilotContext, active) as unknown as { pane: Record<string, unknown>; active: Record<string, unknown>; digest: string };
}

function assertOwnedPane(status: any, context: PaneExecutionContext): void {
  const data = status?.data;
  const paneIds = [data?.binding?.paneId, data?.runtime?.paneId].filter(Boolean);
  if (!status?.ok || data?.state !== "open" || data?.ownership !== "verified" || data.projectRoot !== context.worktreePath
    || data.binding?.projectRoot !== context.worktreePath || paneIds.length !== 2 || new Set(paneIds).size !== 1
    || data.runtime?.agentStatus !== "idle") {
    throw new Error(`pane role boundary unsafe:state=${data?.state ?? "unknown"},ownership=${data?.ownership ?? "unknown"},root=${data?.projectRoot ?? "missing"},paneIds=${paneIds.join(",") || "missing"},agent=${data?.runtime?.agentStatus ?? "unknown"}`);
  }
}
function assertCleanHead(deps: ControllerDeps, context: PaneExecutionContext): string {
  const head = deps.git("git", ["rev-parse", "HEAD"], context.worktreePath);
  if (head.status !== 0 || !/^[0-9a-f]{40}$/.test(head.stdout.trim())) throw new Error(`worktree HEAD unavailable:${head.stderr.trim()}`);
  const clean = deps.git("git", ["status", "--porcelain=v1", "--untracked-files=all", "--", ".", ":(exclude).pi-subagents", ":(exclude).pi-subagents/**"], context.worktreePath);
  if (clean.status !== 0 || clean.stdout.trim()) throw new Error(`worktree is not clean:${clean.stdout.trim() || clean.stderr.trim()}`);
  return head.stdout.trim();
}
function exactIssue(a: bd.BdIssue, b: bd.BdIssue): boolean {
  return a.id === b.id && a.issue_type === b.issue_type && a.status === b.status && (a.assignee ?? null) === (b.assignee ?? null);
}
function canonicalFrontier(deps: ControllerDeps, context: PaneExecutionContext, snapshot: NonNullable<ReturnType<typeof readDeliveryManifestSnapshot>>): { children: bd.BdIssue[]; task?: bd.BdIssue } {
  const expectedIds = snapshot.manifest.tasks.map((task) => task.id);
  const expected = new Set(expectedIds);
  const children = deps.children(context.repositoryRoot, context.epicId);
  const tasks = children.filter((item) => item.issue_type === "task");
  if (tasks.length !== expectedIds.length || new Set(tasks.map((item) => item.id)).size !== tasks.length || tasks.some((item) => !expected.has(item.id))) {
    throw new Error("delivery child task set/identity drift");
  }
  for (const child of tasks) {
    const shown = deps.show(context.repositoryRoot, child.id);
    if (!exactIssue(child, shown)) throw new Error(`children/show authority drift:${child.id}`);
    if (shown.status === "open" && ![DEV, REVIEW].includes(shown.assignee ?? "")) throw new Error(`unsupported open task assignee:${shown.id}:${shown.assignee ?? "unassigned"}`);
  }
  const relevantReady = deps.readyTasks(context.repositoryRoot).filter((item) => expected.has(item.id));
  if (new Set(relevantReady.map((item) => item.id)).size !== relevantReady.length) throw new Error("duplicate ready task entry");
  for (const ready of relevantReady) {
    const child = tasks.find((item) => item.id === ready.id);
    const shown = deps.show(context.repositoryRoot, ready.id);
    if (!child || !exactIssue(child, ready) || !exactIssue(ready, shown) || ready.status !== "open" || ready.issue_type !== "task" || ![DEV, REVIEW].includes(ready.assignee ?? "")) {
      throw new Error(`ready/children/show authority drift:${ready.id}`);
    }
  }
  const readyById = new Map(relevantReady.map((item) => [item.id, item]));
  const task = expectedIds.map((id) => readyById.get(id)).find(Boolean);
  return { children: tasks, task };
}
function terminalBoundaryKind(active: PaneRunInspection, previous: bd.BdIssue): "advance" | "same-task" {
  if (!active.runId || !active.taskId || !active.kind || !active.controllerAttemptId || active.taskId !== previous.id || !active.commitSha || !/^[0-9a-f]{40}$/.test(active.commitSha)) {
    throw new Error("terminal active run provenance is incomplete");
  }
  if (active.kind === "review" && active.paneStatus === "completed" && previous.status === "closed" && previous.assignee === REVIEW) return "advance";
  if (active.kind === "review" && active.paneStatus === "review-failed" && previous.status === "open" && previous.assignee === DEV) return "same-task";
  if (active.kind === "dev" && active.paneStatus === "completed" && previous.status === "open" && previous.assignee === REVIEW) return "same-task";
  throw new Error(`terminal active run transition mismatch:${active.kind}/${active.paneStatus}->${previous.status}/${previous.assignee ?? "unassigned"}`);
}
function assertActiveController(active: PaneRunInspection, state: AutopilotState): void {
  if (!state.attempt || (active.controllerAttemptId !== state.attempt.runToAttentionId && active.controllerAttemptId !== state.attempt.previousControllerAttemptId)) {
    throw new Error("terminal active run belongs to a foreign controller");
  }
}

export async function reconcileBeforeRole(
  context: PaneExecutionContext,
  _state: AutopilotState,
  depsInput: ControllerDeps,
): Promise<{ state: AutopilotState; task?: bd.BdIssue; snapshot: NonNullable<ReturnType<typeof readDeliveryManifestSnapshot>>; children: bd.BdIssue[]; active: PaneRunInspection }> {
  const deps = depsInput;
  const auto = deps.resolveAutopilot(context.repositoryRoot, context.epicId);
  const latest = deps.readAutopilot(auto);
  if (!latest || !["running", "awaiting-human"].includes(latest.phase) || (latest.phase === "awaiting-human" && latest.suspendedPhase !== "running")) throw new Error("authoritative autopilot state is not suspended-running/running");
  const layout = deps.resolveLayout(context);
  const snapshot = deps.readDeliverySnapshot(path.join(auto.runtimeRoot, "delivery.json"));
  if (!snapshot || snapshot.sha256 !== latest.deliveryManifestSha256 || snapshot.manifest.status !== "complete") throw new Error("delivery manifest missing or hash drift");
  const binding = deps.readDeliveryBinding(path.join(auto.runtimeRoot, DELIVERY_BINDING_FILE));
  if (!binding) throw new Error("delivery binding missing");
  const children = deps.children(context.repositoryRoot, context.epicId);
  const edges = deps.dependencyEdges(context.repositoryRoot, snapshot.manifest.tasks.map((task) => task.id));
  const main = deps.git("git", ["rev-parse", "HEAD"], context.repositoryRoot);
  if (main.status !== 0 || !/^[0-9a-f]{40}$/.test(main.stdout.trim())) throw new Error("canonical main HEAD unavailable");
  const worktreeHead = assertCleanHead(deps, context);
  deps.validateDelivery({ manifest: snapshot.manifest, layout, repositoryRoot: context.repositoryRoot, children, dependencyEdges: edges, head: main.stdout.trim(), worktreeHead, receipt: binding as DeliveryBindingReceipt, manifestSha256: snapshot.sha256 });
  assertOwnedPane(await deps.paneStatus(context), context);
  const frontier = canonicalFrontier(deps, context, snapshot);
  const active = deps.inspectRun(context);
  if (!TERMINAL_RUNS.has(active.paneStatus as any)) throw new Error(`active pane run is unresolved:${active.paneStatus}`);
  let reconciled = latest;
  const priorTaskId = latest.attempt?.currentTaskId;
  if (active.paneStatus !== "absent") {
    assertActiveController(active, latest);
    if (active.taskId !== priorTaskId) {
      const completedPrior = frontier.children.find((item) => item.id === active.taskId);
      if (!completedPrior || terminalBoundaryKind(active, completedPrior) !== "advance") throw new Error("terminal active run is not a proven previously advanced task");
      if (priorTaskId !== undefined && priorTaskId !== frontier.task?.id) throw new Error("advanced current task no longer matches canonical frontier");
    } else {
      if (!priorTaskId) throw new Error("terminal active run exists without durable current task");
      const previous = frontier.children.find((item) => item.id === priorTaskId);
      if (!previous) throw new Error(`durable current task is outside delivery:${priorTaskId}`);
      const boundary = terminalBoundaryKind(active, previous);
      if (boundary === "advance") {
        reconciled = mutateLatest(auto, deps, (current) => {
          if (current.revision !== latest.revision || current.phase !== latest.phase || !current.attempt || current.attempt.currentTaskId !== priorTaskId) throw new Error("task-boundary CAS lost authority");
          return nextAutopilotState(current, { attempt: { ...current.attempt, currentTaskId: undefined, repairCount: 0, transientRetryCount: 0, issueFingerprint: undefined, consecutiveFingerprint: undefined, consecutiveCount: undefined } }, deps.now());
        });
      } else if (frontier.task?.id !== priorTaskId) throw new Error(`same-task terminal boundary lost ready task:${priorTaskId}`);
    }
  } else if (priorTaskId && (latest.attempt?.devAttempt !== 0 || latest.attempt?.reviewAttempt !== 0)) {
    throw new Error("durable current task lacks terminal active run evidence");
  }
  return { state: reconciled, task: frontier.task, snapshot, children: frontier.children, active };
}

function allClosed(children: bd.BdIssue[]): boolean { return children.length > 0 && children.every((item) => item.status === "closed"); }

async function launchOneRole(
  context: PaneExecutionContext,
  expectedTaskId: string,
  events: EventBusLike,
  deps: ControllerDeps,
  repairFeedback?: any,
): Promise<{ kind: "continue" | "attention"; result?: ControllerResult; repairFeedback?: any }> {
  const auto = deps.resolveAutopilot(context.repositoryRoot, context.epicId);
  const authority = await reconcileBeforeRole(context, deps.readAutopilot(auto)!, deps);
  const task = authority.task;
  if (!task || task.id !== expectedTaskId) throw new Error(`canonical task changed before launch:${expectedTaskId}->${task?.id ?? "none"}`);
  const running = mutateLatest(auto, deps, (latest) => {
    if (latest.phase !== "running" || !latest.attempt) throw new Error("role launch requires running attempt");
    if (latest.control?.request) return undefined;
    const changedTask = task.id !== latest.attempt.currentTaskId;
    if (changedTask && latest.attempt.currentTaskId !== undefined) throw new Error(`role launch task identity drift:${latest.attempt.currentTaskId}->${task.id}`);
    return nextAutopilotState(latest, { attempt: {
      ...latest.attempt, currentTaskId: task.id,
      devAttempt: latest.attempt.devAttempt + (task.assignee === DEV ? 1 : 0),
      reviewAttempt: latest.attempt.reviewAttempt + (task.assignee === REVIEW ? 1 : 0),
      ...(changedTask ? { repairCount: 0, issueFingerprint: undefined, consecutiveFingerprint: undefined, consecutiveCount: undefined, transientRetryCount: 0 } : {}),
    } }, deps.now());
  });
  if (running.phase !== "running" || running.control?.request) return { kind: "continue" };

  if (task.assignee === DEV) {
    const result = await deps.runDev({ context, events, taskId: task.id, controllerAttemptId: running.attempt!.runToAttentionId, ...(repairFeedback ? { retryFeedback: repairFeedback } : {}) }, deps.taskDeps);
    if (result.outcome === "integrated") return { kind: "continue" };
    return handleOperationalFailure(context, running, result, events, deps);
  }
  if (task.assignee !== REVIEW) throw new Error(`unsupported canonical task assignee:${task.assignee ?? "unassigned"}`);
  const prior = deps.priorReview(context, task.id);
  const result = await deps.runReview({ context, events, taskId: task.id, controllerAttemptId: running.attempt!.runToAttentionId, ...(prior ? { previousReviewEvidence: prior } : {}) }, deps.taskDeps);
  if (result.outcome === "passed") return { kind: "continue" };
  if (result.outcome === "review-failed") {
    const fingerprintState = mutateLatest(auto, deps, (latest) => {
      if (latest.phase !== "running" || !latest.attempt) throw new Error("review fingerprint write requires running attempt");
      if (latest.control?.request) return undefined;
      const count = latest.attempt.consecutiveFingerprint === result.fingerprint ? (latest.attempt.consecutiveCount ?? 0) + 1 : 1;
      return nextAutopilotState(latest, { attempt: { ...latest.attempt, issueFingerprint: result.fingerprint, consecutiveFingerprint: result.fingerprint, consecutiveCount: count } }, deps.now());
    });
    if (fingerprintState.control?.request) return { kind: "continue" };
    const count = fingerprintState.attempt!.consecutiveCount!;
    const decision = decideReviewRepair({
      repairCount: fingerprintState.attempt!.repairCount,
      fingerprints: Array.from({ length: count }, () => result.fingerprint),
      maxRepairRounds: CONFIG.execute?.maxReviewRepairRounds ?? 3,
      sameIssueStopAfter: CONFIG.execute?.sameIssueStopAfter ?? 2,
    });
    if (!decision.allowRepair) {
      const attention = writeAttention(auto, "verification", `review repair ${decision.reason} for ${task.id}`, deps, { result, extra: { repairDecision: decision } });
      return { kind: "attention", result: attentionControllerResult(auto, attention, attention.attention!.reason) };
    }
    const repaired = mutateLatest(auto, deps, (latest) => {
      if (latest.phase !== "running" || !latest.attempt) throw new Error("repair count write requires running attempt");
      if (latest.control?.request) return undefined;
      return nextAutopilotState(latest, { attempt: { ...latest.attempt, repairCount: latest.attempt.repairCount + 1 } }, deps.now());
    });
    if (repaired.control?.request) return { kind: "continue" };
    return { kind: "continue", repairFeedback: result.review };
  }
  return handleOperationalFailure(context, running, result, events, deps);
}

function handleOperationalFailure(
  context: PaneExecutionContext,
  _roleSnapshot: AutopilotState,
  result: Extract<PaneDevTaskResult | PaneReviewTaskResult, { outcome: "failed" }>,
  _events: EventBusLike,
  deps: ControllerDeps,
): { kind: "continue" | "attention"; result?: ControllerResult } {
  const auto = deps.resolveAutopilot(context.repositoryRoot, context.epicId);
  const state = deps.readAutopilot(auto)!;
  if (state.control?.request) {
    const attention = writeAttention(auto, state.control.request === "pause" ? "pause-requested" : "stop-requested", state.control.reason, deps, { control: state.control.request, result });
    return { kind: "attention", result: { ok: true, phase: attention.phase, epicId: context.epicId, taskId: attention.attempt?.currentTaskId, summary: `${state.control.request} effective at safe role boundary; operational failure evidence preserved` } };
  }
  const attention = writeAttention(auto, categoryForFailure(result.failureClass), result.message, deps, { result });
  return { kind: "attention", result: attentionControllerResult(auto, attention, result.message) };
}

export async function runToAttention(cwd: string, events: EventBusLike, overrides: Partial<ControllerDeps> = {}): Promise<ControllerResult> {
  const deps = depsWith(overrides);
  const context = deps.resolvePane(cwd);
  const auto = deps.resolveAutopilot(context.repositoryRoot, context.epicId);
  return deps.withControllerLease(auto, () => runToAttentionUnlocked(cwd, events, deps));
}

async function runSerialLoop(context: PaneExecutionContext, events: EventBusLike, deps: ControllerDeps): Promise<ControllerResult> {
  const auto = deps.resolveAutopilot(context.repositoryRoot, context.epicId);
  let repairFeedback: any;
  while (true) {
    const current = deps.readAutopilot(auto)!;
    const authority = await reconcileBeforeRole(context, current, deps);
    if (authority.state.control?.request) {
      const request = authority.state.control.request;
      const next = writeAttention(auto, request === "pause" ? "pause-requested" : "stop-requested", authority.state.control.reason, deps, { control: request });
      return { ok: true, phase: next.phase, epicId: context.epicId, taskId: next.attempt?.currentTaskId, summary: `${request} effective at safe role boundary` };
    }
    if (allClosed(authority.children)) {
      const mainBefore = deps.git("git", ["rev-parse", "HEAD"], context.repositoryRoot).stdout.trim();
      const worktreeBefore = deps.git("git", ["rev-parse", "HEAD"], context.worktreePath).stdout.trim();
      const input = finalStageInput(authority.state, mainBefore, worktreeBefore);
      const initialFinalFingerprint = normalizedFinalFingerprint(await deps.paneStatus(context), authority.active, context);
      const reserveTransientRetry = (previous: FinalStageInput): FinalStageInput => {
        const reserved = mutateLatest(auto, deps, (latest) => {
          if (latest.revision !== previous.stateRevision || latest.phase !== "running" || latest.control?.request || !latest.attempt
            || latest.attempt.runToAttentionId !== previous.controllerAttemptId || latest.attempt.transientRetryCount !== previous.transientRetryCount
            || latest.attempt.transientRetryCount >= 2) throw new Error("final reviewer durable retry reservation lost authority or exhausted");
          return nextAutopilotState(latest, { attempt: { ...latest.attempt, transientRetryCount: latest.attempt.transientRetryCount + 1 } }, deps.now());
        });
        return { ...previous, stateRevision: reserved.revision, transientRetryCount: reserved.attempt!.transientRetryCount };
      };
      const final = await (deps.finalStage
        ? deps.finalStage(auto, authority.state, input, reserveTransientRetry)
        : runDeliveryFinalVerification(auto, authority.state, input, events, { ...deps.deliveryFinalDeps, capabilityContext: deps.capabilityContext, reserveTransientRetry }));
      if (!validFinalStageResult(final, input)) {
        const attention = writeAttention(auto, "verification", "E41.5 final stage returned malformed or identity-unbound evidence", deps, { extra: { role: "final", authority: input } });
        return attentionControllerResult(auto, attention, attention.attention!.reason);
      }
      let post: Awaited<ReturnType<typeof reconcileBeforeRole>>;
      try { post = await reconcileBeforeRole(context, authority.state, deps); }
      catch (error) {
        const attention = writeAttention(auto, "identity-drift", `E41.5 postflight reconciliation failed:${errorText(error)}`, deps, { extra: { role: "final", authority: input } });
        return attentionControllerResult(auto, attention, attention.attention!.reason);
      }
      const latest = deps.readAutopilot(auto)!;
      const mainAfter = deps.git("git", ["rev-parse", "HEAD"], context.repositoryRoot).stdout.trim();
      const worktreeAfter = deps.git("git", ["rev-parse", "HEAD"], context.worktreePath).stdout.trim();
      const postFinalFingerprint = normalizedFinalFingerprint(await deps.paneStatus(context), post.active, context);
      if (!allClosed(post.children) || post.task || canonicalJson(postFinalFingerprint) !== canonicalJson(initialFinalFingerprint)
        || (final.runtimeFingerprint !== undefined && canonicalJson(final.runtimeFingerprint) !== canonicalJson(initialFinalFingerprint))
        || latest.revision !== final.stateRevision || latest.phase !== "running" || latest.control?.request
        || latest.attempt?.runToAttentionId !== final.controllerAttemptId || latest.attempt?.transientRetryCount !== final.transientRetryCount
        || mainAfter !== input.mainHead || worktreeAfter !== input.worktreeHead) {
        const attention = writeAttention(auto, "identity-drift", "E41.5 authority drifted during final verification", deps, { extra: { role: "final", authority: { input, mainAfter, worktreeAfter, stateRevision: latest.revision } } });
        return attentionControllerResult(auto, attention, attention.attention!.reason);
      }
      if (final.kind === "complete-awaiting-close" && final.evidence && final.runtimeFingerprint) {
        return deps.withPaneLifecycleLease(context, () => deps.withPaneConfigLease(context, async () => {
          try {
            const candidate = nextAutopilotState(deps.readAutopilot(auto)!, { phase: "complete-awaiting-close", finalEvidence: final.evidence }, deps.now());
            if (candidate.revision !== final.stateRevision + 1 || candidate.attempt?.runToAttentionId !== final.controllerAttemptId
              || candidate.attempt?.transientRetryCount !== final.transientRetryCount) throw new Error("final publication candidate lost state authority");
            deps.validateFinalState(candidate, auto);
            await deps.validateFinalPublication(candidate, auto, {
              paneStatus: () => deps.paneStatus(context), inspectRun: () => deps.inspectRun(context),
              ...(deps.deliveryFinalDeps?.validatePreflight ? { validateReviewerPreflight: deps.deliveryFinalDeps.validatePreflight } : {}),
            });
            if (final.evidence!.verify?.path) {
              const config = readPaneVerifyConfigSnapshot(context);
              const verifyReceipt = JSON.parse(fs.readFileSync(final.evidence!.verify.path, "utf8"));
              if (!config || config.sha256 !== verifyReceipt.configSha256 || config.verifyCommandDigest !== verifyReceipt.verifyCommandDigest) throw new Error("final publication config authority drifted");
            }
          } catch (error) {
            const attention = writeAttention(auto, "verification", `E41.5 final evidence invalid:${errorText(error)}`, deps, { extra: { role: "final", authority: input } });
            return attentionControllerResult(auto, attention, attention.attention!.reason);
          }
          const publicationFingerprint = normalizedFinalFingerprint(await deps.paneStatus(context), deps.inspectRun(context), context);
          if (canonicalJson(publicationFingerprint) !== canonicalJson(final.runtimeFingerprint)) {
            const attention = writeAttention(auto, "identity-drift", "E41.5 async publication authority/config drifted", deps, { extra: { role: "final", authority: input } });
            return attentionControllerResult(auto, attention, attention.attention!.reason);
          }
          const complete = mutateLatest(auto, deps, (current) => {
            if (current.revision !== final.stateRevision || current.phase !== "running" || current.control?.request || current.attempt?.runToAttentionId !== final.controllerAttemptId
              || current.attempt?.transientRetryCount !== final.transientRetryCount) throw new Error("final completion CAS lost authority");
            return nextAutopilotState(current, { phase: "complete-awaiting-close", finalEvidence: final.evidence }, deps.now());
          });
          if (complete.phase !== "complete-awaiting-close" || complete.revision !== final.stateRevision + 1 || canonicalJson(complete.finalEvidence) !== canonicalJson(final.evidence)) {
            throw new Error("final completion publication did not persist exact evidence/revision");
          }
          if (complete.control?.request) return runSerialLoop(context, events, deps);
          return { ok: true, phase: complete.phase, epicId: context.epicId, summary: "all tasks closed; final evidence recorded" };
        }));
      }
      const attention = writeAttention(auto, "verification", final.reason ?? "E41.5 final stage requires human evidence", deps, { extra: { role: "final", artifacts: final.failureEvidence ?? {} } });
      return attentionControllerResult(auto, attention, attention.attention!.reason);
    }
    if (!authority.task) {
      const attention = writeAttention(auto, "identity-drift", "no stable ready task in delivery order", deps, { extra: { authority: { childIds: authority.children.map((item) => item.id) } } });
      return attentionControllerResult(auto, attention, attention.attention!.reason);
    }
    const selected = mutateLatest(auto, deps, (latest) => {
      if (latest.phase !== "running" || !latest.attempt || latest.control?.request) return undefined;
      if (latest.attempt.currentTaskId === authority.task!.id) return undefined;
      if (latest.attempt.currentTaskId !== undefined) throw new Error(`cannot select ${authority.task!.id} while ${latest.attempt.currentTaskId} remains current`);
      return nextAutopilotState(latest, { attempt: { ...latest.attempt, currentTaskId: authority.task!.id, repairCount: 0, transientRetryCount: 0, issueFingerprint: undefined, consecutiveFingerprint: undefined, consecutiveCount: undefined } }, deps.now());
    });
    if (selected.control?.request) continue;
    const step = await launchOneRole(context, authority.task.id, events, deps, repairFeedback);
    repairFeedback = step.repairFeedback;
    if (step.kind === "attention") return step.result!;
  }
}

async function runToAttentionUnlocked(cwd: string, events: EventBusLike, deps: ControllerDeps): Promise<ControllerResult> {
  let context: PaneExecutionContext | undefined;
  try {
    context = deps.resolvePane(cwd);
    const auto = deps.resolveAutopilot(context.repositoryRoot, context.epicId);
    const initial = deps.readAutopilot(auto);
    if (!initial) throw new Error("autopilot state missing");
    if (initial.phase === "running") {
      const attention = writeAttention(auto, "restart-reconciliation", "persisted running state requires explicit /wf continue restart reconciliation", deps, { extra: { activeRun: deps.inspectRun(context) } });
      return attentionControllerResult(auto, attention, attention.attention!.reason);
    }
    if (initial.phase !== "prepared-awaiting-go") throw new Error(`/wf go is illegal in ${initial.phase}; only prepared-awaiting-go may start, and awaiting-human requires /wf continue`);
    mutateLatest(auto, deps, (latest) => {
      if (latest.phase !== "prepared-awaiting-go") throw new Error(`/wf go state changed to ${latest.phase}`);
      return nextAutopilotState(latest, { phase: "running", attempt: { runToAttentionId: deps.id(), controllerAttempt: 1, devAttempt: 0, reviewAttempt: 0, repairCount: 0, transientRetryCount: 0 } }, deps.now());
    });

    return await runSerialLoop(context, events, deps);
  } catch (error) {
    const reason = errorText(error);
    if (context) {
      const auto = deps.resolveAutopilot(context.repositoryRoot, context.epicId);
      try {
        const state = deps.readAutopilot(auto);
        if (state?.phase === "running") {
          const category = state.control?.request === "pause" ? "pause-requested" : state.control?.request === "stop" ? "stop-requested" : "identity-drift";
          const attention = writeAttention(auto, category, state.control?.reason ?? reason, deps, { control: state.control?.request });
          return attentionControllerResult(auto, attention, attention.attention!.reason);
        }
      } catch { /* return the original failure without pretending a state transition */ }
    }
    const phase = context ? deps.readAutopilot(deps.resolveAutopilot(context.repositoryRoot, context.epicId))?.phase : undefined;
    return { ok: false, phase, epicId: context?.epicId, summary: `✗ /wf go: ${reason}`, error: reason };
  }
}

export async function requestControl(cwd: string, request: "pause" | "stop", reason: string, overrides: Partial<ControllerDeps> = {}): Promise<ControllerResult> {
  const deps = depsWith(overrides);
  const context = deps.resolvePane(cwd);
  const auto = deps.resolveAutopilot(context.repositoryRoot, context.epicId);
  const active = deps.inspectRun(context);
  const text = bounded(reason || `operator requested ${request}`);
  if (active.paneStatus === "absent" || TERMINAL_RUNS.has(active.paneStatus as any)) {
    const current = deps.readAutopilot(auto);
    if (!current || current.phase !== "running") throw new Error(`${request} is illegal in ${current?.phase ?? "missing"}; it requires running autopilot state`);
    const next = writeAttention(auto, request === "pause" ? "pause-requested" : "stop-requested", text, deps, { control: request, extra: { activeRun: active } });
    return { ok: true, phase: next.phase, epicId: context.epicId, taskId: next.attempt?.currentTaskId, summary: `${request} effective at safe role boundary` };
  }
  const next = mutateLatest(auto, deps, (latest) => {
    if (latest.phase === "awaiting-human" && latest.control?.request === request) return undefined;
    if (latest.phase !== "running") throw new Error(`${request} is illegal in ${latest.phase}; it requires running autopilot state`);
    if (latest.control?.request) return undefined;
    return nextAutopilotState(latest, { control: { request, requestedAt: deps.now(), reason: text } }, deps.now());
  });
  if (next.control?.request && next.control.request !== request) {
    return { ok: false, phase: next.phase, epicId: context.epicId, taskId: next.attempt?.currentTaskId,
      authoritativeControl: next.control.request, guidance: `honor authoritative ${next.control.request}; do not retry conflicting ${request}`,
      summary: `${next.control.request} is authoritative; conflicting ${request} was not applied`, error: `authoritative control is ${next.control.request}` };
  }
  return { ok: true, phase: next.phase, epicId: context.epicId, taskId: next.attempt?.currentTaskId, summary: `${request} requested cooperatively; active role reaches a safe boundary before subsequent scheduling stops` };
}

function decisionComment(receiptId: string, decision: string, attention: NonNullable<AutopilotState["attention"]>): string {
  const payload = Buffer.from(JSON.stringify({ schemaVersion: 1, kind: "wf-continue-decision", receiptId, decision, attentionSha256: attentionEvidenceDigest(attention), attention })).toString("base64url");
  const sha256 = createHash("sha256").update(payload).digest("hex");
  return `wf-continue-v1:${payload}:${sha256}`;
}
function persistPartialDecision(
  auto: AutopilotContext,
  deps: ControllerDeps,
  latest: AutopilotState,
  decision: string,
  receipt: string,
  stage: string,
): void {
  const ref = persistReceipt(auto, deps, {
    kind: "decision-attempt", category: latest.attention!.category, reason: bounded(latest.attention!.reason), paneStatus: deps.inspectRun({
      epicId: latest.epicId, branch: latest.branch, repositoryRoot: latest.repositoryRoot, worktreePath: latest.worktreePath,
      worktreeBase: path.dirname(auto.runtimeRoot), runtimeRoot: auto.runtimeRoot, runsRoot: path.join(auto.runtimeRoot, "runs"), statePath: path.join(auto.runtimeRoot, "active.json"), lockPath: path.join(auto.runtimeRoot, "pane.lock"),
    }).paneStatus, artifacts: {}, priorAttention: latest.attention!.evidence, decision, decisionReceipt: receipt, partialStage: stage,
  });
  mutateLatest(auto, deps, (current) => {
    if (current.phase !== "awaiting-human" || current.revision !== latest.revision) return undefined;
    return nextAutopilotState(current, { attention: { ...current.attention!, evidence: [...current.attention!.evidence, ref] } }, deps.now());
  });
}

export async function continueAutopilot(cwd: string, decision: string, overrides: Partial<ControllerDeps> = {}, events?: EventBusLike): Promise<ControllerResult> {
  const deps = depsWith(overrides);
  const context = deps.resolvePane(cwd);
  const auto = deps.resolveAutopilot(context.repositoryRoot, context.epicId);
  if (!events) throw new Error("/wf continue requires the live foreground event bus; refusing to publish a running attempt without a schedulable controller");
  return deps.withControllerLease(auto, () => continueAutopilotUnlocked(context, decision, deps, events));
}

async function continueAutopilotUnlocked(context: PaneExecutionContext, decision: string, deps: ControllerDeps, events: EventBusLike): Promise<ControllerResult> {
  const auto = deps.resolveAutopilot(context.repositoryRoot, context.epicId);
  const latest = deps.readAutopilot(auto);
  if (!latest || latest.phase !== "awaiting-human" || latest.suspendedPhase !== "running") throw new Error(`/wf continue is illegal in ${latest?.phase ?? "missing"}; it requires authoritative awaiting-human suspended-running state`);
  if (latest.attention?.category === "stop-requested") {
    const reason = "supervised stop is terminal for this run; /wf continue cannot clear stop control or schedule another role";
    return {
      ok: false, phase: latest.phase, epicId: context.epicId, taskId: latest.attempt?.currentTaskId,
      authoritativeControl: "stop", guidance: "no further scheduling is allowed; use /wf status or explicit lifecycle handling only",
      summary: reason, error: reason,
    };
  }
  const normalized = decision.trim();
  if (!normalized) throw new Error("/wf continue <decision> requires a nonempty decision");
  if (!latest.attempt) throw new Error("awaiting-human state lacks attempt");
  validateAttentionHistory(auto, latest);
  const active = deps.inspectRun(context);
  if (!TERMINAL_RUNS.has(active.paneStatus as any)) throw new Error(`cannot continue with unresolved child:${active.paneStatus}`);
  await reconcileBeforeRole(context, latest, deps).catch((error) => { throw new Error(`continue preflight failed:${errorText(error)}`); });

  const receiptId = deps.id();
  const receipt = decisionComment(receiptId, normalized, latest.attention!);
  let stage = "before-epic";
  try {
    deps.comment(context.repositoryRoot, context.epicId, receipt); stage = "epic-written";
    if (deps.latestComment(context.repositoryRoot, context.epicId) !== receipt) throw new Error("epic decision receipt exact readback failed");
    stage = "epic-readback";
    if (latest.attempt.currentTaskId) {
      deps.comment(context.repositoryRoot, latest.attempt.currentTaskId, receipt); stage = "task-written";
      if (deps.latestComment(context.repositoryRoot, latest.attempt.currentTaskId) !== receipt) throw new Error("task decision receipt exact readback failed");
      stage = "task-readback";
    }
  } catch (error) {
    if (stage !== "before-epic") persistPartialDecision(auto, deps, latest, normalized, receipt, stage);
    throw new Error(`Beads decision receipt failed at ${stage}:${errorText(error)}`);
  }

  await reconcileBeforeRole(context, latest, deps).catch((error) => {
    persistPartialDecision(auto, deps, latest, normalized, receipt, "postflight-failed");
    throw new Error(`continue postflight failed:${errorText(error)}`);
  });
  const current = deps.readAutopilot(auto);
  if (!current || current.phase !== "awaiting-human" || current.revision !== latest.revision) {
    persistPartialDecision(auto, deps, latest, normalized, receipt, "latest-state-cas-failed");
    throw new Error("continue state changed during decision; decision attempt receipt preserved");
  }
  const next = mutateLatest(auto, deps, (authoritative) => {
    if (authoritative.phase !== "awaiting-human" || authoritative.revision !== latest.revision || !authoritative.attempt) throw new Error("continue latest-state CAS failed");
    return nextAutopilotState(authoritative, {
      phase: "running", suspendedPhase: undefined, attention: undefined, control: undefined,
      attempt: freshResumedAutopilotAttempt(authoritative.attempt, { runToAttentionId: deps.id(), currentTask: "preserve", repairCount: "preserve" }),
    }, deps.now());
  });
  if (next.phase !== "running") throw new Error("continue did not publish a fresh running attempt");
  return runSerialLoop(context, events, deps);
}

export function controllerContext(cwd: string, overrides: Partial<ControllerDeps> = {}): { context: PaneExecutionContext; state?: AutopilotState } {
  const deps = depsWith(overrides);
  const context = deps.resolvePane(cwd);
  return { context, state: deps.readAutopilot(deps.resolveAutopilot(context.repositoryRoot, context.epicId)) };
}

export { DEV, REVIEW };
