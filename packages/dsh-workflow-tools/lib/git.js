/** Deterministic git facts used by the controlled tools' hard gates. */
import { spawnSync } from "node:child_process";

function run(repo, args) {
  return spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30_000,
  });
}

export function gitHead(repo) {
  const r = run(repo, ["rev-parse", "HEAD"]);
  if (r.status !== 0) throw new Error(`git rev-parse HEAD failed: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

export function commitExists(repo, sha) {
  return run(repo, ["cat-file", "-e", `${sha}^{commit}`]).status === 0;
}

/** True when `sha` is an ancestor of (or equal to) HEAD. */
export function isAncestorOfHead(repo, sha) {
  return run(repo, ["merge-base", "--is-ancestor", sha, "HEAD"]).status === 0;
}

/** Number of commits in from..to. */
export function revCount(repo, from, to) {
  const r = run(repo, ["rev-list", "--count", `${from}..${to}`]);
  if (r.status !== 0) throw new Error(`git rev-list --count failed: ${r.stderr.trim()}`);
  return parseInt(r.stdout.trim(), 10);
}

/** Porcelain status; pathspecs narrow the view (":!.workflow" excludes artifacts). */
export function gitStatusPorcelain(repo, pathspecs = []) {
  const r = run(repo, ["status", "--porcelain", "--", ...pathspecs]);
  return r.stdout;
}

/** Binary-safe plain diff from..to (stdout), or throw. */
export function gitDiff(repo, from, to) {
  const r = run(repo, ["diff", "--binary", from, to]);
  if (r.status !== 0) throw new Error(`git diff failed: ${r.stderr.trim()}`);
  return r.stdout;
}

/** Stage pathspec and commit; returns new HEAD or throws. */
export function gitAddAndCommit(repo, pathspec, message) {
  const a = run(repo, ["add", "-A", "--", pathspec]);
  if (a.status !== 0) throw new Error(`git add failed: ${a.stderr.trim()}`);
  const c = run(repo, ["commit", "-m", message]);
  if (c.status !== 0) throw new Error(`git commit failed: ${c.stderr.trim() || c.stdout.trim()}`);
  return gitHead(repo);
}
