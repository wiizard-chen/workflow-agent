import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHash as cryptoCreateHash } from "node:crypto";
import { prepareDelivery, type DeliveryPrepareDeps } from "../extensions/workflow/delivery.ts";
import { cmdPrepare } from "../extensions/workflow/commands/prepare.ts";
import type { WorkflowState } from "../extensions/lib.ts";
import type { BdIssue, DependencyEdge } from "../extensions/bd.ts";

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
  const dependencyEdges: DependencyEdge[] = [
    { issue_id: "task-2", depends_on_id: "task-1", type: "blocks" },
  ];
  const layout = { commonDir: path.join(root, ".git"), repositoryRoot: root, worktreeBase: runtime, worktreePath: path.join(runtime, "epic-1"), branch: "epic/epic-1", branchRef: "refs/heads/epic/epic-1", epicId: "epic-1" };
  const deps: DeliveryPrepareDeps = {
    states: () => [workflow], children: () => issues, dependencyEdges: () => dependencyEdges, assign: (_repo, id) => { issues.find((i) => i.id === id)!.assignee = "pi-workflow.dev"; },
    head: () => "0123456789012345678901234567890123456789", readFile: (file) => fs.readFileSync(file, "utf8"),
    sha256: (file) => createHash(fs.readFileSync(file)), resolveLayout: () => layout, now: () => "2026-01-01T00:00:00.000Z",
  };
  return { root, runtime, workflow, issues, dependencyEdges, deps };
}

function cleanup(f: ReturnType<typeof fixture>): void {
  fs.rmSync(f.root, { recursive: true, force: true });
  fs.rmSync(f.runtime, { recursive: true, force: true });
}
test("cmdPrepare reports partial assignment as an error instead of success", () => {
  const notifications: Array<{ message: string; level: string }> = [];
  const manifest = { epicId: "epic-1", manifestPath: "/tmp/delivery.json", baselineHead: "0".repeat(40), tasks: [{ id: "task-1" }], assignment: { assignedTaskIds: [], pendingTaskIds: ["task-1"] } };
  const result = cmdPrepare({ cwd: "/canonical", ui: { notify: (message: string, level: string) => notifications.push({ message, level }) } } as any, "epic-1", {
    prepare: () => ({ kind: "failed", manifest, reused: false, error: "assignment failed" } as any),
  });
  assert.deepEqual(result, []);
  assert.equal(notifications.length, 1); assert.equal(notifications[0].level, "error");
  assert.match(notifications[0].message, /assignment failed|pending/); assert.doesNotMatch(notifications[0].message, /✓/);
});

test("prepare creates an external manifest and idempotently reuses it", () => {
  const f = fixture();
  try {
    const first = prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps });
    assert.equal(first.kind, "complete"); assert.equal(first.reused, false); assert.deepEqual(first.manifest.assignment.pendingTaskIds, []);
    const second = prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps });
    assert.equal(second.kind, "complete"); assert.equal(second.reused, true);
    assert.ok(second.manifest.manifestPath.startsWith(f.runtime)); assert.equal(fs.existsSync(second.manifest.manifestPath), true);
  } finally { cleanup(f); }
});

test("prepare preserves partial assignment evidence and recovers same identity", () => {
  const f = fixture(); let calls = 0;
  try {
    f.deps.assign = (_repo, id) => { calls++; f.issues.find((i) => i.id === id)!.assignee = "pi-workflow.dev"; if (calls === 2) throw new Error("injected assignment failure"); };
    const failed = prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps });
    assert.equal(failed.kind, "failed"); assert.deepEqual(failed.manifest.assignment.assignedTaskIds, ["task-1", "task-2"]);
    f.deps.assign = (_repo, id) => { f.issues.find((i) => i.id === id)!.assignee = "pi-workflow.dev"; };
    const recovered = prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps });
    assert.equal(recovered.kind, "complete"); assert.deepEqual(recovered.manifest.assignment.assignedTaskIds, ["task-1", "task-2"]);
  } finally { cleanup(f); }
});

