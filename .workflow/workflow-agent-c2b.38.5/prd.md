# E42 DSH 版:3080 lane 内版本化 PRD Revision

> **Status:** DRAFT —— 待 Human Governor 审批。
> **Beads task:** `workflow-agent-c2b.38.5`
> **Parent epic:** `workflow-agent-c2b.38`(DSH-workflow 阶段6)
> **Source authority:** `.workflow/workflow-agent-c2b.36/prd.md`(E42 Herdr Pane 版 PRD,已批准/冻结)。
> **原则:** 本 PRD 是 E42 的 DSH 运行时适配版;c2b.36 的产品决策、安全不变量、验收口径继续生效,只替换“Herdr pane / Pi slash command / Pi UI”为 DSH web lane 等价物。

## 1. 问题陈述

DSH-workflow 的 lane 已具备:3080 工作台、`wf-lane` preset、受控角色工具、lane runner 的确定性 init/split/run/integrate/close/verify/finalize、3002 壳进度看板。开发过程中 dev/reviewer/final-reviewer 或人仍会发现冻结 PRD 的矛盾、错误假设或不可验收标准。

现有 delivery/verify 绑定 `prdSha256`、split/task 图、baseline HEAD。原地改写 PRD 会产生 hash drift,系统无法区分人工批准、agent 越权、意外覆盖或并发写入,必须继续 fail closed。

E42 在 DSH 线的目标与 Herdr 版一致:

> **每一个 PRD Revision 永远不可变;通过显式、可审计、由人批准的 Revision Transaction 创建新的 approved baseline。**

正常发现、讨论、审批、应用、失败恢复、successor epic 创建全部在 3080 lane 会话内完成;人不回主 session、不手工操作 Beads/Git/文件。

## 2. DSH 等价映射

| E42 Herdr 版 | DSH 版 |
|---|---|
| Herdr visible epic pane | 3080 DSH web lane 会话(`wf-lane-<projectId>-<epicId>`,agentPreset=`wf-lane`,cwd=lane canonical root) |
| pane 内自然讨论 | 3080 会话聊天;证据 = `~/.dsh/sessions-workflow` 的 session JSONL |
| `/wf revise`、`/wf continue` | DSH 命令 `/revise`、`/revise continue`(注册在 wf-lane preset scope),以及 shell LanePanel 的显式按钮(薄封装 runner) |
| Pi extension deterministic validation | `scripts/dsh-lane.mjs revise ...` + `packages/dsh-workflow-tools/lib/revision.js`(纯确定性模块) |
| fresh `pi-workflow.revision-reviewer` | `wf_revision_reviewer` 角色(fresh、只读、结构化 `{pass,fail}` 契约) |
| `ctx.ui.select/confirm` 精确 Bundle 审批 | DSH approval service:`wf_revision_apply` 是审批门控工具;approval reason 绑定 exact Bundle SHA/from-to/quiesced HEAD;人在 3080 ApprovalPanel 显式 `allowed-once` 或 `rejected`。自然语言“可以/同意”永远不触发 controller |
| Beads decision child | 同一 `extensions/bd.ts` / `packages/dsh-workflow-tools/lib/bd.js` 语义,`--dolt-auto-commit on` + readback |
| Herdr pane Trust | 3080 lane 会话自身的 permission/approval 边界(`workspace-write` + `ask`,已在 c2b.38.4 落地) |
| Pane 内打开 successor | shell `open-3080` launcher 打开新 epic 的 lane 会话;不自动 build/close |

## 3. 继承的产品决策

c2b.36 第 24 条产品决策全部继承,以下为 DSH 落点需要特别强调的 12 条:

1. 默认同 epic revision;根本变化才 successor epic,最终由人批准。
2. `/revise` 显式发起,`/revise continue` 恢复;continue 不隐式改 PRD。
3. agent 只能结构化 `needs-prd-revision`;人可主动 `/revise`;只有人能批准新 baseline。
4. 有界安全 quiesce;不能证明安全静止则 `quiesce-failed`,不生成/应用 R2。
5. 一次批准完整 Revision Bundle;Bundle 绑定 PRD diff、Decision Record、quiesced HEAD、task/patch disposition、generation hashes 与 Bundle SHA。
6. Task 语义不可变;旧 task 不改写 spec;变化创建 successor task。
7. 不重写 Git 历史;修正由 forward-only successor commits 完成。
8. 旧 provisional patch 只作 reference;R2 必须 fresh bound dev run 和新 patch/review。
9. 独立 revision reviewer;reviewer pass 不替代人批准。
10. 每 epic 最多一个 active Revision Transaction;新 evidence 使未批准 candidate/reviewer verdict 失效。
11. 批准后 controller commit 只含 portable files;runtime/chat/patch evidence 不提交。
12. 全程无 automatic close/merge/push/release、无 Trust inference、无 destructive reset/clean/rebase。

