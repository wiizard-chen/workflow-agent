import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { resolveCurrentEpicPane } from "../pane-execution.ts";
import {
  runPaneDevTask, runPaneReviewTask, loadPriorReviewEvidence,
  type EventBusLike, type ManualTaskCommandDeps, type ManualTaskCommandResult,
} from "../pane-task-primitives.ts";

export type { ManualTaskCommandDeps, ManualTaskCommandResult } from "../pane-task-primitives.ts";
export { V2_REVIEW_CONTRACT_MARKER } from "../pane-task-primitives.ts";

// Delegation remains exclusively through the primitives' public loadDelegationApi/delegateForeground path.

function oneTaskId(args: string): string {
  const values = args.trim().split(/\s+/).filter(Boolean);
  if (values.length !== 1 || values[0].startsWith("-")) throw new Error("必须精确提供一个 taskId");
  return values[0];
}

function failed(kind: "dev" | "review", error: unknown, epicId?: string, taskId?: string): ManualTaskCommandResult {
  const message = error instanceof Error ? error.message : String(error);
  return { ok: false, kind, epicId, taskId, status: "failed", error: message, summary: `✗ ${kind} ${taskId ?? "task"}: ${message}` };
}

export async function cmdPaneNext(
  ctx: ExtensionCommandContext,
  args: string,
  events: EventBusLike,
  overrides: Partial<ManualTaskCommandDeps> = {},
): Promise<ManualTaskCommandResult> {
  let taskId: string | undefined;
  let epicId: string | undefined;
  try {
    taskId = oneTaskId(args);
    const context = resolveCurrentEpicPane(ctx.cwd);
    epicId = context.epicId;
    if (fs.realpathSync(ctx.cwd) !== context.worktreePath) throw new Error(`/wf next 必须在 epic pane root 执行:${context.worktreePath}`);
    const retryFeedback = loadPriorReviewEvidence(context, taskId);
    const result = await runPaneDevTask({ context, events, taskId, controllerAttemptId: `wf-e31:manual:${taskId}:${randomUUID()}`, ...(retryFeedback ? { retryFeedback } : {}) }, overrides);
    const mapped: ManualTaskCommandResult = result.outcome === "integrated" ? {
      ok: true, kind: "dev", epicId, taskId, runId: result.runId, childRunId: result.childRunId, status: result.paneStatus,
      summary: `✓ dev ${taskId} run=${result.runId} integrated commit=${result.manifest.commitSha}; ready for explicit /wf review`,
    } : {
      ok: false, kind: "dev", epicId, taskId, runId: result.runId, childRunId: result.childRunId, status: result.paneStatus,
      error: result.message, summary: `✗ dev ${taskId}: ${result.message}`,
    };
    ctx.ui.notify(mapped.summary, mapped.ok ? "info" : "error");
    return mapped;
  } catch (error) {
    const result = failed("dev", error, epicId, taskId);
    ctx.ui.notify(result.summary, "error");
    return result;
  }
}

export async function cmdPaneReview(
  ctx: ExtensionCommandContext,
  args: string,
  events: EventBusLike,
  overrides: Partial<ManualTaskCommandDeps> = {},
): Promise<ManualTaskCommandResult> {
  let taskId: string | undefined;
  let epicId: string | undefined;
  try {
    taskId = oneTaskId(args);
    const context = resolveCurrentEpicPane(ctx.cwd);
    epicId = context.epicId;
    if (fs.realpathSync(ctx.cwd) !== context.worktreePath) throw new Error(`/wf review 必须在 epic pane root 执行:${context.worktreePath}`);
    const previousReviewEvidence = loadPriorReviewEvidence(context, taskId);
    const result = await runPaneReviewTask({ context, events, taskId, controllerAttemptId: `wf-e31:manual:${taskId}:${randomUUID()}`, ...(previousReviewEvidence ? { previousReviewEvidence } : {}) }, overrides);
    let mapped: ManualTaskCommandResult;
    if (result.outcome === "passed" || result.outcome === "review-failed") {
      const pass = result.outcome === "passed";
      mapped = {
        ok: pass, kind: "review", epicId, taskId, runId: result.runId, childRunId: result.childRunId, status: result.paneStatus,
        summary: `${pass ? "✓" : "✗"} review ${taskId} ${result.review.verdict.toUpperCase()} run=${result.runId} commit=${result.manifest.commitSha}`,
        ...(!pass ? { error: "review verdict=fail; task reassigned to pi-workflow.dev without automatic retry" } : {}),
      };
    } else {
      mapped = {
        ok: false, kind: "review", epicId, taskId, runId: result.runId, childRunId: result.childRunId, status: result.paneStatus,
        error: result.message, summary: `✗ review ${taskId}: ${result.message}`,
      };
    }
    ctx.ui.notify(mapped.summary, mapped.ok ? "info" : result.outcome === "review-failed" ? "warning" : "error");
    return mapped;
  } catch (error) {
    const result = failed("review", error, epicId, taskId);
    ctx.ui.notify(result.summary, "error");
    return result;
  }
}
