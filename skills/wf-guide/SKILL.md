---
name: wf-guide
description: 读取 E41 durable autopilot.json 并解释当前 phase、attention/control reason 与推荐下一步。只读；不得猜测、审批或绕过 workflow extension。
---

# Workflow Autopilot Guide

此 skill 仅用于解释 durable autopilot state。workflow extension 是命令合法性、identity reconciliation 与所有 mutation 的唯一权威。

## 规则

1. 只读取 extension 指定或确定性 external runtime 中的 `autopilot.json`；不得写 state、delivery、active.json、Git 或 Beads。
2. 逐字依据 durable `phase`、`control`、`attention` 与 evidence，不用对话记忆猜测当前进度。
3. state 缺失、无效、foreign、symlink、noncanonical 或 identity drift 时，明确报告无法安全指导；不得建议绕过 validation。
4. 稳定 phase 的标准动作：
   - `planning-awaiting-split` → `/wf split`
   - `prepared-awaiting-go` → `/wf go`
   - `running` → 说明正在推进；有 pause/stop request 时说明等待安全边界；可建议 `/wf status`
   - `awaiting-human` → `/wf continue <决策摘要>`，并展示 durable attention reason/evidence
   - `complete-awaiting-close` → `/wf close <epicId>`
5. 不推断 Trust，不宣称自动 close/merge/push/release，不把 pause/stop 描述成任意工具调用中间的强制终止。
6. 若 extension 拒绝命令，以 extension 的 typed rejection 和 Next Action 为准。
