import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { materializeTaskDispositions, RevisionError as ApplicationError } from "../packages/dsh-workflow-tools/lib/application.js";
import { completeNoChange, createControllerCommit, createSuccessorEpic, writeCurrentRevisionPointer } from "../packages/dsh-workflow-tools/lib/controller.js";
import { writeImmutableDecisionRecord } from "../packages/dsh-workflow-tools/lib/decision-record.js";
import { ensureEpicWorktree } from "../packages/dsh-workflow-tools/lib/epic-worktree.js";
import { runQuiesce } from "../packages/dsh-workflow-tools/lib/quiesce.js";
import { createRevisionRequest, readTransaction, transitionRevision } from "../packages/dsh-workflow-tools/lib/revision.js";

const BD = process.env.BD_BIN || "bd";

function git(repo, ...args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function bd(repo, ...args) {
  return execFileSync(BD, ["--dolt-auto-commit", "on", "-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function bdJson(repo, ...args) {
  const out = bd(repo, ...args, "--json");
  const start = Math.min(...["[", "{"].map((ch) => out.indexOf(ch)).filter((n) => n >= 0));
  return JSON.parse(start > 0 ? out.slice(start) : out);
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-revision-smoke-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.email", "wf-test@example.invalid");
  git(repo, "config", "user.name", "WF Test");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "base\n");
  git(repo, "add", "tracked.txt");
  git(repo, "commit", "-m", "base");
  execFileSync(BD, ["init", "--non-interactive", "--skip-agents", "--skip-hooks", "--prefix", "wt"], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return { root, repo, config: { resultsRoot: ".workflow/dsh" } };
}

function expectCode(fn, code) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ApplicationError);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`Expected ${code}`);
}

test("full DSH revision smoke covers injected partial failure recovery, controller commit, No-Change and successor", () => {
  const { root, repo, config } = fixture();
  try {
    const epicId = bdJson(repo, "create", "smoke epic", "--type", "epic").id;
    const old1 = bdJson(repo, "create", "old task one", "--type", "task", "--parent", epicId).id;
    bd(repo, "close", old1, "--reason", "done");
    const wt = ensureEpicWorktree(repo, epicId).worktreePath;

    const tx = createRevisionRequest({ repo: wt, epicId, reason: "smoke R2", config });
    transitionRevision({ repo: wt, epicId, requestId: tx.requestId, to: "quiescing", config });
    runQuiesce({ repo: wt, epicId, requestId: tx.requestId, config });
    transitionRevision({ repo: wt, epicId, requestId: tx.requestId, to: "awaiting-decision-record", config });
    const decision = writeImmutableDecisionRecord({
      repo: wt,
      epicId,
      requestId: tx.requestId,
      record: { changes: ["change one"], recommendation: "same-epic-revision" },
      config,
    });
    transitionRevision({ repo: wt, epicId, requestId: tx.requestId, to: "candidate-generating", fields: { decisionRecordSha256: decision.sha256 }, config });
    transitionRevision({ repo: wt, epicId, requestId: tx.requestId, to: "candidate-reviewing", config });
    const bundle = "e".repeat(64);
    transitionRevision({ repo: wt, epicId, requestId: tx.requestId, to: "awaiting-approval", fields: { bundleSha256: bundle }, config });

    fs.mkdirSync(path.join(wt, ".workflow", epicId), { recursive: true });
    fs.writeFileSync(path.join(wt, ".workflow", epicId, "prd.md"), "# PRD R2\n");

    const dispositions = [
      { disposition: "carry-forward", taskId: old1, logicalId: "01" },
      { disposition: "rework-required", taskId: old1, logicalId: "02", successorTitle: "rework one", successorSpec: "# R2 rework" },
      { disposition: "migration", taskId: old1, logicalId: "03", successorTitle: "migrate one", successorSpec: "# R2 migration", dependsOn: ["02"] },
    ];

    process.env.WF_REVISION_FAIL_AFTER = "2";
    expectCode(() => materializeTaskDispositions({
      repo: wt,
      epicId,
      requestId: tx.requestId,
      bundleSha256: bundle,
      dispositions,
      config,
    }), "INJECTED_APPLICATION_FAILURE");
    delete process.env.WF_REVISION_FAIL_AFTER;

    const report = materializeTaskDispositions({
      repo: wt,
      epicId,
      requestId: tx.requestId,
      bundleSha256: bundle,
      dispositions,
      config,
    });
    assert.equal(report.created.length, 1);
    assert.equal(report.reused.length, 1);
    assert.equal(report.disposed.length, 1);

    transitionRevision({ repo: wt, epicId, requestId: tx.requestId, to: "approved", actor: "human", config });
    writeCurrentRevisionPointer({
      repo: wt,
      epicId,
      requestId: tx.requestId,
      revisionNumber: 2,
      prdSha256: "f".repeat(64),
      bundleSha256: bundle,
      config,
    });
    transitionRevision({ repo: wt, epicId, requestId: tx.requestId, to: "applying", config });
    const commit = createControllerCommit({ repo: wt, epicId, requestId: tx.requestId, message: "wf: apply PRD revision R2", config });
    assert.match(commit.commitSha, /^[0-9a-f]{40}$/);
    transitionRevision({ repo: wt, epicId, requestId: tx.requestId, to: "applied-awaiting-continue", fields: { controllerCommitSha: commit.commitSha }, config });

    const tx2 = createRevisionRequest({ repo: wt, epicId, reason: "maybe no change", config });
    transitionRevision({ repo: wt, epicId, requestId: tx2.requestId, to: "quiescing", config });
    runQuiesce({ repo: wt, epicId, requestId: tx2.requestId, config });
    transitionRevision({ repo: wt, epicId, requestId: tx2.requestId, to: "awaiting-decision-record", config });
    const noChange = completeNoChange({
      repo: wt,
      epicId,
      requestId: tx2.requestId,
      decisionRecord: { discovered: ["not a problem"], changes: [], recommendation: "no-change" },
      config,
    });
    assert.equal(noChange.state, "cancelled-awaiting-continue");

    const tx3 = createRevisionRequest({ repo: wt, epicId, reason: "fundamental change", config });
    transitionRevision({ repo: wt, epicId, requestId: tx3.requestId, to: "quiescing", config });
    runQuiesce({ repo: wt, epicId, requestId: tx3.requestId, config });
    transitionRevision({ repo: wt, epicId, requestId: tx3.requestId, to: "awaiting-decision-record", config });
    const successor = createSuccessorEpic({
      repo: wt,
      predecessorEpicId: epicId,
      requestId: tx3.requestId,
      title: "successor epic",
      problemStatement: "new core goal",
      prdMarkdown: "# Successor PRD R1\n",
      baselineSha: git(wt, "rev-parse", "HEAD"),
      bundleSha256: "a".repeat(64),
      config,
    });
    assert.equal(readTransaction({ repo: wt, epicId, requestId: tx3.requestId, config }).state, "successor-created");
    assert.ok(successor.successorId.startsWith("wt-"));

    const allStates = [tx, tx2, tx3].map((t) => readTransaction({ repo: wt, epicId, requestId: t.requestId, config }).state);
    assert.deepEqual(allStates, ["applied-awaiting-continue", "cancelled-awaiting-continue", "successor-created"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