## 4. DSH 命令与工具面

### 4.1 DSH web 命令(wf-lane preset scope)

| 命令 | 作用 |
|---|---|
| `/revise` | 状态感知向导:发起、查看/编辑 Decision Record、生成/重新生成 candidate、查看 review、批准(经 approval-gated apply)、No-Change、reject/abandon、recover |
| `/revise status` | 只读显示当前 revision transaction、bundle/decision/review hash、next action |
| `/revise continue` | 仅在 `revision-approved-awaiting-continue` 或 `revision-cancelled-awaiting-continue` 允许;恢复 lane 执行 |

### 4.2 model-facing tools(只增不改现有工具契约)

| 工具 | 说明 |
|---|---|
| `wf_revision_request` | 结构化发起 `needs-prd-revision`,写 evidence 与 Beads decision;不创建候选 |
| `wf_revision_status` | 只读 status/receipts/next action |
| `wf_revision_apply` | **审批门控**:批准并应用 exact Bundle;在 DSH ApprovalPanel 显示 bundle SHA 与摘要;只接受 `allowed-once`/`rejected` |

`wf_revision_apply` 硬门:

- 当前 transaction 必须是 `awaiting-approval`;
- 必须传 exact `bundleSha256`,与磁盘 candidate 一致;
- DSH approval 未 `allowed-once` 不写任何文件/Beads/Git;
- approval reason 固定包含 `bundleSha256`、`fromRevision/toRevision`、`quiescedHead`、Decision SHA。

### 4.3 lane runner 确定性命令

```text
node scripts/dsh-lane.mjs revise-status <repo> <epicId>
node scripts/dsh-lane.mjs revise-request <repo> <epicId> <reason>
node scripts/dsh-lane.mjs revise-candidate <repo> <epicId> [--decision <path>]
node scripts/dsh-lane.mjs revise-review <repo> <epicId> <bundleSha256>
node scripts/dsh-lane.mjs revise-apply <repo> <epicId> <bundleSha256> <approvalId> <outcome>
node scripts/dsh-lane.mjs revise-no-change <repo> <epicId> <decision>
node scripts/dsh-lane.mjs revise-recover <repo> <epicId>
```

每个命令 = shell 按钮或 DSH approval 流程的一次确定性推进;runner 不包含模型。

### 4.4 AI 对话阶段路由提示词

`wf-lane` preset 的经理 persona 固定注入 deterministic revision routing 规则:

1. 任何 revision 动作前先调用 `wf_revision_status`,严格按 `controllerState/nextAction` 选择工具。
2. `requested/quiescing → wf_revision_quiesce`;quiesce-failed 必须停下展示证据。
3. `awaiting-decision-record`:模型只能提案,只有人确认 Decision Record。
4. `candidate-generating/candidate-reviewing/applying`:等待,只查询状态。
5. `awaiting-approval → wf_revision_apply(exact bundleSha256)`;只有 DSH ApprovalPanel `allowed-once` 是批准。
6. `application-failed`:报告 journal phase,走恢复命令,不盲目重试。
7. `applied-awaiting-continue/cancelled-awaiting-continue`:不自动 continue,提示人执行 `/revise continue`。
8. 禁止从 bash 直接跑 `scripts/dsh-lane.mjs`、raw git/bd 来推进 revision;必须用 `wf_revision_*` tools。

这样 AI 看到的是“当前阶段 → 唯一合法工具”的确定性路由,而不是自由发挥。

## 5. 状态机

沿用 c2b.36:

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

lane controller 映射:

```text
awaiting-human:prd-revision
awaiting-human:revision-quiesce-failed
awaiting-human:revision-application-failed
revision-approved-awaiting-continue
revision-cancelled-awaiting-continue
superseded-awaiting-close
```

active transaction 存在时,普通 run/continue fail closed 并显示 next action。

## 6. 工件与 Application Journal

Portable artifacts(controller commit 唯一允许内容):

```text
.workflow/<epic>/
├── prd.md
├── prd-revisions/0001-<sha>.md, 0002-<sha>.md
├── decisions/revision-0002.md
├── split-generations/generation-0002.json
├── subtasks/generation-0002/*.md
└── revision-manifests/revision-0002.json
```

Runtime artifacts(不提交 Git):

```text
<repo>/.workflow/dsh/<epic>/revisions/<requestId>/
├── evidence/
├── decision-record.json
├── candidates/
├── reviews/
├── provisional-patches/
├── application-journal.json
└── receipts/
```

Application Journal phases 与 c2b.36 相同;失败从最后 verified phase 幂等向前恢复;active pointer 只在 Beads/dependencies/controller commit/delivery 全部 readback 通过后切换。

