/**
 * wf-core — deterministic workflow logic shared by the model-facing tools
 * (index.js) and the lane runner CLI (scripts/dsh-lane.mjs). Host-agnostic;
 * takes explicit repo/epicId/taskId args, persists artifacts under
 * <repo>/.workflow/dsh/<epic_id>/.
 */
import * as bd from "./bd.js";
import * as git from "./git.js";
import { sha256File, readJson, slug } from "./fsutil.js";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export function epicDir(repo, epicId, config) {
  return path.join(repo, config.resultsRoot, epicId);
}
export function epicResults(repo, epicId, config) {
  return path.join(epicDir(repo, epicId, config), "results");
}
export function claimPath(repo, epicId, taskId, config) {
  return path.join(epicResults(repo, epicId, config), `${taskId}.claim.json`);
}
export function verifyConfigPath(repo, epicId, config) {
  return path.join(epicDir(repo, epicId, config), "verify-config.json");
}
export function lanePath(repo, epicId, config) {
  return path.join(epicDir(repo, epicId, config), "lane.json");
}
export function runsDir(repo, epicId, config) {
  return path.join(epicDir(repo, epicId, config), "runs");
}
export function patchesDir(repo, epicId, config) {
  return path.join(epicResults(repo, epicId, config), "patches");
}

function sh(cmd, args, cwd, timeoutMs = 600_000) {
  return spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs });
}

/** v1 splitDecision port: reuse only when manifest matches reality exactly. */
export function splitDecision(existingTaskIds, manifest, prdSha256) {
  if (existingTaskIds.length > 0) {
    if (manifest?.status !== "complete" || manifest?.prdSha256 !== prdSha256 || !Array.isArray(manifest?.created)) return "reject";
    const recorded = manifest.created.map((item) => String(item?.id || "")).filter(Boolean).sort();
    const actual = [...existingTaskIds].sort();
    return recorded.length === actual.length && recorded.every((id, i) => id === actual[i]) ? "reuse" : "reject";
  }
  return manifest ? "reject" : "create";
}

const SPLIT_LOGICAL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export function validSplitLogicalId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 128
    && value !== "." && value !== ".." && SPLIT_LOGICAL_ID_PATTERN.test(value);
}

