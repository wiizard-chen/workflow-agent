# DSH Lane Walking Skeleton Receipt(阶段 1 验收)

> **Status:** PASS(2026-08-14)—— DSH-workflow worktree(`wf/dsh-workflow`),workflow profile。
> **范围:** 受控工具层(v0.2)在真实 DSH 引擎上的确定性端到端验证;不含角色层(阶段 2)与壳侧 API(阶段 3)。

## 运行时钉法(版本敏感)

| 项 | 值 |
|---|---|
| dsh | `0.1.0-rc.6`(npx `@deepseek-ai/dsh`) |
| profile | `~/.dsh/profiles/workflow`(dsh-base + dsh-headless + `@wiizard/dsh-workflow-tools` v0.2) |
| model | settings `opencode-go/deepseek-v4-pro` + `reasoningEffort: max` |
| 插件 | `packages/dsh-workflow-tools`(同步脚本 `scripts/dsh-sync-profile-tools.sh`) |
| 测试仓库 | `~/.wf/dsh-spike/bd-scratch`,epic `bd-scratch-0p2`(scratch,非生产 beads) |

## 全链路流转(全部经 workflow profile 的 agent 调受控工具完成)

```text
wf_split(2 subtasks:01→02)          ✅ bd-scratch-0p2.1 / .2,blocks 依赖、规格、manifest
wf_bd_query(children)               ✅ 真实 task id 回读
wf_bd_task claim .1                 ✅ baseline=e8d1781f
bash: feature-one.txt + commit      ✅ 3c3657ae
wf_bd_task close .1                 ✅ commits=1(commit-range 硬门过)
wf_bd_task claim .2                 ✅ baseline=3c3657ae(串行语义正确)
bash: feature-two.txt + commit      ✅ 722f4d7b
wf_bd_task close .2                 ✅ commits=1
wf_verify_config                    ✅ command + lane baseline=722f4d7b
wf_verify                           ✅ runId=6455f1c7-6d29-46e9-bdc7-6a6030206743,verify.json+cumulative.diff
wf_finalize(pass 证据)              ✅ 工件 commit 5a006c28
```

## 硬门反例(本 receipt 内实测)

1. `wf_split` 拒绝不一致状态(epic 已有 task 但 manifest 缺失)→ "split state 不一致或不完整,拒绝继续" ✅
2. `wf_bd_task close` 拒绝 baseline 之前的旧 commit → "拒绝复用旧 commit close" ✅
3. `wf_verify` 拒绝脏工作树 → 首跑被 `.beads/interactions.jsonl` 拦住 ✅(见下"发现")

## 发现与修正

- **F1(schema DSL)**:`defineTool` 的 value schema 不支持顶层 `required` 数组、object 必须显式 `additionalProperties: false`;required 逐 property 写(`{type:"string",required:true}`)。已修。
- **F2(干净树口径)**:bd 操作会弄脏 `.beads/interactions.jsonl`(被动导出);DSH 版干净检查排除 `.workflow` 与 `.beads` 两棵运行时树(v1 只排除 `.workflow`,在 DSH lane 下会误拦)。已修并记录。
- **F3(插件装载)**:插件必须真实目录复制进 profile node_modules(symlink 会破坏 `@deepseek-ai/*` 解析);同步脚本已固化。

## 遗留(阶段 2+)

- final-review.json/audit 本 receipt 为手工构造;阶段 2 由 final-reviewer 角色产出。
- 角色 config 化 subagent(dev/reviewer/final-reviewer/splitter)+ 模型 profile 映射。
- lane runner 与壳侧 API(阶段 3);中止语义的 runner 层建模(SPIKE-0 P3 注记)。
