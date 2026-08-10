#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cmdPaneBuild, cmdPaneClose, cmdPaneStatus } from "../extensions/workflow/commands/panes.ts";
import { loadProjectPanesApi, PINNED_PI_SUBAGENTS_COMMIT } from "../extensions/workflow/project-pane-api.ts";

if (process.env.HERDR_ENV !== "1" || !process.env.HERDR_PANE_ID) {
  throw new Error("E17 runtime smoke must run inside a visible Herdr pane");
}

function run(command, args, cwd, allowFailure = false) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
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

const globalPi = path.join(path.dirname(process.execPath), process.platform === "win32" ? "pi.exe" : "pi");
if (!fs.existsSync(globalPi)) throw new Error(`Global Pi executable not found beside Node: ${globalPi}`);
const actualPiVersion = run(globalPi, ["--version"], process.cwd()).stdout.trim();
const oldPiBinary = process.env.PI_SUBAGENT_PI_BINARY;
const oldPiRuntimeVersion = process.env.WF_PI_RUNTIME_VERSION;
process.env.PI_SUBAGENT_PI_BINARY = globalPi;
process.env.WF_PI_RUNTIME_VERSION = actualPiVersion;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-e17-runtime-smoke-"));
const canonicalRoot = fs.realpathSync(root);
const repo = path.join(canonicalRoot, "repo");
const oldOverride = process.env.WF_EPIC_WORKTREE_ROOT;
let paneId;
let worktreePath;
let branch;
let epicId;
let taskId;
let cleanup = { pane: true, worktree: true, branch: true, root: false };
const notifications = [];

try {
  delete process.env.WF_EPIC_WORKTREE_ROOT;
  fs.mkdirSync(repo);
  run("git", ["init", "-b", "main"], repo);
  run("git", ["config", "user.name", "WF E17 Smoke"], repo);
  run("git", ["config", "user.email", "wf-e17-smoke@example.invalid"], repo);
  fs.writeFileSync(path.join(repo, "README.md"), "E17 runtime smoke\n");
  run("git", ["add", "README.md"], repo);
  run("git", ["commit", "-m", "baseline"], repo);
  run("bd", ["--dolt-auto-commit", "on", "init", "--quiet"], repo);

  epicId = jsonFrom(run("bd", ["--dolt-auto-commit", "on", "-C", repo, "create", "E17 Runtime Smoke", "--type", "epic", "--json"], repo).stdout).id;
  taskId = jsonFrom(run("bd", ["--dolt-auto-commit", "on", "-C", repo, "create", "Visible ready task", "--type", "task", "--parent", epicId, "--json"], repo).stdout).id;
  run("bd", ["--dolt-auto-commit", "on", "-C", repo, "update", taskId, "--assignee", "pi-workflow.dev"], repo);

  const ctx = { cwd: repo, ui: { notify: (message, level) => notifications.push({ level, message }) } };
  const built = await cmdPaneBuild(ctx, epicId);
  assert.equal(built.length, 1, JSON.stringify(notifications));
  assert.equal(built[0].ok, true, built[0].error);
  assert.deepEqual(built[0].readyTaskIds, [taskId]);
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
  assert.equal(binding.herdrVersion, "herdr 0.8.0");
  assert.equal(binding.startupMessage, undefined, "build must open a blank pane without a role/prompt launch");

  assert.equal(run("git", ["rev-parse", "--show-toplevel"], worktreePath).stdout.trim(), fs.realpathSync(worktreePath));
  assert.equal(run("git", ["branch", "--show-current"], worktreePath).stdout.trim(), branch);
  assert.equal(run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], worktreePath).stdout.trim(), path.join(fs.realpathSync(repo), ".git"));

  run("herdr", ["pane", "wait-output", paneId, "--match", "Trust project folder?", "--source", "recent-unwrapped", "--lines", "100", "--timeout", "10000"], repo);
  const trustOutput = run("herdr", ["pane", "read", paneId, "--source", "recent-unwrapped", "--lines", "100", "--format", "text"], repo).stdout;
  assert.match(trustOutput, /Trust project folder\?/);

  let status;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    status = await cmdPaneStatus(ctx, epicId);
    if (status[0]?.agentStatus === "idle") break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.equal(status?.[0]?.ok, true);
  assert.equal(status?.[0]?.paneState, "open");
  assert.equal(status?.[0]?.agentStatus, "idle");
  assert.equal(status?.[0]?.trust, "human-verification-required");
  assert.deepEqual(status?.[0]?.readyTaskIds, [taskId]);

  const task = jsonFrom(run("bd", ["--dolt-auto-commit", "on", "-C", repo, "show", taskId, "--json"], repo).stdout);
  assert.equal(task.status, "open");
  assert.equal(task.assignee, "pi-workflow.dev");

  const closed = await cmdPaneClose(ctx, epicId);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].ok, true, closed[0].error);
  assert.equal(fs.existsSync(path.join(worktreePath, ".pi-subagents", "project-panes", "herdr.json")), false);
  assert.equal(fs.existsSync(worktreePath), true);
  assert.notEqual(run("herdr", ["pane", "get", paneId], repo, true).status, 0);
  cleanup.pane = true;

  const evidence = {
    ok: true,
    versions: {
      pi: actualPiVersion,
      herdr: run("herdr", ["--version"], repo).stdout.trim(),
      piSubagentsCommit: PINNED_PI_SUBAGENTS_COMMIT,
      projectPanesApi: api.PROJECT_PANES_API_VERSION,
    },
    epicId,
    taskId,
    worktreePath,
    branch,
    binding: { paneId, projectRoot: binding.projectRoot, herdrVersion: binding.herdrVersion, startupMessage: binding.startupMessage ?? null },
    trustPromptObserved: true,
    roleLaunchObserved: false,
    readyTaskVisible: true,
    statusBeforeClose: { state: status[0].paneState, agentStatus: status[0].agentStatus, trust: status[0].trust },
    close: { requireIdle: true, bindingRemoved: true, worktreePreserved: true, paneRemoved: true },
    notifications,
  };
  console.log(JSON.stringify(evidence, null, 2));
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
