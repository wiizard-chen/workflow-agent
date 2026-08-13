import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type * as bd from "../extensions/bd.ts";
import { runToAttention, type ControllerDeps, type FinalStageInput } from "../extensions/workflow/autopilot-controller.ts";
import type { AutopilotContext, AutopilotState } from "../extensions/workflow/autopilot-state.ts";
import { nextAutopilotState, readAutopilotState, validateAutopilotState, validateFinalEvidenceForPublication, writeAutopilotState } from "../extensions/workflow/autopilot-state.ts";
import { clearFinalReviewerCapabilityCeiling, clearOrphanedFinalReviewerCapabilityCeilings, registerFinalReviewerCapabilityCeiling, validateFinalReviewerBasePreflight, finalReviewerBaseProjectionDigest } from "../extensions/workflow/capabilities.ts";
import { DelegationClientError } from "../extensions/workflow/delegation-client.ts";
import { runDeliveryFinalVerification } from "../extensions/workflow/delivery-verification.ts";
import { captureDeliveryRuntimeAuthority, canonicalEvidenceDigest } from "../extensions/workflow/delivery-authority.ts";
import { assertFinalReviewerRuntimeBoundary } from "../extensions/workflow/runtime.ts";
import { parseVerifyCommand, executeVerifyCommands, resolveVerifyPlan, createVerifySandboxProfile } from "../extensions/workflow/verify-command.ts";
import { readPaneVerifyConfigSnapshot, withPaneConfigLease, writePaneVerifyCommand } from "../extensions/workflow/pane-config.ts";
import { ensureEpicWorktree } from "../extensions/workflow/epic-worktrees.ts";
import { resolveCurrentEpicPane, withPaneLifecycleLease } from "../extensions/workflow/pane-execution.ts";
import { inspectPaneTaskRun } from "../extensions/workflow/pane-task-primitives.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function sha(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function issue(id: string, status: bd.IssueStatus = "closed"): bd.BdIssue {
  return { id, title: id, status, priority: 1, issue_type: "task", owner: null, assignee: "pi-workflow.reviewer", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
}
function gitResult(cwd: string, args: string[], maxBuffer = 20 * 1024 * 1024) {
  const result = execFileSync("git", ["-C", cwd, ...args], { encoding: null, maxBuffer });
  return { status: 0, stdout: result, stderr: Buffer.alloc(0) };
}

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-delivery-final-")));
  const repo = path.join(root, "repo"); fs.mkdirSync(repo);
  git(repo, "init", "-b", "main"); git(repo, "config", "user.name", "WF Test"); git(repo, "config", "user.email", "wf@example.invalid");
  const prdPath = path.join(repo, ".workflow", "req", "prd.md"); fs.mkdirSync(path.dirname(prdPath), { recursive: true });
  const prd = "# Product\n\n## Acceptance Criteria\n- delivery evidence is bound\n- final review covers every criterion\n";
  fs.writeFileSync(prdPath, prd);
  const splitPath = path.join(repo, ".workflow", "req", "results", "split.json"); fs.mkdirSync(path.dirname(splitPath), { recursive: true });
  const tasks = [{ id: "epic-final.1", logicalId: "01", title: "delivery", depends_on: [], parallel_safe: false }];
  fs.writeFileSync(splitPath, `${JSON.stringify({ status: "complete", prdPath, prdSha256: sha(prd), created: tasks }, null, 2)}\n`);
  fs.writeFileSync(path.join(repo, "README.md"), "baseline\n"); git(repo, "add", "."); git(repo, "commit", "-m", "baseline");
  const baseline = git(repo, "rev-parse", "HEAD");
  const layout = ensureEpicWorktree(repo, "epic-final"); const pane = resolveCurrentEpicPane(layout.worktreePath);
  fs.writeFileSync(path.join(pane.worktreePath, "delivery.txt"), "implemented\n"); git(pane.worktreePath, "add", "delivery.txt"); git(pane.worktreePath, "commit", "-m", "implementation");
  fs.writeFileSync(path.join(pane.worktreePath, "delivery.test.js"), "const test=require('node:test'); test('delivery gate',()=>{});\n"); git(pane.worktreePath, "add", "delivery.test.js"); git(pane.worktreePath, "commit", "-m", "test gate");
  const epicHead = git(pane.worktreePath, "rev-parse", "HEAD");
  const bindingFile = path.join(pane.worktreePath, ".pi-subagents", "project-panes", "herdr.json"); fs.mkdirSync(path.dirname(bindingFile), { recursive: true });
  fs.writeFileSync(bindingFile, `${JSON.stringify({ schemaVersion: 1, kind: "herdr-project-pane", projectRoot: pane.worktreePath, paneId: "p1", openedAt: "2026-01-01T00:00:00.000Z", command: "pi" })}\n`);
  const runtime = pane.runtimeRoot; fs.mkdirSync(runtime, { recursive: true });
  const manifestPath = path.join(runtime, "delivery.json");
  const manifest = {
    schemaVersion: 1, status: "complete", repositoryRoot: repo, epicId: pane.epicId, branch: pane.branch,
    worktreePath: pane.worktreePath, runtimeRoot: runtime, manifestPath, prdPath, prdSha256: sha(prd),
    splitManifestPath: splitPath, splitSha256: sha(fs.readFileSync(splitPath)), tasks, baselineHead: baseline,
    assignment: { assignedTaskIds: tasks.map((task) => task.id), pendingTaskIds: [] },
    startedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:01.000Z", completedAt: "2026-01-01T00:00:01.000Z",
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`); const manifestSha = sha(fs.readFileSync(manifestPath));
  const bindingPath = path.join(runtime, "delivery-binding.json");
  fs.writeFileSync(bindingPath, `${JSON.stringify({ schemaVersion: 1, manifestSha256: manifestSha, repositoryRoot: repo, epicId: pane.epicId, branch: pane.branch, worktreePath: pane.worktreePath, baselineHead: baseline, createdAt: "2026-01-01T00:00:02.000Z" }, null, 2)}\n`);
  const context: AutopilotContext = { repositoryRoot: repo, epicId: pane.epicId, branch: pane.branch, worktreeBase: pane.worktreeBase, worktreePath: pane.worktreePath, runtimeRoot: runtime, statePath: path.join(runtime, "autopilot.json"), lockPath: path.join(runtime, "autopilot.lock") };
  let state: AutopilotState = {

    schemaVersion: 1, revision: 7, ownerToken: randomUUID(), phase: "running", repositoryRoot: repo, epicId: pane.epicId, branch: pane.branch,
    worktreePath: pane.worktreePath, prdPath, prdSha256: sha(prd), planningBaseline: baseline,
    deliveryManifestPath: manifestPath, deliveryManifestSha256: manifestSha, deliveryBindingSha256: sha(fs.readFileSync(bindingPath)),
    attempt: { runToAttentionId: "controller-final", controllerAttempt: 1, devAttempt: 1, reviewAttempt: 1, repairCount: 0, transientRetryCount: 0 },
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:03.000Z",
  };
  const input: FinalStageInput = { schemaVersion: 1, initialStateRevision: state.revision, stateRevision: state.revision,
    initialTransientRetryCount: state.attempt!.transientRetryCount, transientRetryCount: state.attempt!.transientRetryCount,
    controllerAttemptId: state.attempt!.runToAttentionId, epicId: state.epicId,
    deliveryManifestSha256: manifestSha, deliveryBindingSha256: state.deliveryBindingSha256!, prdSha256: state.prdSha256, mainHead: baseline, worktreeHead: epicHead };
  writePaneVerifyCommand(pane, "node --test delivery.test.js");
  let ids = 0; let reviewCalls = 0; let children = [issue(tasks[0].id)]; let command: string | undefined = "node --test delivery.test.js";
  let paneStatusCalls = 0; let inspectCalls = 0;
  const sessionId = `final-review-session-${randomUUID()}`;
  const ceilingCtx = { sessionManager: { getSessionId: () => sessionId } };
  const deps: any = {
    children: () => children.map((item) => ({ ...item })), dependencyEdges: () => [], readAutopilot: () => state,
    paneStatus: async () => { paneStatusCalls++; return { ok: true, data: { apiVersion: 1, trust: "human-verification-required", safeToClose: false,
      state: "open", ownership: "verified", projectRoot: pane.worktreePath, bindingPath: bindingFile,
      binding: { schemaVersion: 1, kind: "herdr-project-pane", paneId: "p1", projectRoot: pane.worktreePath, openedAt: "2026-01-01T00:00:00.000Z", command: "pi" },
      runtime: { paneId: "p1", agent: "pi", agentStatus: "idle", cwd: pane.worktreePath, foregroundCwd: pane.worktreePath, focused: true, terminalTitle: "pane" } } }; },
    inspectRun: () => { inspectCalls++; return { paneStatus: "absent", statePath: pane.statePath }; }, verifyConfig: () => command ? readPaneVerifyConfigSnapshot(pane) : undefined,
    git: (cwd: string, args: string[], options?: { maxBuffer?: number }) => gitResult(cwd, args, options?.maxBuffer),
    execute: async (_cwd: string, commands: any[], reviewedHead: string) => { const plan = resolveVerifyPlan(pane.worktreePath, commands, reviewedHead); return { status: 0, stdout: Buffer.from("verify ok\n"), stderr: Buffer.alloc(0), plan, identityBefore: plan, identityAfter: plan,
      environment: { path: "safe", home: path.join(runtime, "home"), tmp: path.join(runtime, "tmp"), npmCache: path.join(runtime, "cache"), registry: "http://127.0.0.1:9/", keys: [] },
      termination: { pid: 123, pgid: 123, descendantPids: [], descendantPgids: [], signals: [{ signal: "SIGTERM", targetPgid: 123, attempted: true, delivered: false }, { signal: "SIGKILL", targetPgid: 123, attempted: true, delivered: false }], groupGone: true, timedOut: false }, cleanupErrors: [] }; },
    loadDelegationApi: async () => ({}), roleConfig: () => ({ model: "provider/final", effort: "high" }), assertReviewerBoundary: () => {},
    capabilityContext: () => ceilingCtx, registerCeiling: () => {}, clearCeiling: () => 0,
    validatePreflight: async (request: any) => { const schema = request.result.schema; const projection = { runId: request.requestId, agent: { source: "project", filePath: path.resolve(new URL("../.pi/agents/final-reviewer.md", import.meta.url).pathname) }, context: "fresh", model: "provider/final", thinking: "high", roots: { cwd: pane.worktreePath, outputPath: null }, effectiveTools: ["find", "grep", "ls", "read", "structured_output"], internalTools: ["structured_output"], configuredExtensions: [], runtimeExtensions: ["/pinned/runtime.ts"], toolExtensionPaths: [], effectiveMcpTools: [], disableAmbientExtensions: true, capabilityAudit: { effectiveTools: ["find", "grep", "ls", "read", "structured_output"], extensionsDenied: true }, capabilityCeiling: { allowedTools: ["find", "grep", "ls", "read"], allowedAgents: ["pi-workflow.final-reviewer"], denyExtensions: true, sources: ["pi-workflow-final-reviewer"] }, outputSchema: schema, mission: false }; return { ok: true, baseLaunchContractDigest: "b".repeat(64), basePreflightProjection: projection, basePreflightProjectionDigest: finalReviewerBaseProjectionDigest(projection as any) }; },
    reserveTransientRetry: (current: FinalStageInput) => { state = nextAutopilotState(state, { attempt: { ...state.attempt!, transientRetryCount: state.attempt!.transientRetryCount + 1 } }); return { ...current, stateRevision: state.revision, transientRetryCount: state.attempt!.transientRetryCount }; },
    id: () => `run-${++ids}`, now: () => `2026-01-01T00:00:${String(ids).padStart(2, "0")}.000Z`,
    delegate: async (_events: unknown, _api: unknown, request: any) => {
      reviewCalls++;
      assert.equal(request.artifacts, false);
      assert.equal(request.mission, false);
      return { started: { requestId: request.requestId, ownerRunId: request.ownerRunId, nodeId: request.nodeId }, updates: [], response: {
        requestId: request.requestId, ownerRunId: request.ownerRunId, nodeId: request.nodeId, status: "completed", runId: `child-${reviewCalls}`,
        agent: "pi-workflow.final-reviewer", model: "provider/final:high", thinking: "high", launchContractDigest: "b".repeat(64),
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1, toolCalls: 3, durationMs: 1 },
        result: { kind: "structured", value: { runId: "run-1", verdict: "pass", acceptanceChecks: [
          { criterion: "delivery evidence is bound", status: "pass", evidence: "verify envelope" },
          { criterion: "final review covers every criterion", status: "pass", evidence: "coverage" },
        ], issues: [], summary: "pass" } },
      } };
    },
  };
  return { root, repo, pane, context, state, input, deps, baseline, epicHead, sessionId, get paneStatusCalls() { return paneStatusCalls; }, get inspectCalls() { return inspectCalls; }, get command() { return command; }, set command(value) { command = value; }, get children() { return children; }, set children(value) { children = value; }, get reviewCalls() { return reviewCalls; } };
}
function executionResult(f: ReturnType<typeof fixture>, status = 0, stdout = Buffer.alloc(0), stderr = Buffer.alloc(0)) {
  const commands = parseVerifyCommand(f.command ?? "node --test delivery.test.js"); const plan = resolveVerifyPlan(f.pane.worktreePath, commands);
  return { status, stdout, stderr, plan, identityBefore: plan, identityAfter: plan, environment: { path: "safe", home: path.join(f.context.runtimeRoot, "home"), tmp: path.join(f.context.runtimeRoot, "tmp"), npmCache: path.join(f.context.runtimeRoot, "cache"), registry: "http://127.0.0.1:9/", keys: [] },
    termination: { pid: 123, pgid: 123, descendantPids: [], descendantPgids: [], signals: [{ signal: "SIGTERM", targetPgid: 123, attempted: true, delivered: false }, { signal: "SIGKILL", targetPgid: 123, attempted: true, delivered: false }], groupGone: true, timedOut: false }, cleanupErrors: [] };
}
function cleanup(f: ReturnType<typeof fixture>): void { fs.rmSync(f.root, { recursive: true, force: true }); fs.rmSync(f.pane.worktreeBase, { recursive: true, force: true }); }
const events = { emit() {}, on() { return () => {}; } };

test("production final verification defaults inspect canonical active.json with active.lock", async () => {
  const f = fixture();
  try {
    const artifactDir = path.join(f.pane.runsRoot, "review-default-inspection");
    fs.mkdirSync(artifactDir, { recursive: true });
    fs.writeFileSync(f.pane.statePath, `${JSON.stringify({
      schemaVersion: 1, revision: 1, ownerToken: randomUUID(), epicId: f.context.epicId,
      runId: "review-default-inspection", taskId: "epic-final.1", kind: "review", agent: "pi-workflow.reviewer",
      status: "completed", worktreePath: f.context.worktreePath, repositoryRoot: f.context.repositoryRoot,
      baseCommit: f.baseline, artifactDir, startedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:01.000Z",
      controllerAttemptId: f.state.attempt!.runToAttentionId, childRunId: "child-default-inspection", commitSha: f.epicHead,
    }, null, 2)}\n`);
    const observed = inspectPaneTaskRun(f.pane);
    assert.equal(observed.paneStatus, "completed", observed.error);
    const productionDeps = { ...f.deps };
    delete productionDeps.inspectRun;
    delete productionDeps.verifyConfig;
    const result = await runDeliveryFinalVerification(f.context, f.state, f.input, events, productionDeps);
    assert.notEqual(result.kind, "awaiting-human", result.reason);
  } finally { cleanup(f); }
});

async function exerciseProductionControllerFinalStage(retryFailures: 0 | 1 | 2 | 3): Promise<void> {
  const f = fixture(); const commands: string[] = []; const eventsSeen: string[] = [];
  try {
    const initialDisk = { ...f.state, revision: 1, phase: "prepared-awaiting-go" as const, attempt: undefined, updatedAt: "2026-01-01T00:00:04.000Z" };
    fs.writeFileSync(f.context.statePath, `${JSON.stringify(initialDisk, null, 2)}\n`);
    const authority = { inspectDeliveryIdentity: (state: AutopilotState) => ({ status: "passed", manifestSchemaVersion: 1, bindingSchemaVersion: 1, manifestStatus: "complete", graphStatus: "passed", worktreeHead: git(f.pane.worktreePath, "rev-parse", "HEAD"), worktreeHeadRelation: state.phase === "prepared-awaiting-go" ? "exact-baseline" : "descendant", manifestSha256: state.deliveryManifestSha256!, bindingSha256: state.deliveryBindingSha256!, bindingManifestSha256: state.deliveryManifestSha256!, repositoryRoot: state.repositoryRoot, epicId: state.epicId, branch: state.branch, worktreePath: state.worktreePath, prdPath: state.prdPath, prdSha256: state.prdSha256, planningBaseline: state.planningBaseline, graphInspection: { manifest: { status: "complete" } } } as any) };
    const successfulDelegate = f.deps.delegate; let delegateCalls = 0;
    f.deps.delegate = async (...args: any[]) => {
      delegateCalls++;
      if (delegateCalls <= retryFailures) throw new DelegationClientError("REQUEST_EMIT_FAILED", "provider unavailable", { requestEmitted: false, updates: [] });
      return successfulDelegate(...args);
    };
    const controllerDeps: Partial<ControllerDeps> = {
      resolvePane: () => f.pane, resolveAutopilot: () => f.context,
      readAutopilot: () => readAutopilotState(f.context, authority), writeAutopilot: (_context, state) => writeAutopilotState(f.context, state, authority),
      children: () => f.children.map((item) => ({ ...item })), show: () => ({ ...f.children[0] }), readyTasks: () => [], dependencyEdges: () => [],
      paneStatus: f.deps.paneStatus, inspectRun: f.deps.inspectRun,
      git: (command, args, cwd) => { commands.push(`${command} ${args.join(" ")}`); try { return { status: 0, stdout: `${git(cwd, ...args)}\n`, stderr: "" }; } catch (error) { return { status: 1, stdout: "", stderr: String(error) }; } },
      capabilityContext: f.deps.capabilityContext, id: () => `controller-${randomUUID()}`, now: () => new Date().toISOString(),
      withControllerLease: async (_context, fn) => fn(), withPaneLifecycleLease: (_context, fn) => Promise.resolve(withPaneLifecycleLease(f.pane, fn)), withPaneConfigLease: (_context, fn) => Promise.resolve(withPaneConfigLease(f.pane, fn)),
      comment: () => { eventsSeen.push("bd-comment"); }, latestComment: () => "",
      deliveryFinalDeps: { ...f.deps, readAutopilot: () => readAutopilotState(f.context, authority), execute: (cwd, verifyCommands, reviewedHead, runtimeRoot) => executeVerifyCommands(cwd, verifyCommands, reviewedHead, 2 * 1024 * 1024, runtimeRoot) },
    };
    const mainBefore = git(f.repo, "rev-parse", "HEAD"); const epicBefore = git(f.pane.worktreePath, "rev-parse", "HEAD");
    const result = await runToAttention(f.pane.worktreePath, events, controllerDeps);
    const finalState = readAutopilotState(f.context, authority)!;
    if (retryFailures <= 2) {
      assert.equal(result.ok, true, result.summary); assert.equal(result.phase, "complete-awaiting-close");
      assert.equal(finalState.phase, "complete-awaiting-close"); assert.equal(finalState.attempt?.transientRetryCount, retryFailures);
      assert.ok(finalState.finalEvidence?.verify?.path && finalState.finalEvidence.review?.path);
      const verify = JSON.parse(fs.readFileSync(finalState.finalEvidence.verify.path, "utf8"));
      const review = JSON.parse(fs.readFileSync(finalState.finalEvidence.review.path, "utf8"));
      assert.equal(verify.initialTransientRetryCount, 0); assert.equal(review.transientRetryCount, retryFailures);
      assert.equal(review.stateRevision, verify.stateRevision + retryFailures);
      assert.equal(finalState.revision, review.stateRevision + 1);
      assert.equal(validateAutopilotState(finalState, f.context).phase, "complete-awaiting-close");
      assert.equal(delegateCalls, retryFailures + 1);
    } else {
      assert.equal(result.phase, "awaiting-human"); assert.equal(finalState.phase, "awaiting-human");
      assert.equal(finalState.attempt?.transientRetryCount, 2); assert.equal(finalState.finalEvidence, undefined);
      assert.match(finalState.attention?.reason ?? "", /retry-budget-exhausted/); assert.equal(delegateCalls, 3);
    }
    assert.equal(git(f.repo, "rev-parse", "HEAD"), mainBefore); assert.equal(git(f.pane.worktreePath, "rev-parse", "HEAD"), epicBefore);
    assert.equal((await f.deps.paneStatus()).data.state, "open"); assert.equal(eventsSeen.includes("bd-comment"), false);
    assert.equal(commands.some((item) => /\b(close|merge|push|release)\b/.test(item)), false);
  } finally { cleanup(f); }
}

test("production runToAttention publishes real final evidence after one transient final-review retry", async () => {
  await exerciseProductionControllerFinalStage(1);
});

test("production runToAttention publishes real final evidence after two transient final-review retries", async () => {
  await exerciseProductionControllerFinalStage(2);
});

test("production runToAttention leaves exhausted final-review retries in attention", async () => {
  await exerciseProductionControllerFinalStage(3);
});

test("verify execution resolves trusted binaries, ignores poisoned PATH/HOME, and rejects selective node tests", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-verify-exec-")));
  try {
    fs.mkdirSync(path.join(root, "node_modules", ".bin"), { recursive: true });
    git(root, "init", "-b", "main"); git(root, "config", "user.name", "WF Test"); git(root, "config", "user.email", "wf@example.invalid");
    const poison = path.join(root, "poison"); fs.mkdirSync(poison); fs.writeFileSync(path.join(poison, "node"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const testFile = path.join(root, "selective.test.js");
    fs.writeFileSync(testFile, "const test=require('node:test'),a=require('node:assert'); test.only('focused pass',()=>a.equal(1,1)); test('ordinary failure',()=>a.equal(1,2));\n");
    git(root, "add", "selective.test.js"); git(root, "commit", "-m", "selective gate");
    const reviewedHead = git(root, "rev-parse", "HEAD");
    const beforePath = process.env.PATH; const beforeHome = process.env.HOME; process.env.PATH = poison; process.env.HOME = path.join(root, "poison-home");
    try {
      const commands = parseVerifyCommand("node --test selective.test.js");
      await assert.rejects(executeVerifyCommands(root, commands, reviewedHead, 1024 * 1024, root), /focus\/static-skip/);
      assert.equal(fs.existsSync(path.join(root, "poison-home")), false); assert.equal(fs.readdirSync(root).some((name) => name.startsWith(".verify-env-")), false);
      assert.throws(() => parseVerifyCommand("node --test --test-only selective.test.js"));
    } finally { if (beforePath === undefined) delete process.env.PATH; else process.env.PATH = beforePath; if (beforeHome === undefined) delete process.env.HOME; else process.env.HOME = beforeHome; }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("verify statically rejects process creation and detached/native escape APIs before launch", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-verify-descendants-")));
  try {
    git(root, "init", "-b", "main"); git(root, "config", "user.name", "WF Test"); git(root, "config", "user.email", "wf@example.invalid");
    fs.writeFileSync(path.join(root, "descendant.test.js"), "const test=require('node:test'),{spawn}=require('node:child_process'); test('escape',()=>spawn('/tmp/native-setsid-helper',[],{detached:true}));\n");
    git(root, "add", "descendant.test.js"); git(root, "commit", "-m", "descendant gate");
    await assert.rejects(executeVerifyCommands(root, parseVerifyCommand("node --test descendant.test.js"), git(root, "rev-parse", "HEAD"), 1024 * 1024, root, 5_000), /dangerous Node API/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("verify sandbox denies signalling an unrelated host process and leaves it alive", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-signal-probe-")));
  fs.writeFileSync(path.join(root, "gate.test.js"), "const test=require('node:test'); test('gate',()=>{});\n");
  git(root, "init", "-b", "main"); git(root, "config", "user.name", "WF Test"); git(root, "config", "user.email", "wf@example.invalid"); git(root, "add", "gate.test.js"); git(root, "commit", "-m", "gate");
  const child = spawn("/bin/sleep", ["30"]);
  try {
    const plan = resolveVerifyPlan(root, parseVerifyCommand("node --test gate.test.js")); const profilePath = path.join(root, "signal.sb"); fs.writeFileSync(profilePath, createVerifySandboxProfile(plan, root));
    const probe = execFileSync("/usr/bin/sandbox-exec", ["-f", profilePath, plan.commands[0].executable.path, "-e", `try{process.kill(${child.pid},'SIGTERM');process.exit(9)}catch(e){if(e.code!=='EPERM')throw e}`], { encoding: "utf8" });
    assert.equal(probe, ""); assert.equal(child.exitCode, null); process.kill(child.pid!, 0);
    const readProbe = spawnSync("/usr/bin/sandbox-exec", ["-f", profilePath, plan.commands[0].executable.path, "-e", "require('node:fs').readFileSync('/etc/hosts');"], { encoding: "utf8" });
    assert.notEqual(readProbe.status, 0); assert.match(readProbe.stderr, /EPERM|operation not permitted/i);
  } finally { child.kill("SIGKILL"); fs.rmSync(root, { recursive: true, force: true }); }
});

test("verify module closure rejects dangerous APIs, absolute/external modules, dynamic loading, and fs reads", () => {
  const cases: Array<[string, string]> = [
    ["const t=require('node:test');require('/tmp/evil.js');t('x',()=>{})", "bare/absolute"],
    ["const t=require('node:test');require('left-pad');t('x',()=>{})", "bare/absolute"],
    ["const t=require('node:test');require('node:fs');t('x',()=>{})", "dangerous Node API"],
    ["const t=require('node:test');import('./helper.js');t('x',()=>{})", "dynamic import"],
    ["const t=require('node:test');require('node:child_process');t('x',()=>{})", "dangerous Node API"],
  ];
  for (const [source, reason] of cases) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-closure-reject-")));
    try { git(root, "init", "-b", "main"); git(root, "config", "user.name", "WF Test"); git(root, "config", "user.email", "wf@example.invalid"); fs.writeFileSync(path.join(root, "gate.test.js"), source); git(root, "add", "."); git(root, "commit", "-m", "gate"); assert.throws(() => resolveVerifyPlan(root, parseVerifyCommand("node --test gate.test.js")), new RegExp(reason)); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test("verify exact recursive local module closure is hashed and rejects mid-run closure drift", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-closure-bound-")));
  try {
    git(root, "init", "-b", "main"); git(root, "config", "user.name", "WF Test"); git(root, "config", "user.email", "wf@example.invalid");
    fs.writeFileSync(path.join(root, "helper.js"), "module.exports=1;\n"); fs.writeFileSync(path.join(root, "gate.test.js"), "const t=require('node:test'),a=require('node:assert/strict'),v=require('./helper.js');t('x',()=>a.equal(v,1));\n"); git(root, "add", "."); git(root, "commit", "-m", "gate");
    const plan = resolveVerifyPlan(root, parseVerifyCommand("node --test gate.test.js")); assert.deepEqual(plan.inventory.map((item) => path.basename(item.path)).sort(), ["gate.test.js", "helper.js"]);
    const pass = await executeVerifyCommands(root, parseVerifyCommand("node --test gate.test.js"), git(root, "rev-parse", "HEAD"), 1024 * 1024, root); assert.equal(pass.status, 0, pass.error);
    fs.writeFileSync(path.join(root, "helper.js"), "module.exports=2;\n"); assert.throws(() => resolveVerifyPlan(root, parseVerifyCommand("node --test gate.test.js"), plan.reviewedHead), /worktree bytes differ/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("verify binds every closure input to reviewed commit, stage 0 index, worktree bytes, and default index flags", async () => {
  for (const subject of ["gate.test.js", "helper.js"] as const) {
    for (const flag of ["--skip-worktree", "--assume-unchanged"] as const) {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-index-flag-")));
      try {
        git(root, "init", "-b", "main"); git(root, "config", "user.name", "WF Test"); git(root, "config", "user.email", "wf@example.invalid");
        fs.writeFileSync(path.join(root, "helper.js"), "module.exports=1;\n");
        fs.writeFileSync(path.join(root, "gate.test.js"), "const t=require('node:test'),a=require('node:assert/strict'),v=require('./helper.js');t('x',()=>a.equal(v,1));\n");
        git(root, "add", "."); git(root, "commit", "-m", "reviewed gate"); const reviewedHead = git(root, "rev-parse", "HEAD");
        git(root, "update-index", flag, subject); fs.writeFileSync(path.join(root, subject), subject === "helper.js" ? "module.exports=2;\n" : "const t=require('node:test');t('substituted',()=>{});\n");
        await assert.rejects(executeVerifyCommands(root, parseVerifyCommand("node --test gate.test.js"), reviewedHead, 1024 * 1024, root), /skip-worktree|assume-unchanged|index flag/);
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
  }
  for (const mode of ["worktree", "index"] as const) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-reviewed-bytes-")));
    try {
      git(root, "init", "-b", "main"); git(root, "config", "user.name", "WF Test"); git(root, "config", "user.email", "wf@example.invalid");
      fs.writeFileSync(path.join(root, "helper.js"), "module.exports=1;\n");
      fs.writeFileSync(path.join(root, "gate.test.js"), "const t=require('node:test'),a=require('node:assert/strict'),v=require('./helper.js');t('x',()=>a.equal(v,1));\n");
      git(root, "add", "."); git(root, "commit", "-m", "reviewed gate"); const reviewedHead = git(root, "rev-parse", "HEAD");
      fs.writeFileSync(path.join(root, "helper.js"), "module.exports=2;\n"); if (mode === "index") git(root, "add", "helper.js");
      assert.throws(() => resolveVerifyPlan(root, parseVerifyCommand("node --test gate.test.js"), reviewedHead), mode === "index" ? /index blob\/mode differs/ : /worktree bytes differ/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test("delivery final verification rejects repository-wide index flags before gate or review", async () => {
  for (const flag of ["--skip-worktree", "--assume-unchanged"] as const) {
    const f = fixture();
    try {
      git(f.pane.worktreePath, "update-index", flag, "delivery.txt");
      const result = await runDeliveryFinalVerification(f.context, f.state, f.input, events, f.deps);
      assert.equal(result.kind, "awaiting-human"); assert.match(result.reason ?? "", /skip-worktree|assume-unchanged|index flag/); assert.equal(f.reviewCalls, 0);
    } finally { cleanup(f); }
  }
});

test("node gate rejects zero-test and all-skipped results and npm/package scripts at parse time", async () => {
  for (const body of ["const test=require('node:test');test('skipped',{skip:process.env.CI==='1'},()=>{});\n"]) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-node-count-")));
    try {
      git(root, "init", "-b", "main"); git(root, "config", "user.name", "WF Test"); git(root, "config", "user.email", "wf@example.invalid");
      fs.writeFileSync(path.join(root, "gate.test.js"), body); git(root, "add", "gate.test.js"); git(root, "commit", "-m", "gate");
      const result = await executeVerifyCommands(root, parseVerifyCommand("node --test gate.test.js"), git(root, "rev-parse", "HEAD"), 1024 * 1024, root);
      assert.notEqual(result.status, 0); assert.match(result.error ?? "", /did not execute/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
  for (const command of ["npm test", "npm run lint", "node --test", "node --test test", "vitest run", "playwright test", "tsc --noEmit"]) assert.throws(() => parseVerifyCommand(command));
});

test("pinned public API loader ignores mutable checkout source and dependencies and imports the exact offline closure", async () => {
  const packageRoot = path.resolve(".pi/git/github.com/wiizard-chen/pi-subagents");
  const sourceFile = path.join(packageRoot, "src", "api", "preflight.ts"); const sourceOriginal = fs.readFileSync(sourceFile);
  const yamlFile = path.join(packageRoot, "node_modules", "yaml", "package.json"); const yamlOriginal = fs.readFileSync(yamlFile);
  const yamlCodeFile = path.join(packageRoot, "node_modules", "yaml", "dist", "index.js"); const yamlCodeOriginal = fs.readFileSync(yamlCodeFile);
  try {
    fs.appendFileSync(sourceFile, "\nexport const wfDirtyProbe = true;\n");
    fs.writeFileSync(yamlFile, Buffer.from(yamlOriginal.toString("utf8").replace('"version": "2.8.3"', '"version": "9.9.9"')));
    fs.writeFileSync(yamlCodeFile, "throw new Error('mutable checkout yaml executed');\n");
    let firstImported = "";
    const loaded = await import("../extensions/workflow/project-pane-api.ts").then((m) => m.loadPinnedPiSubagentsPublicApi("preflight", { explicitRoot: packageRoot, importer: async (specifier) => { firstImported = specifier; return import(specifier); } }));
    assert.equal((loaded as any).wfDirtyProbe, undefined);
    assert.equal(JSON.parse(fs.readFileSync(path.join(path.resolve(fileURLToPath(firstImported.replace(/\?snapshot=.*/, "")), "..", "..", ".."), "node_modules", "yaml", "package.json"), "utf8")).version, "2.8.3");
    let imported = "";
    await import("../extensions/workflow/project-pane-api.ts").then((m) => m.loadPinnedPiSubagentsPublicApi("preflight", { explicitRoot: packageRoot, importer: async (specifier) => { imported = specifier; return import(specifier); } }));
    assert.match(imported, /pi-workflow-pinned-api-v2/); assert.doesNotMatch(imported, /\.pi\/git/);
    const snapshotFile = fileURLToPath(imported.replace(/\?snapshot=.*/, "")); const snapshotRoot = path.resolve(snapshotFile, "..", "..", "..");
    assert.equal(fs.lstatSync(snapshotFile).mode & 0o222, 0);
    const manifest = JSON.parse(fs.readFileSync(path.join(snapshotRoot, ".pi-workflow-snapshot.json"), "utf8"));
    assert.equal(manifest.schemaVersion, 2); assert.match(manifest.lockSha256, /^[0-9a-f]{64}$/); assert.match(manifest.closureDigest, /^[0-9a-f]{64}$/);
    assert.deepEqual(manifest.dependencies.map(({ name, version, integrity }: any) => ({ name, version, integrity: integrity.slice(0, 7) })), [
      { name: "jiti", version: "2.7.0", integrity: "sha512-" }, { name: "typebox", version: "1.1.38", integrity: "sha512-" }, { name: "yaml", version: "2.8.3", integrity: "sha512-" },
    ]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(snapshotRoot, "node_modules", "yaml", "package.json"), "utf8")).version, "2.8.3");
  } finally { fs.writeFileSync(sourceFile, sourceOriginal); fs.writeFileSync(yamlFile, yamlOriginal); fs.writeFileSync(yamlCodeFile, yamlCodeOriginal); }
});

test("pane config lock cleanup is inode/token bound and preserves a replacement owner", async () => {
  const f = fixture();
  try {
    const lock = path.join(f.context.runtimeRoot, "config.lock"); const replacement = `${lock}.replacement`;
    await assert.rejects(withPaneConfigLease(f.pane, async () => {
      fs.renameSync(lock, replacement); fs.writeFileSync(lock, JSON.stringify({ token: "replacement" })); throw new Error("stop");
    }), /stop/);
    assert.equal(fs.existsSync(lock), true); assert.equal(fs.readFileSync(lock, "utf8"), JSON.stringify({ token: "replacement" }));
    fs.rmSync(lock); fs.rmSync(replacement);
  } finally { cleanup(f); }
});

test("delivery final verification rejects verify config mutation during execution", async () => {
  const f = fixture();
  try {
    f.deps.execute = async () => { fs.writeFileSync(path.join(f.pane.worktreePath, "other.test.js"), "const test=require('node:test'); test('other',()=>{});\n"); git(f.pane.worktreePath, "add", "other.test.js"); git(f.pane.worktreePath, "commit", "-m", "other gate"); writePaneVerifyCommand(f.pane, "node --test other.test.js"); return executionResult(f); };
    const result = await runDeliveryFinalVerification(f.context, f.state, f.input, events, f.deps);
    assert.equal(result.kind, "awaiting-human"); assert.match(result.reason ?? "", /config.*drift|plan identity drift/);
  } finally { cleanup(f); }
});

test("public pane authority changes at final publication are rejected for busy, agent, cwd, ownership, and absent swaps", async () => {
  for (const mode of ["busy", "agent", "cwd", "ownership", "absent"] as const) {
    const f = fixture(); let publish = false;
    try {
      const result = await runDeliveryFinalVerification(f.context, f.state, f.input, events, f.deps); assert.equal(result.kind, "complete-awaiting-close");
      const status = await f.deps.paneStatus(); publish = true;
      if (mode === "busy") status.data.runtime.agentStatus = "busy";
      if (mode === "agent") status.data.runtime.agent = "foreign";
      if (mode === "cwd") status.data.runtime.cwd = "/foreign";
      if (mode === "ownership") status.data.ownership = "unknown";
      if (mode === "absent") status.data.state = "absent";
      assert.throws(() => runtimePublicationProbe(status, f), /authority|requires/);
    } finally { void publish; cleanup(f); }
  }
});
function runtimePublicationProbe(status: any, f: ReturnType<typeof fixture>): void {
  const expected = JSON.parse(fs.readFileSync(path.join(f.context.runtimeRoot, "delivery-verification", "run-1", "verify-envelope.json"), "utf8"));
  const actual = captureDeliveryRuntimeAuthority(status, f.context, f.deps.inspectRun());
  if (JSON.stringify(actual.pane) !== JSON.stringify(expected.paneFingerprint)) throw new Error("publication authority drift");
}

test("final reviewer public preflight validates the actual structured request contract", async () => {
  const sessionId = "final-review-preflight"; const ctx = { sessionManager: { getSessionId: () => sessionId } };
  registerFinalReviewerCapabilityCeiling(ctx);
  try {
    const registry = (globalThis as any)[Symbol.for("pi-subagents.capability-ceiling.v1")] as Map<string, Map<symbol, any>>;
    const ceiling = [...registry.get(sessionId)!.values()][0].ceiling; const agentFile = path.resolve(new URL("../.pi/agents/final-reviewer.md", import.meta.url).pathname); const cwd = path.resolve("/tmp/final-review-preflight");
    const input = { requestId: "r", ownerRunId: "o", nodeId: "n", agent: "pi-workflow.final-reviewer", task: "review", context: "fresh", cwd, model: "provider/model", thinking: "high", timeoutMs: 1000, artifacts: false, mission: false, result: { kind: "structured", schema: { type: "object" } } };
    let converted: any; const runtime = "/pinned/runtime.ts";
    const contract = { runId: "r", mission: false, launchContractDigest: "a".repeat(64), agent: { source: "project", filePath: agentFile }, context: "fresh", model: "provider/model", thinking: "high", roots: { cwd }, tools: { effectiveAllowlist: ["read", "grep", "find", "ls", "structured_output"], internalTools: ["structured_output"], configuredExtensions: [], runtimeExtensions: [runtime], toolExtensionPaths: [], effectiveMcpTools: [], disableAmbientExtensions: true, capabilityAudit: { effectiveTools: ["read", "grep", "find", "ls", "structured_output"], extensionsDenied: true } } };
    const apis = { resolveCurrentSubagentCapabilityCeiling: () => ceiling, resolveSubagentLaunchContract: async (value: any) => { converted = value; return { ok: true, contract }; } };
    const expected = { agentFile, cwd, model: "provider/model", effort: "high", trustedRuntimeExtensions: [runtime] };
    const result = await validateFinalReviewerBasePreflight(input, ctx, expected, apis); assert.equal(result.ok, true); if (result.ok) { assert.equal(result.baseLaunchContractDigest, "a".repeat(64)); assert.match(result.basePreflightProjectionDigest, /^[0-9a-f]{64}$/); }
    const packageResult = await validateFinalReviewerBasePreflight(input, ctx, expected, { ...apis, resolveSubagentLaunchContract: async (value: any) => { converted = value; return { ok: true, contract: { ...contract, agent: { source: "package", filePath: agentFile } } }; } });
    assert.equal(packageResult.ok, true, packageResult.ok ? undefined : packageResult.error);
    assert.equal((await validateFinalReviewerBasePreflight(input, ctx, expected, { ...apis, resolveSubagentLaunchContract: async () => ({ ok: true, contract: { ...contract, agent: { source: "user", filePath: agentFile } } }) })).ok, false);
    assert.equal((await validateFinalReviewerBasePreflight(input, ctx, expected, { ...apis, resolveSubagentLaunchContract: async () => ({ ok: true, contract: { ...contract, agent: { source: "package", filePath: `${agentFile}.wrong` } } }) })).ok, false);
    assert.equal(converted.output, false); assert.deepEqual(converted.outputSchema, input.result.schema); assert.equal(converted.mission, false);
    assert.equal(input.mission, false);
    assert.equal((await validateFinalReviewerBasePreflight({ ...input, mission: undefined }, ctx, expected, apis)).ok, false);
    assert.equal((await validateFinalReviewerBasePreflight({ ...input, mission: true }, ctx, expected, apis)).ok, false);
    assert.equal((await validateFinalReviewerBasePreflight({ ...input, context: "fork" }, ctx, expected, apis)).ok, false);
  } finally { clearFinalReviewerCapabilityCeiling(sessionId); }
});

test("strict verify parser permits bounded gates and rejects shell/write bypasses", () => {
  assert.deepEqual(parseVerifyCommand("node --test delivery.test.js"), [["node", "--test", "delivery.test.js"]]);
  for (const command of [
    "npm test && touch PWNED", "npm test && sh -c touch", "npm test && node -e x", "npm test && python -c x",
    "npm test -- --updateSnapshot", "FOO=bar npm test", "npm test && /tmp/write", "npm publish", "npm test | tee out",
  ]) assert.throws(() => parseVerifyCommand(command), /verify command/i, command);
});

test("final-reviewer orphan cleanup removes stale registry entries but preserves a live local lease", () => {
  const registryKey = Symbol.for("pi-subagents.capability-ceiling.v1"); const registry = new Map<string, Map<symbol, any>>(); (globalThis as any)[registryKey] = registry;
  const staleSession = `stale-${randomUUID()}`; registry.set(staleSession, new Map([[Symbol("stale"), { source: "pi-workflow-final-reviewer", ceiling: { sources: ["pi-workflow-final-reviewer"] } }]]));
  assert.equal(clearOrphanedFinalReviewerCapabilityCeilings(staleSession), 1); assert.equal(registry.has(staleSession), false);
  const liveSession = `live-${randomUUID()}`; registerFinalReviewerCapabilityCeiling({ sessionManager: { getSessionId: () => liveSession } });
  try { assert.equal(clearOrphanedFinalReviewerCapabilityCeilings(liveSession), 0); assert.equal(registry.get(liveSession)?.size, 1); }
  finally { clearFinalReviewerCapabilityCeiling(liveSession); }
});

test("verify parser exact runner grammar rejects option-value, external-loading, write, and no-op modes", () => {
  for (const positive of ["node --test test/foo.test.js", "node --test test/foo.test.js test/bar.spec.mjs"]) assert.doesNotThrow(() => parseVerifyCommand(positive), positive);
  for (const rejected of ["npx vitest run", "npx --no-install tsc --noEmit", "vitest --config=/tmp/evil.mjs", "vitest run --globalSetup=/tmp/evil.mjs", "node --test --test-only test/foo.test.js", "node --test --test-name-pattern=focus test/foo.test.js", "npm test -- --config=/tmp/evil.js", "npm test -- --outputFile=/tmp/out", "npm test -- --fix=true", "npm test -- --update=true", "vitest --help", "vitest --version", "vitest run --passWithNoTests", "playwright test --list", "npm test -- --help"]) assert.throws(() => parseVerifyCommand(rejected), /verify command/i, rejected);
});

test("rejected external config commands never execute or write outside the repository", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-verify-exploit-")); const sentinel = path.join(root, "escaped"); const config = path.join(root, "evil.mjs");
  fs.writeFileSync(config, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(sentinel)}, 'pwned'); export default {};\n`);
  try { assert.throws(() => parseVerifyCommand(`vitest run --config=${config}`)); assert.equal(fs.existsSync(sentinel), false); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("final reviewer boundary rejects regular and symlink refinement overlays", () => {
  const f = fixture();
  const refinement = path.join(f.repo, ".pi-subagents", "refinements", "pi-workflow.final-reviewer.md");
  const oldExtra = process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS; const oldParent = process.env.PI_SUBAGENT_PARENT_SESSION;
  try {
    delete process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS; delete process.env.PI_SUBAGENT_PARENT_SESSION;
    assert.doesNotThrow(() => assertFinalReviewerRuntimeBoundary(f.repo));
    fs.mkdirSync(path.dirname(refinement), { recursive: true }); fs.writeFileSync(refinement, "overlay\n");
    assert.throws(() => assertFinalReviewerRuntimeBoundary(f.repo), /refinement overlay/);
    fs.rmSync(refinement); fs.symlinkSync(f.state.prdPath, refinement);
    assert.throws(() => assertFinalReviewerRuntimeBoundary(f.repo), /refinement overlay/);
  } finally {
    if (oldExtra === undefined) delete process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS; else process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS = oldExtra;
    if (oldParent === undefined) delete process.env.PI_SUBAGENT_PARENT_SESSION; else process.env.PI_SUBAGENT_PARENT_SESSION = oldParent;
    cleanup(f);
  }
});

test("delivery final verification accepts unchanged untracked metadata and rejects metadata mutation", async () => {
  const clean = fixture();
  try {
    const meta = path.join(clean.pane.worktreePath, ".pi-subagents", "runtime", "pane.json"); fs.mkdirSync(path.dirname(meta), { recursive: true }); fs.writeFileSync(meta, "stable\n");
    const before = fs.readFileSync(meta);
    const pass = await runDeliveryFinalVerification(clean.context, clean.state, clean.input, events, clean.deps); assert.equal(pass.kind, "complete-awaiting-close", pass.reason);
    assert.deepEqual(fs.readFileSync(meta), before);
    assert.equal(fs.existsSync(path.join(clean.pane.worktreePath, ".pi-subagents", "missions")), false);
  } finally { cleanup(clean); }
  for (const mode of ["changed", "added", "removed"] as const) {
    const changed = fixture();
    try {
      const meta = path.join(changed.pane.worktreePath, ".pi-subagents", "runtime", "pane.json"); fs.mkdirSync(path.dirname(meta), { recursive: true }); fs.writeFileSync(meta, "stable\n");
      const baseDelegate = changed.deps.delegate;
      changed.deps.delegate = async (...args: any[]) => {
        if (mode === "changed") fs.writeFileSync(meta, "changed\n");
        if (mode === "added") { const mission = path.join(changed.pane.worktreePath, ".pi-subagents", "missions", "automatic.json"); fs.mkdirSync(path.dirname(mission), { recursive: true }); fs.writeFileSync(mission, "{}\n"); }
        if (mode === "removed") fs.rmSync(meta);
        return baseDelegate(...args);
      };
      const result = await runDeliveryFinalVerification(changed.context, changed.state, changed.input, events, changed.deps); assert.equal(result.kind, "awaiting-human"); assert.match(result.reason ?? "", /metadata|mutated/i);
    } finally { cleanup(changed); }
  }
});

test("delivery final verification rejects same-HEAD detach and alternate branch", async () => {
  for (const mode of ["detach", "alternate"] as const) {
    const f = fixture(); try {
      if (mode === "detach") git(f.pane.worktreePath, "checkout", "--detach");
      else { git(f.pane.worktreePath, "branch", "alternate", f.epicHead); git(f.pane.worktreePath, "checkout", "alternate"); }
      const result = await runDeliveryFinalVerification(f.context, f.state, f.input, events, f.deps); assert.equal(result.kind, "awaiting-human"); assert.match(result.reason ?? "", /symbolic-ref|symbolic branch/);
    } finally { cleanup(f); }
  }
});

test("delivery final verification detects pane and active swaps during verify", async () => {
  for (const mode of ["pane", "active"] as const) {
    const f = fixture(); try {
      let swapped = false; const basePane = f.deps.paneStatus; const baseActive = f.deps.inspectRun;
      f.deps.execute = async () => { swapped = true; return executionResult(f); };
      if (mode === "pane") f.deps.paneStatus = async () => { const value = await basePane(); if (swapped) value.data.binding.paneId = value.data.runtime.paneId = "p2"; return value; };
      else f.deps.inspectRun = () => swapped ? { paneStatus: "completed", runId: "other", childRunId: "child", taskId: "epic-final.1", kind: "review", controllerAttemptId: "controller-final", commitSha: f.epicHead, artifactDir: f.context.runtimeRoot, statePath: f.pane.statePath } : baseActive();
      const result = await runDeliveryFinalVerification(f.context, f.state, f.input, events, f.deps); assert.equal(result.kind, "awaiting-human"); assert.match(result.reason ?? "", /fingerprint|mutated/i);
    } finally { cleanup(f); }
  }
});
test("delivery final verification writes exact immutable diff/verify/review evidence and preserves main HEAD", async () => {
  const f = fixture();
  try {
    const before = git(f.repo, "rev-parse", "HEAD");
    const result = await runDeliveryFinalVerification(f.context, f.state, f.input, events, f.deps);
    assert.equal(result.kind, "complete-awaiting-close", result.reason); assert.ok(result.evidence?.verify?.path && result.evidence.review?.path);
    assert.equal(git(f.repo, "rev-parse", "HEAD"), before); assert.equal(git(f.pane.worktreePath, "rev-parse", "HEAD"), f.epicHead);
    const verify = JSON.parse(fs.readFileSync(result.evidence!.verify!.path!, "utf8"));
    assert.equal(verify.schemaVersion, 2); assert.equal(verify.reviewedHead, f.epicHead); assert.equal(verify.mainPreHead, f.baseline); assert.equal(verify.mainPostHead, f.baseline);
    assert.equal(verify.diffSha256, sha(fs.readFileSync(verify.diffPath))); assert.equal(result.evidence!.verify!.sha256, sha(fs.readFileSync(result.evidence!.verify!.path!)));
    const review = JSON.parse(fs.readFileSync(result.evidence!.review!.path!, "utf8")); assert.equal(review.verifySha256, result.evidence!.verify!.sha256); assert.equal(review.diffSha256, verify.diffSha256);
    const complete = nextAutopilotState(f.state, { phase: "complete-awaiting-close", finalEvidence: result.evidence }, "2026-01-01T00:01:00.000Z");
    assert.equal(validateAutopilotState(complete, f.context).phase, "complete-awaiting-close");
    const originalVerify = fs.readFileSync(result.evidence!.verify!.path!, "utf8"); const originalReview = fs.readFileSync(result.evidence!.review!.path!, "utf8");
    const rewriteEvidence = (file: string, value: any, ref: any): void => { fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`); ref.sha256 = sha(fs.readFileSync(file)); };
    for (const mutate of [
      (v: any) => { v.initialTransientRetryCount = -1; }, (v: any) => { delete v.initialTransientRetryCount; },
      (v: any) => { v.command = "npm run lint"; }, (v: any) => { v.commandArgv = [["npm", "run", "lint"]]; },
      (v: any) => { v.metadataSnapshotDigest = "0".repeat(64); }, (v: any) => { v.runtimeFingerprintDigest = "0".repeat(64); },
      (v: any) => { v.paneFingerprint.paneId = "foreign"; }, (v: any) => { v.activeRunFingerprint.paneStatus = "running"; },
    ]) {
      const changed = JSON.parse(originalVerify); mutate(changed); rewriteEvidence(result.evidence!.verify!.path!, changed, complete.finalEvidence!.verify!);
      assert.throws(() => validateAutopilotState(complete, f.context)); fs.writeFileSync(result.evidence!.verify!.path!, originalVerify); complete.finalEvidence!.verify!.sha256 = sha(Buffer.from(originalVerify));
    }
    for (const mutate of [
      (r: any) => { r.requestId = "foreign"; }, (r: any) => { r.ownerRunId = "foreign"; }, (r: any) => { r.childRunId = "foreign"; },
      (r: any) => { r.stateRevision += 1; }, (r: any) => { r.transientRetryCount = 2; },
      (r: any) => { r.basePreflightProjectionDigest = "0".repeat(64); }, (r: any) => { r.responseSha256 = "0".repeat(64); },
      (r: any) => { r.actualLaunchContractDigest = "0".repeat(64); },
    ]) {
      const changed = JSON.parse(originalReview); mutate(changed); rewriteEvidence(result.evidence!.review!.path!, changed, complete.finalEvidence!.review!);
      assert.throws(() => validateAutopilotState(complete, f.context)); fs.writeFileSync(result.evidence!.review!.path!, originalReview); complete.finalEvidence!.review!.sha256 = sha(Buffer.from(originalReview));
    }
    for (const mode of ["request-mission", "projection-mission"] as const) {
      const requestPath = path.join(path.dirname(result.evidence!.review!.path!), "request.json");
      const launchPath = path.join(path.dirname(result.evidence!.review!.path!), "launch-contract.json");
      const originalRequest = fs.readFileSync(requestPath, "utf8"); const originalLaunch = fs.readFileSync(launchPath, "utf8");
      const changedReview = JSON.parse(originalReview); const changedRequest = JSON.parse(originalRequest); const changedLaunch = JSON.parse(originalLaunch);
      if (mode === "request-mission") delete changedRequest.mission;
      else {
        delete changedLaunch.basePreflightProjection.mission; delete changedLaunch.resolvedContractProjection.mission;
        changedLaunch.basePreflightProjectionDigest = finalReviewerBaseProjectionDigest(changedLaunch.basePreflightProjection);
        changedLaunch.resolvedContractProjectionDigest = finalReviewerBaseProjectionDigest(changedLaunch.resolvedContractProjection);
        changedReview.basePreflightProjectionDigest = changedLaunch.basePreflightProjectionDigest;
      }
      fs.writeFileSync(requestPath, `${JSON.stringify(changedRequest, null, 2)}\n`); fs.writeFileSync(launchPath, `${JSON.stringify(changedLaunch, null, 2)}\n`);
      changedReview.requestSha256 = sha(fs.readFileSync(requestPath)); changedReview.requestProjectionDigest = canonicalEvidenceDigest(changedRequest);
      changedReview.launchContractSha256 = sha(fs.readFileSync(launchPath)); rewriteEvidence(result.evidence!.review!.path!, changedReview, complete.finalEvidence!.review!);
      assert.throws(() => validateAutopilotState(complete, f.context));
      fs.writeFileSync(requestPath, originalRequest); fs.writeFileSync(launchPath, originalLaunch); fs.writeFileSync(result.evidence!.review!.path!, originalReview); complete.finalEvidence!.review!.sha256 = sha(Buffer.from(originalReview));
    }
    fs.appendFileSync(verify.diffPath, "tamper\n");
    assert.throws(() => validateAutopilotState(complete, f.context), /SHA-256 drift/);
  } finally { cleanup(f); }
});

test("completion publication rejects self-consistent launch artifact rewrites via fresh public recomputation", async () => {
  const f = fixture();
  try {
    const result = await runDeliveryFinalVerification(f.context, f.state, f.input, events, f.deps); assert.equal(result.kind, "complete-awaiting-close");
    const reviewPath = result.evidence!.review!.path!; const dir = path.dirname(reviewPath); const responsePath = path.join(dir, "response.json"); const launchPath = path.join(dir, "launch-contract.json");
    const review = JSON.parse(fs.readFileSync(reviewPath, "utf8")); const response = JSON.parse(fs.readFileSync(responsePath, "utf8")); const launch = JSON.parse(fs.readFileSync(launchPath, "utf8"));
    const invented = "e".repeat(64); response.launchContractDigest = invented; launch.baseLaunchContractDigest = invented; launch.publicRecomputedLaunchContractDigest = invented; launch.actualLaunchContractDigest = invented;
    fs.writeFileSync(responsePath, `${JSON.stringify(response, null, 2)}\n`); fs.writeFileSync(launchPath, `${JSON.stringify(launch, null, 2)}\n`);
    review.actualLaunchContractDigest = invented; review.baseLaunchContractDigest = invented; review.responseSha256 = sha(fs.readFileSync(responsePath)); review.launchContractSha256 = sha(fs.readFileSync(launchPath));
    fs.writeFileSync(reviewPath, `${JSON.stringify(review, null, 2)}\n`); result.evidence!.review!.sha256 = sha(fs.readFileSync(reviewPath));
    const complete = nextAutopilotState(f.state, { phase: "complete-awaiting-close", finalEvidence: result.evidence });
    assert.equal(validateAutopilotState(complete, f.context).phase, "complete-awaiting-close");
    await assert.rejects(validateFinalEvidenceForPublication(complete, f.context, { paneStatus: () => f.deps.paneStatus(), inspectRun: () => f.deps.inspectRun() }));
  } finally { cleanup(f); }
});
test("delivery final verification fails closed for missing config, open tasks, dirty worktree, and pane/active drift", async () => {
  for (const mode of ["config", "open", "dirty", "pane", "active"] as const) {
    const f = fixture();
    try {
      if (mode === "config") f.command = undefined;
      if (mode === "open") f.children = [issue("epic-final.1", "open")];
      if (mode === "dirty") fs.writeFileSync(path.join(f.pane.worktreePath, "untracked.txt"), "dirty\n");
      if (mode === "pane") f.deps.paneStatus = async () => ({ ok: true, data: { state: "open", ownership: "unknown" } });
      if (mode === "active") f.deps.inspectRun = () => ({ paneStatus: "running", statePath: f.pane.statePath });
      const result = await runDeliveryFinalVerification(f.context, f.state, f.input, events, f.deps);
      assert.equal(result.kind, "awaiting-human", mode); assert.match(result.reason ?? "", /command|closed|dirty|pane|run/i, mode);
      assert.equal(f.reviewCalls, 0);
    } finally { cleanup(f); }
  }
});

test("delivery validation rejects staged/unstaged/untracked, non-descendant, manifest/binding/PRD/split and exact graph drift", async () => {
  for (const mode of ["staged", "unstaged", "untracked", "non-descendant", "manifest", "binding", "prd", "split", "graph"] as const) {
    const f = fixture();
    try {
      if (mode === "staged") { fs.writeFileSync(path.join(f.pane.worktreePath, "delivery.txt"), "staged\n"); git(f.pane.worktreePath, "add", "delivery.txt"); }
      if (mode === "unstaged") fs.writeFileSync(path.join(f.pane.worktreePath, "delivery.txt"), "unstaged\n");
      if (mode === "untracked") fs.writeFileSync(path.join(f.pane.worktreePath, "untracked.txt"), "untracked\n");
      if (mode === "non-descendant") {
        git(f.pane.worktreePath, "checkout", "--orphan", "foreign-history");
        for (const entry of fs.readdirSync(f.pane.worktreePath)) if (entry !== ".git") fs.rmSync(path.join(f.pane.worktreePath, entry), { recursive: true, force: true });
        fs.writeFileSync(path.join(f.pane.worktreePath, "foreign.txt"), "foreign\n"); git(f.pane.worktreePath, "add", "."); git(f.pane.worktreePath, "commit", "-m", "foreign");
        f.input.worktreeHead = git(f.pane.worktreePath, "rev-parse", "HEAD");
      }
      if (mode === "manifest") fs.appendFileSync(f.state.deliveryManifestPath!, " ");
      if (mode === "binding") fs.appendFileSync(path.join(f.context.runtimeRoot, "delivery-binding.json"), " ");
      if (mode === "prd") fs.appendFileSync(f.state.prdPath, "drift\n");
      if (mode === "split") fs.appendFileSync(JSON.parse(fs.readFileSync(f.state.deliveryManifestPath!, "utf8")).splitManifestPath, " ");
      if (mode === "graph") f.deps.dependencyEdges = () => [{ issue_id: "epic-final.1", depends_on_id: "foreign", type: "blocks" }];
      const result = await runDeliveryFinalVerification(f.context, f.state, f.input, events, f.deps);
      assert.equal(result.kind, "awaiting-human", mode); assert.equal(f.reviewCalls, 0, mode);
    } finally { cleanup(f); }
  }
});

test("delivery final verification rejects command failure and post-command mutation even with exit zero", async () => {
  for (const mode of ["exit", "mutation"] as const) {
    const f = fixture();
    try {
      f.deps.execute = async () => {
        if (mode === "mutation") fs.writeFileSync(path.join(f.pane.worktreePath, "mutated.txt"), "mutation\n");
        return executionResult(f, mode === "exit" ? 2 : 0, Buffer.alloc(20_000, 120), Buffer.from("failure"));
      };
      const result = await runDeliveryFinalVerification(f.context, f.state, f.input, events, f.deps);
      assert.equal(result.kind, "awaiting-human"); assert.match(result.reason ?? "", mode === "exit" ? /exit 2/ : /mutated|worktree/i);
      if (mode === "exit") {
        const verifyRef = result.failureEvidence?.find((item) => item.kind === "delivery-verify"); assert.ok(verifyRef?.path);
        const verify = JSON.parse(fs.readFileSync(verifyRef!.path!, "utf8")); assert.equal(verify.stdout.length, 16_384); assert.equal(verify.stdoutTruncated, true); assert.equal(verify.stdoutBytes, 20_000);
      }
    } finally { cleanup(f); }
  }
});

test("delivery final verification rejects stale/mismatched reviewer coverage, provenance, and contradictory pass", async () => {
  for (const mode of ["run", "coverage", "child", "model", "contradiction"] as const) {
    const f = fixture();
    try {
      const original = f.deps.delegate;
      f.deps.delegate = async (...args: any[]) => {
        const receipt = await original(...args);
        if (mode === "run") receipt.response.result.value.runId = "stale";
        if (mode === "coverage") receipt.response.result.value.acceptanceChecks.pop();
        if (mode === "child") receipt.updates.push({ ...receipt.started, runId: "other-child" });
        if (mode === "model") receipt.response.model = "wrong";
        if (mode === "contradiction") receipt.response.result.value.issues.push({ severity: "blocker", title: "bad", description: "bad" });
        return receipt;
      };
      const result = await runDeliveryFinalVerification(f.context, f.state, f.input, events, f.deps);
      assert.equal(result.kind, "awaiting-human", mode); assert.match(result.reason ?? "", /schema|coverage|provenance|model|contradict/i, mode);
    } finally { cleanup(f); }
  }
});

test("final-review attempts preserve typed artifacts for preflight rejection, partial client error, arbitrary throw, postflight drift, and validation failure", async () => {
  const scenarios = ["preflight", "partial", "throw", "postflight", "validation"] as const;
  for (const scenario of scenarios) {
    const f = fixture();
    try {
      if (scenario === "preflight") f.deps.validatePreflight = async () => ({ ok: false, error: "preflight rejected" });
      if (scenario === "partial") f.deps.delegate = async () => { throw new DelegationClientError("DELEGATION_ABORTED", "partial client", { requestEmitted: true, started: { runId: "partial-child" }, updates: [{ runId: "partial-child", toolCount: 1 }] }); };
      if (scenario === "throw") f.deps.delegate = async () => { throw new Error("arbitrary delegate throw"); };
      if (scenario === "postflight") { let changed = false; const base = f.deps.paneStatus; f.deps.delegate = async (...args: any[]) => { const value = await fixtureDelegate(f, args); changed = true; return value; }; f.deps.paneStatus = async () => { const value = await base(); if (changed) value.data.binding.paneId = value.data.runtime.paneId = "postflight-drift"; return value; }; }
      if (scenario === "validation") { const base = f.deps.delegate; f.deps.delegate = async (...args: any[]) => { const receipt = await base(...args); receipt.response.model = "wrong"; return receipt; }; }
      const result = await runDeliveryFinalVerification(f.context, f.state, f.input, events, f.deps); assert.equal(result.kind, "awaiting-human", scenario);
      const refs = result.failureEvidence ?? []; assert.ok(refs.some((ref) => ref.kind === "final-review-request"), scenario);
      assert.ok(refs.some((ref) => ref.kind === "final-review-boundary-preflight"), scenario); assert.ok(refs.some((ref) => ref.kind === "final-review-updates"), scenario);
      if (scenario === "preflight") assert.ok(refs.some((ref) => ref.kind === "final-review-preflight"));
      if (scenario === "partial") { assert.ok(refs.some((ref) => ref.kind === "final-review-started")); assert.ok(refs.some((ref) => ref.kind === "final-review-client-error")); }
      if (scenario === "throw") assert.ok(refs.some((ref) => ref.kind === "final-review-thrown-error"));
      if (scenario === "postflight") assert.ok(refs.some((ref) => ref.kind === "final-review-postflight"));
      if (scenario === "validation") assert.ok(refs.some((ref) => ref.kind === "final-review-validation-failure"));
      for (const ref of refs) if (ref.path && ref.sha256) assert.equal(sha(fs.readFileSync(ref.path)), ref.sha256);
    } finally { cleanup(f); }
  }
});

async function fixtureDelegate(f: ReturnType<typeof fixture>, args: any[]): Promise<any> {
  const request = args[2];
  return { started: { requestId: request.requestId, ownerRunId: request.ownerRunId, nodeId: request.nodeId }, updates: [], response: { requestId: request.requestId, ownerRunId: request.ownerRunId, nodeId: request.nodeId, status: "completed", runId: "postflight-child", agent: "pi-workflow.final-reviewer", model: "provider/final:high", thinking: "high", launchContractDigest: "b".repeat(64), usage: { turns: 1, toolCalls: 1 }, result: { kind: "structured", value: { runId: "run-1", verdict: "pass", acceptanceChecks: [{ criterion: "delivery evidence is bound", status: "pass", evidence: "ok" }, { criterion: "final review covers every criterion", status: "pass", evidence: "ok" }], issues: [], summary: "pass" } } } };
}

test("read-only final reviewer retries only explicit safe provider failure and caps at two", async () => {
  const f = fixture();
  try {
    const success = f.deps.delegate; let calls = 0;
    f.deps.delegate = async (...args: any[]) => {
      calls++;
      if (calls <= 2) throw new DelegationClientError("REQUEST_EMIT_FAILED", "provider unavailable", { requestEmitted: false, updates: [] });
      return success(...args);
    };
    const passed = await runDeliveryFinalVerification(f.context, f.state, f.input, events, f.deps);
    assert.equal(passed.kind, "complete-awaiting-close", passed.reason); assert.equal(calls, 3);
    assert.ok(passed.evidence); assert.equal(passed.failureEvidence, undefined);
    const attemptsRoot = path.join(f.context.runtimeRoot, "final-review"); const attempts = fs.readdirSync(attemptsRoot).sort(); assert.equal(attempts.length, 3);
    for (const attempt of attempts.slice(0, 2)) for (const file of ["request.json", "updates.json", "client-error.json", "failure.json", "retry-decision.json"]) assert.equal(fs.existsSync(path.join(attemptsRoot, attempt, file)), true, `${attempt}/${file}`);
  } finally { cleanup(f); }

  const exhausted = fixture();
  try {
    let calls = 0;
    exhausted.deps.delegate = async () => { calls++; throw new DelegationClientError("REQUEST_EMIT_FAILED", "provider unavailable", { requestEmitted: false, updates: [] }); };
    const result = await runDeliveryFinalVerification(exhausted.context, exhausted.state, exhausted.input, events, exhausted.deps);
    assert.equal(result.kind, "awaiting-human"); assert.equal(calls, 3); assert.match(result.reason ?? "", /retry-budget-exhausted/);
    assert.equal(result.failureEvidence?.filter((ref) => ref.kind === "final-review-request").length, 3);
    assert.equal(result.failureEvidence?.filter((ref) => ref.kind === "final-review-retry-decision").length, 3);
    for (const ref of result.failureEvidence ?? []) if (ref.path && ref.sha256) assert.equal(sha(fs.readFileSync(ref.path)), ref.sha256);
  } finally { cleanup(exhausted); }
});
