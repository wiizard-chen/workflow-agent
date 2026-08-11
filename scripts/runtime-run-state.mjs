const FAILED_RUN_STATUSES = new Set(["review-failed", "partial-cleanup", "integration-failed"]);

export class TerminalRunError extends Error {
  constructor(message) {
    super(message);
    this.name = "TerminalRunError";
  }
}

export function isTerminalRunError(error) {
  return error instanceof TerminalRunError;
}

export async function waitUntil(label, predicate, timeoutMs = 600_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await predicate();
      if (last) return last;
    } catch (error) {
      if (isTerminalRunError(error)) throw error;
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}: ${last instanceof Error ? last.message : JSON.stringify(last)}`);
}

/**
 * Fail immediately when the matching pane run reaches a terminal failure state.
 * Non-matching and nonterminal states are returned unchanged for polling callers.
 */
export function assertRunDidNotFail(state, expected) {
  if (!state) return state;
  if (expected.taskId && state.taskId !== expected.taskId) return state;
  if (expected.kind && state.kind !== expected.kind) return state;
  if (expected.runId && state.runId !== expected.runId) return state;
  if (!FAILED_RUN_STATUSES.has(state.status)) return state;

  const details = [
    `task=${state.taskId ?? "unknown"}`,
    `run=${state.runId ?? "unknown"}`,
    `child=${state.childRunId ?? "unknown"}`,
    `status=${state.status}`,
    `error=${state.error ?? "unknown"}`,
  ].join("; ");
  throw new TerminalRunError(`${expected.label ?? "pane run"} failed: ${details}`);
}
