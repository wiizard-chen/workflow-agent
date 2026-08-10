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

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-e17-provenance-"));
const agent = path.join(temp, "agent");
const home = path.join(temp, "home");
const sessions = path.join(temp, "sessions");
const globalPackage = path.join(agent, "git", "github.com", "wiizard-chen", "pi-subagents");
fs.mkdirSync(path.dirname(globalPackage), { recursive: true });
fs.mkdirSync(home);
fs.mkdirSync(sessions);
fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ packages: [SOURCE] }, null, 2));

const clone = spawnSync("git", ["clone", "--quiet", "--no-local", targetPackage, globalPackage], { encoding: "utf8" });
assert.equal(clone.status, 0, clone.stderr);
const checkout = spawnSync("git", ["-C", globalPackage, "checkout", "--quiet", PIN], { encoding: "utf8" });
assert.equal(checkout.status, 0, checkout.stderr);

const diagnostic = path.join(temp, "diagnostic.ts");
fs.writeFileSync(diagnostic, [
  "export default function diagnostic(pi: any) {",
  "  pi.on('session_start', async (_event: any, ctx: any) => {",
  "    const subagents = pi.getAllTools().filter((tool: any) => tool.name === 'subagent').map((tool: any) => tool.sourceInfo);",
  "    ctx.ui.notify(`WF_E17_PROVENANCE=${JSON.stringify({ subagents, apiRoot: process.env.WF_PI_SUBAGENTS_ROOT })}`, 'info');",
  "  });",
  "}",
].join("\n"));

const pi = path.join(path.dirname(process.execPath), process.platform === "win32" ? "pi.exe" : "pi");
const env = {
  ...process.env,
  HOME: home,
  PI_CODING_AGENT_DIR: agent,
  PI_CODING_AGENT_SESSION_DIR: sessions,
  WF_AGENT_HOME: root,
  WF_PI_EXECUTABLE: pi,
  PI_OFFLINE: "1",
};
delete env.PI_SUBAGENT_EXTRA_AGENT_DIRS;
delete env.PI_SUBAGENT_PARENT_SESSION;

try {
  const result = await new Promise((resolve, reject) => {
    const child = spawn(path.join(root, "scripts", "wfpi"), ["--approve", "--mode", "rpc", "--no-session", "--session-dir", sessions, "-e", diagnostic], {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`provenance diagnostic timed out\n${stdout}\n${stderr}`)); }, 30_000);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`wfpi provenance diagnostic exited ${code}\n${stdout}\n${stderr}`));
      else resolve({ stdout, stderr });
    });
    child.stdin.end(`${JSON.stringify({ id: "commands", type: "get_commands" })}\n`);
  });

  const messages = result.stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  const extensionError = messages.find((message) => message.type === "extension_error");
  assert.equal(extensionError, undefined, JSON.stringify(extensionError));
  const marker = messages.find((message) => message.type === "extension_ui_request" && String(message.message || "").startsWith("WF_E17_PROVENANCE="));
  assert.ok(marker, "missing provenance marker");
  const provenance = JSON.parse(marker.message.slice("WF_E17_PROVENANCE=".length));
  assert.equal(provenance.subagents.length, 1, `expected one subagent tool, got ${JSON.stringify(provenance.subagents)}`);
  assert.equal(fs.realpathSync(provenance.subagents[0].path), fs.realpathSync(path.join(targetPackage, "index.ts")));
  assert.equal(provenance.subagents[0].source, SOURCE);
  assert.equal(fs.realpathSync(provenance.apiRoot), fs.realpathSync(targetPackage));
  console.log(JSON.stringify({
    ok: true,
    source: SOURCE,
    toolPath: provenance.subagents[0].path,
    apiRoot: provenance.apiRoot,
    globalCheckout: globalPackage,
    targetCheckout: targetPackage,
    deduplicatedToolCount: provenance.subagents.length,
  }, null, 2));
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
