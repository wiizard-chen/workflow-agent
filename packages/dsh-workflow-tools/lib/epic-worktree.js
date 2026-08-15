/**
 * DSH lane epic worktree core.
 *
 * Plain-JS port of extensions/workflow/epic-worktrees.ts (E17 semantics):
 * deterministic external git worktree for one epic, branch `epic/<epicId>`,
 * path `<repository-parent>/.wf/<repository-name>/<epicId>`.
 *
 * Safety contract: create/reuse only through exact identity validation;
 * never reset/clean/rebase; stale, foreign, or conflicted layouts fail closed.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export class EpicWorktreeError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "EpicWorktreeError";
    this.code = code;
    this.details = details;
  }
}

const EPIC_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function defaultGit(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) {
    return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.error.message };
  }
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function git(options, cwd, args, allowFailure = false) {
  const result = (options.git ?? defaultGit)(cwd, args);
  if (!allowFailure && result.status !== 0) {
    throw new EpicWorktreeError(
      "GIT_COMMAND_FAILED",
      `git ${args[0] ?? "command"} failed: ${result.stderr.trim() || `exit ${result.status}`}`,
      { cwd, args, status: result.status, stderr: result.stderr },
    );
  }
  return result;
}

function canonicalExisting(value) {
  return fs.realpathSync(value);
}

function pathEntryExists(value) {
  try {
    fs.lstatSync(value);
    return true;
  } catch (error) {
    return error?.code !== "ENOENT";
  }
}

function canonicalFuture(value) {
  let cursor = path.resolve(value);
  const missing = [];
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missing.unshift(path.basename(cursor));
    cursor = parent;
  }
  return path.join(canonicalExisting(cursor), ...missing);
}

function assertEpicId(epicId) {
  if (!EPIC_ID.test(epicId) || epicId === "." || epicId === ".." || epicId.includes("..") || epicId.endsWith(".") || epicId.endsWith(".lock")) {
    throw new EpicWorktreeError("INVALID_EPIC_ID", `Invalid epic id for worktree/branch: ${epicId}`, { epicId });
  }
}

function parseWorktreePorcelain(output) {
  const records = [];
  let current;
  const finish = () => {
    if (current) records.push(current);
    current = undefined;
  };
  for (const line of output.split("\n")) {
    if (!line) {
      finish();
      continue;
    }
    const separator = line.indexOf(" ");
    const key = separator < 0 ? line : line.slice(0, separator);
    const value = separator < 0 ? "" : line.slice(separator + 1);
    if (key === "worktree") {
      finish();
      current = { path: value, bare: false, detached: false };
      continue;
    }
    if (!current) continue;
    if (key === "HEAD") current.head = value;
    else if (key === "branch") current.branchRef = value;
    else if (key === "bare") current.bare = true;
    else if (key === "detached") current.detached = true;
    else if (key === "locked") current.locked = value;
    else if (key === "prunable") current.prunable = value;
  }
  finish();
  return records;
}

function readAllWorktrees(repositoryRoot, options) {
  return parseWorktreePorcelain(git(options, repositoryRoot, ["worktree", "list", "--porcelain"]).stdout)
    .map((record) => ({ ...record, path: canonicalFuture(record.path) }));
}

function resolveRepositoryIdentity(input, options) {
  const inputPath = path.resolve(input);
  const common = git(options, inputPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"], true);
  if (common.status !== 0) {
    throw new EpicWorktreeError("NOT_A_GIT_WORKTREE", `${inputPath} is not a Git worktree`, { input: inputPath, stderr: common.stderr });
  }
  const commonDir = canonicalExisting(common.stdout.trim());
  if (path.basename(commonDir) !== ".git") {
    throw new EpicWorktreeError("UNSUPPORTED_GIT_LAYOUT", `Expected the common Git dir to be <repo>/.git, got ${commonDir}`, { commonDir });
  }
  const repositoryRoot = canonicalExisting(path.dirname(commonDir));
  const rootProbe = git(options, repositoryRoot, ["rev-parse", "--show-toplevel"]);
  if (canonicalExisting(rootProbe.stdout.trim()) !== repositoryRoot) {
    throw new EpicWorktreeError("UNSUPPORTED_GIT_LAYOUT", `Common Git dir does not identify a canonical main worktree: ${commonDir}`, { commonDir, repositoryRoot });
  }
  return { commonDir, repositoryRoot };
}

export function resolveEpicWorktreeLayout(repository, epicId, options = {}) {
  assertEpicId(epicId);
  const { commonDir, repositoryRoot } = resolveRepositoryIdentity(repository, options);
  const configuredRoot = options.worktreeRoot ?? options.env?.WF_EPIC_WORKTREE_ROOT ?? process.env.WF_EPIC_WORKTREE_ROOT;
  const worktreeBase = canonicalFuture(configuredRoot || path.join(path.dirname(repositoryRoot), ".wf", path.basename(repositoryRoot)));
  const branch = `epic/${epicId}`;
  const branchCheck = git(options, repositoryRoot, ["check-ref-format", "--branch", branch], true);
  if (branchCheck.status !== 0) {
    throw new EpicWorktreeError("INVALID_EPIC_ID", `Epic id does not form a valid Git branch: ${epicId}`, {
      epicId,
      branch,
      stderr: branchCheck.stderr,
    });
  }
  return {
    commonDir,
    repositoryRoot,
    worktreeBase,
    worktreePath: path.join(worktreeBase, epicId),
    branch,
    branchRef: `refs/heads/${branch}`,
    epicId,
  };
}

function branchRefExists(layout, options) {
  return git(options, layout.repositoryRoot, ["show-ref", "--verify", "--quiet", layout.branchRef], true).status === 0;
}

function validateExisting(layout, record, options) {
  if (!branchRefExists(layout, options)) {
    throw new EpicWorktreeError("WORKTREE_IDENTITY_MISMATCH", `Bound epic branch is missing: ${layout.branch}`, {
      branch: layout.branch,
      branchRef: layout.branchRef,
    });
  }
  if (record.prunable !== undefined || !fs.existsSync(record.path)) {
    throw new EpicWorktreeError("STALE_WORKTREE_RECORD", `Git still registers a stale epic worktree at ${record.path}`, {
      path: record.path,
      branchRef: record.branchRef,
      prunable: record.prunable,
    });
  }
  const actualPath = canonicalExisting(record.path);
  const expectedPath = canonicalExisting(layout.worktreePath);
  if (actualPath !== expectedPath || record.branchRef !== layout.branchRef) {
    throw new EpicWorktreeError("WORKTREE_IDENTITY_MISMATCH", `Existing worktree identity does not match ${layout.epicId}`, {
      expectedPath,
      actualPath,
      expectedBranchRef: layout.branchRef,
      actualBranchRef: record.branchRef,
    });
  }
  const top = canonicalExisting(git(options, actualPath, ["rev-parse", "--show-toplevel"]).stdout.trim());
  const common = canonicalExisting(git(options, actualPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim());
  if (top !== expectedPath || common !== layout.commonDir) {
    throw new EpicWorktreeError("WORKTREE_IDENTITY_MISMATCH", `Worktree ${actualPath} is not owned by the expected repository`, {
      expectedPath,
      actualTop: top,
      expectedCommonDir: layout.commonDir,
      actualCommonDir: common,
    });
  }
  return { ...layout, created: false, reused: true, head: record.head ?? git(options, actualPath, ["rev-parse", "HEAD"]).stdout.trim() };
}

export function createFreshEpicWorktree(repository, epicId, baselineHead, options = {}) {
  const layout = resolveEpicWorktreeLayout(repository, epicId, options);
  const records = readAllWorktrees(layout.repositoryRoot, options);
  const existing = records.find((record) => path.resolve(record.path) === path.resolve(layout.worktreePath) || record.branchRef === layout.branchRef);
  if (existing) {
    throw new EpicWorktreeError("PATH_CONFLICT", `Fresh delivery bind requires an unused worktree and branch: ${layout.branch}`, {
      path: existing.path,
      branchRef: existing.branchRef,
    });
  }
  if (pathEntryExists(layout.worktreePath)) {
    throw new EpicWorktreeError("PATH_CONFLICT", `Deterministic epic worktree path already exists: ${layout.worktreePath}`, { path: layout.worktreePath });
  }
  if (!/^[0-9a-f]{40}$/.test(baselineHead)) {
    throw new EpicWorktreeError("GIT_COMMAND_FAILED", `Invalid delivery baseline: ${baselineHead}`);
  }
  fs.mkdirSync(layout.worktreeBase, { recursive: true });
  git(options, layout.repositoryRoot, ["worktree", "add", "-b", layout.branch, layout.worktreePath, baselineHead]);
  const createdRecord = readAllWorktrees(layout.repositoryRoot, options)
    .find((record) => path.resolve(record.path) === path.resolve(layout.worktreePath));
  if (!createdRecord) throw new EpicWorktreeError("WORKTREE_IDENTITY_MISMATCH", `Git created no worktree record at ${layout.worktreePath}`, { layout });
  const validated = validateExisting(layout, createdRecord, options);
  if (validated.head !== baselineHead) {
    throw new EpicWorktreeError("WORKTREE_IDENTITY_MISMATCH", `Fresh delivery worktree baseline drift: expected=${baselineHead}, actual=${validated.head}`, { layout, baselineHead, actualHead: validated.head });
  }
  return { ...validated, created: true, reused: false };
}

export function ensureBoundEpicWorktree(repository, epicId, options = {}) {
  const layout = resolveEpicWorktreeLayout(repository, epicId, options);
  const records = readAllWorktrees(layout.repositoryRoot, options);
  const targetRecord = records.find((record) => path.resolve(record.path) === path.resolve(layout.worktreePath));
  if (targetRecord?.prunable !== undefined) {
    git(options, layout.repositoryRoot, ["worktree", "prune"]);
  }
  const refreshedRecords = targetRecord?.prunable !== undefined ? readAllWorktrees(layout.repositoryRoot, options) : records;
  const currentTarget = refreshedRecords.find((record) => path.resolve(record.path) === path.resolve(layout.worktreePath));
  if (currentTarget) return validateExisting(layout, currentTarget, options);
  const branchRecord = refreshedRecords.find((record) => record.branchRef === layout.branchRef);
  if (branchRecord) throw new EpicWorktreeError("BRANCH_ATTACHED_ELSEWHERE", `${layout.branch} is already attached at ${branchRecord.path}`, { branch: layout.branch, actualPath: branchRecord.path, expectedPath: layout.worktreePath });
  if (pathEntryExists(layout.worktreePath)) throw new EpicWorktreeError("PATH_CONFLICT", `Deterministic epic worktree path already exists: ${layout.worktreePath}`, { path: layout.worktreePath });
  if (!branchRefExists(layout, options)) {
    throw new EpicWorktreeError("WORKTREE_IDENTITY_MISMATCH", `Bound epic branch is missing; refusing to recreate it: ${layout.branch}`, { branch: layout.branch, branchRef: layout.branchRef });
  }
  fs.mkdirSync(layout.worktreeBase, { recursive: true });
  git(options, layout.repositoryRoot, ["worktree", "add", layout.worktreePath, layout.branch]);
  const createdRecord = readAllWorktrees(layout.repositoryRoot, options)
    .find((record) => path.resolve(record.path) === path.resolve(layout.worktreePath));
  if (!createdRecord) throw new EpicWorktreeError("WORKTREE_IDENTITY_MISMATCH", `Git created no worktree record at ${layout.worktreePath}`, { layout });
  const validated = validateExisting(layout, createdRecord, options);
  return { ...validated, created: true, reused: false };
}

export function ensureEpicWorktree(repository, epicId, options = {}) {
  const layout = resolveEpicWorktreeLayout(repository, epicId, options);
  const records = readAllWorktrees(layout.repositoryRoot, options);
  const targetRecord = records.find((record) => record.path === layout.worktreePath);
  if (targetRecord) return validateExisting(layout, targetRecord, options);

  const branchRecord = records.find((record) => record.branchRef === layout.branchRef);
  if (branchRecord) {
    throw new EpicWorktreeError("BRANCH_ATTACHED_ELSEWHERE", `${layout.branch} is already attached at ${branchRecord.path}`, {
      branch: layout.branch,
      actualPath: branchRecord.path,
      expectedPath: layout.worktreePath,
    });
  }
  if (pathEntryExists(layout.worktreePath)) {
    throw new EpicWorktreeError("PATH_CONFLICT", `Deterministic epic worktree path already exists: ${layout.worktreePath}`, { path: layout.worktreePath });
  }

  fs.mkdirSync(layout.worktreeBase, { recursive: true });
  const branchExists = git(options, layout.repositoryRoot, ["show-ref", "--verify", "--quiet", layout.branchRef], true).status === 0;
  const args = branchExists
    ? ["worktree", "add", layout.worktreePath, layout.branch]
    : ["worktree", "add", "-b", layout.branch, layout.worktreePath, "HEAD"];
  git(options, layout.repositoryRoot, args);

  const createdRecord = readAllWorktrees(layout.repositoryRoot, options)
    .find((record) => record.path === layout.worktreePath);
  if (!createdRecord) {
    throw new EpicWorktreeError("WORKTREE_IDENTITY_MISMATCH", `Git created no worktree record at ${layout.worktreePath}`, { layout });
  }
  const validated = validateExisting(layout, createdRecord, options);
  return { ...validated, created: true, reused: false };
}

export function ensureExactBaselineEpicWorktree(repository, epicId, baselineHead, options = {}) {
  const layout = resolveEpicWorktreeLayout(repository, epicId, options);
  const records = readAllWorktrees(layout.repositoryRoot, options);
  const targetRecord = records.find((record) => path.resolve(record.path) === path.resolve(layout.worktreePath));
  if (targetRecord) {
    const existing = validateExisting(layout, targetRecord, options);
    if (existing.head !== baselineHead) {
      throw new EpicWorktreeError("WORKTREE_IDENTITY_MISMATCH", `Existing planning worktree baseline drift: expected=${baselineHead}, actual=${existing.head}`, { baselineHead, actualHead: existing.head });
    }
    return existing;
  }
  return createFreshEpicWorktree(repository, epicId, baselineHead, options);
}

export function resolveExistingEpicWorktree(repository, epicId, options = {}) {
  const layout = resolveEpicWorktreeLayout(repository, epicId, options);
  const records = readAllWorktrees(layout.repositoryRoot, options);
  const targetRecord = records.find((record) => path.resolve(record.path) === path.resolve(layout.worktreePath));
  if (!targetRecord) return null;
  return validateExisting(layout, targetRecord, options);
}

export function listEpicWorktrees(repository, options = {}) {
  const identity = resolveRepositoryIdentity(repository, options);
  const configuredRoot = options.worktreeRoot ?? options.env?.WF_EPIC_WORKTREE_ROOT ?? process.env.WF_EPIC_WORKTREE_ROOT;
  const worktreeBase = canonicalFuture(configuredRoot || path.join(path.dirname(identity.repositoryRoot), ".wf", path.basename(identity.repositoryRoot)));
  return readAllWorktrees(identity.repositoryRoot, options).map((record) => {
    const branch = record.branchRef?.startsWith("refs/heads/") ? record.branchRef.slice("refs/heads/".length) : undefined;
    const epicId = branch?.startsWith("epic/") ? branch.slice("epic/".length) : undefined;
    const expectedPath = epicId && EPIC_ID.test(epicId) ? path.join(worktreeBase, epicId) : undefined;
    return {
      ...record,
      branch,
      epicId,
      owned: !!expectedPath && record.path === expectedPath,
    };
  });
}
