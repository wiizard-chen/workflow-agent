#!/usr/bin/env node
/**
 * dsh-lane — DSH lane runner: the deterministic cockpit backend.
 * Each command = one cockpit button click. No model in the loop except the
 * `run` subcommands (which spawn `dsh --profile workflow` sessions).
 *
 * Usage:
 *   node scripts/dsh-lane.mjs init    <repo> <epicId> [verifyCommand]
 *   node scripts/dsh-lane.mjs run     <repo> <epicId> <role> [--task <id> --spec <p> --baseline <sha> --commit <sha>] "<prompt override>"
 *        roles: split | execute | review | final-review | custom
 *   node scripts/dsh-lane.mjs integrate <repo> <epicId> <taskId> <runId> [--allow a,b]
 *   node scripts/dsh-lane.mjs close    <repo> <epicId> <taskId> <commitSha> [reason]
 *   node scripts/dsh-lane.mjs verify   <repo> <epicId>
 *   node scripts/dsh-lane.mjs finalize <repo> <epicId>
 *   node scripts/dsh-lane.mjs status   <repo> <epicId>
 *   node scripts/dsh-lane.mjs stop     <repo> <epicId>
 *   node scripts/dsh-lane.mjs role-set <repo> <epicId> <role> <provider> <model>
 *   node scripts/dsh-lane.mjs role-list <repo> <epicId>
 */
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as core from "../packages/dsh-workflow-tools/lib/core.js";
import { sha256File, slug } from "../packages/dsh-workflow-tools/lib/fsutil.js";
import { gitHead } from "../packages/dsh-workflow-tools/lib/git.js";
import { ensureEpicWorktree, resolveExistingEpicWorktree } from "../packages/dsh-workflow-tools/lib/epic-worktree.js";
import * as application from "../packages/dsh-workflow-tools/lib/application.js";
import * as controller from "../packages/dsh-workflow-tools/lib/controller.js";
import * as decision from "../packages/dsh-workflow-tools/lib/decision-record.js";
import * as quiesce from "../packages/dsh-workflow-tools/lib/quiesce.js";
import * as revision from "../packages/dsh-workflow-tools/lib/revision.js";

const DSH_BIN = process.env.DSH_BIN || "dsh";
const DSH_PROFILE = process.env.DSH_PROFILE || "workflow";
const CONFIG = { resultsRoot: ".workflow/dsh", defaultAssignee: "pi-workflow.dev" };

const args = process.argv.slice(2);
let [cmd, repo, epicId, ...rest] = args;

const WORKTREE_COMMANDS = new Set([
  "init", "run", "integrate", "close", "verify", "finalize", "split-apply",
  "review-task", "stop", "role-set", "role-list", "revise-request", "revise-quiesce", "revise-decision-write", "revise-review-write", "revise-materialize", "revise-controller-commit", "revise-no-change",
]);

function requireLaneWorktree() {
  if (!repo || !epicId) usage();
  const wt = ensureEpicWorktree(repo, epicId);
  repo = wt.worktreePath;
  return wt;
}

function existingLaneWorktree() {
  if (!repo || !epicId) usage();
  return resolveExistingEpicWorktree(repo, epicId);
}

// Explicit worktree commands for the 3002 shell / launcher.
if (cmd === "worktree-ensure") {
  const wt = requireLaneWorktree();
  console.log(JSON.stringify({ ok: true, ...wt }, null, 2));
  process.exit(0);
}

if (cmd === "worktree-resolve") {
  const wt = existingLaneWorktree();
  console.log(JSON.stringify(wt ? { ok: true, ...wt } : { ok: true, exists: false }, null, 2));
  process.exit(0);
}

if (cmd === "revise-status") {
  const wt = existingLaneWorktree();
  const laneRepo = wt?.worktreePath ?? repo;
  console.log(JSON.stringify(revision.revisionStatus({ repo: laneRepo, epicId, config: CONFIG }), null, 2));
  process.exit(0);
}

if (cmd === "revise-request") {
  requireLaneWorktree();
  const reason = rest[0];
  if (reason === undefined || reason === "") fail("revise-request <reason>");
  const tx = revision.createRevisionRequest({ repo, epicId, reason, config: CONFIG });
  console.log(JSON.stringify({ ok: true, requestId: tx.requestId, state: tx.state, nextAction: revision.nextActionFor(tx) }, null, 2));
  process.exit(0);
}