function writeNewSpecNoFollow(file, contents, canonicalParent) {
  const parent = path.dirname(file);
  const parentStat = fs.lstatSync(parent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink() || fs.realpathSync(parent) !== canonicalParent || path.resolve(parent) !== canonicalParent) {
    throw new Error(`spec parent canonical identity drift:${parent}`);
  }
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | noFollow, 0o600);
  try {
    fs.writeFileSync(fd, contents, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// bd_query
// ---------------------------------------------------------------------------
export function bdQuery({ repo, epicId, action, issueId }) {
  let data;
  if (action === "children") {
    data = bd.children(repo, epicId);
  } else if (action === "ready") {
    const childIds = new Set(bd.children(repo, epicId).map((i) => i.id));
    data = bd.readyTasks(repo).filter((i) => childIds.has(i.id));
  } else if (action === "blocked") {
    const childIds = new Set(bd.children(repo, epicId).map((i) => i.id));
    data = bd.blocked(repo).filter((i) => childIds.has(i.id));
  } else {
    if (!issueId) throw new Error("show 需要 issue_id");
    const issue = bd.show(repo, issueId);
    const allowed = issue.id === epicId || bd.children(repo, epicId).some((i) => i.id === issue.id);
    if (!allowed) throw new Error("只能查询当前 epic 及其子 issue");
    data = issue;
  }
  return JSON.stringify(data, null, 2);
}

// ---------------------------------------------------------------------------
// bd_task claim/close/reopen/comment
// ---------------------------------------------------------------------------
export function bdTaskClaim({ repo, epicId, taskId, assignee, config }) {
  const baseline = git.gitHead(repo);
  if (!bd.claim(repo, taskId, assignee)) throw new Error(`claim 失败:${taskId} 可能已被他人认领或状态不允许 claim`);
  const cp = claimPath(repo, epicId, taskId, config);
  fs.mkdirSync(path.dirname(cp), { recursive: true });
  const claim = { taskId, baseline, assignee, repo, claimedAt: new Date().toISOString() };
  fs.writeFileSync(cp, JSON.stringify(claim, null, 2) + "\n");
  return { baseline, claim };
}

export function bdTaskClose({ repo, epicId, taskId, commitSha, text, config }) {
  if (!commitSha) throw new Error("close 需要 commit_sha");
  const cp = claimPath(repo, epicId, taskId, config);
  if (!fs.existsSync(cp)) throw new Error("没有 claim.json:必须先 claim 才能 close");
  const claim = JSON.parse(fs.readFileSync(cp, "utf8"));
  if (!git.commitExists(repo, commitSha)) throw new Error(`commit ${commitSha} 不存在`);
  if (!git.isAncestorOfHead(repo, commitSha)) throw new Error(`commit ${commitSha} 未进入当前 HEAD(未集成)`);
  const count = git.revCount(repo, claim.baseline, commitSha);
  if (count <= 0) throw new Error(`claim baseline..${commitSha} 提交数为 0:拒绝复用旧 commit close`);
  bd.close(repo, taskId, text);
  return { commitSha, commits: count };
}

// ---------------------------------------------------------------------------
// split
// ---------------------------------------------------------------------------
export function splitMaterialize({ repo, epicId, prdPath, subtasks, config }) {
  const canonicalPrdPath = path.join(epicDir(repo, epicId, config), "prd.md");
  if (prdPath && path.resolve(prdPath) !== path.resolve(canonicalPrdPath)) {
    throw new Error(`split 只允许当前 canonical PRD:${canonicalPrdPath}`);
  }
  if (!fs.existsSync(canonicalPrdPath)) throw new Error(`PRD 文件不存在 ${canonicalPrdPath}`);
  const prdSha256 = sha256File(canonicalPrdPath);
  const manifestPath = path.join(epicResults(repo, epicId, config), "split.json");
  const manifest = readJson(manifestPath);
  const existingTasks = bd.children(repo, epicId).filter((i) => i.issue_type === "task");
  const decision = splitDecision(existingTasks.map((i) => i.id), manifest, prdSha256);
  if (decision === "reuse") {
    return { kind: "reuse", text: `split 已完成,复用 ${existingTasks.length} 个 task:\n${existingTasks.map((i) => `${i.id} ${i.status} ${i.title}`).join("\n")}` };
  }
  if (decision === "reject") {
    throw new Error(`split state 不一致或不完整,拒绝继续。existingTasks=${existingTasks.length},manifestStatus=${manifest?.status || "missing"},manifest:${manifestPath}`);
  }

  const normalized = (subtasks || []).map((task) => ({ ...task, parallel_safe: task.parallel_safe === true }));
  if (normalized.length === 0) throw new Error("subtasks 至少 1 项");
  const subtasksRoot = path.join(epicDir(repo, epicId, config), "subtasks");
  fs.mkdirSync(subtasksRoot, { recursive: true });
  let rootStat;
  try { rootStat = fs.lstatSync(subtasksRoot); } catch (e) { throw new Error(`canonical subtasks 目录不可用:${subtasksRoot}:${e.message}`); }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || fs.realpathSync(subtasksRoot) !== subtasksRoot) {
    throw new Error(`subtasks 必须是 canonical real directory:${subtasksRoot}`);
  }
  const specTargets = new Map();
  const logicalIds = new Set();
  for (const r of normalized) {
    if (!validSplitLogicalId(r?.id) || !r?.title?.trim() || !r?.spec?.trim()) {
      throw new Error("每个 subtask 必须有安全 logical id 与非空 title/spec");
    }
    const specTarget = path.resolve(subtasksRoot, `${r.id}-${slug(r.title)}.md`);
    if (path.dirname(specTarget) !== subtasksRoot || specTarget !== path.join(subtasksRoot, path.basename(specTarget))) {
      throw new Error(`${r.id} spec target 必须是 canonical subtasks 下的 immediate file`);
    }
    if (fs.existsSync(specTarget)) throw new Error(`拒绝覆盖 preexisting spec target:${specTarget}`);
    if (logicalIds.has(r.id)) throw new Error(`重复 subtask id:${r.id}`);
    for (const dep of r.depends_on || []) {
      if (!logicalIds.has(dep)) throw new Error(`${r.id} 的依赖 ${dep} 必须指向前面已定义的 task`);
    }
    logicalIds.add(r.id);
    specTargets.set(r.id, specTarget);
  }

  const created = [];
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify({
    status: "creating", prdPath: canonicalPrdPath, prdSha256,
    intended: normalized.map((r) => ({ id: r.id, title: r.title, depends_on: r.depends_on, parallel_safe: r.parallel_safe })),
    created, startedAt: new Date().toISOString(),
  }, null, 2) + "\n");
  try {
    const idToBd = new Map();
    for (const r of normalized) {
      const specAbs = specTargets.get(r.id);
      writeNewSpecNoFollow(specAbs, `# ${r.title}\n\n${String(r.spec).replace(/\r/g, "")}\n`, subtasksRoot);
      const bdId = bd.create(repo, { title: r.title, type: "task", parent: epicId, notes: `规格文件:${specAbs}` });
      idToBd.set(r.id, bdId);
      created.push({ id: bdId, logicalId: r.id, title: r.title, depends_on: r.depends_on || [], parallel_safe: r.parallel_safe });
      fs.writeFileSync(manifestPath, JSON.stringify({ status: "creating", prdPath: canonicalPrdPath, prdSha256, created }, null, 2) + "\n");
    }
    for (const c of created) for (const depLogical of c.depends_on) {
      const depBd = idToBd.get(depLogical);
      if (!depBd) throw new Error(`找不到依赖映射:${depLogical}`);
      bd.depAdd(repo, c.id, depBd, "blocks");
    }
    fs.writeFileSync(manifestPath, JSON.stringify({
      status: "complete", prdPath: canonicalPrdPath, prdSha256, created,
      completedAt: new Date().toISOString(),
    }, null, 2) + "\n");
  } catch (e) {
    fs.writeFileSync(manifestPath, JSON.stringify({
      status: "failed", prdPath: canonicalPrdPath, prdSha256, created,
      error: e.message, failedAt: new Date().toISOString(),
    }, null, 2) + "\n");
    throw new Error(`split partial failure,已创建 ${created.length} 个 task,拒绝自动重试。\n${e.message}\nmanifest:${manifestPath}`);
  }
  const summary = created.map((c) => `${c.id}: ${c.title}${c.depends_on.length ? ` (依赖 ${c.depends_on.join(",")})` : ""}`).join("\n");
  return { kind: "created", created, text: `已确定性创建 ${created.length} 个 task:\n${summary}` };
}

