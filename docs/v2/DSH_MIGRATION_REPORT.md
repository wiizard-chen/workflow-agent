# DSH 迁移工作报告:V2-Lite 驾驶舱化

> **Status:** DRAFT —— 供 Human 审阅;不进入任何 Bundle 审批链,不代表批准。
> **Date:** 2026-08-14(修订一:cockpit 步进模型确认、DSH-workflow worktree 落地、SPIKE-0 P1/P2 已过)
> **Beads initiative:** `workflow-agent-c2b`(沿用,是否新开见 §7-D3)
> **最终目标(已确认):** 一个 web 网站监听各个 epic 的研发进度,人手动启动每个 epic 的研发活动。壳 = 现有 3002 网站(A 方案已确认),引擎 = DSH。
> **交互模型(已确认):** cockpit 步进式 —— 每次点击跑一个活动(dev 一个 task / reviewer 一个 task),证据回页面,人点下一个;**无自动推进、无 awaiting-human 状态机**。E41 supervised autopilot 是 pi 终端媒介下的注意力补偿,不属于 DSH 迁移范围。状态权威只有 bd。

---

## 1. 最终目标(复述确认)

- **驾驶舱壳**:现有 Beads web UI(bead-me-up-scotty,`localhost:3002`),`/p/<product>` 页面(如 `/p/trade-trend`)就是产品页;产品组合包括 `trade_trend`、`btc_trade`、`stock`、`stock_monitor` 等。
- **功能一 · 进度监听**:每个产品页展示该产品各 epic 的研发进度(bd 状态 + lane 运行状态 + 验证/review 证据)。
- **功能二 · 手动启动**:人在页面上对某个 epic 显式点击"启动研发活动"(= 一次 dev/reviewer 活动);该活动跑完即回页面展示证据,人点下一个。**cockpit 步进式,无 lane 内自动推进**。
- **引擎**:DSH。每条 epic lane = 一个 DSH session,`meta.cwd` = 该 epic 的 git worktree。

## 2. 现状盘点

### 2.1 仓库 / 分支拓扑

| 路径 | 分支 | 状态 |
|---|---|---|
| `workflow-agent`(主 worktree) | `main` | 公共主线 `b9584e3` |
| `workflow-agent-e01` | `v2/e01-workspace-boundaries` | E01–E11 MVP;v2lite 三文档(RFC/Charter/Proposal)在此分支 |
| `workflow-agent-e17-visible-panes` | `wf/e40-local-prd-e2e` | **E17/E31/E40 已 PASS**(receipt 在案) |
| `workflow-agent-v2lite-autopilot` | `wf/v2lite-supervised-autopilot` | **E41 supervised autopilot 进行中**(领先 main 69 commits,扩展层 12.4k LOC;E41 不迁入 DSH 线) |
| `DSH-workflow` | `wf/dsh-workflow`(从 autopilot `94e1e47` fork,2026-08-14 建) | **DSH 线工作区**;本报告与 SPIKE-0 落点;spike epic worktree `~/.wf/dsh-spike/epic-A` |
| `pi-subagents-wf-public-panes` | (独立 fork,upstream = nicobailon/pi-subagents 0.45.2) | 公开 pane 生命周期 API(`pi-subagents/project-panes`,SPIKE-5 方案 A)+ mission ledger、结构化委派、resume 元数据等 10 个自定义提交;E41 钉在 `393d570` |
| `trade_trend` | (产品线,Next.js) | 真实产品;已被流水线开发过(bd epic `trade_trend-201` 的 subtask commit 在案) |
| `bead-me-up-scotty` | (第三方,brendan-appstart,跑在 3002) | Beads web 驾驶舱:`app/p/[projectId]` 页面 + `api/p/[projectId]/{order,insights,activity,doctor}` 等;当前**无"启动研发活动"能力** |

### 2.2 流水线实现进度(pi 线)

