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

function fixture(): { root: string; worktree: string; api: any; deps: PaneCommandDeps; calls: any[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-pane-commands-"));
  const worktree = path.join(root, "epic-one");
  fs.mkdirSync(worktree);
  const calls: any[] = [];
  const api = {
    PROJECT_PANES_API_VERSION: 1 as const,
    async openProjectPane(options: any) {
      calls.push(["open", options]);
      return { ok: true, data: { disposition: "opened", binding: { paneId: "pane-1", herdrVersion: "herdr 0.8.0" } } };
    },
    async getProjectPaneStatus(options: any) {
      calls.push(["status", options]);
      return { ok: true, data: {
        state: "open", ownership: "verified", safeToClose: false, trust: "human-verification-required",
        binding: { paneId: "pane-1" }, runtime: { paneId: "pane-1", agentStatus: "blocked", cwd: worktree },
      } };
    },
    async closeProjectPane(options: any) {
      calls.push(["close", options]);
      return { ok: true, data: { disposition: "closed", trust: "human-verification-required" } };
    },
  };
  const deps: PaneCommandDeps = {
    showEpic: (_repo, id) => ({ id, title: "Epic One", issue_type: "epic", status: "open", priority: 1, owner: null, created_at: "", updated_at: "" }),
    children: () => [
      { id: "task-ready", title: "Ready", issue_type: "task", status: "open", priority: 1, owner: null, assignee: "pi-workflow.dev", created_at: "", updated_at: "" },
      { id: "task-blocked", title: "Blocked", issue_type: "task", status: "open", priority: 1, owner: null, assignee: "pi-workflow.reviewer", created_at: "", updated_at: "" },
    ],
    readyTasks: () => [
      { id: "task-ready", title: "Ready", issue_type: "task", status: "open", priority: 1, owner: null, assignee: "pi-workflow.dev", created_at: "", updated_at: "" },
      { id: "other-epic-task", title: "Other", issue_type: "task", status: "open", priority: 1, owner: null, created_at: "", updated_at: "" },
    ],
    ensureWorktree: (_repo, epicId) => ({
      commonDir: path.join(root, "repo", ".git"), repositoryRoot: path.join(root, "repo"), worktreeBase: root,
      worktreePath: worktree, branch: `epic/${epicId}`, branchRef: `refs/heads/epic/${epicId}`, epicId,
      created: true, reused: false, head: "a".repeat(40),
    }),
    listWorktrees: () => [{ path: worktree, head: "a".repeat(40), branchRef: "refs/heads/epic/epic-one", branch: "epic/epic-one", epicId: "epic-one", bare: false, detached: false, owned: true }],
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
  };
  return { root, worktree, api, deps, calls };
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

test("status reports worktree, branch, runtime, trust, and ready tasks", async () => {
  const f = fixture();
  try {
    const { ctx, notifications } = context(f.root);
    const results = await cmdPaneStatus(ctx, "epic-one", f.deps);
    assert.equal(results[0].ok, true);
    assert.equal(results[0].paneState, "open");
    assert.equal(results[0].agentStatus, "blocked");
    assert.equal(results[0].trust, "human-verification-required");
    assert.match(notifications.at(-1)!.message, /safeToClose=false/);
    assert.match(notifications.at(-1)!.message, /task-ready/);
    assert.doesNotMatch(notifications.at(-1)!.message, /other-epic-task/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("close is explicit, passes requireIdle, fails closed on blocked/unknown status, and preserves worktree", async () => {
  const f = fixture();
  try {
    const missing = context(f.root);
    assert.deepEqual(await cmdPaneClose(missing.ctx, "", f.deps), []);
    assert.equal(f.calls.length, 0);

    f.api.closeProjectPane = async (options: any) => {
      f.calls.push(["close", options]);
      return { ok: false, error: { code: "PANE_NOT_IDLE", message: "pane is blocked" } };
    };
    const blocked = context(f.root);
    const results = await cmdPaneClose(blocked.ctx, "epic-one", f.deps);
    assert.equal(results[0].ok, false);
    assert.match(results[0].error!, /PANE_NOT_IDLE/);
    assert.deepEqual(f.calls.at(-1), ["close", { cwd: f.worktree, requireIdle: true }]);
    assert.equal(fs.existsSync(f.worktree), true);
    assert.match(blocked.notifications.at(-1)!.message, /fail-closed/);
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
});
