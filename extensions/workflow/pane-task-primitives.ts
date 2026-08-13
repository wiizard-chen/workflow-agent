import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as bd from "../bd.ts";
import { buildV2DevTaskPrompt } from "./dev-contract.ts";
import {
  delegateForeground, DelegationClientError, type DelegationReceipt, type DelegationRequest, type DelegationUpdate,
} from "./delegation-client.ts";
import {
  createPaneRunState, paneRunBlocksClose, readPaneRunState, updatePaneRunState, withPaneLifecycleLease, writePaneRunState,
  type PaneExecutionContext, type PaneRunState, type PaneRunStatus,
} from "./pane-execution.ts";
import { loadDelegationApi, loadProjectPanesApi, type DelegationPublicApi, type ProjectPanesApi } from "./project-pane-api.ts";
import { CONFIG, suggestedVerifyCommandRisk, workflowAgentConfig } from "./runtime.ts";
import { canonicalVerifyCommand, parseVerifyCommand } from "./verify-command.ts";
import { integrateCompletedDevRun, TaskIntegrationError, type IntegrationManifest, type TaskIntegrationResult } from "./task-integration.ts";
import { readPaneVerifyCommand } from "./pane-config.ts";
import {
  REVIEW_MAX_DESC_CHARS, REVIEW_MAX_FILE_CHARS, REVIEW_MAX_ISSUES, REVIEW_MAX_SUMMARY_CHARS,
  assertReviewEvidenceBounds, reviewIssueFingerprint, reviewEvidenceToRetryFeedback, type ReviewEvidence,
} from "./review-evidence.ts";
import { readJsonStableNoFollow, readStableNoFollow, sha256Bytes, writeExclusiveJsonNoFollow } from "./safe-artifacts.ts";

export const V2_REVIEW_CONTRACT_MARKER = "PI_WORKFLOW_V2_PANE_REVIEW_STRUCTURED_V1";

export interface EventBusLike {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
}
interface CommandResult { status: number; stdout: string; stderr: string }
interface RoleConfig { model: string; effort: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" }

export interface PaneTaskDeps {
  /** Compatibility-only; primitives take their event bus explicitly. */
  events?: EventBusLike;
  show(repo: string, id: string): bd.BdIssue;
  children(repo: string, epicId: string): bd.BdIssue[];
  readyTasks(repo: string): bd.BdIssue[];
  claim(repo: string, id: string, agent: string): boolean;
  update(repo: string, id: string, opts: bd.UpdateOpts): void;
  comment(repo: string, id: string, text: string): void;
  close(repo: string, id: string, reason?: string): void;
  loadDelegationApi(): Promise<DelegationPublicApi>;
  loadPaneApi(): Promise<ProjectPanesApi>;
  delegate(events: EventBusLike, api: DelegationPublicApi, request: DelegationRequest, options: { timeoutMs: number; signal?: AbortSignal; sessionId?: string }): Promise<DelegationReceipt>;
  roleConfig(agent: string): RoleConfig;
  verifyCommand(context: PaneExecutionContext): string;
  run(command: string, args: string[]): CommandResult;
  id(): string;
  integrate(context: PaneExecutionContext, state: PaneRunState): TaskIntegrationResult;
  lifecycleLease<T>(context: PaneExecutionContext, fn: () => Promise<T> | T): Promise<T>;
}
export type ManualTaskCommandDeps = PaneTaskDeps;

export type PaneTaskFailureClass =
  | "precondition" | "active-run-unsafe" | "claim-failed" | "provider-transport-pre-mutation" | "transport-ambiguous"
  | "timeout" | "interrupted" | "aborted" | "provenance" | "invalid-result" | "dirty-or-mutated"
  | "partial-cleanup" | "integration-failed" | "beads-finalization" | "unknown";

export interface PaneTaskArtifactRef { path: string; sha256?: string }
export interface PaneTaskArtifactRefs {
  state?: PaneTaskArtifactRef; artifactDir?: string; request?: PaneTaskArtifactRef; started?: PaneTaskArtifactRef;
  updates?: PaneTaskArtifactRef; response?: PaneTaskArtifactRef; failure?: PaneTaskArtifactRef; result?: PaneTaskArtifactRef; integration?: PaneTaskArtifactRef;
}
export interface PaneDelegationObservation {
  requestEmitted: boolean;
  startedObserved: boolean;
  childRunObserved: boolean;
  updatesObserved: boolean;
  toolActivityObserved: boolean;
  explicitProviderOrTransportFailure: boolean;
  preMutationProven: boolean;
  observedChildRunIds: string[];
  terminalStatus?: string;
  preHead?: string;
  postHead?: string;
  preClean?: boolean;
  postClean?: boolean;
}
export interface PaneRunInspection {
  paneStatus: PaneRunStatus | "absent" | "unknown";
  runId?: string;
  childRunId?: string;
  taskId?: string;
  kind?: "dev" | "review";
  controllerAttemptId?: string;
  commitSha?: string;
  artifactDir?: string;
  statePath: string;
  error?: string;
}
interface PaneTaskResultBase {
  kind: "dev" | "review"; controllerAttemptId: string; epicId: string; taskId: string;
  runId?: string; childRunId?: string; paneStatus: PaneRunStatus | "absent" | "unknown";
  artifacts: PaneTaskArtifactRefs; delegation?: PaneDelegationObservation; observedRun?: PaneRunInspection;
}
export interface PaneDevIntegratedResult extends PaneTaskResultBase {
  kind: "dev"; outcome: "integrated"; runId: string; manifest: IntegrationManifest;
}
export interface PaneReviewPassedResult extends PaneTaskResultBase {
  kind: "review"; outcome: "passed"; runId: string; review: ReviewEvidence; manifest: IntegrationManifest; fingerprint: string; closed: true;
}
export interface PaneReviewFailedResult extends PaneTaskResultBase {
  kind: "review"; outcome: "review-failed"; runId: string; review: ReviewEvidence; manifest: IntegrationManifest; fingerprint: string; closed: false;
}
export interface PaneTaskOperationalFailure extends PaneTaskResultBase {
  outcome: "failed"; failureClass: PaneTaskFailureClass; retryable: false; humanAttentionRequired: true; message: string;
}
export type PaneDevTaskResult = PaneDevIntegratedResult | PaneTaskOperationalFailure;
export type PaneReviewTaskResult = PaneReviewPassedResult | PaneReviewFailedResult | PaneTaskOperationalFailure;
export interface PaneDevTaskInput {
  context: PaneExecutionContext; events: EventBusLike; taskId: string; controllerAttemptId: string;
  retryFeedback?: ReviewEvidence; signal?: AbortSignal;
}
export interface PaneReviewTaskInput {
  context: PaneExecutionContext; events: EventBusLike; taskId: string; controllerAttemptId: string;
  previousReviewEvidence?: ReviewEvidence; signal?: AbortSignal;
}
export interface ManualTaskCommandResult {
  ok: boolean; kind: "dev" | "review"; epicId?: string; taskId?: string; runId?: string; childRunId?: string;
  status?: string; summary: string; error?: string;
}

const DEV_AGENT = "pi-workflow.dev";
const REVIEW_AGENT = "pi-workflow.reviewer";
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const defaultLifecycleLease = <T>(context: PaneExecutionContext, fn: () => Promise<T> | T): Promise<T> => withPaneLifecycleLease(context, fn);
const defaultBaseDeps = {
  show: (repo: string, id: string) => bd.show(repo, id), children: (repo: string, epicId: string) => bd.children(repo, epicId),
  readyTasks: (repo: string) => bd.readyTasks(repo), claim: (repo: string, id: string, agent: string) => bd.claimAssignedRole(repo, id, agent),
  update: (repo: string, id: string, opts: bd.UpdateOpts) => bd.update(repo, id, opts),
  comment: (repo: string, id: string, text: string) => bd.comment(repo, id, text), close: (repo: string, id: string, reason?: string) => bd.close(repo, id, reason),
  loadDelegationApi: () => loadDelegationApi(), loadPaneApi: () => loadProjectPanesApi(),
  delegate: (events: EventBusLike, api: DelegationPublicApi, request: DelegationRequest, options: { timeoutMs: number; signal?: AbortSignal; sessionId?: string }) =>
    delegateForeground(events as any, api, request, options),
  roleConfig: (agent: string) => workflowAgentConfig(agent) as RoleConfig,
  verifyCommand: (context: PaneExecutionContext) => readPaneVerifyCommand(context) ?? CONFIG.build.verifyCommand,
  run: (command: string, args: string[]) => {
    const result = spawnSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.error?.message ?? result.stderr ?? "" };
  },
  id: () => randomUUID(),
  integrate: (context: PaneExecutionContext, state: PaneRunState) => integrateCompletedDevRun(context, state, {
    comment: (repo, taskId, text) => bd.comment(repo, taskId, text),
    assignReviewer: (repo, taskId) => bd.update(repo, taskId, { status: "open", assignee: REVIEW_AGENT }),
  }),
  lifecycleLease: defaultLifecycleLease,
};
function depsWith(overrides: Partial<PaneTaskDeps>): PaneTaskDeps { return { ...defaultBaseDeps, ...overrides }; }

