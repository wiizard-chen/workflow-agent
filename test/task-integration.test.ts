import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { ensureEpicWorktree } from "../extensions/workflow/epic-worktrees.ts";
import { createPaneRunState, readPaneRunState, resolveCurrentEpicPane, updatePaneRunState, writePaneRunState } from "../extensions/workflow/pane-execution.ts";
import { integrateCompletedDevRun, type IntegrationGitResult, type TaskIntegrationDeps } from "../extensions/workflow/task-integration.ts";

function gitText(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function realGitText(cwd: string, ...args: string[]): string {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/.test(key)) delete env[key];
  return execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function fixture(epicId: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-integration-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  gitText(repo, "init", "-b", "main");
  gitText(repo, "config", "user.name", "WF Test");
  gitText(repo, "config", "user.email", "wf@example.invalid");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "base\n");
  fs.writeFileSync(path.join(repo, "binary.bin"), Buffer.from([0, 1, 2, 3, 255, 0, 8]));
  gitText(repo, "add", "tracked.txt", "binary.bin");
  gitText(repo, "commit", "-m", "base");
  const worktree = ensureEpicWorktree(repo, epicId);
  const context = resolveCurrentEpicPane(worktree.worktreePath);
  fs.mkdirSync(path.join(worktree.worktreePath, ".pi-subagents"), { recursive: true });
  fs.writeFileSync(path.join(worktree.worktreePath, ".pi-subagents", "keep.txt"), "keep\n");
  return { root, repo, worktree: worktree.worktreePath, context, epicId };
}

function awaitingRun(f: ReturnType<typeof fixture>, taskId = `${f.epicId}.1`, filesChanged = ["binary.bin", "new.txt", "tracked.txt"]) {
  const baseCommit = gitText(f.worktree, "rev-parse", "HEAD");
  const artifactDir = path.join(f.context.runsRoot, "dev-run");
  fs.mkdirSync(artifactDir, { recursive: true });
  let state = createPaneRunState(f.context, { runId: "dev-run", taskId, kind: "dev", agent: "pi-workflow.dev", baseCommit, artifactDir });
  writePaneRunState(f.context, state);
  state = updatePaneRunState(f.context, state, { status: "awaiting-integration", childRunId: "child-1" });
  fs.writeFileSync(path.join(artifactDir, "result.json"), JSON.stringify({
    mode: "v2-pane-no-commit", taskId, baselineSha: baseCommit, workingTreeHead: baseCommit,
    filesChanged, verifyPassed: true, verifyCommand: "npm test", verifyOutput: "pass", commitSha: null, residualRisks: [],
  }, null, 2));
  return state;
}

function devChanges(f: ReturnType<typeof fixture>): void {
  fs.writeFileSync(path.join(f.worktree, "tracked.txt"), "changed\n");
  fs.writeFileSync(path.join(f.worktree, "new.txt"), "untracked\n");
  fs.writeFileSync(path.join(f.worktree, "binary.bin"), Buffer.from([9, 0, 8, 0, 7, 255, 6, 0, 5]));
}

function spawnGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv, input?: Buffer): IntegrationGitResult {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    env: env ? { ...process.env, ...env } : process.env, input,
    encoding: "buffer", stdio: [input ? "pipe" : "ignore", "pipe", "pipe"], maxBuffer: 128 * 1024 * 1024,
  });
  return {
    status: result.status ?? 1,
    stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? ""),
    stderr: Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.from(result.error?.message ?? result.stderr ?? ""),
  };
}

function deps(input: { calls?: Array<{ args: string[]; env?: NodeJS.ProcessEnv }>; beforeStep?: (step: string) => void; comments?: string[]; assignments?: string[] } = {}): Partial<TaskIntegrationDeps> {
  return {
    git: (cwd, args, env, stdin) => {
      input.calls?.push({ args: [...args], env });
      return spawnGit(cwd, args, env, stdin);
    },
    beforeStep: input.beforeStep,
    comment: (_repo, _task, text) => input.comments?.push(text),
    assignReviewer: (_repo, task) => input.assignments?.push(task),
    now: () => "2026-01-01T00:00:00Z",
  };
}