## 7. 冻结实现任务拆分(经 Human Governor 确认拆 child)

0. **DSH lane epic worktree 前置**:把 Pi `extensions/workflow/epic-worktrees.ts` 的 canonical worktree 语义移植为 DSH lane 纯 JS 模块;`lane init/open/build/run/revise` 统一以 `epic/<epicId>` worktree 为 cwd;3002 launcher 也按 epic worktree 创建/打开 3080 会话。
1. **revision 纯内核与状态机**:schema、不可变路径、Decision/Bundle/journal hashing、one-active transaction、状态转换与 next action。
2. **quiesce 与 provisional evidence**:调度闸门、安全边界、provisional patch capture、危险状态拒绝。
3. **Decision Record / reviser / revision reviewer 角色契约**:结构化 JSON、fresh 只读 reviewer、evidence 失效规则。
4. **DSH 命令 + model tools + approval-gated apply**:`/revise`、`wf_revision_*`、`wf_revision_apply` 与 ApprovalPanel 绑定(先 A 方案,后续 B 增强)。
5. **Task reconciliation + Beads decision + Application Journal forward recovery**。
6. **Controller commit、pointer switch、No-Change、fresh continue、successor epic 流程**。
7. **Fault injection、真实 DSH runtime smoke、3002 看板状态、receipt/docs/final review**。

Beads child 依赖链:

```text
.38.5.1  epic worktree
  ├→ .38.5.2  revision kernel/state
  │     ├→ .38.5.3  quiesce/provisional
  │     ├→ .38.5.4  decision/reviser/reviewer
  │     │     └→ .38.5.5  DSH commands/tools/approval
  │     └──────────→ .38.5.5
  ├→ .38.5.6  reconciliation/journal(depends .5.3 + .5.5)
  └→ .38.5.7  controller/pointer/successor(depends .5.5 + .5.6)
        └→ .38.5.8  fault injection/smoke/docs(depends .5.7)
```

## 8. DSH 版验收标准(继承 c2b.36,替换运行时)

- [ ] 在 3080 lane 会话中,agent 或人可发起 revision request;只有 ApprovalPanel 显式 `allowed-once` 能批准 exact Bundle。
- [ ] `/revise` 在有 active work 时有界 quiesce;无法证明安全时不生成/应用 R2。
- [ ] Decision Record 在 3080 会话中可见/可编辑/可确认;确认内容 immutable/hash-bound。
- [ ] Revision Bundle 绑定 PRD diff、Decision Record、quiesced HEAD、commit/task/patch disposition、new specs/dependencies、generation hashes。
- [ ] deterministic validation + fresh `wf_revision_reviewer` pass 后才进入 `awaiting-approval`。
- [ ] carry-forward / reuse-open / superseded / rework / removal / migration 精确 materialize 并经 Beads readback。
- [ ] superseded Beads task `closed`,machine-readable disposition 不声称 implemented-complete。
- [ ] R1 provisional patch 不跨 revision 直接集成;R2 必须 fresh bound run。
- [ ] Application Journal 故障注入后 `/revise` 幂等向前恢复;不自动删除 task/reset Git。
- [ ] controller commit 只含 portable files;pointer 在完整 readback 后切换。
- [ ] No-Change 路径保留 R1/G1;`/revise continue` 启动 fresh R1-bound attempt。
- [ ] successor epic 精确绑定 Git baseline SHA;原 epic `superseded-awaiting-close`。
- [ ] `complete-awaiting-close` 仍可 revise;`/revise close` 后普通 revision 终止,后续走 successor epic。
- [ ] 3002 LanePanel/`revise-status` 显示 durable 状态、hash 与 next action;不通过自然语言改变状态。
- [ ] 真实 DSH runtime smoke 覆盖 running 中发现问题 → quiesce → approved R2 → injected partial application failure → same-command recovery → fresh dev attempt → final completion;并覆盖 No-Change 与 successor。
- [ ] E40/E41/阶段6 现有 runner/工具/测试不回归。

## 9. 范围外

与 c2b.36 相同:task 并行、daemon/后台队列、自动 merge/push/PR/release、multi-tenant security、修改 closed epic、自动 successor、自动 Trust、重写历史。

## 10. Human Governor 已确认决策

1. **Bundle 审批 UI**:先 A 后 B。A = DSH ApprovalPanel,approval reason 绑定 exact Bundle SHA;后续 B = 3002 LanePanel 专用查看/批准/拒绝面。
2. **repo/cwd 语义**:先补齐 DSH lane epic worktree。后续所有 lane 会话、runner、launcher 以 `epic/<epicId>` worktree 为 canonical cwd。
3. **任务拆法**:拆 child。按 §7 的 0–7 共 8 个 `.38.5.x` child tasks 交付,依赖关系以 bd `blocks` 为准。

