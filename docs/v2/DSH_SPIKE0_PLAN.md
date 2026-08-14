# DSH SPIKE-0:引擎与 lane 原语验证

> **Status:** **PASS(2026-08-14)** —— 六项探针全过(P1/P2/P3/P5/P6 PASS,P4 消解)。DSH-workflow worktree(`wf/dsh-workflow`)。
> **Gate 语义:** SPIKE-0 是 DSH 线唯一硬 gate;已通过,阶段 1-4 解锁。

## 0. 背景与验收口径

驾驶舱目标(已确认 A 方案):`localhost:3002/p/<product>`(bead-me-up-scotty 壳)监听 epic 研发进度 + 人手动启动每 epic 研发活动。DSH 引擎职责:**每条 epic lane = 一个受控的 DSH 会话(cwd = epic worktree),由壳程序化创建/驱动/中止**。

cockpit 步进模型(替代 E41 autopilot):每次点击跑一个活动(dev 一个 task / reviewer 一个 task),结果证据回页面,人点下一个。**无自动推进、无 awaiting-human 状态机**;状态权威只有 bd。

SPIKE-0 通过条件(全部满足):

1. 在 epic worktree 中,程序化启动一个 DSH 会话,agent 观察到的 cwd / git top-level / branch 与该 worktree 一致(隔离正确);
2. 会话输出可捕获(最终文本 + 退出码),会话 JSONL 持久化在 `~/.dsh/sessions/<projectKey>/`;
3. 一个"dev 活动"最小往返:写文件 → 跑自验命令 → 返回结果,文件确实落在 epic worktree;
4. 中止/超时语义可用(进程级信号);
5. 结论记录:嵌入方式(spawn headless vs 进程内 cordis host)的选型依据。

## 1. 探针矩阵

| # | 探针 | 验证点 | 状态 |
|---|---|---|---|
| P1 | headless 一次性 spawn,cwd=epic worktree,只读报告 pwd/top-level/branch | cwd 绑定、输出捕获、退出码、session JSONL 位置 | **PASS(6.6s)**;session 落 `~/.dsh/sessions/<projectKey>/session-*.jsonl.zstd` |
| P2 | headless 写文件 + 跑自验(dev 活动最小往返) | 写隔离、验证命令执行、结果回收 | **PASS(9.2s)**;文件落 epic worktree、git status 正确、未 commit |
| P3 | 中止语义(SIGTERM 中断长任务) | lane 停止能力 | **PASS**:优雅退出、无孤儿进程;**注意 TERM 下退出码为 0**,runner 层需把"被信号杀"显式记为 interrupted 而非 clean |
| P4 | 进程内 cordis host boot + SessionStore resume | 多 prompt/恢复能力 | **消解**:引擎形态定为 `dsh --profile workflow "<task>"` spawn(插件/角色/persona 装进 profile);cockpit 步进模型下每次活动 = fresh session,状态在 bd + 工件,与 E40 `context:"fresh"` 语义一致,无需进程内嵌入 |
| P5 | 多 lane 并发(两个 worktree 同时各跑一个会话) | 驾驶舱多 epic 并行前提 | **PASS**:LANE-A/B 各自 cwd 隔离正确,均 exit 0 |
| P6 | bd 跨会话可见性 | 状态层不变式在 DSH 下成立 | **PASS**:epic worktree 内 `bd ready` 正常列出 initiatives(共享 common git dir 的 .beads) |

**SPIKE-0 结论:PASS(2026-08-14)。** 引擎形态 = lane runner spawn `dsh --profile workflow`,profile 已建在 `~/.dsh/profiles/workflow/` 并 boot 成功(3.3s)。唯一遗留语义见 P3 注记。

## 2. 运行时钉法(版本敏感,沿用项目习惯)

- `dsh` `0.1.0-rc.6`(npx `@deepseek-ai/dsh`)
- `DSH_HOME=/Users/wiizardchen/.dsh`;settings:`opencode-go/deepseek-v4-pro` + `reasoningEffort: max`
- 凭证:`~/.dsh/.credentials.yaml`(OPENCODE_GO_API_KEY)
- spike epic worktrees:`~/ghq/github.com/wiizard-chen/.wf/dsh-spike/epic-A`(branch `wf/dsh-spike-epic-A`)、`epic-B`(branch `wf/dsh-spike-epic-B`),均基于 `94e1e47`
- workflow profile:`~/.dsh/profiles/workflow/`(bundles: dsh-base + dsh-headless,已 boot 验证)

## 3. 通过后的接续(不在本 SPIKE 内)

workflow profile + 受控工具 cordis 插件 → 角色 config 化 subagent → lane 生命周期 + patch 仪式移植 → 壳侧 API。见 `DSH_MIGRATION_REPORT.md`。
