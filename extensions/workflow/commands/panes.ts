import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import * as bd from "../../bd.ts";
import { ensureEpicWorktree, ensureExactBaselineEpicWorktree, ensureBoundEpicWorktree, createFreshEpicWorktree, listEpicWorktrees, resolveEpicWorktreeLayout, type EnsureEpicWorktreeResult } from "../epic-worktrees.ts";
import { paneRunBlocksClose, readPaneRunState, resolveCurrentEpicPane, withPaneLifecycleLease, type PaneRunState } from "../pane-execution.ts";
import { loadProjectPanesApi } from "../project-pane-api.ts";
import { readDeliveryManifest, readDeliveryManifestSnapshot, readDeliveryBinding, createDeliveryBinding, deliveryBindingPath, persistDeliveryBinding, validateDeliveryBinding, withDeliveryLifecycleLease, type DeliveryBindingInspection, type DeliveryBindingReceipt, type DeliveryManifest, type DeliveryManifestSnapshot } from "../delivery.ts";
import { sha256File, listAllStates } from "../runtime.ts";
import { reqPath, type WorkflowState } from "../../lib.ts";
import {
  createAutopilotState, readAutopilotState, resolveAutopilotContext, writeAutopilotState, withAutopilotControllerLease,
  type AutopilotContext, type AutopilotState,
} from "../autopilot-state.ts";

export const TESTED_PI_VERSION = "0.84.1";
export const TESTED_HERDR_VERSION = "0.8.0";

const CANONICAL_ASSIGNEES = new Set(["pi-workflow.dev", "pi-workflow.reviewer", "pi-workflow.final-reviewer"]);

interface CommandResult {
  status: number;
  stdout: string;
  stderr: string;
}

interface PaneApi {
  PROJECT_PANES_API_VERSION: 1;
  openProjectPane(options: { cwd: string; focus?: boolean }): Promise<any>;
  getProjectPaneStatus(options: { cwd: string }): Promise<any>;
  closeProjectPane(options: { cwd: string; requireIdle?: boolean }): Promise<any>;
}

export interface PaneCommandDeps {
  showEpic(repo: string, epicId: string): bd.BdIssue;
  children(repo: string, epicId: string): bd.BdIssue[];
  dependencyEdges(repo: string, issueIds: string[]): bd.DependencyEdge[];
  readyTasks(repo: string): bd.BdIssue[];
  ensureWorktree(repo: string, epicId: string): EnsureEpicWorktreeResult;
  ensurePlanningWorktree?(repo: string, epicId: string, baselineHead: string): EnsureEpicWorktreeResult;
  bindFreshWorktree?(repo: string, epicId: string, baselineHead: string): EnsureEpicWorktreeResult;
  recreateBoundWorktree?(repo: string, epicId: string): EnsureEpicWorktreeResult;
  listWorktrees(repo: string): ReturnType<typeof listEpicWorktrees>;
  resolveLayout(repo: string, epicId: string): ReturnType<typeof resolveEpicWorktreeLayout>;
  loadApi(): Promise<PaneApi>;
  run(command: string, args: string[]): CommandResult;
  env: NodeJS.ProcessEnv;
  delay(ms: number): Promise<void>;
  readRunState(cwd: string): PaneRunState | undefined;
  lifecycleLease<T>(cwd: string, fn: () => Promise<T> | T): Promise<T>;
  readDeliveryManifest(layout: ReturnType<typeof resolveEpicWorktreeLayout>): DeliveryManifest | undefined;
  readDeliverySnapshot?(layout: ReturnType<typeof resolveEpicWorktreeLayout>): DeliveryManifestSnapshot | undefined;
  readDeliveryBinding?(file: string): DeliveryBindingReceipt | undefined;
  createDeliveryBinding?(manifest: DeliveryManifest, now?: string, manifestSha256?: string): DeliveryBindingReceipt;
  persistDeliveryBinding?(file: string, receipt: DeliveryBindingReceipt): void;
  deliveryLease<T>(runtimeRoot: string, fn: () => Promise<T> | T): Promise<T>;
  branchExists?(repo: string, branchRef: string): boolean;
  branchHead?(repo: string, branchRef: string): string | undefined;
  gitHead(repo: string): string | undefined;
  workflowStates?(repo: string): WorkflowState[];
  resolveAutopilot?(repo: string, epicId: string): AutopilotContext;
  readAutopilot?(context: AutopilotContext): AutopilotState | undefined;
  writeAutopilot?(context: AutopilotContext, state: AutopilotState): void;
  controllerLease?<T>(context: AutopilotContext, fn: () => Promise<T> | T): Promise<T>;
  sha256?(file: string): string | undefined;
}

export interface EpicPaneCommandResult {
  epicId: string;
  ok: boolean;
  summary: string;
  error?: string;
  worktreePath?: string;
  branch?: string;
  paneState?: string;
  agentStatus?: string;
  trust?: string;
  readyTaskIds?: string[];
  runId?: string;
  runTaskId?: string;
  runKind?: string;
  runStatus?: string;
  runAgent?: string;
  runArtifactDir?: string;
  receiptStatus?: string;
  receiptChildRunId?: string;
  receiptModel?: string;
  receiptTurns?: number;
  deliveryStatus?: string;
  deliveryBaseline?: string;
  deliveryPrdSha256?: string;
  deliverySplitSha256?: string;
  deliveryClosedTaskCount?: number;
  deliveryTotalTaskCount?: number;
  autopilotPhase?: string;
  autopilotCurrentTaskId?: string;
  autopilotReason?: string;
  autopilotNextAction?: string;
}

