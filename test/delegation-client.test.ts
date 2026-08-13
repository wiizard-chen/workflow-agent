import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { delegateForeground, DelegationClientError, type DelegationRequest } from "../extensions/workflow/delegation-client.ts";
import { loadDelegationApi, type DelegationPublicApi } from "../extensions/workflow/project-pane-api.ts";

const api: DelegationPublicApi = {
  SUBAGENT_DELEGATION_REQUEST_EVENT: "request",
  SUBAGENT_DELEGATION_STARTED_EVENT: "started",
  SUBAGENT_DELEGATION_UPDATE_EVENT: "update",
  SUBAGENT_DELEGATION_RESPONSE_EVENT: "response",
  SUBAGENT_DELEGATION_CANCEL_EVENT: "cancel",
  resolveSubagentLaunchContract: async () => ({
    ok: true,
    contract: { skills: { requested: [] }, launchContractSystemPrompt: "base prompt" },
  }),
  bindResolvedSubagentDelegationLaunchProof: (request, contract, input) => {
    Object.defineProperty(request as object, Symbol.for("test.launch-proof"), { value: { contract, input } });
    return request;
  },
};

class Bus {
  handlers = new Map<string, Set<(data: unknown) => void>>();
  emitted: Array<{ channel: string; data: unknown }> = [];
  on(channel: string, handler: (data: unknown) => void): () => void {
    const set = this.handlers.get(channel) ?? new Set();
    set.add(handler);
    this.handlers.set(channel, set);
    return () => set.delete(handler);
  }
  emit(channel: string, data: unknown): void {
    this.emitted.push({ channel, data });
    for (const handler of [...(this.handlers.get(channel) ?? [])]) handler(data);
  }
  listenerCount(): number { return [...this.handlers.values()].reduce((sum, set) => sum + set.size, 0); }
}

function request(): DelegationRequest {
  return {
    requestId: "request-1", ownerRunId: "owner-1", nodeId: "node-1", agent: "pi-workflow.dev",
    task: "task", context: "fresh", cwd: "/tmp/repo", model: "provider/model", thinking: "high",
    result: { kind: "structured", schema: { type: "object" } },
  };
}

const same = { requestId: "request-1", ownerRunId: "owner-1", nodeId: "node-1" };

test("exact public loader validates the pinned delegation event contract", async (t) => {
  const packageRoot = path.resolve(".pi/git/github.com/wiizard-chen/pi-subagents");
  try {
    const loaded = await loadDelegationApi({ sourceProjectRoot: process.cwd(), explicitRoot: packageRoot });
    assert.equal(loaded.SUBAGENT_DELEGATION_REQUEST_EVENT, "prompt-template:subagent:request");
  } catch (error) {
    if (/delegation launch-proof APIs missing/.test(String(error))) t.skip("current repository pin predates the uncommitted launch-proof API");
    else throw error;
  }
  await assert.rejects(loadDelegationApi({
    sourceProjectRoot: process.cwd(), explicitRoot: packageRoot,
    importer: async (specifier) => ({
      ...await import(specifier),
      SUBAGENT_DELEGATION_REQUEST_EVENT: "private:event",
    }),
  }), /delegation API mismatch/);
});

test("emits exactly one structured request and returns correlated started\/update\/response", async () => {
  const bus = new Bus();
  bus.on(api.SUBAGENT_DELEGATION_REQUEST_EVENT, () => {
    queueMicrotask(() => {
      bus.emit(api.SUBAGENT_DELEGATION_STARTED_EVENT, same);
      bus.emit(api.SUBAGENT_DELEGATION_UPDATE_EVENT, { ...same, runId: "child-1", currentTool: "read" });
      bus.emit(api.SUBAGENT_DELEGATION_RESPONSE_EVENT, {
        ...same, status: "completed", runId: "child-1", agent: "pi-workflow.dev", model: "provider/model:high", thinking: "high",
        launchContractDigest: "a".repeat(64), result: { kind: "structured", value: {} },
        usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1, toolCalls: 1, durationMs: 10 },
      });
    });
  });
  const receipt = await delegateForeground(bus as any, api, request(), { timeoutMs: 1000 });
  assert.equal(bus.emitted.filter((entry) => entry.channel === "request").length, 1);
  const emittedRequest = bus.emitted.find((entry) => entry.channel === "request")?.data as DelegationRequest;
  const bound = (emittedRequest as any)[Symbol.for("test.launch-proof")];
  assert.deepEqual(bound.contract, { skills: { requested: [] }, launchContractSystemPrompt: "base prompt" });
  assert.equal(bound.input.task, "task");
  assert.deepEqual(bound.input.outputSchema, { type: "object" });
  assert.equal(receipt.started?.requestId, "request-1");
  assert.equal(receipt.updates.length, 1);
  assert.equal(receipt.response.runId, "child-1");
  assert.equal(bus.listenerCount(), 1, "only the test request handler remains");
});

