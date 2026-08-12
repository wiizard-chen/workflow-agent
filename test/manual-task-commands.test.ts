import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type * as bd from "../extensions/bd.ts";
import { cmdPaneNext, cmdPaneReview, type ManualTaskCommandDeps } from "../extensions/workflow/commands/manual-tasks.ts";
import type { DelegationReceipt, DelegationRequest } from "../extensions/workflow/delegation-client.ts";
import { ensureEpicWorktree } from "../extensions/workflow/epic-worktrees.ts";
import { createPaneRunState, readPaneRunState, resolveCurrentEpicPane, updatePaneRunState, withPaneLifecycleLease, writePaneRunState } from "../extensions/workflow/pane-execution.ts";
import type { DelegationPublicApi, ProjectPanesApi } from "../extensions/workflow/project-pane-api.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function issue(input: Partial<bd.BdIssue> & Pick<bd.BdIssue, "id" | "status" | "assignee">): bd.BdIssue {
  return {
    id: input.id, title: input.title ?? input.id, status: input.status, assignee: input.assignee,
    priority: 1, issue_type: "task", owner: null, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    ...input,
  };
}

function fixture(epicId = "epic-1") {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-manual-task-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "WF Test");
  git(repo, "config", "user.email", "wf@example.invalid");
  fs.mkdirSync(path.join(repo, ".workflow", epicId, "subtasks"), { recursive: true });
  const spec = path.join(repo, ".workflow", epicId, "subtasks", "01.md");
  fs.writeFileSync(path.join(repo, "file.txt"), "base\n");
  fs.mkdirSync(path.join(repo, ".pi-subagents"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".pi-subagents", "tracked-sentinel.txt"), "controller baseline\n");
  fs.writeFileSync(spec, "# task\n\nChange file.txt.\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "base");
  const worktree = ensureEpicWorktree(repo, epicId);
  return { root, repo: fs.realpathSync(repo), spec: fs.realpathSync(spec), worktree, epicId };
}

const delegationApi: DelegationPublicApi = {
  SUBAGENT_DELEGATION_REQUEST_EVENT: "request", SUBAGENT_DELEGATION_STARTED_EVENT: "started",
  SUBAGENT_DELEGATION_UPDATE_EVENT: "update", SUBAGENT_DELEGATION_RESPONSE_EVENT: "response", SUBAGENT_DELEGATION_CANCEL_EVENT: "cancel",
};

function paneApi(cwd: string): ProjectPanesApi {
  return {
    PROJECT_PANES_API_VERSION: 1,
    openProjectPane: async () => { throw new Error("unused"); },
    closeProjectPane: async () => { throw new Error("unused"); },
    readProjectPaneBinding: () => undefined,
    getProjectPaneStatus: async () => ({ ok: true, data: {
      apiVersion: 1, projectRoot: cwd, bindingPath: path.join(cwd, ".binding"), trust: "human-verification-required",
      state: "open", ownership: "verified", safeToClose: false,
      binding: { schemaVersion: 1, kind: "herdr-project-pane", projectRoot: cwd, paneId: "pane-1", openedAt: "now", command: "herdr" },
      runtime: { paneId: "pane-1", agentStatus: "working", cwd },
    } }),
  };
}

function ctx(cwd: string) {
  const notifications: Array<{ message: string; level: string }> = [];
  return {
    notifications,
    value: { cwd, ui: { notify: (message: string, level: string) => notifications.push({ message, level }) } } as any,
  };
}

function completedReceipt(request: DelegationRequest, value: unknown, childRunId = "child-1"): DelegationReceipt {
  return {
    started: { requestId: request.requestId, ownerRunId: request.ownerRunId, nodeId: request.nodeId }, updates: [],
    response: {
      requestId: request.requestId, ownerRunId: request.ownerRunId, nodeId: request.nodeId, status: "completed",
      runId: childRunId, agent: request.agent, model: `${request.model}:${request.thinking}`, thinking: request.thinking,
      launchContractDigest: "a".repeat(64), result: { kind: "structured", value },
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1, toolCalls: 1, durationMs: 1 },
    },
  };
}

