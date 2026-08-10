# 实现 /wf build、status、close pane 生命周期

## 背景
把 public project-pane API 与 canonical epic worktree 连接成初步可用命令。

## 实现
- `/wf build <epic...>`：验证 bd epic、版本/API preflight、创建/复用 worktree、open + status postcondition、显示 ready task、Trust 人工 gate；不启动 role。
- `/wf status [epic...]`：显示 worktree/branch/pane/runtime/trust/ready task；兼容原 active workflow status。
- `/wf close <epic...>`：必须显式 epic；调用 requireIdle close，working/blocked/unknown fail closed；保留 worktree/branch。
- 更新 help/completion/exports。
- 所有 bd 访问经现有 wrapper，跨 worktree写保持 dolt auto commit。

## 验收
- command/pure helper tests覆盖成功、缺 epic、API/preflight失败、status 与 close guard。
- `/wf build` 源码无 subagent role launch/workflowScript/worktree:true。
- V1 tests/typecheck 不回归。
