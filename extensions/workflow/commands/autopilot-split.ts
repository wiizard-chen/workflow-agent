import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { EventBus, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import * as bd from "../../bd.ts";
import { reqPath, type WorkflowState } from "../../lib.ts";
import {
  nextAutopilotState, readAutopilotState, resolveAutopilotContext, writeAutopilotState,
  type AutopilotContext, type AutopilotState,
} from "../autopilot-state.ts";
import {
  clearSplitterCapabilityCeiling, registerSplitterCapabilityCeiling, validateSplitterCapabilityPreflight,
} from "../capabilities.ts";
import { delegateForeground, type DelegationReceipt, type DelegationRequest } from "../delegation-client.ts";
import {
  createDeliveryBinding, deliveryBindingPath, prepareDelivery, readDeliveryBinding, readDeliveryManifestSnapshot,
  persistDeliveryBinding, validateDeliveryBinding, type DeliveryManifest, type PrepareDeliveryResult,
} from "../delivery.ts";
import { listEpicWorktrees, resolveEpicWorktreeLayout } from "../epic-worktrees.ts";
import { readPaneRunState, resolveCurrentEpicPane, withPaneLifecycleLease, type PaneExecutionContext } from "../pane-execution.ts";
import { loadDelegationApi, loadProjectPanesApi, type DelegationPublicApi, type ProjectPanesApi } from "../project-pane-api.ts";
import {
  assertSplitterRuntimeBoundary, bundledAgentsDir, listAllStates, sha256File,
  workflowAgentConfig,
} from "../runtime.ts";
import { materializeProductionSplit, validSplitLogicalId, type SplitMaterializationResult, type SplitSubtaskInput } from "../tools/split.ts";

interface EventBusLike {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
}
interface RoleConfig { model: string; effort: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" }

export interface AutopilotSplitDeps {
  events: EventBusLike;
  states(repo: string): WorkflowState[];
  children(repo: string, epicId: string): bd.BdIssue[];
  dependencyEdges(repo: string, ids: string[]): bd.DependencyEdge[];
  readRunState(context: PaneExecutionContext): ReturnType<typeof readPaneRunState>;
  listWorktrees(repo: string): ReturnType<typeof listEpicWorktrees>;
  gitHead(cwd: string): string;
  branchHead(repo: string, branchRef: string): string;
  validateBinding(args: Parameters<typeof validateDeliveryBinding>[0]): ReturnType<typeof validateDeliveryBinding>;
  resolveLayout(repo: string, epicId: string): ReturnType<typeof resolveEpicWorktreeLayout>;
  materialize(args: Parameters<typeof materializeProductionSplit>[0]): SplitMaterializationResult;
  prepare(repository: string, epicId: string): PrepareDeliveryResult;
  resolvePane(cwd: string): PaneExecutionContext;
  resolveAutopilot(repo: string, epicId: string): AutopilotContext;
  readAutopilot(context: AutopilotContext): AutopilotState | undefined;
  writeAutopilot(context: AutopilotContext, state: AutopilotState): void;
  loadPaneApi(): Promise<ProjectPanesApi>;
  loadDelegationApi(): Promise<DelegationPublicApi>;
  delegate(events: EventBusLike, api: DelegationPublicApi, request: DelegationRequest, options: { timeoutMs: number; sessionId?: string }): Promise<DelegationReceipt>;
  roleConfig(agent: string): RoleConfig;
  registerCeiling(ctx: ExtensionCommandContext): void;
  clearCeiling(sessionId?: string): number;
  validatePreflight(input: DelegationRequest, ctx: any, expected: { agentFile: string; cwd: string; model: string; effort: string }): Promise<{ ok: true; baseLaunchContractDigest: string } | { ok: false; error: string }>;
  assertBoundary(repo: string): void;
  sha256(file: string): string | undefined;
  id(): string;
  lifecycleLease<T>(context: PaneExecutionContext, fn: () => Promise<T> | T): Promise<T>;
  now(): string;
  readDeliverySnapshot(file: string): ReturnType<typeof readDeliveryManifestSnapshot>;
  readBinding(file: string): ReturnType<typeof readDeliveryBinding>;
  createBinding(manifest: DeliveryManifest, now?: string, manifestSha256?: string): ReturnType<typeof createDeliveryBinding>;
  persistBinding(file: string, receipt: ReturnType<typeof createDeliveryBinding>): void;
  writeEmergencyAttention(artifactDir: string, receipt: Record<string, unknown>): string;
}

export interface AutopilotSplitResult {
  ok: boolean;
  epicId?: string;
  phase?: AutopilotState["phase"];
  authoritativePhase?: AutopilotState["phase"] | "unknown";
  /** Public preflight base digest; excludes pinned child-runtime prompt injection. */
  baseLaunchContractDigest?: string;
  /** Actual executor digest reported by the pinned child runtime. */
  actualLaunchContractDigest?: string;
  summary: string;
  error?: string;
}

const AGENT = "pi-workflow.splitter";
const TIMEOUT_MS = 30 * 60_000;

const defaults: Omit<AutopilotSplitDeps, "events"> = {
  states: (repo) => listAllStates(repo),
  children: (repo, epicId) => bd.children(repo, epicId),
  dependencyEdges: (repo, ids) => bd.dependencyEdges(repo, ids),
  readRunState: (context) => readPaneRunState(context),
  listWorktrees: (repo) => listEpicWorktrees(repo),
  gitHead: (cwd) => gitHead(cwd),
  branchHead: (repo, branchRef) => gitRefHead(repo, branchRef),
  validateBinding: (args) => validateDeliveryBinding(args),
  resolveLayout: (repo, epicId) => resolveEpicWorktreeLayout(repo, epicId),
  materialize: (args) => materializeProductionSplit(args),
  prepare: (repository, epicId) => prepareDelivery({ repository, epicId }),
  resolvePane: (cwd) => resolveCurrentEpicPane(cwd),
  resolveAutopilot: (repo, epicId) => resolveAutopilotContext(repo, epicId),
  readAutopilot: (context) => readAutopilotState(context),
  writeAutopilot: (context, state) => writeAutopilotState(context, state),
  loadPaneApi: () => loadProjectPanesApi(),
  loadDelegationApi: () => loadDelegationApi(),
  delegate: (events, api, request, options) => delegateForeground(events as EventBus, api, request, options),
  roleConfig: (agent) => workflowAgentConfig(agent) as RoleConfig,
  registerCeiling: (ctx) => registerSplitterCapabilityCeiling(ctx),
  clearCeiling: (sessionId) => clearSplitterCapabilityCeiling(sessionId),
  validatePreflight: (input, ctx, expected) => validateSplitterCapabilityPreflight(input, ctx, expected),
  assertBoundary: (repo) => assertSplitterRuntimeBoundary(repo),
  sha256: (file) => sha256File(file),
  id: () => randomUUID(),
  lifecycleLease: (context, fn) => withPaneLifecycleLease(context, fn),
  now: () => new Date().toISOString(),
  readDeliverySnapshot: (file) => readDeliveryManifestSnapshot(file),
  readBinding: (file) => readDeliveryBinding(file),
  createBinding: (manifest, now, hash) => createDeliveryBinding(manifest, now, hash),
  persistBinding: (file, receipt) => persistDeliveryBinding(file, receipt),
  writeEmergencyAttention: (artifactDir, receipt) => writeEmergencyAttentionReceipt(artifactDir, receipt),
};

function splitSchema(): Record<string, unknown> {
  return {
    type: "object", additionalProperties: false, required: ["subtasks"],
    properties: {
      subtasks: {
        type: "array", minItems: 1,
        items: {
          type: "object", additionalProperties: false,
          required: ["id", "title", "depends_on", "parallel_safe", "spec"],
          properties: {
            id: { type: "string", minLength: 1 }, title: { type: "string", minLength: 1 },
            depends_on: { type: "array", items: { type: "string", minLength: 1 }, uniqueItems: true },
            parallel_safe: { type: "boolean" }, spec: { type: "string", minLength: 1 },
          },
        },
      },
    },
  };
}

function validateCandidate(value: unknown): SplitSubtaskInput[] {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).join("|") !== "subtasks") throw new Error("splitter output 必须仅包含 subtasks");
  const subtasks = (value as { subtasks?: unknown }).subtasks;
  if (!Array.isArray(subtasks) || subtasks.length === 0) throw new Error("splitter subtasks 必须非空");
  const seen = new Set<string>();
  return subtasks.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`subtasks[${index}] 必须是 object`);
    const item = raw as Record<string, unknown>;
    const expected = ["depends_on", "id", "parallel_safe", "spec", "title"];
    if (Object.keys(item).sort().join("|") !== expected.join("|")) throw new Error(`subtasks[${index}] 字段必须精确为 id/title/depends_on/parallel_safe/spec`);
    if (typeof item.id !== "string" || !validSplitLogicalId(item.id) || typeof item.title !== "string" || !item.title.trim()
      || typeof item.spec !== "string" || !item.spec.trim() || typeof item.parallel_safe !== "boolean" || !Array.isArray(item.depends_on)) {
      throw new Error(`subtasks[${index}] shape 无效`);
    }
    if (!item.spec.includes("#") || item.spec.trim().length < 80) throw new Error(`subtasks[${index}] spec 不完整`);
    if (seen.has(item.id)) throw new Error(`重复 logical id:${item.id}`);
    const deps = item.depends_on;
    if (!deps.every((dep) => typeof dep === "string" && seen.has(dep)) || new Set(deps).size !== deps.length) throw new Error(`${item.id} 只能唯一依赖前序 logical id`);
    seen.add(item.id);
    return { id: item.id, title: item.title, depends_on: deps as string[], parallel_safe: item.parallel_safe, spec: item.spec };
  });
}

