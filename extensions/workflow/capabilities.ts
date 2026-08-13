import { createHash } from "node:crypto";
import * as path from "node:path";
import { loadPinnedPiSubagentsPublicApi, pinnedPiSubagentsRuntimeExtensionPaths } from "./project-pane-api.ts";

const CAPABILITY_REGISTRY_KEY = "pi-subagents.capability-ceiling.v1";
const PLAN_CEILING_SOURCE = "pi-workflow-plan";
const SPLITTER_CEILING_SOURCE = "pi-workflow-splitter";
const FINAL_REVIEWER_CEILING_SOURCE = "pi-workflow-final-reviewer";

export const PLAN_ADVISORY_TOOLS = [
  "read", "grep", "find", "ls",
  "web_search", "fetch_content", "get_search_content", "source_check",
] as const;
export const SPLITTER_TOOLS = ["read", "grep", "find", "ls"] as const;
export const SPLITTER_AGENTS = ["pi-workflow.splitter"] as const;
export const FINAL_REVIEWER_TOOLS = ["read", "grep", "find", "ls"] as const;
export const FINAL_REVIEWER_AGENTS = ["pi-workflow.final-reviewer"] as const;

type Ceiling = {
  version: 1;
  allowedTools?: string[];
  allowedAgents?: string[];
  denyExtensions: boolean;
  sources: string[];
};
type CeilingPolicy = { allowedTools?: readonly string[]; allowedAgents?: readonly string[]; denyExtensions: boolean };
type Handle = { update(policy: CeilingPolicy): void; dispose(): void };
type Registry = Map<string, Map<symbol, { source: string; ceiling: Ceiling }>>;

let ceilingHandle: Handle | undefined;
let ceilingSessionId: string | undefined;
let splitterCeilingHandle: Handle | undefined;
let splitterCeilingSessionId: string | undefined;
let finalReviewerCeilingHandle: Handle | undefined;
let finalReviewerCeilingSessionId: string | undefined;

function capabilityRegistry(): Registry | undefined {
  const key = Symbol.for(CAPABILITY_REGISTRY_KEY);
  const store = globalThis as typeof globalThis & { [key: symbol]: unknown };
  return store[key] instanceof Map ? store[key] as Registry : undefined;
}

function clearCeilingsBySource(source: string, sessionIdValue?: string): number {
  const registry = capabilityRegistry();
  if (!registry) return 0;
  let removed = 0;
  const sessions = sessionIdValue
    ? [[sessionIdValue, registry.get(sessionIdValue)] as const]
    : [...registry.entries()];
  for (const [id, session] of sessions) {
    if (!session) continue;
    for (const [token, entry] of session) {
      if (entry.source !== source && !entry.ceiling.sources.includes(source)) continue;
      session.delete(token);
      removed++;
    }
    if (session.size === 0) registry.delete(id);
  }
  return removed;
}

/** Remove this extension's PLAN ceilings even when /reload discarded the local handle. */
export function clearWorkflowCapabilityCeilings(sessionIdValue?: string): number {
  return clearCeilingsBySource(PLAN_CEILING_SOURCE, sessionIdValue);
}

/** Remove only the dedicated final-reviewer ceiling for one session. */
export function clearFinalReviewerCapabilityCeiling(sessionIdValue?: string): number {
  const clearLocalHandle = !sessionIdValue || finalReviewerCeilingSessionId === sessionIdValue;
  if (clearLocalHandle) {
    finalReviewerCeilingHandle?.dispose();
    finalReviewerCeilingHandle = undefined;
    finalReviewerCeilingSessionId = undefined;
  }
  return clearCeilingsBySource(FINAL_REVIEWER_CEILING_SOURCE, sessionIdValue);
}

/** Remove only the dedicated splitter ceiling for one session (or orphaned copies). */
export function clearSplitterCapabilityCeiling(sessionIdValue?: string): number {
  const clearLocalHandle = !sessionIdValue || splitterCeilingSessionId === sessionIdValue;
  if (clearLocalHandle) {
    splitterCeilingHandle?.dispose();
    splitterCeilingHandle = undefined;
    splitterCeilingSessionId = undefined;
  }
  return clearCeilingsBySource(SPLITTER_CEILING_SOURCE, sessionIdValue);
}

