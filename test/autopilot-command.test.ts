import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type * as bd from "../extensions/bd.ts";
import {
  continueAutopilot, reconcileBeforeRole, requestControl, runToAttention, type ControllerDeps,
} from "../extensions/workflow/autopilot-controller.ts";
import { createAutopilotState, nextAutopilotState, readAutopilotState, resolveAutopilotContext, writeAutopilotState, type AutopilotAuthorityOptions, type AutopilotContext, type AutopilotState } from "../extensions/workflow/autopilot-state.ts";
import { captureDeliveryRuntimeAuthority } from "../extensions/workflow/delivery-authority.ts";
import { cmdWfContinue, cmdWfGo, cmdWfPause } from "../extensions/workflow/commands/autopilot.ts";
import type { DeliveryManifest } from "../extensions/workflow/delivery.ts";
import { ensureEpicWorktree } from "../extensions/workflow/epic-worktrees.ts";
import { createPaneRunState, readPaneRunState, resolveCurrentEpicPane, updatePaneRunState, writePaneRunState, type PaneExecutionContext } from "../extensions/workflow/pane-execution.ts";
import { inspectPaneTaskRun } from "../extensions/workflow/pane-task-primitives.ts";
import { decideTransientRetry } from "../extensions/workflow/transient-failure.ts";

