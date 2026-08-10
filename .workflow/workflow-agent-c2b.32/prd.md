# E17：V2-Lite 可见 epic pane 生命周期（A2）

## 状态与目标

本 PRD 将 E17 交付为一个可初步使用的本地闭环：人在主 Pi session 显式执行
`/wf build <epic...>`，workflow 为每个 epic 创建或复用一个仓库外的 canonical Git
worktree，并通过 pi-subagents 的**公开 TypeScript API**打开 project-owned Herdr pane。
随后 `/wf status [epic...]` 可查询 worktree、pane 与 bd ready task，`/wf close <epic...>`
只在 pane 的 Herdr agent lifecycle 明确为 idle 时关闭 pane。

本阶段不启动 dev/reviewer，不实现 `/wf next` 或 `/wf review`，不启用
`workflowScript`、`worktree:true` task fanout、daemon、schedule 或自动下一任务。

## 已批准架构决策

1. 使用 A2：在 `wiizard-chen/pi-subagents` fork 的
   `wf/public-project-panes-v1` 分支实现公开 API，同时向
   `nicobailon/pi-subagents` 提交 upstream PR。
2. workflow-agent-e01 通过精确 Git commit pin 消费 fork，禁止浮动 branch、私有
   `src/inspectors` import、Herdr 私有 socket 或修改 `node_modules` 作为交付物。
3. public API 路径为 `pi-subagents/project-panes`，API version 为 1。
4. pi-subagents 版本或 pane contract 变化后必须重新验证 SPIKE-3。
5. Trust prompt 仍由 Pi 自己呈现并由人确认。API 不伪造 trust attestation；状态明确显示
   `trust: human-verification-required`。

## 用户故事

1. 作为操作者，我能运行 `/wf build workflow-agent-xyz`，看到一个以
   `epic/workflow-agent-xyz` branch 和独立 worktree 为根的可见 Pi pane。
2. 作为操作者，我能重复运行 build 而不会重复创建 branch、worktree 或 pane。
3. 作为操作者，我能用 `/wf status` 看到 pane id、canonical cwd、branch、Herdr agent
   状态以及 ready task，而不会启动任何角色。
4. 作为操作者，我能在 pane idle 时运行 `/wf close`；若 pane working、blocked 或状态
   不可证明，命令 fail closed 并让我先去 pane 处理。
5. 作为维护者，我能从 package settings 和 lock/receipt 精确追溯使用的 pi-subagents fork
   commit，并能将同一变更提交 upstream。

## A0：pi-subagents public project-pane API

新增 public export `pi-subagents/project-panes`：

```ts
export const PROJECT_PANES_API_VERSION = 1;

openProjectPane({ cwd, message?, focus?, signal? })
getProjectPaneStatus({ cwd, signal? })
closeProjectPane({ cwd, requireIdle?, signal? })
readProjectPaneBinding(cwd)
```

API 返回 discriminated structured result，不返回 `AgentToolResult` 或只供人阅读的文本。
结果至少包含：

- canonical `projectRoot`；
- binding path 与 binding DTO；
- pane id；
- disposition/state（opened/already-open、absent/open/stale、closed/absent）；
- bounded pane runtime projection：agent、agentStatus、cwd、foregroundCwd、focused、
  terminalTitle；
- `trust: "human-verification-required"`；
- 稳定错误 code/message。

`closeProjectPane({ requireIdle: true })` 必须先读取 pane runtime；仅
`agentStatus === "idle"` 时允许 close。`working`、`blocked`、`unknown`、缺失/非法 runtime
均拒绝。现有 LLM management actions 继续工作，并复用同一 structured core 后格式化为旧的
human-readable `AgentToolResult`。

## E17 worktree 与命令 contract

### Canonical worktree

- 取得 `git rev-parse --path-format=absolute --git-common-dir`；主 checkout root 是 common
  `.git` 的父目录。
- 默认 worktree root：`<main-checkout-parent>/.wf/<main-checkout-name>/<epic-id>`；可用
  `WF_EPIC_WORKTREE_ROOT` 覆盖测试根目录。
- branch：`epic/<epic-id>`。
- branch/worktree 不存在时从调用 session 当前 `HEAD` 创建；存在时只复用并验证 branch、
  canonical top-level 与 deterministic path，不自动 reset/rebase。
- `/wf close` 只关闭 pane，不删除 worktree/branch。

### `/wf build <epic...>`

逐 epic：

1. `bd show` 验证 issue 存在且为 epic；所有 bd 调用使用 canonical repo 与
   `--dolt-auto-commit on` wrapper。
2. 运行版本/API preflight：Pi `0.84.1`、Herdr `0.8.0`、project-panes API v1。
3. 创建或复用 canonical epic worktree。
4. 调用 public `openProjectPane`，`focus:false`。
5. 调用 public status 验证 binding projectRoot、pane id 与 canonical worktree 一致。
6. 显示 ready task，仅筛选当前 epic 的 open/in_progress task；不启动 role。
7. 报告 Trust 必须由人在 pane 中确认。

任一步失败即该 epic fail closed；不回退为 async child、daemon 或 private CLI adapter。

### `/wf status [epic...]`

- 有参数：显示指定 epic。
- 无参数：若存在 active V1 workflow，保留原 task/usage 状态并附加该 epic 的 pane 状态；
  否则枚举 `epic/*` worktree。
- 显示 epic、branch、canonical worktree、pane state/id、Herdr agent status、Trust 声明与
  ready task。

### `/wf close <epic...>`

- 必须显式给 epic id。
- public status 不为 open 时仅报告 absent/stale，不伪造成功。
- 调 `closeProjectPane({ requireIdle:true })`。
- active/blocked/unknown 时拒绝；提示人在 pane 中 soft-interrupt/解决后重试。
- 成功关闭后 binding 删除；worktree、branch、bd 状态保留。

## 验收标准

- [ ] fork/branch 存在，public API commit 已推送并以精确 SHA 记录。
- [ ] upstream package export、docs、unit tests、typecheck 与完整测试通过。
- [ ] 现有 `subagent({action:"project.open/status/close"})` 行为保持可用。
- [ ] 项目设置从 npm 浮动依赖迁为 exact fork commit，且 Pi 能加载该 package。
- [ ] workflow unit tests覆盖 worktree path/branch/reuse、API import fallback、build/status/close
      fail-closed 行为。
- [ ] `/wf build` 不启动任何 implementation/review role。
- [ ] 使用 disposable Git repo + bd epic 完成真实 open/status/idle-close smoke test。
- [ ] smoke 中 binding projectRoot、`git rev-parse --show-toplevel` 与 expected epic worktree 完全
      一致；关闭后 binding 消失。
- [ ] 原 V1 `npm run test:v1` 与 typecheck 不回归。
- [ ] SPIKE-4 仍为 PENDING；代码没有 workflowScript/task fanout 路径。

## 范围外

- `/wf next`、`/wf review`、dev no-commit contract、patch capture/integration（E31）。
- 自动调度、后台队列、自动 resume/next。
- 自动删除 worktree/branch。
- 绕过 Pi Trust UX。
- 对 sandbox、GitHub release、Dashboard 或 V3 安全基础设施的实现。

## 交付与证据

- pi-subagents fork commit + upstream PR URL。
- workflow-agent E17 branch commit。
- API/unit/typecheck/test logs。
- disposable smoke receipt，记录 Pi/Herdr/pi-subagents commit、pane id、worktree canonical path、
  open/status/close 结果与清理。
