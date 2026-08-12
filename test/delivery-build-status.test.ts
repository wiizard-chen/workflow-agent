import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { cmdPaneBuild, cmdPaneStatus } from "../extensions/workflow/commands/panes.ts";
import { readDeliveryManifest, readDeliveryBinding, validateDeliveryBinding, persistDeliveryBinding, createDeliveryBinding, type DeliveryManifest } from "../extensions/workflow/delivery.ts";
import type { BdIssue, DependencyEdge } from "../extensions/bd.ts";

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
  const dependencyEdges: DependencyEdge[] = [];
  const check = (m = manifest, l = layout, c = children, h = baselineHead, wh?: string, edges = dependencyEdges) => validateDeliveryBinding({ manifest: m, layout: l, repositoryRoot: repo, children: c, dependencyEdges: edges, head: h, worktreeHead: wh });
  return { repo, external, worktreePath, runtimeRoot, prdPath, splitPath, manifestPath, manifest, layout, children, dependencyEdges, baselineHead, check };
}
function cleanup(f: { repo: string; external: string }): void { fs.rmSync(f.repo, { recursive: true, force: true }); fs.rmSync(f.external, { recursive: true, force: true }); }

function commandDeps(f: ReturnType<typeof fixture>, options: { binding?: boolean; created?: boolean; head?: string; branchExists?: boolean } = {}): { deps: any; calls: any[] } {
  const calls: any[] = [];
  const api = {
    PROJECT_PANES_API_VERSION: 1 as const,
    async openProjectPane(request: any) {
      calls.push(["open", request]);
      return { ok: true, data: { projectRoot: f.worktreePath, binding: { paneId: "pane-1", projectRoot: f.worktreePath, herdrVersion: "herdr 0.8.0" } } };
    },
    async getProjectPaneStatus(request: any) {
      calls.push(["status", request]);
      return { ok: true, data: { state: "open", projectRoot: f.worktreePath, ownership: "verified", safeToClose: false, trust: "human-verification-required", binding: { paneId: "pane-1", projectRoot: f.worktreePath }, runtime: { paneId: "pane-1", agentStatus: "idle" } } };
    },
    async closeProjectPane(request: any) {
      calls.push(["close", request]);
      return { ok: true, data: { disposition: "closed", binding: { paneId: "pane-1" } } };
    },
  };
  const worktree = { path: f.worktreePath, head: options.head ?? f.baselineHead, branchRef: f.layout.branchRef, branch: f.layout.branch, epicId: f.layout.epicId, bare: false, detached: false, owned: true };
  let worktreeEnsured = options.binding !== false;
  const deps: any = {
    showEpic: () => ({ id: f.layout.epicId, title: "Epic", issue_type: "epic", status: "open", priority: 1, owner: null, created_at: "", updated_at: "" }),
    children: () => f.children,
    dependencyEdges: () => f.dependencyEdges,
    readyTasks: () => [{ ...f.children[0], assignee: "pi-workflow.dev" }],
    listWorktrees: () => options.binding === false ? [] : [worktree],
    resolveLayout: () => f.layout,
    loadApi: async () => api,
    run: (command: string) => command === "pi" ? { status: 0, stdout: "0.84.1\n", stderr: "" } : { status: 0, stdout: "herdr 0.8.0\n", stderr: "" },
    env: {}, delay: async () => {}, readRunState: () => undefined, lifecycleLease: async (_cwd: string, fn: any) => await fn(),
    readDeliveryManifest: () => f.manifest,
    readDeliveryBinding: (file: string) => options.binding === false ? undefined : readDeliveryBinding(file),
    branchExists: () => options.branchExists ?? worktreeEnsured,
    branchHead: () => options.head ?? f.baselineHead,
    gitHead: (repoPath: string) => repoPath === f.worktreePath ? (options.head ?? f.baselineHead) : f.baselineHead,
    ensureWorktree: () => {
      calls.push(["ensure"]);
      worktreeEnsured = true;
      if (!fs.existsSync(f.worktreePath)) fs.mkdirSync(f.worktreePath, { recursive: true });
      return { ...f.layout, created: options.created ?? false, reused: !(options.created ?? false), head: options.head ?? f.baselineHead };
    },
  };
  return { deps, calls };
}

function descendantCommit(repo: string, baseline: string, parent = true): string {
  const tree = git(repo, "show", "-s", "--format=%T", baseline);
  const args = ["commit-tree", tree, "-m", "descendant"];
  if (parent) args.splice(2, 0, "-p", baseline);
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@example.invalid" } }).trim();
}


