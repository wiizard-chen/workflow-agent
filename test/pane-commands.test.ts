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
  };
  return { root, worktree, api, deps, calls, repoCalls };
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