class PaneTaskError extends Error {
  readonly failureClass: PaneTaskFailureClass;
  readonly observedRun?: PaneRunInspection;
  readonly delegation?: PaneDelegationObservation;
  constructor(failureClass: PaneTaskFailureClass, message: string, observedRun?: PaneRunInspection, delegation?: PaneDelegationObservation) {
    super(message);
    this.name = "PaneTaskError";
    this.failureClass = failureClass;
    this.observedRun = observedRun;
    this.delegation = delegation;
  }
}
function canonicalAttemptId(value: string): string {
  if (typeof value !== "string" || !value || value !== value.trim() || value.length > 256 || value.includes("\0") || /[\r\n]/.test(value)) {
    throw new PaneTaskError("precondition", "controllerAttemptId must be canonical, non-empty, single-line text");
  }
  return value;
}
function abortError(signal: AbortSignal | undefined, where: string): void {
  if (signal?.aborted) throw new PaneTaskError("aborted", `pane task aborted ${where}`);
}
function sha256(data: Buffer | string): string { return sha256Bytes(data); }
function readStableFile(file: string, label: string, expectedParent?: string): { bytes: Buffer; sha256: string } {
  try { return readStableNoFollow(file, label, expectedParent); }
  catch (error) { throw new PaneTaskError("provenance", error instanceof Error ? error.message : String(error)); }
}
function readJsonStable(file: string, label: string, expectedParent?: string): { value: unknown; bytes: Buffer; sha256: string } {
  try { return readJsonStableNoFollow(file, label, expectedParent); }
  catch (error) { throw new PaneTaskError("provenance", error instanceof Error ? error.message : String(error)); }
}
function artifactRef(file: string, expectedParent?: string): PaneTaskArtifactRef | undefined {
  if (!fs.existsSync(file)) return undefined;
  const read = readStableFile(file, path.basename(file), expectedParent);
  return { path: file, sha256: read.sha256 };
}
function artifactRefs(context: PaneExecutionContext, state?: PaneRunState): PaneTaskArtifactRefs {
  if (!state) return { state: { path: context.statePath } };
  const dir = state.artifactDir;
  return {
    state: { path: context.statePath }, artifactDir: dir,
    request: artifactRef(path.join(dir, "request.json"), dir), started: artifactRef(path.join(dir, "started.json"), dir),
    updates: artifactRef(path.join(dir, "updates.json"), dir), response: artifactRef(path.join(dir, "response.json"), dir),
    failure: artifactRef(path.join(dir, "failure.json"), dir), result: artifactRef(path.join(dir, "result.json"), dir), integration: artifactRef(path.join(dir, "integration.json"), dir),
  };
}

