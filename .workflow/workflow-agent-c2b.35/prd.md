# E41：V2-Lite Supervised Autopilot 与 Pane 内拆分

## 问题陈述

E17 已交付 deterministic epic worktree 与可见、可人工介入的 Herdr project pane；E31 已交付 pane-root no-commit dev、临时 index patch capture、staged integration commit、task-bound structured reviewer 与安全 close guard；E40 已交付 approved PRD → production split → delivery prepare → visible pane → explicit dev/review → reviewed local epic branch 的真实端到端门。

当前正常使用仍然要求操作者记住并逐项执行：

```text
/execute --dry-run
/wf prepare <epicId>
/wf build <epicId>
/wf next <taskId>
/wf review <taskId>
...重复...
```

这证明了安全 primitives，但不是理想产品体验。操作者需要承担机械调度，容易忘记命令、选错 task，或者在可安全继续时频繁介入。

E41 将这些已证明的 primitives 组合为 **Run-to-Attention / Supervised Autopilot**：人只显式启动一个可见、有界的 epic run，extension 串行推进安全工作，并只在真正需要产品、架构、安全、身份、集成或持久执行判断时停下。

## 用户目标

作为本地单一可信操作者，我希望正常路径简化为：

```text
主 session:
/wf new <需求> <repo>
...讨论需求...
/wf prd
/wf build <epicId>

Herdr pane:
人工确认 Trust
/wf verify <safe command>
/wf split
/wf go

需要人工判断时:
自然对话
/wf continue <决策摘要>
```

我不需要记忆每个角色命令，也不需要手工选择每个 ready task；但我始终能看见、暂停、停止和检查当前工作。完成后系统停在 `complete-awaiting-close`，不会替我关闭 pane、关闭产品 epic、合并、push 或发布。

## 产品原则

1. **一个显式启动，运行到需要注意**：`/wf go` 是唯一正常执行入口；它不是 daemon 或隐藏后台队列。
2. **可见且可介入**：所有角色在当前 owned Herdr pane 中以前台 public delegation 运行。
3. **串行优先**：E41 固定 `maxParallelTasks=1`。SPIKE-4、`workflowScript`、`worktree:true` 与 task fanout 不属于 E41。
4. **Beads/Git 分权**：Beads 是 task/dependency/status/decision 权威；Git epic branch 是集成代码权威。
5. **失败关闭且保留证据**：不确定是否安全时进入 `awaiting-human`，不 reset、clean、stash、重写历史或吞掉冲突。
6. **人不需要记命令**：每个稳定状态自动显示当前状态、原因和可复制的推荐下一步；`/wf status` 与 `wf-guide` 可随时重复。
7. **无完成副作用**：不自动 close、merge、push、release，也不接受或推断 Trust。

## 用户可见流程

### 1. Build before split

`/wf build <epicId>` 可以在 task 尚不存在时工作：

- 从 canonical repository root 唯一定位 epic workflow state 与 canonical PRD；
- 绑定精确 PRD SHA-256 和 canonical main HEAD；
- 创建或幂等复用 deterministic `epic/<epicId>` worktree；
- 打开 verified owned Herdr pane；
- 持久化 `planning-awaiting-split`；
- 不创建 task、不启动 role、不接受 Trust。

若已有 delivery，则继续保留 E40 prepared/recovery build 行为。多个 epic 必须分别显式 build；E41 正常命令一次只处理一个 epic。

### 2. Pane-side `/wf split`

仅允许在 owned pane root、`planning-awaiting-split` 状态执行。

流程：

1. extension 启动一个 fresh、只读的 `pi-workflow.splitter`；
2. splitter 只返回严格结构化候选：

```json
{
  "subtasks": [
    {
      "id": "01",
      "title": "垂直切片标题",
      "depends_on": [],
      "parallel_safe": false,
      "spec": "完整 Markdown 规格"
    }
  ]
}
```

