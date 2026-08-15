/**
 * revision-quiesce — bounded safe-boundary quiesce and provisional evidence
 * capture for DSH lane PRD revisions.
 *
 * Quiesce never resets/cleans/stashes/reverts. Dirty work is captured as an
 * immutable provisional patch plus manifest; the worktree stays exactly as it
 * was so a human can inspect and decide. An active lane run that cannot be
 * proved terminated fails the quiesce.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { sha256File } from "./fsutil.js";
import * as git from "./git.js";
import { revisionDir, RevisionError } from "./revision.js";

export { RevisionError };

function sh(cmd, args, cwd, allowFailure = false) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 300_000 });
  if (!allowFailure && r.status !== 0) {
    throw new RevisionError("GIT_COMMAND_FAILED", `${cmd} ${args[0] ?? ""} failed: ${(r.stderr || r.stdout || `exit ${r.status}`).trim().slice(0, 2000)}`, { cwd, args, status: r.status });
  }
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function scheduleGatePath(repo, epicId, config) {
  return path.join(revisionDir(repo, epicId, config), "schedule-gate.json");
}

export function activeRunPath(repo, epicId, config) {
  return path.join(repo, config.resultsRoot, epicId, "runs", "active-run.json");
}

export function assertScheduleOpen(repo, epicId, config) {
  const file = scheduleGatePath(repo, epicId, config);
  if (!fs.existsSync(file)) return;
  let gate;
  try {
    gate = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new RevisionError("QUIESCE_GATE_CORRUPT", `Schedule gate cannot be parsed: ${file}`, { file });
  }
  if (gate?.closed === true) {
    throw new RevisionError("SCHEDULING_CLOSED", `Scheduling is closed for revision ${gate.requestId ?? "unknown"}`, gate);
  }
}

export function closeScheduleGate(repo, epicId, requestId, config) {
  const file = scheduleGatePath(repo, epicId, config);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const value = {
    schemaVersion: 1,
    closed: true,
    requestId,
    closedAt: new Date().toISOString(),
  };
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  return value;
}

export function reopenScheduleGate(repo, epicId, config) {
  const file = scheduleGatePath(repo, epicId, config);
  if (fs.existsSync(file)) fs.rmSync(file, { force: true });
}

function statusLines(repo) {
  return git.gitStatusPorcelain(repo, ["."])
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => {
      const rel = line.slice(3).trim().replace(/^"|"$/g, "");
      return !rel.startsWith(".workflow/") && !rel.startsWith(".beads/");
    });
}

function changedFiles(lines) {
  return [...new Set(lines.map((line) => line.slice(3).trim().replace(/^"|"$/g, "")).filter(Boolean))];
}

function provisionalDir(repo, epicId, requestId, config) {
  return path.join(revisionDir(repo, epicId, config), requestId, "provisional-patches");
}

export function inspectActiveRun(repo, epicId, config) {
  const file = activeRunPath(repo, epicId, config);
  if (!fs.existsSync(file)) return { exists: false, alive: false, record: null };
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { exists: true, alive: false, record: null, danger: "active-run-corrupt" };
  }
  const alive = processAlive(Number(record?.pid));
  return { exists: true, alive, record, danger: alive ? "active-run-alive" : "active-run-stale" };
}

export function captureProvisionalEvidence({ repo, epicId, requestId, config }) {
  const active = inspectActiveRun(repo, epicId, config);
  if (active.alive) {
    throw new RevisionError("QUIESCE_UNSAFE", `Active lane run ${active.record?.runId ?? "?"} is still alive (pid ${active.record?.pid}); cannot prove a safe boundary`, active);
  }
  if (active.danger === "active-run-corrupt") {
    throw new RevisionError("QUIESCE_UNSAFE", "active-run.json exists but cannot be parsed", active);
  }

  const dir = provisionalDir(repo, epicId, requestId, config);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const baseline = git.gitHead(repo);
  const lines = statusLines(repo);
  const changed = changedFiles(lines);
  const patches = [];
  if (changed.length > 0) {
    const patchName = `provisional-${baseline.slice(0, 12)}.patch`;
    const patchFile = path.join(dir, patchName);
    const diff = sh("git", ["-C", repo, "diff", "--binary", baseline]);
    if (diff.status !== 0) throw new RevisionError("PATCH_CAPTURE_FAILED", `git diff failed for provisional patch: ${diff.stderr.trim().slice(0, 2000)}`);
    fs.writeFileSync(patchFile, diff.stdout, { mode: 0o600 });
    const manifestFile = path.join(dir, `${patchName}.manifest.json`);
    const manifest = {
      schemaVersion: 1,
      requestId,
      baseline,
      capturedAt: new Date().toISOString(),
      statusLines: lines,
      changed,
      patch: patchFile,
      patchSha256: sha256File(patchFile),
      disposition: "reference-only",
    };
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
    patches.push(manifest);
  }

  const evidence = {
    schemaVersion: 1,
    requestId,
    epicId,
    capturedAt: new Date().toISOString(),
    baseline,
    head: baseline,
    activeRun: active.exists ? { stale: !active.alive, record: active.record } : null,
    dirty: changed.length > 0,
    changed,
    patches,
    worktreePreserved: true,
  };
  const evidenceFile = path.join(revisionDir(repo, epicId, config), requestId, "quiesce-evidence.json");
  fs.writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2) + "\n", { mode: 0o600 });
  return evidence;
}

export function runQuiesce({ repo, epicId, requestId, config }) {
  closeScheduleGate(repo, epicId, requestId, config);
  let evidence;
  try {
    evidence = captureProvisionalEvidence({ repo, epicId, requestId, config });
  } catch (error) {
    throw error;
  }
  return { ok: true, evidence };
}
