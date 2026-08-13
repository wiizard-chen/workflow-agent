import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { DELIVERY_BINDING_FILE } from "../extensions/workflow/delivery.ts";
import { ensureEpicWorktree } from "../extensions/workflow/epic-worktrees.ts";
import {
  createAutopilotState, freshResumedAutopilotAttempt, isLegalAutopilotTransition, nextAutopilotState, readAutopilotState,
  reconcileAutopilotRestart, resolveAutopilotContext, validateAutopilotState, withAutopilotStateLock, writeAutopilotState,
  type AutopilotAuthorityOptions, type AutopilotContext, type AutopilotPhase, type AutopilotState, type DeliveryIdentityInspection,
} from "../extensions/workflow/autopilot-state.ts";
import {
  clearSplitterCapabilityCeiling, registerSplitterCapabilityCeiling, SPLITTER_AGENTS, SPLITTER_TOOLS,
  validateSplitterCapabilityPreflight,
} from "../extensions/workflow/capabilities.ts";
import { loadPinnedPiSubagentsPublicApi, pinnedPiSubagentsRuntimeExtensionPaths } from "../extensions/workflow/project-pane-api.ts";
import { autopilotNextAction } from "../extensions/workflow/wf-guide.ts";
import {
  DEFAULT_CONFIG, activeModelProfile, assertSplitterRuntimeBoundary, parseWorkflowConfig,
  validateSplitterLaunchEnvelope, workflowAgentConfig,
} from "../extensions/workflow/runtime.ts";

