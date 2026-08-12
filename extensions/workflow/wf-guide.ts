import type { AutopilotState } from "./autopilot-state.ts";

export interface WorkflowNextAction {
  phase: AutopilotState["phase"];
  summary: string;
  command?: string;
  reason: string;
}

/** Pure durable-state guidance. Command handlers remain the legality authority. */
export function autopilotNextAction(state: AutopilotState): WorkflowNextAction {
  switch (state.phase) {
    case "planning-awaiting-split":
      return { phase: state.phase, summary: "拆分已批准的 PRD", command: "/wf split", reason: "planning worktree 已绑定；尚未创建 delivery task graph。" };
    case "prepared-awaiting-go":
      return { phase: state.phase, summary: "启动串行 supervised autopilot", command: "/wf go", reason: "任务图与 delivery 已准备完成；尚未启动任何 role。" };
    case "running":
      if (state.control?.request === "stop") return { phase: state.phase, summary: "停止后续调度并保留现场证据", command: "/wf status", reason: state.control.reason };
      if (state.control?.request === "pause") return { phase: state.phase, summary: "等待 cooperative pause 在安全边界生效", command: "/wf status", reason: state.control.reason };
      return { phase: state.phase, summary: "持久化 running 状态需要 restart reconciliation", command: "/wf status", reason: "若没有当前进程持有的 controller lease，/wf go 不会隐式恢复；先检查状态，随后由 typed attention 要求显式 /wf continue。" };
    case "awaiting-human":
      if (state.attention?.category === "stop-requested") {
        return { phase: state.phase, summary: "supervised stop 已终止本次调度", command: "/wf status", reason: "不得再调度 role；/wf continue 不会清除 stop control。仅允许查看状态或执行显式 lifecycle handling。" };
      }
      return { phase: state.phase, summary: "需要人工判断后继续", command: "/wf continue <决策摘要>", reason: state.attention?.reason ?? "缺少 attention reason（state 应被 validation 拒绝）" };
    case "complete-awaiting-close":
      return { phase: state.phase, summary: "交付已完成并等待人工关闭", command: `/wf close ${state.epicId}`, reason: "final verify 与 final review evidence 已持久化；系统不会自动 close、merge、push 或 release。" };
  }
}

export function formatAutopilotNextAction(state: AutopilotState): string {
  const next = autopilotNextAction(state);
  return [
    `状态：${next.phase}`,
    `当前任务：${state.attempt?.currentTaskId ?? "none"}`,
    `下一步：${next.command ? `运行 ${next.command}` : next.summary}`,
    `说明：${next.reason}`,
  ].join("\n");
}
