#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { cmdPaneBuild, cmdPaneClose, cmdPaneStatus } from "../extensions/workflow/commands/panes.ts";
import { cmdPaneSplit } from "../extensions/workflow/commands/autopilot-split.ts";
import { cmdWfGo } from "../extensions/workflow/commands/autopilot.ts";
import { readAutopilotState, resolveAutopilotContext } from "../extensions/workflow/autopilot-state.ts";
import { readDeliveryBinding, readDeliveryManifestSnapshot } from "../extensions/workflow/delivery.ts";
import { readPaneRunState, resolveCurrentEpicPane } from "../extensions/workflow/pane-execution.ts";
import { loadProjectPanesApi, PINNED_PI_SUBAGENTS_COMMIT } from "../extensions/workflow/project-pane-api.ts";
import { reqPath, saveState } from "../extensions/lib.ts";
import { ensureRequirementDirs } from "../extensions/workflow/runtime.ts";
import * as bd from "../extensions/bd.ts";

if (process.env.HERDR_ENV !== "1" || !process.env.HERDR_PANE_ID) throw new Error("E41 runtime smoke must run inside a visible Herdr pane");

function run(command, args, cwd, allowFailure = false, env = process.env, encoding = "utf8") {
  const result = spawnSync(command, args, { cwd, env, encoding, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 128 * 1024 * 1024 });
  if (!allowFailure && result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.stdout || result.error?.message || result.status}`);
  return { status: result.status ?? 1, stdout: result.stdout || "", stderr: result.stderr || "" };
}
function shellQuote(value) {
  if (process.platform === "win32") return `"${value.replaceAll('"', '\\"')}"`;
  return `'${value.replaceAll("'", "'\\''")}'`;
}
function canonicalNpmCli() {
  const node = fs.realpathSync(process.execPath);
  const candidate = path.resolve(path.dirname(node), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  const npmCli = fs.realpathSync(candidate);
  const stat = fs.lstatSync(npmCli);
  assert.equal(stat.isFile(), true, `trusted canonical npm CLI unavailable: ${candidate}`);
  assert.equal(stat.isSymbolicLink(), false, `npm CLI must not be a symlink: ${candidate}`);
  return npmCli;
}
function installExactPinnedDependencies(snapshotRoot, lockSha256) {
  const configuredCache = process.env.WF_PI_SUBAGENTS_NPM_CACHE || path.join(os.homedir(), ".npm");
  const npmCache = fs.realpathSync(path.resolve(configuredCache));
  const cacheStat = fs.lstatSync(npmCache);
  assert.equal(cacheStat.isDirectory(), true, `offline npm cache unavailable: ${configuredCache}`);
  assert.equal(cacheStat.isSymbolicLink(), false, `offline npm cache must not be a symlink: ${configuredCache}`);
  const npmHome = fs.mkdtempSync(path.join(snapshotRoot, ".npm-home-"));
  const userConfig = path.join(npmHome, "user.npmrc");
  const globalConfig = path.join(npmHome, "global.npmrc");
  fs.writeFileSync(userConfig, "", { mode: 0o600 });
  fs.writeFileSync(globalConfig, "", { mode: 0o600 });
  const env = {
    ...process.env,
    HOME: npmHome,
    TMPDIR: npmHome,
    PATH: `${path.dirname(fs.realpathSync(process.execPath))}:/usr/bin:/bin`,
    npm_config_cache: npmCache,
    npm_config_offline: "true",
    npm_config_ignore_scripts: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_registry: "http://127.0.0.1:9",
    npm_config_proxy: "http://127.0.0.1:9",
    npm_config_https_proxy: "http://127.0.0.1:9",
    npm_config_userconfig: userConfig,
    npm_config_globalconfig: globalConfig,
  };
  const result = run(process.execPath, [canonicalNpmCli(), "ci", "--omit=dev", "--ignore-scripts", "--offline", "--audit=false", "--fund=false"], snapshotRoot, true, env);
  fs.rmSync(npmHome, { recursive: true, force: true });
  if (result.status !== 0) throw new Error(`offline npm ci failed for exact pi-subagents snapshot (cache ${npmCache}): ${(result.stderr || result.stdout).trim().slice(-4000)}`);
  assert.equal(sha256File(path.join(snapshotRoot, "package-lock.json")), lockSha256, "npm ci mutated the committed package-lock.json");
  fs.rmSync(path.join(snapshotRoot, "node_modules", ".bin"), { recursive: true, force: true });
}
function materializeExactPiSubagentsSnapshot(root, sourceCheckout) {
  const piSubagentsRoot = path.join(root, "pi-agent", "git", "github.com", "wiizard-chen", "pi-subagents");
  const archive = path.join(root, "pi-subagents-pinned.tar");
  fs.mkdirSync(path.dirname(piSubagentsRoot), { recursive: true, mode: 0o700 });
  assert.equal(run("git", ["-C", sourceCheckout, "rev-parse", "HEAD"], root).stdout.trim(), PINNED_PI_SUBAGENTS_COMMIT);
  const tree = run("git", ["-C", sourceCheckout, "ls-tree", "-r", "-z", "--full-tree", PINNED_PI_SUBAGENTS_COMMIT], root).stdout;
  const entries = tree.split("\0").filter(Boolean).map((record) => {
    const match = /^(100644|100755) blob ([0-9a-f]{40})\t([\s\S]+)$/.exec(record);
    assert.ok(match, `pinned Git tree entry must be an exact regular blob: ${record}`);
    const relative = match[3];
    assert.equal(path.posix.normalize(relative), relative, `pinned Git path must be normalized: ${relative}`);
    assert.equal(path.isAbsolute(relative), false, `pinned Git path must be relative: ${relative}`);
    assert.equal(relative.startsWith("../"), false, `pinned Git path must stay in the tree: ${relative}`);
    return { relative, mode: match[1], gitBlob: match[2] };
  });
  assert.equal(new Set(entries.map(({ relative }) => relative)).size, entries.length, "pinned Git tree must not contain duplicate paths");
  assert.equal(entries.some(({ relative }) => relative === "node_modules" || relative.startsWith("node_modules/")), false, "pinned Git tree must not contain node_modules");
  run("git", ["-C", sourceCheckout, "archive", "--format=tar", `--output=${archive}`, PINNED_PI_SUBAGENTS_COMMIT], root);
  fs.mkdirSync(piSubagentsRoot, { recursive: true, mode: 0o700 });
  run("tar", ["-xf", archive, "-C", piSubagentsRoot], root);
  const committedLock = run("git", ["-C", sourceCheckout, "show", `${PINNED_PI_SUBAGENTS_COMMIT}:package-lock.json`], root).stdout;
  const committedLockSha256 = createHash("sha256").update(committedLock).digest("hex");
  assert.equal(sha256File(path.join(piSubagentsRoot, "package-lock.json")), committedLockSha256);
  const trackedHashes = [];
  for (const { relative, mode, gitBlob: expectedOid } of entries) {
    const file = path.join(piSubagentsRoot, ...relative.split("/"));
    const stat = fs.lstatSync(file);
    assert.equal(stat.isFile(), true, `snapshot entry must be a file: ${relative}`);
    assert.equal(stat.isSymbolicLink(), false, `snapshot entry must not be a symlink: ${relative}`);
    assert.equal(stat.mode & 0o777, mode === "100755" ? 0o755 : 0o644, `snapshot mode drift: ${relative}`);
    const actualOid = run("git", ["hash-object", "--", file], root).stdout.trim();
    assert.equal(expectedOid, actualOid, `snapshot hash drift: ${relative}`);
    trackedHashes.push({ path: relative, gitBlob: expectedOid, mode });
  }
  installExactPinnedDependencies(piSubagentsRoot, committedLockSha256);
  run("git", ["init", "--quiet", piSubagentsRoot], root);
  run("git", ["-C", piSubagentsRoot, "config", "core.autocrlf", "false"], root);
  run("git", ["-C", piSubagentsRoot, "config", "core.filemode", "true"], root);
  run("git", ["-C", piSubagentsRoot, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", sourceCheckout, PINNED_PI_SUBAGENTS_COMMIT], root);
  run("git", ["-C", piSubagentsRoot, "update-ref", "--no-deref", "HEAD", PINNED_PI_SUBAGENTS_COMMIT], root);
  run("git", ["-C", piSubagentsRoot, "read-tree", PINNED_PI_SUBAGENTS_COMMIT], root);
  assert.equal(run("git", ["-C", piSubagentsRoot, "rev-parse", "HEAD"], root).stdout.trim(), PINNED_PI_SUBAGENTS_COMMIT);
  assert.equal(run("git", ["-C", piSubagentsRoot, "status", "--porcelain=v1", "--untracked-files=all"], root).stdout.trim(), "", "isolated pinned checkout must be clean");
  assert.equal(fs.existsSync(path.join(piSubagentsRoot, ".git", "objects", "info", "alternates")), false, "isolated pinned checkout must own exact commit objects");
  return { piSubagentsRoot, committedLockSha256, trackedEntries: entries, trackedHashes };
}
function configureIsolatedPiHome(root, sourceRoot) {
  const agentHome = path.join(root, "pi-agent");
  const sessionDir = path.join(agentHome, "sessions");
  const sourceCheckout = path.join(sourceRoot, ".pi", "git", "github.com", "wiizard-chen", "pi-subagents");
  const wrapper = path.join(root, "pi-wrapper");
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const snapshot = materializeExactPiSubagentsSnapshot(root, sourceCheckout);
  const piSubagentsRoot = snapshot.piSubagentsRoot;
  const userAgentHome = path.join(os.homedir(), ".pi", "agent");
  for (const file of ["models.json", "auth.json"]) {
    const source = path.join(userAgentHome, file);
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(agentHome, file), fs.constants.COPYFILE_EXCL);
  }
  const settings = {
    packages: [sourceRoot, `git:github.com/wiizard-chen/pi-subagents@${PINNED_PI_SUBAGENTS_COMMIT}`],
    defaultProvider: "codex2api",
    defaultModel: "gpt-5.6-sol",
    defaultThinkingLevel: "xhigh",
  };
  fs.writeFileSync(path.join(agentHome, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  const wrapperSource = [
    "#!/bin/sh",
    "set -eu",
    `export PI_CODING_AGENT_DIR=${shellQuote(agentHome)}`,
    `export PI_CODING_AGENT_SESSION_DIR=${shellQuote(sessionDir)}`,
    `export WF_PI_SUBAGENTS_ROOT=${shellQuote(piSubagentsRoot)}`,
    `export WF_PI_RUNTIME_VERSION=${shellQuote(process.env.WF_PI_RUNTIME_VERSION || "")}`,
    "export PI_OFFLINE=1",
    `export PI_SUBAGENT_PI_BINARY=${shellQuote(wrapper)}`,
    `exec ${shellQuote(globalPi)} "$@"`,
    "",
  ].join("\n");
  fs.writeFileSync(wrapper, wrapperSource, { mode: 0o700 });
  fs.chmodSync(wrapper, 0o700);
  return { agentHome, sessionDir, piSubagentsRoot, settings, wrapper, wrapperSource, snapshot };
}
function assertIsolatedPiProvenance(pi, cwd, isolated, sourceRoot) {
  const env = { ...process.env, PI_CODING_AGENT_DIR: isolated.agentHome, PI_CODING_AGENT_SESSION_DIR: isolated.sessionDir, WF_PI_SUBAGENTS_ROOT: isolated.piSubagentsRoot };
  const listed = run(pi, ["list"], cwd, false, env).stdout;
  assert.match(listed, new RegExp(sourceRoot.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")));
  assert.match(listed, new RegExp(isolated.piSubagentsRoot.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")));
  assert.doesNotMatch(listed, /workflow-agent-e17-visible-panes|pi-agent\/settings\.json/);
  return listed;
}
function jsonFrom(output) { const start = output.search(/[\[{]/); if (start < 0) throw new Error(`No JSON in output: ${output}`); const value = JSON.parse(output.slice(start)); return Array.isArray(value) ? value[0] : value; }
function sha256File(file) { return createHash("sha256").update(fs.readFileSync(file)).digest("hex"); }
function paneText(paneId, repo, lines = "500") { return run("herdr", ["pane", "read", paneId, "--source", "recent-unwrapped", "--lines", lines, "--format", "text"], repo).stdout; }
function paneComposerContainsExactCommand(value, command) { return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-16).includes(command); }
function paneAgentStatus(paneId, repo) { const value = jsonFrom(run("herdr", ["pane", "get", paneId], repo).stdout); return value?.result?.pane?.agent_status; }
async function sendPaneWorkflowCommand(paneId, command, repo) {
  assert.equal(paneComposerContainsExactCommand(paneText(paneId, repo, "80"), command), false, `pane composer already contains command:${command}`);
  run("herdr", ["pane", "send-text", paneId, command], repo);
  for (let enterAttempt = 1; enterAttempt <= 2; enterAttempt += 1) {
    run("herdr", ["pane", "send-keys", paneId, "enter"], repo);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const text = paneText(paneId, repo, "80");
      if (!paneComposerContainsExactCommand(text, command)) return { enterAttempts: enterAttempt };
      if (paneAgentStatus(paneId, repo) !== "idle") return { enterAttempts: enterAttempt };
    }
  }
  throw new Error(`pane command was not submitted after bounded Enter confirmation:${command}\n${paneText(paneId, repo, "120")}`);
}
function acceptTrust(paneId, repo) { run("herdr", ["pane", "send-keys", paneId, "enter"], repo); }
function normalizeTerminalText(value) { return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim(); }
function hasTrustProjectFolderPrompt(value) { return /Trust project folder\?/.test(normalizeTerminalText(value)); }
async function waitFor(paneId, repo, pattern, label, timeoutMs = 60_000, failurePattern) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = paneText(paneId, repo);
    const matched = typeof pattern === "function" ? pattern(text) : pattern.test(text);
    if (matched) return text;
    if (failurePattern?.test(text)) throw new Error(`${label} failed\n${text}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label} timed out\n${paneText(paneId, repo, "1200")}`);
}
function cleanTree(repo) { return run("git", ["status", "--porcelain=v1", "--untracked-files=all", "--", ".", ":(exclude).pi-subagents", ":(exclude).pi-subagents/**"], repo).stdout.trim(); }
function worktreeRecord(repo, worktree) { return run("git", ["worktree", "list", "--porcelain"], repo).stdout.split(/\n\n+/).map((block) => Object.fromEntries(block.split("\n").filter(Boolean).map((line) => { const i = line.indexOf(" "); return i > 0 ? [line.slice(0, i), line.slice(i + 1)] : [line, true]; }))).find((record) => path.resolve(record.worktree || "") === path.resolve(worktree)); }
function exactFile(file) { const stat = fs.lstatSync(file); assert.equal(stat.isFile(), true); assert.equal(stat.isSymbolicLink(), false); assert.equal(fs.realpathSync(file), path.resolve(file)); return { path: file, sha256: sha256File(file), bytes: stat.size }; }
async function closePaneAndVerify(root, paneId, repo) {
  if (!root || !fs.existsSync(repo)) return false;
  let api;
  try {
    api = await loadProjectPanesApi();
    const current = await api.getProjectPaneStatus({ cwd: root });
    if (current?.ok && current.data?.state !== "absent") {
      const closed = await api.closeProjectPane({ cwd: root, requireIdle: false });
      if (!closed?.ok) throw new Error(`public pane close failed:${closed.error?.code ?? "unknown"}`);
    }
    const after = await api.getProjectPaneStatus({ cwd: root });
    const binding = api.readProjectPaneBinding(root);
    const herdrPresent = paneId ? run("herdr", ["pane", "get", paneId], repo, true).status === 0 : false;
    if (after?.ok && after.data?.state === "absent" && !binding && !herdrPresent) return true;
  } catch { /* direct Herdr close is only the fallback when public cleanup is unavailable or incomplete */ }
  if (!paneId) return false;
  run("herdr", ["pane", "close", paneId], repo, true);
  const herdrAbsent = run("herdr", ["pane", "get", paneId], repo, true).status !== 0;
  try {
    const after = api ? await api.getProjectPaneStatus({ cwd: root }) : (await loadProjectPanesApi()).getProjectPaneStatus({ cwd: root });
    const binding = api?.readProjectPaneBinding(root) ?? (await loadProjectPanesApi()).readProjectPaneBinding(root);
    return herdrAbsent && after?.ok && after.data?.state === "absent" && !binding;
  } catch { return false; }
}
function eventBus() { return { emit() {}, on() { return () => {}; } }; }

// Keep the production entry points in this module's reviewed surface. The actual split/go
// actions are typed into the visible pane, so the pane extension remains the sole caller.
assert.equal(typeof cmdPaneSplit, "function");
assert.equal(typeof cmdWfGo, "function");

const globalPi = path.join(path.dirname(process.execPath), process.platform === "win32" ? "pi.exe" : "pi");
const sourceRoot = fs.realpathSync(path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const oldPiBinary = process.env.PI_SUBAGENT_PI_BINARY;
const oldPiRuntime = process.env.WF_PI_RUNTIME_VERSION;
const oldPiAgentHome = process.env.PI_CODING_AGENT_DIR;
const oldPiSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
const oldPiSubagentsRoot = process.env.WF_PI_SUBAGENTS_ROOT;
process.env.WF_PI_RUNTIME_VERSION = run(globalPi, ["--version"], process.cwd()).stdout.trim();
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-e41-runtime-smoke-")));
const isolatedPi = configureIsolatedPiHome(root, sourceRoot);
process.env.PI_SUBAGENT_PI_BINARY = isolatedPi.wrapper;
process.env.PI_CODING_AGENT_DIR = isolatedPi.agentHome;
process.env.PI_CODING_AGENT_SESSION_DIR = isolatedPi.sessionDir;
process.env.WF_PI_SUBAGENTS_ROOT = isolatedPi.piSubagentsRoot;
const repo = path.join(root, "repo");
let paneId; let worktreePath; let branch; let epicId; let runtimeRoot; let worktreeBase; let receipt;
let startupProvenance;
const cleanup = { pane: false, worktree: false, branch: false, runtime: false, worktreeBase: false, root: false };
const commandsSent = [];
try {
  fs.mkdirSync(repo); run("git", ["init", "-b", "main"], repo); run("git", ["config", "user.name", "WF E41 Smoke"], repo); run("git", ["config", "user.email", "wf-e41-smoke@example.invalid"], repo);
  startupProvenance = assertIsolatedPiProvenance(globalPi, repo, isolatedPi, sourceRoot);
  fs.mkdirSync(path.join(repo, "src"), { recursive: true }); fs.mkdirSync(path.join(repo, "test"), { recursive: true });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "wf-e41-smoke-fixture", private: true, type: "module" }, null, 2) + "\n");
  fs.writeFileSync(path.join(repo, "src", "math.js"), "export function add(a, b) { return a + b; }\n");
  fs.writeFileSync(path.join(repo, "test", "e41-runtime.test.js"), [
    'import test from "node:test";', 'import assert from "node:assert/strict";', 'import { add, multiply, subtract } from "../src/math.js";',
    'import { readFileSync } from "node:fs";', 'test("E41 final fixture", () => { assert.equal(add(2, 3), 5); assert.equal(multiply(6, 7), 42); assert.equal(subtract(9, 4), 5); assert.equal(readFileSync("src/banner.txt", "utf8"), "E41 integrated\\n"); });', "",
  ].join("\n"));
  run("git", ["add", "."], repo); run("git", ["commit", "-m", "baseline fixture"], repo); run("bd", ["--dolt-auto-commit", "on", "init", "--quiet"], repo);
  epicId = jsonFrom(run("bd", ["--dolt-auto-commit", "on", "-C", repo, "create", "E41 PRD Runtime Smoke", "--type", "epic", "--json"], repo).stdout).id;
  const workflow = { reqId: "e41-runtime-checked-prd", name: "E41 checked approved PRD runtime smoke", repo, mode: "plan", createdAt: new Date().toISOString(), epicId, subtaskIds: [], verifyCommand: "node --test test/e41-runtime.test.js" };
  ensureRequirementDirs(workflow);
  const prdPath = reqPath(workflow, "prd.md");
  fs.writeFileSync(prdPath, ["# E41 checked approved PRD", "", "Approval status: checked-approved", "", "## Acceptance", "- Task 01 implements multiply and adds exact E41 banner bytes.", "- Task 02 depends on Task 01 and implements subtract while preserving multiply.", "- Final verification passes `node --test test/e41-runtime.test.js` with both tasks reviewed.", "- No task may modify .workflow, .beads, or .pi-subagents.", "", "Task 01: implement multiply(a, b), add src/banner.txt containing exactly `E41 integrated` plus one newline, and update only focused tests.", "Task 02 depends on Task 01: implement subtract(a, b) while preserving add, multiply, banner, and the final explicit test.", ""].join("\n"));
  saveState(workflow);
  const planningBaseline = run("git", ["rev-parse", "HEAD"], repo).stdout.trim();
  run("git", ["add", ".workflow"], repo); run("git", ["commit", "-m", "E41 planning fixture"], repo);
  const mainBefore = run("git", ["rev-parse", "HEAD"], repo).stdout.trim();
  assert.equal(mainBefore !== planningBaseline, true);
  assert.deepEqual(bd.children(repo, epicId).filter((issue) => issue.issue_type === "task"), [], "build begins before task materialization");
  const ctx = { cwd: repo, ui: { notify() {} } };
  const built = await cmdPaneBuild(ctx, epicId);
  assert.equal(built.length, 1); assert.equal(built[0].ok, true, built[0].error);
  assert.deepEqual(built[0].readyTaskIds, []);
  worktreePath = built[0].worktreePath; branch = built[0].branch; worktreeBase = path.dirname(path.dirname(worktreePath));
  const builtAuto = readAutopilotState(resolveAutopilotContext(repo, epicId)); assert.equal(builtAuto?.phase, "planning-awaiting-split");
  const api = await loadProjectPanesApi(); const binding = api.readProjectPaneBinding(worktreePath); assert.ok(binding); paneId = binding.paneId;
  const expectedPaneCommand = `${process.platform === "win32" ? "& " : ""}${shellQuote(isolatedPi.wrapper)}`;
  assert.equal(binding.command, expectedPaneCommand, "project pane must launch the exact isolated wrapper");
  assert.notEqual(binding.command, shellQuote(globalPi), "project pane must not launch the global Pi directly");
  assert.doesNotMatch(binding.command, /workflow-agent-e17-visible-panes|(?:^|[\\/])\\.pi(?:[\\/]home)?(?:$|[\\/])/);
  const wrapperStat = fs.lstatSync(isolatedPi.wrapper); assert.equal(wrapperStat.isFile(), true); assert.equal(wrapperStat.isSymbolicLink(), false); assert.equal(wrapperStat.mode & 0o777, 0o700);
  const wrapperReceipt = exactFile(isolatedPi.wrapper);
  const trustPrompt = await waitFor(paneId, repo, hasTrustProjectFolderPrompt, "Trust prompt", 30_000);
  const trustBefore = (await api.getProjectPaneStatus({ cwd: worktreePath })).data;
  assert.equal(trustBefore.trust, "human-verification-required"); acceptTrust(paneId, repo); await new Promise((resolve) => setTimeout(resolve, 1500));
  await sendPaneWorkflowCommand(paneId, "/wf verify node --test test/e41-runtime.test.js", repo); commandsSent.push("/wf verify node --test test/e41-runtime.test.js"); await waitFor(paneId, repo, /pane verify command saved:node --test test\/e41-runtime\.test\.js/, "strict verify save", 30_000);
  await sendPaneWorkflowCommand(paneId, "/wf split", repo); commandsSent.push("/wf split"); await waitFor(paneId, repo, /prepared-awaiting-go|split\/prepare\/binding complete/, "production split", 1_800_000, /(?:Warning:\s*)?✗ \/wf split:/);
  const afterSplit = bd.children(repo, epicId).filter((issue) => issue.issue_type === "task"); assert.equal(afterSplit.length, 2, "split must create exactly two real tasks");
  const edges = bd.dependencyEdges(repo, afterSplit.map((issue) => issue.id)).filter((edge) => edge.dependency_type === "blocks"); assert.equal(edges.length, 1, "split must create one dependency edge");
  const context = resolveCurrentEpicPane(worktreePath); const auto = resolveAutopilotContext(repo, epicId); const splitState = readAutopilotState(auto); assert.equal(splitState?.phase, "prepared-awaiting-go");
  await sendPaneWorkflowCommand(paneId, "/wf go", repo); commandsSent.push("/wf go");
  const deadline = Date.now() + 3_600_000; let state;
  while (Date.now() < deadline) { state = readAutopilotState(auto); if (state?.phase === "complete-awaiting-close") break; if (state?.phase === "awaiting-human") throw new Error(`E41 autopilot requires human attention: ${state.attention?.category}:${state.attention?.reason}`); await new Promise((resolve) => setTimeout(resolve, 1000)); }
  assert.equal(state?.phase, "complete-awaiting-close", `E41 did not complete: ${JSON.stringify(state)}`);
  const status = await cmdPaneStatus(ctx, epicId); assert.equal(status[0]?.ok, true, status[0]?.error); assert.equal(status[0]?.deliveryClosedTaskCount, 2); assert.equal(status[0]?.deliveryTotalTaskCount, 2);
  const paneStatus = await api.getProjectPaneStatus({ cwd: worktreePath }); assert.equal(paneStatus.ok, true); assert.equal(paneStatus.data.state, "open", "pane must remain open before explicit cleanup");
  const mainAfter = run("git", ["rev-parse", "HEAD"], repo).stdout.trim(); assert.equal(mainAfter, mainBefore); assert.equal(cleanTree(repo), ""); assert.equal(cleanTree(worktreePath), "");
  const stateFile = exactFile(auto.statePath); const prdFile = exactFile(prdPath); runtimeRoot = context.runsRoot;
  const delivery = state.deliveryManifestPath ? readDeliveryManifestSnapshot(state.deliveryManifestPath) : undefined;
  const bindingReceipt = state.deliveryBindingPath ? readDeliveryBinding(state.deliveryBindingPath) : undefined;
  receipt = { ok: true, versions: { pi: process.env.WF_PI_RUNTIME_VERSION, herdr: run("herdr", ["--version"], repo).stdout.trim(), piSubagentsCommit: PINNED_PI_SUBAGENTS_COMMIT, projectPanesApi: api.PROJECT_PANES_API_VERSION }, sourceProvenance: { sourceRoot, workflowPackage: sourceRoot, isolatedAgentHome: isolatedPi.agentHome, piSubagentsRoot: isolatedPi.piSubagentsRoot, snapshotCommit: PINNED_PI_SUBAGENTS_COMMIT, snapshotLockSha256: isolatedPi.snapshot.committedLockSha256, snapshotTrackedHashes: isolatedPi.snapshot.trackedHashes, snapshotExcludesMutableCheckout: true, snapshotExcludesSourceNodeModules: true, settingsPackages: isolatedPi.settings.packages, startupPackageList: startupProvenance, staleGlobalRejected: true, paneBindingCommand: binding.command, wrapper: { path: wrapperReceipt.path, sha256: wrapperReceipt.sha256, bytes: wrapperReceipt.bytes, mode: "0700", exactPiBinary: globalPi, exports: ["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "WF_PI_SUBAGENTS_ROOT", "WF_PI_RUNTIME_VERSION", "PI_OFFLINE", "PI_SUBAGENT_PI_BINARY"] } }, epicId, paneId, branch, worktreePath, main: { before: mainBefore, after: mainAfter, unchanged: true }, planning: { state: stateFile, prd: prdFile, phase: "planning-awaiting-split" }, trust: { promptObserved: true, before: trustBefore.trust, extensionInferred: false }, verify: { command: "node --test test/e41-runtime.test.js" }, split: { taskIds: afterSplit.map((issue) => issue.id), dependencyCount: edges.length }, delivery: { manifest: delivery?.sha256, binding: bindingReceipt?.sha256, closed: 2 }, commandsSent, goCount: 1, nextCount: 0, reviewCount: 0, continueCount: 0, completion: { phase: state.phase, paneOpenBeforeCleanup: true, finalEvidence: state.finalEvidence }, cleanup: { automaticClose: false, merge: false, push: false, release: false } };
  const closed = await cmdPaneClose({ cwd: repo, ui: { notify() {} } }, epicId); assert.equal(closed[0]?.ok, true, closed[0]?.error); cleanup.pane = true;
} catch (error) { if (paneId && fs.existsSync(repo)) console.error(`--- E41 pane output ---\n${paneText(paneId, repo, "1400")}\n--- end E41 pane output ---`); throw error; }
finally {
  if (!cleanup.pane && paneId) cleanup.pane = await closePaneAndVerify(worktreePath, paneId, repo);
  if (worktreePath && fs.existsSync(repo)) { if (fs.existsSync(worktreePath) || worktreeRecord(repo, worktreePath)) run("git", ["worktree", "remove", "--force", worktreePath], repo, true); cleanup.worktree = !fs.existsSync(worktreePath) && !worktreeRecord(repo, worktreePath); } else cleanup.worktree = true;
  if (branch && fs.existsSync(repo)) { run("git", ["branch", "-D", branch], repo, true); cleanup.branch = run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repo, true).status !== 0; } else cleanup.branch = true;
  if (runtimeRoot) { fs.rmSync(runtimeRoot, { recursive: true, force: true }); cleanup.runtime = !fs.existsSync(runtimeRoot); } else cleanup.runtime = true;
  if (worktreeBase) { fs.rmSync(worktreeBase, { recursive: true, force: true }); cleanup.worktreeBase = !fs.existsSync(worktreeBase); } else cleanup.worktreeBase = true;
  fs.rmSync(root, { recursive: true, force: true }); cleanup.root = !fs.existsSync(root);
  if (oldPiBinary === undefined) delete process.env.PI_SUBAGENT_PI_BINARY; else process.env.PI_SUBAGENT_PI_BINARY = oldPiBinary;
  if (oldPiRuntime === undefined) delete process.env.WF_PI_RUNTIME_VERSION; else process.env.WF_PI_RUNTIME_VERSION = oldPiRuntime;
  if (oldPiAgentHome === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldPiAgentHome;
  if (oldPiSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR; else process.env.PI_CODING_AGENT_SESSION_DIR = oldPiSessionDir;
  if (oldPiSubagentsRoot === undefined) delete process.env.WF_PI_SUBAGENTS_ROOT; else process.env.WF_PI_SUBAGENTS_ROOT = oldPiSubagentsRoot;
  if (!Object.values(cleanup).every(Boolean)) { console.error(JSON.stringify({ cleanup })); process.exitCode = 1; }
}
if (receipt) { receipt.cleanup = cleanup; console.log(JSON.stringify(receipt, null, 2)); }
