import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  assertControllerDiff,
  completeNoChange,
  controllerDiff,
  createControllerCommit,
  RevisionError,
  writeCurrentRevisionPointer,
} from "../packages/dsh-workflow-tools/lib/controller.js";
import { createRevisionRequest, readTransaction, transitionRevision } from "../packages/dsh-workflow-tools/lib/revision.js";

function git(repo, ...args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-controller-"));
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

test("controller diff rejects non-portable changes", () => {
  const { root, repo, config } = fixture();
  try {
    fs.mkdirSync(path.join(repo, ".workflow", "epic-a"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".workflow", "epic-a", "prd.md"), "r2\n");
    fs.writeFileSync(path.join(repo, "src.ts"), "bad\n");
    const diff = controllerDiff({ repo, epicId: "epic-a" });
    assert.equal(diff.allowed.length, 1);
    assert.ok(diff.disallowed.includes("src.ts"));
    expectCode(() => assertControllerDiff({ repo, epicId: "epic-a" }), "CONTROLLER_DIFF_REJECTED");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("controller commit commits only portable files and leaves worktree clean", () => {
  const { root, repo, config } = fixture();
  try {
    const tx = createRevisionRequest({ repo, epicId: "epic-a", reason: "r1", config });
    fs.mkdirSync(path.join(repo, ".workflow", "epic-a"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".workflow", "epic-a", "prd.md"), "r2\n");
    writeCurrentRevisionPointer({
      repo,
      epicId: "epic-a",
      requestId: tx.requestId,
      revisionNumber: 2,
      prdSha256: "c".repeat(64),
      bundleSha256: "d".repeat(64),
      config,
    });
    const result = createControllerCommit({ repo, epicId: "epic-a", requestId: tx.requestId, message: "wf: apply PRD revision R2", config });
    assert.equal(result.committedPaths.every((p) => p.startsWith(".workflow/epic-a/")), true);
    const afterDiff = controllerDiff({ repo, epicId: "epic-a" });
    assert.deepEqual([afterDiff.allowed, afterDiff.disallowed], [[], []]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("No-Change preserves R1/G1 and records an immutable decision", () => {
  const { root, repo, config } = fixture();
  try {
    const tx = createRevisionRequest({ repo, epicId: "epic-a", reason: "maybe", config });
    for (const to of ["quiescing", "awaiting-decision-record"]) transitionRevision({ repo, epicId: "epic-a", requestId: tx.requestId, to, config });
    const result = completeNoChange({
      repo,
      epicId: "epic-a",
      requestId: tx.requestId,
      decisionRecord: { discovered: ["not a real problem"], changes: [], recommendation: "no-change" },
      config,
    });
    assert.equal(result.state, "cancelled-awaiting-continue");
    assert.equal(readTransaction({ repo, epicId: "epic-a", requestId: tx.requestId, config }).decisionRecordSha256, result.decision.sha256);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