// ---------------------------------------------------------------------------
// lane init / verify config / verify / finalize / integrate
// ---------------------------------------------------------------------------
export function laneInit({ repo, epicId, verifyCommand, config }) {
  const lp = lanePath(repo, epicId, config);
  const existing = readJson(lp);
  const entry = {
    baseline: existing?.baseline || git.gitHead(repo),
    createdAt: existing?.createdAt || new Date().toISOString(),
    initCount: (existing?.initCount || 0) + 1,
  };
  fs.mkdirSync(path.dirname(lp), { recursive: true });
  fs.writeFileSync(lp, JSON.stringify(entry, null, 2) + "\n");
  let commandText = "";
  if (String(verifyCommand || "").trim()) {
    const vcp = verifyConfigPath(repo, epicId, config);
    fs.mkdirSync(path.dirname(vcp), { recursive: true });
    fs.writeFileSync(vcp, JSON.stringify({ command: String(verifyCommand).trim(), setAt: new Date().toISOString() }, null, 2) + "\n");
    commandText = `\n验证命令已同步设置:${String(verifyCommand).trim()}`;
  }
  return { baseline: entry.baseline, text: `lane initialized: baseline=${entry.baseline}${existing?.baseline ? "(保持不变)" : "(首次)"}${commandText}` };
}

