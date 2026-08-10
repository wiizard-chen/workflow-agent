# E31：人工 task 执行与 staged patch 集成

## 状态

- Parent initiative：`workflow-agent-c2b`
- Epic：`workflow-agent-c2b.33`
- Implementation branch：`wf/e31-manual-task-execution`
- 前置：E17 已通过并固定 Pi `0.84.1`、Herdr `0.8.0`、pi-subagents fork `70a141cb32279659c2ea2682f6f0063b085cfa2d`、project panes API v1。

## 问题陈述

E17 已能为一个 Beads epic 创建 external worktree、打开可见 Herdr pane、展示 ready task 并安全关闭，但 pane 还不能执行 task。当前 V1 `pi-workflow.dev` 默认自行 `git add -A` 和 commit，也不符合 V2 pane-root capture 协议。缺少 `/wf next`、`/wf review`、active-run 状态、外置 patch capture/revert 和 staged integration，用户仍需手工拼接 subagent 与 Git 操作。

## 目标

让可信单人操作者在目标 epic pane 中显式执行：

```text
/wf next <taskId>
/wf review <taskId>
```

每次只前台启动一个 canonical assignee role。dev 成功后不自行 commit；workflow 捕获 task patch 到 epic worktree 外，恢复 clean root，再以 `git apply --index`、staged diff 检查和含 taskId/runId 的 commit 集成到 epic branch。失败、超时或中断不 capture/revert，保留为 `partial-cleanup` 并等待人决定。

## 用户故事

1. 作为操作者，我在一个已信任的 epic pane 中运行 `/wf next <task>`，只看到该 task 的 dev 前台执行，并能直接介入。
2. 作为操作者，我希望 dev 不能自行 stage/commit，成功后由 workflow 生成可审计 patch 并安全集成。
3. 作为操作者，我运行 `/wf review <task>` 后得到独立结构化 review；通过才关闭 task，失败则把 task 返回给 dev。
4. 作为操作者，我希望 active/partial run 阻止 `/wf close`，避免关闭仍有工作或脏状态的 pane。
5. 作为操作者，我希望所有 task 状态和 receipt 经 canonical Beads root、`--dolt-auto-commit on` 跨 pane 可见。

## 核心流程

### Pane 可执行性

- `scripts/setup.sh` 把当前 `pi-workflow` 源码作为正式 user Pi package 注册。
- `wfpi` 只验证并依赖该 package autoload，不再显式重复 `-e` workflow/cache。
- project pane 在操作者完成 Pi Trust 后自动拥有 `/wf`、`subagent` 和 namespaced `pi-workflow.*` agents。
- provenance test 必须证明主 session 与新 project session 各只注册一个 `/wf` 和一个 `subagent`，且来源正确。

### `/wf next`

1. 仅允许从 owned `epic/<epicId>` worktree 调用。
2. 显式 task 必须是当前 epic child、`bd ready`、assignee=`pi-workflow.dev`。
3. worktree source/index 必须 clean；`.pi-subagents/**` 是唯一默认 runtime 排除路径。
4. workflow 原子 claim，记录 base commit、runId 和外置 artifact dir。
5. 通过 `pi-subagents/delegation` public structured event contract，`context=fresh`、cwd=epic root、foreground await 启动一个 dev。
6. task prompt 带 `<pi-workflow-v2-pane-root>` marker；system contract 在该 marker 下禁止 `git add`、commit、reset/clean，只允许实现、自验、报告改动。
7. 成功且 worktree 有合法改动时，使用临时 index 捕获 tracked + untracked binary patch，验证 paths 与 whitespace。
8. patch 成功后才 `git reset --hard <base>` + 受控 `git clean`，再执行：

```bash
git apply --check <patch>
git apply --index <patch>
git diff --cached --check
git commit -m "wf task <taskId> (run=<runId>)"
```

9. 保存 manifest/response/hash，Beads comment 绑定 runId/commit/patch；task 重新置 open 并 assignee=`pi-workflow.reviewer`，等待显式 review。

### `/wf review`

1. 仅允许当前 epic、ready、assignee=`pi-workflow.reviewer` 的 task。
2. 必须找到最新成功 dev integration manifest 与 commit。
3. reviewer 以 structured result 返回 `{pass,summary,issues}`，cwd=epic root，禁止修改代码。
4. reviewer 前后 Git 状态必须保持 clean。
5. pass：写 review receipt/comment 并关闭 task。
6. fail：写 issues/comment，把 task 置 open 且 assignee=`pi-workflow.dev`；不自动启动修复。

### Active run 与 close

- 外置 runtime state 持久记录 running、completed、review-failed、partial-cleanup、integration-failed。
- 同一 epic 同时最多一个非终态 run。
- `/wf status` 展示最近 run/task/agent/status/artifact。
- `/wf close` 对 running、paused、partial-cleanup、integration-failed 或无法解析的状态 fail closed；终态且 Herdr owning pane explicit idle 才能关闭。

## 安全与失败语义

- 失败、timed_out、interrupted、cancelled、tool/turn budget exhausted：不 capture、不 reset、不 clean，记录 `partial-cleanup`。
- dev 成功但真实 index 被修改、HEAD 漂移、路径越界、patch check 失败：不集成，记录 `partial-cleanup` 或 `integration-failed`。
- capture 成功之后的 apply/commit 失败：patch/manifest 保留，Git 当前状态保留给人检查，不自动重试。
- 不使用 `git am`、普通未暂存 `git apply`、parent checkout `git add -A`。
- 临时 index 可执行 `git add -A`，但必须通过独立 `GIT_INDEX_FILE`，不得改变真实 index。
- 禁止 `workflowScript`、`worktree:true`、fanout、auto-next、auto-resume、daemon、scheduler。

## 验收标准

- [ ] 新 project pane 在 Trust 后可发现 `/wf next`、`/wf review`，无 duplicate command/tool。
- [ ] `/wf next` 只允许当前 owned epic 的 ready dev task，并启动一个 public structured foreground delegation。
- [ ] V1 dev contract 保持自行 commit；V2 marker contract 明确禁止 stage/commit。
- [ ] tracked、untracked、binary patch 可在临时 index 捕获；真实 index 未被 capture 操作污染。
- [ ] 成功路径严格执行 check → apply --index → cached check → task/run commit。
- [ ] dev 失败/中断不 capture/revert，状态为 partial-cleanup。
- [ ] `/wf review` 绑定最新 integrated commit，pass close，fail 重新分配 dev 且不自动执行。
- [ ] active/partial/integration failure 阻止 `/wf close`。
- [ ] 所有 Beads 写使用 canonical root wrapper。
- [ ] 单元、真实 Git、package provenance、V1/V2 全套测试通过。

## 范围外

- SPIKE-4 managed task worktree 和任何 fanout。
- 自动选择 ready task、自动 resume 或自动 reviewer repair。
- main/protected branch merge、push、release。
- GitHub PR、daemon、Dashboard、sandbox/broker/permit。
