# E17 runtime revalidation 与初步可用 smoke

## 背景
pi-subagents contract 变更后必须重跑 SPIKE-3 类真实验证，并形成永久 receipt。

## 实现
- 在 disposable Git repo + bd epic 上运行真实 worktree/open/status/idle-close。
- 验证 exact Pi 0.84.1、Herdr 0.8.0、fork SHA/API v1。
- 对账 canonical top-level、branch、binding projectRoot、pane id、ready task visibility。
- 验证 build 不启动角色；close 后 binding 消失，worktree保留且可清理。
- 更新 `docs/v2/SPIKE_projectPanes.md` 或 E17 receipt，记录新版本敏感结果。
- 清理 disposable panes/worktrees/branches/repo。

## 验收
- upstream 与 workflow 全部 tests/typechecks通过。
- 真实 smoke 有可复现命令与结果。
- reviewer/final review 无 blocker。