if (cmd === "revise-quiesce") {
  requireLaneWorktree();
  const [requestId] = rest;
  if (requestId === undefined || requestId === "") fail("revise-quiesce <requestId>");
  const tx = revision.readTransaction({ repo, epicId, requestId, config: CONFIG });
  if (["requested", "quiescing"].includes(tx.state) === false) fail(`quiesce 只允许 requested/quiescing,当前 ${tx.state}`);
  if (tx.state === "requested") revision.transitionRevision({ repo, epicId, requestId, to: "quiescing", actor: "runner", reason: "quiesce start", config: CONFIG });
  try {
    const result = quiesce.runQuiesce({ repo, epicId, requestId, config: CONFIG });
    revision.transitionRevision({ repo, epicId, requestId, to: "awaiting-decision-record", actor: "runner", reason: "quiesce complete", config: CONFIG });
    console.log(JSON.stringify({ ok: true, evidence: result.evidence }, null, 2));
  } catch (error) {
    try {
      revision.transitionRevision({ repo, epicId, requestId, to: "quiesce-failed", actor: "runner", reason: error instanceof Error ? error.message : String(error), config: CONFIG });
    } catch (_e) { /* already settled */ }
    fail(error instanceof Error ? error.message : String(error));
  }
  process.exit(0);
}

if (cmd === "revise-decision-write") {
  requireLaneWorktree();
  const [requestId, file] = rest;
  if (requestId === undefined || file === undefined) fail("revise-decision-write <requestId> <decision.json>");
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  const written = decision.writeImmutableDecisionRecord({ repo, epicId, requestId, record, config: CONFIG });
  console.log(JSON.stringify({ ok: true, path: written.path, sha256: written.sha256 }, null, 2));
  process.exit(0);
}

if (cmd === "revise-review-write") {
  requireLaneWorktree();
  const [requestId, file] = rest;
  if (requestId === undefined || file === undefined) fail("revise-review-write <requestId> <review.json>");
  const result = JSON.parse(fs.readFileSync(file, "utf8"));
  const written = decision.writeReview({ repo, epicId, requestId, result, config: CONFIG });
  console.log(JSON.stringify({ ok: true, path: written.path, sha256: written.sha256 }, null, 2));
  process.exit(0);
}

if (cmd === "revise-materialize") {
  requireLaneWorktree();
  const [requestId, file] = rest;
  if (requestId === undefined || file === undefined) fail("revise-materialize <requestId> <plan.json>");
  const plan = JSON.parse(fs.readFileSync(file, "utf8"));
  const tx = revision.readTransaction({ repo, epicId, requestId, config: CONFIG });
  if (tx.bundleSha256 === null || tx.bundleSha256 === undefined) fail("transaction 尚无 bundleSha256");
  const report = application.materializeTaskDispositions({
    repo,
    epicId,
    requestId,
    bundleSha256: tx.bundleSha256,
    dispositions: plan.dispositions,
    generation: Number(plan.generation ?? 2),
    config: CONFIG,
  });
  console.log(JSON.stringify({ ok: true, ...report }, null, 2));
  process.exit(0);
}

if (cmd === "revise-controller-commit") {
  requireLaneWorktree();
  const [requestId, ...opts] = rest;
  if (requestId === undefined) fail("revise-controller-commit <requestId> [--revision-number N --prd <path> --message <msg>]");
  const opt = (name) => {
    const i = opts.indexOf(name);
    return i >= 0 && i + 1 < opts.length ? opts[i + 1] : undefined;
  };
  const tx = revision.readTransaction({ repo, epicId, requestId, config: CONFIG });
  if (tx.state !== "approved") fail(`controller commit 只允许 approved,当前 ${tx.state}`);
  const revisionNumber = Number(opt("--revision-number") ?? 2);
  const prdPath = opt("--prd");
  const message = opt("--message");
  if (prdPath === undefined) fail("--prd <path> 必须提供(当前批准 PRD 文件)");
  const prdSha256 = sha256File(prdPath);
  if (prdSha256 === undefined) fail(`无法读取 PRD:${prdPath}`);
  revision.transitionRevision({ repo, epicId, requestId, to: "applying", actor: "runner", reason: "controller commit start", config: CONFIG });
  controller.writeCurrentRevisionPointer({
    repo,
    epicId,
    requestId,
    revisionNumber,
    prdSha256,
    bundleSha256: tx.bundleSha256,
    config: CONFIG,
  });
  const commit = controller.createControllerCommit({ repo, epicId, requestId, message, config: CONFIG });
  revision.transitionRevision({
    repo,
    epicId,
    requestId,
    to: "applied-awaiting-continue",
    actor: "runner",
    reason: `controller commit ${commit.commitSha}`,
    fields: { controllerCommitSha: commit.commitSha },
    config: CONFIG,
  });
  console.log(JSON.stringify({ ok: true, ...commit, state: "applied-awaiting-continue" }, null, 2));
  process.exit(0);
}