const HEAD = "a".repeat(40);
const HASH = "b".repeat(64);
const events = { emit() {}, on() { return () => {}; } };
function sha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function issue(id: string, assignee: string | null, status: bd.IssueStatus = "open"): bd.BdIssue {
  return { id, title: id, status, priority: 1, issue_type: "task", owner: null, assignee, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
}
function paneAuthority(worktree: string, bindingPath?: string) {
  return { ok: true, data: { apiVersion: 1, trust: "human-verification-required", safeToClose: false, state: "open", ownership: "verified", projectRoot: worktree,
    bindingPath: bindingPath ?? path.join(worktree, ".pi-subagents", "project-panes", "herdr.json"),
    binding: { schemaVersion: 1, kind: "herdr-project-pane", paneId: "p1", projectRoot: worktree, openedAt: "2026-01-01T00:00:00Z", command: "pi" },
    runtime: { paneId: "p1", agent: "pi", agentStatus: "idle", cwd: worktree, foregroundCwd: worktree, focused: true, terminalTitle: "pane" } } };
}
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-controller-")));
  const repo = path.join(root, "repo"); const worktree = path.join(root, "pane"); const runtime = path.join(root, "runtime");
  fs.mkdirSync(repo); fs.mkdirSync(worktree); fs.mkdirSync(runtime);
  const context: PaneExecutionContext = { epicId: "epic-1", branch: "epic/epic-1", repositoryRoot: repo, worktreeBase: root, worktreePath: worktree, runtimeRoot: runtime, runsRoot: path.join(runtime, "runs"), statePath: path.join(runtime, "active.json"), lockPath: path.join(runtime, "active.lock") };
  const auto: AutopilotContext = { repositoryRoot: repo, epicId: context.epicId, branch: context.branch, worktreeBase: root, worktreePath: worktree, runtimeRoot: runtime, statePath: path.join(runtime, "autopilot.json"), lockPath: path.join(runtime, "autopilot.lock") };
  const manifest: DeliveryManifest = { schemaVersion: 1, status: "complete", repositoryRoot: repo, epicId: context.epicId, branch: context.branch, worktreePath: worktree, runtimeRoot: runtime, manifestPath: path.join(runtime, "delivery.json"), prdPath: path.join(repo, "prd.md"), prdSha256: HASH, splitManifestPath: path.join(repo, "split.json"), splitSha256: HASH, tasks: [{ id: "task-1", logicalId: "01", title: "task-1", depends_on: [], parallel_safe: false }, { id: "task-2", logicalId: "02", title: "task-2", depends_on: ["01"], parallel_safe: false }], baselineHead: HEAD, assignment: { assignedTaskIds: ["task-1", "task-2"], pendingTaskIds: [] }, startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:00:00Z" };
  let state: AutopilotState = { schemaVersion: 1, revision: 3, ownerToken: randomUUID(), phase: "prepared-awaiting-go", repositoryRoot: repo, epicId: context.epicId, branch: context.branch, worktreePath: worktree, prdPath: manifest.prdPath, prdSha256: HASH, planningBaseline: HEAD, deliveryManifestPath: manifest.manifestPath, deliveryManifestSha256: HASH, deliveryBindingSha256: HASH, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
  let tasks = [issue("task-1", "pi-workflow.dev"), issue("task-2", "pi-workflow.dev")];
  const comments = new Map<string, string>(); const order: string[] = []; let id = 0; let active: any = { paneStatus: "absent", statePath: context.statePath };
  const deps: Partial<ControllerDeps> = {
    resolvePane: () => context, resolveAutopilot: () => auto, readAutopilot: () => state,
    writeAutopilot: (_c, next) => { if (next.revision !== state.revision + 1) throw Object.assign(new Error("stale"), { code: "STALE_REVISION" }); state = next; order.push(`write:${next.phase}:${next.attempt?.currentTaskId ?? "none"}`); },
    children: () => tasks.map((x) => ({ ...x })), show: (_r, taskId) => ({ ...tasks.find((x) => x.id === taskId)! }), readyTasks: () => tasks.filter((x) => x.status === "open").map((x) => ({ ...x })), dependencyEdges: () => [],
    resolveLayout: () => ({ repositoryRoot: repo, epicId: context.epicId, branch: context.branch, branchRef: `refs/heads/${context.branch}`, worktreeBase: root, worktreePath: worktree }),
    validateDelivery: () => ({ manifest, closedTaskCount: tasks.filter((x) => x.status === "closed").length, totalTaskCount: tasks.length, prdSha256: HASH, splitSha256: HASH }),
    readDeliverySnapshot: () => ({ manifest, sha256: HASH, text: "manifest" }), readDeliveryBinding: () => ({ schemaVersion: 1, manifestSha256: HASH, repositoryRoot: repo, epicId: context.epicId, branch: context.branch, worktreePath: worktree, baselineHead: HEAD, createdAt: "2026-01-01T00:00:00Z" }),
    paneStatus: async () => paneAuthority(worktree),
    inspectRun: () => active, git: (_command, args) => ({ status: 0, stdout: args[0] === "status" ? "" : `${HEAD}\n`, stderr: "" }), priorReview: () => undefined,
    runDev: async (input) => { order.push(`dev:${input.taskId}`); tasks = tasks.map((x) => x.id === input.taskId ? { ...x, assignee: "pi-workflow.reviewer" } : x); active = { paneStatus: "completed", statePath: context.statePath, runId: "dev-run", taskId: input.taskId, kind: "dev", controllerAttemptId: input.controllerAttemptId, commitSha: HEAD }; return { kind: "dev", outcome: "integrated", controllerAttemptId: input.controllerAttemptId, epicId: context.epicId, taskId: input.taskId, runId: "dev-run", childRunId: "child-dev", paneStatus: "completed", artifacts: {}, manifest: {} as any }; },
    runReview: async (input) => { order.push(`review:${input.taskId}`); tasks = tasks.map((x) => x.id === input.taskId ? { ...x, status: "closed", assignee: "pi-workflow.reviewer" } : x); active = { paneStatus: "completed", statePath: context.statePath, runId: "review-run", taskId: input.taskId, kind: "review", controllerAttemptId: input.controllerAttemptId, commitSha: HEAD }; return { kind: "review", outcome: "passed", controllerAttemptId: input.controllerAttemptId, epicId: context.epicId, taskId: input.taskId, runId: "review-run", childRunId: "child-review", paneStatus: "completed", artifacts: {}, review: {} as any, manifest: {} as any, fingerprint: HASH, closed: true }; },
    withControllerLease: async (_c, fn) => fn(), id: () => `id-${++id}`, now: () => `2026-01-01T00:00:${String(id).padStart(2, "0")}.000Z`,
    comment: (_r, target, text) => { comments.set(target, text); }, latestComment: (_r, target) => comments.get(target) ?? "",
    validateFinalPublication: async () => {}, validateFinalState: () => {},
    finalStage: (_auto, _state, input) => ({ ...input, kind: "awaiting-human", reason: "final seam" }),
  };
  return { root, context, auto, manifest, deps, order, comments, get state() { return state; }, set state(v) { state = v; }, get tasks() { return tasks; }, set tasks(v) { tasks = v; }, get active() { return active; }, set active(v) { active = v; } };
}

function running(f: ReturnType<typeof fixture>): AutopilotState {
  return { ...f.state, phase: "running", revision: f.state.revision + 1, attempt: { runToAttentionId: "controller-1", controllerAttempt: 1, devAttempt: 0, reviewAttempt: 0, repairCount: 0, transientRetryCount: 0 } };
}
function attention(f: ReturnType<typeof fixture>, reason = "blocked"): AutopilotState {
  const receiptDir = path.join(f.auto.runtimeRoot, "controller-attention"); fs.mkdirSync(receiptDir, { recursive: true });
  const receiptId = "attention-1"; const file = path.join(receiptDir, `${receiptId}.json`); const body = `${JSON.stringify({ schemaVersion: 1, kind: "controller-attention", receiptId, reason, priorAttention: [], priorEvidenceDigest: sha("[]") })}\n`; fs.writeFileSync(file, body);
  const base = f.state.phase === "running" ? f.state : running(f);
  return { ...base, revision: base.revision + 1, phase: "awaiting-human", suspendedPhase: "running", attempt: { ...base.attempt!, currentTaskId: "task-1", issueFingerprint: HASH, consecutiveFingerprint: HASH, consecutiveCount: 1 }, attention: { category: "verification", reason, evidence: [{ kind: "controller-attention", path: file, sha256: sha(body), runId: receiptId }] } };
}

test("prepared go executes production controller dev -> reread -> review -> next and final seam serially", async () => {
  const f = fixture();
  try {
    const result = await runToAttention(f.context.worktreePath, events, f.deps);
    assert.equal(result.phase, "awaiting-human");
    assert.deepEqual(f.order.filter((x) => /^(dev|review)/.test(x)), ["dev:task-1", "review:task-1", "dev:task-2", "review:task-2"]);
    assert.equal(f.state.attention?.reason, "final seam");
    const ref = f.state.attention!.evidence[0]; assert.equal(ref.kind, "controller-attention"); assert.ok(ref.path && ref.sha256); assert.equal(sha(fs.readFileSync(ref.path!, "utf8")), ref.sha256);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("filesystem-backed two-task boundary reconciles real active.json against prior durable task before selecting next", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-controller-fs-"))); const repo = path.join(root, "repo"); fs.mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  try {
    git(repo, "init", "-b", "main"); git(repo, "config", "user.name", "WF Test"); git(repo, "config", "user.email", "wf@example.invalid");
    fs.writeFileSync(path.join(repo, "prd.md"), "# PRD\n"); fs.writeFileSync(path.join(repo, "base.txt"), "base\n"); git(repo, "add", "."); git(repo, "commit", "-m", "base");
    const layout = ensureEpicWorktree(repo, "epic-fs"); const context = resolveCurrentEpicPane(layout.worktreePath); const auto = resolveAutopilotContext(repo, "epic-fs");
    const manifest: DeliveryManifest = { schemaVersion: 1, status: "complete", repositoryRoot: context.repositoryRoot, epicId: context.epicId, branch: context.branch, worktreePath: context.worktreePath, runtimeRoot: context.runtimeRoot, manifestPath: path.join(context.runtimeRoot, "delivery.json"), prdPath: path.join(repo, "prd.md"), prdSha256: sha("# PRD\n"), splitManifestPath: path.join(repo, "split.json"), splitSha256: HASH, tasks: [{ id: "task-1", logicalId: "01", title: "task-1", depends_on: [], parallel_safe: false }, { id: "task-2", logicalId: "02", title: "task-2", depends_on: ["01"], parallel_safe: false }], baselineHead: git(repo, "rev-parse", "HEAD"), assignment: { assignedTaskIds: ["task-1", "task-2"], pendingTaskIds: [] }, startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:00:00Z" };
    fs.mkdirSync(auto.runtimeRoot, { recursive: true }); fs.writeFileSync(manifest.manifestPath, `${JSON.stringify(manifest)}\n`); fs.writeFileSync(path.join(auto.runtimeRoot, "delivery-binding.json"), "binding\n");
    const manifestSha = sha(fs.readFileSync(manifest.manifestPath, "utf8")); const bindingSha = sha("binding\n");
    const authority: AutopilotAuthorityOptions = { inspectDeliveryIdentity: (state) => ({ status: "passed", manifestSchemaVersion: 1, bindingSchemaVersion: 1, manifestStatus: "complete", graphStatus: "passed", worktreeHead: git(context.worktreePath, "rev-parse", "HEAD"), worktreeHeadRelation: "exact-baseline", manifestSha256: state.deliveryManifestSha256!, bindingSha256: state.deliveryBindingSha256!, bindingManifestSha256: state.deliveryManifestSha256!, repositoryRoot: state.repositoryRoot, epicId: state.epicId, branch: state.branch, worktreePath: state.worktreePath, prdPath: state.prdPath, prdSha256: state.prdSha256, planningBaseline: state.planningBaseline, graphInspection: { manifest: { status: "complete" } } as any }) };
    let state = createAutopilotState(auto, { prdPath: manifest.prdPath, prdSha256: manifest.prdSha256, planningBaseline: manifest.baselineHead }); writeAutopilotState(auto, state, authority);
    state = nextAutopilotState(state, { phase: "prepared-awaiting-go", deliveryManifestPath: manifest.manifestPath, deliveryManifestSha256: manifestSha, deliveryBindingSha256: bindingSha }); writeAutopilotState(auto, state, authority);
    state = nextAutopilotState(state, { phase: "running", attempt: { runToAttentionId: "controller-fs", controllerAttempt: 1, currentTaskId: "task-1", devAttempt: 1, reviewAttempt: 1, repairCount: 0, transientRetryCount: 0 } }); writeAutopilotState(auto, state, authority);
    const firstDir = path.join(context.runsRoot, "review-1"); fs.mkdirSync(firstDir, { recursive: true }); let active = createPaneRunState(context, { runId: "review-1", taskId: "task-1", kind: "review", agent: "pi-workflow.reviewer", baseCommit: manifest.baselineHead, artifactDir: firstDir, controllerAttemptId: "controller-fs" }); writePaneRunState(context, active); active = updatePaneRunState(context, active, { status: "completed", commitSha: manifest.baselineHead });
    let tasks = [issue("task-1", "pi-workflow.reviewer", "closed"), issue("task-2", "pi-workflow.dev")];
    const stub = fixture();
    const deps = { ...(stub.deps as ControllerDeps), resolveAutopilot: () => auto, readAutopilot: () => readAutopilotState(auto, authority), writeAutopilot: (_c: AutopilotContext, next: AutopilotState) => writeAutopilotState(auto, next, authority), children: () => tasks.map((x) => ({ ...x })), show: (_r: string, id: string) => ({ ...tasks.find((x) => x.id === id)! }), readyTasks: () => tasks.filter((x) => x.status === "open").map((x) => ({ ...x })), dependencyEdges: () => [], resolveLayout: () => layout, readDeliverySnapshot: () => ({ manifest, sha256: manifestSha, text: JSON.stringify(manifest) }), readDeliveryBinding: () => ({ schemaVersion: 1, manifestSha256: manifestSha, repositoryRoot: context.repositoryRoot, epicId: context.epicId, branch: context.branch, worktreePath: context.worktreePath, baselineHead: manifest.baselineHead, createdAt: "now" }), validateDelivery: () => ({ manifest, closedTaskCount: 1, totalTaskCount: 2, prdSha256: manifest.prdSha256, splitSha256: HASH }), inspectRun: () => inspectPaneTaskRun(context), paneStatus: async () => paneAuthority(context.worktreePath), git: (_command: string, args: string[], cwd: string) => ({ status: 0, stdout: args[0] === "status" ? "" : `${git(cwd, ...args)}\n`, stderr: "" }) } as ControllerDeps;
    const boundary = await reconcileBeforeRole(context, state, deps); assert.equal(boundary.task?.id, "task-2"); assert.equal(readAutopilotState(auto, authority)!.attempt?.currentTaskId, undefined); assert.equal(readPaneRunState(context)?.taskId, "task-1");
    const selected = nextAutopilotState(readAutopilotState(auto, authority)!, { attempt: { ...readAutopilotState(auto, authority)!.attempt!, currentTaskId: "task-2" } }); writeAutopilotState(auto, selected, authority);
    const secondDir = path.join(context.runsRoot, "dev-2"); fs.mkdirSync(secondDir); let second = createPaneRunState(context, { runId: "dev-2", taskId: "task-2", kind: "dev", agent: "pi-workflow.dev", baseCommit: manifest.baselineHead, artifactDir: secondDir, controllerAttemptId: "controller-fs" }); writePaneRunState(context, second); second = updatePaneRunState(context, second, { status: "completed", commitSha: manifest.baselineHead }); tasks = tasks.map((x) => x.id === "task-2" ? { ...x, assignee: "pi-workflow.reviewer" } : x);
    const next = await reconcileBeforeRole(context, selected, deps); assert.equal(next.task?.id, "task-2"); assert.equal(next.active.kind, "dev"); assert.equal(next.active.commitSha, manifest.baselineHead);
    fs.rmSync(stub.root, { recursive: true, force: true });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("persisted running go never resumes and records restart attention without launching a role", async () => {
  const f = fixture(); try { f.state = running(f); const result = await runToAttention(".", events, f.deps); assert.equal(result.phase, "awaiting-human"); assert.equal(f.order.some((x) => x.startsWith("dev:")), false); assert.equal(f.state.attention?.category, "restart-reconciliation"); } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("authority reconciliation rejects duplicate ready, role/show drift, unsafe pane, and foreign terminal provenance", async () => {
  for (const kind of ["duplicate", "show", "pane", "active"] as const) {
    const f = fixture(); f.state = running(f);
    if (kind === "duplicate") f.deps.readyTasks = () => [{ ...f.tasks[0] }, { ...f.tasks[0] }];
    if (kind === "show") f.deps.show = (_r, id) => ({ ...f.tasks.find((x) => x.id === id)!, assignee: "foreign" });
    if (kind === "pane") f.deps.paneStatus = async () => ({ ok: true, data: { state: "open", ownership: "verified", projectRoot: f.context.worktreePath, binding: { paneId: "p1", projectRoot: f.context.worktreePath }, runtime: { paneId: "p2", agentStatus: "busy" } } });
    if (kind === "active") { f.state = { ...f.state, attempt: { ...f.state.attempt!, currentTaskId: "task-1" } }; f.active = { paneStatus: "completed", statePath: f.context.statePath, runId: "foreign", taskId: "task-1", kind: "dev", controllerAttemptId: "foreign" }; }
    await assert.rejects(reconcileBeforeRole(f.context, f.state, { ...(f.deps as ControllerDeps) }), /drift|duplicate|unsafe|foreign/); fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("review repeat threshold and repair budget persist legal separate revisions", async () => {
  const f = fixture(); let reviews = 0; f.deps.runReview = async (input) => { reviews++; f.tasks = f.tasks.map((x) => x.id === input.taskId ? { ...x, assignee: "pi-workflow.dev" } : x); f.active = { paneStatus: "review-failed", statePath: f.context.statePath, runId: `r${reviews}`, taskId: input.taskId, kind: "review", controllerAttemptId: input.controllerAttemptId, commitSha: HEAD }; return { kind: "review", outcome: "review-failed", controllerAttemptId: input.controllerAttemptId, epicId: f.context.epicId, taskId: input.taskId, runId: `r${reviews}`, childRunId: `c${reviews}`, paneStatus: "review-failed", artifacts: {}, review: { issues: [] } as any, manifest: {} as any, fingerprint: HASH, closed: false }; };
  try { const result = await runToAttention(".", events, f.deps); assert.equal(result.phase, "awaiting-human"); assert.equal(reviews, 2); assert.equal(f.state.attempt?.repairCount, 1); assert.equal(f.state.attempt?.consecutiveCount, 2); assert.match(f.state.attention?.reason ?? "", /same-issues-repeated/); } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("transport ambiguity refuses retry while proof-carrying transient policy seam accepts exact evidence", async () => {
  const f = fixture(); f.deps.runDev = async (input) => ({ kind: "dev", outcome: "failed", controllerAttemptId: input.controllerAttemptId, epicId: f.context.epicId, taskId: input.taskId, paneStatus: "absent", artifacts: {}, failureClass: "transport-ambiguous", retryable: false, humanAttentionRequired: true, message: "ambiguous", delegation: { requestEmitted: false, startedObserved: false, childRunObserved: false, updatesObserved: false, toolActivityObserved: false, explicitProviderOrTransportFailure: true, preMutationProven: true, observedChildRunIds: [], preHead: HEAD, postHead: HEAD, preClean: true, postClean: true } });
  try { const result = await runToAttention(".", events, f.deps); assert.equal(result.phase, "awaiting-human"); assert.equal(f.state.attention?.category, "provider"); assert.equal(decideTransientRetry({ role: "writer", failureKind: "provider-transport-pre-mutation", retryCount: 0, maxRetries: 2, paneStatus: "absent", explicitProviderOrTransportFailure: true, requestEmitted: false, startedObserved: false, childRunObserved: false, updatesObserved: false, toolActivityObserved: false, preMutationProven: true, preHead: HEAD, postHead: HEAD, preClean: true, postClean: true }).retryable, true); } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("conflicting pause/stop requests report the first authoritative control in both orderings", async () => {
  for (const [winner, loser] of [["pause", "stop"], ["stop", "pause"]] as const) {
    const f = fixture(); f.state = running(f); f.active = { paneStatus: "running", statePath: f.context.statePath, runId: "live" };
    try {
      const first = await requestControl(".", winner, `${winner} wins`, f.deps); assert.equal(first.ok, true);
      const second = await requestControl(".", loser, `${loser} loses`, f.deps);
      assert.equal(second.ok, false); assert.equal(second.authoritativeControl, winner); assert.match(second.guidance ?? "", new RegExp(`authoritative ${winner}`));
      assert.equal(f.state.control?.request, winner); assert.equal(f.state.control?.reason, `${winner} wins`);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test("operational failure concurrent with control checkpoints the control and preserves failure receipt", async () => {
  const f = fixture();
  f.deps.runDev = async (input) => {
    f.state = nextAutopilotState(f.state, { control: { request: "stop", requestedAt: "2026-01-01T00:00:31Z", reason: "stop during failure" } });
    return { kind: "dev", outcome: "failed", controllerAttemptId: input.controllerAttemptId, epicId: f.context.epicId, taskId: input.taskId, paneStatus: "partial-cleanup", artifacts: { failure: { path: "/failure.json", sha256: HASH } }, failureClass: "transport-ambiguous", retryable: false, humanAttentionRequired: true, message: "ambiguous failure" };
  };
  try {
    const result = await runToAttention(".", events, f.deps);
    assert.equal(result.phase, "awaiting-human"); assert.equal(f.state.attention?.category, "stop-requested"); assert.equal(f.state.control?.request, "stop");
    const receipt = JSON.parse(fs.readFileSync(f.state.attention!.evidence.at(-1)!.path!, "utf8"));
    assert.equal(receipt.reason, "stop during failure"); assert.equal(receipt.artifacts.failure.path, "/failure.json");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("attention chain validation rejects receipt tamper and binds continue to the complete history", async () => {
  const f = fixture(); f.state = attention(f); f.deps.latestComment = (_repo, id) => f.comments.get(id) ?? "";
  const secondDir = path.join(f.auto.runtimeRoot, "controller-attention"); const secondId = "decision-old"; const secondPath = path.join(secondDir, `${secondId}.json`);
  const secondBody = `${JSON.stringify({ schemaVersion: 1, kind: "decision-attempt", receiptId: secondId, category: "verification", reason: "blocked", paneStatus: "absent", artifacts: {}, priorAttention: f.state.attention!.evidence, decision: "old", decisionReceipt: "old", partialStage: "task-written" })}\n`;
  fs.writeFileSync(secondPath, secondBody); f.state = { ...f.state, attention: { ...f.state.attention!, evidence: [...f.state.attention!.evidence, { kind: "decision-attempt", path: secondPath, sha256: sha(secondBody), runId: secondId }] } };
  f.deps.runDev = async (input) => ({ kind: "dev", outcome: "failed", controllerAttemptId: input.controllerAttemptId, epicId: f.context.epicId, taskId: input.taskId, paneStatus: "absent", artifacts: {}, failureClass: "transport-ambiguous", retryable: false, humanAttentionRequired: true, message: "stop" });
  try {
    await continueAutopilot(".", "complete chain", f.deps, events);
    const encoded = f.comments.get("epic-1")!.split(":")[1]; const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    assert.equal(payload.attention.evidence.length, 2); assert.match(payload.attentionSha256, /^[0-9a-f]{64}$/);
    fs.appendFileSync(f.state.attention!.evidence[0].path!, "tamper");
    await assert.rejects(continueAutopilot(".", "tampered", f.deps, events), /hash drift|parse/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("final stage rejects malformed and callback drift without publishing completion", async () => {
  for (const mode of ["malformed", "task", "head", "pane", "state"] as const) {
    const f = fixture(); f.tasks = f.tasks.map((x) => ({ ...x, status: "closed" }));
    f.deps.finalStage = (_auto, _state, input) => {
      if (mode === "task") f.tasks = f.tasks.map((x, index) => index === 0 ? { ...x, status: "open", assignee: "pi-workflow.dev" } : x);
      if (mode === "head") f.deps.git = (_command, args, cwd) => ({ status: 0, stdout: args[0] === "status" ? "" : `${cwd === f.context.repositoryRoot ? "c".repeat(40) : HEAD}\n`, stderr: "" });
      if (mode === "pane") f.deps.paneStatus = async () => ({ ok: true, data: { state: "open", ownership: "verified", projectRoot: f.context.worktreePath, binding: { paneId: "p1", projectRoot: f.context.worktreePath }, runtime: { paneId: "p2", agentStatus: "busy" } } });
      if (mode === "state") f.state = nextAutopilotState(f.state, { attempt: { ...f.state.attempt!, devAttempt: f.state.attempt!.devAttempt + 1 } });
      return mode === "malformed" ? ({ kind: "complete-awaiting-close", evidence: {} } as any) : ({ ...input, kind: "complete-awaiting-close", evidence: {} as any });
    };
    try { const result = await runToAttention(".", events, f.deps); assert.equal(result.phase, "awaiting-human", mode); assert.notEqual(f.state.phase, "complete-awaiting-close"); assert.match(f.state.attention?.category ?? "", /verification|identity-drift/); }
    finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test("final-stage retry reservation persists the counter before the next callback and returns revision proof", async () => {
  const f = fixture(); f.tasks = f.tasks.map((x) => ({ ...x, status: "closed" })); const observed: Array<[number, number]> = [];
  f.deps.finalStage = (_auto, _state, input, reserve) => { const next = reserve(input); observed.push([f.state.revision, f.state.attempt!.transientRetryCount]); return { ...next, kind: "awaiting-human", reason: "reserved" }; };
  try {
    const result = await runToAttention(".", events, f.deps); assert.equal(result.phase, "awaiting-human"); assert.equal(observed.length, 1); assert.equal(observed[0][1], 1); assert.ok(observed[0][0] > 1);
    assert.equal(f.state.attempt?.transientRetryCount, 1); assert.equal(f.state.attention?.category, "verification");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("final-stage retry reservation refuses an exhausted durable counter", async () => {
  const f = fixture(); f.tasks = f.tasks.map((x) => ({ ...x, status: "closed" })); f.state = { ...running(f), attempt: { ...running(f).attempt!, transientRetryCount: 2 } };
  f.deps.finalStage = (_auto, _state, input, reserve) => { assert.throws(() => reserve(input), /exhausted/); return { ...input, kind: "awaiting-human", reason: "exhausted" }; };
  try { const result = await runToAttention(".", events, f.deps); assert.equal(result.phase, "awaiting-human"); assert.equal(f.state.attempt?.transientRetryCount, 2); }
  finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("pause CAS retry observes an injected stale revision and never converts control into identity drift", async () => {
  const f = fixture(); f.state = running(f); f.active = { paneStatus: "running", statePath: f.context.statePath, runId: "live" }; let first = true; const baseWrite = f.deps.writeAutopilot!;
  f.deps.writeAutopilot = (context, next) => { if (first) { first = false; f.state = nextAutopilotState(f.state, { attempt: { ...f.state.attempt!, devAttempt: 1 } }); throw Object.assign(new Error("stale"), { code: "STALE_REVISION" }); } baseWrite(context, next); };
  try { const result = await requestControl(".", "pause", "race pause", f.deps); assert.equal(result.ok, true); assert.equal(f.state.control?.request, "pause"); assert.equal(f.state.phase, "running"); } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("stop-requested continue is terminal and mutates neither comments, attempt, control, attention, nor role scheduling", async () => {
  const f = fixture();
  try {
    const base = attention(f, "operator terminal stop");
    f.state = { ...base, attention: { ...base.attention!, category: "stop-requested" }, control: { request: "stop", requestedAt: "2026-01-01T00:00:30Z", reason: "operator terminal stop" } };
    const exact = JSON.stringify(f.state); let comments = 0; let roles = 0;
    f.deps.comment = () => { comments++; };
    f.deps.runDev = async () => { roles++; throw new Error("must not launch dev"); };
    f.deps.runReview = async () => { roles++; throw new Error("must not launch review"); };
    const result = await continueAutopilot(".", "resume anyway", f.deps, events);
    assert.equal(result.ok, false); assert.equal(result.authoritativeControl, "stop");
    assert.match(result.guidance ?? "", /no further scheduling.*status.*lifecycle/i);
    assert.equal(comments, 0); assert.equal(roles, 0); assert.equal(JSON.stringify(f.state), exact);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("continue wrapper reports terminal stop guidance without mutation or scheduling", async () => {
  const f = fixture(); const notices: string[] = [];
  try {
    const base = attention(f, "operator terminal stop");
    f.state = { ...base, attention: { ...base.attention!, category: "stop-requested" }, control: { request: "stop", requestedAt: "2026-01-01T00:00:30Z", reason: "operator terminal stop" } };
    const exact = JSON.stringify(f.state); let comments = 0; let roles = 0;
    f.deps.comment = () => { comments++; };
    f.deps.runDev = async () => { roles++; throw new Error("must not launch"); };
    f.deps.runReview = async () => { roles++; throw new Error("must not launch"); };
    const result = await cmdWfContinue({ cwd: ".", ui: { notify: (text: string) => notices.push(text) } } as any, "resume", f.deps, events);
    assert.equal(result.ok, false); assert.match(result.summary, /terminal.*cannot clear stop control|终止本次调度/s);
    assert.match(result.summary, /下一步：运行 \/wf status/); assert.equal(comments, 0); assert.equal(roles, 0); assert.equal(JSON.stringify(f.state), exact);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
test("continue requires exact dual readback/postflight and preserves same-task fingerprint in a fresh attempt", async () => {
  const f = fixture(); f.state = attention(f); f.tasks = f.tasks.map((x) => x.id === "task-1" ? { ...x, assignee: "pi-workflow.dev" } : x); f.deps.runDev = async (input) => ({ kind: "dev", outcome: "failed", controllerAttemptId: input.controllerAttemptId, epicId: f.context.epicId, taskId: input.taskId, paneStatus: "absent", artifacts: {}, failureClass: "transport-ambiguous", retryable: false, humanAttentionRequired: true, message: "stop after fresh continue" });
  try { const prior = f.state.attempt!.runToAttentionId; const result = await continueAutopilot(".", "approve exact repair", f.deps, events); assert.equal(result.phase, "awaiting-human"); assert.notEqual(f.state.attempt?.runToAttentionId, prior); assert.equal(f.state.attempt?.issueFingerprint, HASH); assert.equal(f.comments.get("epic-1"), f.comments.get("task-1")); assert.match(f.comments.get("epic-1")!, /^wf-continue-v1:/); } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("partial continue decision writes immutable receipt without losing original attention evidence", async () => {
  const f = fixture(); f.state = attention(f); const original = f.state.attention!.evidence[0]; let inspectedContext: PaneExecutionContext | undefined;
  f.deps.latestComment = (_r, id) => id === "task-1" ? "wrong" : f.comments.get(id) ?? "";
  f.deps.inspectRun = (context) => { inspectedContext = context; return { paneStatus: "absent", statePath: context.statePath }; };
  try {
    await assert.rejects(continueAutopilot(".", "approve", f.deps, events), /readback failed/);
    assert.equal(inspectedContext, f.context);
    assert.equal(f.state.phase, "awaiting-human"); assert.deepEqual(f.state.attention!.evidence[0], original); assert.equal(f.state.attention!.evidence.at(-1)?.kind, "decision-attempt");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("stop interleaving at a role boundary is preserved as stop-requested attention", async () => {
  const f = fixture();
  f.deps.runDev = async (input) => {
    f.state = nextAutopilotState(f.state, { control: { request: "stop", requestedAt: "2026-01-01T00:00:30Z", reason: "operator stop during role" } });
    f.tasks = f.tasks.map((x) => x.id === input.taskId ? { ...x, assignee: "pi-workflow.reviewer" } : x);
    f.active = { paneStatus: "completed", statePath: f.context.statePath, runId: "dev-run", taskId: input.taskId, kind: "dev", controllerAttemptId: input.controllerAttemptId };
    return { kind: "dev", outcome: "integrated", controllerAttemptId: input.controllerAttemptId, epicId: f.context.epicId, taskId: input.taskId, runId: "dev-run", childRunId: "child", paneStatus: "completed", artifacts: {}, manifest: {} as any };
  };
  try { const result = await runToAttention(".", events, f.deps); assert.equal(result.phase, "awaiting-human"); assert.equal(f.state.attention?.category, "stop-requested"); assert.equal(f.state.control?.request, "stop"); } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("continue postflight failure records a decision-attempt and does not publish running", async () => {
  const f = fixture(); f.state = attention(f); let panes = 0;
  f.deps.paneStatus = async () => {
    panes++;
    return panes === 1
      ? { ok: true, data: { state: "open", ownership: "verified", projectRoot: f.context.worktreePath, binding: { paneId: "p1", projectRoot: f.context.worktreePath }, runtime: { paneId: "p1", agentStatus: "idle" } } }
      : { ok: true, data: { state: "open", ownership: "verified", projectRoot: f.context.worktreePath, binding: { paneId: "p1", projectRoot: f.context.worktreePath }, runtime: { paneId: "p2", agentStatus: "busy" } } };
  };
  try { await assert.rejects(continueAutopilot(".", "approve", f.deps, events), /postflight failed/); assert.equal(f.state.phase, "awaiting-human"); assert.equal(f.state.attention!.evidence.at(-1)?.kind, "decision-attempt"); } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("unit final-stage seam publishes exact complete state without close/merge/push side effects", async () => {
  const f = fixture(); f.tasks = f.tasks.map((x) => ({ ...x, status: "closed" }));
  const fingerprint = captureDeliveryRuntimeAuthority(await f.deps.paneStatus!(), f.auto, f.active); const evidence = {} as any;
  const calls: string[] = []; const originalGit = f.deps.git!;
  f.deps.git = (command, args, cwd) => { calls.push(`${command} ${args.join(" ")}`); return originalGit(command, args, cwd); };
  f.deps.finalStage = (_auto, _state, input) => ({ ...input, kind: "complete-awaiting-close", evidence, runtimeFingerprint: fingerprint });
  f.deps.validateFinalState = () => {};
  f.deps.validateFinalPublication = async () => {};
  f.deps.withPaneLifecycleLease = async (_context, fn) => await fn();
  f.deps.withPaneConfigLease = async (_context, fn) => await fn();
  try {
    const result = await runToAttention(".", events, f.deps); assert.equal(result.ok, true, result.summary); assert.equal(result.phase, "complete-awaiting-close");
    assert.equal(f.state.phase, "complete-awaiting-close"); assert.deepEqual(f.state.finalEvidence, evidence);
    assert.equal(calls.some((call) => /\b(close|merge|push)\b/.test(call)), false);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
test("final completion CAS race never reports success or leaves a false complete result", async () => {
  const f = fixture(); f.tasks = f.tasks.map((x) => ({ ...x, status: "closed" })); f.state = running(f);
  const evidence = {} as any; const fingerprint = captureDeliveryRuntimeAuthority(await f.deps.paneStatus!(), f.auto, f.active);
  f.deps.finalStage = (_auto, _state, input) => ({ ...input, kind: "complete-awaiting-close", evidence, runtimeFingerprint: fingerprint });
  f.deps.validateFinalState = () => {};
  f.deps.validateFinalPublication = async () => {};
  f.deps.withPaneLifecycleLease = async (_context, fn) => await fn();
  f.deps.withPaneConfigLease = async (_context, fn) => await fn();
  const baseWrite = f.deps.writeAutopilot!; let raced = false;
  f.deps.writeAutopilot = (context, next) => { if (!raced && next.phase === "complete-awaiting-close") { raced = true; f.state = nextAutopilotState(f.state, { attempt: { ...f.state.attempt!, devAttempt: f.state.attempt!.devAttempt + 1 } }); throw Object.assign(new Error("stale final CAS"), { code: "STALE_REVISION" }); } baseWrite(context, next); };
  try { const result = await runToAttention(".", events, f.deps); assert.equal(result.ok, false); assert.notEqual(result.phase, "complete-awaiting-close"); assert.notEqual(f.state.phase, "complete-awaiting-close"); }
  finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("final-stage control seam refuses completion and honors the latest cooperative request", async () => {
  const f = fixture(); f.tasks = f.tasks.map((x) => ({ ...x, status: "closed" })); f.deps.finalStage = (_auto, _state, input) => { f.state = nextAutopilotState(f.state, { control: { request: "pause", requestedAt: "2026-01-01T00:00:40Z", reason: "pause before final publication" } }); return { ...input, kind: "complete-awaiting-close", evidence: {} as any }; };
  try { const result = await runToAttention(".", events, f.deps); assert.equal(result.phase, "awaiting-human"); assert.equal(f.state.attention?.category, "pause-requested"); } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("command wrappers report one-writer lease refusal with authoritative guidance", async () => {
  const f = fixture(); const ctx: any = { cwd: ".", ui: { notify() {} } }; f.deps.withControllerLease = async () => { throw new Error("controller run already leased"); };
  try { const result = await cmdWfGo(ctx, events, f.deps); assert.equal(result.ok, false); assert.match(result.summary, /already leased/); assert.match(result.summary, /状态：prepared-awaiting-go/); } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("command wrapper appends authoritative phase/task/reason guidance on illegal command", async () => {
  const f = fixture(); const notices: string[] = []; const ctx: any = { cwd: ".", ui: { notify: (text: string) => notices.push(text) } };
  try { const result = await cmdWfPause(ctx, "illegal", f.deps); assert.equal(result.ok, false); assert.match(result.summary, /illegal/); assert.match(result.summary, /状态：prepared-awaiting-go/); assert.match(result.summary, /当前任务：none/); assert.match(result.summary, /下一步：运行 \/wf go/); } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