async function requireOpenPane(context: PaneExecutionContext, deps: AutopilotSplitDeps): Promise<void> {
  const api = await deps.loadPaneApi();
  const status = await api.getProjectPaneStatus({ cwd: context.worktreePath });
  if (!status.ok) throw new Error(`project pane status failed:${status.error.code}:${status.error.message}`);
  const ids = [status.data.binding?.paneId, status.data.runtime?.paneId].filter(Boolean);
  if (status.data.state !== "open" || status.data.ownership !== "verified" || status.data.projectRoot !== context.worktreePath
    || status.data.binding?.projectRoot !== context.worktreePath || ids.length !== 2 || new Set(ids).size !== 1) {
    throw new Error("/wf split 仅允许 verified owned open pane root");
  }
}

function gitHead(cwd: string): string {
  const result = spawnSync("git", ["-C", cwd, "rev-parse", "HEAD"], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`无法读取 Git HEAD:${cwd}`);
  return result.stdout.trim();
}

function gitRefHead(cwd: string, ref: string): string {
  const result = spawnSync("git", ["-C", cwd, "rev-parse", "--verify", ref], { encoding: "utf8" });
  if (result.status !== 0 || !/^[0-9a-f]{40}$/.test(result.stdout.trim())) throw new Error(`无法读取 Git ref:${ref}`);
  return result.stdout.trim();
}