const defaultDeps: PaneCommandDeps = {
  showEpic: (repo, epicId) => bd.show(repo, epicId),
  children: (repo, epicId) => bd.children(repo, epicId),
  dependencyEdges: (repo, issueIds) => bd.dependencyEdges(repo, issueIds),
  readyTasks: (repo) => bd.readyTasks(repo),
  ensureWorktree: (repo, epicId) => ensureEpicWorktree(repo, epicId),
  ensurePlanningWorktree: (repo, epicId, baselineHead) => ensureExactBaselineEpicWorktree(repo, epicId, baselineHead),
  bindFreshWorktree: (repo, epicId, baselineHead) => createFreshEpicWorktree(repo, epicId, baselineHead),
  recreateBoundWorktree: (repo, epicId) => ensureBoundEpicWorktree(repo, epicId),
  listWorktrees: (repo) => listEpicWorktrees(repo),
  resolveLayout: (repo, epicId) => resolveEpicWorktreeLayout(repo, epicId),
  loadApi: () => loadProjectPanesApi() as Promise<PaneApi>,
  run: (command, args) => {
    const result = spawnSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return {
      status: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.error?.message ?? result.stderr ?? "",
    };
  },
  env: process.env,
  delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  readRunState: (cwd) => readPaneRunState(resolveCurrentEpicPane(cwd)),
  lifecycleLease: (cwd, fn) => withPaneLifecycleLease(resolveCurrentEpicPane(cwd), fn),
  deliveryLease: (runtimeRoot, fn) => withDeliveryLifecycleLease(runtimeRoot, fn),
  readDeliveryManifest: (layout) => readDeliveryManifest(path.join(layout.worktreeBase, ".pi-workflow-runtime", layout.epicId, "delivery.json")),
  readDeliverySnapshot: (layout) => readDeliveryManifestSnapshot(path.join(layout.worktreeBase, ".pi-workflow-runtime", layout.epicId, "delivery.json")),
  readDeliveryBinding: (file) => readDeliveryBinding(file),
  createDeliveryBinding: (manifest, now, manifestSha256) => createDeliveryBinding(manifest, now, manifestSha256),
  persistDeliveryBinding: (file, receipt) => persistDeliveryBinding(file, receipt),
  branchExists: (repo, branchRef) => {
    const result = spawnSync("git", ["-C", repo, "show-ref", "--verify", "--quiet", branchRef], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return result.status === 0;
  },
  branchHead: (repo, branchRef) => {
    const result = spawnSync("git", ["-C", repo, "rev-parse", "--verify", branchRef], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return result.status === 0 ? (result.stdout ?? "").trim() : undefined;
  },
  gitHead: (repo) => {
    const result = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return result.status === 0 ? (result.stdout ?? "").trim() : undefined;
  },
  workflowStates: (repo) => listAllStates(repo),
  resolveAutopilot: (repo, epicId) => resolveAutopilotContext(repo, epicId),
  readAutopilot: (context) => readAutopilotState(context),
  writeAutopilot: (context, state) => writeAutopilotState(context, state),
  controllerLease: async (context, fn) => await withAutopilotControllerLease(context, fn),
  sha256: (file) => sha256File(file),
};

function mergedDeps(overrides: Partial<PaneCommandDeps> = {}): PaneCommandDeps {
  const deps = { ...defaultDeps, ...overrides } as PaneCommandDeps;
  // Keep existing command-level test/integration adapters source-compatible:
  // an explicit ensureWorktree adapter is the old single operation and must not
  // be shadowed by the production Git bind helpers.
  if (Object.prototype.hasOwnProperty.call(overrides, "ensureWorktree") && !Object.prototype.hasOwnProperty.call(overrides, "bindFreshWorktree")) {
    deps.bindFreshWorktree = undefined;
    deps.recreateBoundWorktree = undefined;
  }
  if (Object.prototype.hasOwnProperty.call(overrides, "readDeliveryManifest") && !Object.prototype.hasOwnProperty.call(overrides, "readDeliverySnapshot")) {
    deps.readDeliverySnapshot = (layout) => {
      const manifest = deps.readDeliveryManifest(layout);
      if (!manifest) return undefined;
      const identity = JSON.stringify(manifest);
      const stableManifest = JSON.parse(identity) as DeliveryManifest;
      return {
        manifest: stableManifest,
        text: identity,
        sha256: sha256File(manifest.manifestPath) ?? createHash("sha256").update(identity).digest("hex"),
      };
    };
  }
  return deps;
}

export function parseEpicIds(args: string): string[] {
  const ids = args.trim().split(/\s+/).filter(Boolean);
  return [...new Set(ids)];
}

function versionFrom(text: string): string | undefined {
  return text.match(/\b(\d+\.\d+\.\d+)\b/)?.[1];
}

export async function paneRuntimePreflight(overrides: Partial<PaneCommandDeps> = {}): Promise<{ api: PaneApi; piVersion: string; herdrVersion: string }> {
  const deps = mergedDeps(overrides);
  const piOutput = deps.env.WF_PI_RUNTIME_VERSION?.trim() || (() => {
    const result = deps.run("pi", ["--version"]);
    if (result.status !== 0) throw new Error(`无法检测 Pi 版本:${result.stderr.trim() || `exit ${result.status}`}`);
    return result.stdout.trim();
  })();
  const piVersion = versionFrom(piOutput);
  if (piVersion !== TESTED_PI_VERSION) {
    throw new Error(`project pane 仅验证 Pi ${TESTED_PI_VERSION};当前 ${piVersion ?? (piOutput || "unknown")},请先重跑 SPIKE-3`);
  }
  const herdr = deps.run("herdr", ["--version"]);
  if (herdr.status !== 0) throw new Error(`Herdr preflight 失败:${herdr.stderr.trim() || `exit ${herdr.status}`}`);
  const herdrVersion = versionFrom(`${herdr.stdout}\n${herdr.stderr}`);
  if (herdrVersion !== TESTED_HERDR_VERSION) {
    throw new Error(`project pane 仅验证 Herdr ${TESTED_HERDR_VERSION};当前 ${herdrVersion ?? "unknown"},请先重跑 SPIKE-3`);
  }
  const api = await deps.loadApi();
  if (api.PROJECT_PANES_API_VERSION !== 1) throw new Error(`project panes API 版本漂移:${String(api.PROJECT_PANES_API_VERSION)}`);
  return { api, piVersion, herdrVersion };
}

function requireEpic(deps: PaneCommandDeps, repo: string, epicId: string, allowClosed: boolean): bd.BdIssue {
  const issue = deps.showEpic(repo, epicId);
  if (issue.issue_type !== "epic") throw new Error(`${epicId} 不是 Beads epic`);
  if (!allowClosed && issue.status === "closed") throw new Error(`${epicId} 已关闭,拒绝 build pane`);
  return issue;
}

function readyForEpic(deps: PaneCommandDeps, repo: string, epicId: string): bd.BdIssue[] {
  const childIds = new Set(deps.children(repo, epicId).filter((issue) => issue.issue_type === "task").map((issue) => issue.id));
  const tasks = deps.readyTasks(repo).filter((issue) => childIds.has(issue.id));
  const invalid = tasks.filter((task) => !task.assignee?.trim() || !CANONICAL_ASSIGNEES.has(task.assignee.trim()));
  if (invalid.length) {
    throw new Error(`ready task assignee 必须是 canonical pi-workflow role:${invalid.map((task) => `${task.id}=${task.assignee?.trim() || "unassigned"}`).join(",")}`);
  }
  return tasks;
}

function readyLines(tasks: bd.BdIssue[]): string[] {
  if (tasks.length === 0) return ["  ready: (none)"];
  return tasks.map((task) => {
    const assignee = task.assignee?.trim() || "unassigned";
    const supported = assignee === "unassigned" || CANONICAL_ASSIGNEES.has(assignee);
    return `  ready: ${task.id} [${assignee}]${supported ? "" : " ⚠ unsupported-assignee"} ${task.title}`;
  });
}

function inspectDelivery(deps: PaneCommandDeps, layout: ReturnType<typeof resolveEpicWorktreeLayout>, snapshot: DeliveryManifestSnapshot, children: bd.BdIssue[], worktreeHead?: string, receipt?: DeliveryBindingReceipt): DeliveryBindingInspection {
  const manifest = snapshot.manifest;
  return validateDeliveryBinding({
    manifest,
    manifestSha256: snapshot.sha256,
    layout,
    repositoryRoot: layout.repositoryRoot,
    children,
    dependencyEdges: deps.dependencyEdges(layout.repositoryRoot, manifest.tasks.map((task) => task.id)),
    head: deps.gitHead(layout.repositoryRoot),
    worktreeHead,
    receipt,
  });
}

function assertFirstDeliveryBindIsFresh(deps: PaneCommandDeps, layout: ReturnType<typeof resolveEpicWorktreeLayout>): void {
  const records = deps.listWorktrees(layout.repositoryRoot);
  const existing = records.find((record) => path.resolve(record.path) === path.resolve(layout.worktreePath) || record.branchRef === layout.branchRef);
  if (existing) {
    throw new Error(`delivery 首次绑定拒绝复用 preexisting worktree/branch:path=${existing.path},branch=${existing.branchRef ?? "detached"}`);
  }
  try {
    const stat = fs.lstatSync(layout.worktreePath);
    throw new Error(`delivery 首次绑定拒绝复用 preexisting path:${layout.worktreePath} (${stat.isDirectory() ? "directory" : "entry"})`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (deps.branchExists?.(layout.repositoryRoot, layout.branchRef)) {
    throw new Error(`delivery 首次绑定拒绝复用 preexisting branch:${layout.branch}`);
  }
}

function publicError(result: any): string {
  if (result?.error) return `${result.error.code}: ${result.error.message}`;
  return "unknown project-pane API error";
}

function assertPaneIdentity(data: any, worktreePath: string, expectedPaneId?: string): string {
  const canonicalRoot = fs.realpathSync(worktreePath);
  const paneIds = [expectedPaneId, data?.binding?.paneId, data?.runtime?.paneId].filter(Boolean);
  if (data?.projectRoot !== canonicalRoot || data?.binding?.projectRoot !== canonicalRoot) {
    throw new Error(`project pane root identity mismatch:expected=${canonicalRoot},api=${data?.projectRoot ?? "missing"},binding=${data?.binding?.projectRoot ?? "missing"}`);
  }
  if (paneIds.length === 0 || new Set(paneIds).size !== 1) {
    throw new Error(`project pane id identity mismatch:${paneIds.join(",") || "missing"}`);
  }
  return paneIds[0];
}

async function statusPostcondition(api: PaneApi, cwd: string, deps: PaneCommandDeps): Promise<any> {
  let last: any;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    last = await api.getProjectPaneStatus({ cwd });
    if (last?.ok && last.data?.state === "open" && last.data?.ownership === "verified") return last;
    if (attempt < 4) await deps.delay(150);
  }
  return last;
}

function notifyResults(ctx: ExtensionCommandContext, title: string, results: EpicPaneCommandResult[]): void {
  const failures = results.filter((result) => !result.ok);
  const body = results.map((result) => result.summary).join("\n\n");
  ctx.ui.notify(`${title}\n${body}`, failures.length ? "warning" : "info");
}

function requireStableDeliverySnapshot(expected: DeliveryManifestSnapshot, actual: DeliveryManifestSnapshot | undefined, phase: string): DeliveryManifestSnapshot {
  if (!actual) throw new Error(`delivery manifest 在 ${phase} 消失，拒绝继续`);
  if (expected.sha256 !== actual.sha256 || JSON.stringify(expected.manifest) !== JSON.stringify(actual.manifest)) {
    throw new Error(`delivery manifest 在 ${phase} 发生 hash/identity drift`);
  }
  return actual;
}

function planningIdentity(state: AutopilotState): string {
  return JSON.stringify({ schemaVersion: state.schemaVersion, ownerToken: state.ownerToken, phase: state.phase, repositoryRoot: state.repositoryRoot, epicId: state.epicId, branch: state.branch, worktreePath: state.worktreePath, prdPath: state.prdPath, prdSha256: state.prdSha256, planningBaseline: state.planningBaseline, createdAt: state.createdAt });
}

function requireExactPlanningState(actual: AutopilotState | undefined, expected: AutopilotState): AutopilotState {
  if (!actual || actual.phase !== "planning-awaiting-split" || planningIdentity(actual) !== planningIdentity(expected)) throw new Error("planning autopilot authoritative state drift");
  return actual;
}

export async function cmdPaneBuild(ctx: ExtensionCommandContext, args: string, overrides: Partial<PaneCommandDeps> = {}): Promise<EpicPaneCommandResult[]> {
  const epicIds = parseEpicIds(args);
  if (epicIds.length !== 1) {
    ctx.ui.notify("用法:/wf build <epicId>。E41 build 一次必须精确指定一个 epic；build 不启动 role。", "error");
    return [];
  }
  const deps = mergedDeps(overrides);
  let api: PaneApi;
  try { ({ api } = await paneRuntimePreflight(deps)); }
  catch (error) { ctx.ui.notify(`project pane preflight 失败:${(error as Error).message}`, "error"); return []; }

  const results: EpicPaneCommandResult[] = [];
  for (const epicId of epicIds) {
    try {
      const layout = deps.resolveLayout(ctx.cwd, epicId);
      const repositoryRoot = layout.repositoryRoot;
      const epic = requireEpic(deps, repositoryRoot, epicId, false);
      const runtimeRoot = path.join(layout.worktreeBase, ".pi-workflow-runtime", layout.epicId);
      const deliveryBuild = async () => {
        // Preserve the E17 pre-mutation assignee gate, then re-read ready tasks
        // only after the final post-open delivery reconciliation for display.
        readyForEpic(deps, repositoryRoot, epicId);
        const readSnapshot = () => deps.readDeliverySnapshot?.(layout);
        // The lease is deliberately acquired before this first read. Every
        // snapshot hashes and parses the same no-follow file descriptor.
        let snapshot = readSnapshot();
        const firstSnapshot = snapshot;
        const beforeEnsure = readSnapshot();
        if (firstSnapshot) snapshot = requireStableDeliverySnapshot(firstSnapshot, beforeEnsure, "generic ensure 前");
        else if (beforeEnsure) snapshot = beforeEnsure;

        let delivery: DeliveryBindingInspection | undefined;
        let binding: DeliveryBindingReceipt | undefined;
        if (snapshot) {
          snapshot = requireStableDeliverySnapshot(snapshot, readSnapshot(), "ensure 前");
          const manifest = snapshot.manifest;
          const bindingFile = deliveryBindingPath(manifest);
          binding = deps.readDeliveryBinding?.(bindingFile);
          const currentChildren = deps.children(repositoryRoot, epicId);
          if (binding) {
            // A bound delivery may only reuse its still-existing branch. If the
            // worktree disappeared, the helper attaches that existing ref; it
            // never recreates a deleted branch from main.
            delivery = inspectDelivery(deps, layout, snapshot, currentChildren, undefined, binding);
          } else {
            inspectDelivery(deps, layout, snapshot, currentChildren);
            assertFirstDeliveryBindIsFresh(deps, layout);
          }
        }

        const beforeWorktree = readSnapshot();
        if (snapshot) snapshot = requireStableDeliverySnapshot(snapshot, beforeWorktree, "ensure 调用前");
        else if (beforeWorktree) throw new Error("delivery manifest appeared immediately before manual ensure; refusing downgrade");
        const manifest = snapshot?.manifest;
        let planningContext: AutopilotContext | undefined;
        let planningState: AutopilotState | undefined;
        let planningBaseline: string | undefined;
        if (!snapshot) {
          const states = (deps.workflowStates?.(repositoryRoot) ?? []).filter((state) => state.epicId === epicId && path.resolve(state.repo) === repositoryRoot);
          const existingTasks = deps.children(repositoryRoot, epicId).filter((issue) => issue.issue_type === "task");
          if (states.length > 0 && existingTasks.length === 0) {
            if (states.length !== 1) throw new Error(`epic ${epicId} 必须唯一定位 workflow state，实际 ${states.length}`);
            const workflow = states[0];
            const stateFile = reqPath(workflow, "state.json");
            const prdPath = reqPath(workflow, "prd.md");
            for (const [file, label] of [[stateFile, "workflow state"], [prdPath, "canonical PRD"]] as const) {
              const stat = fs.lstatSync(file);
              if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(file) !== path.resolve(file)) throw new Error(`${label} 必须是 canonical regular file:${file}`);
            }
            planningBaseline = deps.gitHead(repositoryRoot);
            const prdSha256 = deps.sha256?.(prdPath);
            if (!planningBaseline || !/^[0-9a-f]{40}$/.test(planningBaseline) || !prdSha256) throw new Error("无法绑定 canonical PRD SHA/main baseline");
            planningContext = deps.resolveAutopilot?.(repositoryRoot, epicId);
            if (!planningContext || !deps.readAutopilot || !deps.writeAutopilot) throw new Error("autopilot state authority unavailable");
            planningState = deps.readAutopilot(planningContext);
            if (planningState && (planningState.phase !== "planning-awaiting-split" || planningState.prdPath !== prdPath || planningState.prdSha256 !== prdSha256 || planningState.planningBaseline !== planningBaseline)) {
              throw new Error("planning autopilot identity drift");
            }
          }
        }
        const worktree = manifest
          ? (binding
            ? (deps.recreateBoundWorktree?.(repositoryRoot, epicId) ?? deps.ensureWorktree(repositoryRoot, epicId))
            : (deps.bindFreshWorktree?.(repositoryRoot, epicId, manifest.baselineHead) ?? deps.ensureWorktree(repositoryRoot, epicId)))
          : (planningBaseline
            ? (deps.ensurePlanningWorktree?.(repositoryRoot, epicId, planningBaseline) ?? deps.ensureWorktree(repositoryRoot, epicId))
            : deps.ensureWorktree(repositoryRoot, epicId));
        if (planningState && (path.resolve(planningState.worktreePath) !== path.resolve(worktree.worktreePath) || planningState.branch !== worktree.branch)) {
          throw new Error("planning worktree identity drift");
        }
        if (planningBaseline && worktree.head !== planningBaseline) {
          throw new Error(`planning worktree baseline drift:expected=${planningBaseline},actual=${worktree.head}`);
        }
        if (planningContext && !planningState) {
          const workflow = (deps.workflowStates?.(repositoryRoot) ?? []).find((state) => state.epicId === epicId)!;
          const prdPath = reqPath(workflow, "prd.md");
          planningState = createAutopilotState(planningContext, { prdPath, prdSha256: deps.sha256!(prdPath)!, planningBaseline: planningBaseline! });
        }
        let boundDelivery = delivery;
        if (snapshot && manifest) {
          if (worktree.branch !== layout.branch || path.resolve(worktree.worktreePath) !== path.resolve(layout.worktreePath) || path.resolve(worktree.repositoryRoot) !== path.resolve(layout.repositoryRoot)) {
            throw new Error(`delivery worktree identity drift:expected=${layout.worktreePath}/${layout.branch},actual=${worktree.worktreePath}/${worktree.branch}`);
          }
          if (!binding) {
            if (!worktree.created || worktree.reused || worktree.head !== manifest.baselineHead) {
              throw new Error(`delivery 首次绑定要求 fresh exact-baseline worktree:created=${worktree.created},reused=${worktree.reused},expected=${manifest.baselineHead},actual=${worktree.head}`);
            }
            const createdBinding = deps.createDeliveryBinding?.(manifest, undefined, snapshot.sha256);
            if (!createdBinding || !deps.persistDeliveryBinding) throw new Error("delivery binding persistence unavailable");
            deps.persistDeliveryBinding(deliveryBindingPath(manifest), createdBinding);
            binding = createdBinding;
          }
          snapshot = requireStableDeliverySnapshot(snapshot, readSnapshot(), "pane open 前");
          const preOpenWorktreeHead = deps.gitHead(worktree.worktreePath);
          if (!preOpenWorktreeHead) throw new Error("delivery worktree HEAD missing before pane open");
          // Beads task/dependency and PRD/split state are sampled immediately
          // before opening, ahead of the final ref comparison.
          boundDelivery = inspectDelivery(deps, layout, snapshot, deps.children(repositoryRoot, epicId), preOpenWorktreeHead, binding);
          if (deps.branchExists && !deps.branchExists(repositoryRoot, layout.branchRef)) {
            throw new Error(`delivery branch drift: bound branch is missing:${layout.branch}`);
          }
          const preOpenBranchHead = deps.branchHead?.(repositoryRoot, layout.branchRef);
          if (!preOpenBranchHead || preOpenBranchHead !== preOpenWorktreeHead || preOpenBranchHead !== worktree.head) {
            throw new Error(`delivery branch/worktree HEAD drift before pane open:ensured=${worktree.head},branch=${preOpenBranchHead ?? "missing"},worktree=${preOpenWorktreeHead}`);
          }
        } else if (readSnapshot()) {
          throw new Error("delivery manifest appeared during manual build; refusing unbound pane open");
        }

        if (planningContext && planningState) {
          const workflow = (deps.workflowStates?.(repositoryRoot) ?? []).filter((state) => state.epicId === epicId && path.resolve(state.repo) === repositoryRoot);
          if (workflow.length !== 1) throw new Error("planning workflow state drift before publication");
          const currentPrdHash = deps.sha256?.(planningState.prdPath);
          const currentMainHead = deps.gitHead(repositoryRoot);
          const currentWorktreeHead = deps.gitHead(worktree.worktreePath);
          const currentBranchHead = deps.branchHead?.(repositoryRoot, layout.branchRef) ?? currentWorktreeHead;
          if (currentPrdHash !== planningState.prdSha256 || currentMainHead !== planningState.planningBaseline || currentWorktreeHead !== planningState.planningBaseline || currentBranchHead !== planningState.planningBaseline) {
            throw new Error("planning PRD/main/worktree identity drift before state publication");
          }
          const authoritative = deps.readAutopilot!(planningContext);
          if (authoritative) planningState = requireExactPlanningState(authoritative, planningState);
          else { deps.writeAutopilot!(planningContext, planningState); planningState = requireExactPlanningState(deps.readAutopilot!(planningContext), planningState); }
        }

        let opened: any;
        let status: any;
        try {
          opened = await api.openProjectPane({ cwd: worktree.worktreePath, focus: true });
          if (!opened?.ok) throw new Error(publicError(opened));
          const openedHerdrVersion = versionFrom(opened.data?.binding?.herdrVersion ?? "");
          if (openedHerdrVersion && openedHerdrVersion !== TESTED_HERDR_VERSION) {
            throw new Error(`pane binding Herdr 版本漂移:${openedHerdrVersion}`);
          }
          status = await statusPostcondition(api, worktree.worktreePath, deps);
          if (!status?.ok) throw new Error(publicError(status));
          if (status.data.state !== "open" || status.data.ownership !== "verified") {
            throw new Error(`open postcondition 失败:state=${status.data.state},ownership=${status.data.ownership}`);
          }
          if (snapshot && binding) {
            snapshot = requireStableDeliverySnapshot(snapshot, readSnapshot(), "pane open 后");
            if (deps.branchExists && !deps.branchExists(repositoryRoot, layout.branchRef)) {
              throw new Error(`delivery branch drift after pane open: bound branch is missing:${layout.branch}`);
            }
            const postOpenBranchHead = deps.branchHead?.(repositoryRoot, layout.branchRef);
            const postOpenWorktreeHead = deps.gitHead(worktree.worktreePath);
            if (!postOpenBranchHead || !postOpenWorktreeHead || postOpenBranchHead !== postOpenWorktreeHead) {
              throw new Error(`delivery branch/worktree HEAD drift after pane open:branch=${postOpenBranchHead ?? "missing"},worktree=${postOpenWorktreeHead ?? "missing"}`);
            }
            // Re-read canonical Beads after the pane mutation and before
            // reporting it ready. Any drift fails and triggers idle close.
            boundDelivery = inspectDelivery(deps, layout, snapshot, deps.children(repositoryRoot, epicId), postOpenBranchHead, binding);
          }
          if (planningContext && planningState) {
            const currentPrdHash = deps.sha256?.(planningState.prdPath);
            const currentMainHead = deps.gitHead(repositoryRoot);
            const currentWorktreeHead = deps.gitHead(worktree.worktreePath);
            const currentBranchHead = deps.branchHead?.(repositoryRoot, layout.branchRef) ?? currentWorktreeHead;
            if (currentPrdHash !== planningState.prdSha256 || currentMainHead !== planningState.planningBaseline || currentWorktreeHead !== planningState.planningBaseline || currentBranchHead !== planningState.planningBaseline) {
              throw new Error("planning PRD/main/worktree identity drift after pane open");
            }
            planningState = requireExactPlanningState(deps.readAutopilot!(planningContext), planningState);
          }
        } catch (error) {
          if (opened?.ok) {
            const rollback = await api.closeProjectPane({ cwd: worktree.worktreePath, requireIdle: true });
            if (!rollback?.ok) throw new Error(`${(error as Error).message}; pane rollback failed:${publicError(rollback)}`);
          }
          throw error;
        }
        const paneId = assertPaneIdentity(status.data, worktree.worktreePath, opened.data?.binding?.paneId);
        const tasks = readyForEpic(deps, repositoryRoot, epicId);
        const summary = [
          `✓ ${epicId} ${epic.title}`,
          `  worktree:${worktree.worktreePath} (${worktree.created ? "created" : "reused"})`,
          `  branch:${worktree.branch}`,
          `  pane:${paneId} state=open agent=${status.data.runtime?.agentStatus ?? "unknown"}`,
          `  trust:${status.data.trust} — 请在可见 pane 中人工确认 Trust/提示；本命令不会启动 role。`,
          ...(boundDelivery ? [
            `  delivery:${boundDelivery.manifest.status} baseline=${boundDelivery.manifest.baselineHead}`,
            `  identity:prd=${boundDelivery.prdSha256.slice(0, 8)} split=${boundDelivery.splitSha256.slice(0, 8)} tasks=${boundDelivery.closedTaskCount}/${boundDelivery.totalTaskCount}`,
          ] : []),
          ...(planningState ? [
            `  autopilot:${planningState.phase} prd=${planningState.prdSha256.slice(0, 8)} baseline=${planningState.planningBaseline}`,
            `  next:在 visible pane 人工确认 Trust 后运行 /wf split`,
          ] : []),
          ...readyLines(tasks),
        ].join("\n");
        results.push({
          epicId, ok: true, summary, worktreePath: worktree.worktreePath, branch: worktree.branch,
          paneState: status.data.state, agentStatus: status.data.runtime?.agentStatus, trust: status.data.trust,
          readyTaskIds: tasks.map((task) => task.id),
          ...(boundDelivery ? {
            deliveryStatus: boundDelivery.manifest.status,
            deliveryBaseline: boundDelivery.manifest.baselineHead,
            deliveryPrdSha256: boundDelivery.prdSha256,
            deliverySplitSha256: boundDelivery.splitSha256,
            deliveryClosedTaskCount: boundDelivery.closedTaskCount,
            deliveryTotalTaskCount: boundDelivery.totalTaskCount,
          } : {}),
        });
      };
      // Every build, including manual/no-manifest builds, uses the same
      // external lifecycle lease. The lease helper creates only the canonical
      // external runtime root; it never creates a worktree or pane.
      await deps.deliveryLease(runtimeRoot, deliveryBuild);
    } catch (error) {
      results.push({ epicId, ok: false, error: (error as Error).message, summary: `✗ ${epicId}: ${(error as Error).message}` });
    }
  }
  notifyResults(ctx, "E17 visible epic panes", results);
  return results;
}

function readLatestReceipt(run: PaneRunState | undefined): { status: string; childRunId?: string; model?: string; turns?: number } | undefined {
  if (!run) return undefined;
  const file = path.join(run.artifactDir, "response.json");
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("not a regular receipt");
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value) || value.requestId !== run.runId || typeof value.status !== "string") {
      throw new Error("receipt identity mismatch");
    }
    return {
      status: value.status,
      childRunId: typeof value.runId === "string" ? value.runId : undefined,
      model: typeof value.model === "string" ? value.model : undefined,
      turns: Number.isInteger(value.usage?.turns) ? value.usage.turns : undefined,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`invalid run receipt:${file}:${(error as Error).message}`);
  }
}

