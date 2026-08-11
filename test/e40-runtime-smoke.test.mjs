import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { assertRunDidNotFail, isTerminalRunError, waitUntil } from "../scripts/runtime-run-state.mjs";
import { copyFixtureToProbe, withTemporaryProbe } from "../scripts/runtime-probe-fixture.mjs";

const source = fs.readFileSync(new URL("../scripts/e40-runtime-smoke.mjs", import.meta.url), "utf8");

function parse(text) {
  return ts.createSourceFile("fixture.mjs", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
}

function walk(ast, visitor) {
  const visit = (node) => {
    visitor(node);
    node.forEachChild(visit);
  };
  visit(ast);
}

/** Only syntax whose value can be proven without executing code is accepted. */
function constantString(node) {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return constantString(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = constantString(node.left);
    const right = constantString(node.right);
    return left === undefined || right === undefined ? undefined : left + right;
  }
  if (ts.isTemplateExpression(node)) {
    let result = node.head.text;
    for (const span of node.templateSpans) {
      const expression = constantString(span.expression);
      if (expression === undefined) return undefined;
      result += expression + span.literal.text;
    }
    return result;
  }
  return undefined;
}

function callName(expression) {
  if (ts.isParenthesizedExpression(expression)) return callName(expression.expression);
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return `${callName(expression.expression)}.${expression.name.text}`;
  return undefined;
}

function propertyNameText(name) {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) return constantString(name.expression);
  return undefined;
}

function staticMemberName(expression, aliases) {
  if (ts.isParenthesizedExpression(expression)) return staticMemberName(expression.expression, aliases);
  if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.CommaToken) return staticMemberName(expression.right, aliases);
  if (ts.isIdentifier(expression)) return aliases.get(expression.text) ?? expression.text;
  if (ts.isPropertyAccessExpression(expression)) {
    const base = staticMemberName(expression.expression, aliases);
    return base ? `${base}.${expression.name.text}` : undefined;
  }
  if (ts.isElementAccessExpression(expression)) {
    const property = constantString(expression.argumentExpression);
    const base = staticMemberName(expression.expression, aliases);
    return property !== undefined && base ? `${base}.${property}` : undefined;
  }
  return undefined;
}

function collectAliases(ast) {
  const roots = new Set(["run", "spawnSync", "sendPaneCommand", "bd", "api", "privateApi", "projectPanes"]);
  const aliases = new Map([...roots].map((name) => [name, name]));
  const isTracked = (target) => target && roots.has(target.split(".")[0]);
  let changed = true;
  while (changed) {
    changed = false;
    walk(ast, (node) => {
      if (!ts.isVariableDeclaration(node) || !node.initializer) return;
      const target = staticMemberName(node.initializer, aliases);
      if (!isTracked(target)) return;
      if (ts.isIdentifier(node.name) && !aliases.has(node.name.text)) {
        aliases.set(node.name.text, target);
        changed = true;
        return;
      }
      if (!ts.isObjectBindingPattern(node.name)) return;
      for (const element of node.name.elements) {
        if (element.dotDotDotToken || !ts.isIdentifier(element.name)) continue;
        const property = propertyNameText(element.propertyName ?? element.name);
        if (property === undefined || aliases.has(element.name.text)) continue;
        aliases.set(element.name.text, `${target}.${property}`);
        changed = true;
      }
    });
  }
  return aliases;
}

function callsNamed(ast, name) {
  const aliases = collectAliases(ast);
  const found = [];
  walk(ast, (node) => {
    if (ts.isCallExpression(node) && staticMemberName(node.expression, aliases) === name) found.push(node);
  });
  return found;
}

function callsMemberNamed(ast, name) {
  return callsNamed(ast, name);
}

function arrayValues(node) {
  if (!ts.isArrayLiteralExpression(node)) return undefined;
  const values = [];
  for (const element of node.elements) {
    if (ts.isSpreadElement(element)) return undefined;
    values.push(constantString(element));
  }
  return values;
}

function inspectableStringArray(node) {
  const values = arrayValues(node);
  return values?.every((value) => value !== undefined) ? values : undefined;
}

function sensitiveRoot(expression, aliases) {
  let current = expression;
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) current = current.expression;
  if (!ts.isIdentifier(current)) return undefined;
  return (aliases.get(current.text) ?? current.text).split(".")[0];
}

function insideNamedFunction(node, name) {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isFunctionDeclaration(current) && current.name?.text === name) return true;
  }
  return false;
}