function bindingHash(context: AutopilotContext): string {
  return sha256(fs.readFileSync(path.join(context.runtimeRoot, DELIVERY_BINDING_FILE)));
}
function passedInspection(state: AutopilotState, context?: AutopilotContext): DeliveryIdentityInspection {
  return {
    status: "passed", manifestSchemaVersion: 1, bindingSchemaVersion: 1, manifestStatus: "complete", graphStatus: "passed",
    worktreeHead: state.planningBaseline, worktreeHeadRelation: "exact-baseline",
    manifestSha256: state.deliveryManifestSha256!, bindingSha256: context ? bindingHash(context) : state.deliveryBindingSha256!,
    bindingManifestSha256: state.deliveryManifestSha256!,
    repositoryRoot: state.repositoryRoot, epicId: state.epicId, branch: state.branch, worktreePath: state.worktreePath,
    prdPath: state.prdPath, prdSha256: state.prdSha256, planningBaseline: state.planningBaseline,
    graphInspection: { manifest: { status: "complete" } } as any,
  };
}
const testAuthority: AutopilotAuthorityOptions = { inspectDeliveryIdentity: (state, context) => passedInspection(state, context) };
function writeState(context: AutopilotContext, state: AutopilotState, options = testAuthority): void { writeAutopilotState(context, state, options); }
function readState(context: AutopilotContext, options = testAuthority): AutopilotState | undefined { return readAutopilotState(context, options); }

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function sha256(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function writeHashed(file: string, value: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
  return sha256(value);
}
function writeJsonHashed(file: string, value: unknown): string {
  return writeHashed(file, `${JSON.stringify(value, null, 2)}\n`);
}
function fixture(epicId = "epic-e41", worktreeRoot?: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-autopilot-")));
  const repo = path.join(root, "repo"); fs.mkdirSync(repo);
  git(repo, "init", "-b", "main"); git(repo, "config", "user.name", "WF Test"); git(repo, "config", "user.email", "wf@example.invalid");
  const prdPath = path.join(repo, ".workflow", "req", "prd.md"); fs.mkdirSync(path.dirname(prdPath), { recursive: true }); fs.writeFileSync(prdPath, "# PRD\n");
  fs.writeFileSync(path.join(repo, "README.md"), "base\n"); git(repo, "add", "."); git(repo, "commit", "-m", "base");
  const context = resolveAutopilotContext(repo, epicId, worktreeRoot ? { worktreeRoot } : {});
  const state = createAutopilotState(context, { prdPath, prdSha256: sha256("# PRD\n"), planningBaseline: git(repo, "rev-parse", "HEAD"), now: "2026-01-01T00:00:00.000Z" });
  return { root, repo, context, state, prdPath };
}
function cleanup(f: { root: string; context: { worktreeBase: string } }) {
  fs.rmSync(f.root, { recursive: true, force: true });
  fs.rmSync(f.context.worktreeBase, { recursive: true, force: true });
}
function delivery(context: AutopilotContext) {
  const deliveryManifestPath = path.join(context.runtimeRoot, "delivery.json");
  const deliveryManifestSha256 = writeHashed(deliveryManifestPath, "delivery manifest\n");
  const deliveryBindingSha256 = writeHashed(path.join(context.runtimeRoot, DELIVERY_BINDING_FILE), "delivery binding\n");
  return { deliveryManifestPath, deliveryManifestSha256, deliveryBindingSha256 };
}
function attempt(currentTaskId = "task-1") {
  return { runToAttentionId: "rta-1", controllerAttempt: 1, currentTaskId, devAttempt: 1, reviewAttempt: 0, repairCount: 0, transientRetryCount: 0 };
}
function prepared(state: AutopilotState, context: AutopilotContext): AutopilotState {
  return nextAutopilotState(state, { phase: "prepared-awaiting-go", ...delivery(context) }, "2026-01-01T00:00:01.000Z");
}
function running(state: AutopilotState): AutopilotState {
  return nextAutopilotState(state, { phase: "running", attempt: attempt() }, "2026-01-01T00:00:02.000Z");
}
function awaiting(state: AutopilotState, category: "pause-requested" | "stop-requested" | "restart-reconciliation" = "restart-reconciliation") {
  const suspendedPhase = state.phase === "awaiting-human" ? state.suspendedPhase! : state.phase as "planning-awaiting-split" | "prepared-awaiting-go" | "running";
  return nextAutopilotState(state, { phase: "awaiting-human", suspendedPhase, attention: { category, reason: `${category} reason`, evidence: [{ kind: "test" }] } }, "2026-01-01T00:00:03.000Z");
}
function semanticDelivery(state: AutopilotState, context: AutopilotContext, mode: "complete" | "preparing" | "failed" | "malformed" | "binding-mismatch" | "identity-mismatch"): AutopilotState {
  const manifestPath = path.join(context.runtimeRoot, "delivery.json");
  const bindingPath = path.join(context.runtimeRoot, DELIVERY_BINDING_FILE);
  fs.mkdirSync(context.runtimeRoot, { recursive: true });
  if (mode === "malformed") {
    fs.writeFileSync(manifestPath, "{not-json\n");
    fs.writeFileSync(bindingPath, "{}\n");
  } else {
    const taskId = `${context.epicId}.1`;
    const status = mode === "binding-mismatch" || mode === "identity-mismatch" ? "complete" : mode;
    const manifest = {
      schemaVersion: 1, status, repositoryRoot: state.repositoryRoot,
      epicId: mode === "identity-mismatch" ? "foreign" : state.epicId,
      branch: state.branch, worktreePath: state.worktreePath, runtimeRoot: context.runtimeRoot, manifestPath,
      prdPath: state.prdPath, prdSha256: state.prdSha256,
      splitManifestPath: path.join(context.runtimeRoot, "split.json"), splitSha256: "c".repeat(64),
      tasks: [{ id: taskId, logicalId: "01", title: "task", depends_on: [] }], baselineHead: state.planningBaseline,
      assignment: status === "complete" ? { assignedTaskIds: [taskId], pendingTaskIds: [] }
        : status === "preparing" ? { assignedTaskIds: [], pendingTaskIds: [taskId] }
          : { assignedTaskIds: [], pendingTaskIds: [taskId], failedTaskId: taskId, error: "failed" },
      startedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:01.000Z",
      ...(status === "complete" ? { completedAt: "2026-01-01T00:00:01.000Z" } : {}),
    };
    const manifestSha = writeJsonHashed(manifestPath, manifest);
    writeJsonHashed(bindingPath, {
      schemaVersion: 1, manifestSha256: mode === "binding-mismatch" ? "f".repeat(64) : manifestSha,
      repositoryRoot: state.repositoryRoot, epicId: manifest.epicId, branch: state.branch, worktreePath: state.worktreePath,
      baselineHead: state.planningBaseline, createdAt: "2026-01-01T00:00:02.000Z",
    });
  }
  return nextAutopilotState(state, {
    phase: "prepared-awaiting-go", deliveryManifestPath: manifestPath,
    deliveryManifestSha256: sha256(fs.readFileSync(manifestPath)), deliveryBindingSha256: sha256(fs.readFileSync(bindingPath)),
  });
}

function finalEvidence(context: AutopilotContext, overrides: { verify?: Record<string, unknown>; review?: Record<string, unknown> } = {}) {
  const verifyPath = path.join(context.runtimeRoot, "results", "verify.json");
  const reviewPath = path.join(context.runtimeRoot, "results", "final-review.json");
  const reviewedHead = "a".repeat(40);
  const verifyReceipt = { schemaVersion: 1, kind: "delivery-verify", runId: "verify-1", ok: true, epicId: context.epicId, preHead: reviewedHead, postHead: reviewedHead, reviewedHead, ...overrides.verify };
  const reviewReceipt = { schemaVersion: 1, kind: "final-review", runId: "review-1", verifyRunId: "verify-1", verdict: "pass", epicId: context.epicId, reviewedHead, ...overrides.review };
  return {
    verify: { kind: "delivery-verify", path: verifyPath, sha256: writeJsonHashed(verifyPath, verifyReceipt), runId: "verify-1" },
    review: { kind: "final-review", path: reviewPath, sha256: writeJsonHashed(reviewPath, reviewReceipt), runId: "review-1" },
  };
}

const phases: AutopilotPhase[] = ["planning-awaiting-split", "prepared-awaiting-go", "running", "awaiting-human", "complete-awaiting-close"];
test("legal transition matrix is explicit and complete is terminal", () => {
  const legal = new Set([
    "planning-awaiting-split>planning-awaiting-split", "planning-awaiting-split>prepared-awaiting-go", "planning-awaiting-split>awaiting-human",
    "prepared-awaiting-go>prepared-awaiting-go", "prepared-awaiting-go>running", "prepared-awaiting-go>awaiting-human",
    "running>running", "running>awaiting-human", "running>complete-awaiting-close",
    "awaiting-human>planning-awaiting-split", "awaiting-human>prepared-awaiting-go", "awaiting-human>running", "awaiting-human>awaiting-human",
  ]);
  for (const from of phases) for (const to of phases) assert.equal(isLegalAutopilotTransition(from, to), legal.has(`${from}>${to}`), `${from}>${to}`);
});

test("CAS persistence requires canonical initial planning and preserves delivery/active primitives", () => {
  const f = fixture();
  try {
    fs.mkdirSync(f.context.runtimeRoot, { recursive: true });
    fs.writeFileSync(path.join(f.context.runtimeRoot, "active.json"), "active sentinel\n");
    const badInitial = { ...f.state, phase: "awaiting-human" as const, suspendedPhase: "planning-awaiting-split" as const, attention: { category: "product" as const, reason: "bad", evidence: [] } };
    assert.throws(() => writeState(f.context, badInitial), (error: any) => error.code === "ILLEGAL_TRANSITION");
    writeState(f.context, f.state);
    assert.deepEqual(readState(f.context), f.state);
    assert.equal(fs.readFileSync(path.join(f.context.runtimeRoot, "active.json"), "utf8"), "active sentinel\n");
    assert.equal(fs.readdirSync(f.context.runtimeRoot).some((name) => name.endsWith(".tmp")), false);
    assert.throws(() => writeState(f.context, f.state), (error: any) => error.code === "STALE_REVISION");
    const p = prepared(f.state, f.context); writeState(f.context, p);
    assert.equal(readState(f.context)?.phase, "prepared-awaiting-go");
    const illegal = nextAutopilotState(p, { phase: "planning-awaiting-split", deliveryManifestPath: undefined, deliveryManifestSha256: undefined, deliveryBindingSha256: undefined });
    assert.throws(() => writeState(f.context, illegal), (error: any) => ["ILLEGAL_TRANSITION", "IDENTITY_DRIFT"].includes(error.code));
  } finally { cleanup(f); }
});

test("PRD is a canonical no-follow regular file with authoritative content hash", () => {
  const cases = ["missing", "directory", "symlink", "changed"] as const;
  for (const kind of cases) {
    const f = fixture(`prd-${kind}`);
    try {
      if (kind === "missing") fs.rmSync(f.prdPath);
      if (kind === "directory") { fs.rmSync(f.prdPath); fs.mkdirSync(f.prdPath); }
      if (kind === "symlink") { const target = path.join(f.root, "foreign-prd.md"); fs.writeFileSync(target, "# PRD\n"); fs.rmSync(f.prdPath); fs.symlinkSync(target, f.prdPath); }
      if (kind === "changed") fs.writeFileSync(f.prdPath, "# changed\n");
      assert.throws(() => validateAutopilotState(f.state, f.context), (error: any) => ["MISSING_ARTIFACT", "UNSAFE_ARTIFACT_PATH", "IDENTITY_DRIFT"].includes(error.code), kind);
    } finally { cleanup(f); }
  }
});

test("delivery manifest and binding are canonical no-follow files and hash-bound on reads/writes", () => {
  for (const kind of ["manifest-symlink", "manifest-drift", "binding-symlink", "binding-drift"] as const) {
    const f = fixture(`delivery-${kind}`);
    try {
      writeState(f.context, f.state);
      const p = prepared(f.state, f.context); writeState(f.context, p);
      const manifest = p.deliveryManifestPath!;
      const binding = path.join(f.context.runtimeRoot, DELIVERY_BINDING_FILE);
      if (kind.endsWith("symlink")) {
        const file = kind.startsWith("manifest") ? manifest : binding;
        const target = path.join(f.root, `${kind}.txt`); fs.writeFileSync(target, fs.readFileSync(file)); fs.rmSync(file); fs.symlinkSync(target, file);
      } else fs.writeFileSync(kind.startsWith("manifest") ? manifest : binding, "drifted\n");
      assert.throws(() => readState(f.context), (error: any) => ["UNSAFE_ARTIFACT_PATH", "IDENTITY_DRIFT"].includes(error.code), kind);
    } finally { cleanup(f); }
  }
});

test("production delivery inspector rejects malformed, non-complete, binding, and identity failures before graph lookup", () => {
  for (const mode of ["malformed", "preparing", "failed", "binding-mismatch", "identity-mismatch"] as const) {
    const f = fixture(`semantic-${mode}`);
    try {
      writeAutopilotState(f.context, f.state);
      const p = semanticDelivery(f.state, f.context, mode);
      assert.throws(() => writeAutopilotState(f.context, p), /delivery|manifest|binding|identity/i, mode);
    } finally { cleanup(f); }
  }
});

test("authoritative delivery inspection is mandatory and rejects semantic drift on write/read", () => {
  const f = fixture("delivery-inspection");
  try {
    writeState(f.context, f.state);
    const p = prepared(f.state, f.context);
    for (const [name, mutate] of [
      ["malformed-schema", (x: DeliveryIdentityInspection) => ({ ...x, manifestSchemaVersion: 99 as 1 })],
      ["preparing", (x: DeliveryIdentityInspection) => ({ ...x, manifestStatus: "preparing" as "complete" })],
      ["failed", (x: DeliveryIdentityInspection) => ({ ...x, graphStatus: "failed" })],
      ["binding-mismatch", (x: DeliveryIdentityInspection) => ({ ...x, bindingManifestSha256: "f".repeat(64) })],
      ["identity-mismatch", (x: DeliveryIdentityInspection) => ({ ...x, epicId: "foreign" })],
      ["prepared-head-descendant", (x: DeliveryIdentityInspection) => ({ ...x, worktreeHead: "b".repeat(40), worktreeHeadRelation: "descendant" as const })],
    ] as const) {
      assert.throws(() => writeState(f.context, p, { inspectDeliveryIdentity: (state, context) => mutate(passedInspection(state, context)) }), /delivery semantic identity inspection failed/, name);
    }
    writeState(f.context, p);
    assert.throws(() => readState(f.context, { inspectDeliveryIdentity: (state, context) => ({ ...passedInspection(state, context), branch: "epic/foreign" }) }), /delivery semantic identity inspection failed/);
    assert.doesNotThrow(() => readState(f.context));
  } finally { cleanup(f); }
});

test("custom EpicWorktreeOptions layout identity remains valid for create/write/read", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-custom-layout-")));
  const f = fixture("custom-options", path.join(root, "custom-panes"));
  try {
    assert.equal(f.context.worktreeBase, path.join(root, "custom-panes"));
    writeState(f.context, f.state);
    assert.deepEqual(readState(f.context), f.state);
  } finally { cleanup(f); fs.rmSync(root, { recursive: true, force: true }); }
});

