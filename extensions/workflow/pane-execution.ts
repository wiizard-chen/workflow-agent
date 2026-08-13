import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { listEpicWorktrees, resolveEpicWorktreeLayout, type EpicWorktreeOptions } from "./epic-worktrees.ts";

export type PaneRunKind = "dev" | "review";
export type PaneRunStatus =
  | "running"
  | "paused"
  | "awaiting-integration"
  | "completed"
  | "review-failed"
  | "partial-cleanup"
  | "integration-failed";

export interface PaneExecutionContext {
  epicId: string;
  branch: string;
  repositoryRoot: string;
  worktreeBase: string;
  worktreePath: string;
  runtimeRoot: string;
  runsRoot: string;
  statePath: string;
  lockPath: string;
}

export interface PaneRunState {
  schemaVersion: 1;
  revision: number;
  ownerToken: string;
  epicId: string;
  runId: string;
  taskId: string;
  kind: PaneRunKind;
  agent: string;
  status: PaneRunStatus;
  worktreePath: string;
  repositoryRoot: string;
  baseCommit: string;
  artifactDir: string;
  startedAt: string;
  updatedAt: string;
  controllerAttemptId?: string;
  taskReviewBaseline?: string;
  previousReviewPath?: string;
  previousReviewSha256?: string;
  integrationManifestSha256?: string;
  reviewResultSha256?: string;
  childRunId?: string;
  commitSha?: string;
  patchPath?: string;
  error?: string;
}

export class PaneExecutionError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "PaneExecutionError";
    this.code = code;
    this.details = details;
  }
}

function runGit(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.status !== 0) {
    throw new PaneExecutionError("GIT_COMMAND_FAILED", `git ${args[0] ?? "command"} failed:${result.stderr?.trim() || result.status}`, {
      cwd, args, status: result.status, stderr: result.stderr,
    });
  }
  return (result.stdout ?? "").trim();
}

export function resolveCurrentEpicPane(cwd: string, options: EpicWorktreeOptions = {}): PaneExecutionContext {
  const requested = path.resolve(cwd);
  let worktreePath: string;
  try { worktreePath = fs.realpathSync(runGit(requested, ["rev-parse", "--show-toplevel"])); }
  catch (error) {
    if (error instanceof PaneExecutionError) throw error;
    throw new PaneExecutionError("NOT_AN_EPIC_PANE", `${requested} is not an available Git worktree`);
  }
  const branch = runGit(worktreePath, ["branch", "--show-current"]);
  if (!branch.startsWith("epic/") || branch.length <= "epic/".length) {
    throw new PaneExecutionError("NOT_AN_EPIC_PANE", `Current branch is not epic/<id>:${branch || "detached"}`, { worktreePath, branch });
  }
  const epicId = branch.slice("epic/".length);
  const layout = resolveEpicWorktreeLayout(worktreePath, epicId, options);
  const owned = listEpicWorktrees(layout.repositoryRoot, options)
    .find((record) => record.owned && record.epicId === epicId && record.path === worktreePath);
  if (!owned || layout.worktreePath !== worktreePath || layout.branch !== branch) {
    throw new PaneExecutionError("NOT_AN_OWNED_EPIC_PANE", `Worktree is not the deterministic owned pane root for ${epicId}`, {
      epicId, branch, worktreePath, expectedPath: layout.worktreePath,
    });
  }
  const runtimeRoot = path.join(layout.worktreeBase, ".pi-workflow-runtime", epicId);
  return {
    epicId,
    branch,
    repositoryRoot: layout.repositoryRoot,
    worktreeBase: layout.worktreeBase,
    worktreePath,
    runtimeRoot,
    runsRoot: path.join(runtimeRoot, "runs"),
    statePath: path.join(runtimeRoot, "active.json"),
    lockPath: path.join(runtimeRoot, "active.lock"),
  };
}

export function isCurrentOwnedEpicPaneRoot(cwd: string): boolean {
  try {
    const context = resolveCurrentEpicPane(cwd);
    // The resolver accepts paths below a worktree root; /wf verify must not.
    return fs.realpathSync(cwd) === context.worktreePath;
  } catch (error) {
    // Ordinary/non-Git/non-owned locations are expected probe misses. Preserve
    // unexpected resolver failures so malformed pane configuration is visible.
    if (error instanceof PaneExecutionError
      && (error.code === "GIT_COMMAND_FAILED" && (error.details.args as string[] | undefined)?.[0] === "rev-parse"
        || ["NOT_AN_EPIC_PANE", "NOT_AN_OWNED_EPIC_PANE"].includes(error.code))) return false;
    throw error;
  }
}