const bdGlobalFlagsWithValue = new Set(["-C", "--cwd", "--db", "--database", "--dolt-auto-commit"]);
const gitGlobalFlagsWithValue = new Set(["-C", "-c", "--git-dir", "--work-tree", "--exec-path", "--config-env", "--namespace"]);

function parseGitArgs(values) {
  if (!values) return { subcommand: undefined };
  let index = 0;
  while (index < values.length) {
    const value = values[index];
    if (value === undefined) return { subcommand: undefined };
    if (value === "--") return { subcommand: values[index + 1] };
    if (!value.startsWith("-")) return { subcommand: value };
    if (value.includes("=")) {
      index += 1;
      continue;
    }
    index += gitGlobalFlagsWithValue.has(value) ? 2 : 1;
  }
  return { subcommand: undefined };
}

function parseBdArgs(values) {
  if (!values) return { subcommand: undefined, typeValue: undefined, hasType: false };
  let index = 0;
  while (index < values.length) {
    const value = values[index];
    if (value === undefined) return { subcommand: undefined, typeValue: undefined, hasType: false };
    if (value === "--") {
      index += 1;
      break;
    }
    if (!value.startsWith("-")) break;
    if (value.includes("=")) {
      index += 1;
      continue;
    }
    index += bdGlobalFlagsWithValue.has(value) ? 2 : 1;
  }
  const subcommand = values[index];
  let typeValue;
  let hasType = false;
  for (let cursor = index + 1; cursor < values.length; cursor += 1) {
    const value = values[cursor];
    if (value === "--type") {
      hasType = true;
      typeValue = values[cursor + 1];
    } else if (value?.startsWith("--type=")) {
      hasType = true;
      typeValue = value.slice("--type=".length);
    }
  }
  return { subcommand, typeValue, hasType };
}

function dynamicOptionPrefix(node, prefix) {
  if (!node) return false;
  if (ts.isTemplateExpression(node)) return node.head.text.startsWith(prefix) && node.templateSpans.some((span) => constantString(span.expression) === undefined);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = constantString(node.left);
    return left?.startsWith(prefix) === true && constantString(node) === undefined;
  }
  return false;
}

function hasDynamicOption(node, prefix) {
  if (!ts.isArrayLiteralExpression(node)) return false;
  return node.elements.some((element) => dynamicOptionPrefix(element, prefix));
}

function wfCommandKind(node) {
  if (constantString(node) === "/wf verify npm test") return "verify";
  if (!ts.isTemplateExpression(node) || node.templateSpans.length !== 1 || node.templateSpans[0].literal.text !== "") return undefined;
  const expression = node.templateSpans[0].expression;
  if (node.head.text === "/wf next " && ts.isIdentifier(expression) && expression.text === "taskId") return "next";
  if (node.head.text === "/wf review "
    && ts.isElementAccessExpression(expression)
    && ts.isIdentifier(expression.expression)
    && expression.expression.text === "taskIds"
    && ts.isNumericLiteral(expression.argumentExpression)
    && ["0", "1"].includes(expression.argumentExpression.text)) return "review";
  return undefined;
}

function isAllowedDynamicPiVersionCall(node) {
  const cwd = node.arguments[2];
  return node.arguments.length === 3
    && ts.isIdentifier(node.arguments[0])
    && node.arguments[0].text === "globalPi"
    && JSON.stringify(inspectableStringArray(node.arguments[1])) === JSON.stringify(["--version"])
    && ts.isCallExpression(cwd)
    && callName(cwd.expression) === "process.cwd"
    && cwd.arguments.length === 0;
}

function isExactPaneCommandForward(node) {
  const args = node.arguments[1];
  if (node.arguments.length !== 3
    || constantString(node.arguments[0]) !== "herdr"
    || !ts.isIdentifier(node.arguments[2]) || node.arguments[2].text !== "repo"
    || !ts.isArrayLiteralExpression(args) || args.elements.length !== 4) return false;
  return constantString(args.elements[0]) === "pane"
    && constantString(args.elements[1]) === "send-text"
    && ts.isIdentifier(args.elements[2]) && args.elements[2].text === "paneId"
    && ts.isIdentifier(args.elements[3]) && args.elements[3].text === "command";
}

