import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import * as bd from "../../bd.ts";
import { buildV2DevTaskPrompt } from "../dev-contract.ts";
import { delegateForeground, type DelegationReceipt, type DelegationRequest } from "../delegation-client.ts";
import {
  createPaneRunState, paneRunBlocksClose, readPaneRunState, resolveCurrentEpicPane,
  updatePaneRunState, withPaneLifecycleLease, writePaneRunState, type PaneExecutionContext, type PaneRunState,
} from "../pane-execution.ts";
import { loadDelegationApi, loadProjectPanesApi, type DelegationPublicApi, type ProjectPanesApi } from "../project-pane-api.ts";
import { CONFIG, suggestedVerifyCommandRisk, workflowAgentConfig } from "../runtime.ts";
import { integrateCompletedDevRun, type IntegrationManifest, type TaskIntegrationResult } from "../task-integration.ts";
import { readPaneVerifyCommand } from "../pane-config.ts";

export const V2_REVIEW_CONTRACT_MARKER = "PI_WORKFLOW_V2_PANE_REVIEW_STRUCTURED_V1";

interface EventBusLike {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
}

interface CommandResult { status: number; stdout: string; stderr: string }
interface RoleConfig { model: string; effort: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" }

export interface ManualTaskCommandDeps {
  events: EventBusLike;
  show(repo: string, id: string): bd.BdIssue;
  children(repo: string, epicId: string): bd.BdIssue[];
  readyTasks(repo: string): bd.BdIssue[];
  claim(repo: string, id: string, agent: string): boolean;
  update(repo: string, id: string, opts: bd.UpdateOpts): void;
  comment(repo: string, id: string, text: string): void;
  close(repo: string, id: string, reason?: string): void;
  loadDelegationApi(): Promise<DelegationPublicApi>;
  loadPaneApi(): Promise<ProjectPanesApi>;
  delegate(events: EventBusLike, api: DelegationPublicApi, request: DelegationRequest, options: { timeoutMs: number }): Promise<DelegationReceipt>;
  roleConfig(agent: string): RoleConfig;
  verifyCommand(context: PaneExecutionContext): string;
  run(command: string, args: string[]): CommandResult;
  id(): string;
  integrate(context: PaneExecutionContext, state: PaneRunState): TaskIntegrationResult;
  lifecycleLease<T>(context: PaneExecutionContext, fn: () => Promise<T> | T): Promise<T>;
}

export interface ManualTaskCommandResult {
  ok: boolean;
  kind: "dev" | "review";
  epicId?: string;
  taskId?: string;
  runId?: string;
  childRunId?: string;
  status?: string;
  summary: string;
  error?: string;
}

const DEV_AGENT = "pi-workflow.dev";
const REVIEW_AGENT = "pi-workflow.reviewer";
const TERMINAL_SUCCESS = "completed";
const DEFAULT_TIMEOUT_MS = 30 * 60_000;

const defaultLifecycleLease = <T>(context: PaneExecutionContext, fn: () => Promise<T> | T): Promise<T> =>
  withPaneLifecycleLease(context, fn);

const defaultBaseDeps = {
  show: (repo: string, id: string) => bd.show(repo, id),
  children: (repo: string, epicId: string) => bd.children(repo, epicId),
  readyTasks: (repo: string) => bd.readyTasks(repo),
  claim: (repo: string, id: string, agent: string) => bd.claimAssignedRole(repo, id, agent),
  update: (repo: string, id: string, opts: bd.UpdateOpts) => bd.update(repo, id, opts),
  comment: (repo: string, id: string, text: string) => bd.comment(repo, id, text),
  close: (repo: string, id: string, reason?: string) => bd.close(repo, id, reason),
  loadDelegationApi: () => loadDelegationApi(),
  loadPaneApi: () => loadProjectPanesApi(),
  delegate: (events: EventBusLike, api: DelegationPublicApi, request: DelegationRequest, options: { timeoutMs: number }) =>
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
    assignReviewer: (repo, taskId) => bd.update(repo, taskId, { status: "open", assignee: "pi-workflow.reviewer" }),
  }),
  lifecycleLease: defaultLifecycleLease,
};

