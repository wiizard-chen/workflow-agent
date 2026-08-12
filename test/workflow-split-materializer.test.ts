import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ensureRequirementDirs, readJson, sha256File } from "../extensions/workflow/runtime.ts";
import { saveState, slug, type WorkflowState } from "../extensions/lib.ts";
import {
  materializeProductionSplit,
  writeNewSpecNoFollow,
  type SplitMaterializerDependencies,
} from "../extensions/workflow/tools/split.ts";
import type { BdIssue } from "../extensions/bd.ts";

function fixture() {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-split-materializer-")));
  const workflow: WorkflowState = {
    reqId: "req-1", name: "split", repo, mode: "build", createdAt: "now", epicId: "epic-1", subtaskIds: [],
  };
  ensureRequirementDirs(workflow);
  const canonicalPrdPath = path.join(repo, ".workflow", workflow.reqId, "prd.md");
  const manifestPath = path.join(repo, ".workflow", workflow.reqId, "results", "split.json");
  fs.writeFileSync(canonicalPrdPath, "# Approved PRD\n\nbody\n");
  const children: BdIssue[] = [];
  const deps: SplitMaterializerDependencies = {
    exists: fs.existsSync,
    readManifest: readJson,
    write: (file, contents) => fs.writeFileSync(file, contents),
    writeNewSpec: writeNewSpecNoFollow,
    sha256File,
    children: () => children,
    create: (_repo, opts) => {
      const id = `task-${children.length + 1}`;
      children.push({ id, title: opts.title, issue_type: "task", status: "open" } as BdIssue);
      return id;
    },
    depAdd: () => {},
    saveState,
    slug,
    now: () => "2026-01-01T00:00:00.000Z",
  };
  return { repo, workflow, canonicalPrdPath, manifestPath, children, deps };
}

const subtasks = [
  { id: "01", title: "First task", depends_on: [], parallel_safe: false, spec: "first spec" },
  { id: "02", title: "Second task", depends_on: ["01"], parallel_safe: true, spec: "second spec" },
];

console.log("production split materializer:");
{
  const f = fixture();
  const dependencies: string[][] = [];
  f.deps.depAdd = (_repo, dependent, dependency, type) => dependencies.push([dependent, dependency, type]);
  const result = materializeProductionSplit({ ...f, subtasks });
  assert.equal(result.kind, "created");
  assert.deepEqual(f.children.map((issue) => issue.id), ["task-1", "task-2"]);
  assert.deepEqual(dependencies, [["task-2", "task-1", "blocks"]]);
  assert.equal(readJson(f.manifestPath)?.status, "complete");
  assert.deepEqual(readJson(f.manifestPath)?.created.map((task: any) => task.parallel_safe), [false, true]);
  assert.equal(fs.readFileSync(path.join(f.repo, ".workflow", f.workflow.reqId, "subtasks/01-first-task.md"), "utf8"), "# First task\n\nfirst spec\n");
  assert.deepEqual(f.workflow.subtaskIds, ["task-1", "task-2"]);

  const reuse = materializeProductionSplit({ ...f, subtasks: [] });
  assert.equal(reuse.kind, "reuse");
  assert.deepEqual(f.workflow.subtaskIds, ["task-1", "task-2"]);
}

{
  const f = fixture();
  const first = materializeProductionSplit({ ...f, subtasks });
  assert.equal(first.kind, "created");
  fs.appendFileSync(f.canonicalPrdPath, "drift\n");
  const drift = materializeProductionSplit({ ...f, subtasks: [] });
  assert.equal(drift.kind, "reject");
}

{
  const f = fixture();
  const first = materializeProductionSplit({ ...f, subtasks });
  assert.equal(first.kind, "created");
  f.children.push({ id: "task-extra", title: "Drift", issue_type: "task", status: "open" } as BdIssue);
  const drift = materializeProductionSplit({ ...f, subtasks: [] });
  assert.equal(drift.kind, "reject");
}

{
  const f = fixture();
  let calls = 0;
  f.deps.create = (_repo, opts) => {
    calls++;
    if (calls === 2) throw new Error("fixture create failure");
    const id = "task-1";
    f.children.push({ id, title: opts.title, issue_type: "task", status: "open" } as BdIssue);
    return id;
  };
  const failed = materializeProductionSplit({ ...f, subtasks });
  assert.equal(failed.kind, "partial-failure");
  assert.equal(readJson(f.manifestPath)?.status, "failed");
  const retry = materializeProductionSplit({ ...f, subtasks });
  assert.equal(retry.kind, "reject");
}

{
  const f = fixture();
  const invalid = materializeProductionSplit({
    ...f,
    subtasks: [{ id: "01", title: "Bad", depends_on: ["02"], spec: "spec" }],
  });
  assert.equal(invalid.kind, "error");
  assert.match(invalid.kind === "error" ? invalid.message : "", /前面已定义/);
}

{
  for (const id of ["../../../outside", "a/b", "a\\b", ".", "..", " id", "id ", "a\n", "a\0"]) {
    const f = fixture(); let writes = 0; let creates = 0; let edges = 0;
    f.deps.write = () => { writes++; }; f.deps.writeNewSpec = () => { writes++; }; f.deps.create = () => { creates++; return "unexpected"; }; f.deps.depAdd = () => { edges++; };
    const result = materializeProductionSplit({ ...f, subtasks: [{ id, title: "Bad", depends_on: [], parallel_safe: false, spec: "spec" }] });
    assert.equal(result.kind, "error", JSON.stringify(id)); assert.equal(writes, 0, JSON.stringify(id)); assert.equal(creates, 0); assert.equal(edges, 0);
  }
}

{
  const f = fixture();
  const outside = path.join(f.repo, "outside.md");
  fs.writeFileSync(outside, "outside-safe\n");
  let creates = 0; let edges = 0;
  const defaultWriteNewSpec = f.deps.writeNewSpec;
  f.deps.writeNewSpec = (file, contents, canonicalParent) => {
    fs.symlinkSync(outside, file);
    defaultWriteNewSpec(file, contents, canonicalParent);
  };
  f.deps.create = () => { creates++; return "unexpected"; };
  f.deps.depAdd = () => { edges++; };
  const result = materializeProductionSplit({ ...f, subtasks: [subtasks[0]] });
  assert.equal(result.kind, "partial-failure");
  assert.equal(creates, 0); assert.equal(edges, 0);
  assert.equal(fs.readFileSync(outside, "utf8"), "outside-safe\n");
  assert.equal(readJson(f.manifestPath)?.status, "failed");
}

console.log("  ✓ create/dependency/manifest/state/reuse/drift/partial-failure/logical-id/no-follow validation");