test("complete manifest rejects identity drift instead of overwriting", () => {
  const f = fixture();
  try {
    prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps });
    f.deps.head = () => "abcdefabcdefabcdefabcdefabcdefabcdefabcd";
    assert.throws(() => prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps }), /identity drift|GIT_ERROR/);
  } finally { cleanup(f); }
});

test("symlinked canonical PRD is rejected before assignment", () => {
  const f = fixture();
  try {
    const prd = path.join(f.root, ".workflow", f.workflow.reqId, "prd.md");
    fs.rmSync(prd); fs.symlinkSync(path.join(f.root, "outside.md"), prd); fs.writeFileSync(path.join(f.root, "outside.md"), "# outside\n");
    assert.throws(() => prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps }), /symlink|canonical PRD/);
    assert.equal(f.issues.every((task) => !task.assignee), true);
  } finally { cleanup(f); }
});

test("held delivery lock remains owned by the original holder", () => {
  const f = fixture();
  try {
    const runtimeRoot = path.join(f.runtime, ".pi-workflow-runtime", "epic-1");
    fs.mkdirSync(runtimeRoot, { recursive: true });
    const lock = path.join(runtimeRoot, "delivery.lock"); fs.writeFileSync(lock, "holder\n");
    assert.throws(() => prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps }), (error: unknown) => (error as { code?: string }).code === "LOCKED");
    assert.equal(fs.readFileSync(lock, "utf8"), "holder\n");
  } finally { cleanup(f); }
});

test("malformed manifest and invalid assignment partition fail before Beads mutation", () => {
  const f = fixture();
  try {
    const runtimeRoot = path.join(f.runtime, ".pi-workflow-runtime", "epic-1"); fs.mkdirSync(runtimeRoot, { recursive: true });
    const manifest = path.join(runtimeRoot, "delivery.json");
    fs.writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, status: "complete", assignment: { assignedTaskIds: ["task-1"], pendingTaskIds: ["task-1"] } }));
    assert.throws(() => prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps }), (error: unknown) => (error as { code?: string }).code === "INVALID_MANIFEST");
    assert.equal(f.issues.every((task) => !task.assignee), true);
  } finally { cleanup(f); }
});

for (const [label, mutate] of [
  ["foreign", (f: ReturnType<typeof fixture>) => { f.issues[0].assignee = "other-agent"; }],
  ["reviewer", (f: ReturnType<typeof fixture>) => { f.issues[0].assignee = "pi-workflow.reviewer"; }],
  ["in_progress", (f: ReturnType<typeof fixture>) => { f.issues[0].status = "in_progress"; }],
  ["closed", (f: ReturnType<typeof fixture>) => { f.issues[0].status = "closed"; }],
] as const) {
  test(`rejects ${label} task state before assignment`, () => {
    const f = fixture();
    try { mutate(f); assert.throws(() => prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps }), (error: unknown) => (error as { code?: string }).code === "TASK_STATE_INVALID"); assert.equal(f.issues[1].assignee, null); }
    finally { cleanup(f); }
  });
}

test("missing and extra Beads children fail closed", () => {
  for (const change of ["missing", "extra"]) {
    const f = fixture();
    try {
      if (change === "missing") f.issues.pop();
      else f.issues.push({ id: "task-3", title: "extra", issue_type: "task", status: "open", assignee: null } as BdIssue);
      assert.throws(() => prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps }), (error: unknown) => (error as { code?: string }).code === "TASK_GRAPH_DRIFT");
      assert.equal(f.issues.every((task) => !task.assignee), true);
    } finally { cleanup(f); }
  }
});

