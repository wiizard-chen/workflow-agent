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

## 阶段 5 增补:多模型 epic 级角色路由(2026-08-14)

- **providers 接入(实测通过)**:settings.yaml `llm-pi-ai.providers` 新增 `codex2api`(baseURL `http://38.207.191.44:8080/v1`,api `openai-responses`,models gpt-5.6-sol/terra/luna)与 `zai`(baseURL `https://api.z.ai/api/coding/paas/v4`,api `openai-completions`,model glm-5.2);凭证入 `~/.dsh/.credentials.yaml`(0600)。`--patch` 探针双双成功(codex2api/terra 3.3s、zai/glm-5.2 3.2s)。
- **epic 级角色配置**:`lane.json.roles = {dev|reviewer|final-reviewer|splitter: {provider, model, effort}}`;runner `role-set`/`role-list` 命令;运行期经 env(`WF_<ROLE>_PROVIDER/MODEL/EFFORT`)注入。
- **路由实测(run 记录 audit 证实子会话模型)**:reviewer 子会话 = `zai/glm-5.2`(审查 verdict=pass);dev 子会话 = `codex2api/gpt-5.6-terra`。

## 阶段 5b 增补:角色 effort(2026-08-14)

- **缺口与修法**:dsh-tool-subagent 的 agentOptions 只接受 {provider, model, maxTokens},无 effort 面;fork 出自有角色运行时 `packages/dsh-workflow-tools/lib/wf-role.js`——注册 `wf-role` subagent provider,在 child setup 里 `installModelSelection({provider, model, reasoningEffort})`,并自带四个角色工具与 persona/toolFilter(profile 的四行 dsh-tool-subagent 行删除)。
- **模型 effort 支持表**:settings.yaml 为 codex2api 三模型声明 `reasoningEfforts: {high: xhigh, xhigh: xhigh, max: max}`、zai glm-5.2 声明 `{off: null, medium: medium, high: high}`;未声明时 adapter 以 UNSUPPORTED_REASONING_EFFORT fail-closed(已实测此反例)。
- **正例实测**:dev=codex2api/gpt-5.6-terra effort=xhigh —— child session `request/header` 含 `reasoningEffort: xhigh`,turn/end reason=completed。
- **壳侧**:effort 下拉(off|minimal|low|medium|high|xhigh|max)、模板带 effort(gpt56:dev=high,审查=xhigh;deepseek-glm:审查=medium)、roles-set/roles-apply 透传 effort。
