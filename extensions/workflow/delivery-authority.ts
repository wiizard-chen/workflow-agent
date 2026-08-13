import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AutopilotContext } from "./autopilot-state.ts";
import { inspectPaneTaskRun } from "./pane-task-primitives.ts";
import type { PaneStatusData } from "./project-pane-api.ts";

export interface DeliveryMetadataEntry { path: string; sha256: string; bytes: number }
export interface DeliveryRuntimeAuthority {
  pane: {
    apiVersion: 1; trust: "human-verification-required"; state: "open"; ownership: "verified"; safeToClose: boolean;
    projectRoot: string; bindingPath: string;
    binding: { schemaVersion: 1; kind: "herdr-project-pane"; projectRoot: string; paneId: string; openedAt: string; command: string; herdrVersion: string | null; startupMessage: string | null };
    runtime: { paneId: string; agent: string | null; agentStatus: string; cwd: string | null; foregroundCwd: string | null; focused: boolean | null; title: string | null };
  };
  active: { paneStatus: string; runId: string | null; childRunId: string | null; taskId: string | null; kind: string | null; controllerAttemptId: string | null; commitSha: string | null; artifactDir: string | null; statePath: string; error: string | null };
  digest: string;
}
export function canonicalEvidenceJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalEvidenceJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${canonicalEvidenceJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
export function canonicalEvidenceDigest(value: unknown): string { return createHash("sha256").update(canonicalEvidenceJson(value)).digest("hex"); }
export function snapshotControllerMetadata(cwd: string): DeliveryMetadataEntry[] {
  const root = path.join(cwd, ".pi-subagents"); if (!fs.existsSync(root)) return [];
  const out: DeliveryMetadataEntry[] = [];
  const visit = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, entry.name); const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error(`controller metadata symlink rejected:${file}`);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) { const bytes = fs.readFileSync(file); out.push({ path: path.relative(cwd, file).split(path.sep).join("/"), sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length }); }
      else throw new Error(`unsupported controller metadata entry:${file}`);
    }
  };
  visit(root); return out;
}
export function publicPaneAuthority(status: unknown, context: AutopilotContext): DeliveryRuntimeAuthority["pane"] {
  const result = status as { ok?: boolean; data?: PaneStatusData }; const data = result?.data; const binding = data?.binding; const runtime = data?.runtime;
  if (!result?.ok || !data || data.apiVersion !== 1 || data.trust !== "human-verification-required" || data.state !== "open" || data.ownership !== "verified"
    || data.projectRoot !== context.worktreePath || data.bindingPath !== path.join(context.worktreePath, ".pi-subagents", "project-panes", "herdr.json")
    || !binding || binding.schemaVersion !== 1 || binding.kind !== "herdr-project-pane" || binding.projectRoot !== context.worktreePath
    || !runtime || runtime.paneId !== binding.paneId || runtime.agentStatus !== "idle") throw new Error("delivery requires exact verified open idle public pane authority");
  return {
    apiVersion: data.apiVersion, trust: data.trust, state: data.state, ownership: data.ownership, safeToClose: data.safeToClose,
    projectRoot: data.projectRoot, bindingPath: data.bindingPath,
    binding: { schemaVersion: binding.schemaVersion, kind: binding.kind, projectRoot: binding.projectRoot, paneId: binding.paneId, openedAt: binding.openedAt,
      command: binding.command, herdrVersion: binding.herdrVersion ?? null, startupMessage: binding.startupMessage ?? null },
    runtime: { paneId: runtime.paneId, agent: runtime.agent ?? null, agentStatus: runtime.agentStatus, cwd: runtime.cwd ?? null,
      foregroundCwd: runtime.foregroundCwd ?? null, focused: runtime.focused ?? null, title: runtime.terminalTitle ?? null },
  };
}
export function activeAuthority(context: AutopilotContext, supplied?: ReturnType<typeof inspectPaneTaskRun>): DeliveryRuntimeAuthority["active"] {
  const active = supplied ?? inspectPaneTaskRun({ epicId: context.epicId, branch: context.branch, repositoryRoot: context.repositoryRoot,
    worktreeBase: context.worktreeBase, worktreePath: context.worktreePath, runtimeRoot: context.runtimeRoot,
    runsRoot: path.join(context.runtimeRoot, "runs"), statePath: path.join(context.runtimeRoot, "active.json"), lockPath: path.join(context.runtimeRoot, "active.lock") });
  return { paneStatus: active.paneStatus, runId: active.runId ?? null, childRunId: active.childRunId ?? null, taskId: active.taskId ?? null, kind: active.kind ?? null,
    controllerAttemptId: active.controllerAttemptId ?? null, commitSha: active.commitSha ?? null, artifactDir: active.artifactDir ?? null, statePath: active.statePath, error: active.error ?? null };
}
export function captureDeliveryRuntimeAuthority(status: unknown, context: AutopilotContext, supplied?: ReturnType<typeof inspectPaneTaskRun>): DeliveryRuntimeAuthority {
  const pane = publicPaneAuthority(status, context); const active = activeAuthority(context, supplied); return { pane, active, digest: canonicalEvidenceDigest({ pane, active }) };
}