function pathWithin(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function canonicalFuture(value: string): string {
  let cursor = path.resolve(value);
  const missing: string[] = [];
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missing.unshift(path.basename(cursor));
    cursor = parent;
  }
  return path.join(fs.realpathSync(cursor), ...missing);
}

function assertContext(context: PaneExecutionContext): void {
  const expectedRuntime = path.join(context.worktreeBase, ".pi-workflow-runtime", context.epicId);
  const expectedRuns = path.join(expectedRuntime, "runs");
  let canonicalRuntime: string;
  let canonicalRuns: string;
  let canonicalState: string;
  try {
    canonicalRuntime = canonicalFuture(context.runtimeRoot);
    canonicalRuns = canonicalFuture(context.runsRoot);
    canonicalState = canonicalFuture(context.statePath);
  } catch (error) {
    throw new PaneExecutionError("INVALID_PANE_CONTEXT", `Pane runtime path cannot be canonicalized:${(error as Error).message}`);
  }
  const stateStat = (() => { try { return fs.lstatSync(context.statePath); } catch { return undefined; } })();
  if (context.runtimeRoot !== expectedRuntime || context.runsRoot !== expectedRuns
    || context.statePath !== path.join(expectedRuntime, "active.json")
    || context.lockPath !== path.join(expectedRuntime, "active.lock")
    || canonicalRuntime !== path.resolve(context.runtimeRoot)
    || canonicalRuns !== path.resolve(context.runsRoot)
    || canonicalState !== path.resolve(context.statePath)
    || stateStat?.isSymbolicLink()
    || pathWithin(context.runtimeRoot, context.worktreePath)) {
    throw new PaneExecutionError("INVALID_PANE_CONTEXT", "Pane runtime paths are not the canonical external layout", { context });
  }
  const resolved = resolveCurrentEpicPane(context.worktreePath);
  for (const key of ["epicId", "branch", "repositoryRoot", "worktreeBase", "worktreePath", "runtimeRoot", "runsRoot", "statePath", "lockPath"] as const) {
    if (resolved[key] !== context[key]) throw new PaneExecutionError("INVALID_PANE_CONTEXT", `Pane context drift at ${key}`, { expected: resolved[key], actual: context[key] });
  }
}

function validOptionalId(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\r\n]/.test(value));
}

function validState(value: unknown, context: PaneExecutionContext): value is PaneRunState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as Partial<PaneRunState>;
  const statuses = new Set<PaneRunStatus>(["running", "paused", "awaiting-integration", "completed", "review-failed", "partial-cleanup", "integration-failed"]);
  return state.schemaVersion === 1
    && Number.isInteger(state.revision) && Number(state.revision) >= 1
    && typeof state.ownerToken === "string" && /^[0-9a-f-]{36}$/.test(state.ownerToken)
    && state.epicId === context.epicId
    && typeof state.runId === "string" && state.runId.length > 0
    && typeof state.taskId === "string" && state.taskId.length > 0
    && (state.kind === "dev" || state.kind === "review")
    && typeof state.agent === "string" && state.agent.length > 0
    && !!state.status && statuses.has(state.status)
    && state.worktreePath === context.worktreePath
    && state.repositoryRoot === context.repositoryRoot
    && typeof state.baseCommit === "string" && /^[0-9a-f]{40}$/.test(state.baseCommit)
    && typeof state.artifactDir === "string" && path.isAbsolute(state.artifactDir)
    && pathWithin(canonicalFuture(state.artifactDir), canonicalFuture(context.runsRoot))
    && canonicalFuture(state.artifactDir) !== canonicalFuture(context.runsRoot)
    && validOptionalId(state.controllerAttemptId)
    && (state.taskReviewBaseline === undefined || (typeof state.taskReviewBaseline === "string" && /^[0-9a-f]{40}$/.test(state.taskReviewBaseline)))
    && (state.previousReviewPath === undefined || (typeof state.previousReviewPath === "string" && path.isAbsolute(state.previousReviewPath)
      && pathWithin(canonicalFuture(state.previousReviewPath), canonicalFuture(context.runsRoot))))
    && (state.previousReviewSha256 === undefined || (typeof state.previousReviewSha256 === "string" && /^[0-9a-f]{64}$/.test(state.previousReviewSha256)))
    && ((state.previousReviewPath === undefined) === (state.previousReviewSha256 === undefined))
    && (state.integrationManifestSha256 === undefined || (typeof state.integrationManifestSha256 === "string" && /^[0-9a-f]{64}$/.test(state.integrationManifestSha256)))
    && (state.reviewResultSha256 === undefined || (typeof state.reviewResultSha256 === "string" && /^[0-9a-f]{64}$/.test(state.reviewResultSha256)))
    && validOptionalId(state.childRunId)
    && (state.commitSha === undefined || (typeof state.commitSha === "string" && /^[0-9a-f]{40}$/.test(state.commitSha)))
    && (state.patchPath === undefined || (typeof state.patchPath === "string" && path.isAbsolute(state.patchPath)
      && pathWithin(canonicalFuture(state.patchPath), canonicalFuture(state.artifactDir))))
    && (state.error === undefined || (typeof state.error === "string" && state.error.length <= 65_536))
    && typeof state.startedAt === "string"
    && typeof state.updatedAt === "string";
}