function depsWith(events: EventBusLike, overrides: Partial<ManualTaskCommandDeps>): ManualTaskCommandDeps {
  return { ...defaultBaseDeps, events, ...overrides };
}

function oneTaskId(args: string): string {
  const values = args.trim().split(/\s+/).filter(Boolean);
  if (values.length !== 1 || values[0].startsWith("-")) throw new Error("必须精确提供一个 taskId");
  return values[0];
}

function runGit(deps: ManualTaskCommandDeps, cwd: string, args: string[]): string {
  const result = deps.run("git", ["-C", cwd, ...args]);
  if (result.status !== 0) throw new Error(`git ${args[0]} failed:${result.stderr.trim() || `exit ${result.status}`}`);
  return result.stdout.trim();
}

function requireCleanPane(deps: ManualTaskCommandDeps, context: PaneExecutionContext): string {
  const canonicalCwd = fs.realpathSync(context.worktreePath);
  if (canonicalCwd !== context.worktreePath) throw new Error(`pane cwd canonical identity mismatch:${canonicalCwd}`);
  const head = runGit(deps, context.worktreePath, ["rev-parse", "HEAD"]);
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Error(`invalid pane HEAD:${head}`);
  const controllerTracked = runGit(deps, context.worktreePath, ["diff", "--name-only", "--", ".pi-subagents"]);
  const controllerStaged = runGit(deps, context.worktreePath, ["diff", "--cached", "--name-only", "--", ".pi-subagents"]);
  if (controllerTracked || controllerStaged) {
    throw new Error(`pane controller metadata 包含 tracked/staged mutation:\n${[controllerTracked, controllerStaged].filter(Boolean).join("\n")}`);
  }
  const status = runGit(deps, context.worktreePath, [
    "status", "--porcelain=v1", "--untracked-files=all", "--", ".", ":(exclude).pi-subagents", ":(exclude).pi-subagents/**",
  ]);
  if (status) throw new Error(`pane worktree 必须 clean 才能启动新 role:\n${status}`);
  return head;
}

async function requireOpenOwnedPane(context: PaneExecutionContext, deps: ManualTaskCommandDeps): Promise<void> {
  const api = await deps.loadPaneApi();
  const status = await api.getProjectPaneStatus({ cwd: context.worktreePath });
  if (!status.ok) throw new Error(`project pane status failed:${status.error.code}:${status.error.message}`);
  const data = status.data;
  const paneIds = [data.binding?.paneId, data.runtime?.paneId].filter(Boolean);
  if (data.state !== "open" || data.ownership !== "verified" || data.projectRoot !== context.worktreePath
    || data.binding?.projectRoot !== context.worktreePath || paneIds.length !== 2 || new Set(paneIds).size !== 1) {
    throw new Error(`必须从 verified owned open epic pane 启动:state=${data.state},ownership=${data.ownership},root=${data.projectRoot},paneIds=${paneIds.join(",")}`);
  }
}

function requireEpicChild(deps: ManualTaskCommandDeps, context: PaneExecutionContext, taskId: string): bd.BdIssue {
  const child = deps.children(context.repositoryRoot, context.epicId).find((issue) => issue.id === taskId);
  if (!child || child.issue_type !== "task") throw new Error(`${taskId} 不是 epic ${context.epicId} 的 child task`);
  const shown = deps.show(context.repositoryRoot, taskId);
  if (shown.id !== child.id || shown.issue_type !== "task") throw new Error(`${taskId} Beads identity mismatch`);
  return shown;
}

function requireSpecPath(task: bd.BdIssue, context: PaneExecutionContext): string {
  const match = task.notes?.match(/(?:^|\n)规格文件:\s*([^\n]+)/);
  if (!match) throw new Error(`${task.id} notes 缺少“规格文件:”`);
  const candidate = path.isAbsolute(match[1].trim()) ? match[1].trim() : path.join(context.repositoryRoot, match[1].trim());
  const specPath = fs.realpathSync(candidate);
  const relative = path.relative(context.repositoryRoot, specPath);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`${task.id} spec 必须位于 canonical repository:${specPath}`);
  }
  if (!fs.statSync(specPath).isFile()) throw new Error(`${task.id} spec 不是文件:${specPath}`);
  return specPath;
}

