import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  activeRevision,
  createRevisionRequest,
  hashRevisionBundle,
  nextActionFor,
  readTransaction,
  revisionStatus,
  RevisionError,
  sha256Json,
  transitionRevision,
} from "../packages/dsh-workflow-tools/lib/revision.js";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-revision-kernel-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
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

test("creates one active transaction and blocks a second one", () => {
  const { root, repo, config } = fixture();
  try {
    const first = createRevisionRequest({ repo, epicId: "epic-a", reason: "first", config });
    assert.equal(first.state, "requested");
    assert.equal(activeRevision({ repo, epicId: "epic-a", config }).requestId, first.requestId);
    const error = expectCode(
      () => createRevisionRequest({ repo, epicId: "epic-a", reason: "second", config }),
      "ACTIVE_REVISION_EXISTS",
    );
    assert.equal(error.details.requestId, first.requestId);
    assert.equal(revisionStatus({ repo, epicId: "epic-a", config }).controllerState, "awaiting-human:prd-revision");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("legal transitions advance the state machine with audit history", () => {
  const { root, repo, config } = fixture();
  try {
    const first = createRevisionRequest({ repo, epicId: "epic-a", reason: "r1", config });
    const seq = [
      ["quiescing"],
      ["awaiting-decision-record"],
      ["candidate-generating"],
      ["candidate-reviewing"],
      ["awaiting-approval"],
      ["approved"],
      ["applying"],
      ["applied-awaiting-continue"],
    ];
    for (const [to] of seq) {
      transitionRevision({ repo, epicId: "epic-a", requestId: first.requestId, to, actor: "test", config });
    }
    const record = readTransaction({ repo, epicId: "epic-a", requestId: first.requestId, config });
    assert.equal(record.state, "applied-awaiting-continue");
    assert.equal(record.stateHistory.length, seq.length);
    assert.equal(activeRevision({ repo, epicId: "epic-a", config }), null);
    assert.equal(revisionStatus({ repo, epicId: "epic-a", config }).controllerState, "no-active-revision");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rejects illegal and stale transitions", () => {
  const { root, repo, config } = fixture();
  try {
    const first = createRevisionRequest({ repo, epicId: "epic-a", reason: "r1", config });
    expectCode(
      () => transitionRevision({ repo, epicId: "epic-a", requestId: first.requestId, to: "approved", config }),
      "ILLEGAL_TRANSITION",
    );
    transitionRevision({ repo, epicId: "epic-a", requestId: first.requestId, to: "quiescing", config });
    expectCode(
      () => transitionRevision({ repo, epicId: "epic-a", requestId: first.requestId, to: "awaiting-decision-record", from: "requested", config }),
      "STALE_REVISION",
    );
    transitionRevision({ repo, epicId: "epic-a", requestId: first.requestId, to: "quiesce-failed", config });
    expectCode(
      () => transitionRevision({ repo, epicId: "epic-a", requestId: first.requestId, to: "applied-awaiting-continue", config }),
      "ILLEGAL_TRANSITION",
    );
    assert.equal(nextActionFor(activeRevision({ repo, epicId: "epic-a", config })).kind, "attention");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("canonical hashing is key-order stable and bundle hash binds exact inputs", () => {
  const a = sha256Json({ b: 1, a: [2, 3] });
  const b = sha256Json({ a: [2, 3], b: 1 });
  assert.equal(a, b);
  assert.notEqual(a, sha256Json({ a: [3, 2], b: 1 }));

  const { root, repo, config } = fixture();
  try {
    fs.writeFileSync(path.join(repo, "r1.md"), "prd r1\n");
    fs.writeFileSync(path.join(repo, "r2.md"), "prd r2\n");
    const h1 = hashRevisionBundle({
      fromPrdPath: path.join(repo, "r1.md"),
      toPrdPath: path.join(repo, "r2.md"),
      decisionRecordSha256: "d".repeat(64),
      quiescedHead: "a".repeat(40),
      taskDisposition: [{ id: "t1", disposition: "carry-forward" }],
      patchDisposition: [{ patch: "p1", disposition: "reference-only" }],
      generation: { number: 2 },
    });
    fs.writeFileSync(path.join(repo, "r2.md"), "prd r2 changed\n");
    const h2 = hashRevisionBundle({
      fromPrdPath: path.join(repo, "r1.md"),
      toPrdPath: path.join(repo, "r2.md"),
      decisionRecordSha256: "d".repeat(64),
      quiescedHead: "a".repeat(40),
      taskDisposition: [{ id: "t1", disposition: "carry-forward" }],
      patchDisposition: [{ patch: "p1", disposition: "reference-only" }],
      generation: { number: 2 },
    });
    assert.notEqual(h1, h2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("application-failed can recover forward and then apply", () => {
  const { root, repo, config } = fixture();
  try {
    const first = createRevisionRequest({ repo, epicId: "epic-a", reason: "r1", config });
    for (const to of ["quiescing", "awaiting-decision-record", "candidate-generating", "candidate-reviewing", "awaiting-approval", "approved", "applying"]) {
      transitionRevision({ repo, epicId: "epic-a", requestId: first.requestId, to, config });
    }
    transitionRevision({ repo, epicId: "epic-a", requestId: first.requestId, to: "application-failed", config });
    assert.equal(revisionStatus({ repo, epicId: "epic-a", config }).controllerState, "awaiting-human:revision-application-failed");
    transitionRevision({ repo, epicId: "epic-a", requestId: first.requestId, to: "applying", config });
    transitionRevision({ repo, epicId: "epic-a", requestId: first.requestId, to: "applied-awaiting-continue", config });
    assert.equal(readTransaction({ repo, epicId: "epic-a", requestId: first.requestId, config }).state, "applied-awaiting-continue");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
