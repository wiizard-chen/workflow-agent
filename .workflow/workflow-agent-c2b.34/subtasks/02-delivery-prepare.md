# 实现 delivery manifest 与显式 /wf prepare

## 背景

production split 创建的是未分配 task，而 E17 `/wf build` 必须拒绝 unassigned ready task。需要一个独立显式步骤把完整、已批准且可对账的 split 图路由到 V2 pane，同时固化外置 delivery baseline；不得让 `/wf build` 静默分配。

## 实现

- 新增版本化 external delivery manifest core，布局在 deterministic epic worktree base 的 `.pi-workflow-runtime/<epicId>/delivery.json`。
- manifest 绑定 canonical repository root、epicId、deterministic branch/worktree path、PRD path/hash、split manifest path/hash、task IDs/dependencies、prepare-time full HEAD、assignment progress和状态。
- runtime/lock/temp/manifest 使用 canonical/symlink-safe 校验、exclusive no-follow lock/temp、fsync+atomic rename；complete identity drift拒绝覆盖。
- 新增 `/wf prepare <epicId>`：从当前 repo唯一定位该 epic 的 workflow state/canonical PRD/complete split manifest；精确对账 Beads children与manifest；只接受全部 open 且 unassigned或已分配 `pi-workflow.dev` 的 task；foreign/reviewer/in_progress/closed/extra/missing task fail closed。
- 所有 eligible task（含被依赖阻塞者）经 canonical root `extensions/bd.ts` 分配 `pi-workflow.dev`；partial assignment失败保留可恢复 evidence，同身份重试幂等。
- 注册命令、help/completion，并提供纯 helper/依赖注入测试。

## 验收

- success、idempotent retry、partial assignment recovery及所有负向身份/状态/symlink测试通过。
- `/wf prepare` 不创建 worktree/pane、不启动 role、不改 Git history/index/worktree。
- `/wf build` 对未 prepare 的 unassigned ready task仍保持既有拒绝。

## 范围外

- 本 task不绑定 build/status，也不跑真实 Herdr smoke。
- 不自动调用 prepare，不自动选择 epic/task。