if (cmd === "revise-no-change") {
  requireLaneWorktree();
  const [requestId, file] = rest;
  if (requestId === undefined || file === undefined) fail("revise-no-change <requestId> <decision.json>");
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  const result = controller.completeNoChange({ repo, epicId, requestId, decisionRecord: record, config: CONFIG });
  console.log(JSON.stringify({ ok: true, state: result.state, decision: result.decision }, null, 2));
  process.exit(0);
}

// All lane mutations/role operations are worktree-rooted.
if (WORKTREE_COMMANDS.has(cmd)) {
  requireLaneWorktree();
}

function usage() {
  console.error(`用法见文件头。未知命令:${cmd}`);
  process.exit(2);
}

function activeRunFile(repo, epicId) {
  return path.join(core.runsDir(repo, epicId, CONFIG), "active-run.json");
}

function readRunRecord(repo, epicId, runId) {
  const f = path.join(core.runsDir(repo, epicId, CONFIG), `${runId}.json`);
  if (!fs.existsSync(f)) return undefined;
  try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (_e) { return undefined; }
}

function fail(msg) {
  console.error(`错误:${msg}`);
  process.exit(1);
}

process.on("uncaughtException", (e) => { console.error(`错误:${e.message}`); process.exit(1); });

/** Extract every top-level balanced {...} JSON block from agent output. */
function extractJsonAll(text) {
  const trimmed = String(text || "").trim();
  const out = [];
  const starts = [];
  for (let i = 0; i < trimmed.length; i++) if (trimmed[i] === "{") starts.push(i);
  for (const s of starts) {
    let depth = 0, inStr = false, esc = false;
    for (let j = s; j < trimmed.length; j++) {
      const ch = trimmed[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          try { out.push(JSON.parse(trimmed.slice(s, j + 1))); } catch (_e) { /* skip */ }
          break;
        }
      }
    }
  }
  return out;
}

/** Audit the DSH session JSONL created inside [startedAt, endedAt] window:
 *  actual provider/model per session + aggregated usage (incl. cacheReadTokens). */
const DSH_SESSION_ROOT = () => path.join(
  process.env.DSH_HOME || path.join(process.env.HOME, ".dsh"),
  process.env.DSH_LANE_SESSIONS ?? "sessions-workflow",
);

