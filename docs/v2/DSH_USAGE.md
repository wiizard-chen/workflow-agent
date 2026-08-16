# V2-lite-DSH 使用方案

> **Applies to:** branch `v2-lite-DSH`
> **Related:** [lane-config.json 配置说明](./DSH_LANE_CONFIG.md)、[Cockpit API](./DSH_COCKPIT_API.md)、[阶段6工作台 receipt](./DSH_STAGE6_WORKBENCH_RECEIPT.md)

## 1. 系统形态

```text
浏览器 3002 /p/<project>              浏览器 3080 /?session=<id>
  │  Beads 看板 + lane 启动器           │  DSH web 工作台(wf-lane preset)
  ▼                                    ▼
apps/bead-me-up-scotty                packages/dsh-lane-web
  │ POST /api/lanes/...               packages/dsh-workflow-tools(wf_*)
  ▼                                    ▼
scripts/dsh-lane.mjs  ──────────────> dsh --profile workflow
  │  deterministic runner               │  wf_dev/reviewer/final_reviewer/splitter
  ▼                                    ▼
bd(状态权威)                         git epic worktree(代码权威)
```

- **3002**：只做看板、lane 状态投影、启动/停止/角色配置按钮，不直接做 agent 交互。
- **3080**：人在 `wf-lane` 会话里和 lane manager 对话、审批文件写入与 revision apply。
- **bd**：task / dependency / status / decision 的权威。
- **git epic worktree**：代码权威；路径 `<product-repo-parent>/.wf/<repo-name>/<epicId>`，分支 `epic/<epicId>`。

## 2. 一次性安装

```bash
# 0) 体检(只读)
npm run doctor

# 1) 3002 壳依赖
npm run shell:install

# 2) 把插件/profile/preset 同步到 ~/.dsh
npm run sync:profiles
```

必需工具由 doctor 检查：`git`、`node >=20`、`npm >=10`、`zstd`、`dsh 0.1.0-rc.6`、`bd >=1.1.0`。模型 provider 注册在 `~/.dsh/settings.yaml`，凭证在 `~/.dsh/.credentials.yaml`。

## 3. 启动服务

```bash
# 3002 看板/启动器(开发模式)
cd apps/bead-me-up-scotty && PORT=3002 npm run dev

# 3002 生产模式
npm run shell:build
PORT=3002 npm run shell:serve

# 3080 DSH web 工作台
dsh web --host 127.0.0.1 --port 3080

# 或:停旧进程 → 重建 workspace 会话索引 → 重启并自检
bash scripts/dsh-reindex-web-sessions.sh
```

首次从旧 `~/.dsh/sessions`(zstd)切换到 `~/.dsh/sessions-workflow`(jsonl)时，`sync:profiles` 会自动执行迁移；3080 正在运行时改用 `dsh-reindex-web-sessions.sh`。

## 4. 目标产品仓库前置

目标仓库必须满足：

1. 是 canonical git worktree，且已 `bd init`（或用现有 `.beads`）。
2. 产品 project 已存在于 3002 配置中，且能看到目标 epic。
3. 为 epic 准备好 canonical PRD：`<epic worktree>/.workflow/dsh/<epicId>/prd.md`。
   - 推荐路径：先在 3002 打开 3080 lane 会话，与 lane manager 讨论并把 PRD 写入该路径；
   - 也可以先在主仓库写 PRD，再在 lane 会话中确认/落位。

## 5. 推荐主流程：3002 按钮（cockpit 步进）

1. 打开 `http://127.0.0.1:3002/p/<project>`。
2. 在 Epics 视图找到 epic，点 `Lane`。
3. 填 `验证命令`（必须是仓库内确定性命令，例如 `node --test test/epic.test.mjs`），点 `init`。
4. 点 `拆分(候选)`：splitter 只返回候选 JSON，不写 bd，不物化。
5. 人工审阅候选 DAG 后点 `确认拆分`：物化为 bd task/spec/依赖图。
6. 点 `启动 task`：claim + `wf_dev` 实现当前 task；dev 不 commit。
7. 点 `集成`：allowlist + patch + staged integration commit。
8. 点 `关闭`：claim baseline → commit range 硬门通过后关闭 bd task。
9. 对下一个 ready task 重复 6–8。
10. 全部 task closed 后：`验证` → `最终审查` → `验收`。
11. 需要人实时看/审批时，点 `在 3080 打开`。

任何时刻只能有一个 active run（runner 单 writer）；忙时返回 `lane busy`。

## 6. 3080 lane 会话

3002 的「在 3080 打开」调用 3080 `POST /wf/lane-launch`：

```json
{ "cwd": "<epic worktree>", "sessionId": "wf-lane-<projectId>-<epicId>", "agentPreset": "wf-lane" }
```