export function verifyConfig({ repo, epicId, command, config }) {
  const cmd = String(command || "").trim();
  if (!cmd) throw new Error("验证命令不能为空");
  const vcp = verifyConfigPath(repo, epicId, config);
  fs.mkdirSync(path.dirname(vcp), { recursive: true });
  fs.writeFileSync(vcp, JSON.stringify({ command: cmd, setAt: new Date().toISOString() }, null, 2) + "\n");
  return cmd;
}

export function verifyRun({ repo, epicId, config }) {
  const vcp = verifyConfigPath(repo, epicId, config);
  const vc = readJson(vcp);
  if (!vc?.command) throw new Error("未配置验证命令。先 wf_verify_config");
  const command = String(vc.command).trim();
  if (!command) throw new Error("验证命令为空;禁止 run_verify");
  const dirtyCode = git.gitStatusPorcelain(repo, [".", ":!.workflow", ":!.beads"]).trim();
  if (dirtyCode) throw new Error(`代码工作树不干净,不能生成最终证据:\n${dirtyCode}`);
  const unfinished = bd.children(repo, epicId).filter((i) => (i.issue_type === "task" || i.issue_type === "bug") && i.status !== "closed");
  if (unfinished.length) {
    throw new Error(`仍有 ${unfinished.length} 个未关闭 task/bug:\n${unfinished.map((i) => `${i.id} ${i.status} ${i.title}`).join("\n")}`);
  }
  const prdPath = path.join(epicDir(repo, epicId, config), "prd.md");
  if (!fs.existsSync(prdPath)) throw new Error(`PRD 不存在:${prdPath}`);
  const diffBase = readJson(lanePath(repo, epicId, config))?.baseline || vc.baseline || EMPTY_TREE;
  const diffPath = path.join(epicResults(repo, epicId, config), "cumulative.diff");
  const verifyPath = path.join(epicResults(repo, epicId, config), "verify.json");
  const finalPath = path.join(epicResults(repo, epicId, config), "final-review.json");
  const finalAuditPath = path.join(epicResults(repo, epicId, config), "final-review.audit.json");
  fs.mkdirSync(path.dirname(diffPath), { recursive: true });
  for (const stale of [finalPath, finalAuditPath]) if (fs.existsSync(stale)) fs.rmSync(stale, { force: true });
  const headBefore = git.gitHead(repo);
  fs.writeFileSync(diffPath, git.gitDiff(repo, diffBase, headBefore));
  const startedAt = new Date().toISOString();
  const runId = randomUUID();
  const r = sh("bash", ["-lc", command], repo);
  const headAfter = git.gitHead(repo);
  const headStable = headAfter === headBefore;
  const output = (r.stdout + r.stderr).slice(-4000);
  const evidence = {
    runId,
    command,
    ok: r.status === 0 && headStable,
    exitCode: r.status ?? -1,
    output: headStable ? output : `${output}\n验证命令执行期间 HEAD 发生变化:${headBefore} -> ${headAfter}`,
    startedAt,
    completedAt: new Date().toISOString(),
    baseline: diffBase,
    head: headBefore,
    diffPath,
    prdPath,
    prdSha256: sha256File(prdPath),
    diffSha256: sha256File(diffPath),
  };
  fs.writeFileSync(verifyPath, JSON.stringify(evidence, null, 2) + "\n");
  return {
    evidence,
    text: `确定性验证${evidence.ok ? "通过" : "失败"}(exit ${evidence.exitCode},runId ${runId})。\nverify:${verifyPath}\ndiff:${diffPath}\n${evidence.ok ? "下一步:final-reviewer 审查后调用 wf_finalize。" : "修复后重新 wf_verify。"}`,
  };
}