function auditSessions(cwd, startedAt, endedAt) {
  const root = DSH_SESSION_ROOT();
  const abs = path.resolve(cwd);
  const projectKey = `--${abs.replace(/^\//, "").split("/").join("-")}--`;
  const projectDir = path.join(root, projectKey);
  if (!fs.existsSync(projectDir)) return undefined;
  const startMs = Date.parse(startedAt) - 5000;
  const endMs = Date.parse(endedAt) + 5000;
  const seen = [];
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  for (const dir of fs.readdirSync(projectDir)) {
    const base = path.join(projectDir, dir);
    const file = fs.existsSync(path.join(base, "session.jsonl.zstd"))
      ? path.join(base, "session.jsonl.zstd")
      : fs.existsSync(path.join(base, "session.jsonl")) ? path.join(base, "session.jsonl") : null;
    if (!file) continue;
    if (!file) continue;
    let raw;
    if (file.endsWith(".zstd")) {
      const r = spawnSync("zstd", ["-dc", file], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
      if (r.status !== 0) continue;
      raw = r.stdout;
    } else if (file.endsWith(".jsonl")) {
      raw = fs.readFileSync(file, "utf8");
    } else {
      continue;
    }
    const lines = raw.split("\n");
    let header = null;
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (e.type === "session") { header = e; break; }
      } catch (_e) { /* skip */ }
    }
    if (!header || header.createdAt < startMs || header.createdAt > endMs) continue;
    const models = new Map();
    for (const line of lines) {
      let e;
      try { e = JSON.parse(line); } catch (_e) { continue; }
      if (e.type === "request/header") {
        const hc = e.data?.header?.config;
        const provider = hc?.provider ?? e.data?.provider;
        const model = hc?.model ?? e.data?.model;
        if (model) {
          const key = `${provider ?? "?"}/${model}`;
          models.set(key, (models.get(key) || 0) + 1);
        }
      }
      const u = e.data?.chunk?.usage;
      if (e.type === "assistant/chunk" && u) {
        usage.inputTokens += u.inputTokens || 0;
        usage.outputTokens += u.outputTokens || 0;
        usage.cacheReadTokens += u.cacheReadTokens || 0;
      }
    }
    seen.push({ sessionId: header.id, createdAt: new Date(header.createdAt).toISOString(), models: Object.fromEntries(models) });
  }
  if (seen.length === 0) return undefined;
  return { sessions: seen, usage };
}
function extractJson(text, role) {
  const candidates = extractJsonAll(text);
  if (candidates.length === 0) return undefined;
  if (role === "final-review") {
    const contract = candidates.find((c) => c && typeof c === "object"
      && typeof c.runId === "string" && ["pass", "fail"].includes(c.verdict)
      && Array.isArray(c.acceptanceChecks));
    if (contract) return contract;
  }
  return candidates.at(-1);
}

// ---------------------------------------------------------------------------
// deterministic commands
// ---------------------------------------------------------------------------
if (cmd === "init") {
  if (!repo || !epicId) usage();
  const r = core.laneInit({ repo, epicId, verifyCommand: rest[0], config: CONFIG });
  console.log(r.text);
  process.exit(0);
}

if (cmd === "close") {
  const [taskId, commitSha, ...reason] = rest;
  if (!taskId || !commitSha) fail("close <taskId> <commitSha> [reason]");
  const r = core.bdTaskClose({ repo, epicId, taskId, commitSha, text: reason.join(" ") || undefined, config: CONFIG });
  console.log(`closed ${taskId}: commit=${r.commitSha} commits=${r.commits}`);
  process.exit(0);
}

if (cmd === "integrate") {
  const [taskId, runId, ...opts] = rest;
  if (!taskId || !runId) fail("integrate <taskId> <runId> [--allow a,b]");
  let allowPaths;
  const ai = opts.indexOf("--allow");
  if (ai >= 0) {
    allowPaths = opts[ai + 1]?.split(",").map((s) => s.trim()).filter(Boolean);
  } else {
    const rec = readRunRecord(repo, epicId, runId);
    allowPaths = Array.isArray(rec?.roleResult?.filesChanged) ? rec.roleResult.filesChanged : undefined;
  }
  const r = core.integrateTask({ repo, epicId, taskId, runId, allowPaths, config: CONFIG });
  console.log(r.text);
  process.exit(0);
}

if (cmd === "split-apply") {
  const candidatesPath = path.join(core.epicResults(repo, epicId, CONFIG), "split-candidates.json");
  if (!fs.existsSync(candidatesPath)) fail("没有 split-candidates.json:先运行 split 产出候选");
  const candidates = JSON.parse(fs.readFileSync(candidatesPath, "utf8"));
  const r = core.splitMaterialize({ repo, epicId, subtasks: candidates.subtasks, config: CONFIG });
  console.log(r.text);
  process.exit(0);
}

