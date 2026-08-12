import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  addUsage, buildRunSummary, commitArtifacts, emptyUsageTotals, formatUsageLine,
  getVerifyCommand, gitHead, isGitRepo, nowStamp, readRepoBrief, readRunSummary,
  repoBriefPath, reqPath, runVerify, saveState, sh, slug, writeRunSummary,
  validateIntegratedCommitRange,
  type RoleRef, type UsageTotals, type WorkflowConfig, type WorkflowState,
} from "../../lib.ts";
import * as bd from "../../bd.ts";
import {
  CONFIG, baseActiveTools, activeDevToolCallId, mgrHasSplit, mgrTasksProcessed,
  lastAssistantText, usageByModel, loadConfig, setConfig, setWorkflow, currentWorkflow,
  setBaseActiveTools, setActiveDevToolCallId, setManagerSplit,
  setManagerTasksProcessed, incrementManagerTasksProcessed, setLastAssistantText,
  resetUsageByModel, trackUsage, setModeStatus, applyModeTools, readJson,
  sha256File, ensureRequirementDirs, preservedBaseline, splitDecision,
  validateSubagentCall, listAllStates, extractAssistantText, stripFence,
  extractSubtasksJson, useRole, runStageText, withBrief, analyzePrompt,
  extractSuggestedVerifyCommand, assertActiveChildIssue, assertWorkflowAgentsUnshadowed, renderedToolName
} from "../runtime.ts";

// ---------------------------------------------------------------------------
// Production split materialization
// ---------------------------------------------------------------------------

export const SPLIT_LOGICAL_ID_MAX_LENGTH = 128;
export const SPLIT_LOGICAL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function validSplitLogicalId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= SPLIT_LOGICAL_ID_MAX_LENGTH
    && value !== "." && value !== ".." && SPLIT_LOGICAL_ID_PATTERN.test(value);
}

export interface SplitSubtaskInput {
  id: string;
  title: string;
  depends_on: string[];
  /** E41 splitter evidence. Legacy E40 callers are normalized to false. */
  parallel_safe?: boolean;
  spec: string;
}

export interface SplitMaterializerDependencies {
  exists: (file: string) => boolean;
  readManifest: (file: string) => any;
  write: (file: string, contents: string) => void;
  writeNewSpec: (file: string, contents: string, canonicalParent: string) => void;
  sha256File: (file: string) => string | undefined;
  children: typeof bd.children;
  create: typeof bd.create;
  depAdd: typeof bd.depAdd;
  saveState: typeof saveState;
  slug: typeof slug;
  now: () => string;
}

export type SplitMaterializationResult =
  | { kind: "error"; message: string }
  | { kind: "reuse"; existingTasks: bd.BdIssue[] }
  | { kind: "reject"; existingTaskCount: number; manifestStatus: string; manifestPath: string }
  | { kind: "created"; created: CreatedSplitTask[] }
  | { kind: "partial-failure"; created: CreatedSplitTask[]; error: string; manifestPath: string };

export interface CreatedSplitTask {
  id: string;
  logicalId: string;
  title: string;
  depends_on: string[];
  parallel_safe: boolean;
}

const defaultSplitMaterializerDependencies: SplitMaterializerDependencies = {
  exists: (file) => fs.existsSync(file),
  readManifest: (file) => readJson(file),
  write: (file, contents) => fs.writeFileSync(file, contents),
  writeNewSpec: (file, contents, canonicalParent) => writeNewSpecNoFollow(file, contents, canonicalParent),
  sha256File,
  children: bd.children,
  create: bd.create,
  depAdd: bd.depAdd,
  saveState,
  slug,
  now: () => new Date().toISOString(),
};

