import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  cmdPaneBuild,
  cmdPaneClose,
  cmdPaneStatus,
  paneRuntimePreflight,
  type PaneCommandDeps,
} from "../extensions/workflow/commands/panes.ts";

function context(cwd: string): { ctx: any; notifications: Array<{ message: string; level: string }> } {
  const notifications: Array<{ message: string; level: string }> = [];
  return {
    ctx: { cwd, ui: { notify: (message: string, level: string) => notifications.push({ message, level }) } },
    notifications,
  };
}

function fixture(): { root: string; worktree: string; api: any; deps: PaneCommandDeps; calls: any[]; repoCalls: string[] } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-pane-commands-")));
  const worktree = path.join(root, "epic-one");
  fs.mkdirSync(worktree);
  const calls: any[] = [];
  const repoCalls: string[] = [];
  const api = {
    PROJECT_PANES_API_VERSION: 1 as const,
    async openProjectPane(options: any) {
      calls.push(["open", options]);
      return { ok: true, data: { disposition: "opened", projectRoot: worktree, binding: { paneId: "pane-1", projectRoot: worktree, herdrVersion: "herdr 0.8.0" } } };
    },
    async getProjectPaneStatus(options: any) {
      calls.push(["status", options]);
      return { ok: true, data: {
        state: "open", projectRoot: worktree, ownership: "verified", safeToClose: false, trust: "human-verification-required",
        binding: { paneId: "pane-1", projectRoot: worktree }, runtime: { paneId: "pane-1", agentStatus: "blocked", cwd: worktree },
      } };
    },
    async closeProjectPane(options: any) {
      calls.push(["close", options]);
      return { ok: true, data: { disposition: "closed", projectRoot: worktree, binding: { paneId: "pane-1", projectRoot: worktree }, trust: "human-verification-required" } };
    },
  };
  const deps: PaneCommandDeps = {
    showEpic: (repo, id) => {
      repoCalls.push(repo);
      return { id, title: "Epic One", issue_type: "epic", status: "open", priority: 1, owner: null, created_at: "", updated_at: "" };
    },
    children: (repo) => {
      repoCalls.push(repo);
      return [
      { id: "task-ready", title: "Ready", issue_type: "task", status: "open", priority: 1, owner: null, assignee: "pi-workflow.dev", created_at: "", updated_at: "" },
      { id: "task-blocked", title: "Blocked", issue_type: "task", status: "open", priority: 1, owner: null, assignee: "pi-workflow.reviewer", created_at: "", updated_at: "" },
      ];
    },
    readyTasks: (repo) => {
      repoCalls.push(repo);
      return [
      { id: "task-ready", title: "Ready", issue_type: "task", status: "open", priority: 1, owner: null, assignee: "pi-workflow.dev", created_at: "", updated_at: "" },
      { id: "other-epic-task", title: "Other", issue_type: "task", status: "open", priority: 1, owner: null, assignee: "pi-workflow.dev", created_at: "", updated_at: "" },
      ];
    },
    ensureWorktree: (repo, epicId) => {
      repoCalls.push(repo);
      return ({
      commonDir: path.join(root, "repo", ".git"), repositoryRoot: path.join(root, "repo"), worktreeBase: root,
      worktreePath: worktree, branch: `epic/${epicId}`, branchRef: `refs/heads/epic/${epicId}`, epicId,
      created: true, reused: false, head: "a".repeat(40),
      });
    },
    listWorktrees: (repo) => {
      repoCalls.push(repo);
      return [{ path: worktree, head: "a".repeat(40), branchRef: "refs/heads/epic/epic-one", branch: "epic/epic-one", epicId: "epic-one", bare: false, detached: false, owned: true }];
    },
    resolveLayout: (_repo, epicId) => ({
      commonDir: path.join(root, "repo", ".git"), repositoryRoot: path.join(root, "repo"), worktreeBase: root,
      worktreePath: worktree, branch: `epic/${epicId}`, branchRef: `refs/heads/epic/${epicId}`, epicId,
    }),
    loadApi: async () => api,
    run: (command) => command === "pi"
      ? { status: 0, stdout: "0.84.1\n", stderr: "" }
      : { status: 0, stdout: "herdr 0.8.0\n", stderr: "" },
    env: {},
    delay: async () => {},
    readRunState: () => undefined,
    lifecycleLease: async (_cwd, fn) => await fn(),
    resolveAutopilot: (repo, epicId) => {
      const runtimeRoot = path.join(root, ".pi-workflow-runtime", epicId);
      return { repositoryRoot: repo, epicId, branch: `epic/${epicId}`, worktreeBase: root, worktreePath: worktree, runtimeRoot, statePath: path.join(runtimeRoot, "autopilot.json"), lockPath: path.join(runtimeRoot, "autopilot.lock") };
    },
    readAutopilot: () => undefined,
    controllerLease: async (autopilotContext, fn) => { fs.mkdirSync(autopilotContext.runtimeRoot, { recursive: true }); return await fn(); },
  };
  return { root, worktree, api, deps, calls, repoCalls };
}

