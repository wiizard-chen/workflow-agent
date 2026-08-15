/**
 * bd — thin wrapper over the beads (`bd`) CLI, ported from
 * `extensions/bd.ts` (pi line). Host-agnostic: every call funnels through
 * `bdExec` and always passes `--dolt-auto-commit on` so Dolt writes are
 * visible across processes/worktrees (verified bd 1.1.0 behavior, see
 * DECISION_LOG.md).
 */
import { spawnSync } from "node:child_process";

export const bdExec = (repo, args, opts = {}) => {
  const full = ["--dolt-auto-commit", "on", "-C", repo, ...args];
  const r = spawnSync("bd", full, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: opts.timeoutMs ?? 120_000,
  });
  return { code: r.status ?? -1, stdout: r.stdout || "", stderr: r.stderr || "" };
};

function requireOk(r, label) {
  if (r.code !== 0) throw new Error(`bd ${label} failed (code ${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
}

function parseJson(r, label) {
  requireOk(r, label);
  let out = r.stdout.trim();
  if (!out) return [];
  // bd sometimes emits warnings on stdout before the JSON; skip to the first
  // '[' or '{'.
  let start = -1;
  for (let i = 0; i < out.length; i++) {
    if (out[i] === "[" || out[i] === "{") { start = i; break; }
  }
  if (start > 0) out = out.slice(start);
  try {
    return JSON.parse(out);
  } catch (e) {
    throw new Error(`bd ${label} returned non-JSON (parse failed): ${e.message}\n--- stdout ---\n${out.slice(0, 500)}`);
  }
}

export function children(repo, parentId) {
  return parseJson(bdExec(repo, ["children", parentId, "--json"]), "children");
}

export function ready(repo) {
  return parseJson(bdExec(repo, ["ready", "--json"]), "ready");
}

/** Ready tasks only — `bd ready` includes the parent epic; MUST filter. */
export function readyTasks(repo) {
  return ready(repo).filter((i) => i.issue_type === "task");
}

export function blocked(repo) {
  const raw = parseJson(bdExec(repo, ["blocked", "--json"]), "blocked");
  return (raw || []).map((e) => ({
    id: String(e.id ?? e.issue_id ?? ""),
    title: String(e.title ?? ""),
    blockers: Array.isArray(e.blockers) ? e.blockers.map(String) : Array.isArray(e.blocked_by) ? e.blocked_by.map(String) : [],
  }));
}

export function show(repo, id) {
  const parsed = parseJson(bdExec(repo, ["show", id, "--json"]), "show");
  if (parsed && parsed.error) throw new Error(`bd show ${id}: ${parsed.error}`);
  const issue = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!issue) throw new Error(`bd show ${id}: no issue returned`);
  return issue;
}

export function create(repo, opts) {
  const args = ["create", opts.title];
  if (opts.type) args.push("--type", opts.type);
  if (opts.parent) args.push("--parent", opts.parent);
  if (opts.priority !== undefined) args.push("--priority", String(opts.priority));
  if (opts.description) args.push("--description", opts.description);
  if (opts.design) args.push("--design", opts.design);
  if (opts.acceptance) args.push("--acceptance", opts.acceptance);
  if (opts.notes) args.push("--notes", opts.notes);
  if (opts.labels && opts.labels.length) args.push("--labels", opts.labels.join(","));
  args.push("--json");
  const parsed = parseJson(bdExec(repo, args), "create");
  if (!parsed.id) throw new Error(`bd create returned no id: ${JSON.stringify(parsed)}`);
  return parsed.id;
}

export function update(repo, id, opts) {
  const args = ["update", id];
  if (opts.status) args.push("--status", opts.status);
  if (opts.title !== undefined) args.push("--title", opts.title);
  if (opts.priority !== undefined) args.push("--priority", String(opts.priority));
  if (opts.assignee !== undefined) args.push("--assignee", opts.assignee);
  if (opts.description !== undefined) args.push("--description", opts.description);
  if (opts.addLabel) args.push("--add-label", opts.addLabel);
  if (opts.removeLabel) args.push("--remove-label", opts.removeLabel);
  if (opts.setMetadata && typeof opts.setMetadata === "object") {
    for (const [key, value] of Object.entries(opts.setMetadata)) {
      args.push("--set-metadata", `${key}=${String(value)}`);
    }
  }
  requireOk(bdExec(repo, args), "update");
}

/** Atomic claim: status=in_progress AND assignee. Returns false on conflict. */
export function claim(repo, id, agent) {
  const r = bdExec(repo, ["update", id, "--claim", "--assignee", agent]);
  return r.code === 0;
}

/** Transition an already-assigned role into in_progress (bd --claim rejects
 *  same-role claims). */
export function claimAssignedRole(repo, id, agent) {
  const r = bdExec(repo, ["update", id, "--status", "in_progress", "--assignee", agent]);
  return r.code === 0;
}

export function assign(repo, id, agent) {
  requireOk(bdExec(repo, ["assign", id, agent]), "assign");
}

export function close(repo, id, reason) {
  const args = ["close", id];
  if (reason) args.push("--reason", reason);
  requireOk(bdExec(repo, args), "close");
}

export function reopen(repo, id) {
  requireOk(bdExec(repo, ["reopen", id]), "reopen");
  requireOk(bdExec(repo, ["update", id, "--assignee", ""]), "reopen unassign");
}

export function comment(repo, id, text) {
  requireOk(bdExec(repo, ["comment", id, text]), "comment");
}

export function latestComment(repo, id) {
  try {
    const parsed = parseJson(bdExec(repo, ["comments", id, "--json"]), "comments");
    if (!Array.isArray(parsed) || parsed.length === 0) return "";
    const last = parsed[parsed.length - 1];
    return String(last.body ?? last.text ?? last.comment ?? last.content ?? "").trim();
  } catch (_e) { return ""; }
}

export function depAdd(repo, dependent, dependency, type = "blocks") {
  requireOk(bdExec(repo, ["dep", "add", dependent, dependency, "--type", type]), "dep add");
}

export function dependencyEdges(repo, issueIds) {
  if (issueIds.length === 0) return [];
  const values = parseJson(bdExec(repo, ["dep", "list", ...issueIds, "--type", "blocks", "--json"]), "dep list");
  return values.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("bd dep list returned invalid edge");
    if (typeof value.issue_id !== "string" || !value.issue_id || typeof value.depends_on_id !== "string" || !value.depends_on_id || value.type !== "blocks") {
      throw new Error(`bd dep list returned invalid blocking edge: ${JSON.stringify(value)}`);
    }
    return { issue_id: value.issue_id, depends_on_id: value.depends_on_id, type: "blocks" };
  });
}

export function list(repo, opts = {}) {
  const args = ["list", "--json"];
  if (opts.all) args.push("--all");
  if (opts.limit !== undefined) args.push("--limit", String(opts.limit));
  if (opts.parent) args.push("--parent", opts.parent);
  if (opts.status) args.push("--status", opts.status);
  if (opts.type) args.push("--type", opts.type);
  return parseJson(bdExec(repo, args), "list");
}
