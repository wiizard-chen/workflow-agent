import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type * as bd from "../extensions/bd.ts";
import { runPaneDevTask, runPaneReviewTask, inspectPaneTaskRun, type PaneTaskDeps } from "../extensions/workflow/pane-task-primitives.ts";
import { DelegationClientError, type DelegationRequest, type DelegationReceipt } from "../extensions/workflow/delegation-client.ts";
import { ensureEpicWorktree } from "../extensions/workflow/epic-worktrees.ts";
import { createPaneRunState, resolveCurrentEpicPane, updatePaneRunState, writePaneRunState } from "../extensions/workflow/pane-execution.ts";
import { writePaneVerifyCommand } from "../extensions/workflow/pane-config.ts";
import type { DelegationPublicApi, ProjectPanesApi } from "../extensions/workflow/project-pane-api.ts";

function git(cwd: string, ...args: string[]): string { return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim(); }
function issue(id: string, spec: string, assignee = "pi-workflow.reviewer"): bd.BdIssue { return { id, title: id, status: "open", assignee, priority: 1, issue_type: "task", owner: null, notes: `规格文件:${spec}`, created_at: "now", updated_at: "now" }; }
const api: DelegationPublicApi = { SUBAGENT_DELEGATION_REQUEST_EVENT: "request", SUBAGENT_DELEGATION_STARTED_EVENT: "started", SUBAGENT_DELEGATION_UPDATE_EVENT: "update", SUBAGENT_DELEGATION_RESPONSE_EVENT: "response", SUBAGENT_DELEGATION_CANCEL_EVENT: "cancel" };
function receipt(request: DelegationRequest, value: unknown): DelegationReceipt { return { started: { requestId: request.requestId, ownerRunId: request.ownerRunId, nodeId: request.nodeId }, updates: [], response: { requestId: request.requestId, ownerRunId: request.ownerRunId, nodeId: request.nodeId, status: "completed", runId: `child-${request.requestId}`, agent: request.agent, model: `${request.model}:${request.thinking}`, thinking: request.thinking, launchContractDigest: "a".repeat(64), result: { kind: "structured", value }, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1, toolCalls: 1, durationMs: 1 } } }; }

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-primitive-")); const repo = path.join(root, "repo"); fs.mkdirSync(repo);
  git(repo, "init", "-b", "main"); git(repo, "config", "user.name", "T"); git(repo, "config", "user.email", "t@x");
  const epicId = "e41"; const spec = path.join(repo, "spec.md"); fs.writeFileSync(spec, "# spec\n"); fs.writeFileSync(path.join(repo, "x.txt"), "base\n"); git(repo, "add", "."); git(repo, "commit", "-m", "base");
  const wt = ensureEpicWorktree(repo, epicId).worktreePath; fs.writeFileSync(path.join(wt, "x.txt"), "integrated\n"); git(wt, "add", "x.txt"); git(wt, "commit", "-m", "integration");
  const context = resolveCurrentEpicPane(wt); const commitSha = git(wt, "rev-parse", "HEAD"); const baseCommit = git(wt, "rev-parse", `${commitSha}^`); const taskId = `${epicId}.1`;
  const artifactDir = path.join(context.runsRoot, "dev-run"); fs.mkdirSync(artifactDir, { recursive: true }); const patchPath = path.join(artifactDir, "task.patch"); const resultPath = path.join(artifactDir, "result.json"); fs.writeFileSync(patchPath, "patch\n"); fs.writeFileSync(resultPath, "{}\n");
  let state = createPaneRunState(context, { runId: "dev-run", taskId, kind: "dev", agent: "pi-workflow.dev", baseCommit, artifactDir, taskReviewBaseline: baseCommit }); writePaneRunState(context, state);
  fs.writeFileSync(path.join(artifactDir, "integration.json"), JSON.stringify({ schemaVersion: 1, epicId, taskId, devRunId: "dev-run", baseCommit, commitSha, patchPath, patchSha256: createHash("sha256").update(fs.readFileSync(patchPath)).digest("hex"), files: ["x.txt"], integratedAt: "now", commitMessage: `wf task ${taskId} (run=dev-run)`, devResultPath: resultPath, devResultSha256: createHash("sha256").update(fs.readFileSync(resultPath)).digest("hex") }));
  state = updatePaneRunState(context, state, { status: "completed", commitSha, patchPath, integrationManifestSha256: createHash("sha256").update(fs.readFileSync(path.join(artifactDir, "integration.json"))).digest("hex") });
  return { root, repo: fs.realpathSync(repo), context, spec: fs.realpathSync(spec), taskId, baseCommit, commitSha };
}