function requireNoBlockingRun(context: PaneExecutionContext): PaneRunState | undefined {
  const current = readPaneRunState(context);
  if (paneRunBlocksClose(current)) throw new Error(`epic ${context.epicId} 已有 blocking run:${current!.runId} status=${current!.status}`);
  return current;
}

function prepareArtifactDir(context: PaneExecutionContext, runId: string): string {
  fs.mkdirSync(context.runsRoot, { recursive: true, mode: 0o700 });
  const rootStat = fs.lstatSync(context.runsRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || fs.realpathSync(context.runsRoot) !== path.resolve(context.runsRoot)) {
    throw new Error(`unsafe runs root:${context.runsRoot}`);
  }
  const artifactDir = path.join(context.runsRoot, runId);
  fs.mkdirSync(artifactDir, { recursive: false, mode: 0o700 });
  if (fs.realpathSync(artifactDir) !== path.resolve(artifactDir)) throw new Error(`unsafe artifact directory:${artifactDir}`);
  return artifactDir;
}

function writeExclusiveJson(file: string, value: unknown): void {
  const handle = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try { fs.writeFileSync(handle, `${JSON.stringify(value, null, 2)}\n`); fs.fsyncSync(handle); }
  finally { fs.closeSync(handle); }
}

function writeReceiptArtifacts(artifactDir: string, receipt: DelegationReceipt): void {
  if (receipt.started) writeExclusiveJson(path.join(artifactDir, "started.json"), receipt.started);
  writeExclusiveJson(path.join(artifactDir, "updates.json"), receipt.updates);
  writeExclusiveJson(path.join(artifactDir, "response.json"), receipt.response);
  writeExclusiveJson(path.join(artifactDir, "usage.json"), receipt.response.usage ?? null);
  if (receipt.response.result?.kind === "structured") writeExclusiveJson(path.join(artifactDir, "result.json"), receipt.response.result.value);
}

function devResultSchema(): Record<string, unknown> {
  return {
    type: "object", additionalProperties: false,
    required: ["mode", "taskId", "baselineSha", "workingTreeHead", "filesChanged", "verifyPassed", "verifyCommand", "verifyOutput", "commitSha", "residualRisks"],
    properties: {
      mode: { const: "v2-pane-no-commit" }, taskId: { type: "string" },
      baselineSha: { type: "string", pattern: "^[0-9a-f]{40}$" }, workingTreeHead: { type: "string", pattern: "^[0-9a-f]{40}$" },
      filesChanged: { type: "array", items: { type: "string" }, uniqueItems: true }, verifyPassed: { type: "boolean" },
      verifyCommand: { type: "string" }, verifyOutput: { type: "string" }, commitSha: { type: "null" },
      residualRisks: { type: "array", items: { type: "string" } },
    },
  };
}

function reviewResultSchema(): Record<string, unknown> {
  return {
    type: "object", additionalProperties: false,
    required: ["taskId", "baseline", "commitSha", "verdict", "issues", "summary"],
    properties: {
      taskId: { type: "string" }, baseline: { type: "string", pattern: "^[0-9a-f]{40}$" },
      commitSha: { type: "string", pattern: "^[0-9a-f]{40}$" }, verdict: { enum: ["pass", "fail"] },
      issues: {
        type: "array",
        items: {
          type: "object", additionalProperties: false, required: ["severity", "file", "line", "desc"],
          properties: {
            severity: { enum: ["blocker", "major", "minor"] },
            file: { type: "string" },
            line: { type: ["integer", "null"] },
            desc: { type: "string" },
          },
        },
      },
      summary: { type: "string" },
    },
  };
}

function safeChangedPath(value: unknown): value is string {
  if (typeof value !== "string" || !value || path.isAbsolute(value)) return false;
  const normalized = path.normalize(value);
  return normalized !== ".." && !normalized.startsWith(`..${path.sep}`) && normalized !== ".";
}

