import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { ensureEpicWorktree } from "../extensions/workflow/epic-worktrees.ts";
import { cmdPaneVerify, readPaneVerifyCommand, writePaneVerifyCommand } from "../extensions/workflow/pane-config.ts";
import { resolveCurrentEpicPane } from "../extensions/workflow/pane-execution.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-pane-config-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "WF Test");
  git(repo, "config", "user.email", "wf@example.invalid");
  fs.writeFileSync(path.join(repo, "file.txt"), "base\n");
  git(repo, "add", "file.txt");
  git(repo, "commit", "-m", "base");
  const worktree = ensureEpicWorktree(repo, "epic-config");
  return { root, repo, worktree: worktree.worktreePath, context: resolveCurrentEpicPane(worktree.worktreePath) };
}

test("writes and reads a safe external pane verify command", () => {
  const f = fixture();
  try {
    assert.equal(readPaneVerifyCommand(f.context), undefined);
    assert.equal(writePaneVerifyCommand(f.context, "npm test && npm run typecheck"), "npm test && npm run typecheck");
    assert.equal(readPaneVerifyCommand(f.context), "npm test && npm run typecheck");
    assert.equal(f.context.runtimeRoot.startsWith(`${f.worktree}${path.sep}`), false);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("rejects destructive commands and symlinked config artifacts", () => {
  const f = fixture();
  try {
    assert.throws(() => writePaneVerifyCommand(f.context, "git reset --hard HEAD"), /verify command rejected/);
    fs.mkdirSync(f.context.runtimeRoot, { recursive: true });
    const heldLock = path.join(f.context.runtimeRoot, "config.lock");
    fs.writeFileSync(heldLock, "other writer\n");
    assert.throws(() => writePaneVerifyCommand(f.context, "npm test"), /EEXIST/);
    assert.equal(fs.readFileSync(heldLock, "utf8"), "other writer\n");
    fs.rmSync(heldLock);
    const target = path.join(f.worktree, "redirected.json");
    fs.writeFileSync(target, "{}\n");
    fs.symlinkSync(target, path.join(f.context.runtimeRoot, "config.json"));
    assert.throws(() => readPaneVerifyCommand(f.context), /unsafe pane config/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("/wf verify saves in owned pane root and reports current value", () => {
  const f = fixture();
  try {
    const notifications: Array<{ message: string; level: string }> = [];
    const ctx = { cwd: f.worktree, ui: { notify: (message: string, level: string) => notifications.push({ message, level }) } } as any;
    assert.equal(cmdPaneVerify(ctx, "npm test"), "npm test");
    assert.equal(cmdPaneVerify(ctx, ""), "npm test");
    assert.match(notifications[0].message, /saved:npm test/);
    assert.match(notifications[1].message, /pane verify command:npm test/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