function readStateFile(context: PaneExecutionContext): PaneRunState | undefined {
  if (!fs.existsSync(context.statePath)) return undefined;
  let value: unknown;
  try { value = JSON.parse(fs.readFileSync(context.statePath, "utf8")); }
  catch (error) { throw new PaneExecutionError("INVALID_RUN_STATE", `Cannot parse ${context.statePath}:${(error as Error).message}`); }
  if (!validState(value, context)) throw new PaneExecutionError("INVALID_RUN_STATE", `Invalid or foreign pane run state:${context.statePath}`);
  return value;
}

export function readPaneRunState(context: PaneExecutionContext): PaneRunState | undefined {
  assertContext(context);
  return readStateFile(context);
}

function assertRuntimeDirectorySafe(context: PaneExecutionContext): void {
  fs.mkdirSync(context.runsRoot, { recursive: true, mode: 0o700 });
  for (const candidate of [path.dirname(context.runtimeRoot), context.runtimeRoot, context.runsRoot]) {
    const stat = fs.lstatSync(candidate);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(candidate) !== path.resolve(candidate)) {
      throw new PaneExecutionError("INVALID_PANE_CONTEXT", `Runtime directory is not a canonical real directory:${candidate}`);
    }
  }
  assertContext(context);
}

function withStateLock<T>(context: PaneExecutionContext, fn: () => T): T {
  assertContext(context);
  assertRuntimeDirectorySafe(context);
  let handle: number;
  try {
    handle = fs.openSync(context.lockPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new PaneExecutionError("ACTIVE_RUN_LOCKED", `Pane run state is locked:${context.lockPath}`);
    }
    throw error;
  }
  try {
    fs.writeFileSync(handle, `${process.pid}\n`);
    return fn();
  } finally {
    fs.closeSync(handle);
    fs.rmSync(context.lockPath, { force: true });
  }
}

function immutableRunMetadataMatches(current: PaneRunState, next: PaneRunState): boolean {
  return current.ownerToken === next.ownerToken
    && current.epicId === next.epicId
    && current.runId === next.runId
    && current.taskId === next.taskId
    && current.kind === next.kind
    && current.agent === next.agent
    && current.worktreePath === next.worktreePath
    && current.repositoryRoot === next.repositoryRoot
    && current.baseCommit === next.baseCommit
    && current.artifactDir === next.artifactDir
    && current.startedAt === next.startedAt
    && current.controllerAttemptId === next.controllerAttemptId
    && current.taskReviewBaseline === next.taskReviewBaseline
    && current.previousReviewPath === next.previousReviewPath
    && current.previousReviewSha256 === next.previousReviewSha256;
}

function allowedTransition(from: PaneRunStatus, to: PaneRunStatus): boolean {
  if (["completed", "review-failed", "partial-cleanup", "integration-failed"].includes(from)) return false;
  if (from === "running") return ["running", "paused", "awaiting-integration", "completed", "review-failed", "partial-cleanup", "integration-failed"].includes(to);
  if (from === "awaiting-integration") return ["completed", "partial-cleanup", "integration-failed"].includes(to);
  return from === "paused" && ["running", "awaiting-integration", "completed", "partial-cleanup", "integration-failed"].includes(to);
}