test("manifest-bound build/status identity accepts matching canonical Git inputs", () => {
  const f = fixture();
  try { const result = f.check(); assert.equal(result.totalTaskCount, 1); assert.equal(result.closedTaskCount, 0); assert.equal(result.prdSha256, f.manifest.prdSha256); }
  finally { cleanup(f); }
});

test("legacy E40 on-disk split and delivery without parallel_safe normalize and bind compatibly", () => {
  const f = fixture();
  try {
    assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(f.splitPath, "utf8")).created[0], "parallel_safe"), false);
    assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(f.manifestPath, "utf8")).tasks[0], "parallel_safe"), false);
    const loaded = readDeliveryManifest(f.manifestPath)!;
    assert.equal(loaded.tasks[0].parallel_safe, false);
    const inspection = validateDeliveryBinding({ manifest: loaded, layout: f.layout, repositoryRoot: f.repo, children: f.children, dependencyEdges: f.dependencyEdges, head: f.baselineHead });
    assert.equal(inspection.totalTaskCount, 1); assert.equal(inspection.manifest.tasks[0].parallel_safe, false);
  } finally { cleanup(f); }
});
test("manifest binding rejects main, PRD, split, task, dependency, branch, worktree, and baseline drift", () => {
  const cases = ["main", "prd", "split", "task", "dependency", "branch", "worktree", "baseline"] as const;
  for (const name of cases) {
    const f = fixture();
    try {
      let expectedCode = name === "task" || name === "dependency" ? "TASK_GRAPH_DRIFT" : "IDENTITY_DRIFT";
      if (name === "main" || name === "baseline") { expectedCode = "BASELINE_DRIFT"; assert.throws(() => f.check(f.manifest, f.layout, f.children, "f".repeat(40)), (error: unknown) => (error as { code?: string }).code === expectedCode); continue; }
      if (name === "prd") fs.appendFileSync(f.prdPath, "drift\n");
      if (name === "split") {
        const split = JSON.parse(fs.readFileSync(f.splitPath, "utf8"));
        split.created[0].title = "drift";
        fs.writeFileSync(f.splitPath, `${JSON.stringify(split)}\n`);
      }
      if (name === "task") f.children.push(issue("unexpected"));
      if (name === "dependency") f.dependencyEdges.push({ issue_id: "epic-1.1", depends_on_id: "outside-task", type: "blocks" });
      if (name === "branch") f.layout.branch = "epic/other";
      if (name === "worktree") f.layout.worktreePath = path.join(f.external, "other");
      assert.throws(() => f.check(), (error: unknown) => (error as { code?: string }).code === expectedCode, name);
    } finally { cleanup(f); }
  }
});

test("cmdPaneBuild first-binds only a fresh exact-baseline worktree and writes an atomic manifest binding", async () => {
  const f = fixture();
  try {
    fs.rmSync(f.worktreePath, { recursive: true, force: true });
    const command = commandDeps(f, { binding: false, created: true });
    const notifications: any[] = [];
    const results = await cmdPaneBuild({ cwd: f.repo, ui: { notify: (message: string, level: string) => notifications.push({ message, level }) } } as any, f.layout.epicId, command.deps);
    assert.equal(results[0].ok, true, results[0].error);
    assert.equal(command.calls[0][0], "ensure");
    assert.equal(command.calls.some(([name]: any[]) => name === "open"), true);
    const binding = readDeliveryBinding(path.join(f.runtimeRoot, "delivery-binding.json"));
    assert.equal(binding?.manifestSha256, sha(f.manifestPath));
    assert.equal(binding?.baselineHead, f.baselineHead);
  } finally { cleanup(f); }
});

