# DSH 角色层 Receipt(阶段 2 验收)

> **Status:** PASS(2026-08-14)—— 四个 config 化角色 subagent 实例全部落地并实测。DSH-workflow worktree(`wf/dsh-workflow`),workflow profile。

## 运行时钉法

| 项 | 值 |
|---|---|
| dsh | `0.1.0-rc.6` |
| profile | `~/.dsh/profiles/workflow`(dsh-base + dsh-headless + `@wiizard/dsh-workflow-tools` v0.2 + 4 个角色行) |
| 模型映射(deepseek profile) | dev=`opencode-go/deepseek-v4-flash`;reviewer/final-reviewer/splitter=`opencode-go/deepseek-v4-pro`(agentOptions config 层) |
| 测试仓库 | `~/.wf/dsh-spike/bd-scratch`,epics `bd-scratch-0p2` / `bd-scratch-g1m` |

## 角色矩阵与实测

| 角色 | toolName | 工具 allow | deny | 实测 |
|---|---|---|---|---|
| dev | `wf_dev` | read/write/edit/bash/grep/glob | subagent 族 + 全部 wf_* 受控工具 + jobs | ✅ 实现 fib.js(fib(10)=55 独立复验)、跑 verifyCommand、**未 commit**(commitSha:null)、返回结构化 JSON |
| reviewer | `wf_reviewer` | read/bash/grep/glob | 同上 | ✅ 审查真实 commit range(epic2 .1),verdict=pass,evidence 准确 |
| final-reviewer | `wf_final_reviewer` | read/grep/glob | 含 bash | ✅ 逐条验收 epic2,runId 逐字复制;**抓到 wf_verify 的 baseline bug**(diff 为空 → fail),证明角色证据链有效 |
| splitter | `wf_splitter` | read/grep/glob | 含 bash | ✅ 只读拆分 PRD → 2 个垂直切片候选,依赖前向,严格 JSON |

## 本轮发现与修正

- **F4(baseline 语义 bug,被 final-reviewer 抓出)**:原 `wf_verify_config` 首次调用捕获 baseline;若配置晚于 task 提交,baseline==HEAD → cumulative.diff 为空。修正:**新增 `wf_lane_init`**(lane 启动时捕获 baseline,写入 lane.json),`wf_verify_config` 只管命令;`wf_verify` 优先读 lane.json。已复验。
- **F5(severity 词汇)**:final-reviewer 自创 "high" 严重度;persona 已钉死 severity ∈ blocker|major|minor(与 finalize 的 blocker/major 过滤一致)。
- 硬门复验(epic3):未关闭 task 时 wf_verify 拒绝 ✅;close commit-range 门 ✅;close 后 verify 通过(runId `0092b671…`)✅。

## 遗留(阶段 2 尾 → 阶段 3/4)

- gpt56(codex2api)/ z.ai(glm)llm adapter 未接入(D6 决策待定;当前 deepseek 单 profile)。
- 角色实际 model 的审计工件(DSH 侧 tool_result 等价物)待阶段 4。
- 阶段 3:lane runner(spawn 封装 + 中止语义建模)、patch 集成仪式移植(task-integration)、壳侧 API;届时 wf_dev 产出经 patch 仪式进 epic branch,close 用集成 commit。
