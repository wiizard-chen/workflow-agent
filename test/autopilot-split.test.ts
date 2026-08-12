import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { cmdPaneSplit, type AutopilotSplitDeps } from "../extensions/workflow/commands/autopilot-split.ts";
import type { DelegationReceipt, DelegationRequest } from "../extensions/workflow/delegation-client.ts";
import type { AutopilotContext, AutopilotState } from "../extensions/workflow/autopilot-state.ts";
import type { PaneExecutionContext } from "../extensions/workflow/pane-execution.ts";
import { assertSplitterRuntimeBoundary } from "../extensions/workflow/runtime.ts";
import type { WorkflowState } from "../extensions/lib.ts";

function spec(title: string): string {
  return `# ${title}\n\n## 背景\n完整背景说明。\n\n## 实现范围\n完成垂直切片。\n\n## 验收\n行为可验证。\n\n## 验证\n运行 focused tests。\n\n## 范围外\n不实现后续 controller。`;
}

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-autopilot-split-")));
  const repo = path.join(root, "repo"); const worktree = path.join(root, "pane");
  fs.mkdirSync(path.join(repo, ".workflow", "req", "results"), { recursive: true }); fs.mkdirSync(worktree);
  const prd = path.join(repo, ".workflow", "req", "prd.md"); fs.writeFileSync(prd, "# PRD\n");
  const workflow: WorkflowState = { reqId: "req", name: "x", repo, mode: "plan", createdAt: "now", epicId: "epic-1", subtaskIds: [] };
  const pane: PaneExecutionContext = { epicId: "epic-1", branch: "epic/epic-1", repositoryRoot: repo, worktreeBase: root, worktreePath: worktree, runtimeRoot: path.join(root, ".pi-workflow-runtime", "epic-1"), runsRoot: path.join(root, ".pi-workflow-runtime", "epic-1", "runs"), statePath: path.join(root, ".pi-workflow-runtime", "epic-1", "active.json"), lockPath: path.join(root, ".pi-workflow-runtime", "epic-1", "active.lock") };
  const context: AutopilotContext = { repositoryRoot: repo, epicId: pane.epicId, branch: pane.branch, worktreeBase: root, worktreePath: worktree, runtimeRoot: pane.runtimeRoot, statePath: path.join(pane.runtimeRoot, "autopilot.json"), lockPath: path.join(pane.runtimeRoot, "autopilot.lock") };
  const state: AutopilotState = { schemaVersion: 1, revision: 1, ownerToken: "00000000-0000-4000-8000-000000000001", phase: "planning-awaiting-split", repositoryRoot: repo, epicId: pane.epicId, branch: pane.branch, worktreePath: worktree, prdPath: prd, prdSha256: "p".repeat(64), planningBaseline: "a".repeat(40), createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
  const children: any[] = []; const edges: any[] = []; const writes: AutopilotState[] = []; let ceiling = 0; let mutations = 0;
  const deps: Partial<AutopilotSplitDeps> = {
    states: () => [workflow], children: () => children, dependencyEdges: () => edges,
    readRunState: () => undefined, listWorktrees: () => [{ path: worktree, head: state.planningBaseline, branchRef: `refs/heads/${pane.branch}`, branch: pane.branch, epicId: pane.epicId, bare: false, detached: false, owned: true }],
    gitHead: () => state.planningBaseline, branchHead: () => state.planningBaseline, validateBinding: () => ({ manifest: {} as any, closedTaskCount: 0, totalTaskCount: 2, prdSha256: state.prdSha256, splitSha256: "s".repeat(64) }),
    resolveLayout: () => ({ commonDir: path.join(repo, ".git"), repositoryRoot: repo, worktreeBase: root, worktreePath: worktree, branch: pane.branch, branchRef: `refs/heads/${pane.branch}`, epicId: pane.epicId }),
    resolvePane: () => pane, resolveAutopilot: () => context, readAutopilot: () => writes.at(-1) ?? state, writeAutopilot: (_c, next) => { writes.push(next); }, sha256: (file) => file === prd ? state.prdSha256 : "h".repeat(64),
    loadPaneApi: async () => ({ getProjectPaneStatus: async () => ({ ok: true, data: { state: "open", ownership: "verified", projectRoot: worktree, binding: { paneId: "pane", projectRoot: worktree }, runtime: { paneId: "pane" } } }) } as any),
    loadDelegationApi: async () => ({} as any), roleConfig: () => ({ model: "provider/model", effort: "high" }),
    registerCeiling: () => { ceiling++; }, clearCeiling: () => { ceiling--; return 1; }, validatePreflight: async () => ({ ok: true, baseLaunchContractDigest: "b".repeat(64) }), assertBoundary: () => {}, lifecycleLease: async (_c, fn) => await fn(), id: () => "run-1", now: () => "2026-01-01T00:00:01.000Z",
    writeEmergencyAttention: (artifactDir, value) => { const file = path.join(artifactDir, "attention-emergency.json"); fs.writeFileSync(file, JSON.stringify(value)); return file; },
    materialize: ({ subtasks }) => { mutations++; const created = subtasks.map((task, index) => ({ id: `task-${index + 1}`, logicalId: task.id, title: task.title, depends_on: task.depends_on, parallel_safe: task.parallel_safe === true })); children.push(...created.map((task) => ({ id: task.id, title: task.title, issue_type: "task", status: "open" }))); edges.push({ issue_id: "task-2", depends_on_id: "task-1", type: "blocks" }); return { kind: "created", created }; },
  };
  const ctx = { cwd: worktree, sessionManager: { getSessionId: () => "session-1" }, ui: { notify: () => {} } } as any;
  return { root, repo, prd, pane, context, state, workflow, children, edges, writes, deps, ctx, get ceiling() { return ceiling; }, get mutations() { return mutations; } };
}

