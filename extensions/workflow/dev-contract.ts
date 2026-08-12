export const V2_DEV_CONTRACT_MARKER = "PI_WORKFLOW_V2_PANE_TASK_NO_COMMIT_V1";

export interface V2DevTaskPromptInput {
  epicId: string;
  taskId: string;
  expectedCwd: string;
  baselineSha: string;
  specPath: string;
  artifactBoundary: string;
  verifyCommand: string;
  retryFeedback?: string[];
  controllerAttemptId?: string;
}

function required(label: string, value: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} is required`);
  if (normalized.includes("\u0000")) throw new Error(`${label} contains NUL`);
  return normalized;
}

export function buildV2DevTaskPrompt(input: V2DevTaskPromptInput): string {
  const epicId = required("epicId", input.epicId);
  const taskId = required("taskId", input.taskId);
  const expectedCwd = required("expectedCwd", input.expectedCwd);
  const baselineSha = required("baselineSha", input.baselineSha);
  const specPath = required("specPath", input.specPath);
  const artifactBoundary = required("artifactBoundary", input.artifactBoundary);
  const verifyCommand = required("verifyCommand", input.verifyCommand);
  const controllerAttemptId = input.controllerAttemptId === undefined ? undefined : required("controllerAttemptId", input.controllerAttemptId);
  if (!/^[0-9a-f]{40}$/.test(baselineSha)) throw new Error("baselineSha must be a full lowercase Git SHA");

  const retry = (input.retryFeedback ?? []).map((line) => line.trim()).filter(Boolean);
  return [
    `[${V2_DEV_CONTRACT_MARKER}]`,
    "This is an explicit V2 pane-root task run. The V2 no-commit contract in your system prompt overrides the legacy V1 self-commit steps.",
    "Authoritative execution envelope:",
    `- epicId: ${epicId}`,
    `- taskId: ${taskId}`,
    `- expectedCwd: ${expectedCwd}`,
    `- baselineSha: ${baselineSha}`,
    `- specPath: ${specPath}`,
    `- artifactBoundary: ${artifactBoundary}`,
    `- verifyCommand: ${verifyCommand}`,
    ...(controllerAttemptId ? [`- controllerAttemptId: ${controllerAttemptId}`] : []),
    "Implement only this task in expectedCwd. Read specPath before editing. Do not write under .workflow, .beads, .pi-subagents, or artifactBoundary; those are owned by the workflow controller.",
    "Before your first write, prove the canonical cwd and HEAD exactly match expectedCwd and baselineSha. Stop without modifying files if either differs.",
    "Do not stage, commit, reset, clean, checkout, switch, restore, stash, merge, rebase, cherry-pick, or amend. Return the V2 structured result as your final response; commitSha must be null.",
    ...(retry.length > 0 ? ["Mandatory retry feedback:", ...retry.map((line) => `- ${line}`)] : []),
  ].join("\n");
}