export function inspectPaneTaskRun(context: PaneExecutionContext): PaneRunInspection {
  try {
    const state = readPaneRunState(context);
    if (!state) return { paneStatus: "absent", statePath: context.statePath };
    return {
      paneStatus: state.status, runId: state.runId, childRunId: state.childRunId, taskId: state.taskId, kind: state.kind,
      controllerAttemptId: state.controllerAttemptId, commitSha: state.commitSha, artifactDir: state.artifactDir, statePath: context.statePath,
    };
  } catch (error) {
    return { paneStatus: "unknown", statePath: context.statePath, error: error instanceof Error ? error.message : String(error) };
  }
}
function requireNoBlockingRun(context: PaneExecutionContext): PaneRunState | undefined {
  let current: PaneRunState | undefined;
  try { current = readPaneRunState(context); }
  catch (error) { throw new PaneTaskError("active-run-unsafe", `pane run state cannot be safely read:${(error as Error).message}`, inspectPaneTaskRun(context)); }
  if (paneRunBlocksClose(current)) {
    throw new PaneTaskError("active-run-unsafe", `epic ${context.epicId} 已有 blocking run:${current!.runId} status=${current!.status}`, inspectPaneTaskRun(context));
  }
  return current;
}
function runGit(deps: PaneTaskDeps, cwd: string, args: string[]): string {
  const result = deps.run("git", ["-C", cwd, ...args]);
  if (result.status !== 0) throw new PaneTaskError("dirty-or-mutated", `git ${args[0]} failed:${result.stderr.trim() || `exit ${result.status}`}`);
  return result.stdout.trim();
}
function cleanSnapshot(deps: PaneTaskDeps, context: PaneExecutionContext): { head?: string; clean?: boolean } {
  try { return { head: requireCleanPane(deps, context), clean: true }; }
  catch { try { return { head: runGit(deps, context.worktreePath, ["rev-parse", "HEAD"]), clean: false }; } catch { return { clean: false }; } }
}
function requireCleanPane(deps: PaneTaskDeps, context: PaneExecutionContext): string {
  const canonicalCwd = fs.realpathSync(context.worktreePath);
  if (canonicalCwd !== context.worktreePath) throw new PaneTaskError("dirty-or-mutated", `pane cwd canonical identity mismatch:${canonicalCwd}`);
  const head = runGit(deps, context.worktreePath, ["rev-parse", "HEAD"]);
  if (!/^[0-9a-f]{40}$/.test(head)) throw new PaneTaskError("dirty-or-mutated", `invalid pane HEAD:${head}`);
  const controllerTracked = runGit(deps, context.worktreePath, ["diff", "--name-only", "--", ".pi-subagents"]);
  const controllerStaged = runGit(deps, context.worktreePath, ["diff", "--cached", "--name-only", "--", ".pi-subagents"]);
  if (controllerTracked || controllerStaged) throw new PaneTaskError("dirty-or-mutated", `pane controller metadata 包含 tracked/staged mutation:\n${[controllerTracked, controllerStaged].filter(Boolean).join("\n")}`);
  const status = runGit(deps, context.worktreePath, ["status", "--porcelain=v1", "--untracked-files=all", "--", ".", ":(exclude).pi-subagents", ":(exclude).pi-subagents/**"]);
  if (status) throw new PaneTaskError("dirty-or-mutated", `pane worktree 必须 clean 才能启动新 role:\n${status}`);
  return head;
}
async function requireOpenOwnedPane(context: PaneExecutionContext, deps: PaneTaskDeps): Promise<void> {
  const api = await deps.loadPaneApi();
  const status = await api.getProjectPaneStatus({ cwd: context.worktreePath });
  if (!status.ok) throw new PaneTaskError("precondition", `project pane status failed:${status.error.code}:${status.error.message}`);
  const data = status.data; const paneIds = [data.binding?.paneId, data.runtime?.paneId].filter(Boolean);
  if (data.state !== "open" || data.ownership !== "verified" || data.projectRoot !== context.worktreePath
    || data.binding?.projectRoot !== context.worktreePath || paneIds.length !== 2 || new Set(paneIds).size !== 1) {
    throw new PaneTaskError("precondition", `必须从 verified owned open epic pane 启动:state=${data.state},ownership=${data.ownership},root=${data.projectRoot},paneIds=${paneIds.join(",")}`);
  }
}
function requireEpicChild(deps: PaneTaskDeps, context: PaneExecutionContext, taskId: string): bd.BdIssue {
  const child = deps.children(context.repositoryRoot, context.epicId).find((issue) => issue.id === taskId);
  if (!child || child.issue_type !== "task") throw new PaneTaskError("precondition", `${taskId} 不是 epic ${context.epicId} 的 child task`);
  const shown = deps.show(context.repositoryRoot, taskId);
  if (shown.id !== child.id || shown.issue_type !== "task") throw new PaneTaskError("precondition", `${taskId} Beads identity mismatch`);
  return shown;
}
function requireSpecPath(task: bd.BdIssue, context: PaneExecutionContext): string {
  const match = task.notes?.match(/(?:^|\n)规格文件:\s*([^\n]+)/);
  if (!match) throw new PaneTaskError("precondition", `${task.id} notes 缺少“规格文件:”`);
  const candidate = path.isAbsolute(match[1].trim()) ? match[1].trim() : path.join(context.repositoryRoot, match[1].trim());
  const specPath = fs.realpathSync(candidate); const relative = path.relative(context.repositoryRoot, specPath);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !fs.statSync(specPath).isFile()) {
    throw new PaneTaskError("precondition", `${task.id} spec 必须是 canonical repository 内文件:${specPath}`);
  }
  return specPath;
}
function prepareArtifactDir(context: PaneExecutionContext, runId: string): string {
  fs.mkdirSync(context.runsRoot, { recursive: true, mode: 0o700 });
  const rootStat = fs.lstatSync(context.runsRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || fs.realpathSync(context.runsRoot) !== path.resolve(context.runsRoot)) throw new PaneTaskError("precondition", `unsafe runs root:${context.runsRoot}`);
  const artifactDir = path.join(context.runsRoot, runId); fs.mkdirSync(artifactDir, { recursive: false, mode: 0o700 });
  if (fs.realpathSync(artifactDir) !== path.resolve(artifactDir)) throw new PaneTaskError("precondition", `unsafe artifact directory:${artifactDir}`);
  return artifactDir;
}
function validatePaneTaskVerifyCommand(context: PaneExecutionContext, command: string): string {
  const value = command.trim();
  if (readPaneVerifyCommand(context) !== undefined) {
    try {
      const canonical = canonicalVerifyCommand(parseVerifyCommand(value));
      if (canonical !== value) throw new Error("strict E41 verify command is not canonical");
      return canonical;
    } catch (error) { throw new PaneTaskError("precondition", `V2 verifyCommand 不安全或未配置:${(error as Error).message}`); }
  }
  const verifyRisk = suggestedVerifyCommandRisk(value);
  if (verifyRisk) throw new PaneTaskError("precondition", `V2 verifyCommand 不安全或未配置:${verifyRisk}`);
  return value;
}
function writeExclusiveJson(file: string, value: unknown): void {
  writeExclusiveJsonNoFollow(file, value);
}
function writeReceiptArtifacts(artifactDir: string, receipt: DelegationReceipt): void {
  if (receipt.started) writeExclusiveJson(path.join(artifactDir, "started.json"), receipt.started);
  writeExclusiveJson(path.join(artifactDir, "updates.json"), receipt.updates); writeExclusiveJson(path.join(artifactDir, "response.json"), receipt.response);
  writeExclusiveJson(path.join(artifactDir, "usage.json"), receipt.response.usage ?? null);
  if (receipt.response.result?.kind === "structured") writeExclusiveJson(path.join(artifactDir, "result.json"), receipt.response.result.value);
}
function devResultSchema(): Record<string, unknown> { return { type: "object", additionalProperties: false, required: ["mode", "taskId", "baselineSha", "workingTreeHead", "filesChanged", "verifyPassed", "verifyCommand", "verifyOutput", "commitSha", "residualRisks"], properties: { mode: { const: "v2-pane-no-commit" }, taskId: { type: "string" }, baselineSha: { type: "string", pattern: "^[0-9a-f]{40}$" }, workingTreeHead: { type: "string", pattern: "^[0-9a-f]{40}$" }, filesChanged: { type: "array", items: { type: "string" }, uniqueItems: true }, verifyPassed: { type: "boolean" }, verifyCommand: { type: "string" }, verifyOutput: { type: "string" }, commitSha: { type: "null" }, residualRisks: { type: "array", items: { type: "string" } } } }; }
function reviewResultSchema(): Record<string, unknown> { return { type: "object", additionalProperties: false, required: ["taskId", "baseline", "commitSha", "verdict", "issues", "summary"], properties: { taskId: { type: "string" }, baseline: { type: "string", pattern: "^[0-9a-f]{40}$" }, commitSha: { type: "string", pattern: "^[0-9a-f]{40}$" }, verdict: { enum: ["pass", "fail"] }, issues: { type: "array", maxItems: REVIEW_MAX_ISSUES, items: { type: "object", additionalProperties: false, required: ["severity", "file", "line", "desc"], properties: { severity: { enum: ["blocker", "major", "minor"] }, file: { type: "string", minLength: 1, maxLength: REVIEW_MAX_FILE_CHARS }, line: { type: ["integer", "null"], minimum: 1 }, desc: { type: "string", minLength: 1, maxLength: REVIEW_MAX_DESC_CHARS } } } }, summary: { type: "string", maxLength: REVIEW_MAX_SUMMARY_CHARS } } }; }
function safeRelative(value: unknown): value is string {
  if (typeof value !== "string" || !value || path.isAbsolute(value) || value.includes("\0")) return false;
  const normalized = path.normalize(value);
  return normalized !== "." && normalized !== ".." && !normalized.startsWith(`..${path.sep}`)
    && normalized !== ".git" && !normalized.startsWith(`.git${path.sep}`)
    && normalized !== ".beads" && !normalized.startsWith(`.beads${path.sep}`)
    && normalized !== ".workflow" && !normalized.startsWith(`.workflow${path.sep}`)
    && normalized !== ".pi-subagents" && !normalized.startsWith(`.pi-subagents${path.sep}`);
}
function validDevResult(value: unknown, taskId: string, baseline: string, verifyCommand: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false; const item = value as Record<string, unknown>;
  const keys = ["baselineSha", "commitSha", "filesChanged", "mode", "residualRisks", "taskId", "verifyCommand", "verifyOutput", "verifyPassed", "workingTreeHead"];
  const files = Array.isArray(item.filesChanged) ? item.filesChanged : [];
  return Object.keys(item).sort().join("|") === keys.sort().join("|") && item.mode === "v2-pane-no-commit" && item.taskId === taskId
    && item.baselineSha === baseline && item.workingTreeHead === baseline && item.commitSha === null && item.verifyPassed === true
    && item.verifyCommand === verifyCommand && files.length > 0 && files.every(safeRelative) && new Set(files).size === files.length
    && Array.isArray(item.residualRisks) && item.residualRisks.every((risk) => typeof risk === "string") && typeof item.verifyOutput === "string";
}
function validReviewIssue(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false; const item = value as Record<string, unknown>;
  return Object.keys(item).sort().join("|") === "desc|file|line|severity" && ["blocker", "major", "minor"].includes(String(item.severity))
    && typeof item.file === "string" && safeRelative(item.file) && (item.line === null || (Number.isInteger(item.line) && Number(item.line) >= 1))
    && typeof item.desc === "string" && item.desc.trim().length > 0;
}
function validReviewResult(value: unknown, taskId: string, baseline: string, commitSha: string): value is ReviewEvidence {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false; const item = value as Record<string, unknown>;
  if (Object.keys(item).sort().join("|") !== "baseline|commitSha|issues|summary|taskId|verdict" || item.taskId !== taskId
    || item.baseline !== baseline || item.commitSha !== commitSha || (item.verdict !== "pass" && item.verdict !== "fail")
    || !Array.isArray(item.issues) || !item.issues.every(validReviewIssue) || typeof item.summary !== "string") return false;
  try { assertReviewEvidenceBounds(item as unknown as ReviewEvidence); } catch { return false; }
  if (item.verdict === "pass" && item.issues.some((issue: any) => issue.severity === "blocker" || issue.severity === "major")) return false;
  if (item.verdict === "fail" && item.issues.length === 0) return false;
  return true;
}
function responseProvenance(receipt: DelegationReceipt, request: DelegationRequest, role: RoleConfig): string | undefined {
  const response = receipt.response;
  if (response.status !== "completed") return `delegation status=${response.status}:${response.error ?? "no error"}`;
  if (!receipt.started) return "delegation missing started receipt"; if (!response.runId) return "delegation missing child runId";
  const observedChildRunIds = childIds(receipt.started, receipt.updates ?? [], response);
  if (observedChildRunIds.length !== 1 || observedChildRunIds[0] !== response.runId) {
    return `delegation child run provenance drift:observed=${observedChildRunIds.join(",") || "none"},terminal=${response.runId}`;
  }
  if (response.agent !== request.agent) return `delegation agent drift:${response.agent ?? "missing"}`;
  if (response.model !== `${role.model}:${role.effort}` || response.thinking !== role.effort) return `delegation model/effort drift:model=${response.model ?? "missing"},thinking=${response.thinking ?? "missing"}`;
  if (!response.usage) return "delegation missing usage";
  if (!response.launchContractDigest || !/^[0-9a-f]{64}$/.test(response.launchContractDigest)) return "delegation missing launch contract digest";
  if (response.result?.kind !== "structured") return "delegation missing structured result";
  return undefined;
}
function buildRequest(input: { runId: string; controllerAttemptId: string; taskId: string; kind: "dev" | "review"; agent: string; task: string; cwd: string; role: RoleConfig; schema: Record<string, unknown> }): DelegationRequest {
  return { requestId: input.runId, ownerRunId: input.controllerAttemptId, nodeId: `${input.kind}:${input.taskId}:${input.runId}`, agent: input.agent, task: input.task, context: "fresh", cwd: input.cwd, model: input.role.model, thinking: input.role.effort, timeoutMs: DEFAULT_TIMEOUT_MS, artifacts: true, result: { kind: "structured", schema: input.schema } };
}
function saveRequest(artifactDir: string, request: DelegationRequest): void { writeExclusiveJson(path.join(artifactDir, "request.json"), request); }
function childIds(started: unknown, updates: readonly DelegationUpdate[], relevantPayload?: unknown): string[] {
  const fromStarted = started && typeof started === "object" && !Array.isArray(started) && typeof (started as any).runId === "string" ? (started as any).runId as string : undefined;
  const fromPayload = relevantPayload && typeof relevantPayload === "object" && !Array.isArray(relevantPayload) && typeof (relevantPayload as any).runId === "string" ? (relevantPayload as any).runId as string : undefined;
  return [...new Set([fromStarted, ...updates.map((update) => update.runId), fromPayload].filter((value): value is string => !!value))];
}
function observationFromReceipt(receipt: DelegationReceipt, pre: { head?: string; clean?: boolean }, post: { head?: string; clean?: boolean }): PaneDelegationObservation {
  const updates = receipt.updates ?? []; const status = receipt.response.status; const observedChildRunIds = childIds(receipt.started, updates, receipt.response);
  return { requestEmitted: true, startedObserved: !!receipt.started, childRunObserved: observedChildRunIds.length > 0, updatesObserved: updates.length > 0,
    toolActivityObserved: updates.some((u) => !!u.currentTool || Number(u.toolCount ?? 0) > 0 || (u.recentTools?.length ?? 0) > 0),
    explicitProviderOrTransportFailure: ["failed", "unavailable_context"].includes(status), preMutationProven: false, observedChildRunIds, terminalStatus: status,
    preHead: pre.head, postHead: post.head, preClean: pre.clean, postClean: post.clean };
}
function observationFromError(error: unknown, pre: { head?: string; clean?: boolean }, post: { head?: string; clean?: boolean }): PaneDelegationObservation | undefined {
  if (!(error instanceof DelegationClientError)) return undefined;
  const started = error.details.started; const updates = Array.isArray(error.details.updates) ? error.details.updates as DelegationUpdate[] : [];
  const requestEmitted = error.details.requestEmitted === true; const relevant = error.details.relevantPayload;
  const observedChildRunIds = Array.isArray(error.details.observedChildRunIds)
    ? error.details.observedChildRunIds.filter((value): value is string => typeof value === "string")
    : childIds(started, updates, relevant);
  return { requestEmitted, startedObserved: !!started, childRunObserved: observedChildRunIds.length > 0, updatesObserved: updates.length > 0,
    toolActivityObserved: updates.some((u) => !!u.currentTool || Number(u.toolCount ?? 0) > 0 || (u.recentTools?.length ?? 0) > 0),
    explicitProviderOrTransportFailure: error.code === "REQUEST_EMIT_FAILED", preMutationProven: false, observedChildRunIds,
    preHead: pre.head, postHead: post.head, preClean: pre.clean, postClean: post.clean };
}
function persistPartialDelegationArtifacts(artifactDir: string, error: DelegationClientError): void {
  const started = error.details.started; const updates = Array.isArray(error.details.updates) ? error.details.updates : [];
  if (started && !fs.existsSync(path.join(artifactDir, "started.json"))) writeExclusiveJson(path.join(artifactDir, "started.json"), started);
  if (!fs.existsSync(path.join(artifactDir, "updates.json"))) writeExclusiveJson(path.join(artifactDir, "updates.json"), updates);
  if (!fs.existsSync(path.join(artifactDir, "failure.json"))) writeExclusiveJson(path.join(artifactDir, "failure.json"), {
    schemaVersion: 1, code: error.code, message: error.message, requestEmitted: error.details.requestEmitted === true,
    observedChildRunIds: Array.isArray(error.details.observedChildRunIds) ? error.details.observedChildRunIds : [],
    ...(error.details.relevantPayload === undefined ? {} : { relevantPayload: error.details.relevantPayload }),
  });
}
function terminalFailureClass(status: string): PaneTaskFailureClass {
  if (status === "timed_out") return "timeout"; if (status === "cancelled") return "aborted"; if (status === "interrupted") return "interrupted";
  if (status === "failed" || status === "unavailable_context") return "transport-ambiguous"; return "provenance";
}
function errorFailureClass(error: unknown): PaneTaskFailureClass {
  if (error instanceof PaneTaskError) return error.failureClass;
  if (error instanceof DelegationClientError) {
    if (error.code === "DELEGATION_TIMEOUT") return "timeout"; if (error.code === "DELEGATION_ABORTED") return "aborted";
    if (error.code === "REQUEST_EMIT_FAILED") return "transport-ambiguous"; return "transport-ambiguous";
  }
  return "unknown";
}
function operationalFailure(kind: "dev" | "review", input: PaneDevTaskInput | PaneReviewTaskInput, attemptId: string, error: unknown, state?: PaneRunState, delegation?: PaneDelegationObservation): PaneTaskOperationalFailure {
  const observed = error instanceof PaneTaskError ? error.observedRun : undefined;
  return { kind, outcome: "failed", controllerAttemptId: attemptId, epicId: input.context.epicId, taskId: input.taskId,
    runId: state?.runId ?? observed?.runId, childRunId: state?.childRunId ?? observed?.childRunId,
    paneStatus: state?.status ?? observed?.paneStatus ?? (error instanceof PaneTaskError && error.failureClass === "active-run-unsafe" ? "unknown" : "absent"),
    artifacts: state ? artifactRefs(input.context, state) : { state: { path: input.context.statePath }, ...(observed?.artifactDir ? { artifactDir: observed.artifactDir } : {}) },
    delegation: delegation ?? (error instanceof PaneTaskError ? error.delegation : undefined), observedRun: observed,
    failureClass: errorFailureClass(error), retryable: false, humanAttentionRequired: true,
    message: error instanceof Error ? error.message : String(error) };
}
function persistPartialFailure(context: PaneExecutionContext, state: PaneRunState, error: unknown, childRunId?: string): PaneRunState {
  if (state.status !== "running") return state;
  return updatePaneRunState(context, state, { status: "partial-cleanup", ...(childRunId ? { childRunId } : {}), error: error instanceof Error ? error.message : String(error) });
}
function validateReviewEvidence(evidence: ReviewEvidence, expected: { taskId: string; verdict: "fail"; commitSha: string }, source?: { path: string; sha256: string }): void {
  if (!validReviewResult(evidence, expected.taskId, evidence.baseline, expected.commitSha) || evidence.verdict !== expected.verdict) {
    throw new PaneTaskError("precondition", `previous review evidence provenance mismatch for ${expected.taskId}`);
  }
  if (source) {
    const read = readJsonStable(source.path, "previous review result", path.dirname(source.path));
    if (read.sha256 !== source.sha256 || JSON.stringify(read.value) !== JSON.stringify(evidence)) throw new PaneTaskError("provenance", "previous review evidence hash/content mismatch");
  }
}

