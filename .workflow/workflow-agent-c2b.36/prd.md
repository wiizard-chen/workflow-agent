# E42：Herdr Pane 内版本化 PRD Revision

## 问题陈述

E41 将 V2-Lite 的正常开发路径收敛为 visible Herdr pane 中的 `/wf split`、`/wf go` 与 Run-to-Attention。开发过程中，dev、reviewer、final reviewer 或人可能发现已经冻结的 PRD 存在矛盾、错误假设或不合理验收标准。

现有 delivery 精确绑定：

```text
prdSha256
splitSha256
task graph
baselineHead
branch/worktree identity
```

直接覆盖 `.workflow/<epic>/prd.md` 会造成 hash drift。系统无法区分这是经人批准的需求修改、agent 越权、意外覆盖还是并发进程写入，因此必须继续 fail closed。

E42 的目标不是取消冻结，而是：

> **每一个 PRD Revision 永远不可变；通过显式、可审计、由人批准的 Revision Transaction 创建新的 approved baseline。**

所有正常发现、讨论、审批、应用、失败恢复、successor epic 创建和继续执行必须在当前 Herdr pane 内完成。人不需要返回主 session，也不需要直接运行 Beads、Git 或文件命令。

## 用户目标

正常流程：

```text
/wf go
→ 发现 PRD 问题
→ awaiting-human:prd-revision
→ 在当前 Pane 自然讨论
→ /wf revise
→ 本地向导确认/编辑 Decision Record
→ 生成、校验并独立审查 Revision Bundle
→ 人明确批准精确 Bundle
→ extension 幂等应用并生成 controller commit
→ revision-approved-awaiting-continue
→ /wf continue
```

如果调查后确认无需修改 PRD：

```text
/wf revise
→ 明确选择 No-Change
→ revision-cancelled-awaiting-continue
→ /wf continue
```

如果核心目标发生根本变化：

```text
/wf revise
→ 独立审查 Successor Bundle
→ 人明确批准创建 successor epic
→ 可选择在 Pane 内打开 successor Pane
→ 原 epic superseded-awaiting-close
```

## 已批准产品决策

1. **默认同 epic revision，根本变化才 successor epic**：问题陈述和核心目标不变、当前 branch 仍是合理基础时创建 R2；核心交付物改变或大部分现有工作失效时建议 successor epic，最终由人批准。
2. **显式 `/wf revise`，`/wf continue` 恢复**：`continue` 不隐式改 PRD。
3. **Agent 和人都可发起**：agent 只能结构化请求 `needs-prd-revision`；人可主动运行 `/wf revise`；只有人能批准新 baseline。
4. **有界安全 quiesce**：停止新调度，在安全边界结束 role，捕获 provisional evidence；无法安全静止则 attention，不切换 PRD。
5. **一次批准完整 Revision Bundle**：批准对象绑定 PRD diff、Decision Record、quiesced HEAD、task disposition/spec/dependencies、patch disposition、generation hashes 与 Bundle SHA。
6. **Task 语义不可变**：进入 approved Delivery Generation 的 task ID 不改写 spec；变化创建 successor task。
7. **不重写 Git 历史**：受影响的已集成代码通过 rework/removal/migration successor task 补偿。
8. **旧 provisional patch 只作参考**：R1-bound patch 不直接集成到 R2；必须新建 R2-bound dev run 与 patch。
9. **独立 revision reviewer**：reviser 起草，extension deterministic validation，fresh reviewer pass，最后才请求人工批准。Reviewer pass 不代替人批准。
10. **规范语义变化必须 revision**：仅 PRD 已允许范围内的实现选择写 Beads decision 后 `/wf continue`；无法分类时 fail closed，提示 revision。
11. **状态驱动指导**：自动 Next Action、`wf-guide`、`/wf status`、`/wf help`；人不需要记命令。
12. **状态感知 `/wf revise` 向导**：同一个命令发起、查看、编辑、重生成、批准、恢复；自然语言中的“同意”不构成批准。
13. **Application Journal forward recovery**：不做危险跨系统自动回滚；再次 `/wf revise` 从最后 verified phase 幂等向前恢复。
14. **Decision Record 自动提炼、人工确认/编辑**：完整聊天只是 evidence；确认后的摘要才是规范性输入并绑定 SHA。
15. **Successor epic 由同一向导显式创建**：不自动创建、build、close、merge 或 push。
16. **Successor Git baseline 精确绑定 SHA**：只能选择 clean、可解析、属于目标仓库的 immutable commit，并解释继承原因。
17. **原 epic 进入 `superseded-awaiting-close`**：永久停止调度，但保留 pane、branch、worktree、history 与 artifacts，等待人显式 close。
18. **Beads closed + machine-readable disposition**：`superseded` 退出 ready 调度但不伪装为 implemented-complete。
19. **显式 No-Change**：不需要修改 PRD 时保存不可变 No-Change Decision，旧 child 不恢复，`continue` 启动新的 R1-bound attempt。
20. **每次 revision 一个 Beads decision child**：只存摘要、hash、path、state/comment；完整 bytes 在 immutable artifacts。
21. **每 epic 最多一个 active Revision Transaction**：后续发现追加为 evidence；新 evidence 使未批准候选和 reviewer verdict 失效。
22. **允许直到显式 `/wf close` 前修订**：`complete-awaiting-close` 仍可 revise；close 后发现问题走 successor epic。
23. **运行态/批准态分层**：candidate、journal、聊天 evidence、provisional patches 留外部 runtime；批准后的 portable specs 进入专用 controller commit。
24. **全部正常操作留在 Herdr pane**：包括失败恢复与 successor pane 打开；系统外磁盘/Git object corruption 才可能要求手工修复。

