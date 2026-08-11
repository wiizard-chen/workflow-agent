import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  ensureEpicWorktree,
  ensureBoundEpicWorktree,
  createFreshEpicWorktree,
  EpicWorktreeError,
  listEpicWorktrees,
  resolveEpicWorktreeLayout,
} from "../extensions/workflow/epic-worktrees.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function createRepository(): { root: string; repo: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-epic-worktrees-"));
  const repo = path.join(root, "sample-repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.email", "wf-test@example.invalid");
  git(repo, "config", "user.name", "WF Test");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "baseline\n");
  git(repo, "add", "tracked.txt");
  git(repo, "commit", "-m", "baseline");
  return { root, repo };
}

function expectCode(fn: () => unknown, code: string): EpicWorktreeError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof EpicWorktreeError);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`Expected EpicWorktreeError ${code}`);
}

test("creates and reuses a deterministic external epic worktree without mutating dirty main worktree state", () => {
  const { root, repo } = createRepository();
  try {
    fs.appendFileSync(path.join(repo, "tracked.txt"), "dirty\n");
    fs.writeFileSync(path.join(repo, "untracked.txt"), "leave me\n");
    const beforeStatus = git(repo, "status", "--porcelain=v1", "--untracked-files=all");
    const beforeHead = git(repo, "rev-parse", "HEAD");

    const canonicalRoot = fs.realpathSync(root);
    const layout = resolveEpicWorktreeLayout(repo, "workflow-agent-c2b.32");
    assert.equal(layout.worktreeBase, path.join(canonicalRoot, ".wf", "sample-repo"));
    assert.equal(layout.worktreePath, path.join(canonicalRoot, ".wf", "sample-repo", "workflow-agent-c2b.32"));
    assert.equal(layout.branch, "epic/workflow-agent-c2b.32");

    const created = ensureEpicWorktree(repo, "workflow-agent-c2b.32");
    assert.equal(created.created, true);
    assert.equal(created.reused, false);
    assert.equal(fs.realpathSync(created.worktreePath), created.worktreePath);
    assert.equal(git(created.worktreePath, "branch", "--show-current"), created.branch);
    assert.equal(git(created.worktreePath, "rev-parse", "HEAD"), beforeHead);

    const reused = ensureEpicWorktree(repo, "workflow-agent-c2b.32");
    assert.equal(reused.created, false);
    assert.equal(reused.reused, true);
    assert.equal(reused.worktreePath, created.worktreePath);
    assert.equal(reused.head, created.head);

    assert.equal(git(repo, "status", "--porcelain=v1", "--untracked-files=all"), beforeStatus);
    assert.equal(git(repo, "rev-parse", "HEAD"), beforeHead);

    const records = listEpicWorktrees(repo);
    const owned = records.find((record) => record.epicId === "workflow-agent-c2b.32");
    assert.ok(owned);
    assert.equal(owned.owned, true);
    assert.equal(owned.path, created.worktreePath);
    assert.equal(owned.branch, created.branch);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("fails closed for deterministic path conflicts and branches attached elsewhere", () => {
  const { root, repo } = createRepository();
  try {
    const pathLayout = resolveEpicWorktreeLayout(repo, "path-conflict");
    fs.mkdirSync(pathLayout.worktreePath, { recursive: true });
    expectCode(() => ensureEpicWorktree(repo, "path-conflict"), "PATH_CONFLICT");

    const symlinkLayout = resolveEpicWorktreeLayout(repo, "dangling-link");
    fs.symlinkSync(path.join(root, "missing-target"), symlinkLayout.worktreePath);
    expectCode(() => ensureEpicWorktree(repo, "dangling-link"), "PATH_CONFLICT");

    const foreignPath = path.join(root, "foreign-worktree");
    git(repo, "worktree", "add", "-b", "epic/branch-conflict", foreignPath, "HEAD");
    const branchError = expectCode(() => ensureEpicWorktree(repo, "branch-conflict"), "BRANCH_ATTACHED_ELSEWHERE");
    assert.equal(branchError.details.actualPath, fs.realpathSync(foreignPath));

    const records = listEpicWorktrees(repo);
    const foreign = records.find((record) => record.epicId === "branch-conflict");
    assert.ok(foreign);
    assert.equal(foreign.owned, false);

    const stale = ensureEpicWorktree(repo, "stale-record");
    fs.rmSync(stale.worktreePath, { recursive: true, force: true });
    const staleRecord = listEpicWorktrees(repo).find((record) => record.epicId === "stale-record");
    assert.ok(staleRecord);
    assert.equal(staleRecord.owned, true);
    expectCode(() => ensureEpicWorktree(repo, "stale-record"), "STALE_WORKTREE_RECORD");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("supports an explicit test root and rejects unsafe epic identifiers", () => {
  const { root, repo } = createRepository();
  try {
    const override = path.join(root, "custom-epics");
    const canonicalOverride = path.join(fs.realpathSync(root), "custom-epics");
    const created = ensureEpicWorktree(repo, "safe-id", { worktreeRoot: override });
    assert.equal(created.worktreePath, path.join(canonicalOverride, "safe-id"));
    assert.equal(listEpicWorktrees(repo, { worktreeRoot: override }).find((record) => record.epicId === "safe-id")?.owned, true);
    expectCode(() => ensureEpicWorktree(repo, "../escape", { worktreeRoot: override }), "INVALID_EPIC_ID");
    for (const invalid of ["..", ".hidden", "a..b", "a.", "a.lock"]) {
      expectCode(() => ensureEpicWorktree(repo, invalid, { worktreeRoot: override }), "INVALID_EPIC_ID");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("fresh delivery bind uses atomic -b and rejects a foreign ref race", () => {
  const { root, repo } = createRepository();
  try {
    const layout = resolveEpicWorktreeLayout(repo, "race");
    const baseline = git(repo, "rev-parse", "HEAD");
    let raced = false;
    const wrappedGit = (cwd: string, args: string[]) => {
      if (!raced && args[0] === "worktree" && args[1] === "add" && args[2] === "-b") {
        raced = true;
        git(repo, "update-ref", layout.branchRef, baseline);
      }
      try {
        const stdout = execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        return { status: 0, stdout, stderr: "" };
      } catch (error: any) {
        return { status: error.status ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? String(error) };
      }
    };
    assert.throws(() => createFreshEpicWorktree(repo, "race", baseline, { git: wrappedGit }), (error: unknown) => error instanceof EpicWorktreeError && error.code === "GIT_COMMAND_FAILED");
    assert.equal(raced, true);
    assert.equal(git(repo, "show-ref", "--verify", "--quiet", layout.branchRef), "");
    assert.equal(fs.existsSync(layout.worktreePath), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("bound worktree recreation attaches an existing branch and refuses a deleted branch", () => {
  const { root, repo } = createRepository();
  try {
    const baseline = git(repo, "rev-parse", "HEAD");
    const created = createFreshEpicWorktree(repo, "bound", baseline);
    const branch = created.branch;
    git(repo, "worktree", "remove", "--force", created.worktreePath);
    const recreated = ensureBoundEpicWorktree(repo, "bound");
    assert.equal(recreated.created, true);
    assert.equal(git(recreated.worktreePath, "branch", "--show-current"), branch);
    git(repo, "worktree", "remove", "--force", recreated.worktreePath);
    git(repo, "update-ref", "-d", created.branchRef);
    assert.throws(() => ensureBoundEpicWorktree(repo, "bound"), (error: unknown) => error instanceof EpicWorktreeError && error.code === "WORKTREE_IDENTITY_MISMATCH");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