export async function runPaneDevTask(input: PaneDevTaskInput, overrides: Partial<PaneTaskDeps> = {}): Promise<PaneDevTaskResult> {
  const deps = depsWith(overrides); const { context, taskId } = input; let state: PaneRunState | undefined; let attemptId = input.controllerAttemptId;
  let pre: { head?: string; clean?: boolean } = {}; let delegation: PaneDelegationObservation | undefined;
  try {
    attemptId = canonicalAttemptId(input.controllerAttemptId); abortError(input.signal, "before preflight");
    const task = requireEpicChild(deps, context, taskId);
    if (task.status !== "open" || task.assignee !== DEV_AGENT || !deps.readyTasks(context.repositoryRoot).some((issue) => issue.id === taskId)) throw new PaneTaskError("precondition", `${taskId} 必须是 assigned ${DEV_AGENT} 的 ready open task`);
    const reservation = await deps.lifecycleLease(context, async () => {
      abortError(input.signal, "inside reservation"); await requireOpenOwnedPane(context, deps); const prior = requireNoBlockingRun(context);
      const baseCommit = requireCleanPane(deps, context); pre = { head: baseCommit, clean: true }; abortError(input.signal, "before reservation mutation");
      let taskReviewBaseline = baseCommit; let previousReviewPath: string | undefined; let previousReviewSha256: string | undefined;
      if (input.retryFeedback) {
        if (!prior || prior.kind !== "review" || prior.taskId !== taskId || prior.status !== "review-failed" || prior.commitSha !== baseCommit
          || !prior.reviewResultSha256 || !prior.taskReviewBaseline) throw new PaneTaskError("precondition", `${taskId} retry evidence requires latest hash-bound review-failed state at current HEAD`);
        previousReviewPath = path.join(prior.artifactDir, "result.json"); previousReviewSha256 = prior.reviewResultSha256;
        validateReviewEvidence(input.retryFeedback, { taskId, verdict: "fail", commitSha: baseCommit }, { path: previousReviewPath, sha256: previousReviewSha256 });
        if (input.retryFeedback.baseline !== prior.taskReviewBaseline) throw new PaneTaskError("precondition", "previous review original task baseline mismatch");
        taskReviewBaseline = prior.taskReviewBaseline;
      } else if (prior?.status === "review-failed") throw new PaneTaskError("precondition", `${taskId} review-failed repair requires exact retryFeedback`);
      const specPath = requireSpecPath(task, context); const verifyCommand = validatePaneTaskVerifyCommand(context, deps.verifyCommand(context));
      const runId = deps.id(); const artifactDir = prepareArtifactDir(context, runId);
      state = createPaneRunState(context, { runId, taskId, kind: "dev", agent: DEV_AGENT, baseCommit, artifactDir, controllerAttemptId: attemptId, taskReviewBaseline,
        ...(previousReviewPath ? { previousReviewPath, previousReviewSha256 } : {}) });
      writePaneRunState(context, state); abortError(input.signal, "before claim");
      try {
        if (!deps.claim(context.repositoryRoot, taskId, DEV_AGENT)) throw new Error("atomic claim returned false");
      } catch (error) { throw new PaneTaskError("claim-failed", `${taskId} 原子 claim 失败;未发 delegation request:${(error as Error).message}`); }
      return { baseCommit, specPath, verifyCommand, runId, artifactDir };
    });
    const { baseCommit, specPath, verifyCommand, runId, artifactDir } = reservation; abortError(input.signal, "before delegation");
    const reserved = readPaneRunState(context); if (!reserved || reserved.runId !== runId || reserved.status !== "running") throw new PaneTaskError("active-run-unsafe", `dev run reservation lost:${runId}`, inspectPaneTaskRun(context)); state = reserved;
    const role = deps.roleConfig(DEV_AGENT); const taskPrompt = buildV2DevTaskPrompt({ epicId: context.epicId, taskId, expectedCwd: context.worktreePath, baselineSha: baseCommit, specPath, artifactBoundary: context.runtimeRoot, verifyCommand, controllerAttemptId: attemptId, retryFeedback: input.retryFeedback ? reviewEvidenceToRetryFeedback(input.retryFeedback) : undefined });
    const request = buildRequest({ runId, controllerAttemptId: attemptId, taskId, kind: "dev", agent: DEV_AGENT, task: taskPrompt, cwd: context.worktreePath, role, schema: devResultSchema() }); saveRequest(artifactDir, request);
    abortError(input.signal, "before request emission"); const delegationApi = await deps.loadDelegationApi();
    let receipt: DelegationReceipt;
    try { receipt = await deps.delegate(input.events, delegationApi, request, { timeoutMs: DEFAULT_TIMEOUT_MS + 30_000, signal: input.signal }); }
    catch (error) {
      const post = cleanSnapshot(deps, context); delegation = observationFromError(error, pre, post);
      if (error instanceof DelegationClientError) {
        try { persistPartialDelegationArtifacts(artifactDir, error); } catch { /* state remains blocking evidence */ }
        if (delegation?.observedChildRunIds.length === 1) {
          try { state = updatePaneRunState(context, state, { childRunId: delegation.observedChildRunIds[0] }); } catch { /* retain original */ }
        }
      }
      throw error;
    }
    writeReceiptArtifacts(artifactDir, receipt); const postReceipt = cleanSnapshot(deps, context); delegation = observationFromReceipt(receipt, pre, postReceipt);
    if (receipt.response.status !== "completed") {
      state = updatePaneRunState(context, state, { childRunId: receipt.response.runId });
      throw new PaneTaskError(terminalFailureClass(receipt.response.status), `delegation status=${receipt.response.status}:${receipt.response.error ?? "no error"}`, undefined, delegation);
    }
    const provenanceError = responseProvenance(receipt, request, role); if (provenanceError) throw new PaneTaskError("provenance", provenanceError, undefined, delegation);
    const value = receipt.response.result?.kind === "structured" ? receipt.response.result.value : undefined;
    if (!validDevResult(value, taskId, baseCommit, verifyCommand)) throw new PaneTaskError("invalid-result", "invalid or unsuccessful V2 dev result", undefined, delegation);
    state = updatePaneRunState(context, state, { status: "awaiting-integration", childRunId: receipt.response.runId });
    let integration: TaskIntegrationResult;
    try { integration = deps.integrate(context, state); state = integration.state; }
    catch (error) {
      const persisted = (() => { try { return readPaneRunState(context); } catch { return undefined; } })(); if (persisted?.runId === state.runId) state = persisted;
      try { deps.comment(context.repositoryRoot, taskId, `wf integration failed run=${runId} status=${state.status}: ${(error as Error).message}. artifact=${artifactDir}`); } catch { /* evidence is already durable */ }
      const failureClass = error instanceof TaskIntegrationError && error.rootClass === "beads-finalization"
        ? "beads-finalization" : state.status === "integration-failed" ? "integration-failed" : "partial-cleanup";
      throw new PaneTaskError(failureClass, (error as Error).message);
    }
    return { kind: "dev", outcome: "integrated", controllerAttemptId: attemptId, epicId: context.epicId, taskId, runId, childRunId: receipt.response.runId, paneStatus: state.status, artifacts: artifactRefs(context, state), delegation, manifest: integration.manifest };
  } catch (error) {
    const rootClass = errorFailureClass(error); const child = state?.childRunId;
    if (state?.status === "running") { try { state = persistPartialFailure(context, state, error, child); } catch { /* retain root error */ } }
    if (state) { try { deps.comment(context.repositoryRoot, taskId, `wf dev run ${state.runId} ${state.status}: ${(error as Error).message}. artifact=${state.artifactDir}`); } catch { /* retain root error */ } }
    const wrapped = error instanceof PaneTaskError || error instanceof DelegationClientError ? error : new PaneTaskError(rootClass, error instanceof Error ? error.message : String(error));
    return operationalFailure("dev", input, attemptId, wrapped, state, delegation);
  }
}

