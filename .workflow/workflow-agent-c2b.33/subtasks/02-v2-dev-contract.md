# 增加 V2 pane-root dev no-commit contract

## 背景

当前 dev system contract 服务 V1，要求自行 stage/commit。E31 必须保留 V1 行为，同时让带明确 marker 的 V2 task 禁止 stage、commit、reset 和 clean。

## 实现

- 在 `.pi/agents/dev.md` 添加 marker 驱动的优先合同。
- V2 contract 限定 cwd=expected epic root、单 task、允许实现和自验、禁止 Git history/index/cleanup 操作。
- 要求最终报告 changed paths、tests、residual risks，不声称 commit。
- launcher prompt 带 expected cwd/base/task/artifact 边界。
- 静态与行为测试证明 V1 默认段仍存在，V2 marker 段覆盖自提交要求。

## 验收

- 无 marker 时 V1 self-commit contract 不变。
- 有 marker 时 dev 明确不得 git add/commit/reset/clean。
- dev 首次写入前必须验证 canonical cwd。