function validDevResult(value: unknown, taskId: string, baseline: string, verifyCommand: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  const keys = ["baselineSha", "commitSha", "filesChanged", "mode", "residualRisks", "taskId", "verifyCommand", "verifyOutput", "verifyPassed", "workingTreeHead"];
  const files = Array.isArray(item.filesChanged) ? item.filesChanged : [];
  return Object.keys(item).sort().join("|") === keys.sort().join("|")
    && item.mode === "v2-pane-no-commit" && item.taskId === taskId && item.baselineSha === baseline
    && item.workingTreeHead === baseline && item.commitSha === null && item.verifyPassed === true
    && item.verifyCommand === verifyCommand && files.length > 0 && files.every(safeChangedPath) && new Set(files).size === files.length
    && Array.isArray(item.residualRisks) && item.residualRisks.every((risk) => typeof risk === "string") && typeof item.verifyOutput === "string";
}

function validReviewIssue(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return Object.keys(item).sort().join("|") === "desc|file|line|severity"
    && ["blocker", "major", "minor"].includes(String(item.severity))
    && typeof item.file === "string" && (item.line === null || Number.isInteger(item.line)) && typeof item.desc === "string";
}

function validReviewResult(value: unknown, manifest: IntegrationManifest): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return Object.keys(item).sort().join("|") === "baseline|commitSha|issues|summary|taskId|verdict"
    && item.taskId === manifest.taskId && item.baseline === manifest.baseCommit && item.commitSha === manifest.commitSha
    && (item.verdict === "pass" || item.verdict === "fail") && Array.isArray(item.issues) && item.issues.every(validReviewIssue)
    && typeof item.summary === "string";
}

function responseProvenance(receipt: DelegationReceipt, request: DelegationRequest, role: RoleConfig): string | undefined {
  const response = receipt.response;
  if (response.status !== TERMINAL_SUCCESS) return `delegation status=${response.status}:${response.error ?? "no error"}`;
  if (!receipt.started) return "delegation missing started receipt";
  if (!response.runId) return "delegation missing child runId";
  if (response.agent !== request.agent) return `delegation agent drift:${response.agent ?? "missing"}`;
  if (response.model !== `${role.model}:${role.effort}` || response.thinking !== role.effort) {
    return `delegation model/effort drift:model=${response.model ?? "missing"},thinking=${response.thinking ?? "missing"}`;
  }
  if (!response.usage) return "delegation missing usage";
  if (!response.launchContractDigest || !/^[0-9a-f]{64}$/.test(response.launchContractDigest)) return "delegation missing launch contract digest";
  if (response.result?.kind !== "structured") return "delegation missing structured result";
  return undefined;
}

function buildRequest(input: {
  runId: string; kind: "dev" | "review"; agent: string; task: string; cwd: string; role: RoleConfig; schema: Record<string, unknown>;
}): DelegationRequest {
  return {
    requestId: input.runId,
    ownerRunId: `wf-e31:${input.runId}`,
    nodeId: `${input.kind}:${input.runId}`,
    agent: input.agent,
    task: input.task,
    context: "fresh",
    cwd: input.cwd,
    model: input.role.model,
    thinking: input.role.effort,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    artifacts: true,
    result: { kind: "structured", schema: input.schema },
  };
}

function saveRequest(artifactDir: string, request: DelegationRequest): void {
  writeExclusiveJson(path.join(artifactDir, "request.json"), request);
}

function failResult(kind: "dev" | "review", error: unknown, context?: PaneExecutionContext, taskId?: string, runId?: string): ManualTaskCommandResult {
  const message = error instanceof Error ? error.message : String(error);
  return { ok: false, kind, epicId: context?.epicId, taskId, runId, status: "failed", error: message, summary: `✗ ${kind} ${taskId ?? "task"}: ${message}` };
}

