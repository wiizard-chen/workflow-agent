import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { listAllStates, sha256File } from "./runtime.ts";
import { gitHead, reqPath, type WorkflowState } from "../lib.ts";
import * as bd from "../bd.ts";
import { resolveEpicWorktreeLayout, type EpicWorktreeLayout, type EpicWorktreeOptions } from "./epic-worktrees.ts";

export const DELIVERY_MANIFEST_SCHEMA_VERSION = 1 as const;
export const DELIVERY_ASSIGNEE = "pi-workflow.dev" as const;
export type DeliveryStatus = "preparing" | "failed" | "complete";

export interface DeliveryTask {
  id: string;
  logicalId: string;
  title: string;
  depends_on: string[];
}

export interface DeliveryManifest {
  schemaVersion: typeof DELIVERY_MANIFEST_SCHEMA_VERSION;
  status: DeliveryStatus;
  repositoryRoot: string;
  epicId: string;
  branch: string;
  worktreePath: string;
  runtimeRoot: string;
  manifestPath: string;
  prdPath: string;
  prdSha256: string;
  splitManifestPath: string;
  splitSha256: string;
  tasks: DeliveryTask[];
  baselineHead: string;
  assignment: {
    assignedTaskIds: string[];
    pendingTaskIds: string[];
    failedTaskId?: string;
    error?: string;
  };
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface PrepareDeliveryResult {
  kind: "complete" | "failed";
  manifest: DeliveryManifest;
  reused: boolean;
  error?: string;
}

export interface DeliveryPrepareDeps {
  states: (repo: string) => WorkflowState[];
  children: typeof bd.children;
  assign: typeof bd.assign;
  head: (repo: string) => string | undefined;
  readFile: (file: string) => string;
  sha256: (file: string) => string | undefined;
  resolveLayout: (repo: string, epicId: string, options?: EpicWorktreeOptions) => EpicWorktreeLayout;
  now: () => string;
}

const defaultDeps: DeliveryPrepareDeps = {
  states: (repo) => listAllStates(repo),
  children: (repo, epicId) => bd.children(repo, epicId),
  assign: (repo, id, agent) => bd.assign(repo, id, agent),
  head: (repo) => gitHead(repo),
  readFile: (file) => fs.readFileSync(file, "utf8"),
  sha256: (file) => sha256File(file),
  resolveLayout: (repo, epicId, options) => resolveEpicWorktreeLayout(repo, epicId, options),
  now: () => new Date().toISOString(),
};

export class DeliveryPrepareError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = "DeliveryPrepareError"; this.code = code; }
}

function canonicalExisting(file: string, label: string): string {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); } catch (error) { throw new DeliveryPrepareError("MISSING_INPUT", `${label} 不存在:${file}`); }
  if (stat.isSymbolicLink()) throw new DeliveryPrepareError("SYMLINK_INPUT", `${label} 不得是 symlink:${file}`);
  if (!stat.isFile()) throw new DeliveryPrepareError("INVALID_INPUT", `${label} 必须是普通文件:${file}`);
  const resolved = path.resolve(file);
  const real = fs.realpathSync(file);
  if (resolved !== real) throw new DeliveryPrepareError("NONCANONICAL_INPUT", `${label} 不是 canonical path:${file}`);
  return real;
}

function canonicalFuture(file: string): string {
  let cursor = path.resolve(file);
  const missing: string[] = [];
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missing.unshift(path.basename(cursor));
    cursor = parent;
  }
  return path.join(fs.realpathSync(cursor), ...missing);
}

function assertCanonicalDirectory(dir: string, label: string): void {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(dir); } catch (error) { throw new DeliveryPrepareError("RUNTIME_ERROR", `${label} 不存在:${dir}`); }
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== path.resolve(dir)) {
    throw new DeliveryPrepareError("SYMLINK_RUNTIME", `${label} 必须是 canonical real directory:${dir}`);
  }
}

