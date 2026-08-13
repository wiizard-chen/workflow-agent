import type { EventBus } from "@earendil-works/pi-coding-agent";
import type { DelegationPublicApi } from "./project-pane-api.ts";

export interface DelegationRequest {
  requestId: string;
  ownerRunId: string;
  nodeId: string;
  agent: string;
  task: string;
  context: "fresh" | "fork";
  cwd: string;
  model?: string;
  thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  timeoutMs?: number;
  turnBudget?: { maxTurns: number; graceTurns?: number };
  toolBudget?: { soft?: number; hard: number; block?: string[] | "*" };
  skill?: string | string[] | boolean;
  artifacts?: boolean;
  mission?: false;
  result: { kind: "text" } | { kind: "structured"; schema: Record<string, unknown> };
}

export interface DelegationStarted {
  requestId: string;
  ownerRunId: string;
  nodeId: string;
}

export interface DelegationUpdate extends DelegationStarted {
  runId?: string;
  currentTool?: string;
  currentToolArgs?: string;
  recentOutput?: string;
  recentOutputLines?: string[];
  recentTools?: Array<{ tool: string; args: string }>;
  model?: string;
  toolCount?: number;
  durationMs?: number;
  tokens?: number;
}

export interface DelegationResponse {
  requestId: string;
  ownerRunId?: string;
  nodeId?: string;
  status: string;
  error?: string;
  runId?: string;
  agent?: string;
  model?: string;
  thinking?: string;
  exitCode?: number;
  launchContractDigest?: string;
  result?: { kind: "text"; text: string } | { kind: "structured"; value: unknown };
  usage?: {
    input: number; output: number; cacheRead: number; cacheWrite: number; cost: number;
    turns: number; toolCalls: number; durationMs: number;
  };
}

export interface DelegationReceipt {
  started?: DelegationStarted;
  updates: DelegationUpdate[];
  response: DelegationResponse;
}

export class DelegationClientError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "DelegationClientError";
    this.code = code;
    this.details = details;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function identity(value: unknown): { requestId?: string; ownerRunId?: string; nodeId?: string } {
  const item = record(value);
  return {
    requestId: typeof item?.requestId === "string" ? item.requestId : undefined,
    ownerRunId: typeof item?.ownerRunId === "string" ? item.ownerRunId : undefined,
    nodeId: typeof item?.nodeId === "string" ? item.nodeId : undefined,
  };
}

function exactIdentity(value: unknown, request: DelegationRequest): boolean {
  const actual = identity(value);
  return actual.requestId === request.requestId
    && actual.ownerRunId === request.ownerRunId
    && actual.nodeId === request.nodeId;
}

/**
 * Emit exactly one public structured delegation request and await its terminal
 * foreground response. Listeners are installed before emit and always removed.
 */
