# 实现 public structured foreground delegation 与 next/review 命令

## 背景

Pi ExtensionAPI 不能直接执行另一个 extension 的 tool executor。pi-subagents 已提供正式 `pi-subagents/delegation` structured event contract，适合 extension-to-extension foreground delegation。

## 实现

- exact loader 支持 public delegation API。
- 实现 request/started/update/response/cancel 相关 client，严格 requestId/ownerRunId/nodeId correlation、timeout、unsubscribe。
- `/wf next <task>` 校验 owned pane、epic child、ready、dev assignee、single active run，原子 claim 后启动一个 fresh foreground dev。
- `/wf review <task>` 只允许 reviewer assignee并加载最新 integration manifest，以 structured schema启动 reviewer。
- 保存 response/usage/runId，写 canonical Beads comment/status；不自动 next/resume/retry。
- 更新 help/completion/status。

## 验收

- 每条命令只发一个 structured request，无 subagent tool/private executor/workflowScript。
- task/cwd/model/effort与 active profile 精确绑定。
- duplicate active run、wrong pane/task/assignee/ready 均 fail closed。
- completed/failed/interrupted receipts可恢复。