返回深链 `http://127.0.0.1:3080/?session=<id>`。会话被固定为：

- `agentPreset=wf-lane`：lane manager persona + `wf_*` 受控工具 + 四个角色工具；
- `permissionPreset=workspace-write`：写工作区外路径会触发审批；
- 审批只有 `allowed-once` / `rejected`；自然语言“同意”不是批准。

## 7. CLI 等价命令

所有按钮都有确定性 CLI，便于调试和 receipt：

```bash
RUNNER=scripts/dsh-lane.mjs
REPO=/abs/path/to/product-repo
EPIC=workflow-agent-c2b.99

node $RUNNER worktree-ensure $REPO $EPIC
node $RUNNER init $REPO $EPIC "node --test test/epic.test.mjs"
node $RUNNER run $REPO $EPIC split
node $RUNNER split-apply $REPO $EPIC
node $RUNNER run $REPO $EPIC execute --task <taskId> --spec <specPath> --verify "<verify>"
node $RUNNER integrate $REPO $EPIC <taskId> <runId> [--allow a,b]
node $RUNNER close $REPO $EPIC <taskId> <commitSha> [reason]
node $RUNNER verify $REPO $EPIC
node $RUNNER run $REPO $EPIC final-review
node $RUNNER finalize $REPO $EPIC
node $RUNNER status $REPO $EPIC
node $RUNNER stop $REPO $EPIC
```

角色模型：

```bash
node $RUNNER role-list $REPO $EPIC
node $RUNNER role-set $REPO $EPIC dev codex2api gpt-5.6-terra high
node $RUNNER role-set $REPO $EPIC reviewer codex2api gpt-5.6-luna xhigh
node $RUNNER role-set $REPO $EPIC final-reviewer codex2api gpt-5.6-luna xhigh
node $RUNNER role-set $REPO $EPIC splitter codex2api gpt-5.6-sol xhigh
```

## 8. PRD Revision（E42 DSH 版）

在 3080 lane 会话中使用 `/revise`；runner 命令只做状态查询/确定性推进：

```text
node $RUNNER revise-status $REPO $EPIC
node $RUNNER revise-request $REPO $EPIC "<reason>"
node $RUNNER revise-quiesce $REPO $EPIC <requestId>
node $RUNNER revise-decision-write $REPO $EPIC <requestId> <decision.json>
node $RUNNER revise-review-write $REPO $EPIC <requestId> <review.json>
node $RUNNER revise-materialize $REPO $EPIC <requestId> <plan.json>
node $RUNNER revise-controller-commit $REPO $EPIC <requestId> --prd <prd> --message "..."
node $RUNNER revise-no-change $REPO $EPIC <requestId> <decision.json>
```

硬规则：

- 每个 revision 动作前先看 `revise-status` 的 `controllerState/nextAction`；
- `wf_revision_apply` 是唯一 apply 入口，必须 exact `bundleSha256`，且必须通过 ApprovalPanel `allowed-once`；
- active transaction 存在时，普通 run/continue fail closed；
- 不自动 continue、不自动 successor、不自动 close/merge/push。

## 9. 角色与模型配置

两层配置：

| 文件 | 作用 |
|---|---|
| `lane-config.json`（本仓库根） | 项目级模板目录：`effortLevels` + `templates`，给 3002 下拉和一键模板按钮用 |
| `<epic worktree>/.workflow/dsh/<epicId>/lane.json` | epic 级实际 `roles`，由 3002 模板按钮或 `role-set` 写入，runner 以 `WF_<ROLE>_*` env 注入 role runtime |

配置 key 的完整说明见 [DSH_LANE_CONFIG.md](./DSH_LANE_CONFIG.md)。

## 10. 安全不变量

- bd 是状态权威；lane 工具只用 `wf_bd_query` / `wf_bd_task`，不裸跑 bd CLI。
- dev 可写代码但禁止 git 状态变更；集成/关闭由确定性 runner 完成。
- 同一 epic 单 writer；不确定就 fail closed。
- 不自动 `next/review/continue/close/merge/push/release`。
- 不 rewrite git history；不清理 `.workflow` 运行时证据。
- 3002 与 3080 默认只监听 `127.0.0.1`。

## 11. 常见问题

- `lane busy`：有 active run；先 `status`/`stop`。
- `wf_dev ... 未配置模型`：先套用 3002 模板或 `role-set`。
- `verify` 拒绝：还有未关闭 task/bug，或工作树不干净，或验证命令为空。
- 3080 深链不选中会话：先确认 profile 已同步，再跑 `dsh-reindex-web-sessions.sh`。
- 审批未触发：确认会话 `permissionPreset=workspace-write`；全局默认不变，只有 launcher 创建的 lane 会话会钉定该 preset。
