# DSH-workflow c2b.38.5.5 receipt(revise commands / tools / approval-gated apply)

> **Status:** PASS(2026-08-15)—— `.38.5.5` 交付物。
> **Beads:** `workflow-agent-c2b.38.5.5`
> **Runtime tuple:** `@deepseek-ai/dsh` `0.1.0-rc.6`;Node `v24.15.0`;DSH_HOME=`~/.dsh`。

## 1. 交付内容

### lane runner(`scripts/dsh-lane.mjs`)

```text
revise-status <repo> <epicId>
revise-request <repo> <epicId> <reason>
revise-quiesce <repo> <epicId> <requestId>
revise-decision-write <repo> <epicId> <requestId> <decision.json>
revise-review-write <repo> <epicId> <requestId> <review.json>
```

- `revise-request/quiesce/decision-write/review-write` 先确保 epic worktree,再写 `<worktree>/.workflow/dsh/<epic>/revisions/**`。
- `revise-status` 不创建 worktree;没有 worktree 时回退 canonical repo 只读投影。
- 所有 revision runner 命令都不直接要求模型;模型经 `wf_revision_*` tools 调用同一内核。

### model tools(`packages/dsh-workflow-tools/index.js`)

| 工具 | 阶段 |
|---|---|
| `wf_revision_status` | 只读 status/controllerState/nextAction |
| `wf_revision_request` | `requested` |
| `wf_revision_quiesce` | `requested/quiescing → awaiting-decision-record`;失败进入 `quiesce-failed` |
| `wf_revision_apply` | `awaiting-approval`;DSH ApprovalPanel `allowed-once` 后进入 `approved` |

`wf_revision_apply` 硬门:

- 状态必须是 `awaiting-approval`;
- `bundle_sha256` 必须等于 transaction 的 `bundleSha256`;
- 调用 `ctx.approval.request(...)`,approval reason 绑定 requestId + exact bundle SHA;
- 只有 `allowed-once` 才写 `approved` transition;`rejected/cancelled/unavailable` 全部 fail closed。

### AI 阶段路由提示词

`profile/web/agent-presets/wf-lane/agent.cordis.yml` 的经理 persona 固定注入:

```text
任何 revision 动作前先 wf_revision_status,按 controllerState/nextAction 选工具。
requested/quiescing -> wf_revision_quiesce
awaiting-decision-record -> 只提案,人确认
candidate-* / applying -> 等待
awaiting-approval -> wf_revision_apply(exact sha)
application-failed -> 恢复,不盲目重试
applied/cancelled-awaiting-continue -> 不自动 continue
禁止从 bash 直跑 runner/raw git/bd 推进 revision
```

## 2. 验证证据

- `test/dsh-lane-revision-commands.test.mjs` 通过:scratch repo 上 `revise-request → revise-status → revise-quiesce → revise-status`,确认状态机与 worktree 根路径。
- 全量 revision 测试 19/19 通过。
- `scripts/dsh-sync-profile-web.sh` 与 `dsh --profile web --dump-config` 通过;插件 exports 正常。
- live approval-gated apply 实测:
  - 临时 epic worktree 中构造 `awaiting-approval` transaction,`bundleSha256=aaaa...`;
  - `wf-lane` 会话 + `deepseek-v4-flash` 调用 `wf_revision_apply`;
  - `/api/events.mux` WebSocket 收到真实帧:

```text
approval/requested
  toolName=wf_revision_apply
  reason=PRD revision bundle approval
         requestId=rev-msuiw9f5-6fad07d6
         bundleSha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
```

  - `/api/respond` 返回 `allowed-once`,accepted=true;
  - transaction 最终状态=`approved`。

## 3. 边界 / 交给后续

1. `approved → applying → applied-awaiting-continue` 的真实 materialize/controller commit 由 `.38.5.6` / `.38.5.7` 实现;本 task 只负责审批门控与状态推进。
2. `/revise` DSH web slash command 尚未注册;当前 AI 经 persona 路由 + `wf_revision_*` tools 工作,shell 按钮可薄封装 runner 命令。
3. `wf_revision_apply` 的审批 reason 是首版 A 方案;B 方案(3002 专用 Bundle 查看/批准面)后续追加。