/** Clear orphaned splitter tokens without touching a live module-local lease. */
export function clearOrphanedSplitterCapabilityCeilings(sessionIdValue?: string): number {
  if (sessionIdValue && splitterCeilingSessionId === sessionIdValue && splitterCeilingHandle) return 0;
  return clearCeilingsBySource(SPLITTER_CEILING_SOURCE, sessionIdValue);
}

/** Clear orphaned final-reviewer tokens without touching a live module-local lease. */
export function clearOrphanedFinalReviewerCapabilityCeilings(sessionIdValue?: string): number {
  if (sessionIdValue && finalReviewerCeilingSessionId === sessionIdValue && finalReviewerCeilingHandle) return 0;
  return clearCeilingsBySource(FINAL_REVIEWER_CEILING_SOURCE, sessionIdValue);
}

function sessionId(ctx: any): string | undefined {
  try { return ctx?.sessionManager?.getSessionId?.() || undefined; }
  catch { return undefined; }
}

/** Registry-compatible adapter for pi-subagents' public capability-ceiling API. */
function registerCeiling(sessionIdValue: string, source: string, policy: CeilingPolicy): Handle {
  const key = Symbol.for(CAPABILITY_REGISTRY_KEY);
  const store = globalThis as typeof globalThis & { [key: symbol]: unknown };
  const registry = store[key] instanceof Map ? store[key] as Registry : new Map<string, Map<symbol, { source: string; ceiling: Ceiling }>>();
  store[key] = registry;
  let session = registry.get(sessionIdValue);
  if (!session) { session = new Map(); registry.set(sessionIdValue, session); }
  const token = Symbol(source);
  const set = (next: CeilingPolicy) => session!.set(token, {
    source,
    ceiling: {
      version: 1,
      ...(next.allowedTools === undefined ? {} : { allowedTools: [...new Set(next.allowedTools)].sort() }),
      ...(next.allowedAgents === undefined ? {} : { allowedAgents: [...new Set(next.allowedAgents)].sort() }),
      denyExtensions: next.denyExtensions,
      sources: [source],
    },
  });
  set(policy);
  let disposed = false;
  return {
    update(next) {
      if (disposed) throw new Error("Cannot update disposed capability ceiling");
      set(next);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      session!.delete(token);
      if (session!.size === 0) registry.delete(sessionIdValue);
    },
  };
}

/** Keep PLAN children under a monotonic read/search-only ceiling; BUILD is unrestricted. */
export function syncSubagentCapabilityCeiling(ctx: any, mode: "plan" | "build" | undefined): void {
  const currentSessionId = sessionId(ctx);
  if (mode !== "plan") {
    ceilingHandle?.dispose();
    ceilingHandle = undefined;
    ceilingSessionId = undefined;
    clearWorkflowCapabilityCeilings();
    clearSplitterCapabilityCeiling();
    clearFinalReviewerCapabilityCeiling();
    return;
  }
  if (!currentSessionId) throw new Error("无法建立 PLAN subagent capability ceiling:缺少 sessionId");
  ceilingHandle?.dispose();
  ceilingHandle = undefined;
  ceilingSessionId = undefined;
  clearSplitterCapabilityCeiling(currentSessionId);
  clearWorkflowCapabilityCeilings(currentSessionId);
  ceilingHandle = registerCeiling(currentSessionId, PLAN_CEILING_SOURCE, { allowedTools: PLAN_ADVISORY_TOOLS, denyExtensions: false });
  ceilingSessionId = currentSessionId;
}