3. splitter 不写文件、不写 Beads、不运行 Git mutation；
4. extension 验证唯一 logical ID、完整 spec、boolean `parallel_safe`、仅指向前序 task 的依赖、无重复/环、严格 provenance；
5. extension 复用 production materializer，确定性写 spec、创建 Beads tasks、添加精确 `blocks` edges；
6. extension 读取 Beads child 集与 dependency graph，逐项对账；
7. extension 自动完成 delivery prepare 与 assignment；
8. 将 pre-split planning worktree 仅在 PRD、baseline、branch/path、worktree HEAD、split、task graph 全部精确一致时提升为 delivery-bound worktree；
9. 成功后进入 `prepared-awaiting-go`。

`/wf prepare` 继续作为 recovery/debug 命令存在，但不再属于正常路径。

### 3. `/wf go` Run-to-Attention

`/wf go` 在一次显式命令中串行推进：

```text
reconcile state
→ 选择稳定顺序中的一个 ready dev task
→ no-commit dev
→ temporary-index patch capture
→ staged integration commit
→ structured reviewer
→ pass: close task
→ fail: 有界 repair 或 awaiting-human
→ 重新读取 Beads/delivery/HEAD
→ 下一 task
→ final verify
→ final reviewer
→ complete-awaiting-close
```

每次 role launch 前必须重新读取：

- autopilot state；
- delivery manifest/binding 与 SHA；
- PRD/split hash；
- Beads child set、`blocks` graph、ready set 与 assignee；
- pane ownership/status；
- pane `active.json`；
- worktree HEAD/cleanliness。

不得缓存旧 ready frontier 后跨 role 使用。

## 持久化状态

E41 使用外部 runtime 中独立的 `autopilot.json`，不得重载 `delivery.status` 或 pane `active.json` 的含义。

稳定 phase：

```text
planning-awaiting-split
prepared-awaiting-go
running
awaiting-human
complete-awaiting-close
```

最少记录：

- schemaVersion、revision/CAS、owner token；
- repository/epic/worktree/branch identity；
- PRD path/hash 与 planning baseline；
- delivery manifest/binding hash；
- run-to-attention ID；
- current task、dev/review attempt、repair count；
- transient retry count 与 normalized issue fingerprint；
- pause/stop request；
- attention category/reason/evidence；
- final verify/final-review evidence；
- created/updated timestamps。

所有读写拒绝 symlink/foreign/noncanonical layout，使用 exclusive lock、no-follow temp、fsync 与 atomic rename。持久化 `running` 在进程丢失后不能自动恢复旧 child；必须先 reconciliation，无法证明安全则进入 `awaiting-human`。

## 人工控制

### `/wf pause`

- 设置 durable cooperative pause request；
- 在最近的安全 role 边界生效；
- 没有 active role 时立即进入 `awaiting-human`；
- 不宣称能在任意工具调用中间安全强杀。

### `/wf stop`

- 停止后续调度并请求停止当前 supervised run；
- 不能证明 child/现场安全终止时保留 blocking evidence；
- 不清理、reset 或关闭 pane。

### `/wf continue <决策摘要>`

- 对失败、歧义或危险状态要求非空决策摘要；
- 将决定写入 Beads epic/current task comment 并 readback；
- 重新核对不存在半死 child、dirty/index/hash 漂移；
- 创建新的 controller attempt 和新的 child run；
- 永远不 resume 旧 child。

如果只是 cooperative pause，可允许向导提供确认后的标准摘要，不要求人记住格式。

## 自动修复与重试预算

### 允许自动 repair

仅限 reviewer 给出可定位、task-local、不会改变 PRD/业务口径/架构的代码或测试问题。

- 初始实现后最多自动 repair 3 轮；
- 每轮在当前 HEAD 上创建新的 forward-only integration commit；
- 不 amend/reset/drop 旧 commit；
- 同一 normalized issue set 连续重复达到安全阈值时提前停止。