export async function cmdPaneNext(
  ctx: ExtensionCommandContext,
  args: string,
  events: EventBusLike,
  overrides: Partial<ManualTaskCommandDeps> = {},
): Promise<ManualTaskCommandResult> {
  const deps = depsWith(events, overrides);
  let context: PaneExecutionContext | undefined;
  let taskId: string | undefined;
  let state: PaneRunState | undefined;
  try {
    taskId = oneTaskId(args);
    context = resolveCurrentEpicPane(ctx.cwd);
    if (fs.realpathSync(ctx.cwd) !== context.worktreePath) throw new Error(`/wf next 必须在 epic pane root 执行:${context.worktreePath}`);
    const task = requireEpicChild(deps, context, taskId);
    if (task.status !== "open") throw new Error(`${taskId} status 必须是 open,当前 ${task.status}`);
    if (task.assignee !== DEV_AGENT) throw new Error(`${taskId} assignee 必须是 ${DEV_AGENT},当前 ${task.assignee ?? "unassigned"}`);
    if (!deps.readyTasks(context.repositoryRoot).some((issue) => issue.id === taskId)) throw new Error(`${taskId} 当前不是 ready task`);
    const reservation = await deps.lifecycleLease(context, async () => {
      await requireOpenOwnedPane(context!, deps);
      requireNoBlockingRun(context!);
      const baseCommit = requireCleanPane(deps, context!);
      const specPath = requireSpecPath(task, context!);
      const verifyCommand = deps.verifyCommand(context!).trim();
      const verifyRisk = suggestedVerifyCommandRisk(verifyCommand);
      if (verifyRisk) throw new Error(`V2 verifyCommand 不安全或未配置:${verifyRisk}`);
      const runId = deps.id();
      const artifactDir = prepareArtifactDir(context!, runId);
      state = createPaneRunState(context!, { runId, taskId: taskId!, kind: "dev", agent: DEV_AGENT, baseCommit, artifactDir });
      writePaneRunState(context!, state);
      if (!deps.claim(context!.repositoryRoot, taskId!, DEV_AGENT)) {
        state = updatePaneRunState(context!, state, { status: "partial-cleanup", error: "atomic Beads claim failed before delegation" });
        throw new Error(`${taskId} 原子 claim 失败;未发 delegation request`);
      }
      return { baseCommit, specPath, verifyCommand, runId, artifactDir };
    });
    const { baseCommit, specPath, verifyCommand, runId, artifactDir } = reservation;
    const reservedState = readPaneRunState(context);
    if (!reservedState || reservedState.runId !== runId || reservedState.status !== "running") throw new Error(`dev run reservation lost:${runId}`);
    state = reservedState;
    const role = deps.roleConfig(DEV_AGENT);
    const taskPrompt = buildV2DevTaskPrompt({
      epicId: context.epicId, taskId, expectedCwd: context.worktreePath, baselineSha: baseCommit,
      specPath, artifactBoundary: context.runtimeRoot, verifyCommand,
    });
    const request = buildRequest({ runId, kind: "dev", agent: DEV_AGENT, task: taskPrompt, cwd: context.worktreePath, role, schema: devResultSchema() });
    saveRequest(artifactDir, request);
    const delegationApi = await deps.loadDelegationApi();
    const receipt = await deps.delegate(deps.events, delegationApi, request, { timeoutMs: DEFAULT_TIMEOUT_MS + 30_000 });
    writeReceiptArtifacts(artifactDir, receipt);
    const provenanceError = responseProvenance(receipt, request, role);
    const value = receipt.response.result?.kind === "structured" ? receipt.response.result.value : undefined;
    const resultError = provenanceError ?? (!validDevResult(value, taskId, baseCommit, verifyCommand) ? "invalid or unsuccessful V2 dev result" : undefined);
    if (resultError) {
      state = updatePaneRunState(context, state, { status: "partial-cleanup", childRunId: receipt.response.runId, error: resultError });
      deps.comment(context.repositoryRoot, taskId, `wf dev run ${runId} partial-cleanup: ${resultError}. artifact=${artifactDir}`);
      const failed = failResult("dev", new Error(resultError), context, taskId, runId);
      ctx.ui.notify(failed.summary, "error");
      return failed;
    }
    state = updatePaneRunState(context, state, { status: "awaiting-integration", childRunId: receipt.response.runId });
    let integration: TaskIntegrationResult;
    try {
      integration = deps.integrate(context, state);
      state = integration.state;
    } catch (error) {
      const persisted = readPaneRunState(context);
      if (persisted?.runId === state.runId) state = persisted;
      deps.comment(context.repositoryRoot, taskId, `wf integration failed run=${runId} status=${state.status}: ${(error as Error).message}. artifact=${artifactDir}`);
      const failed = failResult("dev", error, context, taskId, runId);
      failed.status = state.status;
      ctx.ui.notify(failed.summary, "error");
      return failed;
    }
    const result: ManualTaskCommandResult = {
      ok: true, kind: "dev", epicId: context.epicId, taskId, runId, childRunId: receipt.response.runId,
      status: state.status, summary: `✓ dev ${taskId} run=${runId} integrated commit=${integration.manifest.commitSha}; ready for explicit /wf review`,
    };
    ctx.ui.notify(result.summary, "info");
    return result;
  } catch (error) {
    if (context && taskId && state?.status === "running") {
      try {
        state = updatePaneRunState(context, state, { status: "partial-cleanup", error: (error as Error).message });
        deps.comment(context.repositoryRoot, taskId, `wf dev run ${state.runId} partial-cleanup before terminal receipt: ${(error as Error).message}. artifact=${state.artifactDir}`);
      } catch { /* preserve original error */ }
    }
    const result = failResult("dev", error, context, taskId, state?.runId);
    ctx.ui.notify(result.summary, "error");
    return result;
  }
}