/** Task-01 seam: activate immediately before the future task-02 splitter launch. */
export function registerSplitterCapabilityCeiling(ctx: any): void {
  const currentSessionId = sessionId(ctx);
  if (!currentSessionId) throw new Error("无法建立 splitter capability ceiling:缺少 sessionId");
  splitterCeilingHandle?.dispose();
  splitterCeilingHandle = undefined;
  splitterCeilingSessionId = undefined;
  clearCeilingsBySource(SPLITTER_CEILING_SOURCE, currentSessionId);
  splitterCeilingHandle = registerCeiling(currentSessionId, SPLITTER_CEILING_SOURCE, {
    allowedTools: SPLITTER_TOOLS,
    allowedAgents: SPLITTER_AGENTS,
    denyExtensions: true,
  });
  splitterCeilingSessionId = currentSessionId;
}

export function registerFinalReviewerCapabilityCeiling(ctx: any): void {
  const currentSessionId = sessionId(ctx);
  if (!currentSessionId) throw new Error("无法建立 final-reviewer capability ceiling:缺少 sessionId");
  finalReviewerCeilingHandle?.dispose();
  finalReviewerCeilingHandle = undefined;
  finalReviewerCeilingSessionId = undefined;
  clearCeilingsBySource(FINAL_REVIEWER_CEILING_SOURCE, currentSessionId);
  finalReviewerCeilingHandle = registerCeiling(currentSessionId, FINAL_REVIEWER_CEILING_SOURCE, {
    allowedTools: FINAL_REVIEWER_TOOLS,
    allowedAgents: FINAL_REVIEWER_AGENTS,
    denyExtensions: true,
  });
  finalReviewerCeilingSessionId = currentSessionId;
}

async function importPiSubagentsApi(name: "capability-ceiling" | "preflight"): Promise<any> {
  return loadPinnedPiSubagentsPublicApi(name);
}

/** Resolve the effective builtin exactly as pi-subagents will launch it. */
export async function validateAdvisoryLaunchContract(input: any, ctx: any): Promise<string | undefined> {
  const currentSessionId = sessionId(ctx);
  if (!currentSessionId) return "无法验证 builtin advisory launch contract:缺少 sessionId";
  const [{ resolveCurrentSubagentCapabilityCeiling }, { resolveSubagentLaunchContract }] = await Promise.all([
    importPiSubagentsApi("capability-ceiling"),
    importPiSubagentsApi("preflight"),
  ]);
  const capabilityCeiling = resolveCurrentSubagentCapabilityCeiling(currentSessionId);
  if (!capabilityCeiling?.allowedTools) return "PLAN advisory capability ceiling 未生效";
  const result = await resolveSubagentLaunchContract({
    agent: String(input?.agent || ""), cwd: String(input?.cwd || ""), task: typeof input?.task === "string" ? input.task : undefined,
    context: input?.context, output: input?.output, capabilityCeiling,
  });
  if (!result.ok) return `builtin advisory preflight 失败:${result.message}`;
  if (result.contract.agent.source !== "builtin") return `advisory agent 必须解析为 builtin,实际来源:${result.contract.agent.source} (${result.contract.agent.filePath})`;
  const forbidden = result.contract.tools.effectiveAllowlist.filter((tool: string) => ["write", "edit", "bash", "bd", "subagent"].includes(tool));
  if (forbidden.length > 0) return `advisory capability ceiling 泄漏危险工具:${forbidden.join(",")}`;
  if (result.contract.tools.configuredExtensions.length > 0) return "advisory agent 禁止 subagents.defaultExtensions/agent extensions";
  return undefined;
}

export interface SplitterLaunchExpectation {
  agentFile: string;
  cwd: string;
  model: string;
  effort: string;
  trustedRuntimeExtensions?: readonly string[];
}

/**
 * Digest returned by pi-subagents' public preflight. It binds the public base
 * launch contract, not prompt text injected later by the pinned child runtime.
 */
export type SplitterBasePreflightResult =
  | { ok: true; baseLaunchContractDigest: string }
  | { ok: false; error: string };

export interface SplitterPreflightApis {
  resolveCurrentSubagentCapabilityCeiling(sessionId: string): any;
  resolveSubagentLaunchContract(input: any): Promise<any> | any;
}