function baseOverrides(input: {
  task: bd.BdIssue; cwd: string; delegate: ManualTaskCommandDeps["delegate"];
  ready?: bd.BdIssue[]; calls?: Record<string, number>; updates?: Array<bd.UpdateOpts>; comments?: string[]; closes?: string[];
}): Partial<ManualTaskCommandDeps> {
  const calls = input.calls ?? {};
  return {
    events: { on: () => () => {}, emit: () => {} },
    show: () => input.task,
    children: () => [input.task],
    readyTasks: () => input.ready ?? [input.task],
    claim: () => { calls.claim = (calls.claim ?? 0) + 1; return true; },
    update: (_repo, _id, opts) => { calls.update = (calls.update ?? 0) + 1; input.updates?.push(opts); },
    comment: (_repo, _id, text) => { calls.comment = (calls.comment ?? 0) + 1; input.comments?.push(text); },
    close: (_repo, _id, reason) => { calls.close = (calls.close ?? 0) + 1; input.closes?.push(reason ?? ""); },
    loadDelegationApi: async () => delegationApi,
    loadPaneApi: async () => paneApi(input.cwd),
    delegate: input.delegate,
    roleConfig: (agent) => agent === "pi-workflow.dev"
      ? { model: "provider/dev", effort: "high" }
      : { model: "provider/reviewer", effort: "xhigh" },
    verifyCommand: () => "npm test",
    id: (() => { let value = 0; return () => `00000000-0000-4000-8000-${String(++value).padStart(12, "0")}`; })(),
    integrate: (context, state) => {
      const patchPath = path.join(state.artifactDir, "task.patch");
      fs.writeFileSync(patchPath, "fixture patch\n");
      const commitSha = "c".repeat(40);
      const manifest = {
        schemaVersion: 1 as const, epicId: context.epicId, taskId: state.taskId, devRunId: state.runId,
        baseCommit: state.baseCommit, commitSha, patchPath,
        patchSha256: createHash("sha256").update(fs.readFileSync(patchPath)).digest("hex"), files: ["file.txt"],
        integratedAt: "2026-01-01T00:00:00Z", commitMessage: `wf task ${state.taskId} (run=${state.runId})`,
        devResultPath: path.join(state.artifactDir, "result.json"), devResultSha256: "d".repeat(64),
      };
      fs.writeFileSync(path.join(state.artifactDir, "integration.json"), JSON.stringify(manifest));
      input.comments?.push(`wf integration commit=${commitSha}`);
      return { state: updatePaneRunState(context, state, { status: "completed", commitSha, patchPath }), manifest };
    },
  };
}