export function finalizeRun({ repo, epicId, config }) {
  const results = epicResults(repo, epicId, config);
  const verifyPath = path.join(results, "verify.json");
  const reviewPath = path.join(results, "final-review.json");
  const auditPath = path.join(results, "final-review.audit.json");
  const diffPath = path.join(results, "cumulative.diff");
  const prdPath = path.join(epicDir(repo, epicId, config), "prd.md");
  const vc = readJson(verifyConfigPath(repo, epicId, config));
  if (!vc?.command) throw new Error("未配置验证命令;禁止 finalize");
  const dirtyCode = git.gitStatusPorcelain(repo, [".", ":!.workflow", ":!.beads"]).trim();
  if (dirtyCode) throw new Error(`代码工作树不干净;必须重新提交/验证:\n${dirtyCode}`);
  const verify = readJson(verifyPath);
  const review = readJson(reviewPath);
  const audit = readJson(auditPath);
  if (!verify || !review || !audit) throw new Error("最终 evidence JSON 无法解析");
  const currentHead = git.gitHead(repo);
  const unfinished = bd.children(repo, epicId).filter((i) => (i.issue_type === "task" || i.issue_type === "bug") && i.status !== "closed");
  if (unfinished.length) throw new Error(`仍有 ${unfinished.length} 个未关闭 task/bug`);
  if (!verify?.runId || verify.command !== vc.command || verify.head !== currentHead) throw new Error("verify evidence 与当前 command/HEAD 不匹配");
  if (verify.prdSha256 !== sha256File(prdPath) || verify.diffSha256 !== sha256File(diffPath)) throw new Error("PRD/diff hash 已变化;必须重新 wf_verify");
  if (!review || review.runId !== verify.runId || !["pass", "fail"].includes(review.verdict)
    || !Array.isArray(review.issues) || !Array.isArray(review.acceptanceChecks) || review.acceptanceChecks.length === 0
    || typeof review.summary !== "string" || !review.summary.trim()) {
    throw new Error("final-review.json schema/runId 无效");
  }
  if (audit?.status !== "completed" || audit?.verifyRunId !== verify.runId || audit?.verifySha256 !== sha256File(verifyPath)) {
    throw new Error("final-reviewer audit 缺失或 evidence 已变化");
  }
  const blockingReviewIssues = review.issues.filter((i) => i && ["blocker", "major"].includes(i.severity));
  const failedChecks = review.acceptanceChecks.filter((c) => !c || c.status !== "pass" || !String(c.criterion || "").trim() || !String(c.evidence || "").trim());
  if (review.verdict === "pass" && (verify.ok !== true || failedChecks.length || blockingReviewIssues.length)) {
    throw new Error("pass verdict 与验证/checks/blocking issues 矛盾");
  }
  if (review.verdict === "pass") {
    const sha = git.gitAddAndCommit(repo, path.join(config.resultsRoot, epicId), `workflow: ${epicId} 计划/构建工件`);
    return { verdict: "pass", commitSha: sha, text: `✓ 最终验证与 final review 均通过。runId:${verify.runId}\n报告:${reviewPath}\n工件 commit:${sha}` };
  }
  const issues = [...blockingReviewIssues];
  if (verify.ok !== true && issues.length === 0) {
    issues.push({
      severity: "blocker",
      title: "验证命令失败",
      description: `${verify.command} exit ${verify.exitCode}\n${String(verify.output || "").slice(-1500)}`,
      suggestedFix: "修复验证失败后重新运行最终验收",
    });
  }
  if (issues.length === 0) throw new Error("final verdict=fail 但没有 blocker/major issue");
  const subtasksRoot = path.join(epicDir(repo, epicId, config), "subtasks");
  fs.mkdirSync(subtasksRoot, { recursive: true });
  const created = [];
  for (let i = 0; i < issues.length; i++) {
    const issue = issues[i];
    const title = String(issue.title || `最终审查问题 ${i + 1}`).slice(0, 80);
    const specPath = path.join(subtasksRoot, `bug-final-${String(i + 1).padStart(2, "0")}-${slug(title)}.md`);
    const body = [
      `# Bug: ${title}`, "", `## 严重度`, String(issue.severity), "",
      `## 问题`, String(issue.description || ""), "",
      `## 位置`, `${issue.file || "未指定"}${issue.line ? `:${issue.line}` : ""}`, "",
      `## 建议修复`, String(issue.suggestedFix || "根据最终审查证据修复"), "",
      `## 验收标准`, `- [ ] 问题不再复现`, `- [ ] ${verify.command} 通过`, `- [ ] final-reviewer verdict=pass`, "",
    ].join("\n");
    fs.writeFileSync(specPath, body);
    const id = bd.create(repo, {
      title: `bug: ${title}`,
      type: "bug",
      parent: epicId,
      description: String(issue.description || title),
      notes: `规格文件:${specPath};来源:${reviewPath}`,
    });
    created.push(id);
  }
  return { verdict: "fail", created, text: `最终审查失败,已创建 ${created.length} 个 bug:\n${created.join("\n")}\n修复后重新 wf_verify → final-reviewer → wf_finalize。` };
}

