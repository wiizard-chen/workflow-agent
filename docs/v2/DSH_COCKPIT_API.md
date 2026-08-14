# DSH Cockpit API 设计(壳侧契约)

> **Status:** DRAFT —— 供壳侧(bead-me-up-scotty)实现对齐。DSH-workflow worktree(`wf/dsh-workflow`)。
> 后端 = `scripts/dsh-lane.mjs` + `scripts/dsh-lane-metrics.mjs`;每条 HTTP 端点 = 一个 runner 命令的薄封装。壳进程以 spawn 方式调用 runner(cwd = epic worktree)。

## 1. 数据源(壳直接可读,无需经引擎)

| 数据 | 位置 |
|---|---|
| epic/task 状态权威 | bd(`bd ready`/`children`/`show`;或复用壳现有 bd 读取层) |
| lane 元数据 | `<repo>/.workflow/dsh/<epic_id>/lane.json`(baseline/createdAt) |
| run 记录(进度/角色结果/审计/usage) | `<repo>/.workflow/dsh/<epic_id>/runs/<runId>.json`(status: running|completed|interrupted|failed;roleResult;audit.sessions[].models;audit.usage) |
| run 实时输出 | `runs/<runId>.out`(tail 即"实时进度") |
| 验证/审查证据 | `results/verify.json`、`results/final-review.json`、`results/cumulative.diff` |
| 成本/缓存聚合 | `dsh-lane-metrics.mjs <repo>`(sessions/totals.cacheHitRate/bySession) |

## 2. 端点(建议)

| 方法/路径 | runner 命令 | 说明 |
|---|---|---|
| `GET /api/lanes/:epic/status` | `status` | lane + activeRun + runs + bd children(进度面板) |
| `POST /api/lanes/:epic/init` | `init` | {verifyCommand?};lane baseline 捕获(worktree 就绪后立即调) |
| `POST /api/lanes/:epic/run` | `run` | {role: split|execute|review|final-review|custom, task?, spec?, baseline?, commit?, verify?, prompt?} → 返回 runId(异步长任务,壳轮询 run 记录) |
| `POST /api/lanes/:epic/stop` | `stop` | 中断当前 active run(interrupted marker 语义) |
| `POST /api/lanes/:epic/integrate` | `integrate` | {taskId, runId, allowPaths?}(缺省取 run 记录的 filesChanged) |
| `POST /api/lanes/:epic/close` | `close` | {taskId, commitSha, reason?} |
| `POST /api/lanes/:epic/verify` | `verify` | 确定性验证(无 agent) |
| `POST /api/lanes/:epic/finalize` | `finalize` | 最终验收(无 agent) |
| `GET /api/lanes/:epic/runs/:runId` | (读 runs/<runId>.json + .out tail) | 单 run 详情 + 实时输出 |
| `GET /api/lanes/:epic/metrics` | `dsh-lane-metrics.mjs <repo>` | 成本/缓存/模型分布 |

## 3. 壳侧按钮 → 引擎映射(cockpit 步进模型)

```text
页面:产品页 /p/trade-trend 的 epic lane 卡片
  [初始化 lane]   → POST init(worktree 已建好、branch 干净)
  [拆分]          → POST run {role:split}(splitter 角色 + wf_split 物化)
  [启动 task]     → POST run {role:execute, task, spec, verify}(claim + wf_dev;不 commit)
  [集成]          → POST integrate(allowlist + patch 工件 + commit)
  [关闭]          → POST close(commit-range 门)
  [审查]          → POST run {role:review, ...}(wf_reviewer)
  [验证]          → POST verify(全部 closed 后)
  [最终审查/验收] → POST run {role:final-review} + POST finalize
  [停止]          → POST stop
进度:轮询 status + runs/<runId>.json(status/roleResult) + runs/<runId>.out
```

## 4. 壳侧注意事项

1. runner 是**每按钮一个进程**;长任务(execute/final-review)以 200 + runId 返回,壳轮询;其余端点同步返回。
2. 单 writer:同一 epic 同时只允许一个 active run(runner 内置锁,忙时返回 `lane busy`)。
3. repo 参数必须传 **canonical 绝对路径**(git rev-parse --show-toplevel 结果)。
4. 验证命令的引号纪律:壳把命令原样透传,不要在中间层二次 shell 转义(见 LANE_RUNNER_RECEIPT F9)。
5. 进度"实时性":DSH session JSONL 是 flush 语义;`runs/<runId>.out` 的 tail 是当前最优实时源;若需更强实时性,壳可订阅 JSONL 追加(阶段 4 验证)。