export function writePaneRunState(context: PaneExecutionContext, state: PaneRunState): void {
  withStateLock(context, () => {
    if (!validState(state, context)) throw new PaneExecutionError("INVALID_RUN_STATE", "Refusing to write invalid pane run state", { state });
    const current = readStateFile(context);
    if (!current) {
      if (state.revision !== 1) throw new PaneExecutionError("STALE_RUN_STATE", `Initial run state revision must be 1, got ${state.revision}`);
    } else if (current.runId !== state.runId) {
      if (paneRunBlocksClose(current)) {
        throw new PaneExecutionError("ACTIVE_RUN_EXISTS", `Epic ${context.epicId} already has active run ${current.runId}`, { current });
      }
      if (state.revision !== 1) throw new PaneExecutionError("STALE_RUN_STATE", `Replacement run state revision must start at 1, got ${state.revision}`);
    } else {
      if (!immutableRunMetadataMatches(current, state)) {
        throw new PaneExecutionError("RUN_PROVENANCE_MISMATCH", `Run ${state.runId} immutable metadata changed`);
      }
      if (state.revision !== current.revision + 1) {
        throw new PaneExecutionError("STALE_RUN_STATE", `Run ${state.runId} state CAS failed`, {
          currentRevision: current.revision, attemptedRevision: state.revision,
        });
      }
      if (!allowedTransition(current.status, state.status)) {
        throw new PaneExecutionError("INVALID_RUN_TRANSITION", `Run ${state.runId} cannot transition ${current.status} → ${state.status}`);
      }
    }
    assertRuntimeDirectorySafe(context);
    const temp = `${context.statePath}.${randomUUID()}.tmp`;
    let tempHandle: number | undefined;
    try {
      tempHandle = fs.openSync(temp,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      fs.writeFileSync(tempHandle, `${JSON.stringify(state, null, 2)}\n`);
      fs.fsyncSync(tempHandle);
    } finally {
      if (tempHandle !== undefined) fs.closeSync(tempHandle);
    }
    try {
      assertRuntimeDirectorySafe(context);
      fs.renameSync(temp, context.statePath);
    } catch (error) {
      fs.rmSync(temp, { force: true });
      throw error;
    }
  });
}

export async function withPaneLifecycleLease<T>(
  context: PaneExecutionContext,
  fn: () => Promise<T> | T,
): Promise<T> {
  assertContext(context);
  assertRuntimeDirectorySafe(context);
  const leasePath = path.join(context.runtimeRoot, "lifecycle.lock");
  const token = randomUUID();
  let handle: number | undefined;
  let owned: { dev: number; ino: number } | undefined;
  try {
    handle = fs.openSync(leasePath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    const stat = fs.fstatSync(handle); owned = { dev: stat.dev, ino: stat.ino };
    fs.writeFileSync(handle, `${JSON.stringify({ schemaVersion: 1, pid: process.pid, token })}\n`); fs.fsyncSync(handle);
    return await fn();
  } catch (error) {
    if (!owned && (error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new PaneExecutionError("PANE_LIFECYCLE_LOCKED", `Pane lifecycle is already reserved:${leasePath}`);
    }
    throw error;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
    if (owned) {
      try {
        const stat = fs.lstatSync(leasePath);
        if (!stat.isSymbolicLink() && stat.dev === owned.dev && stat.ino === owned.ino) {
          const value = JSON.parse(fs.readFileSync(leasePath, "utf8"));
          if (value?.token === token) fs.unlinkSync(leasePath);
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  }
}

export function paneRunBlocksClose(state: PaneRunState | undefined): boolean {
  return !!state && ["running", "paused", "awaiting-integration", "partial-cleanup", "integration-failed"].includes(state.status);
}

export function createPaneRunState(
  context: PaneExecutionContext,
  input: Pick<PaneRunState, "runId" | "taskId" | "kind" | "agent" | "baseCommit" | "artifactDir">
    & Partial<Pick<PaneRunState, "controllerAttemptId" | "taskReviewBaseline" | "previousReviewPath" | "previousReviewSha256">>,
): PaneRunState {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    revision: 1,
    ownerToken: randomUUID(),
    epicId: context.epicId,
    runId: input.runId,
    taskId: input.taskId,
    kind: input.kind,
    agent: input.agent,
    status: "running",
    worktreePath: context.worktreePath,
    repositoryRoot: context.repositoryRoot,
    baseCommit: input.baseCommit,
    artifactDir: input.artifactDir,
    ...(input.controllerAttemptId === undefined ? {} : { controllerAttemptId: input.controllerAttemptId }),
    ...(input.taskReviewBaseline === undefined ? {} : { taskReviewBaseline: input.taskReviewBaseline }),
    ...(input.previousReviewPath === undefined ? {} : { previousReviewPath: input.previousReviewPath }),
    ...(input.previousReviewSha256 === undefined ? {} : { previousReviewSha256: input.previousReviewSha256 }),
    startedAt: now,
    updatedAt: now,
  };
}

export function updatePaneRunState(
  context: PaneExecutionContext,
  state: PaneRunState,
  patch: Partial<Pick<PaneRunState,
    "status" | "childRunId" | "commitSha" | "patchPath" | "error" | "integrationManifestSha256" | "reviewResultSha256"
  >>,
): PaneRunState {
  const next = { ...state, ...patch, revision: state.revision + 1, updatedAt: new Date().toISOString() };
  writePaneRunState(context, next);
  return next;
}