- **E40(已 PASS)流转**:`/wf prepare` → `/wf build <epic>` → 人 Trust + `/wf verify` → 显式 `/wf next <task>` → `/wf review <task>` → … → idle `/wf close`。可见 pane + 人工单 task 执行 + patch 集成端到端已验证。
- **E41(进行中,receipt `pending-live-pass`)流转**:`/wf build` → Trust → `/wf verify` → `/wf split`(新角色 splitter)→ **恰好一次 `/wf go`** → serial dev → integration → review(≤3 repair 轮,单 writer)→ delivery-bound 最终 verify + final reviewer → `complete-awaiting-close` → 人显式 close。**DSH 线不迁 E41**:cockpit 步进模型取代 lane 内自动推进;splitter 保留为"按钮触发、人审产物"的角色。
- **运行时三元组(版本敏感)**:pi `0.84.1` / Herdr `0.8.0` / fork `393d570…`;DSH 线换成 DSH 版本钉法:`dsh 0.1.0-rc.6` + `~/.dsh` settings(已由 SPIKE-0 P1/P2 实测)。

### 2.3 DSH 现状(已侦察确认)

- `@deepseek-ai/dsh@0.1.0-rc.6`(npx 编译产物 `lib/*.js`;源码需回 GitHub `deepseek-ai/deepseek-harness`)。
- cordis 插件体系:静态插件包 `{ name, Config?, inject, apply }` + `ctx.tools.register(defineTool(...))` 注册自定义工具;**`tools/pre-execute` waterfall + `ToolRuntime.restrict/guard` + ApprovalService 可承载 pi hook 式强制**,无需 fork DSH。
- 可嵌入 agent API:`SessionStore.create/prepare(seedSource:'persistence')/fork/flush`、`JsonlSessionPersistence.load/readFrom/list`、`dsh-agent` 的 `CreateAgentOptions/ResumeAgentOptions`(含 `cwd`/`agentOptions`/`seed`);session 持久化为 `$DSH_HOME/sessions/<projectKey>/<id>/*.jsonl(.zstd)`。
- subagent 工具:model 层参数仅 `description/prompt/run_in_background`;`provider/model/persona/toolFilter/maxDepth` 全在 **config 层**(`agentOptions`)→ 角色路由 = 注册多个 config 化 subagent 工具实例。
- settings.yaml:已有 `opencode-go/deepseek-v4-pro` + `reasoningEffort: max`;llm 适配层 = `dsh-llm-deepseek`(provider `deepseek-official`)+ `dsh-llm-pi-ai`(多 provider profiles,休眠中)。
- 其余:`dsh-tool-workflow`(`agent()` 支持 provider/model override)、`dsh-goal/ralph/jobs`、`dsh-sandbox-*`、`dsh-skill`(SKILL.md 同格式)、`dsh-tool-cordis`(7 个动态插件工具,可先行原型验证)。

## 3. 目标架构(方案 A)

```text
浏览器驾驶舱  localhost:3002/p/<product>
  │  进度订阅(HTTP/WS)+ 手动启动/停止按钮
  ▼
bead-me-up-scotty(壳,已有)+ 新增"研发 lane"页面/API
  │  程序化调用 DSH session API + 订阅事件流
  ▼
DSH 引擎(嵌入壳进程,或独立 lane 服务进程)
  每条 epic lane = 一个 DSH session(cwd = epic worktree)
  ├─ 角色 subagent:dev / reviewer / final-reviewer / splitter(config 化实例)
  ├─ 受控工具:cordis 插件(bd_query/bd_task/split/verify/finalize)
  └─ 进度源:session JSONL + telemetry + receipt 工件 → 推给壳
  ▼
bd(状态权威,不动)+ git worktree + patch 集成仪式(宿主无关,原样保留)
```

**lane 语义 = E40 pane 语义照搬(不取 E41 自动推进)**:worktree 隔离、canonical cwd、trust gate、单 writer、dev 不自行 commit、`git apply --index` → staged-diff 校验 → taskId/runId commit、失败保留 `partial-cleanup`、关闭协议(active run 先收束才 close)。只把"Her dr pane"替换为"DSH session + 网页 lane",把 `/wf next|review` 替换为页面按钮。

## 4. 迁移映射(资产四分类)

### A. 保留不动(宿主无关)

| 资产 | 内容 |
|---|---|
| bd 状态层 | `extensions/bd.ts` 封装 + `--dolt-auto-commit on` 不变量;epic/task/assignee/依赖 |
| patch 集成仪式 | task-integration(328 行)、pane-task-primitives(621 行大部)、dev-contract(51)、delivery-authority(63):capture/allowlist/apply/commit 链 |
| 规格与验收口径 | E17/E31/E40 receipt、E41 receipt 模板(DSH 版本钉法改写)、v2lite RFC/Charter 语义 |
| skills | bd-* 四件套 + plan-interrogation(SKILL.md 同格式,直接进 DSH skill 根) |
| v1 工具逻辑 | split(122)/beads(317)/bd.ts(342)/verification(187),~970 行,基本 pi-free |

