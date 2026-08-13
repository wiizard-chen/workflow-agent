import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";

const file = "scripts/e41-runtime-smoke.mjs";
const source = fs.readFileSync(file, "utf8");
const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const calls = [];
function walk(node) { if (ts.isCallExpression(node)) calls.push(node); node.forEachChild(walk); }
walk(ast);
function text(node) { return node && ts.isStringLiteral(node) ? node.text : undefined; }
function callee(node) { if (ts.isIdentifier(node.expression)) return node.expression.text; if (ts.isPropertyAccessExpression(node.expression)) return `${callee({ expression: node.expression.expression })}.${node.expression.name.text}`; return undefined; }
function callsNamed(name) { return calls.filter((node) => callee(node) === name); }
function policyViolations(value) {
  const violations = [];
  if (/\b(?:workflowScript|fanout|autoNext|auto_next|daemon|background|detached|setInterval|cron|launchd|systemd|async\s*:\s*true)\b/.test(value)) violations.push("automation/background capability");
  if (/\b(?:materializeProductionSplit|prepareDelivery|openProjectPane)\b/.test(value)) violations.push("production/private bypass");
  if (/\b(?:git\s+(?:merge|push|reset|clean|rebase|stash)|herdr\s+pane\s+run)\b/.test(value)) violations.push("destructive or private command");
  if (/sendPaneWorkflowCommand\s*\([^,]+,\s*(?!["'])[^,\n)]+/.test(value) && !/function\s+sendPaneWorkflowCommand\s*\(/.test(value)) violations.push("dynamic pane command");
  if (/\b(?:trust|trusted|approval)\s*=/.test(value)) violations.push("trust inference");
  return violations;
}

test("E41 smoke uses production pane lifecycle and exact one-go command", () => {
  for (const helper of ["cmdPaneBuild", "cmdPaneStatus", "cmdPaneClose", "cmdPaneSplit", "cmdWfGo"]) {
    assert.match(source, new RegExp(`\\b${helper}\\b`), `missing production helper: ${helper}`);
  }
  assert.equal(calls.filter((node) => callee(node) === "sendPaneWorkflowCommand").length, 3, "only verify, split, and go may be typed into the pane");
  assert.match(source, /commandsSent\.push\("\/wf verify node --test test\/e41-runtime\.test\.js"\)/);
  assert.match(source, /commandsSent\.push\("\/wf split"\)/);
  assert.match(source, /commandsSent\.push\("\/wf go"\)/);
  assert.doesNotMatch(source, /\/wf (?:next|review|continue|pause|stop|retry|resume)\b/);
  assert.match(source, /goCount: 1/);
  assert.match(source, /nextCount: 0/);
  assert.match(source, /reviewCount: 0/);
  assert.match(source, /continueCount: 0/);
});

test("E41 smoke is fail-closed against bypasses and unsafe automation", () => {
  const violations = policyViolations(source);
  assert.deepEqual(violations, [], `E41 static source policy violations: ${violations.join(", ")}`);
  for (const helper of ["materializeProductionSplit", "prepareDelivery"]) assert.equal(source.includes(helper), false, `forbidden bypass: ${helper}`);
  assert.equal(callsNamed("spawn").length, 0, "only checked spawnSync run funnel is allowed");
  assert.equal(callsNamed("spawnSync").length, 1, "process execution must flow through run");
  assert.match(source, /function run\(command, args, cwd, allowFailure = false\)/);
  assert.match(source, /function acceptTrust\(paneId, repo\)/);
  assert.match(source, /human-verification-required/);
  assert.match(source, /extensionInferred: false/);
});

test("E41 smoke proves planning, prepared, completion, graph, evidence, and open-pane guards", () => {
  for (const phrase of ["planning-awaiting-split", "prepared-awaiting-go", "complete-awaiting-close", "exactly two real tasks", "one dependency edge", "pane must remain open before explicit cleanup", "mainAfter, mainBefore", "finalEvidence", "cleanTree(worktreePath)"]) {
    assert.match(source, new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `missing runtime assertion: ${phrase}`);
  }
});

test("E41 package and docs expose the explicit direct test gate", () => {
  const packageJson = JSON.parse(fs.readFileSync("package.json", "utf8"));
  assert.equal(packageJson.scripts["test:e41-static"], "node --test test/e41-runtime-smoke.test.mjs");
  assert.equal(packageJson.scripts["smoke:e41-runtime"], "node --experimental-strip-types scripts/e41-runtime-smoke.mjs");
  assert.match(fs.readFileSync("README.md", "utf8"), /E17 \+ E31 \+ E40 \+ E41/);
  assert.match(fs.readFileSync("README.md", "utf8"), /node --test <explicit test>/);
  assert.match(fs.readFileSync("docs/v2/E40_LOCAL_PRD_E2E_RECEIPT.md", "utf8"), /manual recovery\/debug/);
  assert.ok(fs.existsSync("docs/v2/E41_SUPERVISED_AUTOPILOT_RECEIPT.md"));
});