function deps(f: ReturnType<typeof fixture>, seen: DelegationRequest[], events: string[], close?: () => void): Partial<PaneTaskDeps> {
  const task = issue(f.taskId, f.spec); const pane: ProjectPanesApi = { PROJECT_PANES_API_VERSION: 1, openProjectPane: async () => { throw 0; }, closeProjectPane: async () => { throw 0; }, readProjectPaneBinding: () => undefined, getProjectPaneStatus: async () => ({ ok: true, data: { apiVersion: 1, projectRoot: f.context.worktreePath, bindingPath: "x", trust: "human-verification-required", state: "open", ownership: "verified", safeToClose: false, binding: { schemaVersion: 1, kind: "herdr-project-pane", projectRoot: f.context.worktreePath, paneId: "p", openedAt: "now", command: "herdr" }, runtime: { paneId: "p", agentStatus: "working", cwd: f.context.worktreePath } } }) };
  return { show: () => task, children: () => [task], readyTasks: () => [task], claim: () => true, update: () => events.push("reassign"), comment: (_r, _t, text) => events.push(text.includes("PASS") ? "comment-pass" : "comment-fail"), close: () => { events.push("close"); close?.(); }, loadDelegationApi: async () => api, loadPaneApi: async () => pane, delegate: async (_e, _a, request) => { seen.push(request); events.push("review"); return receipt(request, { taskId: f.taskId, baseline: f.baseCommit, commitSha: f.commitSha, verdict: "fail", issues: [{ severity: "blocker", file: "x.txt", line: 1, desc: "wrong" }], summary: "fail" }); }, roleConfig: () => ({ model: "m", effort: "high" }), verifyCommand: () => "npm test", id: () => `run-${seen.length + 1}` };
}