### B. 移植(pi 工具/控制器 → DSH 插件/脚本)

| 源 | 目标 |
|---|---|
| 受控工具(§A 末行) | cordis 静态插件包 `@wiizard/dsh-workflow-tools`,`defineTool` 注册;schema 无 pattern/format 时在 `execute` 内校验 |
| splitter 角色(54 行 agent 定义) | 保留为按钮触发角色:人点"拆分"→ splitter 拆 → 页面展示 DAG 待人确认(不自动执行) |
| workflow.config.json 语义 | DSH `settings.yaml`(providers/agent-default-model)+ 插件 Config(profiles、maxParallelTasks=1);E41 的 repair/retry 上限字段不迁 |

### C. 重写(pi/Herdr 特有 → DSH 原生)

| pi 实现 | DSH 实现 |
|---|---|
| pane-execution(412 行):Herdr pane 生命周期 | DSH `SessionStore` create/resume/close(cwd=epic worktree) |
| delegation-client / fork 的 mission ledger | DSH subagent(continuable)+ `dsh-jobs` + 插件自记 mission 工件 |
| capabilities.ts(pi-subagents preflight/ceiling) | DSH `toolFilter`(allow/deny)+ `tools/pre-execute` 监听 + ApprovalService(fail-closed) |
| cache.ts date 冻结 + message_end telemetry | DSH `system-prompt/assemble` 补丁 + `llm/stream`/session telemetry(需实测前缀稳定性) |
| pi TUI 主 session / slash 命令 | 壳页面按钮 + 引擎 API(壳即主控) |

### D. 新增(此前不存在)

| 项 | 说明 |
|---|---|
| 壳侧 lane 页面/API | bead-me-up-scotty 增加 epic lane 视图(进度/证据/按钮)+ 启动/停止 API |
| 事件桥 | DSH session 事件/JSONL → 壳的进度订阅(HTTP/SSE/WS) |
| llm adapter | gpt56 的 codex2api、glm 的 z.ai 接入(`llm-pi-ai` profiles 或自定义 adapter) |
| workflow profile | 新 DSH profile(bundles: dsh-base + dsh-headless + dsh-workflow-tools) |

### 消失/退役

Herdr 0.8.0、pi TUI 主 session、fork 的 pane API 部分(pi 线退役后);fork 中 mission ledger/resume 元数据等**语义**由 DSH 落点承接。

## 5. 分阶段计划与工作量

| 阶段 | 内容 | 验收口径 | 估时 |
|---|---|---|---|
| **SPIKE-0** | DSH 引擎验证:headless spawn(cwd=epic worktree)+ 进程内 cordis host 选型;session 持久化;事件流;中止 | **进行中:P1(只读 cwd 探针)、P2(写文件+自验往返)已 PASS**;待 P3(中止)/P4(embed+resume)/P5(多 lane 并发)/P6(bd 可见性) | 2~4 天 |
| **1** | workflow profile + 受控工具插件包(port §B 工具) | **完成:插件 v0.2,6 个工具全落地并实测**——`wf_bd_query`/`wf_bd_task`(claim/close 硬门)/`wf_split`/`wf_verify_config`/`wf_verify`/`wf_finalize`;lane walking skeleton 全链路 PASS(receipt `DSH_LANE_SKELETON_RECEIPT.md`,runId `6455f1c7…`,工件 commit `5a006c2`) | 2~4 天(已花 2) |
| **2** | 角色层:dev/reviewer/final-reviewer/splitter 四个 config 化 subagent 实例 + persona + 模型 profile 映射;codex2api/glm adapter | **完成(deepseek 单 profile)**:4 个角色行落地并全部实测(receipt `DSH_ROLES_RECEIPT.md`);final-reviewer 抓出 baseline bug 已修(wf_lane_init);codex2api/glm adapter 待 D6 | 2~3 天(已花 2) |
| **3** | lane 生命周期 + 集成层 port + 壳侧 API:worktree 管理、session 生命周期、**单活动执行原语(跑一次 dev/reviewer,回证据,即停)**、patch 仪式移植、启动/停止/状态/进度事件 | **引擎侧完成:lane runner CLI 闭环(receipt `DSH_LANE_RUNNER_RECEIPT.md`)**,全绿链 init→split→execute→integrate→close→verify→final-review→finalize 经 runner 走通(工件 commit `a726461`);**壳侧 HTTP API 待做**(bead-me-up-scotty 侧) | 3~5 天(引擎侧已花 3) |
| **4** | 硬门/审计/缓存验证 + receipt(DSH 版本钉法) | **完成:live receipt(`DSH_LANE_LIVE_RECEIPT.md`)**——模型审计(run 记录 audit:flash×30/pro×7 与角色配置一致)、**DeepSeek 前缀缓存实测 87%**(37 sessions,cacheRead 1.45M/cacheHitRate 0.87)、同口径可比 DECISION_LOG;bd epic `workflow-agent-c2b.37` 已建(6 tasks,5 closed) | 2~3 天(已花 2) |
| 文档 | v2lite 三文档带过 DSH 线重基线(现只在 e01 分支)+ 驾驶舱定位写入 | 文档在 DSH 分支就位 | 0.5~1 天 |

