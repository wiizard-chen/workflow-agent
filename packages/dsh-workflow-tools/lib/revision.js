/**
 * revision-core — DSH lane PRD revision kernel.
 *
 * Pure deterministic state/journal/hashing primitives for the E42 DSH PRD
 * (.workflow/workflow-agent-c2b.38.5/prd.md). This module owns the immutable
 * revision transaction state machine; it does NOT write Beads, create Git
 * commits, materialize tasks, or switch delivery pointers (later tasks own
 * those authorities).
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { readJson, sha256File } from "./fsutil.js";

export const REVISION_SCHEMA_VERSION = 1;

export const REVISION_STATES = [
  "requested",
  "quiescing",
  "awaiting-decision-record",
  "candidate-generating",
  "candidate-reviewing",
  "awaiting-approval",
  "approved",
  "applying",
  "applied-awaiting-continue",
  "cancelled-awaiting-continue",
  "successor-created",
  "application-failed",
  "quiesce-failed",
  "rejected",
  "abandoned",
];

/** States that do not block a new revision transaction. */
export const SETTLED_STATES = new Set([
  "applied-awaiting-continue",
  "cancelled-awaiting-continue",
  "successor-created",
  "rejected",
  "abandoned",
]);

export const TRANSITIONS = {
  requested: ["quiescing", "rejected", "abandoned"],
  quiescing: ["awaiting-decision-record", "quiesce-failed"],
  "awaiting-decision-record": ["candidate-generating", "cancelled-awaiting-continue", "successor-created", "rejected", "abandoned"],
  "candidate-generating": ["candidate-reviewing", "awaiting-decision-record", "successor-created", "abandoned"],
  "candidate-reviewing": ["awaiting-approval", "awaiting-decision-record", "candidate-generating", "rejected", "abandoned"],
  "awaiting-approval": ["approved", "awaiting-decision-record", "candidate-generating", "rejected", "abandoned"],
  approved: ["applying", "abandoned"],
  applying: ["applied-awaiting-continue", "application-failed"],
  "application-failed": ["applying", "awaiting-decision-record", "abandoned"],
  "quiesce-failed": ["awaiting-decision-record", "abandoned"],
  "applied-awaiting-continue": [],
  "cancelled-awaiting-continue": [],
  "successor-created": [],
  rejected: [],
  abandoned: [],
};

export const CONTROLLER_STATE = {
  requested: "awaiting-human:prd-revision",
  quiescing: "quiescing",
  "awaiting-decision-record": "awaiting-human:prd-decision",
  "candidate-generating": "candidate-generating",
  "candidate-reviewing": "candidate-reviewing",
  "awaiting-approval": "awaiting-human:revision-approval",
  approved: "revision-approved",
  applying: "applying",
  "applied-awaiting-continue": "revision-approved-awaiting-continue",
  "cancelled-awaiting-continue": "revision-cancelled-awaiting-continue",
  "successor-created": "superseded-awaiting-close",
  "application-failed": "awaiting-human:revision-application-failed",
  "quiesce-failed": "awaiting-human:revision-quiesce-failed",
  rejected: "revision-rejected",
  abandoned: "revision-abandoned",
};

export class RevisionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "RevisionError";
    this.code = code;
    this.details = details;
  }
}

export function revisionDir(repo, epicId, config) {
  return path.join(repo, config.resultsRoot, epicId, "revisions");
}

function indexPath(dir) {
  return path.join(dir, "index.json");
}

function transactionPath(dir, requestId) {
  if (!/^rev-[A-Za-z0-9_-]+$/.test(requestId)) {
    throw new RevisionError("INVALID_REQUEST_ID", `Invalid revision request id: ${requestId}`, { requestId });
  }
  return path.join(dir, `${requestId}.json`);
}

export function canonicalJson(value) {
  const seen = new Set();
  const encode = (input) => {
    if (input === null || typeof input !== "object") return input;
    if (seen.has(input)) throw new RevisionError("NON_CANONICAL_JSON", "cyclic values cannot be canonicalized");
    seen.add(input);
    try {
      if (Array.isArray(input)) return input.map(encode);
      const out = {};
      for (const key of Object.keys(input).sort()) out[key] = encode(input[key]);
      return out;
    } finally {
      seen.delete(input);
    }
  };
  return JSON.stringify(encode(value));
}

