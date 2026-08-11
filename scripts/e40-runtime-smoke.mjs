#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cmdPaneBuild, cmdPaneClose, cmdPaneStatus } from "../extensions/workflow/commands/panes.ts";
import { materializeProductionSplit } from "../extensions/workflow/tools/split.ts";
import { prepareDelivery } from "../extensions/workflow/delivery.ts";
import { readPaneRunState, resolveCurrentEpicPane } from "../extensions/workflow/pane-execution.ts";
import { loadProjectPanesApi, PINNED_PI_SUBAGENTS_COMMIT } from "../extensions/workflow/project-pane-api.ts";
import { commitArtifacts, reqPath, saveState } from "../extensions/lib.ts";
import { ensureRequirementDirs } from "../extensions/workflow/runtime.ts";
import * as bd from "../extensions/bd.ts";

if (process.env.HERDR_ENV !== "1" || !process.env.HERDR_PANE_ID) {
  throw new Error("E40 runtime smoke must run inside a visible Herdr pane");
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

function taskIdsReady(repo, epicId) {
  const childIds = new Set(bd.children(repo, epicId).filter((issue) => issue.issue_type === "task").map((issue) => issue.id));
  return bd.readyTasks(repo).filter((issue) => childIds.has(issue.id)).map((issue) => issue.id);
}

function cleanTree(repo) {
  return run("git", ["status", "--porcelain=v1", "--untracked-files=all", "--", ".", ":(exclude).pi-subagents", ":(exclude).pi-subagents/**"], repo).stdout.trim();
}

const globalPi = path.join(path.dirname(process.execPath), process.platform === "win32" ? "pi.exe" : "pi");
if (!fs.existsSync(globalPi)) throw new Error(`Global Pi executable not found beside Node: ${globalPi}`);
const actualPiVersion = run(globalPi, ["--version"], process.cwd()).stdout.trim();
const oldPiBinary = process.env.PI_SUBAGENT_PI_BINARY;
const oldPiRuntimeVersion = process.env.WF_PI_RUNTIME_VERSION;
const oldWorktreeRoot = process.env.WF_EPIC_WORKTREE_ROOT;
process.env.PI_SUBAGENT_PI_BINARY = globalPi;
process.env.WF_PI_RUNTIME_VERSION = actualPiVersion;
delete process.env.WF_EPIC_WORKTREE_ROOT;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-e40-runtime-smoke-"));
const canonicalRoot = fs.realpathSync(root);
const repo = path.join(canonicalRoot, "repo");
let paneId;
let worktreePath;
let branch;
let epicId;
let taskIds = [];
let layout;
const commandsSent = [];
const cleanup = { pane: true, worktree: true, branch: true, runtime: true, worktreeBase: true, root: false };
const notifications = [];
let mainBaseline;

try {
  fs.mkdirSync(repo);
  run("git", ["init", "-b", "main"], repo);
  run("git", ["config", "user.name", "WF E40 Smoke"], repo);
  run("git", ["config", "user.email", "wf-e40-smoke@example.invalid"], repo);
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(path.join(repo, "test"), { recursive: true });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({
    name: "wf-e40-smoke-fixture", private: true, type: "module", scripts: { test: "node --test" },
  }, null, 2) + "\n");
  fs.writeFileSync(path.join(repo, "src", "math.js"), "export function add(a, b) { return a + b; }\n");
  fs.writeFileSync(path.join(repo, "test", "math.test.js"), [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { add } from "../src/math.js";',
    'test("baseline math", () => { assert.equal(add(2, 3), 5); });',
    "",
  ].join("\n"));
  run("git", ["add", "."], repo);
  run("git", ["commit", "-m", "baseline fixture"], repo);
  run("bd", ["--dolt-auto-commit", "on", "init", "--quiet"], repo);

  // The fixture creates exactly one issue itself: the epic. Tasks are created
  // only by the production materializer below.
  epicId = jsonFrom(run("bd", ["--dolt-auto-commit", "on", "-C", repo, "create", "E40 PRD Runtime Smoke", "--type", "epic", "--json"], repo).stdout).id;
  const workflow = {
    reqId: "e40-runtime-checked-prd",
    name: "E40 checked approved PRD runtime smoke",
    repo,
    mode: "plan",
    createdAt: new Date().toISOString(),
    epicId,
    subtaskIds: [],
    verifyCommand: "npm test",
  };
  ensureRequirementDirs(workflow);
  const prdPath = reqPath(workflow, "prd.md");
  fs.writeFileSync(prdPath, [
    "# E40 checked approved PRD",
    "",
    "Approval status: checked-approved",
    "Approval authority: deterministic runtime smoke fixture",
    "This fixture is intentionally immutable during the run.",
    "",
  ].join("\n"));
  saveState(workflow);

  const splitPath = reqPath(workflow, "results", "split.json");
  const split = materializeProductionSplit({
    workflow,
    canonicalPrdPath: prdPath,
    manifestPath: splitPath,
    subtasks: [
      {
        id: "01",
        title: "Implement multiply",
        depends_on: [],
        spec: [
          "Implement only this task.",
          "- Update src/math.js to export multiply(a, b) returning a * b.",
          "- Add src/banner.txt containing exactly `E40 integrated` and one trailing newline.",
          "- Do not modify tests, package.json, .workflow, .beads, or .pi-subagents.",
          "- Run npm test.",
          "",
        ].join("\n"),
      },
      {
        id: "02",
        title: "Implement subtract",
        depends_on: ["01"],
        spec: [
          "Implement only this task after task 01 is closed.",
          "- Update src/math.js to export subtract(a, b) returning a - b; preserve add and multiply.",
          "- Do not modify tests, package.json, .workflow, .beads, or .pi-subagents.",
          "- Run npm test.",
          "",
        ].join("\n"),
      },
    ],
  });
  assert.equal(split.kind, "created", JSON.stringify(split));
  assert.equal(split.created.length, 2);
  taskIds = split.created.map((task) => task.id);
  assert.deepEqual(split.created.map((task) => task.depends_on), [[], ["01"]]);
  assert.deepEqual(new Set(bd.children(repo, epicId).filter((issue) => issue.issue_type === "task").map((issue) => issue.id)), new Set(taskIds));

  const artifactCommit = commitArtifacts(workflow);
  assert.equal(artifactCommit.committed, true);
  mainBaseline = run("git", ["rev-parse", "HEAD"], repo).stdout.trim();
  assert.equal(artifactCommit.sha, mainBaseline);
  assert.equal(cleanTree(repo), "");

  const prepared = prepareDelivery({ repository: repo, epicId });
  assert.equal(prepared.kind, "complete", JSON.stringify(prepared));
  assert.equal(prepared.manifest.baselineHead, mainBaseline);
  assert.deepEqual(prepared.manifest.assignment.assignedTaskIds, taskIds);
  assert.deepEqual(prepared.manifest.assignment.pendingTaskIds, []);
  layout = prepared.manifest;
  assert.equal(run("git", ["rev-parse", "HEAD"], repo).stdout.trim(), mainBaseline, "prepare must not mutate main");

  const ctx = { cwd: repo, ui: { notify: (message, level) => notifications.push({ level, message }) } };
  const built = await cmdPaneBuild(ctx, epicId);
  assert.equal(built.length, 1, JSON.stringify(notifications));
  assert.equal(built[0].ok, true, built[0].error);
  assert.deepEqual(built[0].readyTaskIds, [taskIds[0]]);
  assert.equal(built[0].deliveryBaseline, mainBaseline);
  assert.equal(built[0].deliveryTotalTaskCount, 2);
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
  run("herdr", ["pane", "wait-output", paneId, "--match", "Trust project folder?", "--source", "recent-unwrapped", "--lines", "120", "--timeout", "15000"], repo);
  assert.match(paneText(paneId, repo, "120"), /Trust project folder\?/);
  run("herdr", ["pane", "send-keys", paneId, "enter"], repo);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  sendPaneCommand(paneId, "/wf verify npm test", repo);
  commandsSent.push("/wf verify npm test");
  run("herdr", ["pane", "wait-output", paneId, "--match", "pane verify command saved:npm test", "--source", "recent-unwrapped", "--lines", "300", "--timeout", "30000"], repo);

  const context = resolveCurrentEpicPane(worktreePath);
  const runOne = async (taskId, expectedBase) => {
    assert.deepEqual(taskIdsReady(repo, epicId), [taskId]);
    sendPaneCommand(paneId, `/wf next ${taskId}`, repo);
    commandsSent.push(`/wf next ${taskId}`);
    const active = await waitUntil(`${taskId} running dev receipt`, () => {
      const state = readPaneRunState(context);
      return state?.taskId === taskId && state.kind === "dev" && state.status === "running" ? state : undefined;
    }, 120_000);
    const integrated = await waitUntil(`${taskId} dev integration completion`, () => {
      const state = readPaneRunState(context);
      if (state?.runId === active.runId && ["partial-cleanup", "integration-failed"].includes(state.status)) {
        throw new Error(`dev run failed:${state.status}:${state.error}`);
      }
      return state?.runId === active.runId && state.status === "completed" && state.commitSha ? state : undefined;
    }, 900_000, 500);
    run("herdr", ["pane", "wait-output", paneId, "--match", "integrated commit=", "--source", "recent-unwrapped", "--lines", "800", "--timeout", "60000"], repo);
    assert.equal(run("git", ["rev-parse", "HEAD"], worktreePath).stdout.trim(), integrated.commitSha);
    assert.equal(run("git", ["rev-parse", "HEAD^"], worktreePath).stdout.trim(), expectedBase);
    assert.equal(run("git", ["log", "-1", "--format=%s"], worktreePath).stdout.trim(), `wf task ${taskId} (run=${active.runId})`);
    assert.equal(run("npm", ["test"], worktreePath).status, 0);
    assert.equal(cleanTree(worktreePath), "");
    assert.equal(run("git", ["merge-base", "--is-ancestor", expectedBase, integrated.commitSha], worktreePath).status, 0);
    assert.equal(bd.show(repo, taskId).status, "open");
    assert.equal(bd.show(repo, taskId).assignee, "pi-workflow.reviewer");
    return { active, integrated };
  };

  const first = await runOne(taskIds[0], mainBaseline);
  assert.deepEqual(taskIdsReady(repo, epicId), [taskIds[0]], "dependent task must remain blocked until review closes task 01");
  const reviewOneCommand = `/wf review ${taskIds[0]}`;
  sendPaneCommand(paneId, reviewOneCommand, repo);
  commandsSent.push(reviewOneCommand);
  const reviewOne = await waitUntil("task 01 review terminal", () => {
    const state = readPaneRunState(context);
    if (state?.taskId === taskIds[0] && state.kind === "review" && ["partial-cleanup", "review-failed"].includes(state.status)) {
      throw new Error(`review failed:${state.status}:${state.error}`);
    }
    return state?.taskId === taskIds[0] && state.kind === "review" && state.status === "completed" ? state : undefined;
  }, 900_000, 500);
  run("herdr", ["pane", "wait-output", paneId, "--match", "PASS run=", "--source", "recent-unwrapped", "--lines", "800", "--timeout", "60000"], repo);
  assert.equal(reviewOne.commitSha, first.integrated.commitSha);
  assert.equal(bd.show(repo, taskIds[0]).status, "closed");
  assert.deepEqual(taskIdsReady(repo, epicId), [taskIds[1]]);
  assert.equal(readPaneRunState(context)?.runId, reviewOne.runId, "review must not start another task");

  const second = await runOne(taskIds[1], first.integrated.commitSha);
  const reviewTwoCommand = `/wf review ${taskIds[1]}`;
  sendPaneCommand(paneId, reviewTwoCommand, repo);
  commandsSent.push(reviewTwoCommand);
  const reviewTwo = await waitUntil("task 02 review terminal", () => {
    const state = readPaneRunState(context);
    if (state?.taskId === taskIds[1] && state.kind === "review" && ["partial-cleanup", "review-failed"].includes(state.status)) {
      throw new Error(`review failed:${state.status}:${state.error}`);
    }
    return state?.taskId === taskIds[1] && state.kind === "review" && state.status === "completed" ? state : undefined;
  }, 900_000, 500);
  run("herdr", ["pane", "wait-output", paneId, "--match", "PASS run=", "--source", "recent-unwrapped", "--lines", "800", "--timeout", "60000"], repo);
  assert.equal(reviewTwo.commitSha, second.integrated.commitSha);
  assert.equal(bd.show(repo, taskIds[1]).status, "closed");
  assert.deepEqual(taskIdsReady(repo, epicId), []);
  assert.equal(run("git", ["rev-parse", "HEAD"], repo).stdout.trim(), mainBaseline);
  assert.equal(run("git", ["rev-parse", "HEAD"], worktreePath).stdout.trim(), second.integrated.commitSha);
  assert.equal(run("git", ["rev-parse", "HEAD^"], worktreePath).stdout.trim(), first.integrated.commitSha);
  assert.equal(run("git", ["log", "--format=%s", "--max-count=2"], worktreePath).stdout.trim(), [
    `wf task ${taskIds[1]} (run=${second.active.runId})`,
    `wf task ${taskIds[0]} (run=${first.active.runId})`,
  ].join("\n"));
  assert.match(fs.readFileSync(path.join(worktreePath, "src", "math.js"), "utf8"), /subtract/);
  assert.match(fs.readFileSync(path.join(worktreePath, "src", "math.js"), "utf8"), /multiply/);

  const status = await cmdPaneStatus(ctx, epicId);
  assert.equal(status[0].ok, true);
  assert.equal(status[0].deliveryStatus, "complete");
  assert.equal(status[0].deliveryClosedTaskCount, 2);
  assert.equal(status[0].deliveryTotalTaskCount, 2);
  assert.equal(status[0].runStatus, "completed");
  assert.equal(commandsSent.filter((command) => command.startsWith("/wf next")).length, 2);
  assert.equal(commandsSent.filter((command) => command.startsWith("/wf review")).length, 2);

  await waitUntil("pane idle", async () => {
    const paneStatus = await api.getProjectPaneStatus({ cwd: worktreePath });
    return paneStatus.ok && paneStatus.data.runtime?.agentStatus === "idle" && paneStatus.data.safeToClose ? paneStatus : undefined;
  }, 120_000);
  const closed = await cmdPaneClose(ctx, epicId);
  assert.equal(closed[0].ok, true, closed[0].error);
  assert.equal(fs.existsSync(worktreePath), true, "close preserves reviewed worktree");
  assert.notEqual(run("herdr", ["pane", "get", paneId], repo, true).status, 0);
  cleanup.pane = true;

  const herdrVersion = run("herdr", ["--version"], repo).stdout.trim();
  console.log(JSON.stringify({
    ok: true,
    versions: { pi: actualPiVersion, herdr: herdrVersion, piSubagentsCommit: PINNED_PI_SUBAGENTS_COMMIT, projectPanesApi: api.PROJECT_PANES_API_VERSION },
    epicId, taskIds, baseline: mainBaseline, branch, worktreePath, paneId,
    approvedPrd: { path: prdPath, checked: true },
    split: { productionMaterializer: true, taskCount: 2, dependency: `${taskIds[1]} blocks on ${taskIds[0]}` },
    delivery: { prepare: "complete", baseline: mainBaseline, final: "2/2", mainUnchanged: true },
    trustPromptObserved: true, paneVerifyCommand: "npm test", commandsSent,
    commits: [first.integrated.commitSha, second.integrated.commitSha],
    noAutomaticNext: true,
    close: { idleRequired: true, paneRemoved: true, worktreePreserved: true },
  }, null, 2));
} catch (error) {
  if (paneId) console.error(`\n--- E40 pane output ---\n${paneText(paneId, repo, "1200")}\n--- end pane output ---`);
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
  if (layout?.runtimeRoot) {
    fs.rmSync(layout.runtimeRoot, { recursive: true, force: true });
    cleanup.runtime = !fs.existsSync(layout.runtimeRoot);
  }
  if (layout?.worktreeBase) {
    fs.rmSync(layout.worktreeBase, { recursive: true, force: true });
    cleanup.worktreeBase = !fs.existsSync(layout.worktreeBase);
  }
  fs.rmSync(canonicalRoot, { recursive: true, force: true });
  cleanup.root = !fs.existsSync(canonicalRoot);
  if (oldWorktreeRoot === undefined) delete process.env.WF_EPIC_WORKTREE_ROOT;
  else process.env.WF_EPIC_WORKTREE_ROOT = oldWorktreeRoot;
  if (oldPiBinary === undefined) delete process.env.PI_SUBAGENT_PI_BINARY;
  else process.env.PI_SUBAGENT_PI_BINARY = oldPiBinary;
  if (oldPiRuntimeVersion === undefined) delete process.env.WF_PI_RUNTIME_VERSION;
  else process.env.WF_PI_RUNTIME_VERSION = oldPiRuntimeVersion;
  if (!cleanup.pane || !cleanup.worktree || !cleanup.branch || !cleanup.runtime || !cleanup.worktreeBase || !cleanup.root) {
    console.error(JSON.stringify({ cleanup }, null, 2));
    process.exitCode = 1;
  }
}