function receipt(request: DelegationRequest, value: unknown, status = "completed"): DelegationReceipt {
  return { started: { requestId: request.requestId, ownerRunId: request.ownerRunId, nodeId: request.nodeId }, updates: [], response: { requestId: request.requestId, ownerRunId: request.ownerRunId, nodeId: request.nodeId, status, runId: "child-1", agent: request.agent, model: `${request.model}:${request.thinking}`, thinking: request.thinking, launchContractDigest: "d".repeat(64), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1, toolCalls: 1, durationMs: 1 }, result: { kind: "structured", value } } };
}

const valid = { subtasks: [
  { id: "01", title: "First", depends_on: [], parallel_safe: false, spec: spec("First") },
  { id: "02", title: "Second", depends_on: ["01"], parallel_safe: true, spec: spec("Second") },
] };

function configurePreparedFixture(f: ReturnType<typeof fixture>): any {
  const manifestPath = path.join(f.pane.runtimeRoot, "delivery.json");
  const bindingPath = path.join(f.pane.runtimeRoot, "delivery-binding.json");
  const manifest: any = {
    status: "complete", manifestPath, runtimeRoot: f.pane.runtimeRoot, repositoryRoot: f.repo,
    epicId: f.pane.epicId, branch: f.pane.branch, worktreePath: f.pane.worktreePath,
    prdSha256: f.state.prdSha256, baselineHead: f.state.planningBaseline,
    tasks: [
      { id: "task-1", logicalId: "01", title: "First", depends_on: [], parallel_safe: false },
      { id: "task-2", logicalId: "02", title: "Second", depends_on: ["01"], parallel_safe: true },
    ],
  };
  f.deps.delegate = async (_e, _a, request) => receipt(request, valid);
  f.deps.prepare = () => ({ kind: "complete", reused: false, manifest });
  f.deps.readDeliverySnapshot = () => ({ manifest, sha256: "m".repeat(64), text: "manifest" });
  f.deps.readBinding = () => undefined;
  f.deps.createBinding = () => ({ manifestSha256: "m".repeat(64) } as any);
  f.deps.persistBinding = () => { fs.mkdirSync(path.dirname(bindingPath), { recursive: true }); fs.writeFileSync(bindingPath, "binding\n"); };
  return manifest;
}