export function sha256Json(value) {
  return crypto.createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function sha256Text(text) {
  return crypto.createHash("sha256").update(String(text ?? "")).digest("hex");
}

function atomicWriteJson(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}`);
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

function ensureIndex(dir, epicId) {
  const file = indexPath(dir);
  const current = readJson(file);
  if (current?.schemaVersion === REVISION_SCHEMA_VERSION && current.epicId === epicId) return current;
  const next = {
    schemaVersion: REVISION_SCHEMA_VERSION,
    epicId,
    activeRequestId: null,
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWriteJson(file, next);
  return next;
}

function ensureTransactionRecord(dir, requestId, epicId, reason, evidence, createdAt) {
  const file = transactionPath(dir, requestId);
  const current = readJson(file);
  if (current?.schemaVersion === REVISION_SCHEMA_VERSION && current.requestId === requestId && current.epicId === epicId) {
    return current;
  }
  const record = {
    schemaVersion: REVISION_SCHEMA_VERSION,
    requestId,
    epicId,
    state: "requested",
    createdAt,
    updatedAt: createdAt,
    reason: String(reason ?? "").slice(0, 4000),
    evidence: Array.isArray(evidence) ? evidence.slice(0, 100) : [],
    stateHistory: [],
    decisionRecordSha256: null,
    bundleSha256: null,
    quiescedHead: null,
    journalSha256: null,
  };
  atomicWriteJson(file, record);
  return record;
}

export function createRevisionRequest({ repo, epicId, reason, evidence = [], config }) {
  if (!repo || !epicId) throw new RevisionError("BAD_ARGS", "repo and epicId are required");
  const dir = revisionDir(repo, epicId, config);
  const index = ensureIndex(dir, epicId);
  if (index.activeRequestId) {
    const active = readJson(transactionPath(dir, index.activeRequestId));
    const state = active?.state ?? "unknown";
    if (!SETTLED_STATES.has(state)) {
      throw new RevisionError("ACTIVE_REVISION_EXISTS", `Epic ${epicId} already has active revision ${index.activeRequestId} (${state})`, { requestId: index.activeRequestId, state });
    }
  }
  const createdAt = new Date().toISOString();
  const requestId = `rev-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
  const record = ensureTransactionRecord(dir, requestId, epicId, reason, evidence, createdAt);
  index.activeRequestId = requestId;
  index.updatedAt = createdAt;
  atomicWriteJson(indexPath(dir), index);
  return readTransaction({ repo, epicId, requestId, config });
}

export function readTransaction({ repo, epicId, requestId, config }) {
  if (!repo || !epicId || !requestId) throw new RevisionError("BAD_ARGS", "repo, epicId and requestId are required");
  const record = readJson(transactionPath(revisionDir(repo, epicId, config), requestId));
  if (!record) throw new RevisionError("REVISION_NOT_FOUND", `Revision transaction not found: ${requestId}`, { requestId });
  return record;
}

export function transitionRevision({ repo, epicId, requestId, to, from = undefined, actor = "human", reason = "", fields = {}, config }) {
  const dir = revisionDir(repo, epicId, config);
  const file = transactionPath(dir, requestId);
  const before = readJson(file);
  if (!before) throw new RevisionError("REVISION_NOT_FOUND", `Revision transaction not found: ${requestId}`, { requestId });
  if (from !== undefined && before.state !== from) {
    throw new RevisionError("STALE_REVISION", `Expected revision state ${from}, actual ${before.state}`, { requestId, expected: from, actual: before.state });
  }
  const allowed = TRANSITIONS[before.state] ?? [];
  if (!allowed.includes(to)) {
    throw new RevisionError("ILLEGAL_TRANSITION", `Revision cannot transition ${before.state} -> ${to}`, { requestId, from: before.state, to, allowed });
  }
  const now = new Date().toISOString();
  const next = {
    ...before,
    state: to,
    updatedAt: now,
    stateHistory: [
      ...(before.stateHistory ?? []),
      { from: before.state, to, at: now, actor, reason: String(reason ?? "").slice(0, 2000) },
    ],
    ...fields,
  };
  atomicWriteJson(file, next);
  const readback = readJson(file);
  if (readback?.state !== to) {
    throw new RevisionError("READBACK_FAILED", `Revision state readback failed after ${to}`, { requestId });
  }
  if (SETTLED_STATES.has(to)) {
    const index = ensureIndex(dir, epicId);
    if (index.activeRequestId === requestId) {
      index.activeRequestId = null;
      index.updatedAt = now;
      atomicWriteJson(indexPath(dir), index);
    }
  }
  return readback;
}