if (cmd === "review-task") {
  const [taskId] = rest;
  if (!taskId) fail("review-task <taskId>");
  // 确定性解析 baseline(claim.json)/commit(HEAD)/spec(split manifest 映射)
  const cp = core.claimPath(repo, epicId, taskId, CONFIG);
  if (!fs.existsSync(cp)) fail(`没有 claim.json:${taskId} 必须先 claim`);
  const claim = JSON.parse(fs.readFileSync(cp, "utf8"));
  const manifestPath = path.join(core.epicResults(repo, epicId, CONFIG), "split.json");
  let specPath;
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const entry = (manifest.created ?? []).find((c) => c.id === taskId);
    if (entry) {
      const candidate = path.join(core.epicDir(repo, epicId, CONFIG), "subtasks", `${entry.logicalId}-${slug(entry.title)}.md`);
      specPath = fs.existsSync(candidate) ? candidate : undefined;
    }
  }
  if (!specPath) fail(`找不到 ${taskId} 的规格文件(split manifest 未记录该 task)`);
  const runArgs = ["run", repo, epicId, "review", "--task", taskId, "--baseline", claim.baseline, "--commit", gitHead(repo), "--spec", specPath];
  // 复用 run 命令的进程:直接 spawn 并代理输出
  const child = spawn(process.execPath, [process.argv[1], ...runArgs], { cwd: repo, env: { ...process.env, DSH_BIN }, stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 1));
}

if (cmd === "verify") {
  const r = core.verifyRun({ repo, epicId, config: CONFIG });
  console.log(r.text);
  process.exit(0);
}

if (cmd === "finalize") {
  const r = core.finalizeRun({ repo, epicId, config: CONFIG });
  console.log(r.text);
  process.exit(0);
}

if (cmd === "status") {
  const wt = existingLaneWorktree();
  const laneRoot = wt?.worktreePath ?? repo;
  const lanePath = core.lanePath(laneRoot, epicId, CONFIG);
  const lane = fs.existsSync(lanePath) ? JSON.parse(fs.readFileSync(lanePath, "utf8")) : null;
  const runsDir = core.runsDir(laneRoot, epicId, CONFIG);
  const runs = fs.existsSync(runsDir)
    ? fs.readdirSync(runsDir).filter((f) => f.endsWith(".json") && f !== "active-run.json").map((f) => JSON.parse(fs.readFileSync(path.join(runsDir, f), "utf8")))
    : [];
  const active = fs.existsSync(activeRunFile(laneRoot, epicId)) ? JSON.parse(fs.readFileSync(activeRunFile(laneRoot, epicId), "utf8")) : undefined;
  const children = JSON.parse(JSON.stringify(core.bdQuery({ repo: laneRoot, epicId, action: "children" })));
  console.log(JSON.stringify({ lane, activeRun: active ?? null, runs, children: JSON.parse(children), worktree: wt ? { path: wt.worktreePath, branch: wt.branch, head: wt.head } : null }, null, 2));
  process.exit(0);
}