**合计:约 10~20 人天**(单人业余节奏 3~6 周;E41 autopilot 划出后重心在壳侧 API 与 lane 原语)。SPIKE-0 是唯一硬 gate:不过则回退 pi+Herdr 线(E40 已 PASS,回退无损)。

## 6. 风险与缺口清单(请逐条挑漏)

1. **DSH 成熟度**:0.1.0-rc.6;npx 安装为编译产物,改 DSH 本体需回上游源码;cordis 插件面可能变 → pin 版本 + 静态插件优先,避免 fork。
2. **SPIKE-0 剩余风险**:进程内 boot 装配(常规路径是 launcher patch 层;headless spawn 已被 P1/P2 证明可用)、session 事件流完备性、**多 lane 并发**(多 epic 同时跑,P5 待验证)。
3. **模型路由缺口**:subagent 无 per-call model override;effort 仅 agent 级 `reasoningEffort`;gpt56 三模型分工(sol/terra/luna)需三个 subagent 工具实例各绑 config——同一壳进程内多个 provider 实例的资源与缓存表现待验证。
4. **进度实时性**:DSH session JSONL 是 flush 语义;壳要"实时"进度需事件订阅或轮询折衷,尚未验证推流体验。
5. **壳侧开发量**:bead-me-up-scotty 是第三方 app;lane 页面/API 是**新增开发**,不在"迁移"内,单独估量(未含在上表;粗估 3~6 天,取决于复用其现有 api/p 结构)。
6. **壳的形态决策未做**:扩展现有 bead-me-up-scotty(第三方代码库内改)vs 自建薄壳 + 复用其 API——影响 §5 阶段 3 与壳侧维护成本。
7. **fork 维护债**:DSH 线成功前,pi 线仍需 fork 与上游 rebase;两条线并行期间成本双份。
8. **文档治理漂移**:v2lite 文档只在 e01 分支,autopilot 分支 docs/v2 仍是 RFC-0001 底稿;DSH 线必须带文档重基线,否则规格与实现再次分叉。
9. **bd 数据连续性**:现有 epic/task(workflow-agent-c2b、trade_trend-201 等)在 bd 中带 assignee/状态;DSH lane 沿用同一 bd 库与 assignee 命名,或换 canonical 名(如 `dsh.dev`),需定(见 §7-D3)。
10. **E41 未完**:receipt `pending-live-pass`;**已决定不迁 E41**,DSH 线不等它(2026-08-14);两条线语义分叉的成本由 cockpit 步进模型消化。
11. **安全边界**:壳监听 127.0.0.1 即可;若放开端口需鉴权;DSH sandbox/permission 插件承载 pi deny 的对应物(威胁模型同为可信单人,不建 V3 安全平台)。
12. **缓存护城河**:DSH 侧 DeepSeek 前缀稳定性未实测;date 冻结等价物靠 `system-prompt/assemble`;若命中率跌破阈值,PI 线 cache.ts 的经验可迁移但结论不可沿用。

## 7. 待确认决策

