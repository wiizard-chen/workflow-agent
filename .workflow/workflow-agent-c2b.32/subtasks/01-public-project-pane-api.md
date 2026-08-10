# A0：公开 pi-subagents project-pane API

## 背景
当前 project pane 仅是 `subagent` LLM tool management action。实现正式 export，让其他 Pi extension 可确定性调用。

## 实现
- 在 fork `wiizard-chen/pi-subagents`、branch `wf/public-project-panes-v1`、upstream base `fff1801cd229512f6c04b6a682856cb52fa93815` 工作。
- 新增 `pi-subagents/project-panes` export 与 API version 1。
- 将 open/status/close 抽成 structured core；现有 management action 复用 core 并保持文本兼容。
- status 暴露 bounded Herdr pane runtime projection 与 `trust: human-verification-required`。
- close 支持 `requireIdle:true`，非明确 idle 一律拒绝。
- 补 unit/integration tests、docs、CHANGELOG。

## 验收
- `npm run typecheck`、`npm run test:all` 通过。
- existing action tests 与新增 public API tests 通过。
- commit 推送到 fork branch；记录 exact SHA。
- 向 upstream 创建 PR。

## 范围外
不实现 workflow `/wf` 命令，不探测或绕过 Pi Trust，不增加 socket/private API。