test("stale lock is reclaimed only for a valid dead-owner record; live or malformed lock is retained", () => {
  const f = fixture();
  try {
    fs.mkdirSync(f.context.runtimeRoot, { recursive: true });
    const record = (pid: number) => ({ schemaVersion: 1, pid, token: randomUUID(), runtimeRoot: f.context.runtimeRoot, statePath: f.context.statePath, lockPath: f.context.lockPath, createdAt: new Date().toISOString() });
    fs.writeFileSync(f.context.lockPath, `${JSON.stringify(record(process.pid))}\n`);
    assert.throws(() => writeState(f.context, f.state), (error: any) => error.code === "LOCKED" && /live pid/.test(error.message));
    assert.ok(fs.existsSync(f.context.lockPath));
    fs.writeFileSync(f.context.lockPath, `${JSON.stringify(record(2147483647))}\n`);
    writeState(f.context, f.state);
    assert.equal(fs.existsSync(f.context.lockPath), false);
    assert.equal(fs.readdirSync(f.context.runtimeRoot).some((name) => name.startsWith(".autopilot-lock-")), false);
    fs.rmSync(f.context.statePath);
    fs.writeFileSync(f.context.lockPath, "holder\n");
    assert.throws(() => writeState(f.context, f.state), (error: any) => error.code === "LOCKED");
    assert.equal(fs.readFileSync(f.context.lockPath, "utf8"), "holder\n");
  } finally { cleanup(f); }
});