- **D1 分支(已定)**:`DSH-workflow` worktree + `wf/dsh-workflow` 分支,从 autopilot `94e1e47` fork,2026-08-14 已建。
- **D2 壳**:扩展现有 bead-me-up-scotty,还是自建薄壳(§6-6);"启动研发活动"按钮落点?
- **D3 bd 命名**:DSH lane 沿用 `pi-workflow.*` assignee,还是新 canonical 名;沿用现有 `workflow-agent-c2b` initiative 还是新开?
- **D4 E41 时序(已定)**:不等 E41 PASS;cockpit 步进模型取代 autopilot,E41 留在 pi 线自行演进。
- **D5 引擎部署形态**:DSH 引擎嵌入壳进程 vs 独立 lane 服务进程(影响 3002 重启语义与多 lane 隔离)?SPIKE-0 P4/P5 将给出选型证据。
- **D6 模型 profile**:gpt56(codex2api)与 deepseek-glm 是否都要在 DSH 线首期支持,还是先 deepseek 单 profile 跑通?
- **D7 文档**:本报告与 v2lite 三文档的合并/重基线方式与位置?

---

*本报告基于:workflow-agent 4 worktree、pi-subagents-wf-public-panes fork、DSH 0.1.0-rc.6 侦察(2 个子代理报告)、bead-me-up-scotty 壳实测、E17/E31/E40/E41 receipt。*

---

## 8. 架构决策修订(2026-08-14,Human 拍板)——3080 为工作台

> **交接关键**:后续新会话从这里继续;权威记录在 bd epic `workflow-agent-c2b.38`。

**最终形态**:3002 beads 壳 = **启动器 + 进度看板**(bd 投影;不做 agent 交互);3080 DSH web = **工作台**(人实时看 agent 操作、审批、对话);两者之间 = **DSH 插件桥**。

**需要的两个插件面**:
1. Lane launcher:壳按钮 → 3080 建 cwd=epic worktree 的会话(apiproxy 的 `/api/<method>` RPC,或自写插件注册 `POST /wf/launch` 端点,内部 `ctx.agents.create`,返回 3080 会话链接)。
2. wf 工具 + 角色以 **agent preset(`wf-lane`)** 进 web profile:`dsh-agent-presets` + `CreateAgentOptions.meta.agentPreset` 按会话挂载;web profile 装 `@wiizard/dsh-workflow-tools`,lane 会话 preset 装配 wf_* 工具 + 经理 persona,普通会话不受污染。

**砍掉**:web 终端 / cc-tui 方案(cc-tui 已装 `~/.dsh/profiles/cc-tui`,个人使用可保留)。
**保留**:headless runner 承担确定性步骤(integrate/close/verify/finalize);cockpit 的两段式拆分/审查按钮/实时输出(明文 session root `~/.dsh/sessions-workflow/`)。

**下一轮 SPIKE(bd workflow-agent-c2b.38.1-.5)**:
1. 读 preset 格式(`dsh/config/agent-presets/**` 的 agent.cordis.yml)与 web profile 装配;
2. 验证 apiproxy `session.create` RPC 信封 vs 自写 launcher 插件端点;
3. 实现 web profile 挂插件 + `wf-lane` preset + launcher;壳加「在 3080 打开」按钮;
4. 端到端:3002 点按钮 → 3080 开 lane 会话 → 实时审批 → bd 回流看板;
5. E42 revision-prd DSH 版实现(方案见 §7 之 bd `workflow-agent-c2b.36` 定义;依赖 3080 审批面落地后排期)。

**关键路径速查**(新会话快速定位):
- 引擎仓库:`~/ghq/github.com/wiizard-chen/DSH-workflow`(分支 `wf/dsh-workflow`;插件 `packages/dsh-workflow-tools`;runner `scripts/dsh-lane.mjs`;profile `profile/workflow/` + `~/.dsh/profiles/workflow/`;项目级模板配置 `lane-config.json`)
- 壳仓库:`~/ghq/github.com/wiizard-chen/bead-me-up-scotty`(lane API/弹窗;开发实例 3010,生产 3002 仍是上游原版待上线)
- 模型:settings `~/.dsh/settings.yaml`(opencode-go/codex2api/zai + reasoningEfforts 支持表);凭证 `~/.dsh/.credentials.yaml`
- receipts:本目录 `DSH_SPIKE0_PLAN/DSH_LANE_SKELETON_RECEIPT/DSH_ROLES_RECEIPT/DSH_LANE_RUNNER_RECEIPT/DSH_LANE_LIVE_RECEIPT` + `DSH_COCKPIT_API.md`
