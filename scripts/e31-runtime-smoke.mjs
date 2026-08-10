#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cmdPaneBuild, cmdPaneClose, cmdPaneStatus } from "../extensions/workflow/commands/panes.ts";
import { readPaneRunState, resolveCurrentEpicPane } from "../extensions/workflow/pane-execution.ts";
import { loadProjectPanesApi, PINNED_PI_SUBAGENTS_COMMIT } from "../extensions/workflow/project-pane-api.ts";

if (process.env.HERDR_ENV !== "1" || !process.env.HERDR_PANE_ID) {
  throw new Error("E31 runtime smoke must run inside a visible Herdr pane");
}

function run(command, args, cwd, allowFailure = false) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 128 * 1024 * 1024 });
  if (!allowFailure && result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.stdout || result.error?.message || result.status}`);
  }
  return { status: result.status ?? 1, stdout: result.stdout || "", stderr: result.stderr || "" };
}

function jsonFrom(output) {
  const start = output.search(/[\[{]/);
  if (start < 0) throw new Error(`No JSON in output: ${output}`);
  const parsed = JSON.parse(output.slice(start));
  return Array.isArray(parsed) ? parsed[0] : parsed;
}

function paneText(paneId, repo, lines = "300") {
  return run("herdr", ["pane", "read", paneId, "--source", "recent-unwrapped", "--lines", lines, "--format", "text"], repo).stdout;
}

function sendPaneCommand(paneId, command, repo) {
  run("herdr", ["pane", "send-text", paneId, command], repo);
  run("herdr", ["pane", "send-keys", paneId, "enter"], repo);
}

async function waitUntil(label, predicate, timeoutMs = 600_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await predicate();
      if (last) return last;
    } catch (error) { last = error; }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}: ${last instanceof Error ? last.message : JSON.stringify(last)}`);
}

const globalPi = path.join(path.dirname(process.execPath), process.platform === "win32" ? "pi.exe" : "pi");
if (!fs.existsSync(globalPi)) throw new Error(`Global Pi executable not found beside Node: ${globalPi}`);
const actualPiVersion = run(globalPi, ["--version"], process.cwd()).stdout.trim();
const oldPiBinary = process.env.PI_SUBAGENT_PI_BINARY;
const oldPiRuntimeVersion = process.env.WF_PI_RUNTIME_VERSION;
process.env.PI_SUBAGENT_PI_BINARY = globalPi;
process.env.WF_PI_RUNTIME_VERSION = actualPiVersion;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-e31-runtime-smoke-"));
const canonicalRoot = fs.realpathSync(root);
const repo = path.join(canonicalRoot, "repo");
const oldOverride = process.env.WF_EPIC_WORKTREE_ROOT;
let paneId;
let worktreePath;
let branch;
let epicId;
let taskId;
let sentinelTaskId;
const cleanup = { pane: true, worktree: true, branch: true, root: false };
const notifications = [];

