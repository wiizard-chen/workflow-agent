import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { continueAutopilot, controllerContext, requestControl, runToAttention, type ControllerDeps, type ControllerResult } from "../autopilot-controller.ts";
import type { EventBusLike } from "../pane-task-primitives.ts";
import { formatAutopilotNextAction } from "../wf-guide.ts";

function safeControllerContext(cwd: string, deps: Partial<ControllerDeps>): ReturnType<typeof controllerContext> | undefined {
  try { return controllerContext(cwd, deps); } catch { return undefined; }
}
function authoritativeGuidance(cwd: string, deps: Partial<ControllerDeps>): string {
  try {
    const { state } = controllerContext(cwd, deps);
    return state ? `\n${formatAutopilotNextAction(state)}` : "\n状态：missing\n下一步：运行 /wf status\n说明：autopilot authoritative state is missing; command is illegal.";
  } catch (error) {
    return `\n状态：unreadable\n下一步：运行 /wf status\n说明：authoritative autopilot state cannot be read safely:${(error as Error).message}`;
  }
}
function notify(ctx: ExtensionCommandContext, result: ControllerResult, deps: Partial<ControllerDeps>): ControllerResult {
  const guided = { ...result, summary: `${result.summary}${authoritativeGuidance(ctx.cwd, deps)}` };
  ctx.ui.notify(guided.summary, guided.ok ? "info" : "warning");
  return guided;
}

export async function cmdWfGo(ctx: ExtensionCommandContext, events: EventBusLike, deps: Partial<ControllerDeps> = {}): Promise<ControllerResult> {
  try { return notify(ctx, await runToAttention(ctx.cwd, events, { capabilityContext: () => ctx, ...deps }), deps); }
  catch (error) {
    const current = safeControllerContext(ctx.cwd, deps);
    const result = { ok: false, phase: current?.state?.phase, epicId: current?.context.epicId, taskId: current?.state?.attempt?.currentTaskId, summary: `✗ /wf go: ${(error as Error).message}; requested command is illegal or another controller holds the lease`, error: (error as Error).message } as ControllerResult;
    return notify(ctx, result, deps);
  }
}
export async function cmdWfPause(ctx: ExtensionCommandContext, reason: string, deps: Partial<ControllerDeps> = {}): Promise<ControllerResult> {
  try { return notify(ctx, await requestControl(ctx.cwd, "pause", reason.trim() || "operator requested cooperative pause", deps), deps); }
  catch (error) { const result = { ok: false, summary: `✗ /wf pause: ${(error as Error).message}; requested command is illegal for the authoritative phase`, error: (error as Error).message } as ControllerResult; return notify(ctx, result, deps); }
}
export async function cmdWfStop(ctx: ExtensionCommandContext, reason: string, deps: Partial<ControllerDeps> = {}): Promise<ControllerResult> {
  try { return notify(ctx, await requestControl(ctx.cwd, "stop", reason.trim() || "operator requested supervised stop", deps), deps); }
  catch (error) { const result = { ok: false, summary: `✗ /wf stop: ${(error as Error).message}; requested command is illegal for the authoritative phase`, error: (error as Error).message } as ControllerResult; return notify(ctx, result, deps); }
}
export async function cmdWfContinue(ctx: ExtensionCommandContext, decision: string, deps: Partial<ControllerDeps> = {}, events?: EventBusLike): Promise<ControllerResult> {
  try {
    if (!decision.trim()) throw new Error("/wf continue <decision> requires a nonempty decision");
    return notify(ctx, await continueAutopilot(ctx.cwd, decision, { capabilityContext: () => ctx, ...deps }, events), deps);
  } catch (error) { const result = { ok: false, summary: `✗ /wf continue: ${(error as Error).message}; requested command is illegal or unsafe for the authoritative phase`, error: (error as Error).message } as ControllerResult; return notify(ctx, result, deps); }
}
