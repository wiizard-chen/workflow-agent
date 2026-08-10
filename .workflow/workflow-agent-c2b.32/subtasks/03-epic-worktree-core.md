# 实现 canonical epic worktree core

## 背景
`/wf build` 需要在仓库外创建可复用的 per-epic worktree，不污染主工作树。

## 实现
- 新建 pane/worktree lifecycle module。
- 从 absolute git common dir 推导默认 `.wf/<repo>/<epic-id>` 根，支持 `WF_EPIC_WORKTREE_ROOT` 测试覆盖。
- branch 固定 `epic/<epic-id>`。
- 创建/复用时验证 worktree canonical top-level、branch、deterministic path；不 reset/rebase。
- 提供 worktree 枚举与结构化错误。
- 所有 Git 调用 argv 化，不经拼接 shell。

## 验收
- temp Git repo tests覆盖首次创建、重复复用、branch/path 冲突、worktree 枚举。
- 主工作树 dirty 时不被 add/reset/commit。