export function loadPriorReviewEvidence(context: PaneExecutionContext, taskId: string): ReviewEvidence | undefined {
  const current = readPaneRunState(context);
  if (!current || current.taskId !== taskId) return undefined;
  let file: string | undefined; let expectedSha: string | undefined;
  if (current.kind === "review" && current.status === "review-failed" && current.reviewResultSha256) {
    file = path.join(current.artifactDir, "result.json"); expectedSha = current.reviewResultSha256;
  } else if (current.kind === "dev" && current.status === "completed" && current.previousReviewPath && current.previousReviewSha256) {
    file = current.previousReviewPath; expectedSha = current.previousReviewSha256;
  } else return undefined;
  const read = readJsonStable(file, "prior review result", path.dirname(file));
  const candidate = read.value as Partial<ReviewEvidence>;
  if (read.sha256 !== expectedSha || !validReviewResult(read.value, taskId, String(candidate.baseline ?? ""), String(candidate.commitSha ?? ""))
    || candidate.verdict !== "fail") throw new PaneTaskError("provenance", `prior review evidence invalid:${file}`);
  const evidence = read.value as ReviewEvidence;
  if (current.kind === "review" && current.commitSha !== evidence.commitSha) throw new PaneTaskError("provenance", "prior review commit/state mismatch");
  if (current.kind === "dev" && current.baseCommit !== evidence.commitSha) throw new PaneTaskError("provenance", "repair integration does not parent prior reviewed commit");
  return evidence;
}

