# 把 build/status 绑定到 delivery identity

## 背景

prepare 产生的 delivery identity 必须进入 pane lifecycle：build 不能从错误 baseline 打开 manifest-bound epic，status 需要让人看到 PRD/split/baseline/task进度。无 manifest 的既有 E17/E31 manual epic 必须继续兼容。

## 实现

- `/wf build` 在有 complete delivery manifest 时，在确保 deterministic worktree 后核对 canonical repo/epic/branch/path、initial HEAD和manifest expected baseline；漂移时 fail closed 且不得报告 ready 或启动 role。
- 处理 build create 后发现 mismatch 的安全 disposition：不得删除或重置未知 worktree/branch，保留 evidence 并明确错误。
- `/wf status` 对 manifest-bound epic 展示 delivery 状态、baseline、PRD/split短hash、closed/total task进度和identity/drift；invalid manifest 必须显式失败而非忽略。
- `/wf close` 继续保持 pane-only、requireIdle、run blocker和worktree/branch保留语义；不得因 delivery 自动 merge/push 或强制关闭未完成 epic。
- 扩展 E17/E31 pane command tests，证明无 manifest兼容和manifest drift gate。

## 验收

- baseline match 可打开，main HEAD/branch/worktree/task identity漂移拒绝。
- status 输出稳定且不把 Beads/Git 任何一方单独当作另一方的替代真相。
- E17/E31现有命令与smoke不回归。

## 范围外

- 不新增 main merge、epic自动close或worktree删除。
- 不实现 SPIKE-4/fanout。
