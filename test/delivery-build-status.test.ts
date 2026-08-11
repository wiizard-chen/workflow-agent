import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { readDeliveryManifest, validateDeliveryBinding, type DeliveryManifest } from "../extensions/workflow/delivery.ts";
import type { BdIssue } from "../extensions/bd.ts";

function sha(file: string): string { return createHash("sha256").update(fs.readFileSync(file)).digest("hex"); }
function git(repo: string, ...args: string[]): string { return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim(); }
function issue(id: string, status: BdIssue["status"] = "open"): BdIssue {
  return { id, title: id, issue_type: "task", status, priority: 1, owner: null, assignee: "pi-workflow.dev", created_at: "", updated_at: "" };
}

function fixture() {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-build-status-")));
  execFileSync("git", ["-C", repo, "init", "-q"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.invalid"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "test"]);
  fs.writeFileSync(path.join(repo, "README.md"), "base\n");
  execFileSync("git", ["-C", repo, "add", "."]); execFileSync("git", ["-C", repo, "commit", "-qm", "base"]);
  const external = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-build-status-external-")));
  const worktreePath = path.join(external, "epic-1");
  const runtimeRoot = path.join(external, ".pi-workflow-runtime", "epic-1");
  const req = path.join(repo, ".workflow", "req-1");
  const prdPath = path.join(req, "prd.md"); const splitPath = path.join(req, "results", "split.json");
  fs.mkdirSync(path.dirname(splitPath), { recursive: true }); fs.writeFileSync(prdPath, "# approved\n");
  const prdSha256 = sha(prdPath);
  const split = { status: "complete", prdPath, prdSha256, created: [{ id: "epic-1.1", logicalId: "one", title: "One", depends_on: [] }] };
  fs.writeFileSync(splitPath, `${JSON.stringify(split)}\n`);
  const baselineHead = git(repo, "rev-parse", "HEAD");
  const manifestPath = path.join(runtimeRoot, "delivery.json"); fs.mkdirSync(runtimeRoot, { recursive: true });
  const manifest: DeliveryManifest = {
    schemaVersion: 1, status: "complete", repositoryRoot: repo, epicId: "epic-1", branch: "epic/epic-1",
    worktreePath, runtimeRoot, manifestPath, prdPath, prdSha256, splitManifestPath: splitPath, splitSha256: sha(splitPath),
    tasks: [{ id: "epic-1.1", logicalId: "one", title: "One", depends_on: [] }], baselineHead,
    assignment: { assignedTaskIds: ["epic-1.1"], pendingTaskIds: [] }, startedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:01.000Z", completedAt: "2026-01-01T00:00:02.000Z",
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const layout = { commonDir: path.join(repo, ".git"), repositoryRoot: repo, worktreeBase: external, worktreePath, branch: "epic/epic-1", branchRef: "refs/heads/epic/epic-1", epicId: "epic-1" };
  const children = [issue("epic-1.1", "open")];
  const check = (m = manifest, l = layout, c = children, h = baselineHead, wh?: string) => validateDeliveryBinding({ manifest: m, layout: l, repositoryRoot: repo, children: c, head: h, worktreeHead: wh });
  return { repo, external, worktreePath, runtimeRoot, prdPath, splitPath, manifestPath, manifest, layout, children, baselineHead, check };
}
function cleanup(f: { repo: string; external: string }): void { fs.rmSync(f.repo, { recursive: true, force: true }); fs.rmSync(f.external, { recursive: true, force: true }); }


test("manifest-bound build/status identity accepts matching canonical Git inputs", () => {
  const f = fixture();
  try { const result = f.check(); assert.equal(result.totalTaskCount, 1); assert.equal(result.closedTaskCount, 0); assert.equal(result.prdSha256, f.manifest.prdSha256); }
  finally { cleanup(f); }
});

test("manifest binding rejects main, PRD, split, task, branch, worktree, and baseline drift", () => {
  const cases = ["main", "prd", "split", "task", "branch", "worktree", "baseline"] as const;
  for (const name of cases) {
    const f = fixture();
    try {
      let expectedCode = name === "task" ? "TASK_GRAPH_DRIFT" : "IDENTITY_DRIFT";
      if (name === "main" || name === "baseline") { expectedCode = "BASELINE_DRIFT"; assert.throws(() => f.check(f.manifest, f.layout, f.children, "f".repeat(40)), (error: unknown) => (error as { code?: string }).code === expectedCode); continue; }
      if (name === "prd") fs.appendFileSync(f.prdPath, "drift\n");
      if (name === "split") {
        const split = JSON.parse(fs.readFileSync(f.splitPath, "utf8"));
        split.created[0].title = "drift";
        fs.writeFileSync(f.splitPath, `${JSON.stringify(split)}\n`);
      }
      if (name === "task") f.children.push(issue("unexpected"));
      if (name === "branch") f.layout.branch = "epic/other";
      if (name === "worktree") f.layout.worktreePath = path.join(f.external, "other");
      assert.throws(() => f.check(), (error: unknown) => (error as { code?: string }).code === expectedCode, name);
    } finally { cleanup(f); }
  }
});

test("invalid external manifest is explicit, while absent manifest remains optional", () => {
  const f = fixture();
  try {
    fs.writeFileSync(f.manifestPath, JSON.stringify({ schemaVersion: 1, status: "complete" }));
    assert.throws(() => readDeliveryManifest(f.manifestPath), (error: unknown) => (error as { code?: string }).code === "INVALID_MANIFEST");
    fs.rmSync(f.manifestPath);
    assert.equal(readDeliveryManifest(f.manifestPath), undefined);
  } finally { cleanup(f); }
});