test("manual commands generate fresh controller attempt identities per invocation", async () => {
  const f = fixture("epic-fresh-manual-attempt");
  try {
    const taskId = `${f.epicId}.1`; const task = issue({ id: taskId, status: "open", assignee: "pi-workflow.dev", notes: `规格文件:${f.spec}` });
    const owners: string[] = [];
    for (let round = 0; round < 2; round += 1) {
      const context = resolveCurrentEpicPane(f.worktree.worktreePath); fs.rmSync(context.statePath, { force: true });
      const overrides = baseOverrides({ task, cwd: f.worktree.worktreePath, delegate: async (_events, _api, request) => {
        owners.push(request.ownerRunId);
        const head = git(f.worktree.worktreePath, "rev-parse", "HEAD");
        return completedReceipt(request, { mode: "v2-pane-no-commit", taskId, baselineSha: head, workingTreeHead: head, filesChanged: ["file.txt"], verifyPassed: true, verifyCommand: "npm test", verifyOutput: "pass", commitSha: null, residualRisks: [] });
      } });
      overrides.integrate = (context, state) => {
        const patchPath = path.join(state.artifactDir, "task.patch"); fs.writeFileSync(patchPath, "fixture patch\n");
        const manifest = { schemaVersion: 1 as const, epicId: context.epicId, taskId: state.taskId, devRunId: state.runId, baseCommit: state.baseCommit, commitSha: state.baseCommit, patchPath, patchSha256: createHash("sha256").update(fs.readFileSync(patchPath)).digest("hex"), files: ["file.txt"], integratedAt: "now", commitMessage: `wf task ${state.taskId} (run=${state.runId})`, devResultPath: path.join(state.artifactDir, "result.json"), devResultSha256: createHash("sha256").update(fs.readFileSync(path.join(state.artifactDir, "result.json"))).digest("hex") };
        fs.writeFileSync(path.join(state.artifactDir, "integration.json"), JSON.stringify(manifest));
        return { state: updatePaneRunState(context, state, { status: "completed", commitSha: manifest.commitSha, patchPath, integrationManifestSha256: createHash("sha256").update(fs.readFileSync(path.join(state.artifactDir, "integration.json"))).digest("hex") }), manifest };
      };
      overrides.id = () => `manual-${round + 1}`;
      const uiResult = await cmdPaneNext(ctx(f.worktree.worktreePath).value, taskId, overrides.events!, overrides);
      assert.equal(uiResult.ok, true, uiResult.error);
    }
    assert.equal(owners.length, 2); assert.notEqual(owners[0], owners[1]); assert.match(owners[0], /^wf-e31:manual:/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("manual review-fail evidence is automatically supplied to one fresh repair dev", async () => {
  const f = fixture("epic-manual-repair-chain");
  try {
    const taskId = `${f.epicId}.1`; const context = resolveCurrentEpicPane(f.worktree.worktreePath);
    const baseline = git(f.worktree.worktreePath, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(f.worktree.worktreePath, "file.txt"), "reviewed\n");
    git(f.worktree.worktreePath, "add", "file.txt");
    git(f.worktree.worktreePath, "commit", "-m", "reviewed integration");
    const reviewedCommit = git(f.worktree.worktreePath, "rev-parse", "HEAD");
    const prior = { taskId, baseline, commitSha: reviewedCommit, verdict: "fail" as const, issues: [{ severity: "major" as const, file: "file.txt", line: 1, desc: "repair this" }], summary: "fail" };
    const priorDir = path.join(context.runsRoot, "manual-prior-review"); fs.mkdirSync(priorDir, { recursive: true }); fs.writeFileSync(path.join(priorDir, "result.json"), JSON.stringify(prior));
    let priorState = createPaneRunState(context, { runId: "manual-prior-review", taskId, kind: "review", agent: "pi-workflow.reviewer", baseCommit: baseline, artifactDir: priorDir, taskReviewBaseline: baseline });
    writePaneRunState(context, priorState); priorState = updatePaneRunState(context, priorState, { status: "review-failed", commitSha: reviewedCommit, reviewResultSha256: createHash("sha256").update(fs.readFileSync(path.join(priorDir, "result.json"))).digest("hex") });
    const task = issue({ id: taskId, status: "open", assignee: "pi-workflow.dev", notes: `规格文件:${f.spec}` }); const seen: DelegationRequest[] = [];
    const overrides = baseOverrides({ task, cwd: f.worktree.worktreePath, delegate: async (_events, _api, request) => {
      seen.push(request); return completedReceipt(request, { mode: "v2-pane-no-commit", taskId, baselineSha: reviewedCommit, workingTreeHead: reviewedCommit, filesChanged: ["file.txt"], verifyPassed: true, verifyCommand: "npm test", verifyOutput: "pass", commitSha: null, residualRisks: [] });
    } });
    overrides.integrate = (ctx2, state) => {
      const patchPath = path.join(state.artifactDir, "task.patch"); fs.writeFileSync(patchPath, "fixture patch\n"); const resultPath = path.join(state.artifactDir, "result.json");
      const manifest = { schemaVersion: 1 as const, epicId: ctx2.epicId, taskId, devRunId: state.runId, baseCommit: state.baseCommit, commitSha: reviewedCommit, patchPath, patchSha256: createHash("sha256").update(fs.readFileSync(patchPath)).digest("hex"), files: ["file.txt"], integratedAt: "now", commitMessage: `wf task ${taskId} (run=${state.runId})`, devResultPath: resultPath, devResultSha256: createHash("sha256").update(fs.readFileSync(resultPath)).digest("hex") };
      fs.writeFileSync(path.join(state.artifactDir, "integration.json"), JSON.stringify(manifest)); return { state: updatePaneRunState(ctx2, state, { status: "completed", commitSha: reviewedCommit, patchPath, integrationManifestSha256: createHash("sha256").update(fs.readFileSync(path.join(state.artifactDir, "integration.json"))).digest("hex") }), manifest };
    };
    const result = await cmdPaneNext(ctx(f.worktree.worktreePath).value, taskId, overrides.events!, overrides);
    assert.equal(result.ok, true, result.error); assert.match(seen[0].task, /previousReviewCommit:/); assert.match(seen[0].task, /repair this/);
    assert.equal(readPaneRunState(context)?.previousReviewSha256, priorState.reviewResultSha256);

    const reviewerTask = issue({ id: taskId, status: "open", assignee: "pi-workflow.reviewer", notes: `规格文件:${f.spec}` });
    const reviewSeen: DelegationRequest[] = [];
    const reviewOverrides = baseOverrides({ task: reviewerTask, cwd: f.worktree.worktreePath, delegate: async (_events, _api, request) => {
      reviewSeen.push(request);
      return completedReceipt(request, { taskId, baseline, commitSha: reviewedCommit, verdict: "fail", issues: [{ severity: "major", file: "file.txt", line: 1, desc: "still broken" }], summary: "fail again" });
    } });
    reviewOverrides.id = () => "manual-repair-review";
    const reviewResult = await cmdPaneReview(ctx(f.worktree.worktreePath).value, taskId, reviewOverrides.events!, reviewOverrides);
    assert.equal(reviewResult.status, "review-failed", reviewResult.error); assert.equal(reviewSeen.length, 1);
    assert.match(reviewSeen[0].task, /previousReviewAuditCommit:/); assert.match(reviewSeen[0].task, new RegExp(prior.commitSha));
    assert.match(reviewSeen[0].task, new RegExp(`baseline: ${baseline}`));
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("/wf next validates, claims once, sends one structured foreground dev request and integrates before reviewer-ready", async () => {
  const f = fixture();
  try {
    const taskId = `${f.epicId}.1`;
    const task = issue({ id: taskId, status: "open", assignee: "pi-workflow.dev", notes: `规格文件:${f.spec}` });
    fs.mkdirSync(path.join(f.worktree.worktreePath, ".pi-subagents", "project-panes"), { recursive: true });
    fs.writeFileSync(path.join(f.worktree.worktreePath, ".pi-subagents", "project-panes", "herdr.json"), "{}\n");
    const calls: Record<string, number> = {};
    const comments: string[] = [];
    const seen: DelegationRequest[] = [];
    const overrides = baseOverrides({
      task, cwd: f.worktree.worktreePath, calls, comments,
      delegate: async (_events, _api, request) => {
        seen.push(request);
        return completedReceipt(request, {
          mode: "v2-pane-no-commit", taskId, baselineSha: git(f.worktree.worktreePath, "rev-parse", "HEAD"),
          workingTreeHead: git(f.worktree.worktreePath, "rev-parse", "HEAD"), filesChanged: ["file.txt"], verifyPassed: true,
          verifyCommand: "npm test", verifyOutput: "pass", commitSha: null, residualRisks: [],
        });
      },
    });
    const ui = ctx(f.worktree.worktreePath);
    const result = await cmdPaneNext(ui.value, taskId, overrides.events!, overrides);
    assert.equal(result.ok, true);
    assert.equal(result.status, "completed");
    assert.equal(calls.claim, 1);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].agent, "pi-workflow.dev");
    assert.equal(seen[0].context, "fresh");
    assert.equal(seen[0].cwd, f.worktree.worktreePath);
    assert.equal(seen[0].result.kind, "structured");
    assert.match(seen[0].task, /PI_WORKFLOW_V2_PANE_TASK_NO_COMMIT_V1/);
    const state = readPaneRunState(resolveCurrentEpicPane(f.worktree.worktreePath));
    assert.equal(state?.status, "completed");
    assert.equal(state?.childRunId, "child-1");
    assert.ok(fs.existsSync(path.join(state!.artifactDir, "request.json")));
    assert.ok(fs.existsSync(path.join(state!.artifactDir, "response.json")));
    assert.ok(fs.existsSync(path.join(state!.artifactDir, "usage.json")));
    assert.match(comments[0], /wf integration commit=/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("/wf next fails closed before claim/delegation for wrong assignee, not-ready, dirty pane, or duplicate active run", async () => {
  const scenarios = ["assignee", "ready", "dirty", "active"] as const;
  for (const scenario of scenarios) {
    const f = fixture(`epic-${scenario}`);
    try {
      const taskId = `${f.epicId}.1`;
      const task = issue({ id: taskId, status: "open", assignee: scenario === "assignee" ? "scout" : "pi-workflow.dev", notes: `规格文件:${f.spec}` });
      const calls: Record<string, number> = {};
      if (scenario === "dirty") fs.writeFileSync(path.join(f.worktree.worktreePath, "dirty.txt"), "dirty\n");
      if (scenario === "active") {
        const context = resolveCurrentEpicPane(f.worktree.worktreePath);
        const active = createPaneRunState(context, {
          runId: "active-run", taskId, kind: "dev", agent: "pi-workflow.dev", baseCommit: git(f.worktree.worktreePath, "rev-parse", "HEAD"),
          artifactDir: path.join(context.runsRoot, "active-run"),
        });
        writePaneRunState(context, active);
      }
      const overrides = baseOverrides({
        task, cwd: f.worktree.worktreePath, calls, ready: scenario === "ready" ? [] : [task],
        delegate: async () => { calls.delegate = (calls.delegate ?? 0) + 1; throw new Error("must not delegate"); },
      });
      const result = await cmdPaneNext(ctx(f.worktree.worktreePath).value, taskId, overrides.events!, overrides);
      assert.equal(result.ok, false, scenario);
      assert.equal(calls.claim ?? 0, 0, scenario);
      assert.equal(calls.delegate ?? 0, 0, scenario);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test("/wf next persists interrupted terminal receipts as recoverable partial-cleanup without retry", async () => {
  const f = fixture("epic-interrupted");
  try {
    const taskId = `${f.epicId}.1`;
    const task = issue({ id: taskId, status: "open", assignee: "pi-workflow.dev", notes: `规格文件:${f.spec}` });
    let launches = 0;
    const overrides = baseOverrides({
      task, cwd: f.worktree.worktreePath,
      delegate: async (_events, _api, request) => {
        launches += 1;
        fs.writeFileSync(path.join(f.worktree.worktreePath, "partial-from-interrupted-dev.txt"), "preserve me\n");
        return {
          started: { requestId: request.requestId, ownerRunId: request.ownerRunId, nodeId: request.nodeId }, updates: [],
          response: { requestId: request.requestId, ownerRunId: request.ownerRunId, nodeId: request.nodeId, status: "interrupted", runId: "child-interrupted", error: "human interrupt" },
        };
      },
    });
    const result = await cmdPaneNext(ctx(f.worktree.worktreePath).value, taskId, overrides.events!, overrides);
    assert.equal(result.ok, false);
    assert.equal(launches, 1);
    const state = readPaneRunState(resolveCurrentEpicPane(f.worktree.worktreePath));
    assert.equal(state?.status, "partial-cleanup");
    assert.equal(state?.childRunId, "child-interrupted");
    assert.ok(fs.existsSync(path.join(state!.artifactDir, "response.json")));
    assert.equal(fs.readFileSync(path.join(f.worktree.worktreePath, "partial-from-interrupted-dev.txt"), "utf8"), "preserve me\n");
    assert.match(state?.error ?? "", /status=interrupted/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("/wf next cannot reserve a run while pane close owns the lifecycle lease", async () => {
  const f = fixture("epic-lifecycle-contention");
  try {
    const taskId = `${f.epicId}.1`;
    const task = issue({ id: taskId, status: "open", assignee: "pi-workflow.dev", notes: `规格文件:${f.spec}` });
    const calls: Record<string, number> = {};
    const context = resolveCurrentEpicPane(f.worktree.worktreePath);
    let release!: () => void;
    const held = withPaneLifecycleLease(context, () => new Promise<void>((resolve) => { release = resolve; }));
    const leasePath = path.join(context.runtimeRoot, "lifecycle.lock");
    while (!fs.existsSync(leasePath)) await new Promise((resolve) => setTimeout(resolve, 5));
    const overrides = baseOverrides({
      task, cwd: f.worktree.worktreePath, calls,
      delegate: async () => { calls.delegate = (calls.delegate ?? 0) + 1; throw new Error("must not launch"); },
    });
    const result = await cmdPaneNext(ctx(f.worktree.worktreePath).value, taskId, overrides.events!, overrides);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /lifecycle is already reserved/);
    assert.equal(calls.claim ?? 0, 0);
    assert.equal(calls.delegate ?? 0, 0);
    assert.equal(fs.existsSync(leasePath), true);
    release();
    await held;
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("/wf next revalidates pane ownership inside lifecycle lease when close wins", async () => {
  const f = fixture("epic-close-wins");
  try {
    const taskId = `${f.epicId}.1`;
    const task = issue({ id: taskId, status: "open", assignee: "pi-workflow.dev", notes: `规格文件:${f.spec}` });
    const calls: Record<string, number> = {};
    let closeWon = false;
    const closedApi = paneApi(f.worktree.worktreePath);
    closedApi.getProjectPaneStatus = async () => ({ ok: true, data: {
      apiVersion: 1, projectRoot: f.worktree.worktreePath, bindingPath: path.join(f.worktree.worktreePath, ".binding"),
      trust: "human-verification-required", state: "absent", ownership: "unknown", safeToClose: false,
    } });
    const overrides = baseOverrides({
      task, cwd: f.worktree.worktreePath, calls,
      delegate: async () => { calls.delegate = (calls.delegate ?? 0) + 1; throw new Error("must not launch"); },
    });
    overrides.lifecycleLease = async <T>(_context: any, fn: () => Promise<T> | T): Promise<T> => { closeWon = true; return await fn(); };
    overrides.loadPaneApi = async () => closedApi;
    const result = await cmdPaneNext(ctx(f.worktree.worktreePath).value, taskId, overrides.events!, overrides);
    assert.equal(closeWon, true);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /verified owned open epic pane/);
    assert.equal(calls.claim ?? 0, 0);
    assert.equal(calls.delegate ?? 0, 0);
    assert.equal(readPaneRunState(resolveCurrentEpicPane(f.worktree.worktreePath)), undefined);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

function prepareIntegrated(f: ReturnType<typeof fixture>, taskId: string) {
  const worktree = f.worktree.worktreePath;
  const context = resolveCurrentEpicPane(worktree);
  const baseCommit = git(worktree, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(worktree, "file.txt"), "integrated\n");
  git(worktree, "add", "file.txt");
  git(worktree, "commit", "-m", "integrated task");
  const commitSha = git(worktree, "rev-parse", "HEAD");
  const artifactDir = path.join(context.runsRoot, "dev-run");
  fs.mkdirSync(artifactDir, { recursive: true });
  const patchPath = path.join(artifactDir, "task.patch");
  fs.writeFileSync(patchPath, "patch\n");
  const patchSha256 = createHash("sha256").update(fs.readFileSync(patchPath)).digest("hex");
  const devResultPath = path.join(artifactDir, "result.json");
  fs.writeFileSync(devResultPath, JSON.stringify({ taskId }));
  const devResultSha256 = createHash("sha256").update(fs.readFileSync(devResultPath)).digest("hex");
  const manifest = {
    schemaVersion: 1, epicId: f.epicId, taskId, devRunId: "dev-run", baseCommit, commitSha, patchPath,
    patchSha256, files: ["file.txt"], integratedAt: "2026-01-01T00:00:00Z",
    commitMessage: `wf task ${taskId} (run=dev-run)`, devResultPath, devResultSha256,
  };
  fs.writeFileSync(path.join(artifactDir, "integration.json"), JSON.stringify(manifest, null, 2));
  let state = createPaneRunState(context, { runId: "dev-run", taskId, kind: "dev", agent: "pi-workflow.dev", baseCommit, artifactDir, taskReviewBaseline: baseCommit });
  writePaneRunState(context, state);
  state = updatePaneRunState(context, state, {
    status: "completed", commitSha, patchPath,
    integrationManifestSha256: createHash("sha256").update(fs.readFileSync(path.join(artifactDir, "integration.json"))).digest("hex"),
  });
  return { context, baseCommit, commitSha, patchPath };
}

test("/wf review binds latest integration manifest, launches one reviewer and closes only on pass", async () => {
  const f = fixture("epic-review-pass");
  try {
    const taskId = `${f.epicId}.1`;
    const integrated = prepareIntegrated(f, taskId);
    const task = issue({ id: taskId, status: "open", assignee: "pi-workflow.reviewer", notes: `规格文件:${f.spec}` });
    const calls: Record<string, number> = {};
    const closes: string[] = [];
    const seen: DelegationRequest[] = [];
    const overrides = baseOverrides({
      task, cwd: f.worktree.worktreePath, calls, closes,
      delegate: async (_events, _api, request) => {
        seen.push(request);
        return completedReceipt(request, { taskId, baseline: integrated.baseCommit, commitSha: integrated.commitSha, verdict: "pass", issues: [], summary: "ok" }, "review-child");
      },
    });
    const result = await cmdPaneReview(ctx(f.worktree.worktreePath).value, taskId, overrides.events!, overrides);
    assert.equal(result.ok, true);
    assert.equal(calls.close, 1);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].agent, "pi-workflow.reviewer");
    assert.match(seen[0].task, /PI_WORKFLOW_V2_PANE_REVIEW_STRUCTURED_V1/);
    assert.match(seen[0].task, /only untracked \.pi-subagents\/\*\* as controller-owned runtime metadata and the sole permitted status exception/);
    assert.match(seen[0].task, /Do not call contact_supervisor, intercom, or any detach\/clarification path/);
    assert.match(seen[0].task, new RegExp(integrated.commitSha));
    const state = readPaneRunState(integrated.context);
    assert.equal(state?.kind, "review");
    assert.equal(state?.status, "completed");
    assert.equal(state?.commitSha, integrated.commitSha);
    assert.match(closes[0], new RegExp(integrated.commitSha));
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("structured reviewer system contract exempts only controller metadata and forbids detach", () => {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, "../.pi/agents/reviewer.md"), "utf8");
  assert.match(source, /仅未跟踪的 `\.pi-subagents\/\*\*` 是 controller-owned 运行元数据,允许作为唯一的 status 例外/);
  assert.match(source, /structured review 不得调用 `contact_supervisor`、intercom 或其他 detach\/澄清路径/);
});

test("/wf review fail records review-failed and reassigns dev without automatic delegation", async () => {
  const f = fixture("epic-review-fail");
  try {
    const taskId = `${f.epicId}.1`;
    const integrated = prepareIntegrated(f, taskId);
    const task = issue({ id: taskId, status: "open", assignee: "pi-workflow.reviewer", notes: `规格文件:${f.spec}` });
    const calls: Record<string, number> = {};
    const updates: bd.UpdateOpts[] = [];
    const overrides = baseOverrides({
      task, cwd: f.worktree.worktreePath, calls, updates,
      delegate: async (_events, _api, request) => completedReceipt(request, {
        taskId, baseline: integrated.baseCommit, commitSha: integrated.commitSha, verdict: "fail",
        issues: [{ severity: "blocker", file: "file.txt", line: 1, desc: "wrong" }], summary: "fail",
      }, "review-child"),
    });
    const result = await cmdPaneReview(ctx(f.worktree.worktreePath).value, taskId, overrides.events!, overrides);
    assert.equal(result.ok, false);
    assert.equal(calls.close ?? 0, 0);
    assert.equal(calls.update, 1);
    assert.deepEqual(updates, [{ status: "open", assignee: "pi-workflow.dev" }]);
    assert.equal(readPaneRunState(integrated.context)?.status, "review-failed");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("/wf review rejects reviewer worktree mutation before Beads close", async () => {
  const f = fixture("epic-review-mutation");
  try {
    const taskId = `${f.epicId}.1`;
    const integrated = prepareIntegrated(f, taskId);
    const task = issue({ id: taskId, status: "open", assignee: "pi-workflow.reviewer", notes: `规格文件:${f.spec}` });
    const calls: Record<string, number> = {};
    const overrides = baseOverrides({
      task, cwd: f.worktree.worktreePath, calls,
      delegate: async (_events, _api, request) => {
        fs.writeFileSync(path.join(f.worktree.worktreePath, "reviewer-mutated.txt"), "forbidden\n");
        return completedReceipt(request, { taskId, baseline: integrated.baseCommit, commitSha: integrated.commitSha, verdict: "pass", issues: [], summary: "dishonest" });
      },
    });
    const result = await cmdPaneReview(ctx(f.worktree.worktreePath).value, taskId, overrides.events!, overrides);
    assert.equal(result.ok, false);
    assert.equal(calls.close ?? 0, 0);
    assert.equal(readPaneRunState(integrated.context)?.status, "partial-cleanup");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("/wf review rejects tracked controller metadata mutation before Beads close", async () => {
  const f = fixture("epic-review-controller-mutation");
  try {
    const taskId = `${f.epicId}.1`;
    const integrated = prepareIntegrated(f, taskId);
    const task = issue({ id: taskId, status: "open", assignee: "pi-workflow.reviewer", notes: `规格文件:${f.spec}` });
    const calls: Record<string, number> = {};
    const overrides = baseOverrides({
      task, cwd: f.worktree.worktreePath, calls,
      delegate: async (_events, _api, request) => {
        fs.writeFileSync(path.join(f.worktree.worktreePath, ".pi-subagents", "tracked-sentinel.txt"), "reviewer mutation\n");
        return completedReceipt(request, { taskId, baseline: integrated.baseCommit, commitSha: integrated.commitSha, verdict: "pass", issues: [], summary: "dishonest" });
      },
    });
    const result = await cmdPaneReview(ctx(f.worktree.worktreePath).value, taskId, overrides.events!, overrides);
    assert.equal(result.ok, false);
    assert.equal(calls.close ?? 0, 0);
    assert.equal(readPaneRunState(integrated.context)?.status, "partial-cleanup");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("/wf review keeps a recoverable blocking receipt when Beads close fails", async () => {
  const f = fixture("epic-review-close-fail");
  try {
    const taskId = `${f.epicId}.1`;
    const integrated = prepareIntegrated(f, taskId);
    const task = issue({ id: taskId, status: "open", assignee: "pi-workflow.reviewer", notes: `规格文件:${f.spec}` });
    const overrides = baseOverrides({
      task, cwd: f.worktree.worktreePath,
      delegate: async (_events, _api, request) => completedReceipt(request, { taskId, baseline: integrated.baseCommit, commitSha: integrated.commitSha, verdict: "pass", issues: [], summary: "ok" }),
    });
    overrides.close = () => { throw new Error("bd close unavailable"); };
    const result = await cmdPaneReview(ctx(f.worktree.worktreePath).value, taskId, overrides.events!, overrides);
    assert.equal(result.ok, false);
    const state = readPaneRunState(integrated.context);
    assert.equal(state?.status, "partial-cleanup");
    assert.match(state?.error ?? "", /bd close unavailable/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("manual commands use only public delegation events and no subagent tool/workflowScript/private executor", () => {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, "../extensions/workflow/commands/manual-tasks.ts"), "utf8");
  assert.doesNotMatch(source, /workflowScript|worktree:\s*true|sendUserMessage|src\/runs\/|src\/inspectors\//);
  assert.doesNotMatch(source, /toolName\s*===?\s*["']subagent["']/);
  assert.match(source, /loadDelegationApi/);
  assert.match(source, /delegateForeground/);
});
