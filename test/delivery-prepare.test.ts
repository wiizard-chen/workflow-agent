import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHash as cryptoCreateHash } from "node:crypto";
import { prepareDelivery, type DeliveryPrepareDeps } from "../extensions/workflow/delivery.ts";
import type { WorkflowState } from "../extensions/lib.ts";
import type { BdIssue } from "../extensions/bd.ts";

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-delivery-")));
  const runtime = path.join(path.dirname(root), path.basename(root) + "-external");
  const workflow: WorkflowState = { reqId: "req-1", name: "demo", repo: root, mode: "plan", createdAt: "2026-01-01", epicId: "epic-1" };
  fs.mkdirSync(path.join(root, ".workflow", workflow.reqId, "results"), { recursive: true });
  fs.writeFileSync(path.join(root, ".workflow", workflow.reqId, "state.json"), JSON.stringify(workflow));
  fs.writeFileSync(path.join(root, ".workflow", workflow.reqId, "prd.md"), "# approved\n");
  fs.writeFileSync(path.join(root, ".workflow", workflow.reqId, "results", "split.json"), JSON.stringify({
    status: "complete", prdPath: path.join(root, ".workflow", workflow.reqId, "prd.md"),
    prdSha256: "placeholder", created: [
      { id: "task-1", logicalId: "01", title: "one", depends_on: [] },
      { id: "task-2", logicalId: "02", title: "two", depends_on: ["01"] },
    ],
  }));
  const createHash = (value: Buffer) => cryptoCreateHash("sha256").update(value).digest("hex");
  const prdPath = path.join(root, ".workflow", workflow.reqId, "prd.md");
  const splitPath = path.join(root, ".workflow", workflow.reqId, "results", "split.json");
  const prdHash = createHash(fs.readFileSync(prdPath));
  const split = JSON.parse(fs.readFileSync(splitPath, "utf8")); split.prdSha256 = prdHash; fs.writeFileSync(splitPath, JSON.stringify(split));
  const issues: BdIssue[] = [
    { id: "task-1", title: "one", issue_type: "task", status: "open", assignee: null } as BdIssue,
    { id: "task-2", title: "two", issue_type: "task", status: "open", assignee: null } as BdIssue,
  ];
  const layout = { commonDir: path.join(root, ".git"), repositoryRoot: root, worktreeBase: runtime, worktreePath: path.join(runtime, "epic-1"), branch: "epic/epic-1", branchRef: "refs/heads/epic/epic-1", epicId: "epic-1" };
  const deps: DeliveryPrepareDeps = {
    states: () => [workflow], children: () => issues, assign: (_repo, id) => { issues.find((i) => i.id === id)!.assignee = "pi-workflow.dev"; },
    head: () => "0123456789012345678901234567890123456789", readFile: (file) => fs.readFileSync(file, "utf8"),
    sha256: (file) => createHash(fs.readFileSync(file)), resolveLayout: () => layout, now: () => "2026-01-01T00:00:00.000Z",
  };
  return { root, runtime, workflow, issues, deps };
}

test("prepare creates an external manifest and idempotently reuses it", () => {
  const f = fixture();
  try {
    const first = prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps });
    assert.equal(first.kind, "complete"); assert.equal(first.reused, false); assert.deepEqual(first.manifest.assignment.pendingTaskIds, []);
    const second = prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps });
    assert.equal(second.kind, "complete"); assert.equal(second.reused, true);
    assert.ok(second.manifest.manifestPath.startsWith(f.runtime)); assert.equal(fs.existsSync(f.runtime + "/epic-1"), false);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("prepare preserves partial assignment evidence and recovers same identity", () => {
  const f = fixture(); let calls = 0;
  f.deps.assign = (_repo, id) => { calls++; f.issues.find((i) => i.id === id)!.assignee = "pi-workflow.dev"; if (calls === 2) throw new Error("injected assignment failure"); };
  const failed = prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps });
  assert.equal(failed.kind, "failed"); assert.deepEqual(failed.manifest.assignment.assignedTaskIds, ["task-1"]);
  f.deps.assign = (_repo, id) => { f.issues.find((i) => i.id === id)!.assignee = "pi-workflow.dev"; };
  const recovered = prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps });
  assert.equal(recovered.kind, "complete"); assert.deepEqual(recovered.manifest.assignment.assignedTaskIds, ["task-1", "task-2"]);
  fs.rmSync(f.root, { recursive: true, force: true });
});

test("complete manifest rejects identity drift instead of overwriting", () => {
  const f = fixture();
  try {
    prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps });
    f.deps.head = () => "abcdefabcdefabcdefabcdefabcdefabcdefabcd";
    assert.throws(() => prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps }), /identity drift|GIT_ERROR/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("symlinked canonical PRD is rejected before assignment", () => {
  const f = fixture();
  try {
    const prd = path.join(f.root, ".workflow", f.workflow.reqId, "prd.md");
    fs.rmSync(prd); fs.symlinkSync(path.join(f.root, "outside.md"), prd); fs.writeFileSync(path.join(f.root, "outside.md"), "# outside\n");
    assert.throws(() => prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps }), /symlink|canonical PRD/);
    assert.equal(f.issues.every((task) => !task.assignee), true);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