function isExactPaneEnter(node) {
  const args = node.arguments[1];
  if (node.arguments.length !== 3
    || constantString(node.arguments[0]) !== "herdr"
    || !ts.isIdentifier(node.arguments[2]) || node.arguments[2].text !== "repo"
    || !ts.isArrayLiteralExpression(args) || args.elements.length !== 4) return false;
  return constantString(args.elements[0]) === "pane"
    && constantString(args.elements[1]) === "send-keys"
    && ts.isIdentifier(args.elements[2]) && args.elements[2].text === "paneId"
    && constantString(args.elements[3]) === "enter";
}

function isExactPaneSender(node) {
  if (!ts.isFunctionDeclaration(node) || node.name?.text !== "sendPaneCommand") return true;
  if (node.parameters.length !== 3
    || node.parameters.some((parameter) => !ts.isIdentifier(parameter.name) || parameter.initializer || parameter.dotDotDotToken || parameter.questionToken)
    || node.parameters.map((parameter) => parameter.name.text).join(",") !== "paneId,command,repo") return false;
  const statements = node.body?.statements ?? [];
  if (statements.length !== 2 || !statements.every(ts.isExpressionStatement)) return false;
  const calls = statements.map((statement) => statement.expression).filter(ts.isCallExpression);
  return calls.length === 2
    && callName(calls[0].expression) === "run" && isExactPaneCommandForward(calls[0])
    && callName(calls[1].expression) === "run" && isExactPaneEnter(calls[1]);
}

function childProcessModule(node) {
  const value = constantString(node);
  return value === "node:child_process" || value === "child_process";
}

const assignmentOperators = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

function hasUninspectableGitConfiguration(node, values) {
  if (!ts.isArrayLiteralExpression(node)) return true;
  for (let index = 0; index < node.elements.length; index += 1) {
    const value = constantString(node.elements[index]);
    if ((value === "-c" || value === "--config-env") && constantString(node.elements[index + 1]) === undefined) return true;
    if (dynamicOptionPrefix(node.elements[index], "-c") || dynamicOptionPrefix(node.elements[index], "--config-env")) return true;
  }
  const parsed = parseGitArgs(values);
  if (parsed.subcommand !== "config") return false;
  const configIndex = values?.indexOf("config") ?? -1;
  return configIndex < 0 || values?.[configIndex + 1] === undefined;
}

function hasGitAliasConfiguration(values) {
  if (!values) return false;
  for (let index = 0; index < values.length; index += 1) {
    const normalized = values[index]?.toLowerCase();
    if (normalized === "-c" && values[index + 1]?.toLowerCase().startsWith("alias.")) return true;
    if (normalized === "--config-env" && values[index + 1]?.toLowerCase().startsWith("alias.")) return true;
    if (normalized?.startsWith("-calias.") || normalized?.startsWith("--config-env=alias.")) return true;
  }
  const parsed = parseGitArgs(values);
  if (parsed.subcommand !== "config") return false;
  const configIndex = values.indexOf("config");
  return values.slice(configIndex + 1).some((value) => value?.toLowerCase().startsWith("alias."));
}

function sourcePolicyViolations(text) {
  const ast = parse(text);
  const violations = guardViolations(text);
  const senders = [];
  walk(ast, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "sendPaneCommand") senders.push(node);
  });
  if (senders.length !== 1) violations.push("pane sender declaration count is not exact");
  else if (!isExactPaneSender(senders[0])) violations.push("pane sender implementation is not exact");
  return violations;
}

