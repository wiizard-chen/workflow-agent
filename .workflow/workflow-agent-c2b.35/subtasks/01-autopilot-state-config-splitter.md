# E41.1：持久 Autopilot State、配置与 Splitter Role

## 背景

E41 需要一个独立于 `delivery.json`（prepare 身份）和 `active.json`（单个 dev/review run）的 durable controller state。该状态必须固定 serial `maxParallelTasks=1`、retry budget、稳定 phase 与 Next Action，并为后续 split/go/final verification 提供可审计 identity。

## 实现范围

- 新增 `extensions/workflow/autopilot-state.ts`，定义 schema、phase、attention/control reason、attempt/final evidence引用、canonical external path、严格 validation、no-follow read、exclusive lock、fsync + atomic rename、CAS revision 与合法 transition。
- 稳定 phase 精确支持：
  - `planning-awaiting-split`
  - `prepared-awaiting-go`
  - `running`
  - `awaiting-human`
  - `complete-awaiting-close`
- pause/stop 用 typed control/attention reason 表达，不增加隐藏 execution phase。
- State 至少绑定 repositoryRoot、epicId、branch/worktreePath、PRD path/hash、planning baseline、可选 delivery manifest/binding hash、current task/attempt、repair/provider retry counters、issue fingerprint、attention evidence、final evidence与timestamps。
- 持久 `running` 遇进程丢失时不得隐式恢复旧 child；提供 reconciliation 结果，无法证明安全时要求 attention。
- 扩展 `extensions/lib.ts`、`extensions/workflow/runtime.ts`、`workflow.config.json`：添加 `pi-workflow.splitter` model resolution（旧 profile 未配置时确定性 fallback 到 main），并添加 E41 `maxParallelTasks=1`、`maxReviewRepairRounds<=3`、`maxTransientProviderRetries<=2` 配置及 load-time validation。
- 新增 `.pi/agents/splitter.md`：fresh/read-only，不写文件/Beads/Git，仅返回严格结构化候选。
- 新增 `wf-guide` skill 基础规则与纯 state→next-action helper；skill 只解释 durable state，extension 是命令合法性权威。

## 验收标准

- 单元测试覆盖所有合法/非法 phase transition、stale revision、foreign/symlink/noncanonical path、atomic persistence、identity drift、restart from running、pause/stop request和complete terminal。
- `maxParallelTasks` 非 1 时 fail closed；repair/provider budget 不得超过 3/2。
- 旧 config 不显式写 splitter 仍可确定性加载；新的 splitter role 通过 agent provenance/shadow gate。
- 不改 delivery.status 或 active.json 原语义；E17/E31/E40 state tests 不回归。

## 验证

至少运行：

```bash
node --experimental-strip-types --test test/autopilot-state.test.ts
npm run test:e31-context
npm run test:e17-commands
npm run typecheck:v1
```

## 范围外

- 不实现 `/wf split` delegation/materialization。
- 不启动 dev/reviewer 或 final reviewer。
- 不实现 task parallelism、workflowScript、worktree:true。