test("missing, reversed, extra, and external Beads dependency edges fail closed", () => {
  for (const change of ["missing", "reversed", "extra", "external"] as const) {
    const f = fixture();
    try {
      if (change === "missing") f.dependencyEdges.length = 0;
      if (change === "reversed") f.dependencyEdges.splice(0, 1, { issue_id: "task-1", depends_on_id: "task-2", type: "blocks" });
      if (change === "extra") f.dependencyEdges.push({ issue_id: "task-1", depends_on_id: "task-2", type: "blocks" });
      if (change === "external") f.dependencyEdges.splice(0, 1, { issue_id: "task-2", depends_on_id: "outside-task", type: "blocks" });
      assert.throws(() => prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps }), (error: unknown) => (error as { code?: string }).code === "TASK_GRAPH_DRIFT", change);
      assert.equal(f.issues.every((task) => !task.assignee), true, change);
    } finally { cleanup(f); }
  }
});

test("runtime and manifest symlinks are rejected", () => {
  const f = fixture();
  let target: string | undefined;
  try {
    target = fs.mkdtempSync(path.join(os.tmpdir(), "wf-runtime-target-"));
    fs.symlinkSync(target, f.runtime);
    assert.throws(() => prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps }), (error: unknown) => (error as { code?: string }).code === "SYMLINK_RUNTIME");
    fs.rmSync(f.runtime, { recursive: true, force: true }); fs.rmSync(target, { recursive: true, force: true }); target = undefined;
    const first = prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps });
    const manifest = first.manifest.manifestPath; const outside = path.join(f.runtime, "outside.json");
    fs.writeFileSync(outside, fs.readFileSync(manifest)); fs.rmSync(manifest); fs.symlinkSync(outside, manifest);
    assert.throws(() => prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps }), (error: unknown) => (error as { code?: string }).code === "SYMLINK_RUNTIME");
  } finally { if (target) fs.rmSync(target, { recursive: true, force: true }); cleanup(f); }
});

test("complete replay recovers assignment drift from canonical Beads", () => {
  const f = fixture();
  try {
    const first = prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps });
    f.issues[1].assignee = null;
    let calls = 0; f.deps.assign = (_repo, id) => { calls++; f.issues.find((i) => i.id === id)!.assignee = "pi-workflow.dev"; };
    const replay = prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps });
    assert.equal(replay.kind, "complete"); assert.equal(calls, 1); assert.equal(f.issues[1].assignee, "pi-workflow.dev"); assert.equal(first.manifest.status, "complete");
  } finally { cleanup(f); }
});

test("invocation from a linked/symlinked path is rejected", () => {
  const f = fixture();
  let linked: string | undefined;
  try {
    linked = path.join(path.dirname(f.root), `${path.basename(f.root)}-linked`); fs.symlinkSync(f.root, linked);
    assert.throws(() => prepareDelivery({ repository: linked, epicId: "epic-1", deps: f.deps }), (error: unknown) => (error as { code?: string }).code === "NONCANONICAL_REPO");
    assert.equal(f.issues.every((task) => !task.assignee), true);
  } finally { if (linked) fs.rmSync(linked, { force: true }); cleanup(f); }
});

test("identity is sampled after lock entry and stale interleaving is never persisted", () => {
  const f = fixture();
  let head = "0123456789012345678901234567890123456789";
  let childrenCalls = 0;
  const originalChildren = f.deps.children;
  try {
    const runtimeRoot = path.join(f.runtime, ".pi-workflow-runtime", "epic-1");
    fs.mkdirSync(runtimeRoot, { recursive: true });
    const lock = path.join(runtimeRoot, "delivery.lock"); fs.writeFileSync(lock, "holder\n");
    let stateReads = 0;
    f.deps.states = () => { stateReads++; return [f.workflow]; };
    assert.throws(() => prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps }), (error: unknown) => (error as { code?: string }).code === "LOCKED");
    assert.equal(stateReads, 0);
    fs.rmSync(lock);
    f.deps.children = (...args) => {
      childrenCalls++;
      if (childrenCalls === 1) {
        const prd = path.join(f.root, ".workflow", f.workflow.reqId, "prd.md");
        const splitPath = path.join(f.root, ".workflow", f.workflow.reqId, "results", "split.json");
        fs.writeFileSync(prd, "# changed while contender entered\n");
        const split = JSON.parse(fs.readFileSync(splitPath, "utf8"));
        split.prdSha256 = cryptoCreateHash("sha256").update(fs.readFileSync(prd)).digest("hex");
        fs.writeFileSync(splitPath, JSON.stringify(split));
        head = "abcdefabcdefabcdefabcdefabcdefabcdefabcd";
      }
      return originalChildren(...args);
    };
    f.deps.head = () => head;
    assert.throws(() => prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps }), (error: unknown) => (error as { code?: string }).code === "IDENTITY_DRIFT");
    assert.equal(fs.existsSync(path.join(runtimeRoot, "delivery.json")), false, "stale identity must not be persisted");
  } finally { cleanup(f); }
});