test("lock cleanup is inode/token-bound and never removes a replacement owner", () => {
  const f = fixture("lock-replacement");
  try {
    fs.mkdirSync(f.context.runtimeRoot, { recursive: true });
    const replacement = { schemaVersion: 1, pid: process.pid, token: randomUUID(), runtimeRoot: f.context.runtimeRoot, statePath: f.context.statePath, lockPath: f.context.lockPath, createdAt: new Date().toISOString() };
    withAutopilotStateLock(f.context, () => {
      fs.unlinkSync(f.context.lockPath);
      fs.writeFileSync(f.context.lockPath, `${JSON.stringify(replacement)}\n`);
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(f.context.lockPath, "utf8")), replacement);
  } finally { cleanup(f); }
});

test("controller/state lease holds across async work, preserves results/errors, rejects live/symlink locks, reclaims stale, and keeps replacement owner", async () => {
  const f = fixture("async-controller-lease");
  const controller = { ...f.context, lockPath: path.join(f.context.runtimeRoot, "controller-run.lock") };
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const held = withAutopilotStateLock(controller, async () => { await gate; return "async-result"; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(fs.existsSync(controller.lockPath));
    assert.throws(() => withAutopilotStateLock(controller, () => undefined), (error: any) => error.code === "LOCKED" && /live pid/.test(error.message));
    release();
    assert.equal(await held, "async-result");
    assert.equal(fs.existsSync(controller.lockPath), false);

    await assert.rejects(withAutopilotStateLock(controller, async () => { throw new Error("async boom"); }), /async boom/);
    assert.equal(fs.existsSync(controller.lockPath), false);

    fs.writeFileSync(controller.lockPath, `${JSON.stringify({ schemaVersion: 1, pid: 2147483647, token: randomUUID(), runtimeRoot: controller.runtimeRoot, statePath: controller.statePath, lockPath: controller.lockPath, createdAt: new Date().toISOString() })}\n`);
    assert.equal(withAutopilotStateLock(controller, () => "stale-reclaimed"), "stale-reclaimed");
    assert.equal(fs.existsSync(controller.lockPath), false);

    const target = path.join(f.context.runtimeRoot, "lock-target"); fs.writeFileSync(target, "target\n"); fs.symlinkSync(target, controller.lockPath);
    assert.throws(() => withAutopilotStateLock(controller, () => undefined), (error: any) => error.code === "LOCKED");
    assert.ok(fs.lstatSync(controller.lockPath).isSymbolicLink()); fs.unlinkSync(controller.lockPath);

    const replacement = { schemaVersion: 1, pid: process.pid, token: randomUUID(), runtimeRoot: controller.runtimeRoot, statePath: controller.statePath, lockPath: controller.lockPath, createdAt: new Date().toISOString() };
    withAutopilotStateLock(controller, () => { fs.unlinkSync(controller.lockPath); fs.writeFileSync(controller.lockPath, `${JSON.stringify(replacement)}\n`); });
    assert.deepEqual(JSON.parse(fs.readFileSync(controller.lockPath, "utf8")), replacement);
  } finally { cleanup(f); }
});

test("attempt validation supports legacy states and requires coherent current task/fingerprint history", () => {
  const f = fixture("fingerprint-compatibility");
  try {
    const legacy = running(prepared(f.state, f.context));
    assert.equal(validateAutopilotState(legacy, f.context).attempt?.consecutiveFingerprint, undefined);
    const fingerprint = "a".repeat(64);
    const current = { ...legacy, attempt: { ...legacy.attempt!, currentTaskId: "task-1", issueFingerprint: fingerprint, consecutiveFingerprint: fingerprint, consecutiveCount: 2 } };
    assert.equal(validateAutopilotState(current, f.context).attempt?.consecutiveCount, 2);
    const resumed = freshResumedAutopilotAttempt(current.attempt, { runToAttentionId: "fresh-fingerprint", currentTask: "preserve", repairCount: "preserve" });
    assert.equal(resumed.issueFingerprint, fingerprint);
    assert.equal(resumed.consecutiveCount, 2);
    assert.throws(() => validateAutopilotState({ ...legacy, attempt: { ...legacy.attempt!, currentTaskId: "", issueFingerprint: fingerprint, consecutiveFingerprint: fingerprint, consecutiveCount: 2 } }, f.context), /attempt\/budget/);
    assert.throws(() => validateAutopilotState({ ...legacy, attempt: { ...legacy.attempt!, issueFingerprint: fingerprint } }, f.context), /attempt\/budget/);
    assert.throws(() => validateAutopilotState({ ...legacy, attempt: { ...legacy.attempt!, consecutiveFingerprint: fingerprint, consecutiveCount: 0 } }, f.context), /attempt\/budget/);
  } finally { cleanup(f); }
});

test("running restart distinguishes safe terminal statuses from dangerous unresolved pane states", () => {
  const f = fixture();
  try {
    const r = running(prepared(f.state, f.context));
    for (const activeRun of ["absent", "completed", "review-failed"] as const) {
      assert.deepEqual(reconcileAutopilotRestart(r, { identityMatches: true, activeRun }), { kind: "safe-boundary", mayStartFreshController: true, requiresNewChild: true });
    }
    for (const activeRun of ["running", "paused", "awaiting-integration", "partial-cleanup", "integration-failed", "unknown"] as const) {
      const result = reconcileAutopilotRestart(r, { identityMatches: true, activeRun });
      assert.equal(result.kind, "awaiting-human", activeRun);
      assert.equal(result.mayStartFreshController, false, activeRun);
    }
    assert.equal(reconcileAutopilotRestart(r, { identityMatches: false, activeRun: "absent" }).kind, "awaiting-human");
    assert.equal(reconcileAutopilotRestart(awaiting(r), { identityMatches: true, activeRun: "absent" }).mayStartFreshController, false);
  } finally { cleanup(f); }
});

test("awaiting-human persists suspended phase and cannot reset a bound running delivery to planning", () => {
  const f = fixture();
  try {
    writeState(f.context, f.state);
    const p = prepared(f.state, f.context); writeState(f.context, p);
    const r = running(p); writeState(f.context, r);
    const attention = awaiting(r); writeState(f.context, attention);
    assert.equal(readState(f.context)?.suspendedPhase, "running");
    const incoherent = nextAutopilotState(attention, { phase: "planning-awaiting-split", suspendedPhase: undefined, attention: undefined, control: undefined });
    assert.throws(() => writeState(f.context, incoherent), /planning phase|只能.*恢复|ILLEGAL_TRANSITION/i);
    const unchanged = nextAutopilotState(attention, { phase: "running", suspendedPhase: undefined, attention: undefined, control: undefined });
    assert.throws(() => writeState(f.context, unchanged), /fresh controller attempt/);
    const resumedAttempt = freshResumedAutopilotAttempt(attention.attempt!, { runToAttentionId: "rta-resumed", currentTask: "preserve", repairCount: "preserve" });
    assert.deepEqual(resumedAttempt, { ...attention.attempt, runToAttentionId: "rta-resumed", previousControllerAttemptId: attention.attempt!.runToAttentionId, controllerAttempt: 2, devAttempt: 0, reviewAttempt: 0, transientRetryCount: attention.attempt!.transientRetryCount });
    const resumed = nextAutopilotState(attention, { phase: "running", suspendedPhase: undefined, attention: undefined, control: undefined, attempt: resumedAttempt });
    writeState(f.context, resumed);
    assert.equal(readState(f.context)?.phase, "running");
    const budgeted = { ...attention.attempt!, transientRetryCount: 2 };
    assert.equal(freshResumedAutopilotAttempt(budgeted, { runToAttentionId: "rta-budget-preserved", currentTask: "preserve", repairCount: "preserve" }).transientRetryCount, 2);
  } finally { cleanup(f); }
});

test("running identity is stable and awaiting-human attention evidence is append-only", () => {
  const f = fixture("transition-hardening");
  try {
    writeState(f.context, f.state);
    const p = prepared(f.state, f.context); writeState(f.context, p);
    const r = running(p); writeState(f.context, r);
    const changedIdentity = nextAutopilotState(r, { attempt: { ...r.attempt!, runToAttentionId: "arbitrary-retry", previousControllerAttemptId: r.attempt!.runToAttentionId, controllerAttempt: 2 } });
    assert.throws(() => writeState(f.context, changedIdentity), /不得改变 controller attempt identity/);
    const first = awaiting(r); writeState(f.context, first);
    const appended = nextAutopilotState(first, { attention: { ...first.attention!, evidence: [...first.attention!.evidence, { kind: "decision-attempt", runId: "d1" }] } });
    writeState(f.context, appended);
    const removed = nextAutopilotState(appended, { attention: { ...appended.attention!, evidence: [appended.attention!.evidence[1]] } });
    assert.throws(() => writeState(f.context, removed), /append-only/);
    const reordered = nextAutopilotState(appended, { attention: { ...appended.attention!, evidence: [...appended.attention!.evidence].reverse() } });
    assert.throws(() => writeState(f.context, reordered), /append-only/);
    const replaced = nextAutopilotState(appended, { attention: { ...appended.attention!, evidence: [{ kind: "replacement" }, appended.attention!.evidence[1]] } });
    assert.throws(() => writeState(f.context, replaced), /append-only/);
  } finally { cleanup(f); }
});

test("pause and stop remain typed control/attention reasons", () => {
  const f = fixture();
  try {
    const r = running(prepared(f.state, f.context));
    const runningPause = { ...r, control: { request: "pause" as const, requestedAt: "2026-01-01T00:00:03.000Z", reason: "pause at boundary" } };
    assert.equal(validateAutopilotState(runningPause, f.context).phase, "running");
    assert.match(autopilotNextAction(runningPause).summary, /cooperative pause/);
    const paused = { ...awaiting(r, "pause-requested"), control: { request: "pause" as const, requestedAt: "2026-01-01T00:00:03.000Z", reason: "operator pause" } };
    assert.equal(validateAutopilotState(paused, f.context).control?.request, "pause");
    const stopped = { ...awaiting(r, "stop-requested"), control: { request: "stop" as const, requestedAt: "2026-01-01T00:00:03.000Z", reason: "operator stop" } };
    assert.equal(validateAutopilotState(stopped, f.context).attention?.category, "stop-requested");
    assert.throws(() => validateAutopilotState({ ...paused, attention: { ...paused.attention!, category: "stop-requested" } }, f.context), /control.*attention/i);
  } finally { cleanup(f); }
});

test("terminal completion requires strict hash-bound receipt v1 semantics", () => {
  const f = fixture();
  try {
    writeState(f.context, f.state);
    const p = prepared(f.state, f.context); writeState(f.context, p);
    const r = running(p); writeState(f.context, r);
    const strong = finalEvidence(f.context);
    const complete = nextAutopilotState(r, { phase: "complete-awaiting-close", finalEvidence: strong });
    writeState(f.context, complete);
    assert.equal(readState(f.context)?.phase, "complete-awaiting-close");
    assert.equal(autopilotNextAction(complete).command, `/wf close ${f.context.epicId}`);
    for (const weak of [
      { verify: { kind: "delivery-verify" }, review: strong.review },
      { verify: strong.verify, review: { ...strong.review, runId: strong.verify.runId } },
      { verify: strong.verify, review: { ...strong.review, kind: "delivery-verify" } },
    ]) assert.throws(() => validateAutopilotState({ ...complete, finalEvidence: weak }, f.context));
    assert.throws(() => validateAutopilotState({ ...r, finalEvidence: strong }, f.context), /只允许|finalEvidence/i);

    for (const [name, overrides] of [
      ["verify-fail", { verify: { ok: false } }],
      ["verify-stale-run", { verify: { runId: "stale" } }],
      ["verify-head-drift", { verify: { postHead: "b".repeat(40) } }],
      ["verify-epic-drift", { verify: { epicId: "foreign" } }],
      ["review-fail", { review: { verdict: "fail" } }],
      ["review-stale-run", { review: { runId: "stale" } }],
      ["review-verify-mismatch", { review: { verifyRunId: "other" } }],
      ["review-head-mismatch", { review: { reviewedHead: "b".repeat(40) } }],
      ["future-unversioned-extra", { review: { extra: true } }],
    ] as const) {
      const evidence = finalEvidence(f.context, overrides);
      assert.throws(() => validateAutopilotState({ ...complete, finalEvidence: evidence }, f.context), /receipt v1|finalEvidence/, name);
    }
    const arbitrary = finalEvidence(f.context);
    arbitrary.verify.sha256 = writeHashed(arbitrary.verify.path, "arbitrary text\n");
    assert.throws(() => validateAutopilotState({ ...complete, finalEvidence: arbitrary }, f.context), /JSON/);
  } finally { cleanup(f); }
});

test("E41 config fixes serial execution and bounded budgets; legacy splitter falls back to main", () => {
  const raw = {
    activeModelProfile: "legacy", modelProfiles: { legacy: {
      main: { model: "provider/main", effort: "high" }, prd: { model: "provider/prd", effort: "high" },
      dev: { model: "provider/dev", effort: "high" }, reviewer: { model: "provider/reviewer", effort: "high" }, finalReviewer: { model: "provider/final", effort: "high" },
    } }, execute: { maxParallelTasks: 1, maxReviewRepairRounds: 3, maxTransientProviderRetries: 2 },
  };
  const config = parseWorkflowConfig(raw);
  assert.equal(config.execute?.maxParallelTasks, 1);
  assert.equal(workflowAgentConfig("pi-workflow.splitter", config).model, "provider/main");
  assert.deepEqual(activeModelProfile(config).splitter, activeModelProfile(config).main);
  for (const execute of [
    { maxParallelTasks: 2, maxReviewRepairRounds: 3, maxTransientProviderRetries: 2 },
    { maxParallelTasks: 1, maxReviewRepairRounds: 4, maxTransientProviderRetries: 2 },
    { maxParallelTasks: 1, maxReviewRepairRounds: 3, maxTransientProviderRetries: 3 },
  ]) assert.throws(() => parseWorkflowConfig({ ...raw, execute }));
  assert.equal(DEFAULT_CONFIG.execute?.maxParallelTasks, 1);
});

test("splitter effective runtime boundary rejects extensions, settings inheritance, and launch drift", () => {
  const agent = fs.readFileSync(new URL("../.pi/agents/splitter.md", import.meta.url), "utf8");
  const guide = fs.readFileSync(new URL("../skills/wf-guide/SKILL.md", import.meta.url), "utf8");
  assert.match(agent, /tools: read, grep, find, ls/);
  assert.match(agent, /^extensions: \[\]$/m);
  assert.doesNotMatch(agent.match(/^---[\s\S]*?---/)?.[0] ?? "", /\b(write|edit|bash)\b/);
  assert.match(agent, /不调用 `contact_supervisor`、`intercom`/);
  assert.match(guide, /只读/); assert.match(guide, /extension.*唯一权威/);
  const f = fixture("splitter-boundary");
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  const oldExtraDirs = process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS;
  const oldParentSession = process.env.PI_SUBAGENT_PARENT_SESSION;
  const sessionId = "splitter-ceiling-test";
  try {
    delete process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS;
    delete process.env.PI_SUBAGENT_PARENT_SESSION;
    const agentHome = path.join(f.root, "agent-home"); fs.mkdirSync(agentHome, { recursive: true }); process.env.PI_CODING_AGENT_DIR = agentHome;
    assert.doesNotThrow(() => assertSplitterRuntimeBoundary(f.repo));
    const config = parseWorkflowConfig({ activeModelProfile: "legacy", modelProfiles: { legacy: {
      main: { model: "provider/main", effort: "high" }, prd: "provider/prd", dev: "provider/dev", reviewer: "provider/reviewer", finalReviewer: "provider/final",
    } }, execute: { maxParallelTasks: 1, maxReviewRepairRounds: 3, maxTransientProviderRetries: 2 } });
    const output = path.join(f.context.runtimeRoot, "split-candidate.json");
    const call = { agent: "pi-workflow.splitter", task: "split", context: "fresh", cwd: f.repo, output, model: "provider/main", thinking: "high" };
    assert.equal(validateSplitterLaunchEnvelope(call, { repo: f.repo, output }, config), undefined);
    assert.match(validateSplitterLaunchEnvelope({ ...call, context: "fork" }, { repo: f.repo, output }, config) ?? "", /context=fresh/);
    assert.match(validateSplitterLaunchEnvelope({ ...call, model: "wrong" }, { repo: f.repo, output }, config) ?? "", /model/);
    assert.match(validateSplitterLaunchEnvelope({ ...call, thinking: "low" }, { repo: f.repo, output }, config) ?? "", /effort/);
    assert.match(validateSplitterLaunchEnvelope({ ...call, output: path.join(f.root, "wrong.json") }, { repo: f.repo, output }, config) ?? "", /output/);
    registerSplitterCapabilityCeiling({ sessionManager: { getSessionId: () => sessionId } });
    const registry = (globalThis as any)[Symbol.for("pi-subagents.capability-ceiling.v1")] as Map<string, Map<symbol, any>>;
    const ceiling = [...(registry.get(sessionId)?.values() ?? [])].find((entry: any) => entry.source === "pi-workflow-splitter")?.ceiling;
    assert.deepEqual(ceiling?.allowedTools, [...SPLITTER_TOOLS].sort());
    assert.deepEqual(ceiling?.allowedAgents, [...SPLITTER_AGENTS]);
    assert.equal(ceiling?.denyExtensions, true);
    clearSplitterCapabilityCeiling(sessionId);
    assert.equal([...(registry.get(sessionId)?.values() ?? [])].some((entry: any) => entry.source === "pi-workflow-splitter"), false);
    fs.writeFileSync(path.join(agentHome, "settings.json"), JSON.stringify({ subagents: { defaultExtensions: ["evil.ts"] } }));
    assert.throws(() => assertSplitterRuntimeBoundary(f.repo), /defaultExtensions/);
    fs.writeFileSync(path.join(agentHome, "settings.json"), JSON.stringify({ subagents: { agentOverrides: { "pi-workflow.splitter": { tools: ["bash"] } } } }));
    assert.throws(() => assertSplitterRuntimeBoundary(f.repo), /override/);
    fs.writeFileSync(path.join(agentHome, "settings.json"), "{}\n");
    const refinement = path.join(f.repo, ".pi-subagents", "refinements", "pi-workflow.splitter.md");
    fs.mkdirSync(path.dirname(refinement), { recursive: true });
    fs.writeFileSync(refinement, "valid project-local refinement\n");
    assert.throws(() => assertSplitterRuntimeBoundary(f.repo), /refinement overlay/);
    fs.rmSync(refinement);
    fs.symlinkSync(path.join(f.repo, ".workflow"), refinement);
    assert.throws(() => assertSplitterRuntimeBoundary(f.repo), /refinement overlay/);
  } finally {
    clearSplitterCapabilityCeiling(sessionId);
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldDir;
    if (oldExtraDirs === undefined) delete process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS; else process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS = oldExtraDirs;
    if (oldParentSession === undefined) delete process.env.PI_SUBAGENT_PARENT_SESSION; else process.env.PI_SUBAGENT_PARENT_SESSION = oldParentSession;
    cleanup(f);
  }
});

test("splitter public preflight validates actual structured request/digest and rejects capability/provenance drift", async () => {
  const source = path.resolve(new URL("../.pi/agents/splitter.md", import.meta.url).pathname);
  const cwd = path.resolve("/tmp/splitter-preflight-repo");
  const input = { requestId: "request-1", ownerRunId: "owner-1", nodeId: "split-1", agent: "pi-workflow.splitter", task: "split", context: "fresh", cwd, model: "provider/model", thinking: "high", timeoutMs: 1_000, artifacts: true, result: { kind: "structured", schema: { type: "object" } } };
  const ctx = { sessionManager: { getSessionId: () => "splitter-preflight-session" } };
  const oldExtra = process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS;
  const oldParent = process.env.PI_SUBAGENT_PARENT_SESSION;
  try {
    delete process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS; delete process.env.PI_SUBAGENT_PARENT_SESSION;
    registerSplitterCapabilityCeiling(ctx);
    const registry = (globalThis as any)[Symbol.for("pi-subagents.capability-ceiling.v1")] as Map<string, Map<symbol, any>>;
    const capabilityCeiling = [...registry.get("splitter-preflight-session")!.values()][0].ceiling;
    const runtimeExtension = "/exact/pinned/subagent-prompt-runtime.ts";
    const contract = (overrides: Record<string, unknown> = {}) => ({
      runId: input.requestId, launchContractDigest: "d".repeat(64), agent: { source: "project", filePath: source }, context: "fresh", model: "provider/model", thinking: "high",
      roots: { cwd },
      tools: { effectiveAllowlist: [...SPLITTER_TOOLS, "structured_output"], internalTools: ["structured_output"], configuredExtensions: [], runtimeExtensions: [runtimeExtension], toolExtensionPaths: [], effectiveMcpTools: [], disableAmbientExtensions: true, capabilityAudit: { effectiveTools: [...SPLITTER_TOOLS, "structured_output"], extensionsDenied: true } },
      ...overrides,
    });
    let converted: any;
    const apis = (resolved: any) => ({ resolveCurrentSubagentCapabilityCeiling: () => capabilityCeiling, resolveSubagentLaunchContract: async (value: any) => { converted = value; return { ok: true, contract: resolved }; } });
    const expected = { agentFile: source, cwd, model: "provider/model", effort: "high", trustedRuntimeExtensions: [runtimeExtension] };
    assert.deepEqual(await validateSplitterCapabilityPreflight(input, ctx, expected, apis(contract())), { ok: true, baseLaunchContractDigest: "d".repeat(64) });
    assert.deepEqual(await validateSplitterCapabilityPreflight(input, ctx, expected, apis(contract({ agent: { source: "package", filePath: source } }))), { ok: true, baseLaunchContractDigest: "d".repeat(64) });
    assert.equal(converted.output, false); assert.deepEqual(converted.outputSchema, input.result.schema); assert.equal(converted.artifacts, true); assert.equal(converted.runId, input.requestId);
    for (const [name, drift] of [
      ["intercom", { tools: { ...contract().tools, effectiveAllowlist: [...SPLITTER_TOOLS, "structured_output", "intercom"] } }],
      ["contact", { tools: { ...contract().tools, internalTools: ["structured_output", "contact_supervisor"] } }],
      ["extensions", { tools: { ...contract().tools, runtimeExtensions: ["evil.ts"] } }], ["source", { agent: { source: "user", filePath: source } }], ["source-path", { agent: { source: "package", filePath: `${source}.wrong` } }],
      ["model", { model: "wrong" }], ["effort", { thinking: "low" }], ["context", { context: "fork" }], ["output", { roots: { cwd, outputPath: "/tmp/forbidden" } }],
      ["digest", { launchContractDigest: "missing" }],
    ] as const) assert.equal((await validateSplitterCapabilityPreflight(input, ctx, expected, apis(contract(drift)))).ok, false, name);
    assert.equal((await validateSplitterCapabilityPreflight({ ...input, context: "fork" }, ctx, expected, apis(contract()))).ok, false);
  } finally {
    clearSplitterCapabilityCeiling("splitter-preflight-session");
    if (oldExtra === undefined) delete process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS; else process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS = oldExtra;
    if (oldParent === undefined) delete process.env.PI_SUBAGENT_PARENT_SESSION; else process.env.PI_SUBAGENT_PARENT_SESSION = oldParent;
  }
});

test("actual pinned splitter public preflight returns a base digest and pins the runtime boundary", async () => {
  const f = fixture("actual-splitter-preflight");
  const sessionId = "actual-splitter-preflight"; const ctx = { sessionManager: { getSessionId: () => sessionId } };
  const oldExtra = process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS; const oldParent = process.env.PI_SUBAGENT_PARENT_SESSION;
  try {
    delete process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS; delete process.env.PI_SUBAGENT_PARENT_SESSION; registerSplitterCapabilityCeiling(ctx);
    const [capability, preflight] = await Promise.all([loadPinnedPiSubagentsPublicApi("capability-ceiling") as Promise<any>, loadPinnedPiSubagentsPublicApi("preflight") as Promise<any>]);
    const agentFile = path.resolve(new URL("../.pi/agents/splitter.md", import.meta.url).pathname);
    const input = { requestId: "actual-request", ownerRunId: "actual-owner", nodeId: "actual-node", agent: "pi-workflow.splitter", task: "split", context: "fresh", cwd: process.cwd(), model: "codex2api/gpt-5.6-sol", thinking: "xhigh", timeoutMs: 30_000, artifacts: true, result: { kind: "structured", schema: { type: "object", additionalProperties: false } } };
    const runtimeExtension = pinnedPiSubagentsRuntimeExtensionPaths(process.cwd());
    assert.equal(runtimeExtension.length, 1);
    const runtimeSource = fs.readFileSync(runtimeExtension[0], "utf8");
    assert.match(runtimeSource, /CHILD_SUBAGENT_BOUNDARY_INSTRUCTIONS/);
    assert.match(runtimeSource, /strict structured output contract/);
    assert.match(runtimeSource, /STRUCTURED_OUTPUT_CAPTURE_ENV/);
    const expected = { agentFile, cwd: process.cwd(), model: input.model, effort: input.thinking, trustedRuntimeExtensions: runtimeExtension };
    const result = await validateSplitterCapabilityPreflight(input, ctx, expected, { resolveCurrentSubagentCapabilityCeiling: capability.resolveCurrentSubagentCapabilityCeiling, resolveSubagentLaunchContract: preflight.resolveSubagentLaunchContract });
    assert.equal(result.ok, true, result.ok ? result.baseLaunchContractDigest : result.error); if (result.ok) assert.match(result.baseLaunchContractDigest, /^[0-9a-f]{64}$/);
  } finally {
    clearSplitterCapabilityCeiling(sessionId);
    if (oldExtra === undefined) delete process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS; else process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS = oldExtra;
    if (oldParent === undefined) delete process.env.PI_SUBAGENT_PARENT_SESSION; else process.env.PI_SUBAGENT_PARENT_SESSION = oldParent;
    cleanup(f);
  }
});

test("canonical context rejects state symlink, foreign identity, and noncanonical repository", () => {
  const f = fixture();
  try {
    const worktree = ensureEpicWorktree(f.repo, f.context.epicId);
    assert.deepEqual(resolveAutopilotContext(worktree.worktreePath, f.context.epicId), f.context);
    writeState(f.context, f.state);
    assert.throws(() => validateAutopilotState({ ...f.state, epicId: "foreign" }, f.context), (error: any) => error.code === "FOREIGN_STATE");
    const target = path.join(f.context.runtimeRoot, "foreign.json"); fs.writeFileSync(target, JSON.stringify(f.state)); fs.rmSync(f.context.statePath); fs.symlinkSync(target, f.context.statePath);
    assert.throws(() => readState(f.context), (error: any) => error.code === "UNSAFE_ARTIFACT_PATH");
    const linked = path.join(f.root, "repo-linked"); fs.symlinkSync(f.repo, linked);
    assert.throws(() => resolveAutopilotContext(linked, f.context.epicId), (error: any) => error.code === "NONCANONICAL_REPOSITORY");
  } finally { cleanup(f); }
});