function mkdirNoFollow(dir: string): void {
  const resolved = path.resolve(dir);
  const parts = resolved.split(path.sep);
  let cursor = parts[0] || path.sep;
  for (const part of parts.slice(parts[0] === "" ? 1 : 1)) {
    if (!part) continue;
    cursor = path.join(cursor, part);
    try {
      const stat = fs.lstatSync(cursor);
      if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(cursor) !== cursor) {
        throw new DeliveryPrepareError("SYMLINK_RUNTIME", `runtime path component is not canonical:${cursor}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      fs.mkdirSync(cursor, { mode: 0o700 });
    }
  }
}

function ensureRuntimeRoot(layout: EpicWorktreeLayout): string {
  const root = path.join(layout.worktreeBase, ".pi-workflow-runtime", layout.epicId);
  const parent = path.dirname(root);
  // worktreeBase itself is computed by resolveEpicWorktreeLayout as a future
  // canonical path. Create only the external runtime; never create a worktree.
  const runtimeParent = path.dirname(parent);
  // Create each component with lstat checks so a symlink cannot be followed.
  mkdirNoFollow(runtimeParent);
  assertCanonicalDirectory(runtimeParent, "runtime parent");
  mkdirNoFollow(parent);
  assertCanonicalDirectory(parent, "runtime base");
  if (fs.existsSync(root)) assertCanonicalDirectory(root, "runtime root");
  else { mkdirNoFollow(root); }
  assertCanonicalDirectory(root, "runtime root");
  return root;
}

function readJson(file: string, deps: DeliveryPrepareDeps): any {
  try { return JSON.parse(deps.readFile(file)); }
  catch (error) { throw new DeliveryPrepareError("INVALID_SPLIT", `JSON 解析失败:${file}:${(error as Error).message}`); }
}

export function deliveryManifestPath(repository: string, epicId: string, options: EpicWorktreeOptions = {}): string {
  const layout = resolveEpicWorktreeLayout(repository, epicId, options);
  return path.join(layout.worktreeBase, ".pi-workflow-runtime", epicId, "delivery.json");
}

export function readDeliveryManifest(file: string): DeliveryManifest | undefined {
  if (!fs.existsSync(file)) return undefined;
  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); } catch { return undefined; }
  if (stat.isSymbolicLink() || !stat.isFile() || fs.realpathSync(file) !== path.resolve(file)) {
    throw new DeliveryPrepareError("SYMLINK_RUNTIME", `delivery manifest 不是 canonical regular file:${file}`);
  }
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as DeliveryManifest; }
  catch (error) { throw new DeliveryPrepareError("INVALID_MANIFEST", `delivery manifest 无法解析:${(error as Error).message}`); }
}

function sameStringArray(a: unknown, b: string[]): boolean {
  return Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]);
}

function validateSplit(split: any, splitPath: string, prdPath: string, prdHash: string, deps: DeliveryPrepareDeps): { hash: string; tasks: DeliveryTask[] } {
  if (!split || typeof split !== "object" || Array.isArray(split) || split.status !== "complete") {
    throw new DeliveryPrepareError("INVALID_SPLIT", "split manifest 必须是 complete");
  }
  const splitHash = deps.sha256(splitPath);
  if (!splitHash) throw new DeliveryPrepareError("INVALID_SPLIT", "无法计算 split manifest hash");
  if (split.sha256 !== undefined && split.sha256 !== splitHash) throw new DeliveryPrepareError("IDENTITY_DRIFT", "split manifest sha256 与文件 hash 不一致");
  if (typeof split.prdPath !== "string" || path.resolve(split.prdPath) !== prdPath || split.prdSha256 !== prdHash) {
    throw new DeliveryPrepareError("IDENTITY_DRIFT", "split manifest 的 PRD path/hash 与 canonical PRD 不一致");
  }
  if (!Array.isArray(split.created) || split.created.length === 0) throw new DeliveryPrepareError("INVALID_SPLIT", "split manifest 缺少完整 created task graph");
  const logical = new Set<string>();
  const ids = new Set<string>();
  const tasks: DeliveryTask[] = split.created.map((item: any) => {
    const id = String(item?.id ?? "");
    const logicalId = String(item?.logicalId ?? "");
    const title = String(item?.title ?? "");
    const depsList = Array.isArray(item?.depends_on) ? item.depends_on.map(String) : undefined;
    if (!id || !logicalId || !title || !depsList) throw new DeliveryPrepareError("INVALID_SPLIT", "split task 缺少 id/logicalId/title/depends_on");
    if (ids.has(id) || logical.has(logicalId)) throw new DeliveryPrepareError("INVALID_SPLIT", "split task id/logicalId 重复");
    ids.add(id); logical.add(logicalId);
    return { id, logicalId, title, depends_on: depsList };
  });
  for (const [index, task] of tasks.entries()) {
    for (const dep of task.depends_on) {
      const depIndex = tasks.findIndex((candidate) => candidate.logicalId === dep);
      if (depIndex < 0 || depIndex >= index || dep === task.logicalId) throw new DeliveryPrepareError("INVALID_SPLIT", `split dependency 无效:${task.logicalId}->${dep}`);
    }
  }
  return { hash: splitHash, tasks };
}

function immutableIdentity(manifest: DeliveryManifest): Record<string, unknown> {
  return {
    schemaVersion: manifest.schemaVersion, repositoryRoot: manifest.repositoryRoot, epicId: manifest.epicId,
    branch: manifest.branch, worktreePath: manifest.worktreePath, runtimeRoot: manifest.runtimeRoot,
    manifestPath: manifest.manifestPath, prdPath: manifest.prdPath, prdSha256: manifest.prdSha256,
    splitManifestPath: manifest.splitManifestPath, splitSha256: manifest.splitSha256,
    tasks: manifest.tasks, baselineHead: manifest.baselineHead,
  };
}

function assertIdentity(existing: DeliveryManifest, expected: DeliveryManifest): void {
  if (JSON.stringify(immutableIdentity(existing)) !== JSON.stringify(immutableIdentity(expected))) {
    throw new DeliveryPrepareError("IDENTITY_DRIFT", "已有 delivery manifest identity drift，拒绝覆盖/恢复");
  }
}

function writeAtomic(file: string, contents: string): void {
  const parent = path.dirname(file);
  assertCanonicalDirectory(parent, "manifest parent");
  const temp = path.join(parent, `.delivery-${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    fs.writeFileSync(fd, contents);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    try {
      const current = fs.lstatSync(file);
      if (current.isSymbolicLink()) throw new DeliveryPrepareError("SYMLINK_RUNTIME", `拒绝覆盖 symlink:${file}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    fs.renameSync(temp, file);
    try { const dirFd = fs.openSync(parent, fs.constants.O_RDONLY); fs.fsyncSync(dirFd); fs.closeSync(dirFd); } catch { /* best effort on platforms without directory fsync */ }
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.rmSync(temp, { force: true }); } catch { /* preserve original error */ }
    throw error;
  }
}

function withLock<T>(runtimeRoot: string, fn: () => T): T {
  const lock = path.join(runtimeRoot, "delivery.lock");
  let fd: number | undefined;
  try {
    fd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    fs.writeFileSync(fd, `${process.pid}\n`); fs.fsyncSync(fd);
    return fn();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new DeliveryPrepareError("LOCKED", `delivery prepare 已被锁定:${lock}`);
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.rmSync(lock, { force: true }); } catch { /* preserve operation result */ }
  }
}

function persist(manifest: DeliveryManifest): void {
  writeAtomic(manifest.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

export function prepareDelivery(args: {
  repository: string;
  epicId: string;
  worktreeOptions?: EpicWorktreeOptions;
  deps?: Partial<DeliveryPrepareDeps>;
}): PrepareDeliveryResult {
  const deps = { ...defaultDeps, ...args.deps };
  const layout = deps.resolveLayout(args.repository, args.epicId, args.worktreeOptions);
  const repositoryRoot = fs.realpathSync(layout.repositoryRoot);
  if (repositoryRoot !== path.resolve(layout.repositoryRoot)) throw new DeliveryPrepareError("NONCANONICAL_REPO", "必须从 canonical main repo prepare");
  const states = deps.states(repositoryRoot).filter((state) => state.epicId === args.epicId && path.resolve(state.repo) === repositoryRoot);
  if (states.length !== 1) throw new DeliveryPrepareError("STATE_AMBIGUOUS", `epic ${args.epicId} 必须唯一定位 workflow state，实际 ${states.length}`);
  const workflow = states[0];
  canonicalExisting(reqPath(workflow, "state.json"), "workflow state");
  const prdPath = canonicalExisting(reqPath(workflow, "prd.md"), "canonical PRD");
  const splitPath = canonicalExisting(reqPath(workflow, "results", "split.json"), "split manifest");
  const prdHash = deps.sha256(prdPath);
  if (!prdHash) throw new DeliveryPrepareError("INVALID_PRD", "无法计算 canonical PRD hash");
  const split = validateSplit(readJson(splitPath, deps), splitPath, prdPath, prdHash, deps);
  const baseline = deps.head(repositoryRoot);
  if (!baseline || !/^[0-9a-f]{40}$/.test(baseline)) throw new DeliveryPrepareError("GIT_ERROR", "无法读取 canonical main repo full HEAD");
  const runtimeCandidate = path.resolve(path.join(layout.worktreeBase, ".pi-workflow-runtime", layout.epicId));
  const runtimeRelative = path.relative(repositoryRoot, runtimeCandidate);
  if (runtimeRelative === "" || (!runtimeRelative.startsWith("..") && !path.isAbsolute(runtimeRelative))) {
    throw new DeliveryPrepareError("NON_EXTERNAL_RUNTIME", "delivery runtime 必须位于 canonical repo 外部");
  }
  const runtimeRoot = ensureRuntimeRoot(layout);
  if (runtimeRoot !== runtimeCandidate) throw new DeliveryPrepareError("NONCANONICAL_RUNTIME", "delivery runtime path identity drift");
  if (fs.existsSync(layout.worktreePath) && (fs.lstatSync(layout.worktreePath).isSymbolicLink() || fs.realpathSync(layout.worktreePath) !== path.resolve(layout.worktreePath))) {
    throw new DeliveryPrepareError("SYMLINK_RUNTIME", "deterministic worktree path 不得是 symlink");
  }
  const manifestPath = path.join(runtimeRoot, "delivery.json");
  const expected: DeliveryManifest = {
    schemaVersion: DELIVERY_MANIFEST_SCHEMA_VERSION, status: "preparing", repositoryRoot, epicId: args.epicId,
    branch: layout.branch, worktreePath: path.resolve(layout.worktreePath), runtimeRoot: path.resolve(runtimeRoot), manifestPath,
    prdPath, prdSha256: prdHash, splitManifestPath: splitPath, splitSha256: split.hash, tasks: split.tasks,
    baselineHead: baseline,
    assignment: { assignedTaskIds: [], pendingTaskIds: split.tasks.map((task) => task.id) },
    startedAt: deps.now(), updatedAt: deps.now(),
  };
  const existing = readDeliveryManifest(manifestPath);
  if (existing) {
    assertIdentity(existing, expected);
    expected.startedAt = existing.startedAt;
    expected.assignment = { ...existing.assignment, assignedTaskIds: [...existing.assignment.assignedTaskIds], pendingTaskIds: [...existing.assignment.pendingTaskIds] };
  }
  const taskIssues = deps.children(repositoryRoot, args.epicId).filter((issue) => issue.issue_type === "task");
  const expectedIds = split.tasks.map((task) => task.id);
  const actualIds = taskIssues.map((task) => task.id);
  if (new Set(actualIds).size !== actualIds.length || actualIds.length !== expectedIds.length || !expectedIds.every((id) => actualIds.includes(id))) {
    throw new DeliveryPrepareError("TASK_GRAPH_DRIFT", `Beads task set 与 split manifest 不一致: expected=${expectedIds.join(",")}, actual=${actualIds.join(",")}`);
  }
  const invalid = taskIssues.filter((task) => task.status !== "open" || (!!task.assignee?.trim() && task.assignee.trim() !== DELIVERY_ASSIGNEE));
  if (invalid.length) throw new DeliveryPrepareError("TASK_STATE_INVALID", `task 必须全部 open 且 unassigned 或 ${DELIVERY_ASSIGNEE}:${invalid.map((task) => `${task.id}=${task.status}/${task.assignee ?? ""}`).join(",")}`);
  const assigned = new Set<string>(expected.assignment.assignedTaskIds);
  // Trust only current canonical Beads identity when recovering evidence.
  for (const task of taskIssues) if (task.assignee?.trim() === DELIVERY_ASSIGNEE) assigned.add(task.id);
  expected.assignment.assignedTaskIds = expectedIds.filter((id) => assigned.has(id));
  expected.assignment.pendingTaskIds = expectedIds.filter((id) => !assigned.has(id));
  if (existing?.status === "complete") return { kind: "complete", manifest: existing, reused: true };
  expected.updatedAt = deps.now();
  return withLock(runtimeRoot, () => {
    const inside = readDeliveryManifest(manifestPath);
    if (inside) assertIdentity(inside, expected);
    persist(expected);
    try {
      for (const task of taskIssues.filter((task) => !assigned.has(task.id))) {
        try { deps.assign(repositoryRoot, task.id, DELIVERY_ASSIGNEE); }
        catch (error) {
          expected.status = "failed"; expected.assignment.failedTaskId = task.id; expected.assignment.error = (error as Error).message;
          expected.assignment.pendingTaskIds = expectedIds.filter((id) => !assigned.has(id)); expected.updatedAt = deps.now(); persist(expected);
          return { kind: "failed", manifest: expected, reused: false, error: expected.assignment.error };
        }
        assigned.add(task.id); expected.assignment.assignedTaskIds = expectedIds.filter((id) => assigned.has(id));
        expected.assignment.pendingTaskIds = expectedIds.filter((id) => !assigned.has(id));
        expected.assignment.failedTaskId = undefined; expected.assignment.error = undefined; expected.updatedAt = deps.now(); persist(expected);
      }
      expected.status = "complete"; expected.updatedAt = deps.now(); expected.completedAt = expected.updatedAt; persist(expected);
      return { kind: "complete", manifest: expected, reused: !!existing };
    } catch (error) {
      expected.status = "failed"; expected.assignment.error = (error as Error).message; expected.updatedAt = deps.now(); persist(expected);
      return { kind: "failed", manifest: expected, reused: false, error: expected.assignment.error };
    }
  });
}

/** Compatibility alias used by focused fixtures and future runtime callers. */
export const prepareDeliveryManifest = prepareDelivery;