## Revision 生命周期

建议的 transaction states：

```text
requested
quiescing
awaiting-decision-record
candidate-generating
candidate-reviewing
awaiting-approval
approved
applying
applied-awaiting-continue
cancelled-awaiting-continue
successor-created
application-failed
quiesce-failed
rejected
abandoned
```

E41 controller 映射为：

```text
awaiting-human:prd-revision
awaiting-human:revision-quiesce-failed
awaiting-human:revision-application-failed
revision-approved-awaiting-continue
revision-cancelled-awaiting-continue
superseded-awaiting-close
```

任何 active transaction 存在时，普通 `/wf go` 和未满足前置条件的 `/wf continue` fail closed，并显示准确下一步。

## Quiesce

`/wf revise` 首先：

1. 持久化关闭调度闸门；
2. 不再启动 task、repair、provider retry 或 integration；
3. 当前 child 在有界时间内到达安全边界；
4. 若 Git 原子 integration 已开始，允许原子步骤结束后再冻结 HEAD；
5. 捕获未集成修改为 provisional patch/manifest，随后才允许恢复 clean pane root；
6. 保存每个 patch 的 baseline、files、hash、验证与发现；
7. 无法证明安全静止时进入 `quiesce-failed`，不生成/批准 R2；
8. `partial-cleanup`、`integration-failed`、index/hash inconsistency 等危险状态直接拒绝 revision application。

不得执行破坏性 reset、clean、stash、restore、rebase 或历史改写。

## Decision Record

`/wf revise` 从当前 Pane 对话和结构化 agent evidence 中提炼：

- 发现的问题；
- 确认后的规范变化；
- 明确保持不变的行为；
- 范围外事项；
- 受影响的验收标准；
- 同 epic revision / successor epic 建议及理由。

本地 UI 允许人查看、编辑、确认或暂缓。确认后的 Decision Record 保存为不可变文件并计算 SHA-256。确认 Decision Record 不等于批准 Revision Bundle。

后续对话产生新 evidence 时：

- 追加到当前 Beads decision；
- 当前未批准 Bundle 和 reviewer verdict 失效；
- 回到 Decision Record 整理阶段。

## Revision Bundle

Bundle 至少包含：

- schema/version、revisionRequestId 与 Bundle SHA；
- from/to PRD revision path/SHA；
- R1→R2 textual/semantic diff；
- Decision Record SHA；
- quiesced epic HEAD；
- affected historical commits；
- 旧 task disposition：`carry-forward`、`reuse-open`、`superseded`、`rework-required`、`removal`；
- successor/new task 的完整 immutable Markdown spec；
- 精确 `blocks` dependency graph；
- provisional patch disposition：`reference-only`、`possibly-reusable`、`obsolete`；
- split/delivery generation payload 与预期 hashes；
- 同 epic/successor recommendation。

Extension deterministic validation 检查 path、hash、HEAD、task 完备性、dependency graph、patch refs 与 canonical encoding。Fresh `pi-workflow.revision-reviewer` 返回绑定 Bundle SHA 的严格 `pass/fail` JSON，检查：

