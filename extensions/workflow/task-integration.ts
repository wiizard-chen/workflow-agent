import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { PaneExecutionContext, PaneRunState } from "./pane-execution.ts";
import { updatePaneRunState } from "./pane-execution.ts";

export interface IntegrationManifest {
  schemaVersion: 1;
  epicId: string;
  taskId: string;
  devRunId: string;
  baseCommit: string;
  commitSha: string;
  patchPath: string;
  patchSha256: string;
  files: string[];
  integratedAt: string;
  commitMessage: string;
  devResultPath: string;
  devResultSha256: string;
}

export interface V2DevResult {
  mode: "v2-pane-no-commit";
  taskId: string;
  baselineSha: string;
  workingTreeHead: string;
  filesChanged: string[];
  verifyPassed: true;
  verifyCommand: string;
  verifyOutput: string;
  commitSha: null;
  residualRisks: string[];
}

export interface IntegrationGitResult {
  status: number;
  stdout: Buffer;
  stderr: Buffer;
}

export interface TaskIntegrationDeps {
  git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): IntegrationGitResult;
  comment(repo: string, taskId: string, text: string): void;
  assignReviewer(repo: string, taskId: string): void;
  now(): string;
  beforeStep?(step: string): void;
}

export interface TaskIntegrationResult {
  state: PaneRunState;
  manifest: IntegrationManifest;
}

const REVIEW_AGENT = "pi-workflow.reviewer";
const EXCLUDED_PATHSPECS = [".", ":(exclude).pi-subagents", ":(exclude).pi-subagents/**"];

const GIT_ENV_PREFIX = /^GIT_/;

function sanitizedGitEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (GIT_ENV_PREFIX.test(key)) delete env[key];
  env.GIT_TERMINAL_PROMPT = "0";
  if (overrides?.GIT_INDEX_FILE) env.GIT_INDEX_FILE = overrides.GIT_INDEX_FILE;
  return env;
}

const defaultDeps: TaskIntegrationDeps = {
  git: (cwd, args, env) => {
    const result = spawnSync("git", ["-C", cwd, ...args], {
      env: sanitizedGitEnv(env),
      encoding: "buffer", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 128 * 1024 * 1024,
    });
    return {
      status: result.status ?? 1,
      stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? ""),
      stderr: Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.from(result.error?.message ?? result.stderr ?? ""),
    };
  },
  comment: () => { throw new Error("Task integration Beads comment dependency not configured"); },
  assignReviewer: () => { throw new Error("Task integration Beads update dependency not configured"); },
  now: () => new Date().toISOString(),
};

function depsWith(overrides: Partial<TaskIntegrationDeps>): TaskIntegrationDeps {
  return { ...defaultDeps, ...overrides };
}

function text(result: IntegrationGitResult): string { return result.stdout.toString("utf8").trim(); }
function errorText(result: IntegrationGitResult): string { return result.stderr.toString("utf8").trim() || `exit ${result.status}`; }

function git(deps: TaskIntegrationDeps, cwd: string, args: string[], env?: NodeJS.ProcessEnv): IntegrationGitResult {
  deps.beforeStep?.(`git ${args.join(" ")}`);
  return deps.git(cwd, args, env);
}

