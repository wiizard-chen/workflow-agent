/**
 * @wiizard/dsh-workflow-tools — DSH cordis plugin: deterministic workflow
 * controlled tools for epic lanes. Model-facing; the lane runner CLI
 * (scripts/dsh-lane.mjs) calls the same logic in lib/core.js directly.
 *
 * v0.3 tools:
 *   wf_bd_query / wf_bd_task / wf_split / wf_lane_init / wf_verify_config /
 *   wf_verify / wf_finalize
 *
 * All tools are stateless: explicit repo/epic_id/task_id args; artifacts under
 * <repo>/.workflow/dsh/<epic_id>/.
 */
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import * as bd from "./lib/bd.js";
import * as core from "./lib/core.js";
import { registerRoleRuntime } from "./lib/wf-role.js";

const name = "wf-tools";
const inject = ["tools", "subagents"];
const Config = z.object({
  resultsRoot: z.string().default(".workflow/dsh"),
  defaultAssignee: z.string().default("pi-workflow.dev"),
});

const okText = {
  type: "object",
  additionalProperties: false,
  properties: {
    ok: { type: "boolean", required: true },
    text: { type: "string", required: true },
  },
};
const renderText = (_args, value) => [{ type: "text", text: value.text }];

const repoParam = { type: "string", required: true, description: "epic worktree 的 canonical 根路径(git rev-parse --show-toplevel)" };
const epicParam = { type: "string", required: true, description: "当前 epic 的 bd id" };

const subtaskSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "string", required: true, description: "逻辑 id,如 01" },
    title: { type: "string", required: true, description: "标题" },
    depends_on: { type: "array", items: { type: "string" }, description: "前置任务逻辑 id(必须前向)" },
    parallel_safe: { type: "boolean", description: "E41 evidence;缺省 false" },
    spec: { type: "string", required: true, description: "完整 Markdown 规格" },
  },
};

/** Wrap a core call into the tool's ok/text contract. */
async function guard(fn) {
  try {
    return { ok: true, text: await fn() };
  } catch (e) {
    return { ok: false, text: `错误:${e.message}` };
  }
}