if (cmd === "stop") {
  const af = activeRunFile(repo, epicId);
  if (!fs.existsSync(af)) { console.log("没有 active run"); process.exit(0); }
  const active = JSON.parse(fs.readFileSync(af, "utf8"));
  // dsh exits 0 on graceful SIGTERM, so the interrupted verdict must come from
  // this marker, not from the exit code (SPIKE-0 P3 finding).
  fs.writeFileSync(path.join(core.runsDir(repo, epicId, CONFIG), `${active.runId}.interrupt`), new Date().toISOString() + "\n");
  try { process.kill(active.pid, "SIGTERM"); } catch (_e) { /* already gone */ }
  console.log(`已向 run ${active.runId} (pid ${active.pid}) 发送 SIGTERM(interrupted marker 已写)`);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// per-epic role -> provider/model 配置(lane.json roles 段)
// ---------------------------------------------------------------------------
const ROLE_KEYS = ["dev", "reviewer", "final-reviewer", "splitter"];
const EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function laneRoles(repo, epicId) {
  const lp = core.lanePath(repo, epicId, CONFIG);
  const lane = fs.existsSync(lp) ? JSON.parse(fs.readFileSync(lp, "utf8")) : {};
  return (lane.roles && typeof lane.roles === "object") ? lane.roles : {};
}

if (cmd === "role-set") {
  const [role, provider, model, effort] = rest;
  if (!role || !provider || !model) fail("role-set <role> <provider> <model> [effort](role ∈ dev|reviewer|final-reviewer|splitter)");
  if (effort && !EFFORT_LEVELS.includes(effort)) fail(`effort ${effort} 不在 ${EFFORT_LEVELS.join("/")}`);
  if (!ROLE_KEYS.includes(role)) fail(`未知 role:${role}(dev|reviewer|final-reviewer|splitter)`);
  const lp = core.lanePath(repo, epicId, CONFIG);
  const lane = fs.existsSync(lp) ? JSON.parse(fs.readFileSync(lp, "utf8")) : { baseline: gitHead(repo) };
  lane.roles = { ...(lane.roles ?? {}), [role]: { provider, model, ...(effort ? { effort } : {}) } };
  fs.mkdirSync(path.dirname(lp), { recursive: true });
  fs.writeFileSync(lp, JSON.stringify(lane, null, 2) + "\n");
  console.log(`lane ${epicId} role ${role} = ${provider}/${model}${effort ? ` effort=${effort}` : ""}`);
  process.exit(0);
}

if (cmd === "role-list") {
  console.log(JSON.stringify(laneRoles(repo, epicId), null, 2));
  process.exit(0);
}

const ROLE_ENV_PREFIX = {
  dev: "WF_DEV_",
  reviewer: "WF_REVIEWER_",
  "final-reviewer": "WF_FINAL_REVIEWER_",
  splitter: "WF_SPLITTER_",
};

/** lane.json roles -> spawn env(WF_<ROLE>_PROVIDER/MODEL/EFFORT)。 */
function roleEnv(repo, epicId) {
  const env = {};
  for (const [role, cfg] of Object.entries(laneRoles(repo, epicId))) {
    const prefix = ROLE_ENV_PREFIX[role];
    if (!prefix || !cfg?.provider || !cfg?.model) continue;
    env[`${prefix}PROVIDER`] = String(cfg.provider);
    env[`${prefix}MODEL`] = String(cfg.model);
    if (cfg.effort) env[`${prefix}EFFORT`] = String(cfg.effort);
  }
  return env;
}

// ---------------------------------------------------------------------------
// run: spawn a dsh session in the epic worktree, record the run
// ---------------------------------------------------------------------------
if (cmd === "run") {
  const [role, ...ropts] = rest;
  if (!role) usage();
  const opt = (name) => {
    const i = ropts.indexOf(name);
    return i >= 0 && i + 1 < ropts.length ? ropts[i + 1] : undefined;
  };
  const taskId = opt("--task");
  const specPath = opt("--spec");
  const baseline = opt("--baseline");
  const commitSha = opt("--commit");
  const verifyCmd = opt("--verify");
  const promptOverride = opt("--prompt");

  const prdPath = path.join(core.epicDir(repo, epicId, CONFIG), "prd.md");
  const results = core.epicResults(repo, epicId, CONFIG);
  const prompts = {
    split: `调用 wf_splitter 子代理:prompt='读取 PRD ${prdPath},按实现顺序拆成垂直切片候选,最终只返回 JSON object(subtasks + summary)。';把其返回的 JSON 原样作为最终输出(不要物化)。`,
    execute: `先调用 wf_bd_task(action=claim, repo=${repo}, epic_id=${epicId}, task_id=${taskId}, assignee=pi-workflow.dev);然后调用 wf_dev 子代理:prompt='taskId=${taskId};expectedCwd=${repo};specPath=${specPath};verifyCommand=${verifyCmd};只实现这一个 task,禁止 git add/commit。';把 wf_dev 返回的 JSON 作为最终输出。`,
    review: `调用 wf_reviewer 子代理:prompt='taskId=${taskId};baseline=${baseline};commitSha=${commitSha};规格文件=${specPath};只读审查该 commit range。';把它返回的 JSON 作为最终输出。`,
    "final-review": `调用 wf_final_reviewer 子代理:prompt='读取 PRD ${prdPath}、verify.json 与 cumulative.diff(都在 ${results} 下),逐条验收,runId 必须逐字复制 verify.json 里的值。';把它返回的 JSON 作为最终输出。`,
  };
  const promptText = promptOverride ?? prompts[role];
  if (!promptText) fail(`未知 role:${role}(split|execute|review|final-review|custom;custom 需 --prompt)`);

  if (!fs.existsSync(repo)) fail(`repo 不存在:${repo}`);
  if (!fs.existsSync(core.lanePath(repo, epicId, CONFIG))) fail("lane 未初始化:先 init");

  const af = activeRunFile(repo, epicId);
  if (fs.existsSync(af)) {
    const active = JSON.parse(fs.readFileSync(af, "utf8"));
    try { process.kill(active.pid, 0); fail(`lane busy: run ${active.runId} (pid ${active.pid}) 仍在运行;单 writer`); }
    catch (_e) { fs.rmSync(af, { force: true }); /* stale */ }
  }

  const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const runsDir = core.runsDir(repo, epicId, CONFIG);
  fs.mkdirSync(runsDir, { recursive: true });
  const record = { runId, role, taskId: taskId ?? null, startedAt: new Date().toISOString(), status: "running" };
  fs.writeFileSync(path.join(runsDir, `${runId}.json`), JSON.stringify(record, null, 2) + "\n");

  const outPath = path.join(runsDir, `${runId}.out`);
  // per-epic role->model 经 env 注入(WF_<ROLE>_PROVIDER/MODEL)
  const child = spawn(DSH_BIN, ["--profile", DSH_PROFILE, promptText], {
    cwd: repo,
    env: { ...process.env, DSH_BIN, ...roleEnv(repo, epicId) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  record.pid = child.pid;
  fs.writeFileSync(af, JSON.stringify({ runId, pid: child.pid, startedAt: record.startedAt }, null, 2) + "\n");
  fs.writeFileSync(path.join(runsDir, `${runId}.json`), JSON.stringify(record, null, 2) + "\n");

  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; fs.appendFileSync(outPath, d); });
  child.stderr.on("data", (d) => { err += d; });

  let killedBySignal = false;
  const killer = () => { killedBySignal = true; };
  child.on("exit", (code, signal) => {
    if (signal) killedBySignal = true;
    const interruptMarker = path.join(runsDir, `${runId}.interrupt`);
    const interrupted = killedBySignal || fs.existsSync(interruptMarker);
    if (interrupted) fs.rmSync(interruptMarker, { force: true });
    record.endedAt = new Date().toISOString();
    record.exitCode = code ?? null;
    record.signal = signal ?? null;
    record.status = interrupted ? "interrupted" : code === 0 ? "completed" : "failed";
    record.roleResult = extractJson(out, role);
    record.outputFile = outPath;
    record.audit = auditSessions(repo, record.startedAt, record.endedAt);
    // split: persist splitter candidates for the deterministic split-apply step.
    if (role === "split" && record.status === "completed" && record.roleResult?.subtasks) {
      try {
        const candidatesPath = path.join(results, "split-candidates.json");
        fs.writeFileSync(candidatesPath, JSON.stringify(record.roleResult, null, 2) + "\n");
      } catch (e) {
        record.roleResult = undefined;
        record.status = "failed";
        record.stderrTail = `split candidates persist failed: ${e.message}`;
      }
    }
    // final-review: deterministically persist the evidence pair for wf_finalize.
    if (role === "final-review" && record.status === "completed" && record.roleResult) {
      try {
        const verifyPath = path.join(results, "verify.json");
        const verify = JSON.parse(fs.readFileSync(verifyPath, "utf8"));
        fs.writeFileSync(path.join(results, "final-review.json"), JSON.stringify(record.roleResult, null, 2) + "\n");
        fs.writeFileSync(path.join(results, "final-review.audit.json"), JSON.stringify({
          status: "completed",
          verifyRunId: verify.runId,
          verifySha256: sha256File(verifyPath),
          completedAt: new Date().toISOString(),
        }, null, 2) + "\n");
      } catch (e) {
        record.roleResult = undefined;
        record.status = "failed";
        record.stderrTail = `final-review evidence persist failed: ${e.message}`;
      }
    }
    fs.writeFileSync(path.join(runsDir, `${runId}.json`), JSON.stringify(record, null, 2) + "\n");
    fs.rmSync(af, { force: true });
    if (err && !record.stderrTail) record.stderrTail = err.slice(-1000);
    console.log(JSON.stringify({ runId, status: record.status, exitCode: record.exitCode, signal: record.signal, roleResult: record.roleResult }, null, 2));
    process.exit(record.status === "completed" ? 0 : 1);
  });
  process.on("SIGTERM", () => { try { child.kill("SIGTERM"); } catch (_e) { /* noop */ } });
  process.on("SIGINT", () => { try { child.kill("SIGTERM"); } catch (_e) { /* noop */ } });
} else {
  usage();
}
