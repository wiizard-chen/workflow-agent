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
  fs.writeFileSync(path.join(repo, "gate.test.js"), "const test=require('node:test');test('gate',()=>{});\n");
  git(repo, "add", "file.txt", "gate.test.js");
  git(repo, "commit", "-m", "base");
  const worktree = ensureEpicWorktree(repo, "epic-config");
  return { root, repo, worktree: worktree.worktreePath, context: resolveCurrentEpicPane(worktree.worktreePath) };
}

test("writes and reads a safe external pane verify command", () => {
  const f = fixture();
  try {
    assert.equal(readPaneVerifyCommand(f.context), undefined);
    assert.equal(writePaneVerifyCommand(f.context, "node --test gate.test.js"), "node --test gate.test.js");
    assert.equal(readPaneVerifyCommand(f.context), "node --test gate.test.js");
    assert.equal(f.context.runtimeRoot.startsWith(`${f.worktree}${path.sep}`), false);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("saved pane verify command remains valid as implementation commits advance", () => {
  const f = fixture();
  try {
    writePaneVerifyCommand(f.context, "node --test gate.test.js");
    fs.writeFileSync(path.join(f.worktree, "later.txt"), "later implementation\n");
    git(f.worktree, "add", "later.txt"); git(f.worktree, "commit", "-m", "advance implementation");
    assert.equal(readPaneVerifyCommand(f.context), "node --test gate.test.js");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("rejects destructive commands and symlinked config artifacts", () => {
  const f = fixture();
  try {
    assert.throws(() => writePaneVerifyCommand(f.context, "git reset --hard HEAD"), /verify command rejected/);
    fs.mkdirSync(f.context.runtimeRoot, { recursive: true });
    const heldLock = path.join(f.context.runtimeRoot, "config.lock");
    fs.writeFileSync(heldLock, "other writer\n");
    assert.throws(() => writePaneVerifyCommand(f.context, "node --test gate.test.js"), /EEXIST/);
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
    assert.equal(cmdPaneVerify(ctx, "node --test gate.test.js"), "node --test gate.test.js");
    assert.equal(cmdPaneVerify(ctx, ""), "node --test gate.test.js");
    assert.match(notifications[0].message, /saved:node --test gate.test.js/);
    assert.match(notifications[1].message, /pane verify command:node --test gate.test.js/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