function guardViolations(text) {
  const ast = parse(text);
  const aliases = collectAliases(ast);
  const violations = [];
  walk(ast, (node) => {
    if (!isExactPaneSender(node)) violations.push("pane sender implementation is not exact");
    if (ts.isImportDeclaration(node) && childProcessModule(node.moduleSpecifier)) {
      const bindings = node.importClause?.namedBindings;
      const valid = bindings && ts.isNamedImports(bindings)
        && bindings.elements.length === 1
        && (bindings.elements[0].propertyName?.text ?? bindings.elements[0].name.text) === "spawnSync"
        && bindings.elements[0].name.text === "spawnSync";
      if (!valid) violations.push("child_process import is not inspectable");
    }
    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) {
          violations.push("object spread is not inspectable");
          continue;
        }
        const name = propertyNameText(property.name);
        if (ts.isComputedPropertyName(property.name) && name === undefined) {
          violations.push("dynamic object property is not inspectable");
          continue;
        }
        if (["workflowScript", "fanout"].includes(name)) violations.push("forbidden automation option");
        if (name === "worktree") {
          const explicitFalse = ts.isPropertyAssignment(property) && property.initializer.kind === ts.SyntaxKind.FalseKeyword;
          if (!explicitFalse) violations.push("forbidden worktree option");
        }
      }
    }
    if (ts.isBinaryExpression(node) && assignmentOperators.has(node.operatorToken.kind)) {
      let target = node.left;
      while (ts.isParenthesizedExpression(target)) target = target.expression;
      const assigned = staticMemberName(node.right, aliases);
      const safeApiHandoff = ts.isIdentifier(target) && target.text === "paneApi"
        && ts.isIdentifier(node.right) && node.right.text === "api"
        && insideNamedFunction(node, "closePaneAndVerify");
      if (!safeApiHandoff && assigned && ["run", "spawnSync", "sendPaneCommand", "bd", "api", "privateApi", "projectPanes"].includes(assigned.split(".")[0])) {
        violations.push("sensitive alias assignment");
      }
      if (ts.isElementAccessExpression(target)) {
        const property = constantString(target.argumentExpression);
        const safeRecordMap = ts.isIdentifier(target.expression) && target.expression.text === "values" && insideNamedFunction(node, "worktreeRecord");
        const safeFalseAssignment = node.operatorToken.kind === ts.SyntaxKind.EqualsToken && node.right.kind === ts.SyntaxKind.FalseKeyword;
        if (property === undefined && !safeRecordMap) violations.push("dynamic option assignment is not inspectable");
        else if (["workflowScript", "fanout"].includes(property)) violations.push("forbidden automation option assignment");
        else if (property === "worktree" && !safeFalseAssignment) violations.push("forbidden worktree option assignment");
      } else if (ts.isPropertyAccessExpression(target)) {
        const base = staticMemberName(target.expression, aliases);
        const safeFalseAssignment = node.operatorToken.kind === ts.SyntaxKind.EqualsToken && node.right.kind === ts.SyntaxKind.FalseKeyword;
        if (["workflowScript", "fanout"].includes(target.name.text)) violations.push("forbidden automation option assignment");
        if (target.name.text === "worktree" && base !== "cleanup" && !safeFalseAssignment) violations.push("forbidden worktree option assignment");
      }
    }
    if (ts.isElementAccessExpression(node)) {
      const root = sensitiveRoot(node, aliases);
      if (["bd", "api", "privateApi", "projectPanes"].includes(root) && constantString(node.argumentExpression) === undefined) {
        violations.push("dynamic sensitive member access");
      }
    }
    if (!ts.isCallExpression(node)) return;
    if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const allowedMathImport = node.arguments.length === 1
        && ts.isIdentifier(node.arguments[0]) && node.arguments[0].text === "mathUrl"
        && insideNamedFunction(node, "assertBehavioralModule");
      if (!allowedMathImport) violations.push("dynamic import is not allowlisted");
      return;
    }
    let callee = node.expression;
    while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
    if (ts.isIdentifier(callee) && callee.text === "require") {
      violations.push("require is not allowlisted");
      return;
    }
    if (ts.isElementAccessExpression(node.expression) && constantString(node.expression.argumentExpression) === undefined) {
      violations.push("dynamic element-access call");
    }
    const member = staticMemberName(node.expression, aliases);
    if (member === "require") {
      violations.push("require is not allowlisted");
      return;
    }
    const processMethod = member?.split(".").at(-1);
    if (["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"].includes(processMethod)
      && !(member === "spawnSync" && insideNamedFunction(node, "run"))) {
      violations.push("raw process execution outside run");
    }
    const indirect = member?.match(/^(.*)\.(call|apply|bind)$/);
    if (indirect) violations.push("indirect sensitive invocation");
    if (["bd.create", "bd.new"].includes(member)) violations.push("direct Beads issue creation");
    if (["api.openProjectPane", "privateApi.openProjectPane", "projectPanes.openProjectPane"].includes(member)) {
      violations.push("forbidden private API");
    }
    if (member === "sendPaneCommand" && wfCommandKind(node.arguments[1]) === undefined) {
      violations.push("pane workflow command is not allowlisted");
    }
    if (member !== "run") return;
    const command = constantString(node.arguments[0]);
    if (command === undefined) {
      if (!isAllowedDynamicPiVersionCall(node)) violations.push("run command is not inspectable");
      return;
    }
    const values = arrayValues(node.arguments[1]);
    if (command === "git") {
      const parsed = parseGitArgs(values);
      if (hasUninspectableGitConfiguration(node.arguments[1], values)) violations.push("git configuration is not inspectable");
      if (hasGitAliasConfiguration(values)) violations.push("git alias configuration");
      if (parsed.subcommand === undefined) violations.push("git subcommand is not inspectable");
      else if (["merge", "push"].includes(parsed.subcommand)) violations.push("git merge/push");
    } else if (command === "bd") {
      const parsed = parseBdArgs(values);
      if (parsed.subcommand === undefined) violations.push("bd subcommand is not inspectable");
      if (parsed.hasType && parsed.typeValue === undefined) violations.push("bd type is not inspectable");
      if (hasDynamicOption(node.arguments[1], "--type=")) violations.push("bd type is not inspectable");
      if (["create", "new"].includes(parsed.subcommand)) {
        if (!parsed.hasType) violations.push("bd issue creation type is not explicit");
        else if (parsed.typeValue === undefined) violations.push("bd type is not inspectable");
        else if (parsed.typeValue !== "epic") violations.push("bd non-epic issue creation");
      }
    } else if (command === "herdr") {
      if (JSON.stringify(inspectableStringArray(node.arguments[1])) === JSON.stringify(["--version"])) {
        // Exact runtime version attestation is allowed.
      } else if (!values || values[0] === undefined || values[1] === undefined) {
        violations.push("herdr operation is not inspectable");
      } else if (values[0] === "pane" && values[1] === "run") {
        violations.push("forbidden pane command execution");
      } else if (values[0] === "pane" && values[1] === "send-text"
        && (!insideNamedFunction(node, "sendPaneCommand") || !isExactPaneCommandForward(node))) {
        violations.push("direct pane text injection");
      } else if (values[0] === "pane" && values[1] === "send-keys" && !isExactPaneEnter(node)) {
        violations.push("pane key injection is not allowlisted");
      }
    }
  });
  return violations;
}