- R2 是否忠实反映人工确认；
- 是否存在未声明范围扩大；
- 每一项语义变化是否都有 task/commit disposition；
- carry/reuse/supersede/rework 是否合理；
- 是否应升级为 successor epic。

Reviewer 不写文件/Beads/Git，不使用 intercom/contact_supervisor/detach；证据不足直接 fail。

## 本地审批向导

Reviewer pass 后，同一个 `/wf revise` 显示：

```text
查看完整 Revision Bundle
批准这个精确 Bundle
暂不批准，继续讨论
重新生成候选
确认无需修改 PRD
拒绝并放弃候选
```

批准必须来自 `ctx.ui.select/confirm` 的本地明确动作，并绑定：

- exact Bundle SHA；
- epic/pane；
- from/to revision；
- quiesced HEAD；
- approval timestamp。

自然语言中的“可以”“同意”永远不算批准。Candidate bytes、Decision Record 或 evidence 变化后，旧批准失效。

## Versioned artifacts

批准后的 portable artifacts 进入 Git：

```text
.workflow/<epic>/
├── prd.md                              # 当前批准版本的兼容入口
├── prd-revisions/
│   ├── 0001-<sha>.md
│   └── 0002-<sha>.md
├── decisions/
│   └── revision-0002.md
├── split-generations/
│   └── generation-0002.json
├── subtasks/
│   └── generation-0002/*.md
└── revision-manifests/
    └── revision-0002.json
```

外部 runtime 保存：

```text
revisions/<requestId>/
├── evidence/
├── decision-record.json
├── candidates/
├── reviews/
├── provisional-patches/
├── application-journal.json
└── receipts/
```

不得把完整聊天、绝对路径、runtime journal 或 provisional patch 提交进 Git。

## Task reconciliation

### `carry-forward`

已完成且 R2 下仍完整有效。旧 task/commit 不改，记录 accepted into generation 2。

### `reuse-open`

仅允许未执行、spec bytes 与有效 dependency contract 均未变化的 task。相同 task ID 可进入新 generation。

### `superseded`

旧语义不再适用：

```text
status: closed
metadata:
  workflowDisposition: superseded
  supersededByTaskId: ...
  supersededByPrdRevision: 2
  revisionBundleSha256: ...
reason:
  Superseded by approved PRD R2; no implementation-complete claim.
```

### `rework/removal/migration`

已完成代码需要调整、删除或迁移时，不 reopen 旧 task、不改旧 commit；创建 successor task，在当前 epic HEAD 上 forward-only 修正。

Workflow status 分别统计：

```text
implemented-complete
carried-forward
superseded
abandoned
```

不能简单将所有 closed 都显示为实现完成。

## Delivery generations

Delivery 版本化：

```text
delivery/
├── generation-0001.json
├── generation-0002.json
└── current.json
```

Generation 2 baseline 是 revision 批准时的安全 quiesced epic HEAD，经 controller commit 后，新 task attempts 绑定 controller commit HEAD。旧 generation、verify、review 和 completion receipt 继续只对旧 PRD 有效。

若从 `complete-awaiting-close` 修订，必须重新完成新 generation 的受影响 tasks、final verify 和 final reviewer；不能仅切换 PRD pointer 后沿用旧完成结论。

## Application Journal

批准后先创建 immutable journal，再执行跨文件/Beads/Git 写入：

```text
approved
revision-files-written
tasks-materialized
dependencies-materialized
beads-readback-passed
controller-commit-created
delivery-written
current-pointer-switched
applied
```

要求：

- 每个新 task 使用 `bundleSha + logicalTaskId` 的稳定 marker，重试识别已有 task；
- 部分创建的新 task 不属于 active delivery，调度器不得运行；
- active PRD/delivery pointer 在全部 readback 通过前仍指向 R1/G1；
- 失败进入 `application-failed`，保存 exact phase/error；
- 再次 `/wf revise` 校验 journal 并从最后 verified phase继续；
- 外部状态漂移时不盲目 retry，必须重新生成并批准；
- 不自动删除 task、不 reset Git、不伪造 rollback success。

## Controller commit

成功 materialize 后创建专用 commit：

```text
wf: apply PRD revision R2 (bundle=<sha-prefix>)
```

约束：

- parent 必须是 quiesced HEAD；
- 只包含 Bundle 批准的 portable files；
- 不包含 runtime、聊天或 patch evidence；
- commit 后 index/worktree clean；
- delivery generation 2 baseline 绑定该 commit；
- 不自动 merge、push 或 close。

Commit/readback 失败保留现场并由 journal forward recovery。

