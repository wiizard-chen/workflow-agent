# E40：本地 PRD 到 reviewed epic commit 端到端门

## 问题陈述

E17 已证明 workflow 能为 Beads epic 建立确定性的 external Git worktree，并通过公开 project-pane API 打开、查询和安全关闭可见 Herdr pane。E31 已证明人在 pane 内显式执行 `/wf next <task>` 与 `/wf review <task>` 时，可以完成 V2 no-commit dev、外置 patch capture、staged integration、task-bound commit、独立 reviewer 和 close guard。

当前仍缺少一条被产品入口完整证明的链路：E31 smoke 直接用 `bd create` 手工创建 task/spec，绕过了 approved PRD、生产 split manifest 和 canonical role routing。实际 PLAN `/execute --dry-run` 产出的 task 默认未分配，而 `/wf build` 为保持 E17 fail-closed 语义会拒绝 unassigned ready task。因此用户还不能从一份已批准 PRD 顺畅、确定性地进入 E17/E31 pane 执行链。

E40 要把这两段连接起来，并以真实、一次性、本地 Herdr E2E 证明：**approved PRD → 生产 split → 显式 prepare/route → visible pane → explicit dev → staged task commit → explicit review → reviewed local epic branch → idle pane close**。

## 用户目标

作为本地单一可信操作者，我希望完成 PRD 后只需显式准备并打开对应 epic pane，随后逐个选择 task 实现和审查，最终得到一个所有目标 task 都经过 reviewer 的本地 epic branch；系统不得偷偷执行下一项、并行 fanout、合并 main 或 push。

## 用户可见流程

推荐的 V2-Lite 流程：

```text
/wf new <需求> <repo>
...人与主 Pi session 收敛需求...
/wf prd
/wf verify <safe command>
/execute --dry-run                 # 使用生产 split tool 创建 task/spec/split manifest
/wf prepare <epicId>              # 显式把完整 split 图路由到 pane dev，并固化 delivery baseline
/wf done
/wf build <epicId>                # 只开 pane，不启动 role

# 在可见 epic pane 中接受 Trust
/wf verify <safe command>
/wf next <taskId>                 # 一次一个
/wf review <taskId>               # 一次一个
...对剩余 ready task 重复，永不自动 next...
/wf status <epicId>
/wf close <epicId>                # pane idle 且无 blocking run；保留 reviewed epic branch/worktree
```

E40 的 deterministic smoke 可以使用 checked fixture PRD 和确定性 split payload，避免把非确定性的 PRD-writing 模型质量当作 CI 门；但必须调用与 `split_prd_to_tasks` 相同的生产 materialization API，不能像 E31 一样直接手工 `bd create` task。

## 已批准架构决策

### 1. `/wf prepare <epicId>` 是显式桥接步骤

- `/wf build` 继续保持 E17 语义：遇到 unassigned 或非 canonical ready task 时，在创建 worktree/pane 前拒绝；不得静默自动分配。
- `/wf prepare` 是独立、显式的 Beads mutation 命令。它只处理一份完整、可对账的 production split manifest。
- prepare 将符合条件的所有 open task（包括当前被依赖阻塞、未来才会 ready 的 task）分配给 `pi-workflow.dev`。
- 已经分配给 `pi-workflow.dev` 的 task 允许幂等复用。
- 任一 task 为 `in_progress`、`closed`、foreign assignee、reviewer/final-reviewer assignee，或 task 集与 split manifest 不一致时，prepare 必须 fail closed，不得覆盖。
- 所有 Beads 读写使用 canonical main repository root，并经 `extensions/bd.ts` 的 `--dolt-auto-commit on` wrapper。

### 2. 生产 split materialization 必须可复用和可测试

把 `split_prd_to_tasks` 当前内联的文件/Beads/依赖/manifest materialization 提取为单一 production helper：

- Pi tool 与 E40 smoke 调用同一 helper；
- 输入为 canonical workflow context、canonical PRD 和结构化 subtasks；
- 保留已有 creating/complete/failed manifest、PRD hash、partial failure 拒绝重复、依赖顺序和幂等 reuse 语义；
- 不允许 E40 smoke 自建 task 来伪造“PRD → task”链路；
- 不改变 V1 `/execute` 的 claim/self-commit/reviewer/finalize 合同。

### 3. 外置 delivery manifest 绑定 PRD、split、task 与基线

prepare 在 deterministic epic runtime root 外置保存版本化 `delivery.json`，至少包含：

- schema/version 与状态；
- canonical repository root；
- epicId；
- deterministic branch 和 worktree path；
- canonical PRD path/hash；
- split manifest path/hash；
- 精确 task ID 列表及每个逻辑 task 的依赖；
- prepare 时 canonical main HEAD，作为 expected epic baseline；
- created/updated 时间和已完成 assignment 列表。

安全要求：

- runtime root、manifest、lock、temp file 都必须拒绝 symlink/foreign/noncanonical layout；
- 使用 exclusive no-follow lock、exclusive temp create、fsync + atomic rename；
- prepare partial failure 保留 `preparing`/`failed` evidence，允许只对同一 PRD/split/task/baseline 身份做安全恢复；
- complete manifest 的 PRD、split、task 集、repo、epic、branch/path 或 baseline 漂移时拒绝重放/覆盖；
- `/wf build` 若发现该 epic 有 delivery manifest，必须在 worktree/pane 创建后核对 worktree identity、branch 和初始 HEAD 与 manifest expected baseline 完全一致；不一致时关闭/保留策略必须 fail closed，不启动 role；
- 无 delivery manifest 的既有 E17/E31 手工 epic 保持兼容，但 E40 full-flow receipt 必须证明走了 manifest-bound 路径。

