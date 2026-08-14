/**
 * wf-role — DSH workflow 角色运行时 fork。
 *
 * 原 dsh-tool-subagent 的 agentOptions 只接受 {provider, model, maxTokens},
 * 不支持 reasoningEffort;child 也不安装 ModelSelection,effort 落到 adapter
 * 默认。本模块注册自有 subagent provider("wf-role"),在 child setup 里调用
 * installModelSelection 注入 {provider, model, reasoningEffort},从而支持
 * epic 级每角色 effort(off|minimal|low|medium|high|xhigh|max)。
 *
 * 角色配置来源(每次 spawn 是新进程,env 由 dsh-lane runner 按 lane.json.roles 注入):
 *   WF_<ROLE>_PROVIDER / WF_<ROLE>_MODEL / WF_<ROLE>_EFFORT
 *   ROLE ∈ DEV | REVIEWER | FINAL_REVIEWER | SPLITTER
 */
import { randomUUID } from "node:crypto";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { installModelSelection } from "@deepseek-ai/dsh-agent";
import { SessionId } from "@deepseek-ai/dsh-session";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import {
  appendDelegatedPolicyOverrides,
  applyChildComposition,
  assertSubagentMaxDepth,
  captureDelegatedPolicyOverrides,
  childSessionMeta,
  finalAssistantOutput,
  resolveChildAgentOptions,
  resolveChildDepth,
} from "@deepseek-ai/dsh-subagent";

export const EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const ROLES = {
  dev: {
    env: "DEV",
    description: "实现单个 task 的开发执行者角色(可写;禁止 git 状态变更与 wf_* 递归)。返回结构化 JSON。",
    persona: `你是 workflow-agent 流水线的开发执行者角色(DSH lane 版)。每次调用是 fresh 会话。
合同:只实现当前分配的一个 task。先用 read 读 task 指令与规格文件;只修改该 task 验收所需的路径;不写 .workflow/ .beads/ 运行时工件;禁止 git add/commit/reset/clean/checkout/merge/rebase/cherry-pick/am/apply --index 及任何改动 index、HEAD、refs 的命令(允许只读 git status/diff/rev-parse/log)。
验证:精确运行 task 指令里的 verifyCommand,失败则只在 task 范围内修复并重跑。
最终消息必须只返回一个 JSON object,字段:taskId, filesChanged(string[]), verifyPassed(bool), verifyCommand, verifyOutput, commitSha(null,由 lane 控制器集成), summary。`,
    toolFilter: {
      allow: ["read", "write", "edit", "bash", "grep", "glob"],
      deny: ["subagent", "subagent_fork", "workflow", "wf_bd_task", "wf_split", "wf_verify", "wf_verify_config", "wf_finalize", "job_output", "job_kill"],
    },
  },
  reviewer: {
    env: "REVIEWER",
    description: "只读代码审查角色,对 task commit range 输出结构化判定。",
    persona: `你是 workflow-agent 流水线的代码审查者角色(DSH lane 版)。每次调用是 fresh 会话。
合同:只读审查。读取 task 指令给出的 taskId、规格路径、baseline、commitSha;用 git diff baseline..commitSha 与只读文件检查对照规格审查。
判定维度:规格符合度、正确性、测试/验证覆盖、边界情况、简单性。issues 每条给 file/line/desc 与 severity(blocker|major|minor)。
最终消息必须只返回一个 JSON object,字段:taskId, baseline, commitSha, verdict("pass"|"fail"), issues([{severity,file,line,desc}]), summary。`,
    toolFilter: {
      allow: ["read", "bash", "grep", "glob"],
      deny: ["subagent", "subagent_fork", "workflow", "wf_bd_task", "wf_split", "wf_verify", "wf_verify_config", "wf_finalize", "job_output", "job_kill"],
    },
  },
  "final-reviewer": {
    env: "FINAL_REVIEWER",
    description: "只读最终验收角色,对照 PRD/verify/diff 输出严格验收 JSON。",
    persona: `你是 workflow 最终验收审查者角色(DSH lane 版)。每次调用是 fresh 会话。
合同:只读。读取 task 指令指定的 exact PRD、verify.json 与 cumulative.diff,逐条对照全部验收标准。
无论 verify 结果如何,你的整条最终消息必须只包含一个完整的严格 JSON object,前面和后面都不得有任何说明文字或代码块围栏(不允许片段):字段 runId(逐字复制 verify.json.runId), verdict("pass"|"fail"), issues([{severity,file,line,desc}],severity 只能是 blocker|major|minor;verify 失败时至少一条 blocker 描述失败原因), acceptanceChecks([{criterion,status("pass"|"fail"),evidence}],至少 1 项), summary(非空字符串)。`,
    toolFilter: {
      allow: ["read", "grep", "glob"],
      deny: ["bash", "write", "edit", "subagent", "subagent_fork", "workflow", "wf_bd_task", "wf_split", "wf_verify", "wf_verify_config", "wf_finalize", "job_output", "job_kill"],
    },
  },
  splitter: {
    env: "SPLITTER",
    description: "只读 PRD 拆分角色,输出结构化垂直切片候选。",
    persona: `你是 workflow 的 PRD 只读拆分角色(DSH lane 版)。每次调用是 fresh 会话。
合同:读取 task 指令指定的 canonical PRD 与必要的只读仓库上下文,把 PRD 拆成按实现顺序排列的垂直切片候选。不写任何文件、不碰 Beads、不改 Git。
最终消息必须只返回一个 JSON object,字段:subtasks([{id(如"01"), title, depends_on(string[],必须前向), spec(完整 Markdown 规格)}]), summary。`,
    toolFilter: {
      allow: ["read", "grep", "glob"],
      deny: ["bash", "write", "edit", "subagent", "subagent_fork", "workflow", "wf_bd_task", "wf_split", "wf_verify", "wf_verify_config", "wf_finalize", "job_output", "job_kill"],
    },
  },
};