async function statusForEpic(repo: string, epicId: string, api: PaneApi, deps: PaneCommandDeps): Promise<EpicPaneCommandResult> {
  const layout = deps.resolveLayout(repo, epicId);
  const repositoryRoot = layout.repositoryRoot;
  const epic = requireEpic(deps, repositoryRoot, epicId, true);
  const children = deps.children(repositoryRoot, epicId);
  const worktrees = deps.listWorktrees(repositoryRoot);
  const worktree = worktrees.find((record) => record.owned && record.epicId === epicId);
  const foreignBranch = worktrees.find((record) => record.branchRef === layout.branchRef && (!worktree || path.resolve(record.path) !== path.resolve(worktree.path)));
  const snapshot = deps.readDeliverySnapshot?.(layout);
  const manifest = snapshot?.manifest;
  const binding = manifest && deps.readDeliveryBinding?.(deliveryBindingPath(manifest));
  if (manifest && binding && deps.branchExists && !deps.branchExists(repositoryRoot, layout.branchRef)) {
    throw new Error(`delivery branch drift: bound branch is missing:${layout.branch}`);
  }
  if (manifest && !binding) throw new Error(`delivery manifest exists without valid binding receipt:${deliveryBindingPath(manifest)}`);
  if (manifest && foreignBranch) throw new Error(`delivery worktree identity drift:branch ${layout.branch} attached at ${foreignBranch.path}`);
  if (manifest && !worktree && fs.existsSync(layout.worktreePath)) throw new Error(`delivery worktree identity drift:unbound path exists:${layout.worktreePath}`);
  if (manifest && worktree && (worktree.branch !== layout.branch || path.resolve(worktree.path) !== path.resolve(layout.worktreePath))) {
    throw new Error(`delivery worktree identity drift:expected=${layout.worktreePath}/${layout.branch},actual=${worktree.path}/${worktree.branch}`);
  }
  const delivery = snapshot ? inspectDelivery(deps, layout, snapshot, children, worktree?.head, binding) : undefined;
  const autopilotContext = fs.existsSync(repositoryRoot) ? deps.resolveAutopilot?.(repositoryRoot, epicId) : undefined;
  const autopilot = autopilotContext && deps.readAutopilot?.(autopilotContext);
  const nextAction = autopilot ? (await import("../wf-guide.ts")).formatAutopilotNextAction(autopilot) : undefined;
  const tasks = readyForEpic(deps, repositoryRoot, epicId);
  const deliveryLines = delivery ? [
    `  delivery:${delivery.manifest.status} baseline=${delivery.manifest.baselineHead}`,
    `  identity:prd=${delivery.prdSha256.slice(0, 8)} split=${delivery.splitSha256.slice(0, 8)} tasks=${delivery.closedTaskCount}/${delivery.totalTaskCount}`,
  ] : [];
  if (!worktree || !fs.existsSync(layout.worktreePath)) {
    return {
      epicId, ok: true, paneState: "absent", branch: layout.branch, worktreePath: layout.worktreePath,
      readyTaskIds: tasks.map((task) => task.id),
      ...(autopilot ? { autopilotPhase: autopilot.phase, autopilotCurrentTaskId: autopilot.attempt?.currentTaskId, autopilotReason: autopilot.attention?.reason, autopilotNextAction: nextAction } : {}),
      summary: [`○ ${epicId} ${epic.title}`, `  worktree:absent (${layout.worktreePath})`, `  branch:${layout.branch}`, `  pane:absent`, ...(nextAction ? [nextAction] : []), ...deliveryLines, ...readyLines(tasks)].join("\n"),
      ...(delivery ? {
        deliveryStatus: delivery.manifest.status,
        deliveryBaseline: delivery.manifest.baselineHead,
        deliveryPrdSha256: delivery.prdSha256,
        deliverySplitSha256: delivery.splitSha256,
        deliveryClosedTaskCount: delivery.closedTaskCount,
        deliveryTotalTaskCount: delivery.totalTaskCount,
      } : {}),
    };
  }
  const status = await api.getProjectPaneStatus({ cwd: layout.worktreePath });
  if (!status?.ok) throw new Error(publicError(status));
  const run = deps.readRunState(layout.worktreePath);
  const receipt = readLatestReceipt(run);
  const runLine = run
    ? `  run:${run.runId} task=${run.taskId} kind=${run.kind} agent=${run.agent} status=${run.status} child=${run.childRunId ?? "pending"} artifact=${run.artifactDir}`
    : "  run:(none)";
  const receiptLine = receipt
    ? `  receipt:status=${receipt.status} child=${receipt.childRunId ?? "missing"} model=${receipt.model ?? "missing"} turns=${receipt.turns ?? "unknown"}`
    : "  receipt:(none)";
  return {
    epicId, ok: true, paneState: status.data.state, branch: layout.branch, worktreePath: layout.worktreePath,
    agentStatus: status.data.runtime?.agentStatus, trust: status.data.trust,
    readyTaskIds: tasks.map((task) => task.id),
    ...(autopilot ? { autopilotPhase: autopilot.phase, autopilotCurrentTaskId: autopilot.attempt?.currentTaskId, autopilotReason: autopilot.attention?.reason, autopilotNextAction: nextAction } : {}),
    runId: run?.runId, runTaskId: run?.taskId, runKind: run?.kind, runStatus: run?.status, runAgent: run?.agent, runArtifactDir: run?.artifactDir,
    receiptStatus: receipt?.status, receiptChildRunId: receipt?.childRunId, receiptModel: receipt?.model, receiptTurns: receipt?.turns,
    ...(delivery ? {
      deliveryStatus: delivery.manifest.status,
      deliveryBaseline: delivery.manifest.baselineHead,
      deliveryPrdSha256: delivery.prdSha256,
      deliverySplitSha256: delivery.splitSha256,
      deliveryClosedTaskCount: delivery.closedTaskCount,
      deliveryTotalTaskCount: delivery.totalTaskCount,
    } : {}),
    summary: [
      `● ${epicId} ${epic.title}`,
      `  worktree:${layout.worktreePath}`,
      `  branch:${layout.branch}`,
      `  pane:${status.data.state} ownership=${status.data.ownership} safeToClose=${status.data.safeToClose} agent=${status.data.runtime?.agentStatus ?? "unknown"}`,
      `  trust:${status.data.trust}`,
      ...(nextAction ? [nextAction] : []),
      runLine,
      receiptLine,
      ...deliveryLines,
      ...readyLines(tasks),
    ].join("\n"),
  };
}

