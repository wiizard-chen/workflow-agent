# E41.6：真实 Herdr E2E、静态安全策略、文档与最终验收

## 背景

E41 必须用与生产相同的 splitter/materializer/prepare/build/dev/integration/review/final evidence 路径证明正常 UX，同时保留 E40 manual recovery smoke，不允许测试伪造 task 或弱化旧安全断言。

## 实现范围

- 新增 `scripts/e41-runtime-smoke.mjs` 与 `test/e41-runtime-smoke.test.mjs`。Disposable fixture 使用两项真实依赖 task；调用 production pane-side split path，不能直接 `bd create` task 伪造。
- Runtime 流程：创建 canonical PRD/workflow state/epic → `/wf build` before task → 观察 human Trust gate（extension 不推断）→ pane 保存 safe verify command → `/wf split` → 一次 `/wf go` → 两项 task 串行 dev/integration/review → delivery-bound verify/final-review → `complete-awaiting-close` → 仅 fixture cleanup 显式 close。
- Receipt 记录 Pi/Herdr/pi-subagents/API exact tuple、main before/after、planning PRD/baseline、splitter request/result provenance、split/delivery/binding hashes、Beads exact graph、ordered dev/review IDs、repair/retry counts、task commits、final verify/review evidence、open pane before cleanup与cleanup结果。
- 新增 static source policy：禁止 private pane API、`herdr pane run`/direct key-text injection、workflowScript/worktree:true、daemon/background queue、multi-writer、Trust inference、automatic close/merge/push/release。
- 保持 E40 smoke 逐项 explicit next/review、no-auto-next、idle close 断言；共享 additive API 变化只做兼容，不弱化 contract。
- 更新 README、V2-Lite Charter/RFC/help、E40 receipt（标记 manual recovery path）并生成 E41 permanent receipt。
- 跑完整 deterministic gates、exact package provenance、pinned pi-subagents tests、真实 E17/E31/E40/E41 smoke；独立 final reviewer 对完整 E41 diff/PRD PASS 后关闭 task/epic。

## 验收标准

- `npm run test:e41-static` 与 `npm run smoke:e41-runtime` 新增并通过。
- E41 smoke 一次 `/wf go` 完成两个 dependent tasks，main unchanged、single writer、ordered commits、all reviewed、final evidence pass、pane在显式cleanup前仍open。
- E40 runtime/static gate不回归，继续证明 manual recovery路径无 auto-next。
- 全套 V1/V2/typecheck/boundary/package/provenance/runtime gates通过。
- Permanent receipt 包含 exact hashes/IDs/commands/residual constraints；独立 final reviewer 零 blocker/major。
- 无残留 pane、fixture process、runtime temp、fixture worktree/branch。实现分支按产品/会话策略保留，未经人授权不 push/merge。

## 验证

完整命令以 PRD 和 package scripts 为准，至少包括：

```bash
npm run test:v1
npm run test:v2
npm run typecheck
npm run validate:v2-boundaries
npm run test:e17-api
npm run test:e17-worktrees
npm run test:e17-commands
npm run test:e17-provenance
npm run test:e31-context
npm run test:e31-dev-contract
npm run test:e31-delegation
npm run test:e31-integration
npm run test:e40-static
npm run test:e41-static
npm run smoke:e17-runtime
npm run smoke:e31-runtime
npm run smoke:e40-runtime
npm run smoke:e41-runtime
git diff --check
```

## 范围外

- SPIKE-4/task parallelism。
- E42 PRD revision。
- 自动 merge/push/release。
