# E41.3：抽取可复用 Dev/Review Primitives 与有界 Repair/Retry Evidence

## 背景

现有 `/wf next` 和 `/wf review` 已安全完成 foreground dev→integration→review，但它们是 UI wrapper，controller 需要 typed result、retry feedback 与 fresh attempt semantics，不能解析通知文本或恢复半死 child。

## 实现范围

- 从 `extensions/workflow/commands/manual-tasks.ts` 抽取 controller 可调用的 `runPaneDevTask`、`runPaneReviewTask`（或等价 typed primitives），保留原命令为 thin recovery/debug wrapper 且行为兼容。
- Primitive 显式接收 `PaneExecutionContext`、event bus、controller attempt ID、retry feedback/previous review evidence 与可选 cooperative abort signal。
- 继续强制 owned verified open pane、exact pane-root cwd、ready canonical assignee、无 blocking run、clean/stable HEAD、atomic Beads claim、one foreground structured delegation、exact provenance、no-commit capture、temporary-index integration、read-only review、pass-only close。
- 返回 typed integration manifest、review issues/verdict、run/child IDs、failure class、pane run terminal status；controller 不需要解析 summary/error text。
- 扩展 dev prompt 支持明确 retry feedback 与 controller attempt binding；每次 repair 是 fresh child/run，在当前 HEAD 上 forward-only 新 integration commit，不 amend/reset/drop 历史。
- 增加 normalized review issue fingerprint helper。最多 3 个 repair rounds；相同 issue set 连续达到 configured threshold 时停止。
- 增加窄 transient failure classifier：仅显式 provider/transport pre-mutation failure，或 read-only splitter/final-reviewer transient failure，可 fresh retry最多 2 次。Timeout/interrupted/dirty/partial-cleanup/integration-failed/unknown mutation 一律不得自动 retry。
- Reconcile `active.json`：持久 running/paused/awaiting-integration 或现场不明不得当作可安全重试；返回 human attention evidence。

## 验收标准

- 原 `/wf next`、`/wf review` 现有测试与 runtime contracts 不回归。
- 新测试证明严格 dev→integration→review 顺序、typed evidence、retry feedback传播、fresh run IDs、forward-only commits。
- Repair 第 4 轮被拒绝；same-issue threshold 提前停止。
- Transient retry最多 2 次且仅 pre-mutation/read-only；dirty、timeout ambiguity、partial-cleanup、integration-failed 不重试。
- 任何不安全失败保留 artifacts/state/Beads comments，不 destructive cleanup。

## 验证

至少运行：

```bash
npm run test:e31-context
npm run test:e31-dev-contract
npm run test:e31-delegation
npm run test:e31-integration
npm run typecheck:v1
```

## 范围外

- 不在本 task 写 `/wf go` 主循环。
- 不实现 PRD revision。
- 不实现 task worktree/fanout。