test("mutate-then-throw with failed children reconciliation persists indeterminate evidence", () => {
  const f = fixture();
  let failChildren = false;
  try {
    f.deps.assign = (_repo, id) => {
      f.issues.find((issue) => issue.id === id)!.assignee = "pi-workflow.dev";
      failChildren = true;
      throw new Error("assign applied then threw");
    };
    f.deps.children = () => {
      if (failChildren) throw new Error("children unavailable");
      return f.issues;
    };
    const failed = prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps });
    assert.equal(failed.kind, "failed");
    assert.equal(failed.manifest.assignment.reconciliation, "indeterminate");
    assert.deepEqual(failed.manifest.assignment.assignedTaskIds, []);
    assert.deepEqual(failed.manifest.assignment.pendingTaskIds, []);
    assert.match(failed.manifest.assignment.error ?? "", /reconciliation unavailable/);
    failChildren = false;
    f.deps.assign = (_repo, id) => { f.issues.find((issue) => issue.id === id)!.assignee = "pi-workflow.dev"; };
    const recovered = prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps });
    assert.equal(recovered.kind, "complete");
    assert.deepEqual(recovered.manifest.assignment.assignedTaskIds, ["task-1", "task-2"]);
  } finally { cleanup(f); }
});

test("identity drift after the first assignment prevents stale checkpoints and later assignments", () => {
  const f = fixture();
  let head = "0123456789012345678901234567890123456789";
  let assignCalls = 0;
  try {
    f.deps.head = () => head;
    f.deps.assign = (_repo, id) => {
      assignCalls++;
      f.issues.find((issue) => issue.id === id)!.assignee = "pi-workflow.dev";
      if (assignCalls === 1) {
        const prd = path.join(f.root, ".workflow", f.workflow.reqId, "prd.md");
        const splitPath = path.join(f.root, ".workflow", f.workflow.reqId, "results", "split.json");
        fs.writeFileSync(prd, "# changed after first assignment\n");
        const split = JSON.parse(fs.readFileSync(splitPath, "utf8"));
        split.prdSha256 = cryptoCreateHash("sha256").update(fs.readFileSync(prd)).digest("hex");
        fs.writeFileSync(splitPath, JSON.stringify(split));
        head = "abcdefabcdefabcdefabcdefabcdefabcdefabcd";
      }
    };
    assert.throws(() => prepareDelivery({ repository: f.root, epicId: "epic-1", deps: f.deps }), (error: unknown) => (error as { code?: string }).code === "IDENTITY_DRIFT");
    assert.equal(assignCalls, 1, "identity drift must stop before assigning the next task");
    assert.equal(f.issues[0].assignee, "pi-workflow.dev");
    assert.equal(f.issues[1].assignee, null);
    const manifest = JSON.parse(fs.readFileSync(path.join(f.runtime, ".pi-workflow-runtime", "epic-1", "delivery.json"), "utf8"));
    assert.deepEqual(manifest.assignment.assignedTaskIds, []);
    assert.deepEqual(manifest.assignment.pendingTaskIds, ["task-1", "task-2"]);
  } finally { cleanup(f); }
});