## Provisional patches

旧 patch 永不直接跨 revision apply：

- 原 run 终结为 `superseded-by-prd-revision`；
- patch/manifest/baseline/hash/verify evidence 保留；
- 新 dev attempt 可读取旧 patch作为参考；
- 必须从新 revision/new baseline 启动 fresh child，重新实现或选择性重放、重新验证、生成新的 patch，并经过正常 integration/reviewer。

## No-Change

向导明确区分：

1. **拒绝当前候选，继续讨论/重新生成**：保持 revision paused；
2. **确认无需修改 PRD**：保存 immutable No-Change Decision Record，保持 R1/G1；旧 child 不恢复，provisional patch 不自动集成；进入 `revision-cancelled-awaiting-continue`。

`/wf continue` 启动 fresh R1-bound attempt。

## Successor epic

当 core goal 改变或当前 branch 不再是合理基础时，reviser 生成 Successor Bundle：

- 为什么不能同 epic revision；
- 新 epic 标题、问题陈述、immutable PRD R1；
- predecessor/successor relation；
- 旧 commit/task/patch reuse 建议；
- 精确 Git baseline SHA 与解释；
- 原 epic disposition；
- Bundle SHA。

经过 deterministic validation、独立 reviewer 和人本地批准后，extension：

- 创建新的 Beads epic 与 versioned PRD；
- 在新旧 epic 记录 successor relation；
- 可在同一 Pane 向导中提供“打开 successor Pane”；
- 仅经人选择才创建 worktree/open pane，Trust 仍由人确认；
- 不自动 close/merge/push。

原 epic 进入：

```text
superseded-awaiting-close
```

永久拒绝 `/wf go`、普通 `/wf continue` 和同-epic revision，允许 status/help/audit/显式 close。

## Beads decision issue

每次 revision transaction 创建或幂等复用一个 `type=decision` child：

- 不进入 task ready frontier；
- metadata 保存 request ID、from revision/hash、quiesced HEAD、phase、Decision/Bundle/review/journal hashes/paths；
- comments 追加 agent evidence、人确认、approval/No-Change/recovery/successor decisions；
- applied/No-Change/rejected/successor-created 后以明确 disposition close；
- application-failed 保持 in_progress；
- 所有写经 `extensions/bd.ts` 与 canonical main repository root，并 readback；
- Beads write/readback failure 不切换 active pointer。

同 epic 同时最多一个非终态 revision decision。后续发现追加 evidence，不创建竞争 baseline。

## `wf-guide` 与 Next Action

状态转换后自动显示，例如：

```text
当前状态：awaiting-human:prd-decision

如果要改变用户行为、验收标准、task 语义或架构约束：
  /wf revise

如果只是 PRD 已允许范围内的实现选择：
  /wf continue <决策摘要>

不确定时直接问：
  “这个决定需要 revise 吗？”
```

Skill 回答前必须读取 durable status。Extension 是合法命令权威；非法命令 fail closed 并提示正确命令。

## 安全不变量

1. 冻结 PRD revision 永不原地修改；
2. dev/reviewer 不直接修改 PRD、task graph 或 Beads decision；
3. 每个 task/run 绑定一个精确 PRD revision/generation；
4. revision 请求后不启动新 task/integration；
5. 未经人工 UI 批准不切换 baseline；
6. task semantics、旧 run/review/commit 不重写；
7. 不 reset/rebase/drop 已集成历史；
8. provisional patch 不跨 revision 直接集成；
9. one active revision transaction per epic；
10. active pointer 只在完整 readback 后切换；
11. final review 必须按最新 revision 和最终 tree 重跑；
12. direct manual edit 继续被视为 unexpected drift；
13. revision 不授权 merge、push、release 或扩大 epic 之外权限；
14. 所有正常操作在 Herdr pane 完成；
15. 显式 `/wf close` 后普通 revision 终止，后续问题使用 successor epic。

## 验收标准