function gitOk(deps: TaskIntegrationDeps, cwd: string, args: string[], env?: NodeJS.ProcessEnv): IntegrationGitResult {
  const result = git(deps, cwd, args, env);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed:${errorText(result)}`);
  return result;
}

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function sha256File(file: string): string { return sha256(fs.readFileSync(file)); }

function safeRelative(value: string): boolean {
  if (!value || path.isAbsolute(value) || value.includes("\0")) return false;
  const normalized = path.normalize(value);
  if (normalized === "." || normalized === ".." || normalized.startsWith(`..${path.sep}`)) return false;
  if (normalized === ".git" || normalized.startsWith(`.git${path.sep}`)
    || normalized === ".beads" || normalized.startsWith(`.beads${path.sep}`)
    || normalized === ".workflow" || normalized.startsWith(`.workflow${path.sep}`)
    || normalized === ".pi-subagents" || normalized.startsWith(`.pi-subagents${path.sep}`)) return false;
  return true;
}

function nulPaths(buffer: Buffer): string[] {
  const values = buffer.toString("utf8").split("\0");
  if (values.at(-1) === "") values.pop();
  return values;
}

function untrackedPaths(deps: TaskIntegrationDeps, cwd: string): string[] {
  const result = gitOk(deps, cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...EXCLUDED_PATHSPECS]);
  const values = nulPaths(result.stdout);
  const paths: string[] = [];
  for (let index = 0; index < values.length; index += 1) {
    const entry = values[index];
    if (entry.startsWith("?? ")) paths.push(entry.slice(3));
    else if (entry.startsWith("R ") || entry.startsWith("C ") || entry[0] === "R" || entry[0] === "C") index += 1;
  }
  return paths;
}

function removeCapturedUntracked(worktree: string, paths: string[]): void {
  const ordered = [...new Set(paths)].sort((a, b) => b.length - a.length);
  for (const relative of ordered) {
    if (!safeRelative(relative)) throw new Error(`unsafe captured untracked path:${relative}`);
    const absolute = path.resolve(worktree, relative);
    const relation = path.relative(worktree, absolute);
    if (relation === ".." || relation.startsWith(`..${path.sep}`) || path.isAbsolute(relation)) throw new Error(`untracked path escapes worktree:${relative}`);
    fs.rmSync(absolute, { recursive: true, force: true });
    let parent = path.dirname(absolute);
    while (parent !== worktree && parent.startsWith(`${worktree}${path.sep}`)) {
      if (path.basename(parent) === ".pi-subagents") break;
      try { fs.rmdirSync(parent); } catch { break; }
      parent = path.dirname(parent);
    }
  }
}

function writeExclusive(file: string, data: Buffer | string): void {
  const handle = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try { fs.writeFileSync(handle, data); fs.fsyncSync(handle); }
  finally { fs.closeSync(handle); }
}

function writeExclusiveJson(file: string, value: unknown): void {
  writeExclusive(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readDevResult(state: PaneRunState): { value: V2DevResult; path: string; sha256: string } {
  const resultPath = path.join(state.artifactDir, "result.json");
  const raw = fs.readFileSync(resultPath);
  const value = JSON.parse(raw.toString("utf8")) as V2DevResult;
  if (value.mode !== "v2-pane-no-commit" || value.taskId !== state.taskId || value.baselineSha !== state.baseCommit
    || value.workingTreeHead !== state.baseCommit || value.verifyPassed !== true || value.commitSha !== null
    || !Array.isArray(value.filesChanged) || value.filesChanged.length === 0 || value.filesChanged.some((file) => typeof file !== "string" || !safeRelative(file))
    || new Set(value.filesChanged).size !== value.filesChanged.length || !Array.isArray(value.residualRisks)) {
    throw new Error(`invalid dev result provenance:${resultPath}`);
  }
  return { value, path: resultPath, sha256: sha256(raw) };
}

function assertRealIndexAtBase(deps: TaskIntegrationDeps, context: PaneExecutionContext, state: PaneRunState): void {
  const head = text(gitOk(deps, context.worktreePath, ["rev-parse", "HEAD"]));
  if (head !== state.baseCommit) throw new Error(`HEAD drift before capture:expected=${state.baseCommit},actual=${head}`);
  const baseTree = text(gitOk(deps, context.worktreePath, ["rev-parse", `${state.baseCommit}^{tree}`]));
  const indexTree = text(gitOk(deps, context.worktreePath, ["write-tree"]));
  if (indexTree !== baseTree) throw new Error(`real index changed during dev:baseTree=${baseTree},indexTree=${indexTree}`);
  const cached = git(deps, context.worktreePath, ["diff", "--cached", "--quiet", state.baseCommit, "--"]);
  if (cached.status !== 0) throw new Error(`real index has staged changes before capture:${errorText(cached)}`);
}

function assertCleanAfterReset(deps: TaskIntegrationDeps, context: PaneExecutionContext, baseCommit: string): void {
  const head = text(gitOk(deps, context.worktreePath, ["rev-parse", "HEAD"]));
  if (head !== baseCommit) throw new Error(`cleanup HEAD mismatch:${head}`);
  const status = gitOk(deps, context.worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...EXCLUDED_PATHSPECS]);
  if (status.stdout.length !== 0) throw new Error(`cleanup did not restore clean pane:${status.stdout.toString("utf8")}`);
}

function restoreCapturedBaseline(deps: TaskIntegrationDeps, context: PaneExecutionContext, state: PaneRunState, untracked: string[]): void {
  gitOk(deps, context.worktreePath, ["reset", "--hard", state.baseCommit]);
  removeCapturedUntracked(context.worktreePath, untracked);
  assertCleanAfterReset(deps, context, state.baseCommit);
}

/**
 * Capture a successful no-commit dev run with an isolated temporary index,
 * then restore and apply through the real index using the approved staged
 * integration protocol. Pre-capture failures preserve the dirty pane.
 */
export function integrateCompletedDevRun(
  context: PaneExecutionContext,
  state: PaneRunState,
  overrides: Partial<TaskIntegrationDeps> = {},
): TaskIntegrationResult {
  const deps = depsWith(overrides);
  if (state.kind !== "dev" || state.status !== "awaiting-integration" || state.epicId !== context.epicId
    || state.worktreePath !== context.worktreePath || state.repositoryRoot !== context.repositoryRoot) {
    throw new Error(`run is not an awaiting V2 dev integration:${state.runId}/${state.status}`);
  }
  const patchPath = path.join(state.artifactDir, "task.patch");
  const tempIndex = path.join(state.artifactDir, "capture.index");
  const capturePath = path.join(state.artifactDir, "capture.json");
  const manifestPath = path.join(state.artifactDir, "integration.json");
  let captured = false;
  let untracked: string[] = [];
  let changedPaths: string[] = [];
  let patchSha256: string | undefined;
  let commitSha: string | undefined;
  let currentState = state;

  try {
    const devResult = readDevResult(state);
    assertRealIndexAtBase(deps, context, state);
    untracked = untrackedPaths(deps, context.worktreePath);
    if (untracked.some((file) => !safeRelative(file))) throw new Error(`unsafe untracked path in dev result:${untracked.join(",")}`);
    if (fs.existsSync(tempIndex) || fs.existsSync(patchPath) || fs.existsSync(capturePath) || fs.existsSync(manifestPath)) {
      throw new Error(`integration artifact already exists for run ${state.runId}`);
    }
    const tempEnv = { GIT_INDEX_FILE: tempIndex };
    gitOk(deps, context.worktreePath, ["read-tree", state.baseCommit], tempEnv);
    gitOk(deps, context.worktreePath, ["add", "-A", "--", ...EXCLUDED_PATHSPECS], tempEnv);
    gitOk(deps, context.worktreePath, ["diff", "--cached", "--check", state.baseCommit, "--"], tempEnv);
    const names = gitOk(deps, context.worktreePath, ["diff", "--cached", "--name-only", "-z", state.baseCommit, "--"], tempEnv);
    changedPaths = nulPaths(names.stdout);
    if (changedPaths.length === 0 || changedPaths.some((file) => !safeRelative(file)) || new Set(changedPaths).size !== changedPaths.length) {
      throw new Error(`captured patch paths are empty/unsafe/duplicated:${changedPaths.join(",")}`);
    }
    const reported = [...devResult.value.filesChanged].sort();
    const capturedNames = [...changedPaths].sort();
    if (reported.join("\0") !== capturedNames.join("\0")) {
      throw new Error(`dev reported paths do not match captured patch:reported=${reported.join(",")};captured=${capturedNames.join(",")}`);
    }
    assertRealIndexAtBase(deps, context, state);
    const patch = gitOk(deps, context.worktreePath, ["diff", "--cached", "--binary", "--full-index", "--no-ext-diff", state.baseCommit, "--"], tempEnv).stdout;
    if (patch.length === 0) throw new Error("captured patch is empty");
    writeExclusive(patchPath, patch);
    patchSha256 = sha256(patch);
    writeExclusiveJson(capturePath, {
      schemaVersion: 1, epicId: context.epicId, taskId: state.taskId, devRunId: state.runId,
      baseCommit: state.baseCommit, patchPath, patchSha256, files: changedPaths, untracked, capturedAt: deps.now(),
      devResultPath: devResult.path, devResultSha256: devResult.sha256,
    });
    captured = true;
    fs.rmSync(tempIndex, { force: true });

    deps.beforeStep?.("restore captured baseline");
    restoreCapturedBaseline(deps, context, state, untracked);
    gitOk(deps, context.worktreePath, ["apply", "--check", patchPath]);
    gitOk(deps, context.worktreePath, ["apply", "--index", patchPath]);
    gitOk(deps, context.worktreePath, ["diff", "--cached", "--check"]);
    const unstaged = git(deps, context.worktreePath, ["diff", "--quiet", "--"]);
    if (unstaged.status !== 0) throw new Error(`unstaged changes remain after indexed apply:${errorText(unstaged)}`);
    const appliedNames = nulPaths(gitOk(deps, context.worktreePath, ["diff", "--cached", "--name-only", "-z", state.baseCommit, "--"]).stdout).sort();
    if (appliedNames.join("\0") !== [...changedPaths].sort().join("\0")) throw new Error("real-index applied paths differ from captured patch");
    const message = `wf task ${state.taskId} (run=${state.runId})`;
    gitOk(deps, context.worktreePath, ["commit", "-m", message]);
    commitSha = text(gitOk(deps, context.worktreePath, ["rev-parse", "HEAD"]));
    if (!/^[0-9a-f]{40}$/.test(commitSha) || commitSha === state.baseCommit) throw new Error(`integration commit invalid:${commitSha}`);
    const parent = text(gitOk(deps, context.worktreePath, ["rev-parse", `${commitSha}^`]));
    if (parent !== state.baseCommit) throw new Error(`integration commit parent mismatch:${parent}`);
    const committedNames = nulPaths(gitOk(deps, context.worktreePath, ["diff", "--name-only", "-z", state.baseCommit, commitSha, "--"]).stdout).sort();
    if (committedNames.join("\0") !== [...changedPaths].sort().join("\0")) throw new Error("committed paths differ from captured patch");
    assertCleanAfterReset(deps, context, commitSha);

    const manifest: IntegrationManifest = {
      schemaVersion: 1, epicId: context.epicId, taskId: state.taskId, devRunId: state.runId,
      baseCommit: state.baseCommit, commitSha, patchPath, patchSha256, files: changedPaths,
      integratedAt: deps.now(), commitMessage: message, devResultPath: devResult.path, devResultSha256: devResult.sha256,
    };
    writeExclusiveJson(manifestPath, manifest);
    deps.comment(context.repositoryRoot, state.taskId,
      `wf integration commit=${commitSha} run=${state.runId} base=${state.baseCommit} patchSha256=${patchSha256} artifact=${state.artifactDir}`);
    deps.assignReviewer(context.repositoryRoot, state.taskId);
    currentState = updatePaneRunState(context, currentState, { status: "completed", commitSha, patchPath });
    return { state: currentState, manifest };
  } catch (error) {
    fs.rmSync(tempIndex, { force: true });
    const message = error instanceof Error ? error.message : String(error);
    if (captured) {
      try {
        if (!commitSha) restoreCapturedBaseline(deps, context, state, untracked);
      } catch (cleanupError) {
        const combined = `${message}; cleanup failed:${(cleanupError as Error).message}`;
        currentState = updatePaneRunState(context, currentState, { status: "partial-cleanup", patchPath, error: combined });
        throw new Error(combined);
      }
      currentState = updatePaneRunState(context, currentState, {
        status: "integration-failed", patchPath, ...(commitSha ? { commitSha } : {}), error: message,
      });
    } else {
      currentState = updatePaneRunState(context, currentState, { status: "partial-cleanup", error: message });
    }
    throw error;
  }
}

export const TASK_INTEGRATION_REVIEW_AGENT = REVIEW_AGENT;