test("fails closed on same-request correlation mismatch and unsubscribes", async () => {
  const bus = new Bus();
  bus.on("request", () => queueMicrotask(() => bus.emit("started", { ...same, ownerRunId: "attacker" })));
  await assert.rejects(
    delegateForeground(bus as any, api, request(), { timeoutMs: 1000 }),
    (error: unknown) => error instanceof DelegationClientError && error.code === "CORRELATION_MISMATCH",
  );
  assert.equal(bus.listenerCount(), 1);
});

test("ignores unrelated requests but rejects terminal response before started", async () => {
  const bus = new Bus();
  bus.on("request", () => queueMicrotask(() => {
    bus.emit("started", { requestId: "other", ownerRunId: "owner-x", nodeId: "node-x" });
    bus.emit("response", { ...same, status: "completed" });
  }));
  await assert.rejects(
    delegateForeground(bus as any, api, request(), { timeoutMs: 1000 }),
    (error: unknown) => error instanceof DelegationClientError && error.code === "RESPONSE_BEFORE_STARTED",
  );
});

test("rejects invalid_request responses that omit ownerRunId/nodeId", async () => {
  const bus = new Bus();
  bus.on("request", () => queueMicrotask(() => bus.emit("response", { requestId: "request-1", status: "invalid_request", error: "bad" })));
  await assert.rejects(
    delegateForeground(bus as any, api, request(), { timeoutMs: 1000 }),
    (error: unknown) => error instanceof DelegationClientError && error.code === "CORRELATION_MISMATCH",
  );
});

test("already-aborted signal rejects without emitting request", async () => {
  const bus = new Bus();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    delegateForeground(bus as any, api, request(), { timeoutMs: 1000, signal: controller.signal }),
    (error: unknown) => error instanceof DelegationClientError && error.code === "DELEGATION_ABORTED"
      && error.details.requestEmitted === false,
  );
  assert.equal(bus.emitted.filter((entry) => entry.channel === "request").length, 0);
  assert.equal(bus.emitted.filter((entry) => entry.channel === "cancel").length, 0);
  assert.equal(bus.listenerCount(), 0);
});

test("response mismatch after valid start/update preserves conservative emitted child evidence", async () => {
  const bus = new Bus();
  bus.on("request", () => queueMicrotask(() => {
    bus.emit("started", same);
    bus.emit("update", { ...same, runId: "child-owned", currentTool: "edit", recentTools: [{ tool: "edit", args: "x" }] });
    bus.emit("response", { ...same, ownerRunId: "attacker", status: "failed", runId: "child-owned" });
  }));
  await assert.rejects(delegateForeground(bus as any, api, request(), { timeoutMs: 1000 }), (error: unknown) => {
    assert.ok(error instanceof DelegationClientError);
    assert.equal(error.code, "CORRELATION_MISMATCH");
    assert.equal(error.details.requestEmitted, true);
    assert.deepEqual(error.details.observedChildRunIds, ["child-owned"]);
    assert.equal((error.details.updates as unknown[]).length, 1);
    return true;
  });
});

test("emit throw is conservatively reported as attempted emission", async () => {
  const bus = new Bus();
  bus.on("request", () => { throw new Error("listener failed after observation"); });
  await assert.rejects(delegateForeground(bus as any, api, request(), { timeoutMs: 1000 }), (error: unknown) => {
    assert.ok(error instanceof DelegationClientError);
    assert.equal(error.code, "REQUEST_EMIT_FAILED");
    assert.equal(error.details.requestEmitted, true);
    return true;
  });
});

test("timeout emits exact cancellation and unsubscribes", async () => {
  const bus = new Bus();
  await assert.rejects(
    delegateForeground(bus as any, api, request(), { timeoutMs: 10 }),
    (error: unknown) => error instanceof DelegationClientError && error.code === "DELEGATION_TIMEOUT",
  );
  const cancels = bus.emitted.filter((entry) => entry.channel === "cancel");
  assert.deepEqual(cancels.map((entry) => entry.data), [same]);
  assert.equal(bus.listenerCount(), 0);
});