function actualNames(ast) {
  const names = new Set();
  walk(ast, (node) => {
    if (ts.isIdentifier(node)) names.add(node.text);
    if (ts.isPropertyAccessExpression(node)) names.add(node.name.text);
    if (ts.isElementAccessExpression(node)) {
      const text = constantString(node.argumentExpression);
      if (text) names.add(text);
    }
  });
  return names;
}

test("E40 runtime smoke calls production helpers and sends only explicit allowlisted workflow commands", () => {
  const ast = parse(source);
  for (const helper of ["materializeProductionSplit", "prepareDelivery", "cmdPaneBuild", "cmdPaneStatus", "cmdPaneClose", "commitArtifacts"]) {
    assert.ok(callsNamed(ast, helper).length > 0, `missing production helper call: ${helper}`);
  }
  const sentCalls = callsNamed(ast, "sendPaneCommand");
  assert.equal(sentCalls.length, 4, "only verify, one serial next callsite, and two explicit review callsites are allowed");
  assert.deepEqual(sentCalls.map((call) => wfCommandKind(call.arguments[1])).sort(), ["next", "review", "review", "verify"]);
  assert.ok(callsNamed(ast, "run").some((call) => constantString(call.arguments[0]) === "npm" && inspectableStringArray(call.arguments[1])?.includes("test")), "smoke must execute npm test");
  const processCalls = callsNamed(ast, "spawnSync");
  assert.equal(processCalls.length, 1, "all process execution must flow through the checked run helper");
  assert.equal(insideNamedFunction(processCalls[0], "run"), true);
});

test("E40 runtime smoke creates only its epic directly", () => {
  const ast = parse(source);
  const violations = sourcePolicyViolations(source);
  assert.deepEqual(violations, [], `security guard violations: ${violations.join(", ")}`);
  assert.equal(callsMemberNamed(ast, "bd.create").length, 0, "task creation must not use direct, computed, aliased, or destructured bd.create");
  assert.equal(callsMemberNamed(ast, "bd.new").length, 0, "task creation must not use the bd.new alias");
  const bdIssueRuns = callsNamed(ast, "run").filter((call) => {
    if (constantString(call.arguments[0]) !== "bd") return false;
    return ["create", "new"].includes(parseBdArgs(arrayValues(call.arguments[1])).subcommand);
  });
  assert.equal(bdIssueRuns.length, 1, "the fixture may directly create exactly one issue: its epic");
  const epicArgs = arrayValues(bdIssueRuns[0].arguments[1]);
  const epicCreate = parseBdArgs(epicArgs);
  assert.equal(epicCreate.typeValue, "epic");
  assert.ok(epicArgs?.includes("E40 PRD Runtime Smoke"), "the only direct issue creation must be the named fixture epic");
});

