import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = fs.readFileSync(new URL("../scripts/e40-runtime-smoke.mjs", import.meta.url), "utf8");
const ast = ts.createSourceFile("e40-runtime-smoke.mjs", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

function walk(visitor) {
  const visit = (node) => {
    visitor(node);
    node.forEachChild(visit);
  };
  visit(ast);
}

function callName(expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return `${callName(expression.expression)}.${expression.name.text}`;
  return undefined;
}

function callsNamed(name) {
  const found = [];
  walk((node) => {
    if (ts.isCallExpression(node) && callName(node.expression) === name) found.push(node);
  });
  return found;
}

function computedCallName(expression) {
  if (ts.isElementAccessExpression(expression)) {
    const property = literalText(expression.argumentExpression);
    const base = callName(expression.expression);
    return property && base ? `${base}.${property}` : undefined;
  }
  return callName(expression);
}

function callsMemberNamed(name) {
  const found = [];
  walk((node) => {
    if (ts.isCallExpression(node) && computedCallName(node.expression) === name) found.push(node);
  });
  return found;
}

function literalText(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return undefined;
}

function staticStrings(node) {
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(staticStrings);
  const text = literalText(node);
  return text === undefined ? [] : [text];
}

function actualNames() {
  const names = new Set();
  walk((node) => {
    if (ts.isIdentifier(node)) names.add(node.text);
    if (ts.isPropertyAccessExpression(node)) names.add(node.name.text);
    if (ts.isElementAccessExpression(node)) {
      const text = literalText(node.argumentExpression);
      if (text) names.add(text);
    }
  });
  return names;
}

function sentTemplateContains(text) {
  let found = false;
  walk((node) => {
    if (ts.isNoSubstitutionTemplateLiteral(node) && node.text.includes(text)) found = true;
    if (ts.isTemplateExpression(node) && `${node.head.text}${node.templateSpans.map((span) => span.literal.text).join("")}`.includes(text)) found = true;
    if (ts.isStringLiteral(node) && node.text.includes(text)) found = true;
  });
  return found;
}

test("E40 runtime smoke calls production helpers and sends explicit workflow commands", () => {
  for (const helper of ["materializeProductionSplit", "prepareDelivery", "cmdPaneBuild", "cmdPaneStatus", "cmdPaneClose", "commitArtifacts"]) {
    assert.ok(callsNamed(helper).length > 0, `missing production helper call: ${helper}`);
  }
  assert.ok(callsNamed("sendPaneCommand").length >= 3, "pane commands must use the explicit sender");
  assert.equal(sentTemplateContains("/wf next"), true, "explicit /wf next command must be present");
  assert.equal(sentTemplateContains("/wf review"), true, "explicit /wf review command must be present");
  assert.ok(callsNamed("run").some((call) => staticStrings(call.arguments[0]).includes("npm") && staticStrings(call.arguments[1]).includes("test")), "smoke must execute npm test");
});

test("E40 runtime smoke creates only its epic directly", () => {
  assert.equal(callsMemberNamed("bd.create").length, 0, "task creation must not use direct or computed bd.create");
  const bdCreateRuns = callsNamed("run").filter((call) => staticStrings(call.arguments[0]).includes("bd") && staticStrings(call.arguments[1]).includes("create"));
  assert.equal(bdCreateRuns.some((call) => staticStrings(call.arguments[1]).includes("task") || staticStrings(call.arguments[1]).some((value) => value === "--type=task")), false, "task creation must remain production materializer-owned");
  assert.equal(bdCreateRuns.some((call) => staticStrings(call.arguments[1]).includes("E40 PRD Runtime Smoke") && staticStrings(call.arguments[1]).includes("epic")), true, "the only direct issue creation must be the epic");
});

test("E40 runtime smoke has no private APIs or automation fanout", () => {
  const names = actualNames();
  for (const forbidden of ["workflowScript", "fanout", "openProjectPane", "spawnSubagent"]) {
    assert.equal(names.has(forbidden), false, `forbidden private/automation API: ${forbidden}`);
  }
  walk((node) => {
    if (!ts.isObjectLiteralExpression(node)) return;
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) continue;
      if (property.name.text === "worktree" && property.initializer.kind === ts.SyntaxKind.TrueKeyword) {
        assert.fail("private worktree:true fanout option is forbidden");
      }
    }
  });
  walk((node) => {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) return;
    assert.equal(/(?:^|\/)private(?:\/|\.)|(?:^|\/)internal(?:\/|\.)/.test(node.moduleSpecifier.text), false, `private module import: ${node.moduleSpecifier.text}`);
  });
  const gitCommandRuns = callsNamed("run").filter((call) => staticStrings(call.arguments[0]).includes("git"));
  for (const call of gitCommandRuns) {
    const args = staticStrings(call.arguments[1]);
    assert.equal(args.includes("merge"), false, "smoke must not run git merge");
    assert.equal(args.includes("push"), false, "smoke must not run git push");
  }
});