async function splitterPreflightApis(): Promise<SplitterPreflightApis> {
  const [{ resolveCurrentSubagentCapabilityCeiling }, { resolveSubagentLaunchContract }] = await Promise.all([
    importPiSubagentsApi("capability-ceiling"),
    importPiSubagentsApi("preflight"),
  ]);
  return { resolveCurrentSubagentCapabilityCeiling, resolveSubagentLaunchContract };
}

/**
 * Validate the actual structured DelegationRequest against pi-subagents' public
 * base launch contract. The pinned runtime extension subsequently injects the
 * deterministic child-boundary/structured-output prompt, so callers must not
 * describe this base digest as a full executor-prompt attestation.
 */
export async function validateSplitterBasePreflight(
  input: any,
  ctx: any,
  expected: SplitterLaunchExpectation,
  apis?: SplitterPreflightApis,
): Promise<SplitterBasePreflightResult> {
  const currentSessionId = sessionId(ctx);
  if (!currentSessionId) return { ok: false, error: "无法验证 splitter base launch contract:缺少 sessionId" };

  const { resolveCurrentSubagentCapabilityCeiling, resolveSubagentLaunchContract } = apis ?? await splitterPreflightApis();
  const capabilityCeiling = resolveCurrentSubagentCapabilityCeiling(currentSessionId);
  if (JSON.stringify(capabilityCeiling?.allowedTools) !== JSON.stringify([...SPLITTER_TOOLS].sort())
    || JSON.stringify(capabilityCeiling?.allowedAgents) !== JSON.stringify([...SPLITTER_AGENTS])
    || capabilityCeiling?.denyExtensions !== true
    || !capabilityCeiling?.sources?.includes(SPLITTER_CEILING_SOURCE)) {
    return { ok: false, error: "splitter dedicated capability ceiling 未生效" };
  }

  const keys = Object.keys(input ?? {}).sort();
  const allowed = ["agent", "artifacts", "context", "cwd", "model", "nodeId", "ownerRunId", "requestId", "result", "task", "thinking", "timeoutMs"].sort();
  const schema = input?.result?.kind === "structured" && input.result.schema && typeof input.result.schema === "object" && !Array.isArray(input.result.schema)
    ? input.result.schema
    : undefined;
  if (JSON.stringify(keys) !== JSON.stringify(allowed)
    || input?.agent !== "pi-workflow.splitter"
    || input?.context !== "fresh"
    || path.resolve(String(input?.cwd || "")) !== path.resolve(expected.cwd)
    || input?.model !== expected.model
    || input?.thinking !== expected.effort
    || input?.artifacts !== true
    || !schema
    || typeof input?.task !== "string" || !input.task
    || typeof input?.requestId !== "string" || !input.requestId
    || typeof input?.ownerRunId !== "string" || !input.ownerRunId
    || typeof input?.nodeId !== "string" || !input.nodeId
    || !Number.isFinite(input?.timeoutMs) || input.timeoutMs <= 0) {
    return { ok: false, error: "splitter actual DelegationRequest envelope drift" };
  }

  const result = await resolveSubagentLaunchContract({
    agent: input.agent,
    cwd: input.cwd,
    task: input.task,
    context: input.context,
    output: false,
    outputSchema: schema,
    model: input.model,
    thinking: input.thinking,
    artifacts: input.artifacts,
    runId: input.requestId,
    capabilityCeiling,
  });
  if (!result.ok) return { ok: false, error: `splitter base preflight 失败:${result.message}` };

  const contract = result.contract;
  const trustedBundledSource = contract.agent.source === "project" || contract.agent.source === "package";
  if (!trustedBundledSource || path.resolve(contract.agent.filePath) !== path.resolve(expected.agentFile)) {
    return { ok: false, error: `splitter agent source drift:${contract.agent.source} (${contract.agent.filePath})` };
  }
  const effectiveModel = contract.model === `${expected.model}:${expected.effort}` ? expected.model : contract.model;
  if (contract.runId !== input.requestId
    || contract.context !== "fresh"
    || effectiveModel !== expected.model
    || contract.thinking !== expected.effort
    || path.resolve(contract.roots.cwd) !== path.resolve(expected.cwd)
    || contract.roots.outputPath !== undefined) {
    return { ok: false, error: "splitter resolved model/effort/context/cwd/output=false drift" };
  }

  const effective = contract.tools.effectiveAllowlist.filter((tool: string) => tool !== "structured_output").sort();
  const internal = contract.tools.internalTools ?? [];
  const forbidden = [...contract.tools.effectiveAllowlist, ...internal]
    .filter((tool: string) => ["intercom", "contact_supervisor", "subagent", "bash", "write", "edit"].includes(tool));
  const auditTools = (contract.tools.capabilityAudit?.effectiveTools ?? [])
    .filter((tool: string) => tool !== "structured_output").sort();
  if (JSON.stringify(effective) !== JSON.stringify([...SPLITTER_TOOLS].sort())
    || JSON.stringify(auditTools) !== JSON.stringify([...SPLITTER_TOOLS].sort())
    || JSON.stringify(internal) !== JSON.stringify(["structured_output"])
    || forbidden.length > 0) {
    return { ok: false, error: `splitter effective capability drift:${[...contract.tools.effectiveAllowlist, ...internal].join(",")}` };
  }

  const trustedRuntimeExtensions = (expected.trustedRuntimeExtensions ?? pinnedPiSubagentsRuntimeExtensionPaths(expected.cwd))
    .map((file) => path.resolve(file)).sort();
  const actualRuntimeExtensions = (contract.tools.runtimeExtensions ?? []).map((file: string) => path.resolve(file)).sort();
  if (trustedRuntimeExtensions.length !== 1
    || !contract.tools.disableAmbientExtensions
    || contract.tools.capabilityAudit?.extensionsDenied !== true
    || JSON.stringify(actualRuntimeExtensions) !== JSON.stringify(trustedRuntimeExtensions)
    || contract.tools.configuredExtensions.length > 0
    || contract.tools.toolExtensionPaths.length > 0
    || contract.tools.effectiveMcpTools.length > 0) {
    return { ok: false, error: "splitter pinned runtime extension/MCP capability drift" };
  }

  if (typeof contract.launchContractDigest !== "string" || !/^[0-9a-f]{64}$/.test(contract.launchContractDigest)) {
    return { ok: false, error: "splitter base launchContractDigest missing" };
  }
  return { ok: true, baseLaunchContractDigest: contract.launchContractDigest };
}