test("E40 runtime smoke has no private APIs or automation fanout", () => {
  const ast = parse(source);
  const names = actualNames(ast);
  for (const forbidden of ["workflowScript", "fanout", "autoNext", "auto_next", "resume", "retry", "openProjectPane", "spawnSubagent"]) {
    assert.equal(names.has(forbidden), false, `forbidden private/automation API: ${forbidden}`);
  }
  assert.deepEqual(sourcePolicyViolations(source), [], "computed automation options and non-allowlisted pane commands must fail closed");
  walk(ast, (node) => {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) return;
    assert.equal(/(?:^|\/)private(?:\/|\.)|(?:^|\/)internal(?:\/|\.)/.test(node.moduleSpecifier.text), false, `private module import: ${node.moduleSpecifier.text}`);
  });
});

test("E40 AST guards fold basic constant spellings and fail closed on dynamic security inputs", () => {
  const negativeFixtures = [
    ["computed bd create", 'const method = "create"; bd[method]("task");', "dynamic sensitive member access"],
    ["folded bd create", 'bd["cre" + "ate"]("task");', "direct Beads issue creation"],
    ["folded template bd create", 'bd[`cre${"ate"}`]("task");', "direct Beads issue creation"],
    ["bd member alias", 'const create = bd.create; create("x");', "direct Beads issue creation"],
    ["bd destructuring alias", 'const { create } = bd; create("x");', "direct Beads issue creation"],
    ["bd renamed destructuring alias", 'const { create: make } = bd; make("x");', "direct Beads issue creation"],
    ["bd destructuring assignment", 'let make; ({ create: make } = bd); make("x");', "sensitive alias assignment"],
    ["bd indirect call", 'bd.new.call(bd, "x");', "indirect sensitive invocation"],
    ["run indirect Beads creation", 'run.call(null, "bd", ["create", "x"], cwd);', "indirect sensitive invocation"],
    ["bd create defaults to task", 'run("bd", ["create", "x"], cwd);', "bd issue creation type is not explicit"],
    ["bd new defaults to task", 'run("bd", ["new", "x"], cwd);', "bd issue creation type is not explicit"],
    ["folded task flag", 'run(`b${"d"}`, ["create", "x", "--type", "ta" + "sk"], cwd);', "bd non-epic issue creation"],
    ["equals task flag", 'run("bd", ["create", "x", "--type=task"], cwd);', "bd non-epic issue creation"],
    ["dynamic bd arguments", 'const argv = ["create", "x"]; run("bd", argv, cwd);', "bd subcommand is not inspectable"],
    ["dynamic run command", 'const command = "git"; run(command, ["push"], cwd);', "run command is not inspectable"],
    ["run alias", 'const r = run; r("git", ["push"], cwd);', "git merge/push"],
    ["run indirect call", 'run.call(null, "git", ["push"], cwd);', "indirect sensitive invocation"],
    ["parenthesized run", '(run)("herdr", ["pane", "run", paneId, "/wf resume"], repo);', "forbidden pane command execution"],
    ["sequence run", '(0, run)("git", ["push"], cwd);', "git merge/push"],
    ["sequence bd create", '(0, bd.create)("x");', "direct Beads issue creation"],
    ["sequence spawnSync", '(0, spawnSync)("git", ["push"]);', "raw process execution outside run"],
    ["sequence require", '(0, require)("child_process");', "require is not allowlisted"],
    ["parenthesized unchecked Pi version", '(run)(globalPi, ["--version"], process.cwd(), true);', "run command is not inspectable"],
    ["run bind alias", 'const r = run.bind(null); r("git", ["push"], cwd);', "indirect sensitive invocation"],
    ["reflect apply", 'Reflect.apply(run, null, ["git", ["push"], cwd]);', "indirect sensitive invocation"],
    ["dynamic git operation", 'const operation = "push"; run("git", [operation], cwd);', "git subcommand is not inspectable"],
    ["git config option before push", 'run("git", ["-c", "x.y=z", "push"], cwd);', "git merge/push"],
    ["dynamic git alias config", 'const aliasConfig = "alias.ship=push"; run("git", ["-c", aliasConfig, "ship"], cwd);', "git configuration is not inspectable"],
    ["git alias config", 'run("git", ["-c", "alias.ship=push", "ship"], cwd);', "git alias configuration"],
    ["git config-env alias", 'run("git", ["--config-env", "AlIaS.ship=SHIP_VALUE", "ship"], cwd);', "git alias configuration"],
    ["dynamic bd type", 'const kind = "task"; run("bd", ["create", "x", "--type", kind], cwd);', "bd type is not inspectable"],
    ["dynamic bd equals type", 'const kind = "task"; run("bd", ["create", "x", "--type=" + kind], cwd);', "bd type is not inspectable"],
    ["bd alias", 'const b = bd; b.create("task");', "direct Beads issue creation"],
    ["dynamic git arguments", 'run("git", args, cwd);', "git subcommand is not inspectable"],
    ["computed private API", 'const method = "openProjectPane"; privateApi[method]();', "dynamic sensitive member access"],
    ["folded private API", 'privateApi["open" + "ProjectPane"]();', "forbidden private API"],
    ["raw spawnSync", 'spawnSync("git", ["push"]);', "raw process execution outside run"],
    ["parenthesized spawnSync", '(spawnSync)("git", ["push"]);', "raw process execution outside run"],
    ["spawnSync alias", 'const execute = spawnSync; execute("git", ["push"]);', "raw process execution outside run"],
    ["unapproved child process import", 'import { execSync } from "node:child_process";', "child_process import is not inspectable"],
    ["unapproved bare child process import", 'import { execSync } from "child_process";', "child_process import is not inspectable"],
    ["dynamic child process import", 'await import("node:child_process");', "dynamic import is not allowlisted"],
    ["one-hop dynamic child process import", 'const childModule = "node:child_process"; const cp = await import(childModule); cp.spawnSync("git", ["push"]);', "dynamic import is not allowlisted"],
    ["raw dynamic module subprocess", 'const cp = source; cp.spawnSync("git", ["push"]);', "raw process execution outside run"],
    ["required child process import", 'require("child_process");', "require is not allowlisted"],
    ["parenthesized require", '(require)("child_process");', "require is not allowlisted"],
    ["dynamic import options", 'async function assertBehavioralModule() { return import(mathUrl, options); }', "dynamic import is not allowlisted"],
    ["quoted worktree true", 'const options = { "worktree": true };', "forbidden worktree option"],
    ["computed worktree true", 'const options = { ["work" + "tree"]: true };', "forbidden worktree option"],
    ["dynamic object option", 'const key = "workflowScript"; const options = { [key]: value };', "dynamic object property is not inspectable"],
    ["quoted workflowScript", 'const options = { "workflowScript": value };', "forbidden automation option"],
    ["quoted fanout", 'const options = { "fanout": true };', "forbidden automation option"],
    ["object spread", 'const options = { ...unknown };', "object spread is not inspectable"],
    ["dynamic option assignment", 'const options = {}; options["fan" + suffix] = true;', "dynamic option assignment is not inspectable"],
    ["dynamic logical option assignment", 'const optionKey = "fanout"; const options = {}; options[optionKey] ||= true;', "dynamic option assignment is not inspectable"],
    ["workflow option assignment", 'const options = {}; options.workflowScript = value;', "forbidden automation option assignment"],
    ["worktree option assignment", 'const options = {}; options.worktree = true;', "forbidden worktree option assignment"],
    ["worktree nullish assignment", 'const options = {}; options.worktree ??= true;', "forbidden worktree option assignment"],
    ["worktree logical false assignment", 'const options = {}; options.worktree ||= false;', "forbidden worktree option assignment"],
    ["resume command", 'sendPaneCommand(paneId, "/wf resume", repo);', "pane workflow command is not allowlisted"],
    ["retry command", 'sendPaneCommand(paneId, "/wf retry", repo);', "pane workflow command is not allowlisted"],
    ["auto-next command", 'sendPaneCommand(paneId, "/wf auto-next", repo);', "pane workflow command is not allowlisted"],
    ["direct pane text", 'run("herdr", ["pane", "send-text", paneId, "/wf next x"], repo);', "direct pane text injection"],
    ["pane run command", 'run("herdr", ["pane", "run", paneId, "/wf resume"], repo);', "forbidden pane command execution"],
    ["pane key injection", 'run("herdr", ["pane", "send-keys", paneId, "ctrl+c"], repo);', "pane key injection is not allowlisted"],
    ["tampered pane sender", 'function sendPaneCommand(paneId, command, repo) { command = "/wf resume"; run("herdr", ["pane", "send-text", paneId, command], repo); run("herdr", ["pane", "send-keys", paneId, "enter"], repo); }', "pane sender implementation is not exact"],
    ["dynamic herdr arguments", 'run("herdr", args, repo);', "herdr operation is not inspectable"],
    ["unchecked Pi version", 'run(globalPi, ["--version"], process.cwd(), true);', "run command is not inspectable"],
  ];
  for (const [label, fixture, expected] of negativeFixtures) {
    assert.ok(guardViolations(fixture).includes(expected), `${label} must be rejected`);
  }
  assert.ok(sourcePolicyViolations('run("git", ["status"], cwd);').includes("pane sender declaration count is not exact"), "missing pane sender must fail source policy");
  assert.ok(sourcePolicyViolations('function sendPaneCommand(paneId, command = "/wf resume", repo) { run("herdr", ["pane", "send-text", paneId, command], repo); run("herdr", ["pane", "send-keys", paneId, "enter"], repo); }').includes("pane sender implementation is not exact"), "sender defaults must fail source policy");
  assert.deepEqual(guardViolations('run("git", ["status"], cwd);'), []);
});

