import * as path from "node:path";
import { loadPinnedPiSubagentsPublicApi, pinnedPiSubagentsRuntimeExtensionPaths } from "./project-pane-api.ts";

const CAPABILITY_REGISTRY_KEY = "pi-subagents.capability-ceiling.v1";
const PLAN_CEILING_SOURCE = "pi-workflow-plan";
const SPLITTER_CEILING_SOURCE = "pi-workflow-splitter";

export const PLAN_ADVISORY_TOOLS = [
  "read", "grep", "find", "ls",
  "web_search", "fetch_content", "get_search_content", "source_check",
] as const;
export const SPLITTER_TOOLS = ["read", "grep", "find", "ls"] as const;
export const SPLITTER_AGENTS = ["pi-workflow.splitter"] as const;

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
  output: string;
  model: string;
  effort: string;
  trustedRuntimeExtensions?: readonly string[];
}

export interface SplitterPreflightApis {
  resolveCurrentSubagentCapabilityCeiling(sessionId: string): any;
  resolveSubagentLaunchContract(input: any): Promise<any> | any;
}

async function splitterPreflightApis(): Promise<SplitterPreflightApis> {
  const [{ resolveCurrentSubagentCapabilityCeiling }, { resolveSubagentLaunchContract }] = await Promise.all([
    importPiSubagentsApi("capability-ceiling"), importPiSubagentsApi("preflight"),
  ]);
  return { resolveCurrentSubagentCapabilityCeiling, resolveSubagentLaunchContract };
}

/** Public preflight seam for task-02; validates the actual resolved package child. */
export async function validateSplitterCapabilityPreflight(input: any, ctx: any, expected: SplitterLaunchExpectation, apis?: SplitterPreflightApis): Promise<string | undefined> {
  const currentSessionId = sessionId(ctx);
  if (!currentSessionId) return "无法验证 splitter launch contract:缺少 sessionId";
  const { resolveCurrentSubagentCapabilityCeiling, resolveSubagentLaunchContract } = apis ?? await splitterPreflightApis();
  const capabilityCeiling = resolveCurrentSubagentCapabilityCeiling(currentSessionId);
  if (JSON.stringify(capabilityCeiling?.allowedTools) !== JSON.stringify([...SPLITTER_TOOLS].sort())
    || JSON.stringify(capabilityCeiling?.allowedAgents) !== JSON.stringify([...SPLITTER_AGENTS])
    || capabilityCeiling?.denyExtensions !== true || !capabilityCeiling?.sources?.includes(SPLITTER_CEILING_SOURCE)) {
    return "splitter dedicated capability ceiling 未生效";
  }
  if (input?.agent !== "pi-workflow.splitter" || input?.context !== "fresh"
    || path.resolve(String(input?.cwd || "")) !== path.resolve(expected.cwd)
    || path.resolve(String(input?.output || "")) !== path.resolve(expected.output)
    || input?.model !== expected.model || input?.thinking !== expected.effort) {
    return "splitter agent/model/effort/context/cwd/output envelope drift";
  }
  const result = await resolveSubagentLaunchContract({
    agent: input.agent, cwd: input.cwd, task: typeof input.task === "string" ? input.task : undefined,
    context: input.context, output: input.output, model: input.model, thinking: input.thinking, capabilityCeiling,
  });
  if (!result.ok) return `splitter preflight 失败:${result.message}`;
  const contract = result.contract;
  if (contract.agent.source !== "project" || path.resolve(contract.agent.filePath) !== path.resolve(expected.agentFile)) {
    return `splitter agent source drift:${contract.agent.source} (${contract.agent.filePath})`;
  }
  const effectiveModel = contract.model === `${expected.model}:${expected.effort}` ? expected.model : contract.model;
  if (contract.context !== "fresh" || effectiveModel !== expected.model || contract.thinking !== expected.effort
    || path.resolve(contract.roots.cwd) !== path.resolve(expected.cwd) || path.resolve(contract.roots.outputPath || "") !== path.resolve(expected.output)) {
    return "splitter resolved model/effort/context/cwd/output drift";
  }
  const effective = contract.tools.effectiveAllowlist.filter((tool: string) => tool !== "structured_output").sort();
  const internal = contract.tools.internalTools ?? [];
  const forbidden = [...contract.tools.effectiveAllowlist, ...internal].filter((tool: string) => ["intercom", "contact_supervisor", "subagent", "bash", "write", "edit"].includes(tool));
  const auditTools = (contract.tools.capabilityAudit?.effectiveTools ?? []).filter((tool: string) => tool !== "structured_output").sort();
  if (JSON.stringify(effective) !== JSON.stringify([...SPLITTER_TOOLS].sort())
    || JSON.stringify(auditTools) !== JSON.stringify([...SPLITTER_TOOLS].sort())
    || internal.some((tool: string) => tool !== "structured_output") || forbidden.length > 0) {
    return `splitter effective capability drift:${[...contract.tools.effectiveAllowlist, ...internal].join(",")}`;
  }
  const trustedRuntimeExtensions = (expected.trustedRuntimeExtensions ?? pinnedPiSubagentsRuntimeExtensionPaths(expected.cwd))
    .map((file) => path.resolve(file)).sort();
  const actualRuntimeExtensions = (contract.tools.runtimeExtensions ?? []).map((file: string) => path.resolve(file)).sort();
  if (!contract.tools.disableAmbientExtensions || contract.tools.capabilityAudit?.extensionsDenied !== true
    || JSON.stringify(actualRuntimeExtensions) !== JSON.stringify(trustedRuntimeExtensions)
    || contract.tools.configuredExtensions.length > 0 || contract.tools.toolExtensionPaths.length > 0 || contract.tools.effectiveMcpTools.length > 0) {
    return "splitter extensions/MCP capability drift";
  }
  return undefined;
}