export async function cmdPaneStatus(ctx: ExtensionCommandContext, args: string, overrides: Partial<PaneCommandDeps> = {}): Promise<EpicPaneCommandResult[]> {
  const deps = mergedDeps(overrides);
  let api: PaneApi;
  try { ({ api } = await paneRuntimePreflight(deps)); }
  catch (error) { ctx.ui.notify(`project pane preflight 失败:${(error as Error).message}`, "error"); return []; }
  let epicIds = parseEpicIds(args);
  if (epicIds.length === 0) {
    epicIds = deps.listWorktrees(ctx.cwd).filter((record) => record.owned && record.epicId).map((record) => record.epicId!);
    if (epicIds.length === 0) { ctx.ui.notify("当前仓库没有 owned epic worktree/pane。", "info"); return []; }
  }
  const results: EpicPaneCommandResult[] = [];
  for (const epicId of epicIds) {
    try { results.push(await statusForEpic(ctx.cwd, epicId, api, deps)); }
    catch (error) { results.push({ epicId, ok: false, error: (error as Error).message, summary: `✗ ${epicId}: ${(error as Error).message}` }); }
  }
  notifyResults(ctx, "E17 pane status", results);
  return results;
}

function inspectAutopilotArtifact(statePath: string): "absent" | "present" {
  const resolved = path.resolve(statePath);
  const parent = path.dirname(resolved);
  let parentStat: fs.Stats;
  try { parentStat = fs.lstatSync(parent); }
  catch (error) { throw new Error(`autopilot state parent unavailable or unsafe:${parent}:${(error as Error).message}`); }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory() || fs.realpathSync(parent) !== parent) {
    throw new Error(`autopilot state parent must be canonical no-follow directory:${parent}`);
  }
  let stateStat: fs.Stats;
  try { stateStat = fs.lstatSync(resolved); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw error;
  }
  if (stateStat.isSymbolicLink() || !stateStat.isFile() || fs.realpathSync(resolved) !== resolved) {
    throw new Error(`autopilot state must be canonical no-follow regular file:${resolved}`);
  }
  return "present";
}