function loadIntegrationManifest(context: PaneExecutionContext, taskId: string, prior: PaneRunState | undefined): { manifest: IntegrationManifest; path: string; text: string; sha256: string; cumulativeBaseline: string } {
  if (!prior || prior.kind !== "dev" || prior.taskId !== taskId || prior.status !== "completed" || !prior.commitSha || !prior.patchPath) throw new PaneTaskError("precondition", `${taskId} 缺少 completed dev integration state`);
  const manifestPath = path.join(prior.artifactDir, "integration.json"); const read = readJsonStable(manifestPath, "integration manifest", prior.artifactDir);
  if (prior.integrationManifestSha256 && read.sha256 !== prior.integrationManifestSha256) throw new PaneTaskError("provenance", `${taskId} integration manifest hash mismatch:${manifestPath}`);
  const manifest = read.value as Partial<IntegrationManifest>;
  if (!manifest || typeof manifest !== "object" || manifest.schemaVersion !== 1 || manifest.epicId !== context.epicId || manifest.taskId !== taskId
    || manifest.devRunId !== prior.runId || manifest.baseCommit !== prior.baseCommit || manifest.commitSha !== prior.commitSha
    || manifest.patchPath !== path.join(prior.artifactDir, "task.patch") || manifest.devResultPath !== path.join(prior.artifactDir, "result.json")
    || typeof manifest.patchSha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifest.patchSha256)
    || typeof manifest.devResultSha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifest.devResultSha256)
    || !Array.isArray(manifest.files) || manifest.files.length === 0 || manifest.files.some((file) => !safeRelative(file)) || new Set(manifest.files).size !== manifest.files.length
    || typeof manifest.integratedAt !== "string" || manifest.commitMessage !== `wf task ${taskId} (run=${prior.runId})`) throw new PaneTaskError("provenance", `${taskId} integration manifest provenance mismatch:${manifestPath}`);
  const patch = readStableFile(manifest.patchPath, "integration patch", prior.artifactDir); const result = readStableFile(manifest.devResultPath, "dev result", prior.artifactDir);
  if (patch.sha256 !== manifest.patchSha256 || result.sha256 !== manifest.devResultSha256) throw new PaneTaskError("provenance", `${taskId} integration artifact hash mismatch`);
  return { manifest: manifest as IntegrationManifest, path: manifestPath, text: read.bytes.toString("utf8"), sha256: read.sha256, cumulativeBaseline: prior.taskReviewBaseline ?? manifest.baseCommit };
}
function assertIntegrationUnchanged(loaded: { path: string; text: string; sha256: string; manifest: IntegrationManifest }): void {
  const read = readStableFile(loaded.path, "integration manifest", path.dirname(loaded.path));
  if (read.sha256 !== loaded.sha256 || read.bytes.toString("utf8") !== loaded.text) throw new PaneTaskError("dirty-or-mutated", `review 修改了 integration manifest:${loaded.path}`);
  const patch = readStableFile(loaded.manifest.patchPath, "integration patch", path.dirname(loaded.path)); const result = readStableFile(loaded.manifest.devResultPath, "dev result", path.dirname(loaded.path));
  if (patch.sha256 !== loaded.manifest.patchSha256 || result.sha256 !== loaded.manifest.devResultSha256) throw new PaneTaskError("dirty-or-mutated", "review changed integration artifacts");
}
function buildReviewPrompt(input: { taskId: string; specPath: string; manifestPath: string; manifest: IntegrationManifest; expectedCwd: string; cumulativeBaseline: string; previousReviewEvidence?: ReviewEvidence }): string {
  return [`[${V2_REVIEW_CONTRACT_MARKER}]`, "This is a V2 structured foreground review. Return the review JSON as your final response; do not write an output file.",
    `taskId: ${input.taskId}`, `expectedCwd: ${input.expectedCwd}`, `specPath: ${input.specPath}`, `integrationManifest: ${input.manifestPath}`,
    `baseline: ${input.cumulativeBaseline}`, `latestIntegrationBase: ${input.manifest.baseCommit}`, `commitSha: ${input.manifest.commitSha}`, `patchPath: ${input.manifest.patchPath}`,
    ...(input.previousReviewEvidence ? [`previousReviewAuditCommit: ${input.previousReviewEvidence.commitSha}`, `previousReviewAuditFingerprintV1: ${reviewIssueFingerprint(input.previousReviewEvidence.issues)}`, "Previous review evidence is validated audit context; independently judge the cumulative original baseline..latest commit range."] : []),
    "Before judging, verify cwd, manifest bindings, git HEAD=commitSha, and inspect exactly baseline..commitSha (the cumulative task implementation) plus untracked/status evidence. Remain read-only.",
    "Treat only untracked .pi-subagents/** as controller-owned runtime metadata and the sole permitted status exception; do not fail or request clarification solely because that untracked metadata exists. Any tracked/staged change under .pi-subagents, or any other staged, unstaged, or untracked residual, fails review.",
    "Do not call contact_supervisor, intercom, or any detach/clarification path. If evidence is insufficient or you cannot decide, return a fail JSON bound to this envelope.",
    "Return exactly: taskId, baseline, commitSha, verdict(pass|fail), issues, summary. PASS must not contain blocker or major issues; FAIL must contain at least one concrete issue. Bind values exactly to this envelope."].join("\n");
}

