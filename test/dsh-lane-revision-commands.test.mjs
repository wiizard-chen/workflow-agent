import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNNER = path.join(ROOT, "scripts", "dsh-lane.mjs");

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function run(repo, epic, cmd, ...rest) {
  const out = execFileSync(process.execPath, [RUNNER, cmd, repo, epic, ...rest], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return JSON.parse(out);
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-dsh-revise-cmd-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.email", "wf-test@example.invalid");
  git(repo, "config", "user.name", "WF Test");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "base\n");
  git(repo, "add", "tracked.txt");
  git(repo, "commit", "-m", "base");
  return { root, repo };
}

test("dsh-lane revise-request/quiesce/status is rooted in the epic worktree", () => {
  const { root, repo } = fixture();
  try {
    const req = run(repo, "e2e-rev", "revise-request", "frozen PRD acceptance is wrong");
    assert.equal(req.ok, true);
    const requestId = req.requestId;
    assert.match(requestId, /^rev-[A-Za-z0-9_-]+$/);

    const status = run(repo, "e2e-rev", "revise-status");
    assert.equal(status.active.requestId, requestId);
    assert.equal(status.active.state, "requested");
    assert.equal(status.controllerState, "awaiting-human:prd-revision");

    const wtPath = path.join(root, ".wf", "repo", "e2e-rev");
    assert.ok(fs.existsSync(path.join(wtPath, ".workflow", "dsh", "e2e-rev", "revisions", "index.json")));
    assert.equal(fs.existsSync(path.join(repo, ".workflow", "dsh", "e2e-rev", "revisions", "index.json")), false);

    const quiesced = run(repo, "e2e-rev", "revise-quiesce", requestId);
    assert.equal(quiesced.ok, true);
    assert.equal(quiesced.evidence.dirty, false);

    const after = run(repo, "e2e-rev", "revise-status");
    assert.equal(after.active.requestId, requestId);
    assert.equal(after.active.state, "awaiting-decision-record");
    assert.equal(after.controllerState, "awaiting-human:prd-decision");
    assert.equal(after.nextAction.kind, "decide");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