export async function delegateForeground(
  events: EventBus,
  api: DelegationPublicApi,
  request: DelegationRequest,
  options: { timeoutMs?: number; signal?: AbortSignal; sessionId?: string } = {},
): Promise<DelegationReceipt> {
  const canonicalRequest = structuredClone(request);
  const timeoutMs = options.timeoutMs ?? canonicalRequest.timeoutMs ?? 30 * 60_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new DelegationClientError("INVALID_TIMEOUT", `Invalid delegation timeout:${timeoutMs}`);
  const updates: DelegationUpdate[] = [];
  let started: DelegationStarted | undefined;
  let settled = false;
  let timeout: NodeJS.Timeout | undefined;
  let requestEmitted = false;
  const unsubscribers: Array<() => void> = [];

  return await new Promise<DelegationReceipt>((resolve, reject) => {
    const cleanup = (): void => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
      options.signal?.removeEventListener("abort", onAbort);
    };
    const evidence = (relevantPayload?: unknown): Record<string, unknown> => ({
      requestEmitted,
      ...(started ? { started } : {}),
      updates: [...updates],
      observedChildRunIds: [...new Set([
        ...updates.map((update) => update.runId),
        typeof record(relevantPayload)?.runId === "string" ? record(relevantPayload)!.runId as string : undefined,
      ].filter((value): value is string => !!value))],
      ...(relevantPayload === undefined ? {} : { relevantPayload }),
    });
    const fail = (error: Error): void => { cleanup(); reject(error); };
    const clientFailure = (code: string, message: string, relevantPayload?: unknown): void =>
      fail(new DelegationClientError(code, message, evidence(relevantPayload)));
    const cancel = (): void => api && events.emit(api.SUBAGENT_DELEGATION_CANCEL_EVENT, {
      requestId: canonicalRequest.requestId, ownerRunId: canonicalRequest.ownerRunId, nodeId: canonicalRequest.nodeId,
    });
    const onAbort = (): void => {
      cancel();
      clientFailure("DELEGATION_ABORTED", `Delegation ${canonicalRequest.requestId} was aborted`);
    };
    const subscribe = (channel: string, handler: (data: unknown) => void): void => {
      unsubscribers.push(events.on(channel, handler));
    };

    subscribe(api.SUBAGENT_DELEGATION_STARTED_EVENT, (data) => {
      const actual = identity(data);
      if (actual.requestId !== canonicalRequest.requestId) return;
      if (!exactIdentity(data, canonicalRequest)) {
        clientFailure("CORRELATION_MISMATCH", "Delegation started identity mismatch", data);
        return;
      }
      if (started) {
        clientFailure("DUPLICATE_STARTED", `Delegation ${canonicalRequest.requestId} emitted started twice`, data);
        return;
      }
      started = data as DelegationStarted;
    });

    subscribe(api.SUBAGENT_DELEGATION_UPDATE_EVENT, (data) => {
      const actual = identity(data);
      if (actual.requestId !== canonicalRequest.requestId) return;
      if (!exactIdentity(data, canonicalRequest)) {
        clientFailure("CORRELATION_MISMATCH", "Delegation update identity mismatch", data);
        return;
      }
      if (!started) {
        clientFailure("UPDATE_BEFORE_STARTED", `Delegation ${canonicalRequest.requestId} updated before started`, data);
        return;
      }
      updates.push(data as DelegationUpdate);
    });

    subscribe(api.SUBAGENT_DELEGATION_RESPONSE_EVENT, (data) => {
      const item = record(data);
      const actual = identity(data);
      if (actual.requestId !== canonicalRequest.requestId) return;
      if (!exactIdentity(data, canonicalRequest)) {
        clientFailure("CORRELATION_MISMATCH", "Delegation response identity mismatch", data);
        return;
      }
      if (item?.status !== "invalid_request" && !started) {
        clientFailure("RESPONSE_BEFORE_STARTED", `Delegation ${canonicalRequest.requestId} responded before started`, data);
        return;
      }
      cleanup();
      resolve({ started, updates, response: data as DelegationResponse });
    });

    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) {
      clientFailure("DELEGATION_ABORTED", `Delegation ${canonicalRequest.requestId} was aborted before request emission`);
      return;
    }
    timeout = setTimeout(() => {
      cancel();
      clientFailure("DELEGATION_TIMEOUT", `Delegation ${canonicalRequest.requestId} exceeded ${timeoutMs}ms`);
    }, timeoutMs);
    void (async () => {
      try {
        if (options.signal?.aborted) {
          clientFailure("DELEGATION_ABORTED", `Delegation ${canonicalRequest.requestId} was aborted before request emission`);
          return;
        }
        const emittedRequest = structuredClone(canonicalRequest);
        const resolver = api.resolveSubagentLaunchContract;
        const createLaunchBridge = api.createResolvedSubagentDelegationBridge;
        if (typeof resolver !== "function" || typeof createLaunchBridge !== "function") {
          throw new Error("Delegation API is missing request-bound launch proof support");
        }
        const capabilityCeiling = typeof api.resolveCurrentSubagentCapabilityCeiling === "function"
          ? api.resolveCurrentSubagentCapabilityCeiling(options.sessionId)
          : undefined;
        const preflightInput = {
          agent: emittedRequest.agent, cwd: emittedRequest.cwd, task: emittedRequest.task, context: emittedRequest.context,
          model: emittedRequest.model, thinking: emittedRequest.thinking,
          ...(emittedRequest.skill !== undefined ? { skill: structuredClone(emittedRequest.skill) } : {}), output: false,
          ...(emittedRequest.result.kind === "structured" ? { outputSchema: structuredClone(emittedRequest.result.schema) } : {}),
          ...(emittedRequest.turnBudget !== undefined ? { turnBudget: structuredClone(emittedRequest.turnBudget) } : {}),
          artifacts: emittedRequest.artifacts, mission: emittedRequest.mission,
          runId: emittedRequest.requestId, capabilityCeiling,
        };
        const preflight = await resolver(preflightInput);
        if (settled || options.signal?.aborted) return;
        if (!preflight?.ok) throw new Error(`Delegation request-bound launch preflight failed:${preflight?.message ?? "unknown"}`);
        const launchBridge = createLaunchBridge(emittedRequest, preflight.contract, preflightInput);
        Object.defineProperty(emittedRequest, "__piSubagentsDelegationBridge", { value: launchBridge, enumerable: false });
        if (settled || options.signal?.aborted) return;
        requestEmitted = true;
        events.emit(api.SUBAGENT_DELEGATION_REQUEST_EVENT, emittedRequest);
      } catch (error) {
        clientFailure("REQUEST_EMIT_FAILED", `Cannot emit delegation request:${(error as Error).message}`, error instanceof Error ? { name: error.name, message: error.message } : String(error));
      }
    })();
  });
}