test("E40 probe fixtures reject nested symlinks and clean every callback failure", () => {
  const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wf-e40-probe-source-"));
  const outside = path.join(sourceRoot, "outside.txt");
  fs.mkdirSync(path.join(sourceRoot, "src"));
  fs.mkdirSync(path.join(sourceRoot, "test"));
  fs.writeFileSync(path.join(sourceRoot, "package.json"), "{}\n");
  fs.writeFileSync(path.join(sourceRoot, "src", "math.js"), "export {};\n");
  fs.writeFileSync(path.join(sourceRoot, "test", "math.test.js"), "\n");
  fs.writeFileSync(outside, "outside\n");
  fs.symlinkSync(outside, path.join(sourceRoot, "src", "escape.txt"));

  let symlinkProbe;
  let thrownProbe;
  try {
    assert.throws(() => withTemporaryProbe("wf-e40-probe-symlink-", (probe) => {
      symlinkProbe = probe;
      copyFixtureToProbe(sourceRoot, probe);
    }), /symlink is not allowed/);
    assert.equal(fs.existsSync(symlinkProbe), false, "symlink rejection must remove its probe directory");

    assert.throws(() => withTemporaryProbe("wf-e40-probe-throw-", (probe) => {
      thrownProbe = probe;
      fs.writeFileSync(path.join(probe, "partial.txt"), "partial\n");
      throw new Error("intentional probe callback failure");
    }), /intentional probe callback failure/);
    assert.equal(fs.existsSync(thrownProbe), false, "arbitrary callback failure must remove its probe directory");
  } finally {
    fs.rmSync(sourceRoot, { recursive: true, force: true });
  }
});

