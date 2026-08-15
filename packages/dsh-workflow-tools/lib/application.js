/**
 * revision-application — task reconciliation, one Beads decision child per
 * revision transaction, and forward-only Application Journal for DSH lane PRD
 * revisions.
 *
 * Authority split: this module mutates Beads task dispositions and writes
 * runtime/portable specs; controller commit and current-pointer switching are
 * owned by c2b.38.5.7.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as bd from "./bd.js";
import { sha256File, slug } from "./fsutil.js";
import {
  patchRevisionFields,
  readTransaction,
  revisionDir,
  RevisionError,
  sha256Json,
} from "./revision.js";

export { RevisionError };

export const DISPOSITIONS = new Set([
  "carry-forward",
  "reuse-open",
  "superseded",
  "rework-required",
  "removal",
  "migration",
]);

export const DISPOSITION_REQUIRED = {
  "carry-forward": ["taskId", "logicalId"],
  "reuse-open": ["taskId", "logicalId"],
  superseded: ["taskId", "logicalId"],
  "rework-required": ["taskId", "logicalId", "successorTitle", "successorSpec"],
  removal: ["taskId", "logicalId", "successorTitle", "successorSpec"],
  migration: ["taskId", "logicalId", "successorTitle", "successorSpec"],
};

export function taskMarker(bundleSha256, logicalId) {
  return `rev:${String(bundleSha256).slice(0, 16)}:${String(logicalId)}`;
}

export function journalPath(repo, epicId, requestId, config) {
  return path.join(revisionDir(repo, epicId, config), requestId, "application-journal.json");
}

export function startApplicationJournal({ repo, epicId, requestId, config }) {
  const file = journalPath(repo, epicId, requestId, config);
  if (fs.existsSync(file)) {
    throw new RevisionError("JOURNAL_EXISTS", `Application journal already exists: ${file}`, { file });
  }
  const journal = {
    schemaVersion: 1,
    requestId,
    epicId,
    startedAt: new Date().toISOString(),
    phases: [],
  };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(journal, null, 2) + "\n", { mode: 0o600 });
  patchRevisionFields({
    repo,
    epicId,
    requestId,
    fields: { journalSha256: sha256File(file) },
    config,
  });
  return journal;
}

export function recordJournalPhase({ repo, epicId, requestId, phase, ok = true, detail = {}, config }) {
  const file = journalPath(repo, epicId, requestId, config);
  const journal = JSON.parse(fs.readFileSync(file, "utf8"));
  const already = journal.phases.find((entry) => entry.phase === phase);
  if (already) {
    if (already.ok === ok) return already;
    throw new RevisionError("JOURNAL_CONFLICT", `Journal phase ${phase} already recorded with different outcome`, { phase, previous: already.ok, requested: ok });
  }
  const entry = { phase, ok, at: new Date().toISOString(), detail };
  journal.phases.push(entry);
  fs.writeFileSync(file, JSON.stringify(journal, null, 2) + "\n", { mode: 0o600 });
  patchRevisionFields({ repo, epicId, requestId, fields: { journalSha256: sha256File(file) }, config });
  return entry;
}

export function readApplicationJournal({ repo, epicId, requestId, config }) {
  return JSON.parse(fs.readFileSync(journalPath(repo, epicId, requestId, config), "utf8"));
}

export function journalHasPhase(repo, epicId, requestId, phase, config) {
  const journal = readApplicationJournal({ repo, epicId, requestId, config });
  return journal.phases.some((entry) => entry.phase === phase && entry.ok === true);
}

export function validateDispositionPlan({ requestId, bundleSha256, dispositions }) {
  if (!Array.isArray(dispositions) || dispositions.length === 0) {
    throw new RevisionError("BAD_DISPOSITION_PLAN", "dispositions must be a non-empty array");
  }
  const seen = new Set();
  const normalized = dispositions.map((item, index) => {
    if (!item || typeof item !== "object") throw new RevisionError("BAD_DISPOSITION_PLAN", `disposition ${index} must be an object`);
    const disposition = item.disposition;
    if (!DISPOSITIONS.has(disposition)) throw new RevisionError("BAD_DISPOSITION_PLAN", `unknown disposition ${String(disposition)}`, { disposition });
    for (const key of DISPOSITION_REQUIRED[disposition]) {
      if (item[key] === undefined || item[key] === null || item[key] === "") {
        throw new RevisionError("BAD_DISPOSITION_PLAN", `${disposition} requires ${key}`);
      }
    }
    const taskId = String(item.taskId);
    const logicalId = String(item.logicalId);
    const marker = taskMarker(bundleSha256, logicalId);
    if (seen.has(marker)) throw new RevisionError("BAD_DISPOSITION_PLAN", `duplicate revision marker: ${marker}`);
    seen.add(marker);
    return {
      disposition,
      taskId,
      logicalId,
      marker,
      dependsOn: Array.isArray(item.dependsOn) ? item.dependsOn.map(String) : [],
      reason: String(item.reason ?? ""),
      successorTitle: item.successorTitle === undefined ? undefined : String(item.successorTitle),
      successorSpec: item.successorSpec === undefined ? undefined : String(item.successorSpec),
    };
  });
  return { requestId, bundleSha256, dispositions: normalized };
}

export function ensureRevisionDecision({ repo, epicId, requestId, config }) {
  const tx = readTransaction({ repo, epicId, requestId, config });
  if (tx.decisionIssueId) return tx.decisionIssueId;
  const id = bd.create(repo, {
    title: `PRD revision decision: ${requestId}`,
    type: "decision",
    parent: epicId,
    priority: 2,
    description: `One decision child per revision transaction. Request: ${requestId}`,
    labels: ["wf:prd-revision"],
  });
  bd.update(repo, id, {
    setMetadata: {
      "workflow.revisionRequestId": requestId,
      "workflow.revisionPhase": tx.state,
    },
  });
  patchRevisionFields({ repo, epicId, requestId, fields: { decisionIssueId: id }, config });
  bd.comment(repo, id, `revision transaction ${requestId} state=${tx.state}`);
  return id;
}

function portableSpecDir(repo, epicId, generation, config) {
  return path.join(repo, ".workflow", epicId, "subtasks", `generation-${String(generation).padStart(4, "0")}`);
}

function findTaskByMarker(repo, marker) {
  const items = bd.list(repo, { all: true, limit: 0 });
  for (const item of items) {
    if (item?.metadata?.["workflow.revisionMarker"] === marker) return item;
  }
  return null;
}

function maybeInjectFailure(label) {
  const failAfter = Number(process.env.WF_REVISION_FAIL_AFTER ?? -1);
  if (!Number.isInteger(failAfter) || failAfter < 0) return;
  maybeInjectFailure.counter = (maybeInjectFailure.counter ?? 0) + 1;
  if (maybeInjectFailure.counter === failAfter) {
    throw new RevisionError("INJECTED_APPLICATION_FAILURE", `Injected failure after ${label}`, { label, counter: maybeInjectFailure.counter });
  }
}

export function materializeTaskDispositions({ repo, epicId, requestId, bundleSha256, dispositions, generation = 2, config }) {
  const plan = validateDispositionPlan({ requestId, bundleSha256, dispositions });
  ensureRevisionDecision({ repo, epicId, requestId, config });
  if (fs.existsSync(journalPath(repo, epicId, requestId, config)) === false) {
    startApplicationJournal({ repo, epicId, requestId, config });
  }
  const created = [];
  const disposed = [];
  const reused = [];
  const createdByMarker = new Map();

  for (const item of plan.dispositions) {
    const existing = bd.show(repo, item.taskId);
    if (item.disposition === "carry-forward") {
      if (existing.status !== "closed") throw new RevisionError("DISPOSITION_CONFLICT", `${item.taskId} must be closed for carry-forward`, { taskId: item.taskId, status: existing.status });
      bd.update(repo, item.taskId, {
        setMetadata: {
          "workflow.disposition": "carry-forward",
          "workflow.revisionMarker": item.marker,
          "workflow.prdRevisionBundleSha256": bundleSha256,
        },
      });
      maybeInjectFailure("carry-forward");
      disposed.push({ taskId: item.taskId, disposition: item.disposition, marker: item.marker });
    } else if (item.disposition === "reuse-open") {
      if (existing.status !== "open") throw new RevisionError("DISPOSITION_CONFLICT", `${item.taskId} must be open for reuse-open`, { taskId: item.taskId, status: existing.status });
      bd.update(repo, item.taskId, {
        setMetadata: {
          "workflow.disposition": "reuse-open",
          "workflow.revisionMarker": item.marker,
          "workflow.prdRevisionBundleSha256": bundleSha256,
        },
      });
      maybeInjectFailure("reuse-open");
      disposed.push({ taskId: item.taskId, disposition: item.disposition, marker: item.marker });
    } else if (item.disposition === "superseded") {
      bd.close(repo, item.taskId, `Superseded by approved PRD revision bundle ${bundleSha256}`);
      bd.update(repo, item.taskId, {
        setMetadata: {
          "workflow.disposition": "superseded",
          "workflow.revisionMarker": item.marker,
          "workflow.prdRevisionBundleSha256": bundleSha256,
        },
      });
      maybeInjectFailure("superseded");
      disposed.push({ taskId: item.taskId, disposition: item.disposition, marker: item.marker });
    } else {
      const previous = findTaskByMarker(repo, item.marker);
      if (previous) {
        reused.push({ taskId: previous.id, disposition: item.disposition, marker: item.marker });
        createdByMarker.set(item.marker, previous.id);
        continue;
      }
      const dir = portableSpecDir(repo, epicId, generation, config);
      fs.mkdirSync(dir, { recursive: true });
      const specPath = path.join(dir, `${item.logicalId}-${slug(item.successorTitle)}.md`);
      fs.writeFileSync(specPath, item.successorSpec, { mode: 0o600 });
      const successorId = bd.create(repo, {
        title: item.successorTitle,
        type: "task",
        parent: epicId,
        priority: 2,
        description: `Created by PRD revision ${requestId};disposition=${item.disposition};spec=${specPath}`,
        labels: ["wf:prd-revision"],
      });
      bd.update(repo, successorId, {
        setMetadata: {
          "workflow.disposition": item.disposition,
          "workflow.revisionMarker": item.marker,
          "workflow.prdRevisionBundleSha256": bundleSha256,
          "workflow.replacesTaskId": item.taskId,
        },
      });
      maybeInjectFailure(item.disposition);
      created.push({ taskId: successorId, disposition: item.disposition, marker: item.marker, specPath });
      createdByMarker.set(item.marker, successorId);
    }
  }
  recordJournalPhase({ repo, epicId, requestId, phase: "tasks-materialized", config });

  for (const item of plan.dispositions) {
    for (const logicalDep of item.dependsOn) {
      const depMarker = taskMarker(bundleSha256, logicalDep);
      const depTaskId = createdByMarker.get(depMarker);
      const childTaskId = createdByMarker.get(item.marker);
      if (depTaskId && childTaskId) {
        bd.depAdd(repo, childTaskId, depTaskId);
        maybeInjectFailure("dependency");
      }
    }
  }
  recordJournalPhase({ repo, epicId, requestId, phase: "dependencies-materialized", config });

  const decisionIssueId = readTransaction({ repo, epicId, requestId, config }).decisionIssueId;
  if (decisionIssueId) {
    const readback = bd.show(repo, decisionIssueId);
    if (readback.id !== decisionIssueId) throw new RevisionError("BEADS_READBACK_FAILED", "decision issue readback failed");
  }
  recordJournalPhase({ repo, epicId, requestId, phase: "beads-readback-passed", config });

  return {
    requestId,
    bundleSha256,
    decisionIssueId,
    disposed,
    created,
    reused,
    planSha256: sha256Json(plan),
  };
}