function writeControllerEvidence(file: string, value: unknown, artifactDir: string): void {
  const canonicalDir = fs.realpathSync(artifactDir);
  const target = path.resolve(file);
  if (canonicalDir !== path.resolve(artifactDir) || path.dirname(target) !== canonicalDir || target !== path.join(canonicalDir, path.basename(target))) {
    throw new Error(`unsafe controller evidence path:${file}`);
  }
  fs.writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
}

function writeEmergencyAttentionReceipt(artifactDir: string, receipt: Record<string, unknown>): string {
  const canonicalDir = fs.realpathSync(artifactDir);
  const file = path.join(canonicalDir, "attention-emergency.json");
  writeControllerEvidence(file, receipt, canonicalDir);
  return file;
}

function evidenceFor(context: PaneExecutionContext, files: string[]): Array<{ kind: string; path?: string; sha256?: string }> {
  return files.filter((file) => fs.existsSync(file)).map((file) => ({ kind: path.basename(file), path: file, sha256: sha256File(file) }));
}

function attention(state: AutopilotState, reason: string, evidence: Array<{ kind: string; path?: string; sha256?: string }>, now: string): AutopilotState {
  return nextAutopilotState(state, {
    phase: "awaiting-human", suspendedPhase: "planning-awaiting-split",
    attention: { category: "integration", reason, evidence },
  }, now);
}