function loadIntegrationManifest(context: PaneExecutionContext, taskId: string, prior: PaneRunState | undefined): { manifest: IntegrationManifest; path: string } {
  if (!prior || prior.kind !== "dev" || prior.taskId !== taskId || prior.status !== "completed" || !prior.commitSha || !prior.patchPath) {
    throw new Error(`${taskId} 缺少 completed dev integration state`);
  }
  const manifestPath = path.join(prior.artifactDir, "integration.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Partial<IntegrationManifest>;
  if (manifest.schemaVersion !== 1 || manifest.epicId !== context.epicId || manifest.taskId !== taskId
    || manifest.devRunId !== prior.runId || manifest.baseCommit !== prior.baseCommit || manifest.commitSha !== prior.commitSha
    || manifest.patchPath !== prior.patchPath || typeof manifest.patchSha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifest.patchSha256)
    || !Array.isArray(manifest.files) || manifest.files.some((file) => typeof file !== "string") || typeof manifest.integratedAt !== "string"
    || manifest.commitMessage !== `wf task ${taskId} (run=${prior.runId})`
    || manifest.devResultPath !== path.join(prior.artifactDir, "result.json")
    || typeof manifest.devResultSha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifest.devResultSha256)) {
    throw new Error(`${taskId} integration manifest provenance mismatch:${manifestPath}`);
  }
  return { manifest: manifest as IntegrationManifest, path: manifestPath };
}