function roleConfig(role) {
  const prefix = `WF_${ROLES[role].env}_`;
  const provider = process.env[`${prefix}PROVIDER`];
  const model = process.env[`${prefix}MODEL`];
  const effort = process.env[`${prefix}EFFORT`];
  if (!provider || !model) return undefined;
  if (effort && !EFFORT_LEVELS.includes(effort)) throw new Error(`wf-role: ${role} effort ${effort} 不在 ${EFFORT_LEVELS.join("/")}`);
  return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
}

/** Fork of startInProcessRun + installModelSelection(effort)。 */
async function startWfRoleRun(request) {
  assertSubagentMaxDepth(request.maxDepth);
  if (request.signal.aborted) throw new Error("subagent start aborted before publication");
  const parent = request.parent;
  const childDepth = resolveChildDepth(parent, request.maxDepth);
  const childId = SessionId(randomUUID());
  const inherited = captureDelegatedPolicyOverrides(parent);
  const requested = request.agentOptions ?? {};
  const { effort: _skip, ...cleanAgentOptions } = requested;
  const selection = {
    provider: requested.provider ?? parent.options.provider,
    model: requested.model ?? parent.options.model,
    ...(requested.reasoningEffort !== void 0 ? { reasoningEffort: requested.reasoningEffort } : {}),
  };
  const setup = (childCtx) => {
    appendDelegatedPolicyOverrides(childCtx.agent.session, inherited);
    applyChildComposition(childCtx, parent, {
      persona: request.persona,
      toolFilter: request.toolFilter,
    });
    installModelSelection(childCtx, { current: selection, assembled: void 0 });
  };
  const handle = await parent.ctx.agents.create({
    sessionId: childId,
    meta: childSessionMeta(parent, childDepth, 0),
    agentOptions: resolveChildAgentOptions(parent, cleanAgentOptions, childDepth),
    signal: request.signal,
    setup,
  });
  const child = handle.agent;
  let cancelled = false;
  const onAbort = () => {
    cancelled = true;
    child.cancel({ kind: "parent" });
  };
  request.signal.addEventListener("abort", onAbort, { once: true });
  if (request.signal.aborted) onAbort();
  const result = (async () => {
    try {
      if (!cancelled) {
        child.followup(createUserMessage({ content: request.prompt, source: { kind: "user" } }));
        await child.whenIdle();
      }
      if (cancelled) throw new Error("subagent run aborted");
      const output = finalAssistantOutput(child.session.events) ?? [];
      return { output };
    } finally {
      request.signal.removeEventListener("abort", onAbort);
    }
  })();
  return {
    id: childId,
    localAgent: child,
    result,
    async dispose() {
      request.signal.removeEventListener("abort", onAbort);
      cancelled = true;
      const [disposal] = await Promise.allSettled([handle.dispose(), result]);
      if (disposal.status === "rejected") throw disposal.reason;
    },
  };
}

function outputText(output) {
  return (output ?? [])
    .filter((block) => block && typeof block === "object" && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
}

const roleOkText = {
  type: "object",
  additionalProperties: false,
  properties: {
    ok: { type: "boolean", required: true },
    text: { type: "string", required: true },
  },
};
const renderRoleText = (_args, value) => [{ type: "text", text: value.text }];

/** 注册 "wf-role" provider + 四个角色工具。 */
export function registerRoleRuntime(ctx) {
  ctx.subagents.registerProvider({
    name: "wf-role",
    inheritsParentContext: false,
    capabilities: { persona: true, toolFilter: true, depthLimit: true, outputSchema: false },
    start: startWfRoleRun,
  });

  for (const [role, def] of Object.entries(ROLES)) {
    const toolName = `wf_${role}`;
    ctx.tools.register(defineTool({
      name: toolName,
      description: `${def.description} 模型/effort 由 epic lane 配置路由(lane.json.roles.${role})。`,
      parameters: {
        description: { type: "string", required: true, description: "A short (3-5 word) description of the delegated task, for display." },
        prompt: { type: "string", required: true, description: "The complete, self-contained task for the subagent." },
      },
      output: { schema: roleOkText, render: renderRoleText },
      async execute(args, exec) {
        const parent = exec.agent;
        if (!parent) throw new Error(`wf-role ${role} requires a calling agent`);
        const cfg = roleConfig(role);
        if (!cfg) throw new Error(`wf-role ${role} 未配置模型:lane.json.roles.${role} 缺失(先 role-set 或套用模板)`);
        const request = {
          label: args.description,
          prompt: [{ type: "text", text: args.prompt }],
          parent,
          agentOptions: cfg,
          persona: def.persona,
          toolFilter: def.toolFilter,
          maxDepth: 2,
        };
        const run = await ctx.subagents.start("wf-role", { ...request, signal: exec.signal });
        try {
          const { output } = await run.result;
          return { ok: true, text: outputText(output) };
        } finally {
          await Promise.allSettled([run.dispose()]);
        }
      },
    }));
  }
}