function samePreparedState(actual: AutopilotState | undefined, intended: AutopilotState): actual is AutopilotState {
  return Boolean(actual
    && actual.phase === "prepared-awaiting-go"
    && actual.revision === intended.revision
    && actual.ownerToken === intended.ownerToken
    && actual.repositoryRoot === intended.repositoryRoot
    && actual.epicId === intended.epicId
    && actual.branch === intended.branch
    && actual.worktreePath === intended.worktreePath
    && actual.prdPath === intended.prdPath
    && actual.prdSha256 === intended.prdSha256
    && actual.planningBaseline === intended.planningBaseline
    && actual.deliveryManifestPath === intended.deliveryManifestPath
    && actual.deliveryManifestSha256 === intended.deliveryManifestSha256
    && actual.deliveryBindingSha256 === intended.deliveryBindingSha256);
}

function authoritativeSnapshot(deps: AutopilotSplitDeps, context: AutopilotContext): {
  state?: AutopilotState;
  phase: AutopilotState["phase"] | "unknown";
  revision: number | null;
  sha256: string | null;
  error?: string;
} {
  try {
    const state = deps.readAutopilot(context);
    return {
      state,
      phase: state?.phase ?? "unknown",
      revision: state?.revision ?? null,
      sha256: fs.existsSync(context.statePath) ? deps.sha256(context.statePath) ?? null : null,
    };
  } catch (error) {
    return {
      phase: "unknown",
      revision: null,
      sha256: fs.existsSync(context.statePath) ? deps.sha256(context.statePath) ?? null : null,
      error: (error as Error).message,
    };
  }
}

async function persistAttentionOrEmergency(args: {
  deps: AutopilotSplitDeps; context: AutopilotContext; original: AutopilotState; reason: string;
  evidence: Array<{ kind: string; path?: string; sha256?: string }>; artifactDir: string; epicId: string;
}): Promise<AutopilotSplitResult> {
  let source = args.original;
  let lastError = "unknown";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const latest = args.deps.readAutopilot(args.context);
      if (!latest || latest.repositoryRoot !== source.repositoryRoot || latest.epicId !== source.epicId || latest.ownerToken !== source.ownerToken
        || latest.prdSha256 !== source.prdSha256 || latest.planningBaseline !== source.planningBaseline) {
        throw new Error("latest authoritative state identity is not safe for split attention");
      }
      if (latest.phase === "awaiting-human") {
        return {
          ok: false, epicId: args.epicId, phase: latest.phase, authoritativePhase: latest.phase,
          error: args.reason, summary: `✗ ${args.reason}; durable attention already recorded; no retry/delete.`,
        };
      }
      if (latest.phase !== "planning-awaiting-split") throw new Error(`latest authoritative phase cannot accept split attention:${latest.phase}`);
      source = latest;
      const next = attention(latest, args.reason, args.evidence, args.deps.now());
      args.deps.writeAutopilot(args.context, next);
      const readback = args.deps.readAutopilot(args.context);
      if (!readback || readback.phase !== "awaiting-human" || readback.revision !== next.revision || readback.attention?.reason !== args.reason) {
        throw new Error("attention readback mismatch");
      }
      return {
        ok: false, epicId: args.epicId, phase: readback.phase, authoritativePhase: readback.phase,
        error: args.reason, summary: `✗ ${args.reason}; durable evidence preserved; no auto retry/delete.`,
      };
    } catch (error) {
      lastError = (error as Error).message;
    }
  }

  const authoritative = authoritativeSnapshot(args.deps, args.context);
  const file = args.deps.writeEmergencyAttention(args.artifactDir, {
    schemaVersion: 1,
    kind: "attention-persistence-failed",
    epicId: args.epicId,
    reason: args.reason,
    statePath: args.context.statePath,
    authoritativePhase: authoritative.phase,
    authoritativeRevision: authoritative.revision,
    authoritativeStateSha256: authoritative.sha256,
    authoritativeReadError: authoritative.error ?? null,
    evidence: args.evidence,
    persistenceError: lastError,
    createdAt: args.deps.now(),
  });
  return {
    ok: false,
    epicId: args.epicId,
    authoritativePhase: authoritative.phase,
    error: `attention-persistence-failed:${lastError}`,
    summary: `✗ ${args.reason}; external emergency evidence only:${file}; durable phase ${authoritative.phase === "unknown" ? "unknown" : `unchanged=${authoritative.phase}`}; no retry/delete.`,
  };
}

