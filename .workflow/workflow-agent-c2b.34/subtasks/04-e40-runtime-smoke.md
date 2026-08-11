# 增加真实 PRD-to-reviewed-branch E40 runtime smoke

## 背景

E31 runtime smoke 从手工 Beads task 开始；E40 必须真实证明 approved PRD→production split→prepare→visible pane→逐task dev/review→reviewed local branch→idle close，而且全程没有 auto-next/fanout/main merge/push。

## 实现

- 新增一次性真实 Git+Beads+Herdr fixture 与 `smoke:e40-runtime`。
- fixture 创建 checked approved PRD 与至少两个窄 task（建议有明确 blocks 依赖，依次修改小型 Node 项目），通过 task01 提取的 production split helper 创建 spec/task/dependency/split manifest。
- 通过 production `/wf prepare` helper/command路径生成 delivery manifest 并分配全部task；不得直接 `bd create` task。
- `/wf build` 打开可见 pane，观察 Trust，pane 内保存 `/wf verify npm test`。
- 对每个 ready task 只发送一次显式 `/wf next`，等待 taskId/runId commit；再只发送一次显式 `/wf review` 并等待 task close。证明后继 task 在依赖解除前不 ready 且不会自动启动。
- 最终断言全部 delivery task closed、每个 commit message 绑定 task/run、HEAD 从 delivery baseline 线性前进、main HEAD 不变、status terminal、pane idle后close。
- 断言无 workflowScript/worktree:true/fanout/auto-next/resume/retry/main merge/push。
- finally 清理 pane、worktree、branch、fixture repository、external runtime root，并在任何失败时输出 pane/evidence。

## 验收

- `npm run smoke:e40-runtime` 在精确 Pi/Herdr/pi-subagents 版本上真实通过。
- smoke 源码静态检查禁止手工 task 创建和私有 pane/delegation API。
- cleanup 每一项都有 assertion；无残留临时路径。

## 范围外

- 不调用非确定性 PRD writer 作为 CI 门；checked PRD 代表已由人批准。
- 不做 main merge/push 或 SPIKE-4。