export async function cmdPaneClose(ctx: ExtensionCommandContext, args: string, overrides: Partial<PaneCommandDeps> = {}): Promise<EpicPaneCommandResult[]> {
  const epicIds = parseEpicIds(args);
  if (epicIds.length === 0) {
    ctx.ui.notify("用法:/wf close <epicId...>。必须显式指定 epic；worktree/branch 会保留。", "error");
    return [];
  }
  const deps = mergedDeps(overrides);
  let api: PaneApi;
  try { ({ api } = await paneRuntimePreflight(deps)); }
  catch (error) { ctx.ui.notify(`project pane preflight 失败:${(error as Error).message}`, "error"); return []; }
  const results: EpicPaneCommandResult[] = [];
  for (const epicId of epicIds) {
    try {
      const layout = deps.resolveLayout(ctx.cwd, epicId);
      const repositoryRoot = layout.repositoryRoot;
      const epic = requireEpic(deps, repositoryRoot, epicId, true);
      const owned = deps.listWorktrees(repositoryRoot).find((record) => record.owned && record.epicId === epicId);
      if (!owned || !fs.existsSync(layout.worktreePath)) throw new Error(`owned epic worktree 不存在:${layout.worktreePath}`);
      const autopilotStatePath = path.join(layout.worktreeBase, ".pi-workflow-runtime", epicId, "autopilot.json");
      const autopilotContext = deps.resolveAutopilot?.(repositoryRoot, epicId);
      if (!autopilotContext || path.resolve(autopilotContext.statePath) !== path.resolve(autopilotStatePath)
        || autopilotContext.repositoryRoot !== repositoryRoot || autopilotContext.epicId !== epicId
        || path.resolve(autopilotContext.worktreePath) !== path.resolve(layout.worktreePath)
        || !deps.readAutopilot || !deps.controllerLease) throw new Error("autopilot close authority unavailable or context drifted");
      const closePane = async (expected?: { revision: number; ownerToken: string }) => deps.lifecycleLease(layout.worktreePath, async () => {
        const requireLegacyAbsence = (): void => {
          if (!expected && inspectAutopilotArtifact(autopilotContext.statePath) !== "absent") {
            throw new Error("autopilot artifact appeared during legacy pane close; refusing raced close");
          }
        };
        // The controller lease is already held. For legacy close, confirm absence
        // as soon as the pane lease is acquired and after every pre-close read.
        requireLegacyAbsence();
        const run = deps.readRunState(layout.worktreePath);
        requireLegacyAbsence();
        if (paneRunBlocksClose(run)) {
          throw new Error(`active run 阻止 pane close:run=${run!.runId},task=${run!.taskId},kind=${run!.kind},status=${run!.status},artifact=${run!.artifactDir}`);
        }
        if (expected) {
          // Lock order is controller lease -> pane lifecycle lease. Controller role
          // boundaries never acquire the controller lease while holding the pane lease.
          // Re-read immediately before each pane mutation boundary.
          const authoritative = deps.readAutopilot!(autopilotContext);
          if (!authoritative || authoritative.phase !== "complete-awaiting-close"
            || authoritative.revision !== expected.revision || authoritative.ownerToken !== expected.ownerToken) {
            throw new Error(`autopilot close authority drift; requires exact complete-awaiting-close state`);
          }
        }
        const before = await api.getProjectPaneStatus({ cwd: layout.worktreePath });
        requireLegacyAbsence();
        if (!before?.ok) throw new Error(publicError(before));
        if (before.data.state !== "open" || before.data.ownership !== "verified" || before.data.safeToClose !== true || before.data.runtime?.agentStatus !== "idle") {
          throw new Error(`pane close precondition 失败:state=${before.data.state},ownership=${before.data.ownership},safeToClose=${before.data.safeToClose},agent=${before.data.runtime?.agentStatus ?? "unknown"}`);
        }
        const paneId = assertPaneIdentity(before.data, layout.worktreePath);
        if (expected) {
          const immediatelyBeforeClose = deps.readAutopilot!(autopilotContext);
          if (!immediatelyBeforeClose || immediatelyBeforeClose.phase !== "complete-awaiting-close"
            || immediatelyBeforeClose.revision !== expected.revision || immediatelyBeforeClose.ownerToken !== expected.ownerToken) {
            throw new Error("autopilot phase changed before pane close; refusing raced close");
          }
        } else {
          // This is the final absence check immediately before the API mutation.
          requireLegacyAbsence();
        }
        const closed = await api.closeProjectPane({ cwd: layout.worktreePath, requireIdle: true });
        if (!closed?.ok) throw new Error(publicError(closed));
        if (closed.data?.disposition !== "closed" || closed.data?.binding?.paneId !== paneId) {
          throw new Error(`pane close postcondition 失败:disposition=${closed.data?.disposition ?? "missing"},pane=${closed.data?.binding?.paneId ?? "missing"}`);
        }
        return closed;
      });
      const closeReceipt = await deps.controllerLease(autopilotContext, async () => {
        const artifact = inspectAutopilotArtifact(autopilotContext.statePath);
        if (artifact === "absent") {
          // Legacy E17/E40 compatibility is permitted only while exact absence
          // remains stable under controller -> pane lease coordination.
          return closePane();
        }
        const authoritative = deps.readAutopilot!(autopilotContext);
        if (!authoritative || authoritative.phase !== "complete-awaiting-close") {
          throw new Error(`autopilot phase ${authoritative?.phase ?? "missing"} forbids pane close; requires complete-awaiting-close`);
        }
        return closePane({ revision: authoritative.revision, ownerToken: authoritative.ownerToken });
      });
      results.push({
        epicId, ok: true, paneState: "closed", branch: layout.branch, worktreePath: layout.worktreePath,
        summary: [`✓ ${epicId} ${epic.title}`, `  pane:${closeReceipt.data.disposition}`, `  worktree:preserved ${layout.worktreePath}`, `  branch:preserved ${layout.branch}`].join("\n"),
      });
    } catch (error) {
      results.push({ epicId, ok: false, error: (error as Error).message, summary: `✗ ${epicId}: ${(error as Error).message}\n  close fail-closed;worktree/branch 未修改。` });
    }
  }
  notifyResults(ctx, "E17 pane close", results);
  return results;
}
