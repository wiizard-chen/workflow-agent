#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const PIN = "70a141cb32279659c2ea2682f6f0063b085cfa2d";
const SOURCE = `git:github.com/wiizard-chen/pi-subagents@${PIN}`;
const root = fs.realpathSync(path.resolve(process.argv[2] || process.cwd()));
const targetPackage = path.join(root, ".pi", "git", "github.com", "wiizard-chen", "pi-subagents");
const targetHead = spawnSync("git", ["-C", targetPackage, "rev-parse", "HEAD"], { encoding: "utf8" });
assert.equal(targetHead.status, 0, "repository-local exact checkout is missing; run scripts/setup.sh");
assert.equal(targetHead.stdout.trim(), PIN);

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-e31-provenance-")));
const agent = path.join(temp, "agent");
const home = path.join(temp, "home");
const sessions = path.join(temp, "sessions");
const project = path.join(temp, "project");
const globalPackage = path.join(agent, "git", "github.com", "wiizard-chen", "pi-subagents");
fs.mkdirSync(path.dirname(globalPackage), { recursive: true });
fs.mkdirSync(home);
fs.mkdirSync(sessions);
fs.mkdirSync(project);
const workflowSource = path.relative(agent, root);
fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ packages: [SOURCE, workflowSource] }, null, 2));

const clone = spawnSync("git", ["clone", "--quiet", "--no-local", targetPackage, globalPackage], { encoding: "utf8" });
assert.equal(clone.status, 0, clone.stderr);
const checkout = spawnSync("git", ["-C", globalPackage, "checkout", "--quiet", PIN], { encoding: "utf8" });
assert.equal(checkout.status, 0, checkout.stderr);
const install = spawnSync("npm", ["install", "--omit=dev", "--ignore-scripts"], { cwd: globalPackage, encoding: "utf8" });
assert.equal(install.status, 0, install.stderr);
spawnSync("git", ["-C", project, "init", "-b", "main"], { encoding: "utf8" });

const diagnostic = path.join(temp, "diagnostic.ts");
fs.writeFileSync(diagnostic, [
  "export default function diagnostic(pi: any) {",
  "  pi.on('session_start', async (_event: any, ctx: any) => {",
  "    const subagents = pi.getAllTools().filter((tool: any) => tool.name === 'subagent').map((tool: any) => tool.sourceInfo);",
  "    const workflows = pi.getCommands().filter((command: any) => command.name === 'wf').map((command: any) => command.sourceInfo);",
  "    ctx.ui.notify(`WF_E31_PROVENANCE=${JSON.stringify({ cwd: ctx.cwd, subagents, workflows, apiRoot: process.env.WF_PI_SUBAGENTS_ROOT })}`, 'info');",
  "  });",
  "}",
].join("\n"));

const pi = path.join(path.dirname(process.execPath), process.platform === "win32" ? "pi.exe" : "pi");
const baseEnv = {
  ...process.env,
  HOME: home,
  PI_CODING_AGENT_DIR: agent,
  PI_CODING_AGENT_SESSION_DIR: sessions,
  WF_AGENT_HOME: root,
  WF_PI_EXECUTABLE: pi,
  WF_PI_RUNTIME_VERSION: "0.84.1",
  PI_OFFLINE: "1",
};
for (const key of Object.keys(baseEnv)) {
  if (key.startsWith("PI_SUBAGENT_")) delete baseEnv[key];
}

async function diagnosticRun(label, executable, args, cwd, env) {
  const result = await new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`${label} timed out\n${stdout}\n${stderr}`)); }, 30_000);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`${label} exited ${code}\n${stdout}\n${stderr}`));
      else resolve({ stdout, stderr });
    });
    child.stdin.end(`${JSON.stringify({ id: label, type: "get_commands" })}\n`);
  });
  const messages = result.stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  const extensionError = messages.find((message) => message.type === "extension_error");
  assert.equal(extensionError, undefined, `${label}:${JSON.stringify(extensionError)}`);
  const marker = messages.find((message) => message.type === "extension_ui_request" && String(message.message || "").startsWith("WF_E31_PROVENANCE="));
  assert.ok(marker, `${label}:missing provenance marker`);
  const provenance = JSON.parse(marker.message.slice("WF_E31_PROVENANCE=".length));
  assert.equal(provenance.subagents.length, 1, `${label}:expected one subagent tool`);
  assert.equal(provenance.workflows.length, 1, `${label}:expected one /wf command`);
  assert.equal(fs.realpathSync(provenance.workflows[0].path), fs.realpathSync(path.join(root, "extensions", "workflow.ts")));
  assert.equal(provenance.subagents[0].source, SOURCE);
  return provenance;
}

try {
  // Source-root case: project and user settings both declare the same exact
  // subagents source. Pi must deduplicate and prefer the project checkout.
  const sourceSession = await diagnosticRun(
    "source-session",
    path.join(root, "scripts", "wfpi"),
    ["--approve", "--mode", "rpc", "--no-session", "--session-dir", sessions, "-e", diagnostic],
    root,
    baseEnv,
  );
  assert.equal(fs.realpathSync(sourceSession.subagents[0].path), fs.realpathSync(path.join(targetPackage, "index.ts")));
  assert.equal(fs.realpathSync(sourceSession.apiRoot), fs.realpathSync(targetPackage));

  // Runtime target main session: no project package source exists, so both
  // the loaded tool and workflow public API root must be the user checkout.
  const mainSession = await diagnosticRun(
    "main-session",
    path.join(root, "scripts", "wfpi"),
    ["--approve", "--mode", "rpc", "--no-session", "--session-dir", sessions, "-e", diagnostic],
    project,
    baseEnv,
  );
  assert.equal(fs.realpathSync(mainSession.subagents[0].path), fs.realpathSync(path.join(globalPackage, "index.ts")));
  assert.equal(fs.realpathSync(mainSession.apiRoot), fs.realpathSync(globalPackage));

  // Pane-equivalent Pi project session: project.open starts the same Pi binary
  // with inherited user packages/env after Trust. It must resolve the same one
  // /wf, one subagent, and API checkout as the main runtime target session.
  const paneSession = await diagnosticRun(
    "pane-session",
    pi,
    ["--approve", "--mode", "rpc", "--no-session", "--session-dir", sessions, "-e", diagnostic],
    project,
    { ...baseEnv, WF_PI_SUBAGENTS_ROOT: globalPackage },
  );
  assert.equal(fs.realpathSync(paneSession.subagents[0].path), fs.realpathSync(mainSession.subagents[0].path));
  assert.equal(fs.realpathSync(paneSession.apiRoot), fs.realpathSync(mainSession.apiRoot));

  console.log(JSON.stringify({
    ok: true,
    source: SOURCE,
    sourceSession: { toolPath: sourceSession.subagents[0].path, apiRoot: sourceSession.apiRoot },
    mainSession: { toolPath: mainSession.subagents[0].path, apiRoot: mainSession.apiRoot, workflowPath: mainSession.workflows[0].path },
    paneSession: { toolPath: paneSession.subagents[0].path, apiRoot: paneSession.apiRoot, workflowPath: paneSession.workflows[0].path },
    deduplicatedToolCount: 1,
    deduplicatedWorkflowCommandCount: 1,
  }, null, 2));
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
