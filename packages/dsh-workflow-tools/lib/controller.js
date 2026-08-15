/**
 * revision-controller — controller commit, current-pointer switch, No-Change
 * and successor-epic flows for DSH lane PRD revisions.
 *
 * Git authority: only portable revision files may enter the controller commit.
 * Runtime journals, chat evidence, provisional patches, and arbitrary code
 * changes are rejected.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as bd from "./bd.js";
import { writeImmutableDecisionRecord } from "./decision-record.js";
import { gitHead } from "./git.js";
import { sha256File } from "./fsutil.js";
import {
  patchRevisionFields,
  readTransaction,
  RevisionError,
  sha256Json,
  transitionRevision,
} from "./revision.js";

export { RevisionError };

function sh(cmd, args, cwd, allowFailure = false) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
  if (!allowFailure && r.status !== 0) {
    throw new RevisionError("GIT_COMMAND_FAILED", `${cmd} ${args[0] ?? ""} failed: ${(r.stderr || r.stdout || `exit ${r.status}`).trim().slice(0, 2000)}`, { cwd, args, status: r.status });
  }
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

export function portableRoot(repo, epicId) {
  return path.join(repo, ".workflow", epicId);
}

export function currentPointerPath(repo, epicId) {
  return path.join(portableRoot(repo, epicId), "current-revision.json");
}

function statusRelPaths(lines) {
  return [...new Set(lines
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.slice(3).trim().replace(/^"|"$/g, ""))
    .filter(Boolean))];
}

export function controllerDiff({ repo, epicId }) {
  const status = sh("git", ["-C", repo, "status", "--porcelain=v1", "--untracked-files=all", "--", "."]);
  const lines = status.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const all = statusRelPaths(lines);
  const portable = `.workflow/${epicId}/`;
  const runtime = `.workflow/dsh/${epicId}/`;
  const allowed = all.filter((rel) => rel.startsWith(portable));
  const disallowed = all.filter((rel) => !rel.startsWith(portable) && !rel.startsWith(runtime) && !rel.startsWith(".beads/"));
  return { all, allowed, disallowed, portable };
}

export function assertControllerDiff({ repo, epicId }) {
  const diff = controllerDiff({ repo, epicId });
  if (diff.disallowed.length > 0) {
    throw new RevisionError("CONTROLLER_DIFF_REJECTED", `Controller commit may only contain ${diff.portable} files; disallowed paths: ${diff.disallowed.join(", ")}`, diff);
  }
  return diff;
}

export function writeCurrentRevisionPointer({ repo, epicId, requestId, revisionNumber, prdSha256, bundleSha256, controllerCommit = null, config }) {
  const file = currentPointerPath(repo, epicId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const pointer = {
    schemaVersion: 1,
    epicId,
    revisionNumber,
    requestId,
    prdSha256,
    bundleSha256,
    controllerCommit,
    switchedAt: new Date().toISOString(),
  };
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(pointer, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  patchRevisionFields({ repo, epicId, requestId, fields: { currentPointerSha256: sha256File(file) }, config });
  return pointer;
}

export function createControllerCommit({ repo, epicId, requestId, message, config }) {
  assertControllerDiff({ repo, epicId });
  const portable = portableRoot(repo, epicId);
  if (fs.existsSync(portable) === false) {
    throw new RevisionError("CONTROLLER_EMPTY", `No portable revision files at ${portable}`, { portable });
  }
  const before = gitHead(repo);
  sh("git", ["-C", repo, "add", "-A", "--", portable]);
  sh("git", ["-C", repo, "commit", "-m", message || `wf: apply PRD revision (bundle=${String(requestId).slice(0, 16)})`]);
  const after = gitHead(repo);
  const readback = sh("git", ["-C", repo, "show", "--name-only", "--format=", after]);
  const committedPaths = readback.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  if (committedPaths.some((rel) => !rel.startsWith(`.workflow/${epicId}/`))) {
    throw new RevisionError("CONTROLLER_COMMIT_READBACK_FAILED", "Controller commit contains non-portable paths", { committedPaths });
  }
  const afterDiff = controllerDiff({ repo, epicId });
  if (afterDiff.allowed.length > 0 || afterDiff.disallowed.length > 0) {
    throw new RevisionError("CONTROLLER_COMMIT_DIRTY", "Worktree is dirty after controller commit", { before, after, afterDiff });
  }
  return { commitSha: after, committedPaths, before };
}

export function completeNoChange({ repo, epicId, requestId, decisionRecord, config }) {
  const tx = readTransaction({ repo, epicId, requestId, config });
  if (!["awaiting-decision-record", "candidate-reviewing", "awaiting-approval"].includes(tx.state)) {
    throw new RevisionError("ILLEGAL_NO_CHANGE", `No-Change is only allowed from decision/candidate states, current=${tx.state}`, { requestId, state: tx.state });
  }
  const record = { ...decisionRecord, recommendation: "no-change" };
  const written = writeImmutableDecisionRecord({ repo, epicId, requestId, record, config });
  const next = transitionRevision({
    repo,
    epicId,
    requestId,
    to: "cancelled-awaiting-continue",
    actor: "human",
    reason: `No-Change confirmed;decision sha=${written.sha256}`,
    fields: { decisionRecordSha256: written.sha256, bundleSha256: null },
    config,
  });
  return { state: next.state, decision: written };
}

export function createSuccessorEpic({ repo, predecessorEpicId, requestId, title, problemStatement, prdMarkdown, baselineSha, bundleSha256, config }) {
  if (!/^[0-9a-f]{40}$/.test(baselineSha)) {
    throw new RevisionError("BAD_SUCCESSOR_BASELINE", "Successor Git baseline must be an exact 40-hex SHA", { baselineSha });
  }
  const tx = readTransaction({ repo, epicId: predecessorEpicId, requestId, config });
  const successorId = bd.create(repo, {
    title,
    type: "epic",
    parent: tx.epicId,
    priority: 2,
    description: problemStatement,
    labels: ["wf:successor-epic", "wf:prd-revision"],
  });
  bd.update(repo, successorId, {
    setMetadata: {
      "workflow.predecessorEpicId": predecessorEpicId,
      "workflow.successorBundleSha256": bundleSha256,
      "workflow.successorBaselineSha": baselineSha,
    },
  });
  const prdPath = path.join(portableRoot(repo, successorId), "prd.md");
  fs.mkdirSync(path.dirname(prdPath), { recursive: true });
  fs.writeFileSync(prdPath, prdMarkdown, { mode: 0o600 });
  transitionRevision({
    repo,
    epicId: predecessorEpicId,
    requestId,
    to: "successor-created",
    actor: "human",
    reason: `Successor epic ${successorId} created on baseline ${baselineSha}`,
    fields: {
      successorEpicId: successorId,
      successorBaselineSha: baselineSha,
      successorBundleSha256: bundleSha256,
    },
    config,
  });
  return {
    successorId,
    prdPath,
    prdSha256: sha256File(prdPath),
    successorPlanSha256: sha256Json({ predecessorEpicId, successorId, baselineSha, bundleSha256, requestId }),
  };
}