export interface FinalReviewerBaseProjection {
  runId: string;
  agent: { source: string; filePath: string };
  context: string;
  model: string;
  thinking: string;
  roots: { cwd: string; outputPath: null };
  effectiveTools: string[];
  internalTools: string[];
  configuredExtensions: string[];
  runtimeExtensions: string[];
  toolExtensionPaths: string[];
  effectiveMcpTools: string[];
  disableAmbientExtensions: boolean;
  capabilityAudit: { effectiveTools: string[]; extensionsDenied: boolean };
  capabilityCeiling: { allowedTools: string[]; allowedAgents: string[]; denyExtensions: boolean; sources: string[] };
  outputSchema: unknown;
  mission: false;
}
export type FinalReviewerBasePreflightResult =
  | { ok: true; baseLaunchContractDigest: string; basePreflightProjection: FinalReviewerBaseProjection; basePreflightProjectionDigest: string }
  | { ok: false; error: string };
export type FinalReviewerPreflightApis = SplitterPreflightApis;

function canonicalProjectionJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalProjectionJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${canonicalProjectionJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
export function finalReviewerBaseProjectionDigest(value: FinalReviewerBaseProjection): string {
  return createHash("sha256").update(canonicalProjectionJson(value)).digest("hex");
}

export async function validateFinalReviewerBasePreflight(
  input: any,
  ctx: any,
  expected: SplitterLaunchExpectation,
  apis?: FinalReviewerPreflightApis,
): Promise<FinalReviewerBasePreflightResult> {
  const currentSessionId = sessionId(ctx);
  if (!currentSessionId) return { ok: false, error: "无法验证 final-reviewer base launch contract:缺少 sessionId" };
  const { resolveCurrentSubagentCapabilityCeiling, resolveSubagentLaunchContract } = apis ?? await splitterPreflightApis();
  const capabilityCeiling = resolveCurrentSubagentCapabilityCeiling(currentSessionId);
  if (JSON.stringify(capabilityCeiling?.allowedTools) !== JSON.stringify([...FINAL_REVIEWER_TOOLS].sort())
    || JSON.stringify(capabilityCeiling?.allowedAgents) !== JSON.stringify([...FINAL_REVIEWER_AGENTS])
    || capabilityCeiling?.denyExtensions !== true
    || !capabilityCeiling?.sources?.includes(FINAL_REVIEWER_CEILING_SOURCE)) {
    return { ok: false, error: "final-reviewer dedicated capability ceiling 未生效" };
  }
  const keys = Object.keys(input ?? {}).sort();
  const allowed = ["agent", "artifacts", "context", "cwd", "mission", "model", "nodeId", "ownerRunId", "requestId", "result", "task", "thinking", "timeoutMs"].sort();
  const schema = input?.result?.kind === "structured" && input.result.schema && typeof input.result.schema === "object" && !Array.isArray(input.result.schema) ? input.result.schema : undefined;
  if (JSON.stringify(keys) !== JSON.stringify(allowed) || input?.agent !== "pi-workflow.final-reviewer" || input?.context !== "fresh"
    || path.resolve(String(input?.cwd || "")) !== path.resolve(expected.cwd) || input?.model !== expected.model || input?.thinking !== expected.effort
    || input?.artifacts !== false || input?.mission !== false || !schema || typeof input?.task !== "string" || !input.task || typeof input?.requestId !== "string" || !input.requestId
    || typeof input?.ownerRunId !== "string" || !input.ownerRunId || typeof input?.nodeId !== "string" || !input.nodeId
    || !Number.isFinite(input?.timeoutMs) || input.timeoutMs <= 0) return { ok: false, error: "final-reviewer actual DelegationRequest envelope drift" };
  const result = await resolveSubagentLaunchContract({ agent: input.agent, cwd: input.cwd, task: input.task, context: input.context, output: false,
    outputSchema: schema, model: input.model, thinking: input.thinking, artifacts: input.artifacts, mission: input.mission, runId: input.requestId, capabilityCeiling });
  if (!result.ok) return { ok: false, error: `final-reviewer base preflight 失败:${result.message}` };
  const contract = result.contract;
  if (contract.mission !== false) return { ok: false, error: "final-reviewer resolved mission=false drift" };
  const trustedBundledSource = contract.agent.source === "project" || contract.agent.source === "package";
  if (!trustedBundledSource || path.resolve(contract.agent.filePath) !== path.resolve(expected.agentFile)) return { ok: false, error: `final-reviewer agent source drift:${contract.agent.source} (${contract.agent.filePath})` };
  const effectiveModel = contract.model === `${expected.model}:${expected.effort}` ? expected.model : contract.model;
  if (contract.runId !== input.requestId || contract.context !== "fresh" || effectiveModel !== expected.model || contract.thinking !== expected.effort
    || path.resolve(contract.roots.cwd) !== path.resolve(expected.cwd) || contract.roots.outputPath !== undefined) return { ok: false, error: "final-reviewer resolved model/effort/context/cwd/output=false drift" };
  const effective = contract.tools.effectiveAllowlist.filter((tool: string) => tool !== "structured_output").sort();
  const internal = contract.tools.internalTools ?? [];
  const auditTools = (contract.tools.capabilityAudit?.effectiveTools ?? []).filter((tool: string) => tool !== "structured_output").sort();
  const forbidden = [...contract.tools.effectiveAllowlist, ...internal].filter((tool: string) => ["intercom", "contact_supervisor", "subagent", "bash", "write", "edit"].includes(tool));
  if (JSON.stringify(effective) !== JSON.stringify([...FINAL_REVIEWER_TOOLS].sort()) || JSON.stringify(auditTools) !== JSON.stringify([...FINAL_REVIEWER_TOOLS].sort())
    || JSON.stringify(internal) !== JSON.stringify(["structured_output"]) || forbidden.length > 0) return { ok: false, error: `final-reviewer effective capability drift:${[...contract.tools.effectiveAllowlist, ...internal].join(",")}` };
  const trusted = (expected.trustedRuntimeExtensions ?? pinnedPiSubagentsRuntimeExtensionPaths(expected.cwd)).map((file) => path.resolve(file)).sort();
  const actual = (contract.tools.runtimeExtensions ?? []).map((file: string) => path.resolve(file)).sort();
  if (trusted.length !== 1 || !contract.tools.disableAmbientExtensions || contract.tools.capabilityAudit?.extensionsDenied !== true
    || JSON.stringify(actual) !== JSON.stringify(trusted) || contract.tools.configuredExtensions.length > 0 || contract.tools.toolExtensionPaths.length > 0
    || contract.tools.effectiveMcpTools.length > 0) return { ok: false, error: "final-reviewer pinned runtime extension/MCP capability drift" };
  if (typeof contract.launchContractDigest !== "string" || !/^[0-9a-f]{64}$/.test(contract.launchContractDigest)) return { ok: false, error: "final-reviewer base launchContractDigest missing" };
  const projection: FinalReviewerBaseProjection = {
    runId: contract.runId,
    agent: { source: contract.agent.source, filePath: path.resolve(contract.agent.filePath) },
    context: contract.context,
    model: effectiveModel,
    thinking: contract.thinking,
    roots: { cwd: path.resolve(contract.roots.cwd), outputPath: null },
    effectiveTools: [...contract.tools.effectiveAllowlist].sort(), internalTools: [...internal],
    configuredExtensions: [...contract.tools.configuredExtensions], runtimeExtensions: [...actual].map((file) => path.resolve(file)),
    toolExtensionPaths: [...contract.tools.toolExtensionPaths], effectiveMcpTools: [...contract.tools.effectiveMcpTools],
    disableAmbientExtensions: contract.tools.disableAmbientExtensions === true,
    capabilityAudit: { effectiveTools: [...(contract.tools.capabilityAudit?.effectiveTools ?? [])].sort(), extensionsDenied: contract.tools.capabilityAudit?.extensionsDenied === true },
    capabilityCeiling: { allowedTools: [...capabilityCeiling.allowedTools], allowedAgents: [...capabilityCeiling.allowedAgents], denyExtensions: capabilityCeiling.denyExtensions === true, sources: [...capabilityCeiling.sources].sort() },
    outputSchema: schema,
    mission: false,
  };
  return { ok: true, baseLaunchContractDigest: contract.launchContractDigest, basePreflightProjection: projection, basePreflightProjectionDigest: finalReviewerBaseProjectionDigest(projection) };
}

export async function validatePersistedFinalReviewerPublicPreflight(
  input: any,
  expected: SplitterLaunchExpectation,
  persisted: FinalReviewerBaseProjection,
  apis?: FinalReviewerPreflightApis,
): Promise<FinalReviewerBasePreflightResult> {
  const session = "persisted-final-review-public-recompute";
  const result = await validateFinalReviewerBasePreflight(input, { sessionManager: { getSessionId: () => session } }, expected, apis ?? {
    ...(await splitterPreflightApis()),
    resolveCurrentSubagentCapabilityCeiling: () => persisted.capabilityCeiling,
  });
  if (!result.ok) return result;
  if (canonicalProjectionJson(result.basePreflightProjection) !== canonicalProjectionJson(persisted)) return { ok: false, error: "persisted final-review public projection differs from fresh pinned resolver" };
  return result;
}

/** Compatibility alias for task-01 callers; result semantics are explicitly base-only. */
export const validateSplitterCapabilityPreflight = validateSplitterBasePreflight;