function installAutopilotArtifact(f: ReturnType<typeof fixture>, phase: string, options: { controllerLease?: PaneCommandDeps["controllerLease"]; reads?: () => any } = {}): void {
  const runtimeRoot = path.join(f.root, ".pi-workflow-runtime", "epic-one");
  fs.mkdirSync(runtimeRoot, { recursive: true });
  fs.writeFileSync(path.join(runtimeRoot, "autopilot.json"), "authoritative artifact\n");
  const auto = { repositoryRoot: path.join(f.root, "repo"), epicId: "epic-one", branch: "epic/epic-one", worktreeBase: f.root, worktreePath: f.worktree, runtimeRoot, statePath: path.join(runtimeRoot, "autopilot.json"), lockPath: path.join(runtimeRoot, "autopilot.lock") };
  const state = { phase, revision: 9, ownerToken: "00000000-0000-4000-8000-000000000009" };
  f.deps.resolveAutopilot = () => auto;
  f.deps.readAutopilot = options.reads ?? (() => state as any);
  f.deps.controllerLease = options.controllerLease ?? (async (_context, fn) => await fn());
}

function makePaneIdleAndClosable(f: ReturnType<typeof fixture>): void {
  f.api.getProjectPaneStatus = async (options: any) => {
    f.calls.push(["status", options]);
    return { ok: true, data: {
      state: "open", projectRoot: f.worktree, ownership: "verified", safeToClose: true, trust: "human-verification-required",
      binding: { paneId: "pane-1", projectRoot: f.worktree }, runtime: { paneId: "pane-1", agentStatus: "idle", cwd: f.worktree },
    } };
  };
}
test("build validates preflight, opens one visible pane, checks status, and only displays ready child tasks", async () => {
  const f = fixture();
  try {
    const { ctx, notifications } = context(f.root);
    const results = await cmdPaneBuild(ctx, "epic-one", f.deps);
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, true);
    assert.deepEqual(results[0].readyTaskIds, ["task-ready"]);
    assert.deepEqual(f.calls[0], ["open", { cwd: f.worktree, focus: true }]);
    assert.equal(f.calls.some(([name]) => name === "close"), false);
    assert.match(notifications.at(-1)!.message, /human-verification-required/);
    assert.match(notifications.at(-1)!.message, /不会启动 role/);
    assert.ok(f.repoCalls.length > 0);
    assert.ok(f.repoCalls.every((repo) => repo === path.join(f.root, "repo")), JSON.stringify(f.repoCalls));
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("build requires exactly one epic in E41 normal mode", async () => {
  const f = fixture();
  try {
    const { ctx, notifications } = context(f.root);
    assert.deepEqual(await cmdPaneBuild(ctx, "epic-one epic-two", f.deps), []);
    assert.equal(f.calls.length, 0);
    assert.match(notifications.at(-1)!.message, /精确指定一个 epic/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("build-before-split binds canonical PRD/main baseline, opens visible pane, and persists planning state without Trust inference", async () => {
  const f = fixture();
  try {
    const repo = path.join(f.root, "repo"); const req = path.join(repo, ".workflow", "req");
    fs.mkdirSync(req, { recursive: true }); fs.writeFileSync(path.join(req, "state.json"), "{}\n"); fs.writeFileSync(path.join(req, "prd.md"), "# PRD\n");
    let stored: any;
    const baseline = "a".repeat(40); const prdSha = createHash("sha256").update("# PRD\n").digest("hex");
    const deps: any = {
      ...f.deps,
      children: () => [], readyTasks: () => [], readDeliveryManifest: () => undefined,
      workflowStates: () => [{ reqId: "req", name: "planning", repo, mode: "plan", createdAt: "now", epicId: "epic-one", subtaskIds: [] }],
      resolveAutopilot: () => ({ repositoryRoot: repo, epicId: "epic-one", branch: "epic/epic-one", worktreeBase: f.root, worktreePath: f.worktree, runtimeRoot: path.join(f.root, ".pi-workflow-runtime", "epic-one"), statePath: path.join(f.root, ".pi-workflow-runtime", "epic-one", "autopilot.json"), lockPath: path.join(f.root, ".pi-workflow-runtime", "epic-one", "autopilot.lock") }),
      readAutopilot: () => stored, writeAutopilot: (_context: any, state: any) => { stored = state; }, sha256: () => prdSha, gitHead: () => baseline,
      ensurePlanningWorktree: () => ({ ...f.deps.ensureWorktree(repo, "epic-one"), head: baseline }),
    };
    const { ctx, notifications } = context(f.root);
    const results = await cmdPaneBuild(ctx, "epic-one", deps);
    assert.equal(results[0].ok, true, results[0].error);
    const replay = await cmdPaneBuild(ctx, "epic-one", deps);
    assert.equal(replay[0].ok, true, replay[0].error);
    assert.equal(stored.phase, "planning-awaiting-split"); assert.equal(stored.planningBaseline, baseline); assert.equal(stored.prdSha256, prdSha);
    assert.equal(results[0].trust, "human-verification-required"); assert.match(notifications.at(-1)!.message, /人工确认 Trust 后运行 \/wf split/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
test("build-before-split publishes state before pane open and fails closed on state write/race", async () => {
  for (const mode of ["write-failure", "raced-state", "post-open-prd-drift"] as const) {
    const f = fixture();
    try {
      const repo = path.join(f.root, "repo"); const req = path.join(repo, ".workflow", "req"); fs.mkdirSync(req, { recursive: true });
      fs.writeFileSync(path.join(req, "state.json"), "{}\n"); fs.writeFileSync(path.join(req, "prd.md"), "# PRD\n");
      const prdSha = createHash("sha256").update("# PRD\n").digest("hex"); const baseline = "a".repeat(40); let stored: any; let openSawState = false; let prdDrifted = false;
      const deps: any = { ...f.deps, children: () => [], readyTasks: () => [], readDeliveryManifest: () => undefined,
        workflowStates: () => [{ reqId: "req", name: "planning", repo, mode: "plan", createdAt: "now", epicId: "epic-one", subtaskIds: [] }],
        resolveAutopilot: () => ({ repositoryRoot: repo, epicId: "epic-one", branch: "epic/epic-one", worktreeBase: f.root, worktreePath: f.worktree, runtimeRoot: path.join(f.root, ".pi-workflow-runtime", "epic-one"), statePath: path.join(f.root, ".pi-workflow-runtime", "epic-one", "autopilot.json"), lockPath: path.join(f.root, ".pi-workflow-runtime", "epic-one", "autopilot.lock") }),
        readAutopilot: () => stored, writeAutopilot: (_c: any, state: any) => { if (mode === "write-failure") throw new Error("state fsync failed"); stored = mode === "raced-state" ? { ...state, ownerToken: "11111111-1111-4111-8111-111111111111" } : state; },
        sha256: () => prdDrifted ? "c".repeat(64) : prdSha, gitHead: () => baseline, branchHead: () => baseline, ensurePlanningWorktree: () => ({ ...f.deps.ensureWorktree(repo, "epic-one"), head: baseline }),
        loadApi: async () => { f.api.openProjectPane = async (request: any) => { f.calls.push(["open", request]); openSawState = !!stored; if (mode === "post-open-prd-drift") prdDrifted = true; return { ok: true, data: { disposition: "opened", projectRoot: f.worktree, binding: { paneId: "pane-1", projectRoot: f.worktree, herdrVersion: "herdr 0.8.0" } } }; }; return f.api; },
      };
      const result = await cmdPaneBuild(context(f.root).ctx, "epic-one", deps);
      assert.equal(result[0].ok, false, mode);
      if (mode === "write-failure") assert.equal(f.calls.some(([name]) => name === "open"), false);
      else if (mode === "raced-state") assert.equal(f.calls.some(([name]) => name === "open"), false);
      else { assert.equal(openSawState, true); assert.match(result[0].error ?? "", /after pane open/); }
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});
test("build requires explicit epics and fails before mutation on runtime version drift", async () => {
  const f = fixture();
  try {
    const missing = context(f.root);
    assert.deepEqual(await cmdPaneBuild(missing.ctx, "", f.deps), []);
    assert.equal(f.calls.length, 0);

    const drift = context(f.root);
    const results = await cmdPaneBuild(drift.ctx, "epic-one", { ...f.deps, env: { WF_PI_RUNTIME_VERSION: "0.85.0" } });
    assert.deepEqual(results, []);
    assert.equal(f.calls.length, 0);
    assert.match(drift.notifications.at(-1)!.message, /仅验证 Pi 0\.84\.1/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("build rejects ready tasks without canonical role assignees before creating a worktree or pane", async () => {
  const f = fixture();
  try {
    f.deps.readyTasks = () => [{ id: "task-ready", title: "Ready", issue_type: "task", status: "open", priority: 1, owner: null, assignee: null, created_at: "", updated_at: "" }];
    let ensured = false;
    f.deps.ensureWorktree = () => { ensured = true; throw new Error("must not run"); };
    const { ctx } = context(f.root);
    const results = await cmdPaneBuild(ctx, "epic-one", f.deps);
    assert.equal(results[0].ok, false);
    assert.match(results[0].error!, /canonical pi-workflow role/);
    assert.equal(ensured, false);
    assert.equal(f.calls.some(([name]) => name === "open"), false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("status reports worktree, branch, runtime, trust, ready tasks, and latest role run", async () => {
  const f = fixture();
  try {
    const artifactDir = path.join(f.root, ".pi-workflow-runtime", "epic-one", "runs", "run-1");
    fs.mkdirSync(artifactDir, { recursive: true });
    fs.writeFileSync(path.join(artifactDir, "response.json"), JSON.stringify({
      requestId: "run-1", status: "completed", runId: "child-1", model: "provider/model:high", usage: { turns: 3 },
    }));
    f.deps.readRunState = () => ({
      schemaVersion: 1, revision: 2, ownerToken: "00000000-0000-4000-8000-000000000001", epicId: "epic-one",
      runId: "run-1", taskId: "task-ready", kind: "dev", agent: "pi-workflow.dev", status: "awaiting-integration",
      worktreePath: f.worktree, repositoryRoot: path.join(f.root, "repo"), baseCommit: "a".repeat(40),
      artifactDir, startedAt: "now", updatedAt: "now", childRunId: "child-1",
    });
    const { ctx, notifications } = context(f.root);
    const results = await cmdPaneStatus(ctx, "epic-one", f.deps);
    assert.equal(results[0].ok, true, results[0].error);
    assert.equal(results[0].paneState, "open");
    assert.equal(results[0].agentStatus, "blocked");
    assert.equal(results[0].trust, "human-verification-required");
    assert.equal(results[0].runId, "run-1");
    assert.equal(results[0].runStatus, "awaiting-integration");
    assert.equal(results[0].receiptStatus, "completed");
    assert.equal(results[0].receiptTurns, 3);
    assert.match(notifications.at(-1)!.message, /run:run-1 task=task-ready kind=dev/);
    assert.match(notifications.at(-1)!.message, /receipt:status=completed child=child-1/);
    assert.match(notifications.at(-1)!.message, /safeToClose=false/);
    assert.match(notifications.at(-1)!.message, /task-ready/);
    assert.doesNotMatch(notifications.at(-1)!.message, /other-epic-task/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("autopilot close rejects non-complete phases even when terminal run and pane are idle", async () => {
  for (const phase of ["running", "prepared-awaiting-go", "awaiting-human"] as const) {
    const f = fixture();
    try {
      makePaneIdleAndClosable(f); installAutopilotArtifact(f, phase);
      const results = await cmdPaneClose(context(f.root).ctx, "epic-one", f.deps);
      assert.equal(results[0].ok, false, phase); assert.match(results[0].error ?? "", /requires complete-awaiting-close/);
      assert.equal(f.calls.some(([name]) => name === "status" || name === "close"), false);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test("autopilot close accepts exact complete state under controller then pane lease", async () => {
  const f = fixture(); const order: string[] = [];
  try {
    makePaneIdleAndClosable(f);
    const lifecycle = f.deps.lifecycleLease; f.deps.lifecycleLease = async (cwd, fn) => { order.push("pane"); return lifecycle(cwd, fn); };
    installAutopilotArtifact(f, "complete-awaiting-close", { controllerLease: async (_context, fn) => { order.push("controller"); return await fn(); } });
    const results = await cmdPaneClose(context(f.root).ctx, "epic-one", f.deps);
    assert.equal(results[0].ok, true, results[0].error); assert.deepEqual(order, ["controller", "pane"]);
    assert.deepEqual(f.calls.at(-1), ["close", { cwd: f.worktree, requireIdle: true }]);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("autopilot close rejects held controller lease, unreadable artifact, and phase race without pane mutation", async () => {
  for (const mode of ["held", "unreadable", "race"] as const) {
    const f = fixture(); let reads = 0;
    try {
      makePaneIdleAndClosable(f);
      if (mode === "held") installAutopilotArtifact(f, "complete-awaiting-close", { controllerLease: async () => { throw new Error("controller run already leased"); } });
      else if (mode === "unreadable") installAutopilotArtifact(f, "complete-awaiting-close", { reads: () => { throw new Error("autopilot JSON malformed"); } });
      else installAutopilotArtifact(f, "complete-awaiting-close", { reads: () => ({ phase: ++reads < 3 ? "complete-awaiting-close" : "running", revision: reads < 3 ? 9 : 10, ownerToken: "00000000-0000-4000-8000-000000000009" }) as any });
      const results = await cmdPaneClose(context(f.root).ctx, "epic-one", f.deps);
      assert.equal(results[0].ok, false, mode);
      assert.match(results[0].error ?? "", mode === "held" ? /already leased/ : mode === "unreadable" ? /malformed/ : /phase changed/);
      assert.equal(f.calls.some(([name]) => name === "close"), false, mode);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test("legacy close rejects autopilot publication racing pane lifecycle/pre-close reads", async () => {
  for (const mode of ["pane-lease-running", "pane-lease-malformed", "after-status-running", "after-status-malformed"] as const) {
    const f = fixture();
    try {
      makePaneIdleAndClosable(f);
      const statePath = path.join(f.root, ".pi-workflow-runtime", "epic-one", "autopilot.json");
      const publish = (): void => fs.writeFileSync(statePath, mode.endsWith("malformed") ? "{malformed\n" : '{"phase":"running"}\n');
      if (mode.startsWith("pane-lease")) {
        f.deps.lifecycleLease = async (_cwd, fn) => { publish(); return await fn(); };
      } else {
        const getStatus = f.api.getProjectPaneStatus;
        f.api.getProjectPaneStatus = async (options: any) => { const result = await getStatus(options); publish(); return result; };
      }
      const results = await cmdPaneClose(context(f.root).ctx, "epic-one", f.deps);
      assert.equal(results[0].ok, false, mode);
      assert.match(results[0].error ?? "", /artifact appeared/);
      assert.equal(f.calls.filter(([name]) => name === "close").length, 0, mode);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test("legacy close without autopilot artifact remains accepted", async () => {
  const f = fixture(); const order: string[] = [];
  try {
    makePaneIdleAndClosable(f);
    const controller = f.deps.controllerLease!; f.deps.controllerLease = async (autopilotContext, fn) => { order.push("controller"); return controller(autopilotContext, fn); };
    const lifecycle = f.deps.lifecycleLease; f.deps.lifecycleLease = async (cwd, fn) => { order.push("pane"); return lifecycle(cwd, fn); };
    const statePath = path.join(f.root, ".pi-workflow-runtime", "epic-one", "autopilot.json");
    const results = await cmdPaneClose(context(f.root).ctx, "epic-one", f.deps);
    assert.equal(results[0].ok, true, results[0].error); assert.equal(f.calls.some(([name]) => name === "close"), true);
    assert.deepEqual(order, ["controller", "pane"]); assert.equal(fs.existsSync(statePath), false);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
test("close rejects running/paused/partial/integration blockers before public pane idle status", async () => {
  for (const status of ["running", "paused", "awaiting-integration", "partial-cleanup", "integration-failed"] as const) {
    const f = fixture();
    try {
      f.deps.readRunState = () => ({
        schemaVersion: 1, revision: 1, ownerToken: "00000000-0000-4000-8000-000000000001", epicId: "epic-one",
        runId: `run-${status}`, taskId: "task-ready", kind: "dev", agent: "pi-workflow.dev", status,
        worktreePath: f.worktree, repositoryRoot: path.join(f.root, "repo"), baseCommit: "a".repeat(40),
        artifactDir: path.join(f.root, "runtime", status), startedAt: "now", updatedAt: "now",
      });
      const results = await cmdPaneClose(context(f.root).ctx, "epic-one", f.deps);
      assert.equal(results[0].ok, false, status);
      assert.match(results[0].error ?? "", /active run 阻止 pane close/);
      assert.equal(f.calls.some(([name]) => name === "status" || name === "close"), false, status);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test("close is explicit, preflights open verified idle identity, passes requireIdle, and preserves worktree on races", async () => {
  const f = fixture();
  try {
    const missing = context(f.root);
    assert.deepEqual(await cmdPaneClose(missing.ctx, "", f.deps), []);
    assert.equal(f.calls.length, 0);

    const blocked = context(f.root);
    const blockedResults = await cmdPaneClose(blocked.ctx, "epic-one", f.deps);
    assert.equal(blockedResults[0].ok, false);
    assert.match(blockedResults[0].error!, /close precondition/);
    assert.equal(f.calls.some(([name]) => name === "close"), false);
    assert.equal(fs.existsSync(f.worktree), true);

    f.deps.readRunState = () => ({
      schemaVersion: 1, revision: 3, ownerToken: "00000000-0000-4000-8000-000000000001", epicId: "epic-one",
      runId: "terminal-review", taskId: "task-ready", kind: "review", agent: "pi-workflow.reviewer", status: "completed",
      worktreePath: f.worktree, repositoryRoot: path.join(f.root, "repo"), baseCommit: "a".repeat(40), commitSha: "b".repeat(40),
      artifactDir: path.join(f.root, "runtime", "terminal-review"), startedAt: "now", updatedAt: "now",
    });
    f.api.getProjectPaneStatus = async (options: any) => {
      f.calls.push(["status", options]);
      return { ok: true, data: {
        state: "open", projectRoot: f.worktree, ownership: "verified", safeToClose: true, trust: "human-verification-required",
        binding: { paneId: "pane-1", projectRoot: f.worktree }, runtime: { paneId: "pane-1", agentStatus: "idle", cwd: f.worktree },
      } };
    };
    f.api.closeProjectPane = async (options: any) => {
      f.calls.push(["close", options]);
      return { ok: false, error: { code: "PANE_NOT_IDLE", message: "pane raced back to working" } };
    };
    const raced = context(f.root);
    const results = await cmdPaneClose(raced.ctx, "epic-one", f.deps);
    assert.equal(results[0].ok, false);
    assert.match(results[0].error!, /PANE_NOT_IDLE/);
    assert.deepEqual(f.calls.at(-1), ["close", { cwd: f.worktree, requireIdle: true }]);
    assert.equal(fs.existsSync(f.worktree), true);
    assert.match(raced.notifications.at(-1)!.message, /fail-closed/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("close rejects absent/stale bindings and non-closed dispositions", async () => {
  const f = fixture();
  try {
    f.api.getProjectPaneStatus = async () => ({ ok: true, data: { state: "absent", projectRoot: f.worktree, ownership: "unknown", safeToClose: true, trust: "human-verification-required" } });
    const absent = await cmdPaneClose(context(f.root).ctx, "epic-one", f.deps);
    assert.equal(absent[0].ok, false);
    assert.match(absent[0].error!, /close precondition/);

    f.api.getProjectPaneStatus = async () => ({ ok: true, data: {
      state: "open", projectRoot: f.worktree, ownership: "verified", safeToClose: true, trust: "human-verification-required",
      binding: { paneId: "pane-1", projectRoot: f.worktree }, runtime: { paneId: "pane-1", agentStatus: "idle" },
    } });
    f.api.closeProjectPane = async () => ({ ok: true, data: { disposition: "stale-binding-removed", binding: { paneId: "pane-1", projectRoot: f.worktree } } });
    const stale = await cmdPaneClose(context(f.root).ctx, "epic-one", f.deps);
    assert.equal(stale[0].ok, false);
    assert.match(stale[0].error!, /close postcondition/);
    assert.equal(fs.existsSync(f.worktree), true);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("preflight loads only public API v1 after exact tested Pi/Herdr versions", async () => {
  const f = fixture();
  try {
    const result = await paneRuntimePreflight(f.deps);
    assert.equal(result.piVersion, "0.84.1");
    assert.equal(result.herdrVersion, "0.8.0");
    assert.equal(result.api, f.api);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("build command source contains no role launch or managed fanout path", () => {
  const source = fs.readFileSync(new URL("../extensions/workflow/commands/panes.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /workflowScript/);
  assert.doesNotMatch(source, /worktree\s*:\s*true/);
  assert.doesNotMatch(source, /\bsubagent\s*\(/);
  assert.doesNotMatch(source, /\.sendUserMessage\s*\(/);
  assert.match(source, /cmdPaneClose[\s\S]*deps\.lifecycleLease\(layout\.worktreePath[\s\S]*deps\.readRunState[\s\S]*getProjectPaneStatus[\s\S]*closeProjectPane/);
});
