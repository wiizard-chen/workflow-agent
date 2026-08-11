#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { cmdPaneBuild, cmdPaneClose, cmdPaneStatus } from "../extensions/workflow/commands/panes.ts";
import { materializeProductionSplit } from "../extensions/workflow/tools/split.ts";
import { prepareDelivery } from "../extensions/workflow/delivery.ts";
import { readPaneRunState, resolveCurrentEpicPane } from "../extensions/workflow/pane-execution.ts";
import { loadProjectPanesApi, PINNED_PI_SUBAGENTS_COMMIT } from "../extensions/workflow/project-pane-api.ts";
import { commitArtifacts, reqPath, saveState } from "../extensions/lib.ts";
import { ensureRequirementDirs } from "../extensions/workflow/runtime.ts";
import { assertRunDidNotFail, waitUntil } from "./runtime-run-state.mjs";
import { copyFixtureToProbe, withTemporaryProbe } from "./runtime-probe-fixture.mjs";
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

function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function paneText(paneId, repo, lines = "300") {
  return run("herdr", ["pane", "read", paneId, "--source", "recent-unwrapped", "--lines", lines, "--format", "text"], repo).stdout;
}

function sendPaneCommand(paneId, command, repo) {
  run("herdr", ["pane", "send-text", paneId, command], repo);
  run("herdr", ["pane", "send-keys", paneId, "enter"], repo);
}

async function waitForPaneMatch(paneId, repo, pattern, label, timeoutMs = 60_000, lines = "800") {
  return waitUntil(label, () => pattern.test(paneText(paneId, repo, lines)) ? true : undefined, timeoutMs, 250);
}

function taskIdsReady(repo, epicId) {
  const childIds = new Set(bd.children(repo, epicId).filter((issue) => issue.issue_type === "task").map((issue) => issue.id));
  return bd.readyTasks(repo).filter((issue) => childIds.has(issue.id)).map((issue) => issue.id);
}