### 允许 transient retry

最多 2 次，仅限可证明发生在写入前的 provider/transport failure，或只读 splitter/final-reviewer 的 transient failure。

以下不得自动 retry：

- 不确定 child 是否已写文件；
- interrupted/timeout 后现场不明；
- `partial-cleanup`；
- `integration-failed`；
- dirty worktree/index；
- hash/graph/path/identity drift；
- 产品、架构、安全或兼容性判断。

## Human Attention 分类

进入 `awaiting-human` 的典型情况：

- 产品范围、验收标准或 PRD 歧义；
- public API、架构、依赖、schema、兼容性或安全决策；
- Trust、path、symlink、branch、worktree、delivery、PRD、split 或 Beads graph drift；
- `partial-cleanup` 或 `integration-failed`；
- patch/hash/index inconsistency 或 unresolved integration conflict；
- repeated review/verification failure；
- destructive cleanup；
- persistent provider failure；
- pause/stop 请求。

E41 只建立 attention/continue 基础；完整的版本化 PRD 修改由 E42 的 `/wf revise` 实现。

## Final verification 与 completion

V1 `run_verify/finalize_test` 绑定 active main workflow，不能直接用于 epic delivery。E41 必须提供新的 delivery-bound final verification：

- delivery manifest/binding、PRD/split、Beads graph 全部稳定；
- 所有 delivery task closed；
- 无 blocking pane run；
- owned pane open；
- pane 已显式保存安全 verify command；
- epic worktree clean（仅允许现有 controller metadata 例外）；
- HEAD 是 delivery baseline 的 descendant；
- verify 前后 HEAD 与 cleanliness 不变；
- 保存 runId、manifest/binding hash、PRD/split hash、command、stdout/stderr、exit、pre/post HEAD、task counts 与 cumulative diff hash。

然后启动一个 fresh、只读、严格结构化的 `pi-workflow.final-reviewer`。只有 verify success、review provenance/binding 完整且 verdict pass 时，才能进入：

```text
complete-awaiting-close
```

系统自动提示：

```text
交付已完成并等待人工关闭。
下一步：/wf close <epicId>
```

但不自动关闭 Pane 或 Beads product epic。

## Next Action Guidance

每次稳定状态转换后自动显示：

- 当前状态；
- 当前/最近 task；
- attention 或完成原因；
- 推荐下一步；
- 可复制命令；
- 当前拒绝其他命令的原因。

`/wf status` 是确定性权威；`wf-guide` skill 只能读取状态并解释，不能猜测、审批或绕过 extension。

示例：

```text
状态：prepared-awaiting-go
下一步：运行 /wf go
说明：任务图与 delivery 已准备完成；尚未启动任何 role。
```

## 安全不变量

1. `maxParallelTasks` 必须精确为 1；
2. 不调用 `workflowScript`，不传 `worktree:true`；
3. 同一时刻最多一个 writer/role；
4. dev 保持 E31 V2 no-commit contract；
5. 集成仍为 `git apply --check → git apply --index → git diff --cached --check → commit`；
6. reviewer 仍绑定 exact baseline/commit/HEAD；
7. `partial-cleanup`、`integration-failed` 保留现场，不破坏性修复；
8. Trust 永远是人工动作；
9. 不使用 private pane API、额外 key/text injection、`herdr pane run` 或 hidden auto-next；
10. 不创建 daemon、timer、cron、persistent queue、unattended resume；
11. 不自动 close、merge、push、release；
12. E40 `/wf prepare`、`/wf next`、`/wf review` 继续作为显式恢复路径。

## 验收标准

