import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { listAllStates, sha256File } from "./runtime.ts";
import { gitHead, reqPath, type WorkflowState } from "../lib.ts";
import * as bd from "../bd.ts";
import type { BdIssue, DependencyEdge } from "../bd.ts";
import { resolveEpicWorktreeLayout, type EpicWorktreeLayout, type EpicWorktreeOptions } from "./epic-worktrees.ts";

export const DELIVERY_MANIFEST_SCHEMA_VERSION = 1 as const;
export const DELIVERY_BINDING_SCHEMA_VERSION = 1 as const;
export const DELIVERY_BINDING_FILE = "delivery-binding.json";
export const DELIVERY_ASSIGNEE = "pi-workflow.dev" as const;
export type DeliveryStatus = "preparing" | "failed" | "complete";

export interface DeliveryTask {
  id: string;
  logicalId: string;
  title: string;
  depends_on: string[];
  /** E41 split evidence; legacy E40 manifests normalize this to false. */
  parallel_safe: boolean;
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
    reconciliation?: "indeterminate";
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
  dependencyEdges: typeof bd.dependencyEdges;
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
  dependencyEdges: (repo, issueIds) => bd.dependencyEdges(repo, issueIds),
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

export interface DeliveryManifestSnapshot {
  manifest: DeliveryManifest;
  sha256: string;
  text: string;
}

interface CanonicalFileSnapshot {
  bytes: Buffer;
  text: string;
  sha256: string;
}

function readCanonicalFileSnapshot(file: string, label: string): CanonicalFileSnapshot {
  const resolved = path.resolve(file);
  let before: fs.Stats;
  try { before = fs.lstatSync(resolved); }
  catch (error) { throw new DeliveryPrepareError("MISSING_INPUT", `${label} 不存在:${resolved}`); }
  if (before.isSymbolicLink() || !before.isFile() || fs.realpathSync(resolved) !== resolved) {
    throw new DeliveryPrepareError("SYMLINK_INPUT", `${label} 不是 canonical regular file:${resolved}`);
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new DeliveryPrepareError("IDENTITY_DRIFT", `${label} 在 open 前发生 inode drift:${resolved}`);
    }
    const bytes = fs.readFileSync(fd);
    const after = fs.lstatSync(resolved);
    if (after.isSymbolicLink() || !after.isFile() || after.dev !== opened.dev || after.ino !== opened.ino || fs.realpathSync(resolved) !== resolved) {
      throw new DeliveryPrepareError("IDENTITY_DRIFT", `${label} 在 read 期间发生 inode drift:${resolved}`);
    }
    return { bytes, text: bytes.toString("utf8"), sha256: createHash("sha256").update(bytes).digest("hex") };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function readDeliveryManifestSnapshot(file: string): DeliveryManifestSnapshot | undefined {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new DeliveryPrepareError("INVALID_MANIFEST", `delivery manifest 无法读取:${file}:${(error as Error).message}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile() || fs.realpathSync(file) !== path.resolve(file)) {
    throw new DeliveryPrepareError("SYMLINK_RUNTIME", `delivery manifest 不是 canonical regular file:${file}`);
  }
  try {
    const snapshot = readCanonicalFileSnapshot(file, "delivery manifest");
    const value: unknown = JSON.parse(snapshot.text);
    return { manifest: validateDeliveryManifest(value, file), sha256: snapshot.sha256, text: snapshot.text };
  } catch (error) {
    if (error instanceof DeliveryPrepareError) throw error;
    throw new DeliveryPrepareError("INVALID_MANIFEST", `delivery manifest 无法解析:${(error as Error).message}`);
  }
}

export function readDeliveryManifest(file: string): DeliveryManifest | undefined {
  return readDeliveryManifestSnapshot(file)?.manifest;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function manifestTimestamp(value: unknown, label: string): string {
  if (typeof value !== "string" || !value || Number.isNaN(Date.parse(value))) {
    throw new DeliveryPrepareError("INVALID_MANIFEST", `${label} 必须是有效 timestamp`);
  }
  return value;
}

function manifestString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value) throw new DeliveryPrepareError("INVALID_MANIFEST", `${label} 必须是非空 string`);
  return value;
}

function validateDeliveryManifest(value: unknown, file: string): DeliveryManifest {
  if (!isRecord(value)) throw new DeliveryPrepareError("INVALID_MANIFEST", "delivery manifest 必须是 object");
  const allowedManifestKeys = new Set(["schemaVersion", "status", "repositoryRoot", "epicId", "branch", "worktreePath", "runtimeRoot", "manifestPath", "prdPath", "prdSha256", "splitManifestPath", "splitSha256", "tasks", "baselineHead", "assignment", "startedAt", "updatedAt", "completedAt"]);
  if ([...Object.keys(value)].some((key) => !allowedManifestKeys.has(key))) throw new DeliveryPrepareError("INVALID_MANIFEST", "manifest 包含未知字段");
  if (value.schemaVersion !== DELIVERY_MANIFEST_SCHEMA_VERSION ||
      !["preparing", "failed", "complete"].includes(value.status as string)) {
    throw new DeliveryPrepareError("INVALID_MANIFEST", "delivery manifest schemaVersion/status 无效");
  }
  const status = value.status as DeliveryStatus;
  const fields = ["repositoryRoot", "epicId", "branch", "worktreePath", "runtimeRoot", "manifestPath", "prdPath", "prdSha256", "splitManifestPath", "splitSha256", "baselineHead"] as const;
  for (const field of fields) manifestString(value[field], `manifest.${field}`);
  if (value.manifestPath !== path.resolve(file)) throw new DeliveryPrepareError("INVALID_MANIFEST", "manifestPath 必须指向当前 manifest 文件");
  if (!/^[0-9a-f]{40}$/.test(value.baselineHead as string) || !/^[0-9a-f]{64}$/.test(value.prdSha256 as string) || !/^[0-9a-f]{64}$/.test(value.splitSha256 as string)) {
    throw new DeliveryPrepareError("INVALID_MANIFEST", "manifest hash/head 格式无效");
  }
  if (!Array.isArray(value.tasks) || value.tasks.length === 0) throw new DeliveryPrepareError("INVALID_MANIFEST", "manifest.tasks 必须非空数组");
  const taskIds = new Set<string>();
  const logicalIds = new Set<string>();
  const tasks: DeliveryTask[] = [];
  for (const item of value.tasks) {
    if (!isRecord(item)) throw new DeliveryPrepareError("INVALID_MANIFEST", "manifest task shape 无效");
    const taskKeys = new Set(["id", "logicalId", "title", "depends_on", "parallel_safe"]);
    if ([...Object.keys(item)].some((key) => !taskKeys.has(key))) throw new DeliveryPrepareError("INVALID_MANIFEST", "manifest task 包含未知字段");
    if (typeof item.id !== "string" || !item.id || typeof item.logicalId !== "string" || !item.logicalId ||
        typeof item.title !== "string" || !item.title || !Array.isArray(item.depends_on) || !item.depends_on.every((dep) => typeof dep === "string" && dep.length > 0)) {
      throw new DeliveryPrepareError("INVALID_MANIFEST", "manifest task shape 无效");
    }
    if (taskIds.has(item.id) || logicalIds.has(item.logicalId)) throw new DeliveryPrepareError("INVALID_MANIFEST", `manifest task id/logicalId 重复:${item.id}`);
    if (new Set(item.depends_on).size !== item.depends_on.length) throw new DeliveryPrepareError("INVALID_MANIFEST", `manifest task dependency 重复:${item.id}`);
    if (item.parallel_safe !== undefined && typeof item.parallel_safe !== "boolean") throw new DeliveryPrepareError("INVALID_MANIFEST", "manifest task parallel_safe 必须是 boolean");
    taskIds.add(item.id); logicalIds.add(item.logicalId);
    tasks.push({ id: item.id, logicalId: item.logicalId, title: item.title, depends_on: [...item.depends_on] as string[], parallel_safe: item.parallel_safe === true });
  }
  for (const [index, task] of tasks.entries()) {
    for (const dep of task.depends_on) {
      if (!logicalIds.has(dep) || tasks.findIndex((candidate) => candidate.logicalId === dep) >= index) {
        throw new DeliveryPrepareError("INVALID_MANIFEST", `manifest dependency 无效:${task.logicalId}->${dep}`);
      }
    }
  }
  const assignmentKeys = new Set(["assignedTaskIds", "pendingTaskIds", "failedTaskId", "error", "reconciliation"]);
  if (!isRecord(value.assignment) || [...Object.keys(value.assignment)].some((key) => !assignmentKeys.has(key)) || !Array.isArray(value.assignment.assignedTaskIds) || !Array.isArray(value.assignment.pendingTaskIds)) {
    throw new DeliveryPrepareError("INVALID_MANIFEST", "manifest.assignment shape 无效");
  }
  const assigned = value.assignment.assignedTaskIds;
  const pending = value.assignment.pendingTaskIds;
  const indeterminate = value.assignment.reconciliation === "indeterminate";
  if (value.assignment.reconciliation !== undefined && !indeterminate) throw new DeliveryPrepareError("INVALID_MANIFEST", "assignment.reconciliation 无效");
  if (indeterminate && (assigned.length !== 0 || pending.length !== 0 || value.assignment.failedTaskId !== undefined)) {
    throw new DeliveryPrepareError("INVALID_MANIFEST", "indeterminate reconciliation 不得声称 assignment partition");
  }
  if (!indeterminate && ![...assigned, ...pending].every((id) => typeof id === "string" && taskIds.has(id))) {
    throw new DeliveryPrepareError("INVALID_MANIFEST", "assignment 含未知 task id");
  }
  if (!indeterminate && (new Set(assigned).size !== assigned.length || new Set(pending).size !== pending.length || assigned.some((id) => pending.includes(id)) || new Set([...assigned, ...pending]).size !== taskIds.size)) {
    throw new DeliveryPrepareError("INVALID_MANIFEST", "assignment 必须是不重叠且完整的 task partition");
  }
  if (!indeterminate && value.assignment.failedTaskId !== undefined && (typeof value.assignment.failedTaskId !== "string" || !pending.includes(value.assignment.failedTaskId))) {
    throw new DeliveryPrepareError("INVALID_MANIFEST", "failedTaskId 必须是 pending task");
  }
  if (value.assignment.error !== undefined && (typeof value.assignment.error !== "string" || !value.assignment.error)) {
    throw new DeliveryPrepareError("INVALID_MANIFEST", "assignment.error 必须是非空 string");
  }
  const startedAt = manifestTimestamp(value.startedAt, "startedAt");
  const updatedAt = manifestTimestamp(value.updatedAt, "updatedAt");
  const completedAt = value.completedAt === undefined ? undefined : manifestTimestamp(value.completedAt, "completedAt");
  if (status === "complete" && (indeterminate || pending.length !== 0 || !completedAt || value.assignment.failedTaskId !== undefined || value.assignment.error !== undefined)) {
    throw new DeliveryPrepareError("INVALID_MANIFEST", "complete manifest 必须全部 assigned 且无失败证据");
  }
  if (status === "preparing" && (indeterminate || completedAt !== undefined || value.assignment.failedTaskId !== undefined || value.assignment.error !== undefined)) throw new DeliveryPrepareError("INVALID_MANIFEST", "preparing manifest 不得有 completedAt/failed evidence");
  if (status === "failed" && (typeof value.assignment.error !== "string" || !value.assignment.error || completedAt !== undefined)) {
    throw new DeliveryPrepareError("INVALID_MANIFEST", "failed manifest 必须有 error 且不得有 completedAt");
  }
  return {
    schemaVersion: DELIVERY_MANIFEST_SCHEMA_VERSION, status, repositoryRoot: value.repositoryRoot as string,
    epicId: value.epicId as string, branch: value.branch as string, worktreePath: value.worktreePath as string,
    runtimeRoot: value.runtimeRoot as string, manifestPath: value.manifestPath as string, prdPath: value.prdPath as string,
    prdSha256: value.prdSha256 as string, splitManifestPath: value.splitManifestPath as string, splitSha256: value.splitSha256 as string,
    tasks, baselineHead: value.baselineHead as string,
    assignment: { assignedTaskIds: [...assigned] as string[], pendingTaskIds: [...pending] as string[],
      ...(value.assignment.failedTaskId === undefined ? {} : { failedTaskId: value.assignment.failedTaskId as string }),
      ...(value.assignment.error === undefined ? {} : { error: value.assignment.error as string }),
      ...(indeterminate ? { reconciliation: "indeterminate" as const } : {}) },
    startedAt, updatedAt, ...(completedAt === undefined ? {} : { completedAt }),
  };
}

export interface DeliveryBindingReceipt {
  schemaVersion: typeof DELIVERY_BINDING_SCHEMA_VERSION;
  manifestSha256: string;
  repositoryRoot: string;
  epicId: string;
  branch: string;
  worktreePath: string;
  baselineHead: string;
  createdAt: string;
}

export interface DeliveryBindingInspection {
  manifest: DeliveryManifest;
  closedTaskCount: number;
  totalTaskCount: number;
  prdSha256: string;
  splitSha256: string;
}

export function deliveryBindingPath(manifest: DeliveryManifest): string {
  return path.join(path.resolve(manifest.runtimeRoot), DELIVERY_BINDING_FILE);
}

function validateDeliveryBindingReceipt(value: unknown, file: string): DeliveryBindingReceipt {
  if (!isRecord(value)) throw new DeliveryPrepareError("INVALID_BINDING", "delivery binding receipt 必须是 object");
  const allowed = new Set(["schemaVersion", "manifestSha256", "repositoryRoot", "epicId", "branch", "worktreePath", "baselineHead", "createdAt"]);
  if ([...Object.keys(value)].some((key) => !allowed.has(key))) throw new DeliveryPrepareError("INVALID_BINDING", "delivery binding receipt 包含未知字段");
  if (value.schemaVersion !== DELIVERY_BINDING_SCHEMA_VERSION || typeof value.manifestSha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.manifestSha256) || typeof value.baselineHead !== "string" || !/^[0-9a-f]{40}$/.test(value.baselineHead)) throw new DeliveryPrepareError("INVALID_BINDING", "delivery binding receipt schema/hash/head 无效");
  for (const field of ["repositoryRoot", "epicId", "branch", "worktreePath"] as const) manifestString(value[field], `binding.${field}`);
  const createdAt = manifestTimestamp(value.createdAt, "binding.createdAt");
  if (path.basename(file) !== DELIVERY_BINDING_FILE) throw new DeliveryPrepareError("INVALID_BINDING", "delivery binding receipt path 无效");
  return { schemaVersion: DELIVERY_BINDING_SCHEMA_VERSION, manifestSha256: value.manifestSha256 as string, repositoryRoot: value.repositoryRoot as string, epicId: value.epicId as string, branch: value.branch as string, worktreePath: value.worktreePath as string, baselineHead: value.baselineHead as string, createdAt };
}

export function readDeliveryBinding(file: string): DeliveryBindingReceipt | undefined {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new DeliveryPrepareError("INVALID_BINDING", `delivery binding receipt 无法读取:${file}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile() || fs.realpathSync(file) !== path.resolve(file)) throw new DeliveryPrepareError("SYMLINK_RUNTIME", `delivery binding receipt 不是 canonical regular file:${file}`);
  try { return validateDeliveryBindingReceipt(JSON.parse(fs.readFileSync(file, "utf8")), file); }
  catch (error) { if (error instanceof DeliveryPrepareError) throw error; throw new DeliveryPrepareError("INVALID_BINDING", `delivery binding receipt 无法解析:${(error as Error).message}`); }
}

export function createDeliveryBinding(manifest: DeliveryManifest, now = new Date().toISOString(), expectedManifestSha256?: string): DeliveryBindingReceipt {
  const manifestSha256 = expectedManifestSha256 ?? sha256File(manifest.manifestPath);
  if (!manifestSha256) throw new DeliveryPrepareError("INVALID_MANIFEST", "无法计算 delivery manifest hash");
  return { schemaVersion: DELIVERY_BINDING_SCHEMA_VERSION, manifestSha256, repositoryRoot: path.resolve(manifest.repositoryRoot), epicId: manifest.epicId, branch: manifest.branch, worktreePath: path.resolve(manifest.worktreePath), baselineHead: manifest.baselineHead, createdAt: now };
}

export function persistDeliveryBinding(file: string, receipt: DeliveryBindingReceipt): void {
  validateDeliveryBindingReceipt(receipt, file);
  const parent = path.dirname(file);
  assertCanonicalDirectory(parent, "binding parent");
  const temp = path.join(parent, `.delivery-binding-${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(receipt, null, 2)}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    // link(2) is the exclusive publication point. Unlike lstat+rename it
    // cannot overwrite a receipt created by a concurrent binder.
    fs.linkSync(temp, file);
    fs.unlinkSync(temp);
    try { const dirFd = fs.openSync(parent, fs.constants.O_RDONLY); fs.fsyncSync(dirFd); fs.closeSync(dirFd); } catch { /* best effort */ }
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.rmSync(temp, { force: true }); } catch { /* preserve original error */ }
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new DeliveryPrepareError("IDENTITY_DRIFT", `delivery binding receipt 已存在，拒绝覆盖:${file}`);
    }
    throw error;
  }
}

export function validateDeliveryReceipt(args: { receipt: DeliveryBindingReceipt; manifest: DeliveryManifest; layout: EpicWorktreeLayout; repositoryRoot: string; manifestSha256?: string }): void {
  const { receipt, manifest, layout } = args;
  const hash = args.manifestSha256 ?? sha256File(manifest.manifestPath);
  const repositoryRoot = fs.realpathSync(args.repositoryRoot);
  if (!hash || receipt.manifestSha256 !== hash || receipt.schemaVersion !== DELIVERY_BINDING_SCHEMA_VERSION || receipt.repositoryRoot !== repositoryRoot || receipt.repositoryRoot !== manifest.repositoryRoot || receipt.repositoryRoot !== layout.repositoryRoot || receipt.epicId !== manifest.epicId || receipt.epicId !== layout.epicId || receipt.branch !== manifest.branch || receipt.branch !== layout.branch || path.resolve(receipt.worktreePath) !== path.resolve(manifest.worktreePath) || path.resolve(receipt.worktreePath) !== path.resolve(layout.worktreePath) || receipt.baselineHead !== manifest.baselineHead) throw new DeliveryPrepareError("IDENTITY_DRIFT", "delivery binding identity drift");
}

function isGitAncestor(repositoryRoot: string, base: string, descendant: string): boolean {
  const result = spawnSync("git", ["-C", repositoryRoot, "merge-base", "--is-ancestor", base, descendant], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  return result.status === 0;
}

function expectedDependencyEdgeKeys(tasks: DeliveryTask[]): string[] {
  const byLogicalId = new Map(tasks.map((task) => [task.logicalId, task.id]));
  return tasks.flatMap((task) => task.depends_on.map((logicalId) => `${task.id}\u0000${byLogicalId.get(logicalId)}`)).sort();
}

export function validateTaskDependencyGraph(tasks: DeliveryTask[], edges: DependencyEdge[]): void {
  const taskIds = new Set(tasks.map((task) => task.id));
  const actual = edges.map((edge) => {
    if (edge.type !== "blocks" || !taskIds.has(edge.issue_id) || !taskIds.has(edge.depends_on_id)) {
      throw new DeliveryPrepareError("TASK_GRAPH_DRIFT", `Beads dependency 超出 delivery task graph:${edge.issue_id}->${edge.depends_on_id}/${edge.type}`);
    }
    return `${edge.issue_id}\u0000${edge.depends_on_id}`;
  }).sort();
  const expected = expectedDependencyEdgeKeys(tasks);
  if (new Set(actual).size !== actual.length || JSON.stringify(actual) !== JSON.stringify(expected)) {
    const render = (values: string[]) => values.map((value) => value.replace("\u0000", "->")).join(",") || "(none)";
    throw new DeliveryPrepareError("TASK_GRAPH_DRIFT", `Beads dependency graph drift:expected=${render(expected)},actual=${render(actual)}`);
  }
}

/**
 * Reconcile a complete delivery receipt with the current repository, Git
 * layout, source inputs, and Beads children. This is intentionally read-only:
 * callers use it as the fail-closed gate immediately before opening a pane.
 */
export function validateDeliveryBinding(args: {
  manifest: DeliveryManifest;
  layout: EpicWorktreeLayout;
  repositoryRoot: string;
  children: BdIssue[];
  dependencyEdges: DependencyEdge[];
  head: string | undefined;
  worktreeHead?: string;
  receipt?: DeliveryBindingReceipt;
  manifestSha256?: string;
}): DeliveryBindingInspection {
  const { manifest, layout } = args;
  if (manifest.status !== "complete") {
    throw new DeliveryPrepareError("INVALID_MANIFEST", `delivery manifest status 必须是 complete:${manifest.status}`);
  }
  const repositoryRoot = fs.realpathSync(args.repositoryRoot);
  if (repositoryRoot !== path.resolve(args.repositoryRoot) || manifest.repositoryRoot !== repositoryRoot || layout.repositoryRoot !== repositoryRoot) {
    throw new DeliveryPrepareError("IDENTITY_DRIFT", `delivery repository identity drift:expected=${repositoryRoot},manifest=${manifest.repositoryRoot},layout=${layout.repositoryRoot}`);
  }
  if (manifest.epicId !== layout.epicId || manifest.branch !== layout.branch || path.resolve(manifest.worktreePath) !== path.resolve(layout.worktreePath)) {
    throw new DeliveryPrepareError("IDENTITY_DRIFT", `delivery epic/branch/worktree identity drift:epic=${manifest.epicId}/${layout.epicId},branch=${manifest.branch}/${layout.branch},worktree=${manifest.worktreePath}/${layout.worktreePath}`);
  }
  try {
    const worktreeStat = fs.lstatSync(layout.worktreePath);
    if (worktreeStat.isSymbolicLink() || fs.realpathSync(layout.worktreePath) !== path.resolve(layout.worktreePath)) {
      throw new DeliveryPrepareError("IDENTITY_DRIFT", `deterministic worktree path identity drift:${layout.worktreePath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (path.resolve(manifest.runtimeRoot) !== path.dirname(path.resolve(manifest.manifestPath)) || path.resolve(manifest.manifestPath) !== path.resolve(path.join(manifest.runtimeRoot, "delivery.json"))) {
    throw new DeliveryPrepareError("INVALID_MANIFEST", "delivery runtime/manifest path identity 无效");
  }
  const runtimeRelative = path.relative(repositoryRoot, path.resolve(manifest.runtimeRoot));
  if (runtimeRelative === "" || (!runtimeRelative.startsWith("..") && !path.isAbsolute(runtimeRelative))) {
    throw new DeliveryPrepareError("IDENTITY_DRIFT", "delivery runtime 不得位于 canonical main repo 内");
  }
  const prdPath = path.resolve(manifest.prdPath);
  const splitPath = path.resolve(manifest.splitManifestPath);
  const prdSnapshot = readCanonicalFileSnapshot(prdPath, "canonical PRD");
  const splitSnapshot = readCanonicalFileSnapshot(splitPath, "split manifest");
  if (fs.realpathSync(prdPath) !== prdPath || fs.realpathSync(splitPath) !== splitPath) {
    throw new DeliveryPrepareError("IDENTITY_DRIFT", "manifest PRD/split path 不是 canonical path");
  }
  const prdSha256 = prdSnapshot.sha256;
  if (prdSha256 !== manifest.prdSha256) {
    throw new DeliveryPrepareError("IDENTITY_DRIFT", `PRD hash drift:expected=${manifest.prdSha256},actual=${prdSha256}`);
  }
  let splitValue: unknown;
  try { splitValue = JSON.parse(splitSnapshot.text); }
  catch (error) { throw new DeliveryPrepareError("INVALID_SPLIT", `split manifest JSON 无效:${(error as Error).message}`); }
  const split = validateSplit(splitValue, splitPath, prdPath, prdSha256, {
    ...defaultDeps,
    readFile: (file) => file === splitPath ? splitSnapshot.text : fs.readFileSync(file, "utf8"),
    sha256: (file) => file === splitPath ? splitSnapshot.sha256 : sha256File(file),
  });
  const normalizedManifestTasks = manifest.tasks.map((task) => ({ ...task, parallel_safe: task.parallel_safe === true }));
  if (split.hash !== manifest.splitSha256 || JSON.stringify(split.tasks) !== JSON.stringify(normalizedManifestTasks)) {
    throw new DeliveryPrepareError("IDENTITY_DRIFT", `split identity drift:expected=${manifest.splitSha256},actual=${split.hash ?? "missing"}`);
  }
  const expectedIds = manifest.tasks.map((task) => task.id);
  const actualIds = args.children.filter((issue) => issue.issue_type === "task").map((issue) => issue.id);
  if (actualIds.length !== expectedIds.length || new Set(actualIds).size !== actualIds.length || !expectedIds.every((id) => actualIds.includes(id))) {
    throw new DeliveryPrepareError("TASK_GRAPH_DRIFT", `Beads task set drift:expected=${expectedIds.join(",")},actual=${actualIds.join(",")}`);
  }
  validateTaskDependencyGraph(manifest.tasks, args.dependencyEdges);
  if (!args.head || args.head !== manifest.baselineHead) {
    throw new DeliveryPrepareError("BASELINE_DRIFT", `canonical main baseline drift:expected=${manifest.baselineHead},actual=${args.head ?? "missing"}`);
  }
  if (args.receipt) validateDeliveryReceipt({ receipt: args.receipt, manifest, layout, repositoryRoot: args.repositoryRoot, manifestSha256: args.manifestSha256 });
  if (args.worktreeHead !== undefined && (!isGitAncestor(repositoryRoot, manifest.baselineHead, args.worktreeHead))) {
    throw new DeliveryPrepareError("BASELINE_DRIFT", `epic worktree HEAD must descend from baseline:expected=${manifest.baselineHead},actual=${args.worktreeHead}`);
  }
  return {
    manifest,
    closedTaskCount: args.children.filter((issue) => issue.issue_type === "task" && issue.status === "closed").length,
    totalTaskCount: expectedIds.length,
    prdSha256,
    splitSha256: split.hash,
  };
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
  const e41ParallelEvidence = split.created.some((item: any) => Object.prototype.hasOwnProperty.call(item ?? {}, "parallel_safe"));
  const logical = new Set<string>();
  const ids = new Set<string>();
  const tasks: DeliveryTask[] = split.created.map((item: any) => {
    const id = String(item?.id ?? "");
    const logicalId = String(item?.logicalId ?? "");
    const title = String(item?.title ?? "");
    const depsList = Array.isArray(item?.depends_on) ? item.depends_on.map(String) : undefined;
    const parallelSafe = item?.parallel_safe === undefined ? false : item.parallel_safe;
    if (e41ParallelEvidence && item?.parallel_safe === undefined) throw new DeliveryPrepareError("INVALID_SPLIT", "E41 split task 必须全部携带 parallel_safe");
    if (!id || !logicalId || !title || !depsList) throw new DeliveryPrepareError("INVALID_SPLIT", "split task 缺少 id/logicalId/title/depends_on");
    if (typeof parallelSafe !== "boolean") throw new DeliveryPrepareError("INVALID_SPLIT", "split task parallel_safe 必须是 boolean");
    if (ids.has(id) || logical.has(logicalId)) throw new DeliveryPrepareError("INVALID_SPLIT", "split task id/logicalId 重复");
    ids.add(id); logical.add(logicalId);
    return { id, logicalId, title, depends_on: depsList, parallel_safe: parallelSafe };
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
    tasks: manifest.tasks, baselineHead: manifest.baselineHead, startedAt: manifest.startedAt,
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

function ensureRuntimeRootPath(runtimeRoot: string): string {
  const root = path.resolve(runtimeRoot);
  const parent = path.dirname(root);
  mkdirNoFollow(parent);
  assertCanonicalDirectory(parent, "runtime parent");
  if (fs.existsSync(root)) assertCanonicalDirectory(root, "runtime root");
  else mkdirNoFollow(root);
  assertCanonicalDirectory(root, "runtime root");
  return root;
}

export async function withDeliveryLifecycleLease<T>(runtimeRoot: string, fn: () => Promise<T> | T): Promise<T> {
  const canonicalRoot = ensureRuntimeRootPath(runtimeRoot);
  const lock = path.join(canonicalRoot, "delivery.lock");
  let fd: number | undefined;
  let acquired = false;
  try {
    fd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    acquired = true;
    fs.writeFileSync(fd, `${process.pid}\n`); fs.fsyncSync(fd);
    return await fn();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new DeliveryPrepareError("LOCKED", `delivery lifecycle 已被锁定:${lock}`);
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (acquired) {
      try { fs.rmSync(lock, { force: true }); } catch { /* preserve operation result */ }
    }
  }
}

function withLock<T>(runtimeRoot: string, fn: () => T): T {
  const lock = path.join(runtimeRoot, "delivery.lock");
  let fd: number | undefined;
  let acquired = false;
  try {
    fd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    acquired = true;
    fs.writeFileSync(fd, `${process.pid}\n`); fs.fsyncSync(fd);
    return fn();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new DeliveryPrepareError("LOCKED", `delivery prepare 已被锁定:${lock}`);
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    // A contender that failed O_EXCL must never remove the owner's lock.
    if (acquired) {
      try { fs.rmSync(lock, { force: true }); } catch { /* preserve operation result */ }
    }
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
  const invocationRoot = path.resolve(args.repository);
  if (invocationRoot !== repositoryRoot || fs.realpathSync(invocationRoot) !== invocationRoot) {
    throw new DeliveryPrepareError("NONCANONICAL_REPO", "必须从 canonical main repo 根目录 prepare");
  }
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

  return withLock(runtimeRoot, () => {
    // Every mutable delivery identity is sampled only after this invocation owns
    // the lock. This prevents a contender from carrying a pre-lock snapshot
    // across another invocation's delivery.
    const sampleExpected = (startedAt?: string): { expected: DeliveryManifest; existing?: DeliveryManifest } => {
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
      const existing = readDeliveryManifest(manifestPath);
      const expected: DeliveryManifest = {
        schemaVersion: DELIVERY_MANIFEST_SCHEMA_VERSION, status: "preparing", repositoryRoot, epicId: args.epicId,
        branch: layout.branch, worktreePath: path.resolve(layout.worktreePath), runtimeRoot: path.resolve(runtimeRoot), manifestPath,
        prdPath, prdSha256: prdHash, splitManifestPath: splitPath, splitSha256: split.hash, tasks: split.tasks,
        baselineHead: baseline,
        assignment: { assignedTaskIds: [], pendingTaskIds: split.tasks.map((task) => task.id) },
        startedAt: startedAt ?? existing?.startedAt ?? deps.now(), updatedAt: deps.now(),
      };
      if (existing) assertIdentity(existing, expected);
      return { expected, existing };
    };

    const first = sampleExpected();
    const expected = first.expected;
    const inside = first.existing;
    const expectedIds = expected.tasks.map((task) => task.id);
    const readAndValidateChildren = (): BdIssue[] => {
      const taskIssues = deps.children(repositoryRoot, args.epicId).filter((issue) => issue.issue_type === "task");
      const actualIds = taskIssues.map((task) => task.id);
      if (new Set(actualIds).size !== actualIds.length || actualIds.length !== expectedIds.length || !expectedIds.every((id) => actualIds.includes(id))) {
        throw new DeliveryPrepareError("TASK_GRAPH_DRIFT", `Beads task set 与 split manifest 不一致: expected=${expectedIds.join(",")}, actual=${actualIds.join(",")}`);
      }
      validateTaskDependencyGraph(expected.tasks, deps.dependencyEdges(repositoryRoot, expectedIds));
      const invalid = taskIssues.filter((task) => task.status !== "open" || (!!task.assignee?.trim() && task.assignee.trim() !== DELIVERY_ASSIGNEE));
      if (invalid.length) throw new DeliveryPrepareError("TASK_STATE_INVALID", `task 必须全部 open 且 unassigned 或 ${DELIVERY_ASSIGNEE}:${invalid.map((task) => `${task.id}=${task.status}/${task.assignee ?? ""}`).join(",")}`);
      return taskIssues;
    };
    const assignmentFrom = (taskIssues: BdIssue[]) => {
      const assigned = new Set(expectedIds.filter((id) => taskIssues.find((task) => task.id === id)?.assignee?.trim() === DELIVERY_ASSIGNEE));
      return {
        assignedTaskIds: expectedIds.filter((id) => assigned.has(id)),
        pendingTaskIds: expectedIds.filter((id) => !assigned.has(id)),
      };
    };
    const revalidateIdentity = (requireManifest = true): void => {
      const current = sampleExpected(expected.startedAt);
      if (requireManifest && !current.existing) throw new DeliveryPrepareError("IDENTITY_DRIFT", "delivery manifest 在锁内消失，拒绝继续");
      assertIdentity(current.expected, expected);
      if (current.existing) assertIdentity(current.existing, expected);
    };

    // Beads is the authority for assignment recovery. Read it only after this
    // invocation owns the lock, and never trust persisted assignment evidence.
    let taskIssues = readAndValidateChildren();
    expected.assignment = assignmentFrom(taskIssues);
    if (inside?.status === "complete" && expected.assignment.pendingTaskIds.length === 0) {
      revalidateIdentity();
      expected.status = "complete";
      expected.completedAt = inside.completedAt;
      expected.assignment.error = undefined;
      expected.assignment.failedTaskId = undefined;
      expected.assignment.reconciliation = undefined;
      return { kind: "complete", manifest: expected, reused: true };
    }
    expected.status = "preparing";
    expected.completedAt = undefined;
    expected.assignment.reconciliation = undefined;
    expected.updatedAt = deps.now();
    // Validate the post-Beads snapshot before the first manifest write too: a
    // contender may have changed identity while this invocation was entering.
    revalidateIdentity(false);
    persist(expected);
    let activeTaskId: string | undefined;
    try {
      const pending = taskIssues.filter((candidate) => !expected.assignment.assignedTaskIds.includes(candidate.id));
      if (pending.length > 0) {
        // This is deliberately the last check before the first Beads mutation.
        revalidateIdentity();
      }
      for (const task of pending) {
        // Identity may change between task assignments even while this process
        // owns delivery.lock (the lock serializes prepare, not external Git or
        // PRD edits). Never start or checkpoint another mutation from a stale
        // PRD/split/HEAD snapshot.
        revalidateIdentity();
        activeTaskId = task.id;
        deps.assign(repositoryRoot, task.id, DELIVERY_ASSIGNEE);
        activeTaskId = undefined;
        taskIssues = readAndValidateChildren();
        expected.assignment = assignmentFrom(taskIssues);
        revalidateIdentity();
        expected.updatedAt = deps.now();
        persist(expected);
      }
      // Do not report complete based on assign() returning: verify canonical
      // Beads and immutable identity while the lock is still held.
      taskIssues = readAndValidateChildren();
      revalidateIdentity();
      expected.assignment = assignmentFrom(taskIssues);
      if (expected.assignment.pendingTaskIds.length !== 0) {
        expected.status = "failed";
        expected.assignment.error = "assignment did not persist in canonical Beads";
        expected.updatedAt = deps.now();
        persist(expected);
        return { kind: "failed", manifest: expected, reused: false, error: expected.assignment.error };
      }
      expected.status = "complete";
      expected.assignment.failedTaskId = undefined;
      expected.assignment.error = undefined;
      expected.assignment.reconciliation = undefined;
      expected.updatedAt = deps.now(); expected.completedAt = expected.updatedAt; persist(expected);
      return { kind: "complete", manifest: expected, reused: !!inside };
    } catch (error) {
      // An assigner may have applied a mutation before reporting an error. Every
      // failure path must reconcile canonical Beads; if that read is unavailable,
      // never persist a locally predicted assignment partition.
      let reconciliationError: unknown;
      try {
        taskIssues = readAndValidateChildren();
        expected.assignment = {
          ...assignmentFrom(taskIssues),
          ...(activeTaskId && !assignmentFrom(taskIssues).assignedTaskIds.includes(activeTaskId) ? { failedTaskId: activeTaskId } : {}),
          error: (error as Error).message,
        };
      } catch (readError) {
        expected.assignment = {
          assignedTaskIds: [], pendingTaskIds: [],
          error: `${(error as Error).message}; canonical Beads reconciliation unavailable: ${(readError as Error).message}`,
          reconciliation: "indeterminate",
        };
      }
      // Identity drift must not be hidden by a failure manifest carrying stale
      // PRD/split/HEAD fields. Revalidate before writing evidence.
      revalidateIdentity();
      expected.status = "failed";
      expected.updatedAt = deps.now();
      persist(expected);
      return { kind: "failed", manifest: expected, reused: false, error: expected.assignment.error };
    }
  });

}

/** Compatibility alias used by focused fixtures and future runtime callers. */
export const prepareDeliveryManifest = prepareDelivery;
