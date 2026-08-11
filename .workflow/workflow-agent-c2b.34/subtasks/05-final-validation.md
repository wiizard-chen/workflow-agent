# 完成 E40 文档、全套兼容与最终验收

## 背景

E40 是 V2-Lite 本地主链的端到端门，需要完整兼容验证、永久 receipt 和独立最终验收，且必须准确记录 SPIKE-4 为 E40 后可选增强而非当前能力。

## 实现

- 更新 README、command help 和 V2 文档，给出 approved PRD→dry-run split→prepare→build→next/review→status/close 的用户流程。
- 新增 `docs/v2/E40_LOCAL_PRD_E2E_RECEIPT.md`，记录精确 runtime/package/API 版本、fixture PRD/hash、delivery baseline/hash、task/run/commit/review identity、status/close/cleanup和禁止项。
- 运行全部 V1/V2、E17/E31/E40、typecheck、boundary、package provenance、exact pinned API、package compatibility与isolated upstream pi-subagents验证。
- 对完整 E40 baseline diff 生成 deterministic verify artifact并请求独立 reviewer/final-reviewer；修复所有 blocker/major后才close。
- 在 Beads 写入 E40 汇总；所有 child关闭后关闭epic。不得push/merge受保护分支。

## 验收

- 全部验证命令通过，final reviewer按PRD每项验收给出PASS。
- permanent receipt可从commit和runtime evidence复现结论。
- git工作树干净；只保留本地E40实现branch，是否push/merge交给人决定。

## 范围外

- 不把 SPIKE-4 标为 passed；不启用 fanout。
- 不发布 release、不 merge/push main。
