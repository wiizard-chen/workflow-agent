import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  assertScheduleOpen,
  captureProvisionalEvidence,
  closeScheduleGate,
  inspectActiveRun,
  reopenScheduleGate,
  runQuiesce,
  RevisionError,
} from "../packages/dsh-workflow-tools/lib/quiesce.js";

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-revision-quiesce-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.email", "wf-test@example.invalid");
  git(repo, "config", "user.name", "WF Test");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "base\n");
  git(repo, "add", "tracked.txt");
  git(repo, "commit", "-m", "base");
  return { root, repo, config: { resultsRoot: ".workflow/dsh" } };
}

function expectCode(fn, code) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof RevisionError);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`Expected RevisionError ${code}`);
}

test("clean worktree quiesces with no provisional patches and keeps scheduling gate closed", () => {
  const { root, repo, config } = fixture();
  try {
    const result = runQuiesce({ repo, epicId: "epic-a", requestId: "rev-1", config });
    assert.equal(result.ok, true);
    assert.equal(result.evidence.dirty, false);
    assert.deepEqual(result.evidence.patches, []);
    expectCode(() => assertScheduleOpen(repo, "epic-a", config), "SCHEDULING_CLOSED");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dirty code is captured as an immutable provisional patch and the worktree is preserved", () => {
  const { root, repo, config } = fixture();
  try {
    fs.appendFileSync(path.join(repo, "tracked.txt"), "dirty\n");
    fs.writeFileSync(path.join(repo, "new.txt"), "new\n");
    const codeStatus = (raw) => raw.split("\n").map((l) => l.trim()).filter(Boolean).filter((l) => {
      const rel = l.slice(3).trim().replace(/^"|"$/g, "");
      return !rel.startsWith(".workflow/") && !rel.startsWith(".beads/");
    }).join("\n");
    const beforeStatus = codeStatus(git(repo, "status", "--porcelain=v1", "--untracked-files=all"));
    const result = runQuiesce({ repo, epicId: "epic-a", requestId: "rev-1", config });
    assert.equal(result.evidence.dirty, true);
    assert.equal(result.evidence.patches.length, 1);
    assert.ok(result.evidence.patches[0].patchSha256);
    assert.equal(codeStatus(git(repo, "status", "--porcelain=v1", "--untracked-files=all")), beforeStatus);
    assert.ok(fs.existsSync(result.evidence.patches[0].patch));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("alive active run makes quiesce fail closed", () => {
  const { root, repo, config } = fixture();
  try {
    const runsDir = path.join(repo, ".workflow", "dsh", "epic-a", "runs");
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, "active-run.json"), JSON.stringify({ runId: "run-live", pid: process.pid }));
    const active = inspectActiveRun(repo, "epic-a", config);
    assert.equal(active.alive, true);
    expectCode(
      () => captureProvisionalEvidence({ repo, epicId: "epic-a", requestId: "rev-1", config }),
      "QUIESCE_UNSAFE",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stale active run record is reported but does not block quiesce", () => {
  const { root, repo, config } = fixture();
  try {
    const runsDir = path.join(repo, ".workflow", "dsh", "epic-a", "runs");
    fs.mkdirSync(runsDir, { recursive: true });
    const stale = { runId: "run-stale", pid: 999_999_999 };
    fs.writeFileSync(path.join(runsDir, "active-run.json"), JSON.stringify(stale));
    const active = inspectActiveRun(repo, "epic-a", config);
    assert.equal(active.exists, true);
    assert.equal(active.alive, false);
    const result = runQuiesce({ repo, epicId: "epic-a", requestId: "rev-1", config });
    assert.equal(result.evidence.activeRun.record.runId, "run-stale");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("gate reopen allows scheduling again", () => {
  const { root, repo, config } = fixture();
  try {
    closeScheduleGate(repo, "epic-a", "rev-1", config);
    expectCode(() => assertScheduleOpen(repo, "epic-a", config), "SCHEDULING_CLOSED");
    reopenScheduleGate(repo, "epic-a", config);
    assertScheduleOpen(repo, "epic-a", config);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
