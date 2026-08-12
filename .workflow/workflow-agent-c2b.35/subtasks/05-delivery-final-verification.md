# E41.5：Delivery-bound Final Verify 与 Structured Final Review

## 背景

V1 `run_verify/finalize_test` 绑定 active main workflow；E41 delivery 代码位于 `epic/<id>` worktree，必须提供新的 exact delivery-bound completion evidence，不能认证错误 HEAD。

## 实现范围

- 新增 `delivery-verification.ts`：读取/验证 stable delivery manifest snapshot/binding、PRD/split hashes、Beads exact graph、所有 delivery task closed、无 blocking run、owned pane open、safe pane verify command、clean worktree、HEAD 为 baseline descendant。
- Verify command 必须来自 pane 显式保存配置；不得静默 fallback 到 main workflow command。运行于 epic worktree，capture bounded stdout/stderr/exit；验证前后 HEAD、index/worktree cleanliness不变。
- 保存 external immutable evidence envelope 与 `baselineHead..epicHead` cumulative diff，绑定 runId、delivery manifest/binding SHA、PRD/split SHA、command、pre/post HEAD、task counts、diff SHA。
- 新增 V2 final-review marker/schema/prompt/provenance validation；扩展 `.pi/agents/final-reviewer.md` 保留 V1 合同同时支持 fresh foreground structured response。
- Final reviewer 只读 exact PRD、verify envelope、cumulative diff；返回 runId、verdict、完整 acceptanceChecks、issues、summary。不得使用 intercom/contact_supervisor/detach。
- 验证 exact model/effort、launch contract、runId/evidence hashes、acceptance coverage 与 verdict。Transient read-only provider failure最多按 E41.3 重试 2 次。
- Verify/final-review fail 进入 typed awaiting-human；不自动 reopen任意 closed task、不复用 V1 bug creation。
- 仅 verify success + final reviewer PASS 更新 autopilot state 为 `complete-awaiting-close`；输出下一步 `/wf close <epicId>`，保持 pane/worktree/branch。

## 验收标准

- Tests 拒绝 missing verify config、open tasks、dirty/staged worktree、non-descendant HEAD、manifest/binding/PRD/split/Beads drift、command failure、post-command mutation、stale reviewer replay、incomplete acceptance coverage、provenance drift。
- Passing evidence 精确绑定 reviewed epic HEAD，canonical main HEAD 不变。
- Completion 不关闭 pane、不关闭 product epic、不 merge/push/release。
- V1 final-reviewer 与 `run_verify/finalize_test` tests 不回归。

## 验证

至少运行：

```bash
node --experimental-strip-types --test test/delivery-final-verification.test.ts
npm run test:v1
npm run test:e31-delegation
npm run typecheck:v1
```

## 范围外

- 不实现 E42 revision generations。
- 不实现发布或 main merge。