export function writeNewSpecNoFollow(file: string, contents: string, canonicalParent: string): void {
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

/**
 * Materialize an approved PRD into canonical specs, Beads tasks, dependencies,
 * and the split manifest. All process/filesystem/Beads effects are injectable
 * so deterministic runtime fixtures can exercise this exact production path.
 */
export function materializeProductionSplit(args: {
  workflow: WorkflowState;
  canonicalPrdPath: string;
  requestedPrdPath?: string;
  manifestPath: string;
  subtasks: SplitSubtaskInput[];
  deps?: Partial<SplitMaterializerDependencies>;
}): SplitMaterializationResult {
  const deps = { ...defaultSplitMaterializerDependencies, ...args.deps };
  const { workflow, canonicalPrdPath, requestedPrdPath, manifestPath, subtasks } = args;
  if (requestedPrdPath && path.resolve(requestedPrdPath) !== path.resolve(canonicalPrdPath)) {
    return { kind: "error", message: `错误:split 只允许当前 canonical PRD:${canonicalPrdPath}` };
  }
  if (!deps.exists(canonicalPrdPath)) {
    return { kind: "error", message: `错误:PRD 文件不存在 ${canonicalPrdPath}` };
  }
  const prdSha256 = deps.sha256File(canonicalPrdPath)!;
  const manifest = deps.readManifest(manifestPath);
  const existingTasks = deps.children(workflow.repo, workflow.epicId!).filter((i) => i.issue_type === "task");
  const decision = splitDecision(existingTasks.map((i) => i.id), manifest, prdSha256);
  if (decision === "reuse") {
    workflow.subtaskIds = [...new Set([...(workflow.subtaskIds || []), ...existingTasks.map((i) => i.id)])];
    deps.saveState(workflow);
    return { kind: "reuse", existingTasks };
  }
  if (decision === "reject") {
    return {
      kind: "reject",
      existingTaskCount: existingTasks.length,
      manifestStatus: manifest?.status || "missing",
      manifestPath,
    };
  }

  const normalizedSubtasks = subtasks.map((task) => ({ ...task, parallel_safe: task.parallel_safe === true }));
  const subtasksRoot = path.resolve(reqPath(workflow, "subtasks"));
  let subtasksRootStat: fs.Stats;
  try { subtasksRootStat = fs.lstatSync(subtasksRoot); }
  catch (error) { return { kind: "error", message: `错误:canonical subtasks 目录不存在:${subtasksRoot}:${(error as Error).message}` }; }
  if (!subtasksRootStat.isDirectory() || subtasksRootStat.isSymbolicLink() || fs.realpathSync(subtasksRoot) !== subtasksRoot) {
    return { kind: "error", message: `错误:subtasks 必须是 canonical real directory:${subtasksRoot}` };
  }
  const specTargets = new Map<string, string>();
  const logicalIds = new Set<string>();
  for (const r of normalizedSubtasks) {
    if (!validSplitLogicalId(r?.id) || !r?.title?.trim() || !r?.spec?.trim()) {
      return { kind: "error", message: "错误:每个 subtask 必须有安全 logical id 与非空 title/spec" };
    }
    const specTarget = path.resolve(subtasksRoot, `${r.id}-${deps.slug(r.title)}.md`);
    if (path.dirname(specTarget) !== subtasksRoot || specTarget !== path.join(subtasksRoot, path.basename(specTarget))) {
      return { kind: "error", message: `错误:${r.id} spec target 必须是 canonical subtasks 下的 immediate file` };
    }
    try {
      const existing = fs.lstatSync(specTarget);
      return { kind: "error", message: `错误:拒绝覆盖 preexisting spec target:${specTarget} (${existing.isSymbolicLink() ? "symlink" : "entry"})` };
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { kind: "error", message: `错误:无法验证 spec target:${specTarget}` }; }
    specTargets.set(r.id, specTarget);
    if (logicalIds.has(r.id)) return { kind: "error", message: `错误:重复 subtask id:${r.id}` };
    for (const dep of r.depends_on || []) {
      if (!logicalIds.has(dep)) return { kind: "error", message: `错误:${r.id} 的依赖 ${dep} 必须指向前面已定义的 task` };
    }
    logicalIds.add(r.id);
  }

  const created: CreatedSplitTask[] = [];
  deps.write(manifestPath, JSON.stringify({
    status: "creating", prdPath: canonicalPrdPath, prdSha256,
    intended: normalizedSubtasks.map((r) => ({ id: r.id, title: r.title, depends_on: r.depends_on, parallel_safe: r.parallel_safe })),
    created, startedAt: deps.now(),
  }, null, 2) + "\n");
  try {
    const idToBd = new Map<string, string>();
    for (const r of normalizedSubtasks) {
      const specAbs = specTargets.get(r.id)!;
      deps.writeNewSpec(specAbs, `# ${r.title}\n\n${String(r.spec).replace(/\r/g, "")}\n`, subtasksRoot);
      const bdId = deps.create(workflow.repo, { title: r.title, type: "task", parent: workflow.epicId, notes: `规格文件:${specAbs}` });
      idToBd.set(r.id, bdId);
      created.push({ id: bdId, logicalId: r.id, title: r.title, depends_on: r.depends_on || [], parallel_safe: r.parallel_safe });
      deps.write(manifestPath, JSON.stringify({ status: "creating", prdPath: canonicalPrdPath, prdSha256, created }, null, 2) + "\n");
    }
    for (const c of created) for (const depLogical of c.depends_on) {
      const depBd = idToBd.get(depLogical);
      if (!depBd) throw new Error(`找不到依赖映射:${depLogical}`);
      deps.depAdd(workflow.repo, c.id, depBd, "blocks");
    }
    deps.write(manifestPath, JSON.stringify({
      status: "complete", prdPath: canonicalPrdPath, prdSha256, created,
      completedAt: deps.now(),
    }, null, 2) + "\n");
  } catch (e) {
    const error = (e as Error).message;
    deps.write(manifestPath, JSON.stringify({
      status: "failed", prdPath: canonicalPrdPath, prdSha256, created,
      error, failedAt: deps.now(),
    }, null, 2) + "\n");
    return { kind: "partial-failure", created, error, manifestPath };
  }
  workflow.subtaskIds = [...new Set([...(workflow.subtaskIds || []), ...created.map((c) => c.id)])];
  deps.saveState(workflow);
  return { kind: "created", created };
}

function renderSplitMaterialization(result: SplitMaterializationResult): { content: [{ type: "text"; text: string }]; details: {} } {
  if (result.kind === "error") return { content: [{ type: "text", text: result.message }], details: {} };
  if (result.kind === "reuse") {
    return { content: [{ type: "text", text: `split 已完成,复用 ${result.existingTasks.length} 个 task:\n${result.existingTasks.map((i) => `${i.id} ${i.status} ${i.title}`).join("\n")}` }], details: {} };
  }
  if (result.kind === "reject") {
    return { content: [{ type: "text", text: `错误:split state 不一致或不完整。为避免静默缺任务/重复任务,本工具拒绝继续。existingTasks=${result.existingTaskCount},manifestStatus=${result.manifestStatus},manifest:${result.manifestPath}` }], details: {} };
  }
  if (result.kind === "partial-failure") {
    return { content: [{ type: "text", text: `错误:split partial failure,已记录 ${result.created.length} 个已创建 task。拒绝自动重试以避免重复:\n${result.error}\nmanifest:${result.manifestPath}` }], details: {} };
  }
  const summary = result.created.map((c) => `${c.id}: ${c.title}${c.depends_on.length ? ` (依赖 ${c.depends_on.join(",")})` : ""}`).join("\n");
  return { content: [{ type: "text", text: `已确定性创建 ${result.created.length} 个 task:\n${summary}\n\n现在严格串行处理 ready task:claim → pi-workflow.dev → pi-workflow.reviewer → close/reopen。` }], details: {} };
}

// ---------------------------------------------------------------------------
// Manager tools (registered for every session; handlers require active wf)
// ---------------------------------------------------------------------------

export function registerSplitTool(pi: ExtensionAPI): void {
  // Tool 1: split_prd_to_tasks — read PRD, create bd tasks with deps
  pi.registerTool({
    name: "split_prd_to_tasks",
    label: "拆分 PRD 为 task",
    description: "把 manager 已生成的结构化 subtasks 确定性写成规格和当前 epic 的 Beads task。工具本身不递归调用主模型。",
    parameters: Type.Object({
      prd_path: Type.Optional(Type.String({ description: "必须是当前 canonical PRD 路径" })),
      subtasks: Type.Array(Type.Object({
        id: Type.String({ description: "逻辑 id,如 01" }),
        title: Type.String(),
        depends_on: Type.Array(Type.String()),
        parallel_safe: Type.Optional(Type.Boolean({ description: "E41 evidence; legacy callers default to false" })),
        spec: Type.String({ description: "完整 Markdown 规格" }),
      }), { minItems: 1 }),
    }),
    async execute(_id, params) {
      const wf = currentWorkflow();
      if (!wf?.epicId) {
        return { content: [{ type: "text", text: "错误:没有活动 epic。先 /wf new。" }], details: {} };
      }
      const canonicalPrdPath = reqPath(wf, "prd.md");
      const manifestPath = reqPath(wf, "results", "split.json");
      const result = materializeProductionSplit({
        workflow: wf,
        canonicalPrdPath,
        requestedPrdPath: (params as any).prd_path,
        manifestPath,
        subtasks: (params as any).subtasks as SplitSubtaskInput[],
      });
      if (result.kind === "created") setManagerSplit(true);
      return renderSplitMaterialization(result);
    },
  });

}