- [ ] dev/reviewer/人均可发起 revision request，但只有人工本地 UI 能批准 exact Bundle；自然语言不算批准。
- [ ] `/wf revise` 在有 active work 时有界 quiesce，停止新调度并安全捕获 provisional evidence；无法证明安全时不生成/应用 R2。
- [ ] 自动提炼的 Decision Record 可在 Pane UI 中查看、编辑和确认；确认内容 immutable/hash-bound，聊天本身不直接成为规范。
- [ ] Revision Bundle 完整绑定 PRD diff、Decision Record、quiesced HEAD、commit/task/patch disposition、new specs/dependencies 与 generation hashes。
- [ ] Extension deterministic validation 与 fresh revision-reviewer 都通过后才显示 approval UI；reviewer pass 不替代人批准。
- [ ] task semantics immutable；carry-forward/reuse-open/superseded/rework/removal/migration 分类被精确 materialize/readback。
- [ ] superseded Beads task 以 closed 退出调度，但 machine-readable disposition 与报告明确不声称 implemented-complete。
- [ ] 已集成 Git history 不重写，修正由 forward-only successor commits 完成。
- [ ] R1 provisional patch 仅作为 reference evidence；R2 必须启动 fresh bound dev run 并产生新的 patch/review evidence。
- [ ] Application Journal 在每个写阶段持久化，故障注入后再次 `/wf revise` 可幂等向前恢复，不自动删除 task/reset Git。
- [ ] 批准 portable artifacts 通过 exact controller commit 进入 epic branch；runtime/candidate/chat/patch evidence 不被提交。
- [ ] current PRD/delivery pointer 只在 Beads/dependencies/controller commit/delivery 全部 readback 通过后原子切换。
- [ ] 显式 No-Change 路径保留 R1/G1，保存 immutable decision，并由 `/wf continue` 启动 fresh R1-bound attempt。
- [ ] fundamental change 路径生成、审查并由人批准 Successor Bundle，精确绑定 Git baseline SHA；可在当前 Pane 内创建并打开 successor pane。
- [ ] successor 创建后原 epic 进入 `superseded-awaiting-close`，不再执行但不自动关闭、merge 或 push。
- [ ] 每 epic 最多一个 active revision decision，后续 evidence 会失效旧 candidate/reviewer verdict。
- [ ] `complete-awaiting-close` 仍可 revise，旧 completion evidence 只对旧 revision有效；显式 `/wf close` 后改走 successor epic。
- [ ] `/wf status`、`/wf help`、`wf-guide` 和非法命令反馈始终提供准确 Next Action，人无需记 Beads/Git/文件命令。
- [ ] 真实 Herdr runtime smoke 覆盖：运行中发现 PRD 问题 → quiesce → approved R2 → injected partial application failure → same-command recovery → fresh dev attempt → final completion；另覆盖 No-Change 与 successor epic。
- [ ] 全程没有 automatic close/merge/push/release、Trust inference、private pane command injection 或 destructive cleanup。
- [ ] E17/E31/E40/E41 deterministic/runtime gates 不回归；永久 E42 receipt 与独立 final reviewer PASS。

## 垂直任务建议

1. **Versioned artifact/generation 与 revision transaction state**：schema、immutable paths、Decision/Bundle/journal hashing、one-active transaction。
2. **Quiesce 与 provisional evidence**：cooperative scheduling gate、safe-boundary capture、danger-state rejection。
3. **Decision Record/Reviser/Revision Reviewer/Pane approval UI**：严格 structured contracts 与 state-aware `/wf revise`。
4. **Task reconciliation、Beads decision 与 Application Journal**：stable markers、dispositions、dependencies、readback、forward recovery。
5. **Controller commit、pointer switch、No-Change 与 fresh continue**：portable artifacts、generation baseline、new attempts。
6. **Successor epic 全 Pane 流程**：Successor Bundle、pinned baseline、new pane option、old epic superseded state。
7. **Fault injection、真实 Herdr smoke、guidance/docs/final receipt**：包括 application failure recovery、No-Change、successor 和 completed-state revision。

## 范围外

- task-level parallel execution 与 SPIKE-4；
- daemon、persistent background queue、unattended cross-session resume；
- 自动 merge、push、PR、release、deploy；
- multi-tenant security/sandbox/credential broker；
- 修改 closed epic 的普通 revision/reopen；
- 未经人工批准的 successor creation/build；
- 自动接受 Trust；
- 重写旧 PRD/task/run/review/commit 历史。

## 交付定义

E42 完成时，开发人员在 visible Herdr pane 中发现冻结 PRD 问题后，可以自然讨论并通过一个状态感知的 `/wf revise` 向导安全创建新 immutable baseline、No-Change decision 或 successor epic。系统在每一步保留精确 hashes、Beads/Git evidence 与可恢复 journal，只在人工批准后切换 authority，并通过 `/wf continue` 启动 fresh bound attempt；整个正常流程无需返回主 session，且没有自动 close、merge、push 或 release。