export function patchRevisionFields({ repo, epicId, requestId, fields, config }) {
  const file = transactionPath(revisionDir(repo, epicId, config), requestId);
  const before = readJson(file);
  if (!before) throw new RevisionError("REVISION_NOT_FOUND", `Revision transaction not found: ${requestId}`, { requestId });
  const next = { ...before, ...fields, updatedAt: new Date().toISOString() };
  atomicWriteJson(file, next);
  return readJson(file);
}

export function activeRevision({ repo, epicId, config }) {
  const dir = revisionDir(repo, epicId, config);
  const index = readJson(indexPath(dir));
  if (!index?.activeRequestId) return null;
  const record = readJson(transactionPath(dir, index.activeRequestId));
  if (!record || SETTLED_STATES.has(record.state)) return null;
  return record;
}

export function revisionStatus({ repo, epicId, config }) {
  const active = activeRevision({ repo, epicId, config });
  return {
    epicId,
    active,
    controllerState: active ? CONTROLLER_STATE[active.state] ?? active.state : "no-active-revision",
    nextAction: nextActionFor(active),
  };
}

export function nextActionFor(active) {
  if (!active) return { kind: "start", command: "/revise", summary: "No active PRD revision transaction" };
  const actions = {
    requested: { kind: "quiesce", command: "/revise quiesce", summary: "Quiesce active work before drafting a decision record" },
    quiescing: { kind: "wait", command: "/revise status", summary: "Quiesce is in progress" },
    "awaiting-decision-record": { kind: "decide", command: "/revise decision", summary: "Review/edit and confirm the Decision Record" },
    "candidate-generating": { kind: "wait", command: "/revise status", summary: "Revision candidate is being generated" },
    "candidate-reviewing": { kind: "wait", command: "/revise status", summary: "Fresh revision reviewer is running" },
    "awaiting-approval": { kind: "approve", command: "wf_revision_apply", summary: "Human must approve the exact Revision Bundle" },
    approved: { kind: "apply", command: "wf_revision_apply", summary: "Apply the approved Revision Bundle" },
    applying: { kind: "wait", command: "/revise status", summary: "Revision application is in progress" },
    "applied-awaiting-continue": { kind: "continue", command: "/revise continue", summary: "Approved revision applied; continue lane execution" },
    "cancelled-awaiting-continue": { kind: "continue", command: "/revise continue", summary: "No-Change confirmed; continue lane execution" },
    "successor-created": { kind: "close", command: "/revise status", summary: "Original epic is superseded-awaiting-close" },
    "application-failed": { kind: "recover", command: "/revise recover", summary: "Recover from last verified journal phase" },
    "quiesce-failed": { kind: "attention", command: "/revise status", summary: "Quiesce could not prove a safe boundary" },
    rejected: { kind: "start", command: "/revise", summary: "Candidate rejected; start a new revision transaction" },
    abandoned: { kind: "start", command: "/revise", summary: "Candidate abandoned; start a new revision transaction" },
  };
  return actions[active.state] ?? { kind: "unknown", command: "/revise status", summary: active.state };
}

export function hashRevisionBundle({ fromPrdPath, toPrdPath, decisionRecordSha256, quiescedHead, taskDisposition, patchDisposition, generation }) {
  return sha256Json({
    schema: "revision-bundle-v1",
    fromPrdSha256: fromPrdPath ? sha256File(fromPrdPath) : null,
    toPrdSha256: toPrdPath ? sha256File(toPrdPath) : null,
    decisionRecordSha256,
    quiescedHead,
    taskDisposition: taskDisposition ?? [],
    patchDisposition: patchDisposition ?? [],
    generation: generation ?? null,
  });
}
