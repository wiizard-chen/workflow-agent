import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const source = fs.readFileSync(new URL("../scripts/e40-runtime-smoke.mjs", import.meta.url), "utf8");

test("E40 runtime smoke uses production split, delivery, and pane command paths", () => {
  assert.match(source, /materializeProductionSplit/);
  assert.match(source, /prepareDelivery/);
  assert.match(source, /cmdPaneBuild/);
  assert.match(source, /commitArtifacts/);
  assert.match(source, /\/wf next/);
  assert.match(source, /\/wf review/);
  assert.match(source, /deliveryClosedTaskCount/);
});

test("E40 runtime smoke creates only its epic directly", () => {
  assert.doesNotMatch(source, /\bbd\.create\s*\(/);
  assert.doesNotMatch(source, /["']--type["']\s*,\s*["']task["']/);
  assert.doesNotMatch(source, /["']type["']\s*:\s*["']task["']/);
  assert.match(source, /["']create["']\s*,\s*["']E40 PRD Runtime Smoke["'][\s\S]*?["']--type["']\s*,\s*["']epic["']/);
});

test("E40 runtime smoke does not use private delegation or automation APIs", () => {
  for (const forbidden of [
    "workflowScript", "worktree:true", "fanout", "auto-next", "auto-resume", "auto retry",
    "openProjectPane", "spawnSubagent", "merge --", "git push", "git merge",
  ]) {
    assert.equal(source.includes(forbidden), false, `forbidden private/automation API: ${forbidden}`);
  }
});