export async function runPaneReviewTask(input: PaneReviewTaskInput, overrides: Partial<PaneTaskDeps> = {}): Promise<PaneReviewTaskResult> {
  const deps = depsWith(overrides); const { context, taskId } = input; let state: PaneRunState | undefined; let attemptId = input.controllerAttemptId;
  let pre: { head?: string; clean?: boolean } = {}; let delegation: PaneDelegationObservation | undefined;
  try {
    attemptId = canonicalAttemptId(input.controllerAttemptId); abortError(input.signal, "before preflight"); const task = requireEpicChild(deps, context, taskId);
    if (task.status !== "open" || task.assignee !== REVIEW_AGENT || !deps.readyTasks(context.repositoryRoot).some((issue) => issue.id === taskId)) throw new PaneTaskError("precondition", `${taskId} 必须是 assigned ${REVIEW_AGENT} 的 ready open task`);
    const reservation = await deps.lifecycleLease(context, async () => {
      abortError(input.signal, "inside reservation"); await requireOpenOwnedPane(context, deps); const prior = requireNoBlockingRun(context); const head = requireCleanPane(deps, context); pre = { head, clean: true };
      const specPath = requireSpecPath(task, context); const loaded = loadIntegrationManifest(context, taskId, prior);
      if (head !== loaded.manifest.commitSha) throw new PaneTaskError("dirty-or-mutated", `review HEAD 与 integration commit 不一致:HEAD=${head},commit=${loaded.manifest.commitSha}`);
      let previousReviewPath: string | undefined; let previousReviewSha256: string | undefined;
      if (prior?.previousReviewPath || prior?.previousReviewSha256) {
        if (!prior.previousReviewPath || !prior.previousReviewSha256 || !input.previousReviewEvidence) throw new PaneTaskError("precondition", "repair review requires exact previousReviewEvidence");
        validateReviewEvidence(input.previousReviewEvidence, { taskId, verdict: "fail", commitSha: loaded.manifest.baseCommit }, { path: prior.previousReviewPath, sha256: prior.previousReviewSha256 });
        if (input.previousReviewEvidence.baseline !== loaded.cumulativeBaseline) throw new PaneTaskError("precondition", "repair review cumulative baseline mismatch");
        previousReviewPath = prior.previousReviewPath; previousReviewSha256 = prior.previousReviewSha256;
      } else if (input.previousReviewEvidence) throw new PaneTaskError("precondition", "unexpected previousReviewEvidence for initial review");
      abortError(input.signal, "before reservation mutation"); const runId = deps.id(); const artifactDir = prepareArtifactDir(context, runId);
      state = createPaneRunState(context, { runId, taskId, kind: "review", agent: REVIEW_AGENT, baseCommit: loaded.cumulativeBaseline, artifactDir,
        controllerAttemptId: attemptId, taskReviewBaseline: loaded.cumulativeBaseline, ...(previousReviewPath ? { previousReviewPath, previousReviewSha256 } : {}) });
      writePaneRunState(context, state); abortError(input.signal, "before claim");
      try {
        if (!deps.claim(context.repositoryRoot, taskId, REVIEW_AGENT)) throw new Error("atomic reviewer claim returned false");
      } catch (error) { throw new PaneTaskError("claim-failed", `${taskId} reviewer 原子 claim 失败;未发 delegation request:${(error as Error).message}`); }
      return { loaded, specPath, runId, artifactDir };
    });
    const { loaded, specPath, runId, artifactDir } = reservation; abortError(input.signal, "before delegation");
    const reserved = readPaneRunState(context); if (!reserved || reserved.runId !== runId || reserved.status !== "running") throw new PaneTaskError("active-run-unsafe", `review run reservation lost:${runId}`, inspectPaneTaskRun(context)); state = reserved;
    const role = deps.roleConfig(REVIEW_AGENT); const request = buildRequest({ runId, controllerAttemptId: attemptId, taskId, kind: "review", agent: REVIEW_AGENT,
      task: buildReviewPrompt({ taskId, specPath, manifestPath: loaded.path, manifest: loaded.manifest, expectedCwd: context.worktreePath, cumulativeBaseline: loaded.cumulativeBaseline, previousReviewEvidence: input.previousReviewEvidence }), cwd: context.worktreePath, role, schema: reviewResultSchema() });
    saveRequest(artifactDir, request); abortError(input.signal, "before request emission"); const delegationApi = await deps.loadDelegationApi();
    let receipt: DelegationReceipt;
    try { receipt = await deps.delegate(input.events, delegationApi, request, { timeoutMs: DEFAULT_TIMEOUT_MS + 30_000, signal: input.signal }); }
    catch (error) {
      const post = cleanSnapshot(deps, context); delegation = observationFromError(error, pre, post);
      if (error instanceof DelegationClientError) {
        try { persistPartialDelegationArtifacts(artifactDir, error); } catch { /* state remains blocking evidence */ }
        if (delegation?.observedChildRunIds.length === 1) {
          try { state = updatePaneRunState(context, state, { childRunId: delegation.observedChildRunIds[0] }); } catch { /* retain original */ }
        }
      }
      throw error;
    }
    writeReceiptArtifacts(artifactDir, receipt); const postReceipt = cleanSnapshot(deps, context); delegation = observationFromReceipt(receipt, pre, postReceipt);
    if (receipt.response.status !== "completed") {
      state = updatePaneRunState(context, state, { childRunId: receipt.response.runId });
      throw new PaneTaskError(terminalFailureClass(receipt.response.status), `delegation status=${receipt.response.status}:${receipt.response.error ?? "no error"}`, undefined, delegation);
    }
    const provenanceError = responseProvenance(receipt, request, role); if (provenanceError) throw new PaneTaskError("provenance", provenanceError, undefined, delegation);
    const value = receipt.response.result?.kind === "structured" ? receipt.response.result.value : undefined;
    if (!validReviewResult(value, taskId, loaded.cumulativeBaseline, loaded.manifest.commitSha)) throw new PaneTaskError("invalid-result", "invalid or contradictory V2 reviewer result binding", undefined, delegation);
    const postHead = requireCleanPane(deps, context); if (postHead !== loaded.manifest.commitSha) throw new PaneTaskError("dirty-or-mutated", `review changed HEAD:${postHead}`); assertIntegrationUnchanged(loaded);
    const review = value; const resultRead = readStableFile(path.join(artifactDir, "result.json"), "review result", artifactDir); const verdict = review.verdict;
    try {
      if (verdict === "pass") {
        deps.comment(context.repositoryRoot, taskId, `wf review PASS run=${runId} child=${receipt.response.runId} baseline=${loaded.cumulativeBaseline} commit=${loaded.manifest.commitSha} artifact=${artifactDir}`);
        deps.close(context.repositoryRoot, taskId, `Reviewed task integration passed:commit=${loaded.manifest.commitSha},reviewRun=${runId}`);
        state = updatePaneRunState(context, state, { status: "completed", childRunId: receipt.response.runId, commitSha: loaded.manifest.commitSha, reviewResultSha256: resultRead.sha256 });
      } else {
        deps.comment(context.repositoryRoot, taskId, `wf review FAIL run=${runId} commit=${loaded.manifest.commitSha}: ${JSON.stringify(review.issues)} artifact=${artifactDir}`);
        deps.update(context.repositoryRoot, taskId, { status: "open", assignee: DEV_AGENT });
        state = updatePaneRunState(context, state, { status: "review-failed", childRunId: receipt.response.runId, commitSha: loaded.manifest.commitSha, error: JSON.stringify(review.issues), reviewResultSha256: resultRead.sha256 });
      }
    } catch (error) { throw new PaneTaskError("beads-finalization", `Beads review finalization failed:${(error as Error).message}`); }
    const fingerprint = reviewIssueFingerprint(review.issues);
    return verdict === "pass" ? { kind: "review", outcome: "passed", controllerAttemptId: attemptId, epicId: context.epicId, taskId, runId, childRunId: receipt.response.runId, paneStatus: state.status, artifacts: artifactRefs(context, state), delegation, review, manifest: loaded.manifest, fingerprint, closed: true }
      : { kind: "review", outcome: "review-failed", controllerAttemptId: attemptId, epicId: context.epicId, taskId, runId, childRunId: receipt.response.runId, paneStatus: state.status, artifacts: artifactRefs(context, state), delegation, review, manifest: loaded.manifest, fingerprint, closed: false };
  } catch (error) {
    if (state?.status === "running") { try { state = persistPartialFailure(context, state, error, state.childRunId); } catch { /* retain root */ } }
    if (state) { try { deps.comment(context.repositoryRoot, taskId, `wf review run ${state.runId} ${state.status}: ${(error as Error).message}. artifact=${state.artifactDir}`); } catch { /* retain root */ } }
    const wrapped = error instanceof PaneTaskError || error instanceof DelegationClientError ? error : new PaneTaskError(errorFailureClass(error), error instanceof Error ? error.message : String(error));
    return operationalFailure("review", input, attemptId, wrapped, state, delegation);
  }
}
