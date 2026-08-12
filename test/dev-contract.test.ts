import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildV2DevTaskPrompt, V2_DEV_CONTRACT_MARKER } from "../extensions/workflow/dev-contract.ts";

const root = path.resolve(import.meta.dirname, "..");
const devPrompt = fs.readFileSync(path.join(root, ".pi", "agents", "dev.md"), "utf8");

test("legacy V1 dev self-commit contract remains the default", () => {
  assert.match(devPrompt, /不含 marker = legacy V1 contract/);
  assert.match(devPrompt, /git add -A -- \. :!\.workflow/);
  assert.match(devPrompt, /git commit -m "subtask <task_id>: <task 标题>"/);
  assert.match(devPrompt, /V1 验证通过后,你必须自己 git commit/);
});

test("V2 marker contract overrides V1 and forbids Git/index cleanup mutations", () => {
  assert.ok(devPrompt.includes(`[${V2_DEV_CONTRACT_MARKER}]`));
  assert.match(devPrompt, /V2 合同优先于本文后面的 V1 `git add`\/`git commit`\/`commitSha` 要求/);
  for (const command of [
    "git add", "git commit", "git reset", "git clean", "git checkout", "git switch",
    "git restore", "git stash", "git merge", "git rebase", "git cherry-pick", "git am", "git apply --index",
  ]) {
    assert.ok(devPrompt.includes(command), `missing V2 prohibition for ${command}`);
  }
  assert.match(devPrompt, /"commitSha": null/);
  assert.match(devPrompt, /不得漏掉 task 的 untracked 文件/);
  assert.match(devPrompt, /不得包含 controller-owned `\.pi-subagents`/);
  assert.match(devPrompt, /包含且仅包含这些字段:`mode`, `taskId`, `baselineSha`, `workingTreeHead`/);
  assert.match(devPrompt, /额外 `summary` 字段、stage 或 commit 都是合同失败/);
});

test("V2 requires canonical cwd and baseline proof before first write", () => {
  assert.match(devPrompt, /首次写入前验证执行信封/);
  assert.match(devPrompt, /`pwd -P`、`git rev-parse --show-toplevel`、`git rev-parse HEAD`/);
  assert.match(devPrompt, /任何不一致都要立即停止,不得修改文件/);
});

test("V2 launcher prompt binds task, cwd, baseline, spec, artifact boundary and verification", () => {
  const sha = "a".repeat(40);
  const prompt = buildV2DevTaskPrompt({
    epicId: "epic-1",
    taskId: "epic-1.2",
    expectedCwd: "/tmp/repo/.wf/repo/epic-1",
    baselineSha: sha,
    specPath: "/tmp/repo/spec.md",
    artifactBoundary: "/tmp/repo/.pi-workflow-runtime/repo/epic-1",
    verifyCommand: "npm test",
    controllerAttemptId: "run-to-attention-1",
    retryFeedback: ["fix the parser"],
  });
  assert.ok(prompt.startsWith(`[${V2_DEV_CONTRACT_MARKER}]`));
  assert.ok(prompt.includes("epicId: epic-1"));
  assert.ok(prompt.includes("taskId: epic-1.2"));
  assert.ok(prompt.includes("expectedCwd: /tmp/repo/.wf/repo/epic-1"));
  assert.ok(prompt.includes(`baselineSha: ${sha}`));
  assert.ok(prompt.includes("specPath: /tmp/repo/spec.md"));
  assert.ok(prompt.includes("artifactBoundary: /tmp/repo/.pi-workflow-runtime/repo/epic-1"));
  assert.ok(prompt.includes("verifyCommand: npm test"));
  assert.ok(prompt.includes("controllerAttemptId: run-to-attention-1"));
  assert.ok(prompt.includes("Mandatory retry feedback:\n- fix the parser"));
  assert.match(prompt, /commitSha must be null/);
});

test("V2 launcher prompt fails closed on missing fields or abbreviated SHA", () => {
  const base = {
    epicId: "epic-1", taskId: "epic-1.2", expectedCwd: "/tmp/repo", baselineSha: "a".repeat(40),
    specPath: "/tmp/spec.md", artifactBoundary: "/tmp/runtime", verifyCommand: "npm test",
  };
  assert.throws(() => buildV2DevTaskPrompt({ ...base, taskId: " " }), /taskId is required/);
  assert.throws(() => buildV2DevTaskPrompt({ ...base, baselineSha: "abc1234" }), /full lowercase Git SHA/);
});
