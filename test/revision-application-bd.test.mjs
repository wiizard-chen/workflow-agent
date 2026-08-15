import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  ensureRevisionDecision,
  journalHasPhase,
  materializeTaskDispositions,
  readApplicationJournal,
  recordJournalPhase,
  startApplicationJournal,
  taskMarker,
  validateDispositionPlan,
  RevisionError,
} from "../packages/dsh-workflow-tools/lib/application.js";
import { createRevisionRequest } from "../packages/dsh-workflow-tools/lib/revision.js";

const BD = process.env.BD_BIN || "bd";

function bd(repo, ...args) {
  return execFileSync(BD, ["--dolt-auto-commit", "on", "-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function bdInit(repo) {
  return execFileSync(BD, ["init", "--non-interactive", "--skip-agents", "--skip-hooks", "--prefix", "wt"], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function bdJson(repo, ...args) {
  const out = bd(repo, ...args, "--json");
  const start = Math.min(...["[", "{"].map((ch) => out.indexOf(ch)).filter((n) => n >= 0));
  return JSON.parse(start > 0 ? out.slice(start) : out);
}

function git(repo, ...args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-apply-bd-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.email", "wf-test@example.invalid");
  git(repo, "config", "user.name", "WF Test");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "base\n");
  git(repo, "add", "tracked.txt");
  git(repo, "commit", "-m", "base");
  bdInit(repo);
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

test("disposition plan validation is strict", () => {
  const bundle = "a".repeat(64);
  const plan = validateDispositionPlan({
    requestId: "rev-1",
    bundleSha256: bundle,
    dispositions: [
      { disposition: "carry-forward", taskId: "wt-old.1", logicalId: "01" },
      { disposition: "superseded", taskId: "wt-old.2", logicalId: "02" },
      { disposition: "rework-required", taskId: "wt-old.3", logicalId: "03", successorTitle: "rework", successorSpec: "# spec" },
    ],
  });
  assert.equal(plan.dispositions.length, 3);
  assert.equal(taskMarker(bundle, "01"), `rev:${bundle.slice(0, 16)}:01`);
  expectCode(() => validateDispositionPlan({ requestId: "rev-1", bundleSha256: bundle, dispositions: [{ disposition: "carry-forward", taskId: "x", logicalId: "01" }, { disposition: "reuse-open", taskId: "x", logicalId: "01" }] }), "BAD_DISPOSITION_PLAN");
});

test("application journal records phases and refuses contradictory replay", () => {
  const { root, repo, config } = fixture();
  try {
    const tx = createRevisionRequest({ repo, epicId: "wt-epic", reason: "r1", config });
    startApplicationJournal({ repo, epicId: "wt-epic", requestId: tx.requestId, config });
    recordJournalPhase({ repo, epicId: "wt-epic", requestId: tx.requestId, phase: "tasks-materialized", config });
    assert.equal(journalHasPhase(repo, "wt-epic", tx.requestId, "tasks-materialized", config), true);
    expectCode(() => recordJournalPhase({ repo, epicId: "wt-epic", requestId: tx.requestId, phase: "tasks-materialized", ok: false, config }), "JOURNAL_CONFLICT");
    assert.equal(readApplicationJournal({ repo, epicId: "wt-epic", requestId: tx.requestId, config }).phases.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("beads decision child and task dispositions materialize and readback", () => {
  const { root, repo, config } = fixture();
  try {
    const epicId = bdJson(repo, "create", "test epic", "--type", "epic").id;
    const old1 = bdJson(repo, "create", "old carried task", "--type", "task", "--parent", epicId).id;
    const old2 = bdJson(repo, "create", "old superseded task", "--type", "task", "--parent", epicId).id;
    bd(repo, "close", old1, "--reason", "done");
    const tx = createRevisionRequest({ repo, epicId, reason: "r1", config });
    const bundle = "b".repeat(64);
    const report = materializeTaskDispositions({
      repo,
      epicId,
      requestId: tx.requestId,
      bundleSha256: bundle,
      dispositions: [
        { disposition: "carry-forward", taskId: old1, logicalId: "01" },
        { disposition: "superseded", taskId: old2, logicalId: "02" },
        { disposition: "rework-required", taskId: old2, logicalId: "03", successorTitle: "rework old2", successorSpec: "# R2 spec", dependsOn: ["02"] },
      ],
      config,
    });
    assert.equal(report.disposed.length, 2);
    assert.equal(report.created.length, 1);
    assert.equal(report.decisionIssueId, ensureRevisionDecision({ repo, epicId, requestId: tx.requestId, config }));
    const shown = bdJson(repo, "show", report.created[0].taskId);
    const newTask = Array.isArray(shown) ? shown[0] : shown;
    assert.equal(newTask.status, "open");
    assert.equal(newTask.parent, epicId);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