test("cmdPaneBuild rejects every preexisting unbound branch/path before ensure or pane open", async () => {
  for (const mode of ["branch", "path"] as const) {
    const f = fixture();
    try {
      if (mode === "branch") fs.rmSync(f.worktreePath, { recursive: true, force: true });
      if (mode === "path") fs.mkdirSync(f.worktreePath, { recursive: true });
      const command = commandDeps(f, { binding: false, branchExists: mode === "branch" });
      let ensured = false;
      command.deps.ensureWorktree = () => { ensured = true; throw new Error("ensure must not run"); };
      const results = await cmdPaneBuild({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, command.deps);
      assert.equal(results[0].ok, false, mode);
      assert.match(results[0].error ?? "", /preexisting (branch|path)/, mode);
      assert.equal(ensured, false, mode);
      assert.equal(command.calls.some(([name]: any[]) => name === "open"), false, mode);
    } finally { cleanup(f); }
  }
});

test("cmdPaneBuild and cmdPaneStatus reuse a bound descendant, while unrelated HEAD is drift", async () => {
  const f = fixture();
  try {
    fs.rmSync(f.worktreePath, { recursive: true, force: true });
    const first = commandDeps(f, { binding: false, created: true });
    const firstResult = await cmdPaneBuild({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, first.deps);
    assert.equal(firstResult[0].ok, true, firstResult[0].error);
    const descendant = descendantCommit(f.repo, f.baselineHead);
    const reuse = commandDeps(f, { created: false, head: descendant });
    const reused = await cmdPaneBuild({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, reuse.deps);
    assert.equal(reused[0].ok, true, reused[0].error);
    const status = await cmdPaneStatus({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, reuse.deps);
    assert.equal(status[0].ok, true, status[0].error);
    const unrelated = descendantCommit(f.repo, f.baselineHead, false);
    const drift = commandDeps(f, { created: false, head: unrelated });
    const driftResult = await cmdPaneStatus({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, drift.deps);
    assert.equal(driftResult[0].ok, false);
    assert.match(driftResult[0].error ?? "", /BASELINE_DRIFT|descend from baseline/);
  } finally { cleanup(f); }
});

test("cmdPaneBuild preserves a created mismatched worktree and never opens a pane", async () => {
  const f = fixture();
  try {
    fs.rmSync(f.worktreePath, { recursive: true, force: true });
    const wrong = descendantCommit(f.repo, f.baselineHead, false);
    const command = commandDeps(f, { binding: false, created: true, head: wrong });
    const results = await cmdPaneBuild({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, command.deps);
    assert.equal(results[0].ok, false);
    assert.match(results[0].error ?? "", /fresh exact-baseline/);
    assert.equal(command.calls.some(([name]: any[]) => name === "open"), false);
    assert.equal(fs.existsSync(f.worktreePath), true);
    assert.equal(readDeliveryBinding(path.join(f.runtimeRoot, "delivery-binding.json")), undefined);
  } finally { cleanup(f); }
});

test("cmdPaneStatus rejects a complete manifest with no binding receipt", async () => {
  const f = fixture();
  try {
    const command = commandDeps(f, { binding: false });
    const results = await cmdPaneStatus({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, command.deps);
    assert.equal(results[0].ok, false);
    assert.match(results[0].error ?? "", /without valid binding receipt/);
  } finally { cleanup(f); }
});

test("cmdPaneBuild and cmdPaneStatus retain no-manifest E17 compatibility", async () => {
  const f = fixture();
  try {
    const command = commandDeps(f);
    command.deps.readDeliveryManifest = () => undefined;
    const build = await cmdPaneBuild({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, command.deps);
    assert.equal(build[0].ok, true, build[0].error);
    const status = await cmdPaneStatus({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, command.deps);
    assert.equal(status[0].ok, true, status[0].error);
  } finally { cleanup(f); }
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

test("delivery binding receipt publication is exclusive under repeated writers", () => {
  const f = fixture();
  try {
    const file = path.join(f.runtimeRoot, "delivery-binding.json");
    const first = createDeliveryBinding(f.manifest, "2026-01-01T00:00:00.000Z");
    const second = createDeliveryBinding(f.manifest, "2026-01-01T00:00:01.000Z");
    persistDeliveryBinding(file, first);
    assert.throws(() => persistDeliveryBinding(file, second), (error: unknown) => (error as { code?: string }).code === "IDENTITY_DRIFT");
    assert.equal(readDeliveryBinding(file)?.createdAt, first.createdAt);
  } finally { cleanup(f); }
});

test("binding receipt survives pane-open failure and a retry reuses the bound worktree", async () => {
  const f = fixture();
  try {
    fs.rmSync(f.worktreePath, { recursive: true, force: true });
    const command = commandDeps(f, { binding: false, created: true });
    let opens = 0;
    command.deps.loadApi = async () => ({
      PROJECT_PANES_API_VERSION: 1,
      async openProjectPane() { opens += 1; if (opens === 1) return { ok: false, error: { code: "OPEN_FAILED", message: "injected" } }; return { ok: true, data: { projectRoot: f.worktreePath, binding: { paneId: "pane-1", projectRoot: f.worktreePath, herdrVersion: "herdr 0.8.0" } } }; },
      async getProjectPaneStatus() { return { ok: true, data: { state: "open", projectRoot: f.worktreePath, ownership: "verified", safeToClose: false, trust: "human-verification-required", binding: { paneId: "pane-1", projectRoot: f.worktreePath }, runtime: { paneId: "pane-1", agentStatus: "idle" } } }; },
    });
    const first = await cmdPaneBuild({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, command.deps);
    assert.equal(first[0].ok, false);
    assert.ok(readDeliveryBinding(path.join(f.runtimeRoot, "delivery-binding.json")));
    const retryDeps = commandDeps(f, { created: false });
    retryDeps.deps.loadApi = command.deps.loadApi;
    const retry = await cmdPaneBuild({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, retryDeps.deps);
    assert.equal(retry[0].ok, true, retry[0].error);
    assert.equal(opens, 2);
  } finally { cleanup(f); }
});

test("delivery source drift injected after binding is rejected before pane open", async () => {
  const f = fixture();
  try {
    fs.rmSync(f.worktreePath, { recursive: true, force: true });
    const command = commandDeps(f, { binding: false, created: true });
    let opened = false;
    command.deps.ensureWorktree = () => {
      fs.appendFileSync(f.prdPath, "drift-after-bind\n");
      fs.mkdirSync(f.worktreePath, { recursive: true });
      return { ...f.layout, created: true, reused: false, head: f.baselineHead };
    };
    command.deps.loadApi = async () => ({
      PROJECT_PANES_API_VERSION: 1,
      async openProjectPane() { opened = true; return { ok: true }; },
      async getProjectPaneStatus() { return { ok: true, data: {} }; },
    });
    const result = await cmdPaneBuild({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, command.deps);
    assert.equal(result[0].ok, false);
    assert.match(result[0].error ?? "", /PRD hash drift/);
    assert.equal(opened, false);
    assert.equal(fs.existsSync(f.worktreePath), true);
    assert.ok(readDeliveryBinding(path.join(f.runtimeRoot, "delivery-binding.json")));
  } finally { cleanup(f); }
});

test("status reports bound branch deletion as drift instead of absent progress", async () => {
  const f = fixture();
  try {
    persistDeliveryBinding(path.join(f.runtimeRoot, "delivery-binding.json"), createDeliveryBinding(f.manifest));
    const command = commandDeps(f, { binding: true, branchExists: false });
    const result = await cmdPaneStatus({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, command.deps);
    assert.equal(result[0].ok, false);
    assert.match(result[0].error ?? "", /bound branch is missing/);
  } finally { cleanup(f); }
});

test("build fails closed when prepare owns the external delivery lock before manifest publication", async () => {
  const f = fixture();
  try {
    fs.rmSync(f.manifestPath);
    const lock = path.join(f.runtimeRoot, "delivery.lock");
    fs.writeFileSync(lock, "prepare\n");
    const command = commandDeps(f, { binding: false });
    command.deps.readDeliveryManifest = () => undefined;
    let ensured = false;
    command.deps.ensureWorktree = () => { ensured = true; throw new Error("ensure must not run while locked"); };
    const result = await cmdPaneBuild({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, command.deps);
    assert.equal(result[0].ok, false);
    assert.match(result[0].error ?? "", /LOCKED|locked|锁定/);
    assert.equal(ensured, false);
    assert.equal(command.calls.some(([name]: any[]) => name === "open"), false);
  } finally { cleanup(f); }
});

test("build does not downgrade when a manifest appears or disappears during its locked interleaving", async () => {
  {
    const f = fixture();
    try {
      fs.rmSync(f.manifestPath);
      let published: DeliveryManifest | undefined;
      const command = commandDeps(f, { binding: false, created: false });
      command.deps.readDeliveryManifest = () => published;
      command.deps.ensureWorktree = () => {
        published = f.manifest;
        fs.mkdirSync(f.worktreePath, { recursive: true });
        return { ...f.layout, created: false, reused: true, head: f.baselineHead };
      };
      const result = await cmdPaneBuild({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, command.deps);
      assert.equal(result[0].ok, false);
      assert.match(result[0].error ?? "", /manifest appeared|unbound pane open/);
      assert.equal(command.calls.some(([name]: any[]) => name === "open"), false);
    } finally { cleanup(f); }
  }
  {
    const f = fixture();
    try {
      let published: DeliveryManifest | undefined = f.manifest;
      const command = commandDeps(f, { binding: false });
      command.deps.readDeliveryManifest = () => {
        const value = published;
        published = undefined;
        return value;
      };
      command.deps.ensureWorktree = () => { throw new Error("ensure must not run after manifest disappearance"); };
      const result = await cmdPaneBuild({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, command.deps);
      assert.equal(result[0].ok, false);
      assert.match(result[0].error ?? "", /消失|disappeared/);
      assert.equal(command.calls.some(([name]: any[]) => name === "open"), false);
    } finally { cleanup(f); }
  }
});

test("manifest-bound build rechecks branch existence after ensure and before pane open", async () => {
  const f = fixture();
  try {
    persistDeliveryBinding(path.join(f.runtimeRoot, "delivery-binding.json"), createDeliveryBinding(f.manifest));
    let branchPresent = true;
    const command = commandDeps(f, { binding: true });
    command.deps.branchExists = () => branchPresent;
    command.deps.ensureWorktree = () => {
      branchPresent = false;
      fs.mkdirSync(f.worktreePath, { recursive: true });
      return { ...f.layout, created: false, reused: true, head: f.baselineHead };
    };
    const result = await cmdPaneBuild({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, command.deps);
    assert.equal(result[0].ok, false);
    assert.match(result[0].error ?? "", /bound branch is missing/);
    assert.equal(command.calls.some(([name]: any[]) => name === "open"), false);
  } finally { cleanup(f); }
});

test("manifest-bound build re-reads branch object id before pane open", async () => {
  const f = fixture();
  try {
    persistDeliveryBinding(path.join(f.runtimeRoot, "delivery-binding.json"), createDeliveryBinding(f.manifest));
    const command = commandDeps(f, { binding: true });
    command.deps.branchExists = () => true;
    command.deps.branchHead = () => "f".repeat(40);
    const result = await cmdPaneBuild({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, command.deps);
    assert.equal(result[0].ok, false);
    assert.match(result[0].error ?? "", /HEAD drift/);
    assert.equal(command.calls.some(([name]: any[]) => name === "open"), false);
  } finally { cleanup(f); }
});

test("manifest-bound build revalidates manifest, Beads graph, and ref after pane open and rolls back idle pane", async () => {
  for (const drift of ["manifest", "dependency", "ref"] as const) {
    const f = fixture();
    try {
      persistDeliveryBinding(path.join(f.runtimeRoot, "delivery-binding.json"), createDeliveryBinding(f.manifest));
      const command = commandDeps(f, { binding: true });
      let branchHead = f.baselineHead;
      command.deps.branchHead = () => branchHead;
      command.deps.loadApi = async () => ({
        PROJECT_PANES_API_VERSION: 1,
        async openProjectPane(request: any) {
          command.calls.push(["open", request]);
          if (drift === "manifest") fs.appendFileSync(f.manifestPath, "\n");
          if (drift === "dependency") f.dependencyEdges.push({ issue_id: "epic-1.1", depends_on_id: "outside-task", type: "blocks" });
          if (drift === "ref") branchHead = "f".repeat(40);
          return { ok: true, data: { projectRoot: f.worktreePath, binding: { paneId: "pane-1", projectRoot: f.worktreePath, herdrVersion: "herdr 0.8.0" } } };
        },
        async getProjectPaneStatus(request: any) {
          command.calls.push(["status", request]);
          return { ok: true, data: { state: "open", projectRoot: f.worktreePath, ownership: "verified", safeToClose: true, trust: "human-verification-required", binding: { paneId: "pane-1", projectRoot: f.worktreePath }, runtime: { paneId: "pane-1", agentStatus: "idle" } } };
        },
        async closeProjectPane(request: any) {
          command.calls.push(["close", request]);
          return { ok: true, data: { disposition: "closed", binding: { paneId: "pane-1" } } };
        },
      });
      const result = await cmdPaneBuild({ cwd: f.repo, ui: { notify: () => {} } } as any, f.layout.epicId, command.deps);
      assert.equal(result[0].ok, false, drift);
      assert.equal(command.calls.some(([name]: any[]) => name === "open"), true, drift);
      assert.equal(command.calls.some(([name, request]: any[]) => name === "close" && request.requireIdle === true), true, drift);
      assert.match(result[0].error ?? "", drift === "manifest" ? /manifest.*drift|hash\/identity drift/ : drift === "dependency" ? /TASK_GRAPH_DRIFT|dependency/ : /HEAD drift/, drift);
    } finally { cleanup(f); }
  }
});