function apply(ctx, config = {}) {
  registerRoleRuntime(ctx);

  ctx.tools.register(defineTool({
    name: "wf_bd_query",
    description:
      "只读查询 Beads 状态,范围严格限定为当前 epic。action=children 列出子 issue;" +
      "action=ready 列出当前 epic 下就绪且无 blocker 的 task(已过滤 issue_type=task);" +
      "action=blocked 列出被阻塞的 issue 及 blocker;action=show 展示单个 issue(只能查当前 epic 自身或其子 issue,需 issue_id)。不能修改任何 issue。",
    parameters: {
      action: { type: "string", enum: ["children", "ready", "blocked", "show"], required: true, description: "查询类型" },
      repo: repoParam,
      epic_id: epicParam,
      issue_id: { type: "string", description: "action=show 时必需" },
    },
    output: { schema: okText, render: renderText },
    execute: (args) => guard(() => core.bdQuery({ repo: args.repo, epicId: args.epic_id, action: args.action, issueId: args.issue_id })),
  }));

  ctx.tools.register(defineTool({
    name: "wf_bd_task",
    description:
      "对 bd issue 做确定性生命周期操作(原子、单 writer)。" +
      "claim:原子认领 + 写 baseline claim.json。close:硬门(claim.json 存在、commit_sha 存在且是 baseline 之后进入 HEAD 的祖先提交)。" +
      "reopen:重开并清空 assignee。comment:追加备注(text 必需)。claim/close 需要 epic_id。",
    parameters: {
      action: { type: "string", enum: ["claim", "close", "reopen", "comment"], required: true, description: "操作类型" },
      repo: repoParam,
      task_id: { type: "string", required: true, description: "bd issue id" },
      epic_id: { type: "string", description: "claim/close 必需" },
      text: { type: "string", description: "close 的 reason / comment 的内容" },
      assignee: { type: "string", description: `claim 的角色 canonical 名;缺省 ${config.defaultAssignee}` },
      commit_sha: { type: "string", description: "close 时必需" },
    },
    output: { schema: okText, render: renderText },
    execute: (args) => guard(async () => {
      if (args.action === "claim") {
        if (!args.epic_id) throw new Error("claim 需要 epic_id");
        const r = core.bdTaskClaim({ repo: args.repo, epicId: args.epic_id, taskId: args.task_id, assignee: args.assignee || config.defaultAssignee, config });
        return `claimed: baseline=${r.baseline}\n${JSON.stringify(r.claim, null, 2)}`;
      }
      if (args.action === "close") {
        if (!args.epic_id) throw new Error("close 需要 epic_id");
        const r = core.bdTaskClose({ repo: args.repo, epicId: args.epic_id, taskId: args.task_id, commitSha: args.commit_sha, text: args.text, config });
        return `closed ${args.task_id}: commit=${r.commitSha} commits=${r.commits} reason=${args.text ?? ""}`;
      }
      if (args.action === "reopen") {
        bd.reopen(args.repo, args.task_id);
        return `reopened ${args.task_id}(assignee 已清空)`;
      }
      if (!args.text) throw new Error("comment 需要 text");
      bd.comment(args.repo, args.task_id, args.text);
      return `commented ${args.task_id}`;
    }),
  }));

  ctx.tools.register(defineTool({
    name: "wf_split",
    description:
      "把结构化 subtasks 确定性写成规格与当前 epic 的 Beads task(不递归调用主模型)。" +
      "已有 task 时只有 manifest 完全一致才复用,否则拒绝。写入 split.json manifest。",
    parameters: {
      repo: repoParam,
      epic_id: epicParam,
      prd_path: { type: "string", description: "必须是 canonical PRD 路径;缺省用 canonical" },
      subtasks: { type: "array", required: true, items: subtaskSchema, description: "完整 subtask 数组(至少 1 项)" },
    },
    output: { schema: okText, render: renderText },
    execute: (args) => guard(async () => {
      const r = core.splitMaterialize({ repo: args.repo, epicId: args.epic_id, prdPath: args.prd_path, subtasks: args.subtasks, config });
      return r.text;
    }),
  }));

  ctx.tools.register(defineTool({
    name: "wf_lane_init",
    description: "初始化当前 epic lane:把当前 HEAD 记录为 baseline(必须在任何 task 工作之前调用)。写入 lane.json。可选携带初始验证命令。",
    parameters: {
      repo: repoParam,
      epic_id: epicParam,
      verify_command: { type: "string", description: "可选:初始验证命令" },
    },
    output: { schema: okText, render: renderText },
    execute: (args) => guard(() => core.laneInit({ repo: args.repo, epicId: args.epic_id, verifyCommand: args.verify_command, config }).text),
  }));

  ctx.tools.register(defineTool({
    name: "wf_verify_config",
    description: "设置当前 epic lane 的唯一预配置验证命令(不可为空)。只改命令,不动 baseline。",
    parameters: {
      repo: repoParam,
      epic_id: epicParam,
      command: { type: "string", required: true, description: "验证命令;空串会被拒绝" },
    },
    output: { schema: okText, render: renderText },
    execute: (args) => guard(() => `验证命令已设置:${core.verifyConfig({ repo: args.repo, epicId: args.epic_id, command: args.command, config })}`),
  }));

  ctx.tools.register(defineTool({
    name: "wf_verify",
    description:
      "所有 task/bug 关闭后运行预配置验证命令(不接受任意命令参数),写 cumulative.diff 与 verify.json。" +
      "硬门:命令已配置;代码工作树干净(排除 .workflow/.beads);无未关闭 task/bug;PRD 存在;验证期间 HEAD 变化则 ok=false。",
    parameters: {
      repo: repoParam,
      epic_id: epicParam,
    },
    output: { schema: okText, render: renderText },
    execute: (args) => guard(() => core.verifyRun({ repo: args.repo, epicId: args.epic_id, config }).text),
  }));

  ctx.tools.register(defineTool({
    name: "wf_finalize",
    description:
      "处理最终审查:校验 verify.json/final-review.json/final-review.audit.json 的 runId/command/HEAD/hash 与 schema;" +
      "verdict=pass 时把 workflow 工件 commit;fail 时按 blocker/major issues 确定性创建 bug。",
    parameters: {
      repo: repoParam,
      epic_id: epicParam,
    },
    output: { schema: okText, render: renderText },
    execute: (args) => guard(() => core.finalizeRun({ repo: args.repo, epicId: args.epic_id, config }).text),
  }));
}

export { Config, apply, inject, name };