try {
  delete process.env.WF_EPIC_WORKTREE_ROOT;
  fs.mkdirSync(repo);
  run("git", ["init", "-b", "main"], repo);
  run("git", ["config", "user.name", "WF E31 Smoke"], repo);
  run("git", ["config", "user.email", "wf-e31-smoke@example.invalid"], repo);
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(path.join(repo, "test"), { recursive: true });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({
    name: "wf-e31-smoke-fixture", private: true, type: "module", scripts: { test: "node --test" },
  }, null, 2) + "\n");
  fs.writeFileSync(path.join(repo, "src", "math.js"), "export function add(a, b) { return a + b; }\n");
  fs.writeFileSync(path.join(repo, "test", "math.test.js"), [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { add, multiply } from "../src/math.js";',
    'import fs from "node:fs";',
    'test("math task", () => {',
    '  assert.equal(add(2, 3), 5);',
    '  assert.equal(multiply(6, 7), 42);',
    '  assert.equal(fs.readFileSync(new URL("../src/banner.txt", import.meta.url), "utf8"), "E31 integrated\\n");',
    '});',
    "",
  ].join("\n"));
  run("git", ["add", "."], repo);
  run("git", ["commit", "-m", "baseline fixture"], repo);
  run("bd", ["--dolt-auto-commit", "on", "init", "--quiet"], repo);

  epicId = jsonFrom(run("bd", ["--dolt-auto-commit", "on", "-C", repo, "create", "E31 Runtime Smoke", "--type", "epic", "--json"], repo).stdout).id;
  const specDir = path.join(repo, ".workflow", epicId, "subtasks");
  fs.mkdirSync(specDir, { recursive: true });
  const specPath = path.join(specDir, "01-implement-multiply.md");
  const sentinelSpecPath = path.join(specDir, "02-sentinel.md");
  fs.writeFileSync(specPath, [
    "# Implement multiply tracer task",
    "",
    "Implement only this task:",
    "- Update src/math.js to export multiply(a, b) returning a * b without changing add.",
    "- Create src/banner.txt containing exactly `E31 integrated` followed by one newline.",
    "- Run npm test.",
    "- Do not modify tests, package.json, .workflow, .beads, or .pi-subagents.",
    "",
  ].join("\n"));
  fs.writeFileSync(sentinelSpecPath, "# Sentinel\n\nDo not execute automatically.\n");
  run("git", ["add", ".workflow"], repo);
  run("git", ["commit", "-m", "add smoke task specs"], repo);

  taskId = jsonFrom(run("bd", ["--dolt-auto-commit", "on", "-C", repo, "create", "Implement multiply tracer", "--type", "task", "--parent", epicId, "--notes", `规格文件:${specPath}`, "--json"], repo).stdout).id;
  sentinelTaskId = jsonFrom(run("bd", ["--dolt-auto-commit", "on", "-C", repo, "create", "Sentinel no auto next", "--type", "task", "--parent", epicId, "--notes", `规格文件:${sentinelSpecPath}`, "--json"], repo).stdout).id;
  run("bd", ["--dolt-auto-commit", "on", "-C", repo, "update", taskId, "--assignee", "pi-workflow.dev"], repo);
  run("bd", ["--dolt-auto-commit", "on", "-C", repo, "update", sentinelTaskId, "--assignee", "pi-workflow.dev"], repo);

  const ctx = { cwd: repo, ui: { notify: (message, level) => notifications.push({ level, message }) } };
  const built = await cmdPaneBuild(ctx, epicId);
  assert.equal(built.length, 1, JSON.stringify(notifications));
  assert.equal(built[0].ok, true, built[0].error);
  assert.deepEqual(new Set(built[0].readyTaskIds), new Set([taskId, sentinelTaskId]));
  assert.equal(built[0].trust, "human-verification-required");
  worktreePath = built[0].worktreePath;
  branch = built[0].branch;
  cleanup.worktree = false;
  cleanup.branch = false;
  assert.ok(worktreePath && branch);

  const api = await loadProjectPanesApi();
  const binding = api.readProjectPaneBinding(worktreePath);
  assert.ok(binding);
  paneId = binding.paneId;
  cleanup.pane = false;
  assert.equal(binding.projectRoot, fs.realpathSync(worktreePath));
  assert.equal(binding.startupMessage, undefined);

  run("herdr", ["pane", "wait-output", paneId, "--match", "Trust project folder?", "--source", "recent-unwrapped", "--lines", "120", "--timeout", "15000"], repo);
  const trustOutput = paneText(paneId, repo, "120");
  assert.match(trustOutput, /Trust project folder\?/);
  run("herdr", ["pane", "send-keys", paneId, "enter"], repo);
  await new Promise((resolve) => setTimeout(resolve, 2500));

  sendPaneCommand(paneId, "/wf verify npm test", repo);
  run("herdr", ["pane", "wait-output", paneId, "--match", "pane verify command saved:npm test", "--source", "recent-unwrapped", "--lines", "300", "--timeout", "30000"], repo);

  sendPaneCommand(paneId, `/wf next ${taskId}`, repo);
  const context = resolveCurrentEpicPane(worktreePath);
  const active = await waitUntil("running dev receipt", () => {
    const state = readPaneRunState(context);
    return state?.taskId === taskId && state.kind === "dev" && state.status === "running" ? state : undefined;
  }, 120_000);
  const blockedClose = await cmdPaneClose(ctx, epicId);
  assert.equal(blockedClose[0].ok, false);
  assert.match(blockedClose[0].error, /active run 阻止 pane close/);
  assert.equal(readPaneRunState(context)?.runId, active.runId);

  const integratedState = await waitUntil("dev integration completion", () => {
    const state = readPaneRunState(context);
    if (state?.runId === active.runId && ["partial-cleanup", "integration-failed"].includes(state.status)) {
      throw new Error(`dev run failed:${state.status}:${state.error}`);
    }
    return state?.runId === active.runId && state.status === "completed" && state.commitSha ? state : undefined;
  }, 900_000, 500);
  run("herdr", ["pane", "wait-output", paneId, "--match", "integrated commit=", "--source", "recent-unwrapped", "--lines", "800", "--timeout", "60000"], repo);
  assert.equal(run("git", ["rev-parse", "HEAD"], worktreePath).stdout.trim(), integratedState.commitSha);
  assert.equal(run("git", ["rev-parse", "HEAD^"], worktreePath).stdout.trim(), integratedState.baseCommit);
  assert.equal(run("git", ["log", "-1", "--format=%s"], worktreePath).stdout.trim(), `wf task ${taskId} (run=${active.runId})`);
  assert.equal(run("npm", ["test"], worktreePath).status, 0);
  assert.equal(run("git", ["status", "--porcelain=v1", "--untracked-files=all", "--", ".", ":(exclude).pi-subagents", ":(exclude).pi-subagents/**"], worktreePath).stdout.trim(), "");
  assert.ok(integratedState.patchPath && fs.existsSync(integratedState.patchPath));
  assert.ok(fs.existsSync(path.join(integratedState.artifactDir, "integration.json")));

  const integratedTask = jsonFrom(run("bd", ["--dolt-auto-commit", "on", "-C", repo, "show", taskId, "--json"], repo).stdout);
  assert.equal(integratedTask.status, "open");
  assert.equal(integratedTask.assignee, "pi-workflow.reviewer");
  const sentinelBeforeReview = jsonFrom(run("bd", ["--dolt-auto-commit", "on", "-C", repo, "show", sentinelTaskId, "--json"], repo).stdout);
  assert.equal(sentinelBeforeReview.status, "open");
  assert.equal(sentinelBeforeReview.assignee, "pi-workflow.dev");

  sendPaneCommand(paneId, `/wf review ${taskId}`, repo);
  const reviewState = await waitUntil("review terminal", () => {
    const state = readPaneRunState(context);
    if (state?.taskId === taskId && state.kind === "review" && ["partial-cleanup", "review-failed"].includes(state.status)) {
      throw new Error(`review failed:${state.status}:${state.error}`);
    }
    return state?.taskId === taskId && state.kind === "review" && state.status === "completed" ? state : undefined;
  }, 900_000, 500);
  run("herdr", ["pane", "wait-output", paneId, "--match", "PASS run=", "--source", "recent-unwrapped", "--lines", "800", "--timeout", "60000"], repo);
  assert.equal(reviewState.commitSha, integratedState.commitSha);
  const closedTask = jsonFrom(run("bd", ["--dolt-auto-commit", "on", "-C", repo, "show", taskId, "--json"], repo).stdout);
  assert.equal(closedTask.status, "closed");
  const sentinelAfterReview = jsonFrom(run("bd", ["--dolt-auto-commit", "on", "-C", repo, "show", sentinelTaskId, "--json"], repo).stdout);
  assert.equal(sentinelAfterReview.status, "open", "no automatic next task is allowed");

  const status = await cmdPaneStatus(ctx, epicId);
  assert.equal(status[0].ok, true);
  assert.equal(status[0].runId, reviewState.runId);
  assert.equal(status[0].runStatus, "completed");
  assert.equal(status[0].receiptStatus, "completed");
  assert.equal(status[0].receiptChildRunId, reviewState.childRunId);

  await waitUntil("pane idle", async () => {
    const paneStatus = await api.getProjectPaneStatus({ cwd: worktreePath });
    return paneStatus.ok && paneStatus.data.runtime?.agentStatus === "idle" && paneStatus.data.safeToClose ? paneStatus : undefined;
  }, 120_000);
  const closed = await cmdPaneClose(ctx, epicId);
  assert.equal(closed[0].ok, true, closed[0].error);
  assert.equal(fs.existsSync(worktreePath), true);
  assert.notEqual(run("herdr", ["pane", "get", paneId], repo, true).status, 0);
  cleanup.pane = true;

  console.log(JSON.stringify({
    ok: true,
    versions: { pi: actualPiVersion, herdr: run("herdr", ["--version"], repo).stdout.trim(), piSubagentsCommit: PINNED_PI_SUBAGENTS_COMMIT, projectPanesApi: api.PROJECT_PANES_API_VERSION },
    epicId, taskId, sentinelTaskId, worktreePath, branch, paneId,
    trustPromptObserved: true, paneVerifyCommand: "npm test",
    dev: { runId: active.runId, childRunId: integratedState.childRunId, baseCommit: integratedState.baseCommit, commitSha: integratedState.commitSha, patchPath: integratedState.patchPath, status: integratedState.status },
    activeCloseGuardObserved: true,
    review: { runId: reviewState.runId, childRunId: reviewState.childRunId, status: reviewState.status, taskClosed: true },
    noAutomaticNext: { sentinelTaskId, status: sentinelAfterReview.status },
    close: { requireIdle: true, paneRemoved: true, worktreePreserved: true },
    prohibited: { workflowScript: false, fanout: false, mainMerge: false, push: false },
    notifications,
  }, null, 2));
} catch (error) {
  if (paneId) console.error(`\n--- E31 pane output ---\n${paneText(paneId, repo, "1000")}\n--- end pane output ---`);
  throw error;
} finally {
  if (paneId && !cleanup.pane) {
    run("herdr", ["pane", "close", paneId], repo, true);
    cleanup.pane = true;
  }
  if (worktreePath && fs.existsSync(repo)) {
    run("git", ["worktree", "remove", "--force", worktreePath], repo, true);
    cleanup.worktree = !fs.existsSync(worktreePath);
  }
  if (branch && fs.existsSync(repo)) {
    run("git", ["branch", "-D", branch], repo, true);
    cleanup.branch = run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repo, true).status !== 0;
  }
  fs.rmSync(canonicalRoot, { recursive: true, force: true });
  cleanup.root = !fs.existsSync(canonicalRoot);
  if (oldOverride === undefined) delete process.env.WF_EPIC_WORKTREE_ROOT;
  else process.env.WF_EPIC_WORKTREE_ROOT = oldOverride;
  if (oldPiBinary === undefined) delete process.env.PI_SUBAGENT_PI_BINARY;
  else process.env.PI_SUBAGENT_PI_BINARY = oldPiBinary;
  if (oldPiRuntimeVersion === undefined) delete process.env.WF_PI_RUNTIME_VERSION;
  else process.env.WF_PI_RUNTIME_VERSION = oldPiRuntimeVersion;
  if (!cleanup.pane || !cleanup.worktree || !cleanup.branch || !cleanup.root) {
    console.error(JSON.stringify({ cleanup }, null, 2));
    process.exitCode = 1;
  }
}