function assertGraph(deps: AutopilotSplitDeps, repo: string, epicId: string, tasks: Array<{ id: string; logicalId: string; title: string; depends_on: string[]; parallel_safe: boolean }>): void {
  const children = deps.children(repo, epicId).filter((item) => item.issue_type === "task");
  if (children.length !== tasks.length || !tasks.every((task) => children.some((child) => child.id === task.id && child.title === task.title))) throw new Error("Beads child readback drift");
  const byLogical = new Map(tasks.map((task) => [task.logicalId, task.id]));
  const expected = tasks.flatMap((task) => task.depends_on.map((logical) => `${task.id}\0${byLogical.get(logical)}`)).sort();
  const actual = deps.dependencyEdges(repo, tasks.map((task) => task.id)).map((edge) => `${edge.issue_id}\0${edge.depends_on_id}`).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("Beads dependency readback drift");
}

export async function cmdPaneSplit(ctx: ExtensionCommandContext, events: EventBusLike, overrides: Partial<AutopilotSplitDeps> = {}): Promise<AutopilotSplitResult> {
  const deps = { ...defaults, events, ...overrides } as AutopilotSplitDeps;
  let pane: PaneExecutionContext | undefined;
  try {
    pane = deps.resolvePane(ctx.cwd);
    return await deps.lifecycleLease(pane, async () => {
      await requireOpenPane(pane!, deps);
      if (deps.readRunState(pane!)) throw new Error("/wf split 拒绝存在 pane active run evidence");
      const autopilotContext = deps.resolveAutopilot(pane!.repositoryRoot, pane!.epicId);
      const state = deps.readAutopilot(autopilotContext);
      if (!state || state.phase !== "planning-awaiting-split") throw new Error("/wf split 仅允许 planning-awaiting-split");
      if (deps.gitHead(pane!.worktreePath) !== state.planningBaseline || deps.gitHead(pane!.repositoryRoot) !== state.planningBaseline) throw new Error("planning baseline/HEAD drift");
      if (deps.sha256(state.prdPath) !== state.prdSha256) throw new Error("canonical PRD SHA drift");
      const workflows = deps.states(pane!.repositoryRoot).filter((item) => item.epicId === pane!.epicId && path.resolve(item.repo) === pane!.repositoryRoot);
      if (workflows.length !== 1 || reqPath(workflows[0], "prd.md") !== state.prdPath) throw new Error("canonical workflow state/PRD provenance drift");
      if (deps.children(pane!.repositoryRoot, pane!.epicId).some((item) => item.issue_type === "task")) throw new Error("planning split 要求 zero existing task");

      const runId = deps.id();
      const output = path.join(pane!.runtimeRoot, "runs", `split-${runId}`, "splitter.json");
      fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
      const role = deps.roleConfig(AGENT);
      const request: DelegationRequest = {
        requestId: runId, ownerRunId: `wf-e41-split:${runId}`, nodeId: `split:${runId}`,
        agent: AGENT, context: "fresh", cwd: pane!.repositoryRoot, model: role.model, thinking: role.effort,
        task: `Read only the canonical PRD at ${state.prdPath}. Return the strict structured split candidate. Do not write files, Beads, or Git.`,
        timeoutMs: TIMEOUT_MS, artifacts: true, result: { kind: "structured", schema: splitSchema() },
      };
      let receipt: DelegationReceipt;
      let baseLaunchContractDigest: string;
      deps.registerCeiling(ctx);
      try {
        deps.assertBoundary(pane!.repositoryRoot);
        const preflight = await deps.validatePreflight(request, ctx, {
          agentFile: path.join(bundledAgentsDir(), "splitter.md"),
          cwd: pane!.repositoryRoot,
          model: role.model,
          effort: role.effort,
        });
        if (!preflight.ok) throw new Error(preflight.error);
        baseLaunchContractDigest = preflight.baseLaunchContractDigest;
        // Repeat the mutable-overlay invariant immediately before emitting the
        // public delegation request; the earlier check protects preflight.
        deps.assertBoundary(pane!.repositoryRoot);
        receipt = await deps.delegate(events, await deps.loadDelegationApi(), request, { timeoutMs: TIMEOUT_MS, sessionId: ctx.sessionManager?.getSessionId?.() });
        deps.assertBoundary(pane!.repositoryRoot);
      } finally {
        deps.clearCeiling(ctx.sessionManager?.getSessionId?.());
      }
      const response = receipt.response;
      const actualLaunchContractDigest = response.launchContractDigest;
      if (response.status !== "completed" || !receipt.started || response.agent !== AGENT || response.model !== `${role.model}:${role.effort}`
        || response.thinking !== role.effort || !response.usage || !actualLaunchContractDigest
        || !/^[0-9a-f]{64}$/.test(actualLaunchContractDigest) || response.result?.kind !== "structured") {
        throw new Error(`splitter provenance failure:${response.status}:${response.error ?? "missing evidence"}`);
      }
      writeControllerEvidence(path.join(path.dirname(output), "launch-contract.json"), {
        schemaVersion: 1,
        kind: "splitter-launch-contract",
        baseLaunchContractDigest,
        actualLaunchContractDigest,
        runtimeBoundary: "exact-pinned-subagent-prompt-runtime",
        structuredOutput: true,
        refinementOverlay: "absent-pre-and-post-launch",
      }, path.dirname(output));
      writeControllerEvidence(output, response.result.value, path.dirname(output));
      const candidate = validateCandidate(response.result.value);
      if (deps.gitHead(pane!.worktreePath) !== state.planningBaseline || deps.gitHead(pane!.repositoryRoot) !== state.planningBaseline || deps.sha256(state.prdPath) !== state.prdSha256) {
        throw new Error("splitter completion provenance drift");
      }

      const workflow = workflows[0];
      const manifestPath = reqPath(workflow, "results", "split.json");
      const materialized = deps.materialize({ workflow, canonicalPrdPath: state.prdPath, requestedPrdPath: state.prdPath, manifestPath, subtasks: candidate });
      if (materialized.kind !== "created") {
        const reason = `split materialization ${materialized.kind}${"error" in materialized ? `:${materialized.error}` : "message" in materialized ? `:${materialized.message}` : ""}`;
        return await persistAttentionOrEmergency({ deps, context: autopilotContext, original: state, reason,
          evidence: evidenceFor(pane!, [manifestPath]), artifactDir: path.dirname(output), epicId: pane!.epicId });
      }
      try {
        assertGraph(deps, pane!.repositoryRoot, pane!.epicId, materialized.created);
        const prepared = deps.prepare(pane!.repositoryRoot, pane!.epicId);
        if (prepared.kind !== "complete") throw new Error(`delivery prepare failed:${prepared.error ?? "unknown"}`);
        const snapshot = deps.readDeliverySnapshot(prepared.manifest.manifestPath);
        if (!snapshot || snapshot.manifest.status !== "complete") throw new Error("complete delivery readback missing");
        const worktrees = deps.listWorktrees(pane!.repositoryRoot);
        const owned = worktrees.find((record) => record.owned && record.epicId === pane!.epicId);
        if (!owned || owned.path !== pane!.worktreePath || owned.branch !== pane!.branch || owned.head !== state.planningBaseline) throw new Error("planning worktree promotion identity drift");
        if (snapshot.manifest.prdSha256 !== state.prdSha256 || snapshot.manifest.baselineHead !== state.planningBaseline
          || snapshot.manifest.branch !== pane!.branch || snapshot.manifest.worktreePath !== pane!.worktreePath) throw new Error("delivery promotion provenance drift");
        assertGraph(deps, pane!.repositoryRoot, pane!.epicId, snapshot.manifest.tasks);
        let binding = deps.readBinding(deliveryBindingPath(snapshot.manifest));
        if (!binding) {
          binding = deps.createBinding(snapshot.manifest, deps.now(), snapshot.sha256);
          deps.persistBinding(deliveryBindingPath(snapshot.manifest), binding);
        }
        const finalMainHead = deps.gitHead(pane!.repositoryRoot);
        const finalWorktreeHead = deps.gitHead(pane!.worktreePath);
        const finalBranchHead = deps.branchHead(pane!.repositoryRoot, `refs/heads/${pane!.branch}`);
        if (finalMainHead !== state.planningBaseline || finalWorktreeHead !== state.planningBaseline || finalBranchHead !== state.planningBaseline) throw new Error("promotion-time main/branch/worktree HEAD drift");
        deps.validateBinding({ manifest: snapshot.manifest, manifestSha256: snapshot.sha256,
          layout: deps.resolveLayout(pane!.repositoryRoot, pane!.epicId), repositoryRoot: pane!.repositoryRoot,
          children: deps.children(pane!.repositoryRoot, pane!.epicId), dependencyEdges: deps.dependencyEdges(pane!.repositoryRoot, snapshot.manifest.tasks.map((task) => task.id)),
          head: finalMainHead, worktreeHead: finalWorktreeHead, receipt: binding });
        const bindingHash = deps.sha256(deliveryBindingPath(snapshot.manifest));
        if (!bindingHash) throw new Error("delivery binding hash missing");
        const latestBeforePromotion = deps.readAutopilot(autopilotContext);
        if (!latestBeforePromotion || latestBeforePromotion.revision !== state.revision || latestBeforePromotion.phase !== "planning-awaiting-split") throw new Error("promotion authoritative state revision drift");
        const next = nextAutopilotState(latestBeforePromotion, {
          phase: "prepared-awaiting-go",
          deliveryManifestPath: snapshot.manifest.manifestPath,
          deliveryManifestSha256: snapshot.sha256,
          deliveryBindingSha256: bindingHash,
        }, deps.now());
        let writeError: Error | undefined;
        try {
          deps.writeAutopilot(autopilotContext, next);
        } catch (error) {
          writeError = error as Error;
        }
        const preparedReadback = deps.readAutopilot(autopilotContext);
        if (samePreparedState(preparedReadback, next)) {
          return {
            ok: true,
            epicId: pane!.epicId,
            phase: preparedReadback.phase,
            authoritativePhase: preparedReadback.phase,
            baseLaunchContractDigest,
            actualLaunchContractDigest,
            summary: `✓ split/prepare/binding complete for ${pane!.epicId}; state=prepared-awaiting-go${writeError ? "; reconciled publish-then-throw" : ""}; next /wf go`,
          };
        }
        if (writeError) throw new Error(`prepared state write failed:${writeError.message}`);
        throw new Error("prepared state authoritative readback mismatch");
      } catch (error) {
        const reason = `split partial failure:${(error as Error).message}`;
        return await persistAttentionOrEmergency({ deps, context: autopilotContext, original: state, reason,
          evidence: evidenceFor(pane!, [manifestPath, path.join(pane!.runtimeRoot, "delivery.json"), path.join(pane!.runtimeRoot, "delivery-binding.json")]),
          artifactDir: path.dirname(output), epicId: pane!.epicId });
      }
    });
  } catch (error) {
    const message = (error as Error).message;
    return { ok: false, epicId: pane?.epicId, error: message, summary: `✗ /wf split: ${message}` };
  }
}