/**
 * Task integration (DSH lane 版 patch 仪式):
 * dev 不 commit;本函数把 dev 的工作树变更捕获成 patch 工件,做 allowlist +
 * git diff --check 硬门,然后以 taskId/runId 提交到当前 epic branch。
 * 单 writer 由 bd claim + lane runner 串行保证。
 */
export function integrateTask({ repo, epicId, taskId, runId, allowPaths, config }) {
  const statusLines = git.gitStatusPorcelain(repo, [".", ":!.workflow", ":!.beads"]).split("\n").filter(Boolean);
  if (statusLines.length === 0) throw new Error("工作树无变更;dev 产出缺失,拒绝集成");
  const changed = statusLines.map((line) => line.slice(3).trim().replace(/^"|"$/g, "")).filter(Boolean);
  if (!Array.isArray(allowPaths) || allowPaths.length === 0) throw new Error("integrate 需要 allowPaths(dev 报告的 filesChanged)");
  const allowed = allowPaths.map((p) => path.normalize(p));
  for (const c of changed) {
    if (!allowed.includes(path.normalize(c))) throw new Error(`变更路径不在 allowlist 内:${c}\nallow:${allowed.join(", ")}`);
  }
  const check = sh("git", ["-C", repo, "diff", "--check"]);
  if (check.status !== 0) throw new Error(`git diff --check 失败:\n${check.stdout}${check.stderr}`);
  const base = git.gitHead(repo);
  const patchDir = patchesDir(repo, epicId, config);
  fs.mkdirSync(patchDir, { recursive: true });
  const patchFile = path.join(patchDir, `${taskId}-${runId}.patch`);
  const diffRun = sh("git", ["-C", repo, "diff", "--binary", base]);
  if (diffRun.status !== 0) throw new Error(`git diff 失败:${diffRun.stderr.trim()}`);
  fs.writeFileSync(patchFile, diffRun.stdout);
  for (const p of allowed) {
    const a = sh("git", ["-C", repo, "add", "-A", "--", p]);
    if (a.status !== 0) throw new Error(`git add ${p} 失败:${a.stderr.trim()}`);
  }
  const c = sh("git", ["-C", repo, "commit", "-m", `wf task ${taskId} (run=${runId})`]);
  if (c.status !== 0) throw new Error(`git commit 失败:${c.stderr.trim() || c.stdout.trim()}`);
  const sha = git.gitHead(repo);
  return {
    commitSha: sha,
    patchFile,
    changed,
    text: `已集成 task ${taskId}: commit=${sha}\npatch 工件:${patchFile}\n变更:\n${changed.map((c) => `  ${c}`).join("\n")}`,
  };
}
