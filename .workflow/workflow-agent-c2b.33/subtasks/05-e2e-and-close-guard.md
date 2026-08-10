# Active-run close guard、真实 pane E2E 与最终交付

## 背景

E31 完成需要证明 project pane 在 Trust 后真实拥有 `/wf next/review`，dev 可见前台执行、patch安全集成、review关闭 task，并且 active/partial run 阻止 pane close。

## 实现

- `/wf status` 展示外置 run state与最近 receipt。
- `/wf close` 在 public pane idle gate前检查 running/paused/partial-cleanup/integration-failed。
- disposable repo + Beads epic/task + real Herdr pane smoke：Trust、next、patch commit、review、task close、pane close、清理。
- package/provenance tests证明 pane命令来源唯一。
- 更新 README和 E31 receipt。
- 运行 full workflow、E17、E31、upstream exact pin验证。

## 验收

- active/partial run close fail；terminal clean run可close。
- 真实 E2E无自动下一项、无fanout、无main merge/push。
- 所有临时 pane/worktree/branch/repo清理。
- independent final review PASS。