test("E40 runtime run-state polling fails fast with durable provider evidence", async () => {
  const expected = { taskId: "repo-x.1", kind: "dev", runId: "run-1", label: "dev integration" };
  const running = { taskId: "repo-x.1", kind: "dev", runId: "run-1", status: "running" };
  assert.equal(assertRunDidNotFail(running, expected), running);
  assert.equal(assertRunDidNotFail({ ...running, taskId: "repo-x.2", status: "partial-cleanup" }, expected).status, "partial-cleanup", "unrelated runs must not abort the poll");

  for (const status of ["review-failed", "partial-cleanup", "integration-failed"]) {
    const failed = { ...running, status, childRunId: "child-1", error: "provider overloaded" };
    await assert.rejects(
      waitUntil("terminal run", () => assertRunDidNotFail(failed, expected), 25, 1),
      (error) => isTerminalRunError(error)
        && error.message.includes("dev integration failed")
        && error.message.includes("task=repo-x.1")
        && error.message.includes("run=run-1")
        && error.message.includes("child=child-1")
        && error.message.includes(`status=${status}`)
        && error.message.includes("error=provider overloaded"),
      `${status} must escape the polling boundary immediately with correlation evidence`,
    );
  }

  let attempts = 0;
  assert.equal(await waitUntil("transient read", () => {
    attempts += 1;
    if (attempts === 1) throw new Error("transient read error");
    return "ready";
  }, 50, 1), "ready", "ordinary transient polling errors must remain retryable");
});

// Keep this guard logic exercised against source syntax, not comments or regexes.
const sourceViolations = sourcePolicyViolations(source);
if (sourceViolations.length) console.error("source violations", sourceViolations);
assert.equal(sourceViolations.length, 0, "the real smoke source must pass the same AST guard used by negative fixtures");