function sha256File(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function assertIntegrationArtifacts(manifest: IntegrationManifest, manifestPath: string, expectedManifestText?: string): string {
  const text = fs.readFileSync(manifestPath, "utf8");
  if (expectedManifestText !== undefined && text !== expectedManifestText) throw new Error(`review 修改了 integration manifest:${manifestPath}`);
  if (sha256File(manifest.patchPath) !== manifest.patchSha256) throw new Error(`integration patch sha256 mismatch:${manifest.patchPath}`);
  if (sha256File(manifest.devResultPath) !== manifest.devResultSha256) throw new Error(`integration dev result sha256 mismatch:${manifest.devResultPath}`);
  return text;
}

function buildReviewPrompt(input: { taskId: string; specPath: string; manifestPath: string; manifest: IntegrationManifest; expectedCwd: string }): string {
  return [
    `[${V2_REVIEW_CONTRACT_MARKER}]`,
    "This is a V2 structured foreground review. Return the review JSON as your final response; do not write an output file.",
    `taskId: ${input.taskId}`,
    `expectedCwd: ${input.expectedCwd}`,
    `specPath: ${input.specPath}`,
    `integrationManifest: ${input.manifestPath}`,
    `baseline: ${input.manifest.baseCommit}`,
    `commitSha: ${input.manifest.commitSha}`,
    `patchPath: ${input.manifest.patchPath}`,
    "Before judging, verify cwd, manifest bindings, git HEAD=commitSha, and inspect exactly baseline..commitSha plus untracked/status evidence. Remain read-only.",
    "Treat only untracked .pi-subagents/** as controller-owned runtime metadata and the sole permitted status exception; do not fail or request clarification solely because that untracked metadata exists. Any tracked/staged change under .pi-subagents, or any other staged, unstaged, or untracked residual, fails review.",
    "Do not call contact_supervisor, intercom, or any detach/clarification path. If evidence is insufficient or you cannot decide, return a fail JSON bound to this envelope.",
    "Return exactly: taskId, baseline, commitSha, verdict(pass|fail), issues, summary. Bind the values exactly to this envelope.",
  ].join("\n");
}

export async function cmdPaneReview(
  ctx: ExtensionCommandContext,
  args: string,
  events: EventBusLike,
  overrides: Partial<ManualTaskCommandDeps> = {},
): Promise<ManualTaskCommandResult> {
  const deps = depsWith(events, overrides);
  let context: PaneExecutionContext | undefined;
  let taskId: string | undefined;
  let state: PaneRunState | undefined;
  try {
    taskId = oneTaskId(args);
    context = resolveCurrentEpicPane(ctx.cwd);
    if (fs.realpathSync(ctx.cwd) !== context.worktreePath) throw new Error(`/wf review 必须在 epic pane root 执行:${context.worktreePath}`);
    const task = requireEpicChild(deps, context, taskId);
    if (task.status !== "open") throw new Error(`${taskId} status 必须是 open,当前 ${task.status}`);
    if (task.assignee !== REVIEW_AGENT) throw new Error(`${taskId} assignee 必须是 ${REVIEW_AGENT},当前 ${task.assignee ?? "unassigned"}`);
    if (!deps.readyTasks(context.repositoryRoot).some((issue) => issue.id === taskId)) throw new Error(`${taskId} 当前不是 ready reviewer task`);
    const reservation = await deps.lifecycleLease(context, async () => {
      await requireOpenOwnedPane(context!, deps);
      const prior = requireNoBlockingRun(context!);
      const head = requireCleanPane(deps, context!);
      const specPath = requireSpecPath(task, context!);
      const { manifest, path: manifestPath } = loadIntegrationManifest(context!, taskId!, prior);
      const manifestText = assertIntegrationArtifacts(manifest, manifestPath);
      if (head !== manifest.commitSha) throw new Error(`review HEAD 与 integration commit 不一致:HEAD=${head},commit=${manifest.commitSha}`);
      const runId = deps.id();
      const artifactDir = prepareArtifactDir(context!, runId);
      state = createPaneRunState(context!, { runId, taskId: taskId!, kind: "review", agent: REVIEW_AGENT, baseCommit: manifest.baseCommit, artifactDir });
      writePaneRunState(context!, state);
      if (!deps.claim(context!.repositoryRoot, taskId!, REVIEW_AGENT)) {
        state = updatePaneRunState(context!, state, { status: "partial-cleanup", commitSha: manifest.commitSha, error: "atomic reviewer claim failed before delegation" });
        throw new Error(`${taskId} reviewer 原子 claim 失败;未发 delegation request`);
      }
      return { manifest, manifestPath, manifestText, specPath, runId, artifactDir };
    });
    const { manifest, manifestPath, manifestText, specPath, runId, artifactDir } = reservation;
    const reservedState = readPaneRunState(context);
    if (!reservedState || reservedState.runId !== runId || reservedState.status !== "running") throw new Error(`review run reservation lost:${runId}`);
    state = reservedState;
    const role = deps.roleConfig(REVIEW_AGENT);
    const request = buildRequest({
      runId, kind: "review", agent: REVIEW_AGENT,
      task: buildReviewPrompt({ taskId, specPath, manifestPath, manifest, expectedCwd: context.worktreePath }),
      cwd: context.worktreePath, role, schema: reviewResultSchema(),
    });
    saveRequest(artifactDir, request);
    const delegationApi = await deps.loadDelegationApi();
    const receipt = await deps.delegate(deps.events, delegationApi, request, { timeoutMs: DEFAULT_TIMEOUT_MS + 30_000 });
    writeReceiptArtifacts(artifactDir, receipt);
    const provenanceError = responseProvenance(receipt, request, role);
    const value = receipt.response.result?.kind === "structured" ? receipt.response.result.value : undefined;
    let resultError = provenanceError ?? (!validReviewResult(value, manifest) ? "invalid V2 reviewer result binding" : undefined);
    try {
      const postHead = requireCleanPane(deps, context);
      if (postHead !== manifest.commitSha) throw new Error(`review changed HEAD:${postHead}`);
      assertIntegrationArtifacts(manifest, manifestPath, manifestText);
    } catch (error) {
      resultError = resultError ?? `post-review integrity failed:${(error as Error).message}`;
    }
    if (resultError) {
      state = updatePaneRunState(context, state, { status: "partial-cleanup", childRunId: receipt.response.runId, commitSha: manifest.commitSha, error: resultError });
      deps.comment(context.repositoryRoot, taskId, `wf review run ${runId} partial-cleanup: ${resultError}. commit=${manifest.commitSha}; artifact=${artifactDir}`);
      const failed = failResult("review", new Error(resultError), context, taskId, runId);
      ctx.ui.notify(failed.summary, "error");
      return failed;
    }
    const review = value as Record<string, unknown>;
    const verdict = review.verdict as "pass" | "fail";
    if (verdict === "pass") {
      deps.comment(context.repositoryRoot, taskId, `wf review PASS run=${runId} child=${receipt.response.runId} baseline=${manifest.baseCommit} commit=${manifest.commitSha} artifact=${artifactDir}`);
      deps.close(context.repositoryRoot, taskId, `Reviewed task integration passed:commit=${manifest.commitSha},reviewRun=${runId}`);
      state = updatePaneRunState(context, state, { status: "completed", childRunId: receipt.response.runId, commitSha: manifest.commitSha });
    } else {
      deps.comment(context.repositoryRoot, taskId, `wf review FAIL run=${runId} commit=${manifest.commitSha}: ${JSON.stringify(review.issues)} artifact=${artifactDir}`);
      deps.update(context.repositoryRoot, taskId, { status: "open", assignee: DEV_AGENT });
      state = updatePaneRunState(context, state, {
        status: "review-failed", childRunId: receipt.response.runId, commitSha: manifest.commitSha, error: JSON.stringify(review.issues),
      });
    }
    const result: ManualTaskCommandResult = {
      ok: verdict === "pass", kind: "review", epicId: context.epicId, taskId, runId, childRunId: receipt.response.runId,
      status: state.status, summary: `${verdict === "pass" ? "✓" : "✗"} review ${taskId} ${verdict.toUpperCase()} run=${runId} commit=${manifest.commitSha}`,
      ...(verdict === "fail" ? { error: "review verdict=fail; task reassigned to pi-workflow.dev without automatic retry" } : {}),
    };
    ctx.ui.notify(result.summary, verdict === "pass" ? "info" : "warning");
    return result;
  } catch (error) {
    if (context && taskId && state?.status === "running") {
      try {
        state = updatePaneRunState(context, state, { status: "partial-cleanup", error: (error as Error).message });
        deps.comment(context.repositoryRoot, taskId, `wf review run ${state.runId} partial-cleanup before terminal receipt: ${(error as Error).message}. artifact=${state.artifactDir}`);
      } catch { /* preserve original error */ }
    }
    const result = failResult("review", error, context, taskId, state?.runId);
    ctx.ui.notify(result.summary, "error");
    return result;
  }
}
