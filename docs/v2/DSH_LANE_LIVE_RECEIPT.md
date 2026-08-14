# DSH Lane Live Receipt(阶段 4 验收)

> **Status:** PASS(2026-08-14)—— DSH-workflow worktree(`wf/dsh-workflow`),workflow profile。
> 本 receipt 钉死运行时 tuple 与全链路证据,沿用项目"版本敏感 gate"惯例。

## Runtime tuple(版本敏感)

| 项 | 值 |
|---|---|
| dsh | `@deepseek-ai/dsh` `0.1.0-rc.6`(npx 安装) |
| DSH_HOME | `/Users/wiizardchen/.dsh` |
| profile | `workflow`(dsh-base + dsh-headless + `@wiizard/dsh-workflow-tools` v0.3 + 4 角色行) |
| 模型 | `opencode-go/deepseek-v4-pro`(main/reviewer/final-reviewer/splitter)、`opencode-go/deepseek-v4-flash`(dev) |
| 插件同步 | `scripts/dsh-sync-profile-tools.sh`(真实目录复制,非 symlink) |
| 测试仓库 | `~/.wf/dsh-spike/bd-scratch`(scratch;epics wkf/0p2/g1m/8uu/e3y/8py) |

## 全链路证据(epic `bd-scratch-8py`)

```text
lane init          baseline=d56d481(work 之前)
split              1 task bd-scratch-8py.1 + spec + manifest(complete)
execute            runId msrwf40d-h5645m;roleResult{filesChanged:[bye.js],verifyPassed:true,commitSha:null}
integrate          patch 工件 + commit fe29453(allowlist 取自 run 记录)
close              commit-range 门 commits=1
verify             runId e92cf0eb,exit 0;verify.json + cumulative.diff
final-review       verdict=pass,runId 逐字复制,acceptanceChecks 逐条带证据
finalize           工件 commit a726461
```

## 模型审计(实测,来源 session JSONL `request/header`)

37 个会话:模型出现次数 `opencode-go/deepseek-v4-flash` ×30(dev 活动)、`opencode-go/deepseek-v4-pro` ×7(审查/拆分活动)——与角色配置一致,证明 config 层模型路由真实生效。runner 的每个 run 记录都带 `audit.sessions[].models` + `audit.usage`。

## DeepSeek 前缀缓存实测(来源 session JSONL `assistant/chunk.usage.cacheReadTokens`)

| 指标 | 值 |
|---|---|
| sessions | 37 |
| inputTokens | 216,974 |
| outputTokens | 35,337 |
| cacheReadTokens | 1,452,416 |
| **cacheHitRate** | **0.87** |

口径与 DECISION_LOG 一致(cacheRead/(input+cacheRead))。混合工作负载(各异 prompt、多角色)下 87%;未做同前缀重复 probe 的天花板测量(列为后续)。DSH 侧无需 cache.ts 等价物——provider 层自带缓存计量,`dsh-lane-metrics.mjs` 直接聚合。

## 遗留(阶段 4 尾)

- 同前缀重复 probe(天花板命中率)测量。
- 壳侧 HTTP API 实现(契约见 `DSH_COCKPIT_API.md`)。
- `stop` 的 live 实测(marker 机制已实现)。
