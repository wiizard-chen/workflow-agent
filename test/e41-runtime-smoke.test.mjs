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
  assert.match(source, /function run\(command, args, cwd, allowFailure = false/);
  assert.match(source, /function acceptTrust\(paneId, repo\)/);
  assert.match(source, /human-verification-required/);
  assert.match(source, /extensionInferred: false/);
});

test("E41 smoke binds every pane Pi launch to an isolated source-provenance home", () => {
  assert.equal(source.includes("sourceCheckout"), true);
  assert.equal(source.includes("materializeExactPiSubagentsSnapshot"), true);
  assert.match(source, /git.*archive/);
  assert.match(source, /git.*ls-tree/);
  assert.match(source, /git.*cat-file|gitBlob/);
  assert.match(source, /git.*hash-object/);
  assert.doesNotMatch(source, /\["-C", sourceCheckout, "hash-object", "--", relative\]/);
  assert.doesNotMatch(source, /hash-object[\s\S]{0,160}sourceCheckout[\s\S]{0,160}relative/);
  assert.match(source, /installExactPinnedDependencies/);
  assert.match(source, /npm_config_offline/);
  assert.match(source, /npm_config_ignore_scripts/);
  assert.match(source, /\["-C", piSubagentsRoot, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", sourceCheckout, PINNED_PI_SUBAGENTS_COMMIT\]/);
  assert.match(source, /\["-C", piSubagentsRoot, "update-ref", "--no-deref", "HEAD", PINNED_PI_SUBAGENTS_COMMIT\]/);
  assert.match(source, /\["-C", piSubagentsRoot, "read-tree", PINNED_PI_SUBAGENTS_COMMIT\]/);
  assert.match(source, /isolated pinned checkout must be clean/);
  assert.match(source, /isolated pinned checkout must own exact commit objects/);
  assert.match(source, /trackedHashes/);
  assert.match(source, /committedLockSha256/);
  assert.doesNotMatch(source, /fs\.readFileSync\(path\.join\(sourceCheckout, "package-lock\.json"\)/);
  assert.doesNotMatch(source, /fs\.cpSync\(sourceCheckout/);
  assert.doesNotMatch(source, /path\.join\(sourceCheckout, "node_modules"/);
  assert.doesNotMatch(source, /fs\.cpSync\(sourceCheckout, piSubagentsRoot/);
  assert.match(source, /packages: \[sourceRoot, `git:github\.com\/wiizard-chen\/pi-subagents@\$\{PINNED_PI_SUBAGENTS_COMMIT\}`\]/);
  assert.match(source, /workflow-agent-e17-visible-panes/);
  assert.match(source, /staleGlobalRejected: true/);
  assert.match(source, /PI_CODING_AGENT_SESSION_DIR/);
  assert.doesNotMatch(source, /--approve|approve: true/);
});

test("E41 smoke binds the visible project pane to the disposable isolated wrapper", () => {
  assert.match(source, /function shellQuote\(value\)/);
  assert.match(source, /const wrapper = path\.join\(root, "pi-wrapper"\)/);
  assert.match(source, /export PI_CODING_AGENT_DIR=/);
  assert.match(source, /export PI_CODING_AGENT_SESSION_DIR=/);
  assert.match(source, /export WF_PI_SUBAGENTS_ROOT=/);
  assert.match(source, /export PI_SUBAGENT_PI_BINARY=/);
  assert.match(source, /export PI_OFFLINE=1/);
  assert.match(source, /export WF_PI_RUNTIME_VERSION=/);
  assert.match(source, /exec .*globalPi/);
  assert.match(source, /fs\.chmodSync\(wrapper, 0o700\)/);
  assert.match(source, /assert\.equal\(binding\.command, expectedPaneCommand/);
  assert.match(source, /assert\.notEqual\(binding\.command, shellQuote\(globalPi\)/);
  assert.match(source, /paneBindingCommand: binding\.command/);
  assert.match(source, /sha256: wrapperReceipt\.sha256/);
  assert.match(source, /bytes: wrapperReceipt\.bytes/);
  assert.match(source, /mode: "0700"/);
  assert.doesNotMatch(source, /process\.env\.PI_SUBAGENT_PI_BINARY = globalPi/);
  assert.doesNotMatch(source, /--approve|approve: true/);
});
test("E41 smoke proves planning, prepared, completion, graph, evidence, and open-pane guards", () => {
  assert.equal(source.includes("const edges = bd.dependencyEdges(repo, afterSplit.map((issue) => issue.id));"), true);
  assert.doesNotMatch(source, /dependency_type === "blocks"/);
  for (const phrase of ["planning-awaiting-split", "prepared-awaiting-go", "complete-awaiting-close", "exactly two real tasks", "one dependency edge", "pane must remain open before explicit cleanup", "mainAfter, mainBefore", "finalEvidence", "cleanTree(worktreePath)"]) {
    assert.equal(source.includes(phrase), true, `missing runtime assertion: ${phrase}`);
  }
});

test("E41 smoke final gate stays inside the strict read-only module closure", () => {
  assert.match(source, /import \{ banner \} from "\.\.\/src\/banner\.js"/);
  assert.match(source, /src\/banner\.js exporting `banner`/);
  assert.doesNotMatch(source, /import \{ readFileSync \} from "node:fs"/);
  assert.doesNotMatch(source, /readFileSync\("src\/banner/);
});

test("E41 Trust detection proves the exact prompt across terminal wrapping", () => {
  assert.match(source, /function normalizeTerminalText\(value\)/);
  assert.match(source, /function hasTrustProjectFolderPrompt\(value\)/);
  assert.match(source, /hasTrustProjectFolderPrompt/);
  const wrapped = "\u001b[31mTrust project\n folder?\u001b[0m";
  const normalize = (value) => value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  const hasPrompt = (value) => /Trust project folder\?/.test(normalize(value));
  assert.equal(hasPrompt(wrapped), true);
  assert.equal(/Trust project folder\\?/.test("Trust another folder?"), false, "detection must prove the exact Trust UI");
});

test("E41 pane command submission is bounded and confirms the composer cleared", () => {
  assert.match(source, /async function sendPaneWorkflowCommand\(paneId, command, repo\)/);
  assert.match(source, /function paneComposerContainsExactCommand\(value, command\)/);
  assert.match(source, /function paneAgentStatus\(paneId, repo\)/);
  assert.match(source, /for \(let enterAttempt = 1; enterAttempt <= 2; enterAttempt \+= 1\)/);
  assert.match(source, /const deadline = Date\.now\(\) \+ 5_000/);
  assert.match(source, /pane command was not submitted after bounded Enter confirmation/);
  assert.match(source, /failurePattern\?\.test\(text\)/);
  assert.equal(source.includes('/(?:Warning:\\s*)?✗ \\/wf split:/'), true);
  assert.equal(calls.filter((node) => callee(node) === "sendPaneWorkflowCommand").every((node) => node.parent && ts.isAwaitExpression(node.parent)), true, "every workflow command submission must be awaited");
});

test("E41 cleanup always verifies public pane removal and only falls back to direct Herdr close", () => {
  const cleanupStart = source.indexOf("async function closePaneAndVerify");
  const finallyStart = source.indexOf("finally {");
  assert.ok(cleanupStart >= 0 && finallyStart > cleanupStart);
  const cleanupSource = source.slice(cleanupStart, finallyStart);
  assert.match(cleanupSource, /api\.closeProjectPane\(\{ cwd: root, requireIdle: false \}\)/);
  assert.match(cleanupSource, /herdrPresent/);
  assert.match(cleanupSource, /pane close/);
  assert.ok(cleanupSource.indexOf("closeProjectPane") < cleanupSource.indexOf('run("herdr", ["pane", "close"'), "public cleanup must precede direct Herdr fallback");
  assert.match(cleanupSource, /return herdrAbsent && after\?\.ok && after\.data\?\.state === "absent" && !binding/);
  assert.match(source, /if \(!cleanup\.pane && paneId\) cleanup\.pane = await closePaneAndVerify/);
  const finallySource = source.slice(finallyStart);
  assert.doesNotMatch(finallySource, /run\("herdr", \["pane", "close", paneId\].*\);\s*cleanup\.pane = true/s, "finally must not claim direct close success without verification");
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