test("captures tracked/untracked/binary changes with a temporary index, restores, applies staged patch, and commits", () => {
  const f = fixture("epic-success");
  try {
    const state = awaitingRun(f);
    devChanges(f);
    const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const comments: string[] = [];
    const assignments: string[] = [];
    let realIndexTreeBeforeReset = "";
    const result = integrateCompletedDevRun(f.context, state, deps({
      calls, comments, assignments,
      beforeStep: (step) => {
        if (step === "restore captured baseline") realIndexTreeBeforeReset = gitText(f.worktree, "write-tree");
      },
    }));
    assert.equal(realIndexTreeBeforeReset, gitText(f.worktree, "rev-parse", `${state.baseCommit}^{tree}`));
    assert.equal(result.state.status, "completed");
    assert.equal(result.state.commitSha, gitText(f.worktree, "rev-parse", "HEAD"));
    assert.equal(gitText(f.worktree, "rev-parse", "HEAD^"), state.baseCommit);
    assert.deepEqual(result.manifest.files.slice().sort(), ["binary.bin", "new.txt", "tracked.txt"]);
    assert.match(result.manifest.commitMessage, new RegExp(`^wf task ${state.taskId.replace(".", "\\.")} \\(run=${state.runId}\\)$`));
    assert.equal(fs.existsSync(result.manifest.patchPath), true);
    assert.match(fs.readFileSync(result.manifest.patchPath, "utf8"), /GIT binary patch/);
    assert.equal(fs.readFileSync(path.join(f.worktree, "new.txt"), "utf8"), "untracked\n");
    assert.equal(fs.readFileSync(path.join(f.worktree, ".pi-subagents", "keep.txt"), "utf8"), "keep\n");
    assert.equal(gitText(f.worktree, "status", "--porcelain=v1", "--untracked-files=all", "--", ".", ":(exclude).pi-subagents", ":(exclude).pi-subagents/**"), "");
    assert.equal(assignments.length, 1);
    assert.match(comments[0], new RegExp(result.manifest.commitSha));
    const addAllCalls = calls.filter((call) => call.args[0] === "add" && call.args.includes("-A"));
    assert.equal(addAllCalls.length, 1);
    assert.ok(addAllCalls[0].env?.GIT_INDEX_FILE?.endsWith("capture.index"));
    assert.equal(calls.some((call) => call.args[0] === "am"), false);
    assert.equal(calls.some((call) => call.args[0] === "apply" && call.args[1] === "--check" && call.args[2] === "-"), true);
    assert.equal(calls.some((call) => call.args[0] === "apply" && call.args[1] === "--index" && call.args[2] === "-"), true);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("two repair integrations are forward-only and each new commit parents the current clean HEAD", () => {
  const f = fixture("epic-forward-repair");
  try {
    const first = awaitingRun(f, `${f.epicId}.1`, ["tracked.txt"]);
    fs.writeFileSync(path.join(f.worktree, "tracked.txt"), "round one\n");
    const integrated1 = integrateCompletedDevRun(f.context, first, deps());
    assert.equal(gitText(f.worktree, "rev-parse", `${integrated1.manifest.commitSha}^`), first.baseCommit);

    const artifactDir = path.join(f.context.runsRoot, "repair-run"); fs.mkdirSync(artifactDir);
    let second = createPaneRunState(f.context, { runId: "repair-run", taskId: first.taskId, kind: "dev", agent: "pi-workflow.dev", baseCommit: integrated1.manifest.commitSha, artifactDir });
    writePaneRunState(f.context, second); second = updatePaneRunState(f.context, second, { status: "awaiting-integration", childRunId: "child-2" });
    fs.writeFileSync(path.join(artifactDir, "result.json"), JSON.stringify({ mode: "v2-pane-no-commit", taskId: first.taskId, baselineSha: integrated1.manifest.commitSha, workingTreeHead: integrated1.manifest.commitSha, filesChanged: ["tracked.txt"], verifyPassed: true, verifyCommand: "npm test", verifyOutput: "pass", commitSha: null, residualRisks: [] }, null, 2));
    fs.writeFileSync(path.join(f.worktree, "tracked.txt"), "round two\n");
    const integrated2 = integrateCompletedDevRun(f.context, second, deps());
    assert.equal(integrated2.manifest.baseCommit, integrated1.manifest.commitSha);
    assert.equal(gitText(f.worktree, "rev-parse", `${integrated2.manifest.commitSha}^`), integrated1.manifest.commitSha);
    assert.equal(gitText(f.worktree, "rev-list", "--count", `${first.baseCommit}..${integrated2.manifest.commitSha}`), "2");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("HEAD drift fails before capture and preserves the pane without reset/clean", () => {
  const f = fixture("epic-head-drift");
  try {
    const state = awaitingRun(f, undefined, ["tracked.txt"]);
    fs.writeFileSync(path.join(f.worktree, "tracked.txt"), "other commit\n");
    gitText(f.worktree, "add", "tracked.txt");
    gitText(f.worktree, "commit", "-m", "drift");
    const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    assert.throws(() => integrateCompletedDevRun(f.context, state, deps({ calls })), /HEAD drift/);
    assert.equal(gitText(f.worktree, "log", "-1", "--format=%s"), "drift");
    assert.equal(calls.some((call) => call.args[0] === "reset" || call.args[0] === "clean"), false);
    assert.equal(readPaneRunState(f.context)?.status, "partial-cleanup");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("real index changes fail before capture and remain staged", () => {
  const f = fixture("epic-real-index");
  try {
    const state = awaitingRun(f, undefined, ["tracked.txt"]);
    fs.writeFileSync(path.join(f.worktree, "tracked.txt"), "staged by dev\n");
    gitText(f.worktree, "add", "tracked.txt");
    assert.throws(() => integrateCompletedDevRun(f.context, state, deps()), /real index changed/);
    assert.match(realGitText(f.worktree, "diff", "--cached", "--name-only"), /tracked\.txt/);
    assert.equal(readPaneRunState(f.context)?.status, "partial-cleanup");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("inherited GIT_INDEX_FILE cannot redirect real-index safety gates", () => {
  const f = fixture("epic-inherited-index");
  const previous = process.env.GIT_INDEX_FILE;
  try {
    const state = awaitingRun(f, `${f.epicId}.1`, ["tracked.txt"]);
    const alternate = path.join(state.artifactDir, "inherited.index");
    execFileSync("git", ["-C", f.worktree, "read-tree", state.baseCommit], {
      env: { ...process.env, GIT_INDEX_FILE: alternate }, stdio: ["ignore", "pipe", "pipe"],
    });
    fs.writeFileSync(path.join(f.worktree, "tracked.txt"), "dirty real index\n");
    gitText(f.worktree, "add", "tracked.txt");
    process.env.GIT_INDEX_FILE = alternate;
    assert.throws(() => integrateCompletedDevRun(f.context, state, {
      comment: () => {}, assignReviewer: () => {}, now: () => "2026-01-01T00:00:00Z",
    }), /real index changed/);
    assert.match(realGitText(f.worktree, "diff", "--cached", "--name-only"), /tracked\.txt/);
    assert.equal(readPaneRunState(f.context)?.status, "partial-cleanup");
  } finally {
    if (previous === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = previous;
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test("capture failure preserves dirty tracked/untracked files and never resets", () => {
  const f = fixture("epic-capture-fail");
  try {
    const state = awaitingRun(f);
    devChanges(f);
    const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    assert.throws(() => integrateCompletedDevRun(f.context, state, deps({
      calls,
      beforeStep: (step) => { if (step.startsWith("git diff --cached --binary")) throw new Error("capture injected failure"); },
    })), /capture injected failure/);
    assert.equal(fs.readFileSync(path.join(f.worktree, "tracked.txt"), "utf8"), "changed\n");
    assert.equal(fs.readFileSync(path.join(f.worktree, "new.txt"), "utf8"), "untracked\n");
    assert.equal(calls.some((call) => call.args[0] === "reset" || call.args[0] === "clean"), false);
    assert.equal(readPaneRunState(f.context)?.status, "partial-cleanup");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("apply failure after capture preserves the current Git state and blocks as integration-failed", () => {
  const f = fixture("epic-apply-fail");
  try {
    const state = awaitingRun(f);
    devChanges(f);
    const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    assert.throws(() => integrateCompletedDevRun(f.context, state, deps({
      calls,
      beforeStep: (step) => { if (step.startsWith("git apply --check")) throw new Error("apply injected failure"); },
    })), /apply injected failure/);
    const persisted = readPaneRunState(f.context);
    assert.equal(persisted?.status, "integration-failed");
    assert.equal(fs.existsSync(persisted!.patchPath!), true);
    assert.equal(fs.existsSync(path.join(state.artifactDir, "capture.json")), true);
    assert.equal(gitText(f.worktree, "rev-parse", "HEAD"), state.baseCommit);
    assert.equal(gitText(f.worktree, "status", "--porcelain=v1", "--untracked-files=all", "--", ".", ":(exclude).pi-subagents", ":(exclude).pi-subagents/**"), "");
    assert.equal(calls.filter((call) => call.args[0] === "reset").length, 1, "failure path must not perform a second cleanup reset");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("commit failure after indexed apply preserves staged and working state for human inspection", () => {
  const f = fixture("epic-commit-fail");
  try {
    const state = awaitingRun(f);
    devChanges(f);
    const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    assert.throws(() => integrateCompletedDevRun(f.context, state, deps({
      calls,
      beforeStep: (step) => { if (step.startsWith("git commit -m")) throw new Error("commit injected failure"); },
    })), /commit injected failure/);
    const persisted = readPaneRunState(f.context);
    assert.equal(persisted?.status, "integration-failed");
    assert.equal(fs.existsSync(persisted!.patchPath!), true);
    assert.equal(fs.existsSync(path.join(state.artifactDir, "capture.json")), true);
    assert.equal(gitText(f.worktree, "rev-parse", "HEAD"), state.baseCommit);
    assert.deepEqual(gitText(f.worktree, "diff", "--cached", "--name-only").split("\n").sort(), ["binary.bin", "new.txt", "tracked.txt"]);
    assert.equal(fs.readFileSync(path.join(f.worktree, "new.txt"), "utf8"), "untracked\n");
    assert.equal(calls.filter((call) => call.args[0] === "reset").length, 1, "only the planned pre-apply baseline restore is allowed");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("unsafe workflow-owned changed paths fail before capture and remain for partial cleanup", () => {
  const f = fixture("epic-unsafe-path");
  try {
    const state = awaitingRun(f, undefined, [".workflow/forbidden.txt"]);
    fs.mkdirSync(path.join(f.worktree, ".workflow"), { recursive: true });
    fs.writeFileSync(path.join(f.worktree, ".workflow", "forbidden.txt"), "no\n");
    assert.throws(() => integrateCompletedDevRun(f.context, state, deps()), /invalid dev result provenance|unsafe/);
    assert.equal(fs.existsSync(path.join(f.worktree, ".workflow", "forbidden.txt")), true);
    assert.equal(readPaneRunState(f.context)?.status, "partial-cleanup");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("post-commit Beads failures retain integration-failed scene and typed root phase", () => {
  for (const phase of ["comment", "assignment"] as const) {
    const f = fixture(`epic-beads-${phase}`);
    try {
      const state = awaitingRun(f, undefined, ["tracked.txt"]); fs.writeFileSync(path.join(f.worktree, "tracked.txt"), `${phase}\n`);
      assert.throws(() => integrateCompletedDevRun(f.context, state, {
        ...deps(),
        comment: () => { if (phase === "comment") throw new Error("comment unavailable"); },
        assignReviewer: () => { if (phase === "assignment") throw new Error("assignment unavailable"); },
      }), (error: unknown) => {
        assert.equal((error as any).rootClass, "beads-finalization");
        assert.equal((error as any).phase, phase === "comment" ? "beads-comment" : "beads-assignment");
        return true;
      });
      const persisted = readPaneRunState(f.context);
      assert.equal(persisted?.status, "integration-failed");
      assert.ok(persisted?.commitSha);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test("symlinked dev result is rejected before capture without cleanup", () => {
  const f = fixture("epic-result-symlink");
  try {
    const state = awaitingRun(f, undefined, ["tracked.txt"]); const resultPath = path.join(state.artifactDir, "result.json");
    const target = path.join(f.root, "outside-result.json"); fs.renameSync(resultPath, target); fs.symlinkSync(target, resultPath);
    fs.writeFileSync(path.join(f.worktree, "tracked.txt"), "preserve\n");
    assert.throws(() => integrateCompletedDevRun(f.context, state, deps()), /no-follow|canonical/);
    assert.equal(fs.readFileSync(path.join(f.worktree, "tracked.txt"), "utf8"), "preserve\n");
    assert.equal(readPaneRunState(f.context)?.status, "partial-cleanup");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("integration source never uses git am or real-index add -A capture", () => {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, "../extensions/workflow/task-integration.ts"), "utf8");
  assert.doesNotMatch(source, /\["am"\]|git am/);
  assert.match(source, /GIT_INDEX_FILE/);
  assert.match(source, /\["apply", "--check", "-"\][\s\S]*patch/);
  assert.match(source, /\["apply", "--index", "-"\][\s\S]*patch/);
  assert.match(source, /\["diff", "--cached", "--check"\]/);
});