function artifactCount(runsRoot) {
  try {
    return fs.readdirSync(runsRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }
}

function worktreeRecord(repo, worktree) {
  const records = run("git", ["worktree", "list", "--porcelain"], repo).stdout.split(/\n\n+/).map((block) => {
    const values = {};
    for (const line of block.split("\n")) {
      const separator = line.indexOf(" ");
      if (separator > 0) values[line.slice(0, separator)] = line.slice(separator + 1);
      else if (line) values[line] = true;
    }
    return values;
  });
  return records.find((record) => path.resolve(record.worktree || "") === path.resolve(worktree));
}

function assertBranchBinding(repo, worktree, expectedBranch, expectedHead) {
  assert.equal(run("git", ["symbolic-ref", "--short", "HEAD"], worktree).stdout.trim(), expectedBranch, "worktree must remain attached to epic branch");
  const record = worktreeRecord(repo, worktree);
  assert.ok(record, "git worktree record must exist");
  assert.equal(record.branch, `refs/heads/${expectedBranch}`, "git worktree record branch must bind expected branch");
  assert.equal(record.HEAD, expectedHead, "git worktree record HEAD must be reviewed final HEAD");
  assert.equal(run("git", ["rev-parse", "--verify", `refs/heads/${expectedBranch}`], repo).stdout.trim(), expectedHead, "epic branch ref must equal reviewed final HEAD");
  assert.equal(run("git", ["rev-parse", "HEAD"], worktree).stdout.trim(), expectedHead, "reviewed final HEAD must equal worktree HEAD");
}

function quietRunSnapshot(context, repo, taskId, runsRoot) {
  const state = readPaneRunState(context);
  return {
    runId: state?.runId,
    artifactCount: artifactCount(runsRoot),
    taskStatus: bd.show(repo, taskId).status,
    nextCount: commandsSent.filter((command) => command.startsWith("/wf next")).length,
  };
}

async function closePaneAndVerify(root, knownPaneId, repo) {
  if (!root) return false;
  let api = paneApi;
  try {
    api ??= await loadProjectPanesApi();
    paneApi = api;
    const status = await api.getProjectPaneStatus({ cwd: root });
    if (status?.ok && status.data?.state !== "absent") {
      const closed = await api.closeProjectPane({ cwd: root, requireIdle: false });
      if (!closed?.ok) throw new Error(`public pane close failed:${closed.error?.code ?? "unknown"}:${closed.error?.message ?? "unknown"}`);
    }
    const after = await api.getProjectPaneStatus({ cwd: root });
    const bindingAfter = api.readProjectPaneBinding(root);
    if (!after?.ok || after.data?.state !== "absent" || bindingAfter) throw new Error("pane/binding still present after public cleanup");
    if (knownPaneId && run("herdr", ["pane", "get", knownPaneId], repo, true).status === 0) throw new Error("pane still present after public cleanup");
    return true;
  } catch (error) {
    if (knownPaneId) {
      run("herdr", ["pane", "close", knownPaneId], repo, true);
      try {
        const after = await api?.getProjectPaneStatus({ cwd: root });
        if (after?.ok && after.data?.state === "absent" && !api?.readProjectPaneBinding(root) && run("herdr", ["pane", "get", knownPaneId], repo, true).status !== 0) return true;
      } catch { /* retain false and report the truthful cleanup state */ }
    }
    return false;
  }
}

async function assertQuietWindow(context, repo, taskId, runsRoot, expected, durationMs = 5_500) {
  const deadline = Date.now() + durationMs;
  while (Date.now() < deadline) {
    assert.deepEqual(quietRunSnapshot(context, repo, taskId, runsRoot), expected, "no-auto-next quiet window changed runtime state");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.deepEqual(quietRunSnapshot(context, repo, taskId, runsRoot), expected, "no-auto-next quiet window final state");
}

function assertBehavioralModule(worktree, taskId) {
  const mathUrl = `${pathToFileURL(path.join(worktree, "src", "math.js")).href}?e40=${taskId}-${Date.now()}`;
  return import(mathUrl).then((math) => {
    assert.equal(math.add(2, 3), 5, `${taskId}: add must execute and return 5`);
    assert.equal(math.multiply(6, 7), 42, `${taskId}: multiply must execute and return 42`);
    if (taskId === taskIds[1]) {
      assert.equal(math.subtract(9, 4), 5, `${taskId}: subtract must execute and return 5`);
    }
    assert.equal(fs.readFileSync(path.join(worktree, "src", "banner.txt"), "utf8"), "E40 integrated\n", `${taskId}: banner bytes must be exact`);
  });
}

function assertProbeNpmTest(worktree, taskId, label, mutate) {
  return withTemporaryProbe(`wf-e40-${taskId}-${label}-probe-`, (probe) => {
    copyFixtureToProbe(worktree, probe);
    if (mutate) mutate(probe);
    const result = run("npm", ["test"], probe, true);
    if (mutate) assert.notEqual(result.status, 0, `${taskId}/${label}: npm test must fail for the mutation; stderr=${result.stderr}`);
    else assert.equal(result.status, 0, `${taskId}/${label}: npm test must pass for the integrated fixture; stderr=${result.stderr}`);
  });
}

function writeMutatedMathModule(probe, taskId, operation) {
  const wrongAdd = operation === "add";
  const wrongMultiply = operation === "multiply";
  const wrongSubtract = operation === "subtract";
  const lines = [
    `export function add(a, b) { return ${wrongAdd ? "a - b" : "a + b"}; }`,
    `export function multiply(a, b) { return ${wrongMultiply ? "a + b" : "a * b"}; }`,
  ];
  if (taskId === taskIds[1]) lines.push(`export function subtract(a, b) { return ${wrongSubtract ? "a + b" : "a - b"}; }`);
  fs.writeFileSync(path.join(probe, "src", "math.js"), `${lines.join("\n")}\n`);
}

function assertMutationProof(worktree, taskId) {
  assertProbeNpmTest(worktree, taskId, "correct", undefined);
  assertProbeNpmTest(worktree, taskId, "wrong-add", (probe) => writeMutatedMathModule(probe, taskId, "add"));
  assertProbeNpmTest(worktree, taskId, "wrong-multiply", (probe) => writeMutatedMathModule(probe, taskId, "multiply"));
  assertProbeNpmTest(worktree, taskId, "wrong-banner", (probe) => {
    fs.writeFileSync(path.join(probe, "src", "banner.txt"), "wrong banner bytes\n");
  });
  if (taskId === taskIds[1]) {
    assertProbeNpmTest(worktree, taskId, "wrong-subtract", (probe) => writeMutatedMathModule(probe, taskId, "subtract"));
  }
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
let paneApi;
const commandsSent = [];
const cleanup = { pane: false, worktree: false, branch: false, runtime: false, worktreeBase: false, root: false };
const notifications = [];
let mainBaseline;
let finalReceipt;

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
    "",
    "## Requirements",
    "- Task 01 MUST export multiply(a, b) from src/math.js and return a * b.",
    "- Task 01 MUST add src/banner.txt whose exact bytes are `E40 integrated` followed by one trailing newline.",
    "- Task 01 MUST update behavioral tests and run `npm test`; those tests MUST independently assert multiply(6, 7) equals 42 and the banner text is exactly `E40 integrated`.",
    "- Task 02 MUST export subtract(a, b) from src/math.js and return a - b.",
    "- Task 02 MUST preserve add and multiply behavior, and its behavioral tests MUST independently assert add(2, 3) equals 5, multiply(6, 7) equals 42, and subtract(9, 4) equals 5.",
    "- Task 02 MUST run `npm test` and leave the exact banner requirement from Task 01 preserved.",
    "- Task 02 depends on Task 01 and MUST NOT start before Task 01 is reviewed and closed.",
    "- Each task MUST be independently acceptance-verifiable by its own behavioral tests; final verification MUST assert both task commits and the complete two-task result.",
    "",
  ].join("\n"));
  const prdSha256 = sha256File(prdPath);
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
          "- Update test/math.test.js with behavioral assertions for add(2, 3) === 5, multiply(6, 7) === 42, and the exact banner bytes/text `E40 integrated`.",
          "- Run npm test; this task's acceptance must pass independently before review.",
          "- Do not modify package.json, .workflow, .beads, or .pi-subagents.",
          "",
        ].join("\n"),
      },
      {
        id: "02",
        title: "Implement subtract",
        depends_on: ["01"],
        spec: [
          "Implement only this task after task 01 is closed and reviewed.",
          "- Update src/math.js to export subtract(a, b) returning a - b; preserve add and multiply exactly.",
          "- Update test/math.test.js with final behavioral assertions for add(2, 3) === 5, multiply(6, 7) === 42, subtract(9, 4) === 5, and the exact banner bytes/text `E40 integrated`.",
          "- Run npm test; this task's acceptance must pass independently and retain Task 01 acceptance.",
          "- Do not modify package.json, .workflow, .beads, or .pi-subagents.",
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
  const splitSha256 = sha256File(splitPath);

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
  const deliveryManifestSha256 = sha256File(layout.manifestPath);
  assert.equal(layout.branch, `epic/${epicId}`);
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

  paneApi = await loadProjectPanesApi();
  const binding = paneApi.readProjectPaneBinding(worktreePath);
  assert.ok(binding);
  paneId = binding.paneId;
  cleanup.pane = false;
  assert.equal(binding.projectRoot, fs.realpathSync(worktreePath));
  await waitForPaneMatch(paneId, repo, /Trust project folder\?/, "Trust prompt", 15_000, "120");
  assert.match(paneText(paneId, repo, "120"), /Trust project folder\?/);
  run("herdr", ["pane", "send-keys", paneId, "enter"], repo);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  sendPaneCommand(paneId, "/wf verify npm test", repo);
  commandsSent.push("/wf verify npm test");
  await waitForPaneMatch(paneId, repo, /pane verify command saved:npm test/, "pane verify receipt", 30_000, "300");

  const context = resolveCurrentEpicPane(worktreePath);
  const runOne = async (taskId, expectedBase) => {
    assert.deepEqual(taskIdsReady(repo, epicId), [taskId]);
    sendPaneCommand(paneId, `/wf next ${taskId}`, repo);
    commandsSent.push(`/wf next ${taskId}`);
    const active = await waitUntil(`${taskId} running dev receipt`, () => {
      const state = readPaneRunState(context);
      assertRunDidNotFail(state, { taskId, kind: "dev", label: "dev startup" });
      return state?.taskId === taskId && state.kind === "dev" && state.status === "running" ? state : undefined;
    }, 120_000);
    const integrated = await waitUntil(`${taskId} dev integration completion`, () => {
      const state = readPaneRunState(context);
      assertRunDidNotFail(state, { taskId, kind: "dev", runId: active.runId, label: "dev integration" });
      return state?.runId === active.runId && state.status === "completed" && state.commitSha ? state : undefined;
    }, 900_000, 500);
    await waitForPaneMatch(paneId, repo, new RegExp(`${taskId} run=${active.runId} integrated`), `${taskId} pane integration receipt`);
    assert.equal(run("git", ["rev-parse", "HEAD"], worktreePath).stdout.trim(), integrated.commitSha);
    assert.equal(run("git", ["rev-parse", "HEAD^"], worktreePath).stdout.trim(), expectedBase);
    assert.equal(run("git", ["log", "-1", "--format=%s"], worktreePath).stdout.trim(), `wf task ${taskId} (run=${active.runId})`);
    assert.equal(run("npm", ["test"], worktreePath).status, 0);
    await assertBehavioralModule(worktreePath, taskId);
    assertMutationProof(worktreePath, taskId);
    assertBranchBinding(repo, worktreePath, branch, integrated.commitSha);
    assert.equal(cleanTree(worktreePath), "");
    assert.equal(run("git", ["merge-base", "--is-ancestor", expectedBase, integrated.commitSha], worktreePath).status, 0);
    assert.equal(bd.show(repo, taskId).status, "open");
    assert.equal(bd.show(repo, taskId).assignee, "pi-workflow.reviewer");
    return { active, integrated };
  };

  const first = await runOne(taskIds[0], mainBaseline);
  assert.deepEqual(taskIdsReady(repo, epicId), [taskIds[0]], "dependent task must remain blocked until review closes task 01");
  sendPaneCommand(paneId, `/wf review ${taskIds[0]}`, repo);
  commandsSent.push(`/wf review ${taskIds[0]}`);
  const reviewOne = await waitUntil("task 01 review terminal", () => {
    const state = readPaneRunState(context);
    assertRunDidNotFail(state, { taskId: taskIds[0], kind: "review", label: "task 01 review" });
    return state?.taskId === taskIds[0] && state.kind === "review" && state.status === "completed" ? state : undefined;
  }, 900_000, 500);
  await waitForPaneMatch(paneId, repo, new RegExp(`PASS run=${reviewOne.runId}`), "task 01 pane review receipt");
  assert.equal(reviewOne.commitSha, first.integrated.commitSha);
  assert.equal(bd.show(repo, taskIds[0]).status, "closed");
  assert.deepEqual(taskIdsReady(repo, epicId), [taskIds[1]]);
  assert.equal(readPaneRunState(context)?.runId, reviewOne.runId, "review must not start another task");
  const quietBaseline = quietRunSnapshot(context, repo, taskIds[1], context.runsRoot);
  assert.equal(quietBaseline.runId, reviewOne.runId, "latest run must remain review 01 during quiet window");
  assert.equal(quietBaseline.taskStatus, "open", "task 02 must remain open before explicit next");
  assert.equal(quietBaseline.nextCount, 1, "only task 01 next command has been sent before the explicit task 02 next");
  await assertQuietWindow(context, repo, taskIds[1], context.runsRoot, quietBaseline);

  const second = await runOne(taskIds[1], first.integrated.commitSha);
  sendPaneCommand(paneId, `/wf review ${taskIds[1]}`, repo);
  commandsSent.push(`/wf review ${taskIds[1]}`);
  const reviewTwo = await waitUntil("task 02 review terminal", () => {
    const state = readPaneRunState(context);
    assertRunDidNotFail(state, { taskId: taskIds[1], kind: "review", label: "task 02 review" });
    return state?.taskId === taskIds[1] && state.kind === "review" && state.status === "completed" ? state : undefined;
  }, 900_000, 500);
  await waitForPaneMatch(paneId, repo, new RegExp(`PASS run=${reviewTwo.runId}`), "task 02 pane review receipt");
  assert.equal(reviewTwo.commitSha, second.integrated.commitSha);
  assert.equal(bd.show(repo, taskIds[1]).status, "closed");
  assert.deepEqual(taskIdsReady(repo, epicId), []);
  assert.equal(run("git", ["rev-parse", "HEAD"], repo).stdout.trim(), mainBaseline);
  assert.equal(run("git", ["rev-parse", "HEAD"], worktreePath).stdout.trim(), second.integrated.commitSha);
  assert.equal(run("git", ["rev-parse", "HEAD^"], worktreePath).stdout.trim(), first.integrated.commitSha);
  assertBranchBinding(repo, worktreePath, branch, second.integrated.commitSha);
  assert.equal(run("git", ["log", "--format=%s", "--max-count=2"], worktreePath).stdout.trim(), [
    `wf task ${taskIds[1]} (run=${second.active.runId})`,
    `wf task ${taskIds[0]} (run=${first.active.runId})`,
  ].join("\n"));

  const status = await cmdPaneStatus(ctx, epicId);
  assert.equal(status[0].ok, true);
  assert.equal(status[0].deliveryStatus, "complete");
  assert.equal(status[0].deliveryClosedTaskCount, 2);
  assert.equal(status[0].deliveryTotalTaskCount, 2);
  assert.equal(status[0].runStatus, "completed");
  assert.equal(commandsSent.filter((command) => command.startsWith("/wf next")).length, 2);
  assert.equal(commandsSent.filter((command) => command.startsWith("/wf review")).length, 2);

  await waitUntil("pane idle", async () => {
    const paneStatus = await paneApi.getProjectPaneStatus({ cwd: worktreePath });
    return paneStatus.ok && paneStatus.data.runtime?.agentStatus === "idle" && paneStatus.data.safeToClose ? paneStatus : undefined;
  }, 120_000);
  const closed = await cmdPaneClose(ctx, epicId);
  assert.equal(closed[0].ok, true, closed[0].error);
  assert.equal(fs.existsSync(worktreePath), true, "close preserves reviewed worktree");
  const closedStatus = await paneApi.getProjectPaneStatus({ cwd: worktreePath });
  assert.ok(closedStatus.ok && closedStatus.data.state === "absent", "formal close must remove pane binding");
  assert.equal(paneApi.readProjectPaneBinding(worktreePath), undefined, "formal close must remove public binding");
  assert.notEqual(run("herdr", ["pane", "get", paneId], repo, true).status, 0);
  cleanup.pane = true;

  const herdrVersion = run("herdr", ["--version"], repo).stdout.trim();
  finalReceipt = {
    ok: true,
    versions: { pi: actualPiVersion, herdr: herdrVersion, piSubagentsCommit: PINNED_PI_SUBAGENTS_COMMIT, projectPanesApi: paneApi.PROJECT_PANES_API_VERSION },
    epicId, taskIds, baseline: mainBaseline, finalHead: second.integrated.commitSha, branch, worktreePath, paneId,
    approvedPrd: { path: prdPath, sha256: prdSha256, checked: true },
    split: { path: splitPath, sha256: splitSha256, productionMaterializer: true, taskCount: 2, dependency: `${taskIds[1]} blocks on ${taskIds[0]}` },
    delivery: { path: layout.manifestPath, sha256: deliveryManifestSha256, prepare: "complete", baseline: mainBaseline, final: "2/2", mainUnchanged: true },
    trustPromptObserved: true, paneVerifyCommand: "npm test", commandsSent,
    tasks: [
      {
        taskId: taskIds[0],
        dev: { runId: first.active.runId, childRunId: first.integrated.childRunId, baseCommit: first.integrated.baseCommit, commitSha: first.integrated.commitSha, patchPath: first.integrated.patchPath },
        review: { runId: reviewOne.runId, childRunId: reviewOne.childRunId, commitSha: reviewOne.commitSha, status: reviewOne.status, taskClosed: true },
      },
      {
        taskId: taskIds[1],
        dev: { runId: second.active.runId, childRunId: second.integrated.childRunId, baseCommit: second.integrated.baseCommit, commitSha: second.integrated.commitSha, patchPath: second.integrated.patchPath },
        review: { runId: reviewTwo.runId, childRunId: reviewTwo.childRunId, commitSha: reviewTwo.commitSha, status: reviewTwo.status, taskClosed: true },
      },
    ],
    status: { deliveryStatus: status[0].deliveryStatus, closedTaskCount: status[0].deliveryClosedTaskCount, totalTaskCount: status[0].deliveryTotalTaskCount, runStatus: status[0].runStatus },
    commits: [first.integrated.commitSha, second.integrated.commitSha],
    noAutomaticNext: true,
    prohibitedCapabilities: ["workflowScript", "worktree:true", "fanout", "auto-next", "resume", "retry", "main merge", "push"],
    close: { idleRequired: true, paneRemoved: true, worktreePreserved: true },
  };
} catch (error) {
  if (paneId) console.error(`\n--- E40 pane output ---\n${paneText(paneId, repo, "1200")}\n--- end pane output ---`);
  throw error;
} finally {
  const cleanupRoot = worktreePath || layout?.worktreePath;
  if (!cleanup.pane && cleanupRoot && fs.existsSync(repo)) {
    cleanup.pane = await closePaneAndVerify(cleanupRoot, paneId, repo);
  } else if (!cleanupRoot) {
    cleanup.pane = true;
  }
  const cleanupWorktree = worktreePath || layout?.worktreePath;
  if (cleanupWorktree && fs.existsSync(repo)) {
    if (fs.existsSync(cleanupWorktree) || worktreeRecord(repo, cleanupWorktree)) {
      run("git", ["worktree", "remove", "--force", cleanupWorktree], repo, true);
    }
    cleanup.worktree = !fs.existsSync(cleanupWorktree) && !worktreeRecord(repo, cleanupWorktree);
  } else {
    cleanup.worktree = true;
  }
  const cleanupBranch = branch || layout?.branch;
  if (cleanupBranch && fs.existsSync(repo)) {
    if (run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${cleanupBranch}`], repo, true).status === 0) {
      run("git", ["branch", "-D", cleanupBranch], repo, true);
    }
    cleanup.branch = run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${cleanupBranch}`], repo, true).status !== 0;
  } else {
    cleanup.branch = true;
  }
  if (layout?.runtimeRoot) {
    fs.rmSync(layout.runtimeRoot, { recursive: true, force: true });
    cleanup.runtime = !fs.existsSync(layout.runtimeRoot);
  } else {
    cleanup.runtime = true;
  }
  if (layout?.worktreeBase) {
    fs.rmSync(layout.worktreeBase, { recursive: true, force: true });
    cleanup.worktreeBase = !fs.existsSync(layout.worktreeBase);
  } else {
    cleanup.worktreeBase = true;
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

if (finalReceipt) {
  finalReceipt.cleanup = cleanup;
  console.log(JSON.stringify(finalReceipt, null, 2));
}
