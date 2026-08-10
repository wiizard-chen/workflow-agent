# 实现 pane-root patch capture、revert 与 staged integration

## 背景

SPIKE-4 pending 时 dev 在 epic root 工作但不 commit。只有成功 run 才能捕获 patch、恢复 clean root并重新 staged apply/commit；失败/中断必须保留 partial-cleanup。

## 实现

- clean baseline/HEAD/real-index gate。
- 外置 run artifact directory和 manifest。
- 使用独立 `GIT_INDEX_FILE` 从 HEAD 构建临时 index，纳入 tracked/untracked/binary改动。
- 验证 changed path 安全、真实 index 未变、`git diff --cached --check`。
- 生成 binary/full-index plain patch 与 sha256。
- capture 成功后才 reset hard base + 受控 clean（保留 `.pi-subagents`）。
- 严格执行 `git apply --check`、`git apply --index`、cached check、taskId/runId commit。
- manifest绑定 base/head/patch/paths/commit；Beads comment并将 task重新开放给 reviewer。
- reviewer pass close；fail重新开放给 dev。

## 验收

- 真实 Git tests覆盖 tracked/untracked/binary、real index不变、HEAD drift、dirty baseline、dev failure、capture failure、apply failure、成功 commit。
- 失败/interrupt不 reset/clean。
- 禁止 git am和真实 index capture add-A。