test("unsafe blocking and invalid active state inspection never reports absent", async () => {
  for (const status of ["running", "paused", "awaiting-integration", "partial-cleanup", "integration-failed"] as const) {
    const f = fixture(); try {
      let current = fs.existsSync(f.context.statePath) ? JSON.parse(fs.readFileSync(f.context.statePath, "utf8")) : undefined;
      if (current?.status === "completed") {
        const replacementDir = path.join(f.context.runsRoot, `blocking-${status}`); fs.mkdirSync(replacementDir);
        let blocking = createPaneRunState(f.context, { runId: `blocking-${status}`, taskId: f.taskId, kind: "dev", agent: "pi-workflow.dev", baseCommit: f.commitSha, artifactDir: replacementDir });
        writePaneRunState(f.context, blocking);
        if (status !== "running") blocking = updatePaneRunState(f.context, blocking, { status });
      }
      const task = issue(f.taskId, f.spec, "pi-workflow.dev"); const d = deps(f, [], []); d.show = () => task; d.children = () => [task]; d.readyTasks = () => [task];
      const result = await runPaneDevTask({ context: f.context, events: { emit: () => {}, on: () => () => {} }, taskId: f.taskId, controllerAttemptId: `attempt-${status}` }, d);
      assert.equal(result.outcome, "failed"); if (result.outcome === "failed") { assert.equal(result.failureClass, "active-run-unsafe"); assert.equal(result.paneStatus, status); assert.ok(result.runId); assert.ok(result.artifacts.artifactDir); }
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
  const f = fixture(); try {
    fs.writeFileSync(f.context.statePath, "{bad json\n");
    assert.equal(inspectPaneTaskRun(f.context).paneStatus, "unknown");
    const task = issue(f.taskId, f.spec, "pi-workflow.dev"); const d = deps(f, [], []); d.show = () => task; d.children = () => [task]; d.readyTasks = () => [task];
    const result = await runPaneDevTask({ context: f.context, events: { emit: () => {}, on: () => () => {} }, taskId: f.taskId, controllerAttemptId: "attempt-invalid" }, d);
    assert.equal(result.outcome, "failed"); if (result.outcome === "failed") assert.equal(result.paneStatus, "unknown");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("emit failure remains transport-ambiguous and persists partial child evidence", async () => {
  const f = fixture(); try {
    fs.rmSync(f.context.statePath, { force: true });
    const task = issue(f.taskId, f.spec, "pi-workflow.dev"); const d = deps(f, [], []);
    d.show = () => task; d.children = () => [task]; d.readyTasks = () => [task]; d.id = () => "emit-ambiguous";
    d.delegate = async () => { throw new DelegationClientError("REQUEST_EMIT_FAILED", "listener failed after delivery", {
      requestEmitted: true,
      started: { requestId: "emit-ambiguous", ownerRunId: "attention-emit", nodeId: `dev:${f.taskId}:emit-ambiguous`, runId: "child-emit" },
      updates: [{ requestId: "emit-ambiguous", ownerRunId: "attention-emit", nodeId: `dev:${f.taskId}:emit-ambiguous`, runId: "child-emit", currentTool: "edit", toolCount: 1 }],
      observedChildRunIds: ["child-emit"],
      relevantPayload: { runId: "child-emit", message: "listener failed" },
    }); };
    const result = await runPaneDevTask({ context: f.context, events: { emit: () => {}, on: () => () => {} }, taskId: f.taskId, controllerAttemptId: "attention-emit" }, d);
    assert.equal(result.outcome, "failed"); if (result.outcome !== "failed") return;
    assert.equal(result.failureClass, "transport-ambiguous"); assert.equal(result.paneStatus, "partial-cleanup"); assert.equal(result.childRunId, "child-emit");
    assert.equal(result.delegation?.requestEmitted, true); assert.equal(result.delegation?.toolActivityObserved, true);
    assert.deepEqual(result.delegation?.observedChildRunIds, ["child-emit"]); assert.equal(result.retryable, false);
    const artifactDir = path.join(f.context.runsRoot, "emit-ambiguous");
    assert.equal(fs.existsSync(path.join(artifactDir, "started.json")), true); assert.equal(fs.existsSync(path.join(artifactDir, "updates.json")), true); assert.equal(fs.existsSync(path.join(artifactDir, "failure.json")), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(artifactDir, "failure.json"), "utf8")).requestEmitted, true);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("dev primitive accepts the authoritative strict E41 pane verify command and keeps legacy npm safety", async () => {
  const f = fixture(); try {
    fs.rmSync(f.context.statePath, { force: true });
    const task = issue(f.taskId, f.spec, "pi-workflow.dev"); const seen: DelegationRequest[] = []; const d = deps(f, seen, []);
    d.show = () => task; d.children = () => [task]; d.readyTasks = () => [task]; d.id = () => "strict-verify";
    writePaneVerifyCommand(f.context, "node --test test/e41-runtime.test.js");
    d.verifyCommand = () => "node --test test/e41-runtime.test.js";
    d.delegate = async (_e, _a, request) => { seen.push(request); throw new DelegationClientError("REQUEST_REJECTED", "stop after reservation", { requestEmitted: false }); };
    const strict = await runPaneDevTask({ context: f.context, events: { emit: () => {}, on: () => () => {} }, taskId: f.taskId, controllerAttemptId: "strict-verify-attempt" }, d);
    assert.equal(strict.outcome, "failed"); if (strict.outcome === "failed") assert.doesNotMatch(strict.message, /verifyCommand 不安全/);
    assert.equal(seen.length, 1); assert.match(seen[0].task, /verifyCommand: node --test test\/e41-runtime\.test\.js/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("successful receipt rejects multiple observed child run IDs before integration", async () => {
  const f = fixture(); try {
    fs.rmSync(f.context.statePath, { force: true });
    const task = issue(f.taskId, f.spec, "pi-workflow.dev"); const d = deps(f, [], []);
    d.show = () => task; d.children = () => [task]; d.readyTasks = () => [task]; d.id = () => "multi-child";
    d.delegate = async (_events, _api, request) => {
      const completed = receipt(request, { mode: "v2-pane-no-commit", taskId: f.taskId, baselineSha: f.commitSha, workingTreeHead: f.commitSha, filesChanged: ["x.txt"], verifyPassed: true, verifyCommand: "npm test", verifyOutput: "ok", commitSha: null, residualRisks: [] });
      completed.updates = [{ requestId: request.requestId, ownerRunId: request.ownerRunId, nodeId: request.nodeId, runId: "child-other", currentTool: "edit" }];
      return completed;
    };
    let integrated = false; d.integrate = () => { integrated = true; throw new Error("must not integrate"); };
    const result = await runPaneDevTask({ context: f.context, events: { emit: () => {}, on: () => () => {} }, taskId: f.taskId, controllerAttemptId: "attempt-multi-child" }, d);
    assert.equal(result.outcome, "failed");
    if (result.outcome === "failed") { assert.equal(result.failureClass, "provenance"); assert.match(result.message, /child run provenance drift/); }
    assert.equal(integrated, false);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("legacy E31 completed dev state without task03 fields remains reviewable", async () => {
  const f = fixture(); try {
    const raw = JSON.parse(fs.readFileSync(f.context.statePath, "utf8"));
    delete raw.taskReviewBaseline; delete raw.integrationManifestSha256;
    fs.writeFileSync(f.context.statePath, `${JSON.stringify(raw, null, 2)}\n`);
    const seen: DelegationRequest[] = []; const events: string[] = [];
    const result = await runPaneReviewTask({ context: f.context, events: { emit: () => {}, on: () => () => {} }, taskId: f.taskId, controllerAttemptId: "legacy-review" }, deps(f, seen, events));
    assert.equal(result.outcome, "review-failed");
    assert.match(seen[0].task, new RegExp(`baseline: ${f.baseCommit}`));
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("thrown claim is typed claim-failed and launches no child", async () => {
  const f = fixture(); try {
    fs.rmSync(f.context.statePath, { force: true });
    const task = issue(f.taskId, f.spec, "pi-workflow.dev"); const seen: DelegationRequest[] = []; const d = deps(f, seen, []);
    d.show = () => task; d.children = () => [task]; d.readyTasks = () => [task]; d.claim = () => { throw new Error("bd unavailable"); };
    const result = await runPaneDevTask({ context: f.context, events: { emit: () => {}, on: () => () => {} }, taskId: f.taskId, controllerAttemptId: "claim-throw" }, d);
    assert.equal(result.outcome, "failed"); if (result.outcome === "failed") assert.equal(result.failureClass, "claim-failed");
    assert.equal(seen.length, 0);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("contradictory reviewer PASS never comments PASS or closes", async () => {
  const f = fixture(); try {
    const seen: DelegationRequest[] = []; const events: string[] = []; const d = deps(f, seen, events);
    d.delegate = async (_e, _a, request) => receipt(request, { taskId: f.taskId, baseline: f.baseCommit, commitSha: f.commitSha, verdict: "pass", issues: [{ severity: "blocker", file: "x.txt", line: 1, desc: "still broken" }], summary: "contradictory" });
    const result = await runPaneReviewTask({ context: f.context, events: { emit: () => {}, on: () => () => {} }, taskId: f.taskId, controllerAttemptId: "attention-contradictory" }, d);
    assert.equal(result.outcome, "failed"); if (result.outcome === "failed") assert.equal(result.failureClass, "invalid-result");
    assert.equal(events.includes("comment-pass"), false); assert.equal(events.includes("close"), false);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
test("dev primitive propagates controller/retry evidence and returns typed integration manifest", async () => {
  const f = fixture(); try {
    // Reset the fixture to its clean baseline so a fresh writer can integrate forward from current HEAD.
    fs.rmSync(f.context.statePath, { force: true });
    const task = issue(f.taskId, f.spec, "pi-workflow.dev"); const seen: DelegationRequest[] = [];
    const d = deps(f, seen, []); d.show = () => task; d.children = () => [task]; d.readyTasks = () => [task];
    d.id = () => "dev-repair-run";
    d.delegate = async (_e, _a, request) => { seen.push(request); return receipt(request, { mode: "v2-pane-no-commit", taskId: f.taskId, baselineSha: f.commitSha, workingTreeHead: f.commitSha, filesChanged: ["x.txt"], verifyPassed: true, verifyCommand: "npm test", verifyOutput: "ok", commitSha: null, residualRisks: [] }); };
    d.integrate = (context, state) => {
      const patchPath = path.join(state.artifactDir, "task.patch"); fs.writeFileSync(patchPath, "repair\n");
      const manifest = { schemaVersion: 1 as const, epicId: context.epicId, taskId: state.taskId, devRunId: state.runId, baseCommit: state.baseCommit, commitSha: "d".repeat(40), patchPath, patchSha256: createHash("sha256").update("repair\n").digest("hex"), files: ["x.txt"], integratedAt: "now", commitMessage: `wf task ${state.taskId} (run=${state.runId})`, devResultPath: path.join(state.artifactDir, "result.json"), devResultSha256: "e".repeat(64) };
      fs.writeFileSync(path.join(state.artifactDir, "integration.json"), JSON.stringify(manifest));
      return { state: updatePaneRunState(context, state, { status: "completed", commitSha: manifest.commitSha, patchPath }), manifest };
    };
    const retry = { taskId: f.taskId, baseline: f.baseCommit, commitSha: f.commitSha, verdict: "fail" as const, issues: [{ severity: "blocker" as const, file: "x.txt", line: 1, desc: "repair me" }], summary: "bad" };
    const priorArtifact = path.join(f.context.runsRoot, "prior-review"); fs.mkdirSync(priorArtifact);
    fs.writeFileSync(path.join(priorArtifact, "result.json"), JSON.stringify(retry));
    let priorState = createPaneRunState(f.context, { runId: "prior-review", taskId: f.taskId, kind: "review", agent: "pi-workflow.reviewer", baseCommit: f.baseCommit, artifactDir: priorArtifact, taskReviewBaseline: f.baseCommit });
    writePaneRunState(f.context, priorState);
    priorState = updatePaneRunState(f.context, priorState, { status: "review-failed", commitSha: f.commitSha, reviewResultSha256: createHash("sha256").update(fs.readFileSync(path.join(priorArtifact, "result.json"))).digest("hex") });
    const result = await runPaneDevTask({ context: f.context, events: { emit: () => {}, on: () => () => {} }, taskId: f.taskId, controllerAttemptId: "attention-repair", retryFeedback: retry }, d);
    assert.equal(result.outcome, "integrated"); if (result.outcome !== "integrated") return;
    assert.equal(result.manifest.baseCommit, f.commitSha); assert.equal(result.runId, "dev-repair-run"); assert.equal(seen[0].ownerRunId, "attention-repair");
    assert.match(seen[0].task, /controllerAttemptId: attention-repair/); assert.match(seen[0].task, /previousReviewCommit:/); assert.match(seen[0].task, /blocker\/x.txt\/1: repair me/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("controller primitive returns typed review failure, fingerprint, fresh IDs and bound owner", async () => {
  const f = fixture(); try { const seen: DelegationRequest[] = []; const events: string[] = []; const bus = { emit: () => {}, on: () => () => {} };
    const first = await runPaneReviewTask({ context: f.context, events: bus, taskId: f.taskId, controllerAttemptId: "attention-7" }, deps(f, seen, events));
    assert.equal(first.outcome, "review-failed"); if (first.outcome !== "review-failed") return;
    assert.equal(first.review.verdict, "fail"); assert.match(first.fingerprint, /^[0-9a-f]{64}$/); assert.equal(first.closed, false); assert.equal(seen[0].ownerRunId, "attention-7"); assert.match(seen[0].nodeId, new RegExp(`review:${f.taskId}:run-1`)); assert.deepEqual(events, ["review", "comment-fail", "reassign"]);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("review close failure is typed human attention and never passed", async () => {
  const f = fixture(); try { const seen: DelegationRequest[] = []; const events: string[] = []; const d = deps(f, seen, events, () => { throw new Error("close failed"); }); d.delegate = async (_e, _a, request) => receipt(request, { taskId: f.taskId, baseline: f.baseCommit, commitSha: f.commitSha, verdict: "pass", issues: [], summary: "ok" });
    const result = await runPaneReviewTask({ context: f.context, events: { emit: () => {}, on: () => () => {} }, taskId: f.taskId, controllerAttemptId: "attention-8" }, d);
    assert.equal(result.outcome, "failed"); if (result.outcome === "failed") { assert.equal(result.paneStatus, "partial-cleanup"); assert.equal(result.humanAttentionRequired, true); }
    assert.deepEqual(events.slice(0, 2), ["comment-pass", "close"]);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
