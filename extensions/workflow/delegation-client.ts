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
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<DelegationReceipt> {
  const timeoutMs = options.timeoutMs ?? request.timeoutMs ?? 30 * 60_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new DelegationClientError("INVALID_TIMEOUT", `Invalid delegation timeout:${timeoutMs}`);
  const updates: DelegationUpdate[] = [];
  let started: DelegationStarted | undefined;
  let settled = false;
  let timeout: NodeJS.Timeout | undefined;
  const unsubscribers: Array<() => void> = [];

  return await new Promise<DelegationReceipt>((resolve, reject) => {
    const cleanup = (): void => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
      options.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error): void => { cleanup(); reject(error); };
    const cancel = (): void => api && events.emit(api.SUBAGENT_DELEGATION_CANCEL_EVENT, {
      requestId: request.requestId, ownerRunId: request.ownerRunId, nodeId: request.nodeId,
    });
    const onAbort = (): void => {
      cancel();
      fail(new DelegationClientError("DELEGATION_ABORTED", `Delegation ${request.requestId} was aborted`));
    };
    const subscribe = (channel: string, handler: (data: unknown) => void): void => {
      unsubscribers.push(events.on(channel, handler));
    };

    subscribe(api.SUBAGENT_DELEGATION_STARTED_EVENT, (data) => {
      const actual = identity(data);
      if (actual.requestId !== request.requestId) return;
      if (!exactIdentity(data, request)) {
        fail(new DelegationClientError("CORRELATION_MISMATCH", "Delegation started identity mismatch", { expected: request, actual }));
        return;
      }
      if (started) {
        fail(new DelegationClientError("DUPLICATE_STARTED", `Delegation ${request.requestId} emitted started twice`));
        return;
      }
      started = data as DelegationStarted;
    });

    subscribe(api.SUBAGENT_DELEGATION_UPDATE_EVENT, (data) => {
      const actual = identity(data);
      if (actual.requestId !== request.requestId) return;
      if (!exactIdentity(data, request)) {
        fail(new DelegationClientError("CORRELATION_MISMATCH", "Delegation update identity mismatch", { expected: request, actual }));
        return;
      }
      if (!started) {
        fail(new DelegationClientError("UPDATE_BEFORE_STARTED", `Delegation ${request.requestId} updated before started`));
        return;
      }
      updates.push(data as DelegationUpdate);
    });

    subscribe(api.SUBAGENT_DELEGATION_RESPONSE_EVENT, (data) => {
      const item = record(data);
      const actual = identity(data);
      if (actual.requestId !== request.requestId) return;
      if (!exactIdentity(data, request)) {
        fail(new DelegationClientError("CORRELATION_MISMATCH", "Delegation response identity mismatch", { expected: request, actual }));
        return;
      }
      if (item?.status !== "invalid_request" && !started) {
        fail(new DelegationClientError("RESPONSE_BEFORE_STARTED", `Delegation ${request.requestId} responded before started`));
        return;
      }
      cleanup();
      resolve({ started, updates, response: data as DelegationResponse });
    });

    options.signal?.addEventListener("abort", onAbort, { once: true });
    timeout = setTimeout(() => {
      cancel();
      fail(new DelegationClientError("DELEGATION_TIMEOUT", `Delegation ${request.requestId} exceeded ${timeoutMs}ms`));
    }, timeoutMs);
    try {
      events.emit(api.SUBAGENT_DELEGATION_REQUEST_EVENT, request);
    } catch (error) {
      fail(new DelegationClientError("REQUEST_EMIT_FAILED", `Cannot emit delegation request:${(error as Error).message}`));
    }
  });
}