### 4. 状态与关闭语义

- `/wf status` 对有 delivery manifest 的 epic 展示 PRD/split identity、baseline、task reviewed/total 进度和 drift 状态。
- `/wf close` 仍表示关闭 pane，不负责 merge/push，也不删除 epic worktree/branch。
- `/wf close` 继续允许操作者在无 active/partial/integration-failed run、pane idle 时暂停未完成 epic；E40 最终成功场景额外证明所有 delivery task 已 closed 后才执行 close。
- local epic branch 是代码交付真相；Beads task closed 是 review 完成真相。E40 不自动关闭 Initiative、不合回 main。

### 5. SPIKE-4 不属于 E40

SPIKE-4 已被人明确决定为 E40 后的可选增强。E40 继续只允许：

- 一个 visible epic pane；
- 一个 foreground `async:false` role run；
- pane-root V2 no-commit dev；
- task patch 串行 staged integration；
- task reviewer 显式逐项启动。

禁止 `workflowScript`、`worktree:true`、managed task worktree、fanout、auto-next、auto-resume 和自动 retry。

## 失败语义

- PRD 或 split manifest 不存在、hash 不一致、结构无效：prepare 在任何 assignment 前失败。
- split task 集与 Beads children 不一致：prepare 失败，不猜测、不补建、不删除。
- foreign/pre-existing lifecycle 状态：prepare 失败，不覆盖 assignee/status。
- assignment 中途失败：保留外置 failed/preparing receipt 和已分配 ID；再次运行只允许相同身份恢复。
- prepare 后 main HEAD 变化、epic branch/worktree 已从其他 baseline 建立：`/wf build` 拒绝 manifest-bound pane open。
- role/patch/review 失败：沿用 E31 的 `partial-cleanup`、`integration-failed`、`review-failed` 语义，不自动继续。
- E2E 任一步失败：保留足够 pane/run/delivery 证据后清理 disposable fixture；不得把失败伪装为通过。

## 验收标准

- [ ] production `split_prd_to_tasks` 与 E40 smoke 共用同一 deterministic split materialization helper；已有 V1 split/reuse/partial-failure 行为不回归。
- [ ] `/wf prepare <epicId>` 只接受 canonical PRD + complete split manifest + 精确 Beads task 图，并显式将全部 eligible open task 路由为 `pi-workflow.dev`。
- [ ] prepare 对 foreign assignee、reviewer/in-progress/closed task、task 集漂移、PRD/split hash 漂移、symlink/foreign runtime root 全部 fail closed，且不会静默覆盖。
- [ ] 外置 `delivery.json` 以原子、可恢复、身份绑定的方式保存 repo/epic/branch/worktree/PRD/split/tasks/baseline。
- [ ] `/wf build` 对 manifest-bound epic 核对 exact branch/worktree/baseline 后才报告 pane ready；漂移时不启动 role。
- [ ] `/wf status` 显示 delivery baseline、identity/drift 和 closed/total task 进度。
- [ ] 真实 disposable Herdr E40 smoke 从 fixture approved PRD 调用 production split helper与 `/wf prepare`，而不是直接创建 task。
- [ ] E40 smoke 观察 Trust，配置 pane verify，逐个显式执行 dev/review，生成 taskId/runId commit，所有 delivery task closed，且没有自动 next/fanout。
- [ ] E40 smoke 最终显示 reviewed local epic HEAD、terminal receipts、idle close；main HEAD 不变、无 merge/push，worktree/branch 按命令语义保留到测试 cleanup。
- [ ] E40 smoke 完成后清理全部临时 pane、worktree、branch、fixture repo 和 runtime root。
- [ ] E17/E31/E40 单元、真实 Git、runtime smoke、package provenance、exact pinned public API、V1/V2 tests/typecheck/boundary validation 全部通过。
- [ ] 独立 reviewer 与 final reviewer 对完整 E40 diff/PRD 给出 PASS，永久 receipt 记录版本、命令、run/commit/task/delivery identity 和 residual constraints。

## 垂直任务建议

1. **提取 production split materializer**：把 Pi tool 与测试共用的 PRD→spec/task/dependency/split manifest 逻辑独立出来，并覆盖 reuse/partial failure。
2. **实现 delivery manifest 与 `/wf prepare`**：完成严格 identity、assignment、lock/atomic persistence、恢复与负向测试。
3. **绑定 build/status 到 delivery identity**：build baseline gate、status progress/drift，同时保持无 manifest 的 E17/E31 兼容。
4. **实现真实 E40 runtime smoke 与 receipt**：fixture PRD→production split→prepare→Trust→逐 task dev/review→local reviewed branch→idle close→cleanup。
5. **完整兼容与最终验收**：全套测试、package/runtime/provenance、文档和独立 final review。

## 范围外

- SPIKE-4、`workflowScript`、`worktree:true`、managed task worktree、task fanout。
- daemon、scheduler、PRD polling、后台 queue、auto-next/resume/retry。
- GitHub PR、HTML portal、Dashboard、release、deployment、observation。
- main/protected branch merge、commit、push。
- 自动关闭 Initiative 或自动选择下一个 epic/task。
- sandbox/path jail/permit/broker、复杂 multi-writer integration。
- 修改 V1 `/execute` 的 dev self-commit 和 finalization 合同。

## 交付定义

E40 完成时，操作者可以从一份 approved PRD 经过 production split 和显式 prepare，进入真实 visible pane，逐 task 获得 reviewer-bound local commits，并在所有目标 task closed 后安全关闭 idle pane。最终交付是保留在 `epic/<epicId>` 的本地 reviewed branch 与可审计 delivery/run receipts；没有任何 main merge、push 或 SPIKE-4 fanout。
