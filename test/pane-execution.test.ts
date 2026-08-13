import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { ensureEpicWorktree } from "../extensions/workflow/epic-worktrees.ts";
import {
  createPaneRunState,
  paneRunBlocksClose,
  readPaneRunState,
  isCurrentOwnedEpicPaneRoot,
  resolveCurrentEpicPane,
  updatePaneRunState,
  withPaneLifecycleLease,
  writePaneRunState,
} from "../extensions/workflow/pane-execution.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function repoFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-pane-context-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "WF Test");
  git(repo, "config", "user.email", "wf@example.invalid");
  fs.writeFileSync(path.join(repo, "file.txt"), "base\n");
  git(repo, "add", "file.txt");
  git(repo, "commit", "-m", "base");
  return { root, repo };
}

test("resolves only deterministic owned epic worktrees and keeps runtime state outside the pane root", () => {
  const f = repoFixture();
  try {
    const worktree = ensureEpicWorktree(f.repo, "epic-123");
    const context = resolveCurrentEpicPane(worktree.worktreePath);
    assert.equal(context.epicId, "epic-123");
    assert.equal(context.repositoryRoot, fs.realpathSync(f.repo));
    assert.equal(context.worktreePath, fs.realpathSync(worktree.worktreePath));
    assert.equal(context.branch, "epic/epic-123");
    assert.equal(context.runtimeRoot.startsWith(`${context.worktreePath}${path.sep}`), false);
    assert.equal(context.runtimeRoot, path.join(worktree.worktreeBase, ".pi-workflow-runtime", "epic-123"));
    assert.throws(() => resolveCurrentEpicPane(f.repo), /Current branch is not epic/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("owned-pane probe is root-exact and fails safe outside pane roots", () => {
  const f = repoFixture();
  try {
    const worktree = ensureEpicWorktree(f.repo, "epic-probe");
    assert.equal(isCurrentOwnedEpicPaneRoot(worktree.worktreePath), true);
    assert.equal(isCurrentOwnedEpicPaneRoot(f.repo), false);
    const nested = path.join(worktree.worktreePath, "nested");
    fs.mkdirSync(nested);
    assert.equal(isCurrentOwnedEpicPaneRoot(nested), false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
test("atomically persists strict run state and classifies close blockers", () => {
  const f = repoFixture();
  try {
    const worktree = ensureEpicWorktree(f.repo, "epic-456");
    const context = resolveCurrentEpicPane(worktree.worktreePath);
    const artifactDir = path.join(context.runsRoot, "run-1");
    const running = createPaneRunState(context, {
      runId: "run-1",
      taskId: "epic-456.1",
      kind: "dev",
      agent: "pi-workflow.dev",
      baseCommit: git(worktree.worktreePath, "rev-parse", "HEAD"),
      artifactDir,
    });
    writePaneRunState(context, running);
    assert.deepEqual(readPaneRunState(context), running);
    assert.equal(paneRunBlocksClose(running), true);
    const competing = createPaneRunState(context, {
      runId: "run-2", taskId: "epic-456.2", kind: "dev", agent: "pi-workflow.dev",
      baseCommit: running.baseCommit, artifactDir: path.join(context.runsRoot, "run-2"),
    });
    assert.throws(() => writePaneRunState(context, competing), /already has active run/);
    assert.throws(() => writePaneRunState(context, { ...running, revision: 2, taskId: "epic-456.other", status: "paused" }), /immutable metadata changed/);
    assert.throws(() => writePaneRunState(context, { ...running, patchPath: path.join(context.runtimeRoot, "outside.patch") }), /invalid pane run state/i);
    fs.mkdirSync(context.runtimeRoot, { recursive: true });
    fs.writeFileSync(context.lockPath, "other\n");
    assert.throws(() => writePaneRunState(context, running), /state is locked/);
    fs.rmSync(context.lockPath, { force: true });
    const awaiting = updatePaneRunState(context, running, { status: "awaiting-integration" });
    assert.equal(paneRunBlocksClose(awaiting), true);
    const integrated = updatePaneRunState(context, awaiting, { status: "completed", commitSha: "a".repeat(40) });
    assert.equal(integrated.revision, 3);
    assert.equal(readPaneRunState(context)?.status, "completed");
    assert.equal(paneRunBlocksClose(integrated), false);
    assert.throws(() => updatePaneRunState(context, awaiting, { status: "paused" }), /CAS failed/);
    assert.throws(() => writePaneRunState(context, { ...integrated, revision: 4, status: "running" }), /cannot transition/);
    const forged = { ...context, runtimeRoot: path.join(context.worktreePath, ".runtime") };
    assert.throws(() => readPaneRunState(forged), /canonical external layout/);
    fs.writeFileSync(context.statePath, "{}\n");
    assert.throws(() => readPaneRunState(context), /Invalid or foreign/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("lifecycle lease serializes close against run reservation and cannot be stolen", async () => {
  const f = repoFixture();
  try {
    const worktree = ensureEpicWorktree(f.repo, "epic-lease");
    const context = resolveCurrentEpicPane(worktree.worktreePath);
    let release!: () => void;
    const held = withPaneLifecycleLease(context, () => new Promise<void>((resolve) => { release = resolve; }));
    const leasePath = path.join(context.runtimeRoot, "lifecycle.lock");
    while (!fs.existsSync(leasePath)) await new Promise((resolve) => setTimeout(resolve, 5));
    await assert.rejects(withPaneLifecycleLease(context, async () => {}), /already reserved/);
    assert.equal(fs.existsSync(leasePath), true, "failed contender must not remove the live lifecycle lease");
    release();
    await held;
    assert.equal(fs.existsSync(leasePath), false);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("rejects symlink-redirection of the external runtime root", () => {
  const f = repoFixture();
  try {
    const worktree = ensureEpicWorktree(f.repo, "epic-789");
    const context = resolveCurrentEpicPane(worktree.worktreePath);
    const redirected = path.join(context.worktreePath, ".redirected-runtime");
    fs.mkdirSync(redirected);
    fs.symlinkSync(redirected, path.join(context.worktreeBase, ".pi-workflow-runtime"));
    assert.throws(() => readPaneRunState(context), /canonical external layout/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("rejects symlink-redirection of the runs artifact root", () => {
  const f = repoFixture();
  try {
    const worktree = ensureEpicWorktree(f.repo, "epic-790");
    const context = resolveCurrentEpicPane(worktree.worktreePath);
    fs.mkdirSync(context.runtimeRoot, { recursive: true });
    const redirected = path.join(context.worktreePath, ".redirected-runs");
    fs.mkdirSync(redirected);
    fs.symlinkSync(redirected, context.runsRoot);
    assert.throws(() => readPaneRunState(context), /canonical external layout/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