- [ ] `/wf build <epicId>` 在 canonical PRD 已存在、task 尚不存在时创建/复用 exact-baseline owned worktree，打开 verified visible pane，并持久化 `planning-awaiting-split`；不创建 task、不启动 role、不推断 Trust。
- [ ] `/wf split` 仅在 owned pane root 和 `planning-awaiting-split` 运行；`pi-workflow.splitter` 只返回严格 JSON，extension 独占 specs/Beads/dependency mutation。
- [ ] invalid splitter output/provenance 在任何持久 mutation 前失败；partial materialization 不自动重试。
- [ ] valid split 被逐项 readback，自动完成 delivery prepare 和 pre-existing planning worktree 的 exact-bound promotion，进入 `prepared-awaiting-go`。
- [ ] `/wf go` 固定 serial one-writer，严格按 dev → integration → review → close/rework 顺序执行，并在每个 role 边界重新读取权威状态。
- [ ] task-local reviewer failures最多自动修复 3 轮；可证明的 transient provider failure最多重试 2 次；其他失败进入 typed `awaiting-human`。
- [ ] `/wf pause`、`/wf stop` 在安全边界工作，不声称未证明的强制终止或 cleanup。
- [ ] `/wf continue` 写入并 readback human decision，拒绝半死 child，启动全新的 bound attempt。
- [ ] `/wf status`、`/wf help` 与 `wf-guide` 始终输出状态驱动的准确 Next Action；非法命令直接提示正确命令。
- [ ] 所有 delivery tasks closed 后执行 epic-worktree-bound verify 与独立 structured final review；旧 main-bound `run_verify/finalize_test` 不被误用。
- [ ] 只有完整 final evidence PASS 才进入 `complete-awaiting-close`；Pane、branch、worktree 保持存在。
- [ ] 真实 disposable Herdr E41 smoke 完成两项有依赖 task 的一次 `/wf go`，记录 exact split/delivery/run/task/commit/final evidence，main HEAD 不变，且没有自动 close/merge/push。
- [ ] E17、E31、E40 全部 deterministic/runtime gates 不回归；E40 manual next/review smoke 仍证明可回退的显式恢复路径。
- [ ] 静态策略拒绝 private pane API、hidden command injection、daemon/background autonomy、multi-writer、`workflowScript`、`worktree:true`、Trust inference、automatic close/merge/push/release。
- [ ] 永久 E41 receipt 与独立 final reviewer 对完整 diff/PRD 返回 PASS。

## 垂直任务

1. **持久 autopilot state、配置与 splitter role**：增加 schema/CAS/transition/guidance 基础，固定并行与 retry budget。
2. **Build-before-split 与 Pane `/wf split`**：完成 strict splitter → deterministic materialization → Beads readback → prepare → planned-worktree promotion。
3. **抽取可复用 dev/review primitives 与 repair/retry evidence**：保持 manual commands 兼容，提供 controller 可组合接口。
4. **实现 `/wf go/pause/continue/stop/status/help` Run-to-Attention controller**：serial scheduler、attention checkpoint、fresh attempt。
5. **实现 delivery-bound final verify/final-review**：精确 evidence envelope 与 `complete-awaiting-close`。
6. **真实 E41 runtime smoke、静态安全策略、文档与最终验收**：保留 E40 recovery proof，生成永久 receipt。

## 范围外

- E42 版本化 PRD `/wf revise`；
- SPIKE-4 与任何 task-level parallelism；
- `workflowScript`、`worktree:true`、managed task worktrees；
- daemon、cron、launchd、PRD polling、persistent background queue；
- 自动 merge、push、PR、release、deploy；
- 自动关闭 pane、Beads product epic 或 initiative；
- multi-tenant sandbox、credential broker、GitHub/Dashboard/portal；
- 替人接受 Trust。

## 交付定义

E41 完成时，操作者能在 visible Herdr pane 中用 `/wf split` 和一次 `/wf go` 将 approved PRD 串行推进到 reviewed local epic HEAD 或明确的 human-attention checkpoint。所有机械调度由 extension 在已批准边界内完成；所有真实决策仍由人完成；最终停止在 `complete-awaiting-close`，没有任何 merge、push、release 或自动关闭副作用。