test("invalid strict splitter output causes zero spec/task/edge mutation and always clears ceiling", async () => {
  for (const candidate of [
    { subtasks: [{ id: "01", title: "Bad", depends_on: [], spec: spec("Bad") }] },
    { subtasks: [{ id: "01", title: "Bad", depends_on: ["02"], parallel_safe: false, spec: spec("Bad") }] },
    { subtasks: [{ id: "01", title: "Bad", depends_on: [], parallel_safe: "false", spec: spec("Bad") }] },
    ...["../../../outside", "a/b", "a\\b", ".", "..", " id", "id ", "a\n", "a\0"].map((id) => ({ subtasks: [{ id, title: "Bad", depends_on: [], parallel_safe: false, spec: spec("Bad") }] })),
  ]) {
    const f = fixture();
    try {
      f.deps.delegate = async (_e, _a, request) => receipt(request, candidate);
      const result = await cmdPaneSplit(f.ctx, {} as any, f.deps);
      assert.equal(result.ok, false); assert.equal(f.mutations, 0); assert.equal(f.children.length, 0); assert.equal(f.edges.length, 0); assert.equal(f.ceiling, 0);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test("splitter refinement overlay is rejected before delegation and boundary is checked around child", async () => {
  const f = fixture();
  try {
    const refinement = path.join(f.repo, ".pi-subagents", "refinements", "pi-workflow.splitter.md");
    fs.mkdirSync(path.dirname(refinement), { recursive: true }); fs.writeFileSync(refinement, "valid refinement\n");
    f.deps.assertBoundary = (repo) => assertSplitterRuntimeBoundary(repo);
    f.deps.delegate = async () => { throw new Error("must not launch"); };
    const rejected = await cmdPaneSplit(f.ctx, {} as any, f.deps);
    assert.equal(rejected.ok, false); assert.match(rejected.error ?? "", /refinement overlay/); assert.equal(f.mutations, 0);

    fs.rmSync(refinement);
    let boundaryChecks = 0;
    f.deps.assertBoundary = () => { boundaryChecks++; };
    f.deps.delegate = async (_e, _a, request) => receipt(request, valid);
    f.deps.materialize = () => ({ kind: "error", message: "stop" });
    await cmdPaneSplit(f.ctx, {} as any, f.deps);
    assert.equal(boundaryChecks, 3);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
test("split source checks mutable overlay immediately before and after delegation", () => {
  const source = fs.readFileSync(new URL("../extensions/workflow/commands/autopilot-split.ts", import.meta.url), "utf8");
  assert.match(source, /deps\.assertBoundary\(pane!\.repositoryRoot\);\s*receipt = await deps\.delegate\([\s\S]*?\);\s*deps\.assertBoundary\(pane!\.repositoryRoot\);/);
});
test("preflight failure clears dedicated splitter ceiling before any mutation", async () => {
  const f = fixture();
  try {
    f.deps.validatePreflight = async () => ({ ok: false, error: "injected preflight drift" });
    f.deps.delegate = async () => { throw new Error("must not launch"); };
    const result = await cmdPaneSplit(f.ctx, {} as any, f.deps);
    assert.equal(result.ok, false); assert.match(result.error ?? "", /preflight drift/); assert.equal(f.mutations, 0); assert.equal(f.ceiling, 0);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("actual executor digest is syntax-bound while public base digest is persisted separately", async () => {
  const f = fixture();
  try {
    f.deps.delegate = async (_e, _a, request) => ({ ...receipt(request, valid), response: { ...receipt(request, valid).response, launchContractDigest: "e".repeat(64) } });
    f.deps.materialize = () => ({ kind: "error", message: "stop after launch proof" });
    const result = await cmdPaneSplit(f.ctx, {} as any, f.deps);
    assert.equal(result.ok, false); assert.equal(f.mutations, 0); assert.equal(f.ceiling, 0);
    const launch = JSON.parse(fs.readFileSync(path.join(f.pane.runtimeRoot, "runs", "split-run-1", "launch-contract.json"), "utf8"));
    assert.equal(launch.baseLaunchContractDigest, "b".repeat(64)); assert.equal(launch.actualLaunchContractDigest, "e".repeat(64));
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
test("complete valid graph prepares, binds the already-open planning worktree, and promotes state", async () => {
  const f = fixture();
  try {
    f.deps.delegate = async (_e, _a, request) => receipt(request, valid);
    const manifestPath = path.join(f.pane.runtimeRoot, "delivery.json"); const bindingPath = path.join(f.pane.runtimeRoot, "delivery-binding.json");
    const manifest: any = { status: "complete", manifestPath, runtimeRoot: f.pane.runtimeRoot, repositoryRoot: f.repo, epicId: f.pane.epicId, branch: f.pane.branch, worktreePath: f.pane.worktreePath, prdSha256: f.state.prdSha256, baselineHead: f.state.planningBaseline, tasks: [
      { id: "task-1", logicalId: "01", title: "First", depends_on: [], parallel_safe: false },
      { id: "task-2", logicalId: "02", title: "Second", depends_on: ["01"], parallel_safe: true },
    ] };
    f.deps.prepare = () => ({ kind: "complete", reused: false, manifest });
    f.deps.readDeliverySnapshot = () => ({ manifest, sha256: "m".repeat(64), text: "manifest" });
    f.deps.readBinding = () => undefined; f.deps.createBinding = () => ({ manifestSha256: "m".repeat(64) } as any);
    f.deps.persistBinding = () => { fs.mkdirSync(path.dirname(bindingPath), { recursive: true }); fs.writeFileSync(bindingPath, "binding\n"); };
    const result = await cmdPaneSplit(f.ctx, {} as any, f.deps);
    assert.equal(result.ok, true, result.error); assert.equal(result.phase, "prepared-awaiting-go"); assert.equal(f.writes.at(-1)?.phase, "prepared-awaiting-go"); assert.equal(f.ceiling, 0);
    assert.deepEqual((manifest.tasks as any[]).map((task) => task.parallel_safe), [false, true]);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("publish-then-throw reconciles authoritative prepared success", async () => {
  const f = fixture();
  try {
    configurePreparedFixture(f);
    let authoritative: AutopilotState = f.state;
    f.deps.readAutopilot = () => authoritative;
    f.deps.writeAutopilot = (_context, next) => { authoritative = next; throw new Error("directory fsync failed after rename"); };
    const result = await cmdPaneSplit(f.ctx, {} as any, f.deps);
    assert.equal(result.ok, true, result.error); assert.equal(result.phase, "prepared-awaiting-go");
    assert.equal(result.authoritativePhase, "prepared-awaiting-go"); assert.match(result.summary, /reconciled publish-then-throw/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("prepared write failure reports planning durable phase, never fabricated awaiting-human", async () => {
  const f = fixture();
  try {
    configurePreparedFixture(f);
    f.deps.writeAutopilot = () => { throw new Error("write denied"); };
    const result = await cmdPaneSplit(f.ctx, {} as any, f.deps);
    assert.equal(result.ok, false); assert.equal(result.phase, undefined); assert.equal(result.authoritativePhase, "planning-awaiting-split");
    assert.match(result.summary, /durable phase unchanged=planning-awaiting-split/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("unreadable state after prepared write failure reports unknown durable phase", async () => {
  const f = fixture();
  try {
    configurePreparedFixture(f);
    let reads = 0;
    f.deps.readAutopilot = () => { reads++; if (reads <= 2) return f.state; throw new Error("state unreadable"); };
    f.deps.writeAutopilot = () => { throw new Error("write denied"); };
    const result = await cmdPaneSplit(f.ctx, {} as any, f.deps);
    assert.equal(result.ok, false); assert.equal(result.phase, undefined); assert.equal(result.authoritativePhase, "unknown");
    assert.match(result.summary, /durable phase unknown/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
test("promotion HEAD race after binding enters durable attention instead of prepared state", async () => {
  const f = fixture();
  try {
    f.deps.delegate = async (_e, _a, request) => receipt(request, valid);
    const manifestPath = path.join(f.pane.runtimeRoot, "delivery.json"); const bindingPath = path.join(f.pane.runtimeRoot, "delivery-binding.json");
    const manifest: any = { status: "complete", manifestPath, runtimeRoot: f.pane.runtimeRoot, repositoryRoot: f.repo, epicId: f.pane.epicId, branch: f.pane.branch, worktreePath: f.pane.worktreePath, prdSha256: f.state.prdSha256, baselineHead: f.state.planningBaseline, tasks: [{ id: "task-1", logicalId: "01", title: "First", depends_on: [], parallel_safe: false }, { id: "task-2", logicalId: "02", title: "Second", depends_on: ["01"], parallel_safe: true }] };
    f.deps.prepare = () => ({ kind: "complete", reused: false, manifest }); f.deps.readDeliverySnapshot = () => ({ manifest, sha256: "m".repeat(64), text: "manifest" });
    f.deps.readBinding = () => undefined; f.deps.createBinding = () => ({ manifestSha256: "m".repeat(64) } as any); f.deps.persistBinding = () => { fs.writeFileSync(bindingPath, "binding\n"); }; f.deps.branchHead = () => "b".repeat(40);
    const result = await cmdPaneSplit(f.ctx, {} as any, f.deps);
    assert.equal(result.ok, false); assert.equal(result.phase, "awaiting-human"); assert.match(result.error ?? "", /promotion-time/); assert.equal(f.writes.at(-1)?.phase, "awaiting-human");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("attention CAS failures never rerun materialization and persist immutable emergency evidence", async () => {
  const f = fixture();
  try {
    f.deps.delegate = async (_e, _a, request) => receipt(request, valid);
    let materializeCalls = 0; f.deps.materialize = () => { materializeCalls++; return { kind: "partial-failure", created: [{ id: "task-1", logicalId: "01", title: "First", depends_on: [], parallel_safe: false }], error: "partial", manifestPath: path.join(f.repo, ".workflow", "req", "results", "split.json") }; };
    f.deps.writeAutopilot = () => { throw new Error("CAS locked"); };
    const result = await cmdPaneSplit(f.ctx, {} as any, f.deps);
    assert.equal(result.ok, false); assert.equal(result.phase, undefined); assert.equal(result.authoritativePhase, "planning-awaiting-split");
    assert.match(result.error ?? "", /attention-persistence-failed/); assert.match(result.summary, /external emergency evidence only/); assert.equal(materializeCalls, 1);
    const emergency = path.join(f.pane.runtimeRoot, "runs", "split-run-1", "attention-emergency.json"); assert.equal(fs.existsSync(emergency), true);
    const emergencyReceipt = JSON.parse(fs.readFileSync(emergency, "utf8"));
    assert.equal(emergencyReceipt.kind, "attention-persistence-failed"); assert.equal(emergencyReceipt.authoritativePhase, "planning-awaiting-split");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
test("partial materialization enters typed attention and preserves evidence without retry", async () => {
  const f = fixture();
  try {
    f.deps.delegate = async (_e, _a, request) => receipt(request, valid);
    f.deps.materialize = () => ({ kind: "partial-failure", created: [{ id: "task-1", logicalId: "01", title: "First", depends_on: [], parallel_safe: false }], error: "injected", manifestPath: path.join(f.repo, ".workflow", "req", "results", "split.json") });
    const result = await cmdPaneSplit(f.ctx, {} as any, f.deps);
    assert.equal(result.ok, false); assert.equal(result.phase, "awaiting-human"); assert.equal(f.writes.at(-1)?.attention?.category, "integration"); assert.match(result.summary, /no auto retry\/delete/); assert.equal(f.ceiling, 0);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
