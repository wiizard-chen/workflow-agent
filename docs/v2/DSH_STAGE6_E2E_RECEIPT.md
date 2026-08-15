# DSH-workflow 阶段6 E2E receipt(3002 → 3080 lane → 实时审批 → bd 回流)

> **Status:** PASS(2026-08-15)—— `.38.4` 交付物。
> **Beads:** `workflow-agent-c2b.38.4`
> **Runtime tuple:** `@deepseek-ai/dsh` `0.1.0-rc.6`;Node `v24.15.0`;DSH_HOME=`~/.dsh`;shell fork `bead-me-up-scotty`。

## 1. 交付内容

### DSH-workflow(`wf/dsh-workflow`)

| 文件 | 作用 |
|---|---|
| `packages/dsh-lane-web/index.js` | 新增 `POST /wf/lane-launch`:薄封装 `ctx.apiProxy.sessions.create`(禁止裸 `ctx.agents.create`),并给新创建/复用的 lane 会话钉定 `workspace-write` permission preset;保留 `?session=<id>` index transform |

`/wf/lane-launch` 请求与响应:

```json
// request
{ "cwd": "/abs/project", "sessionId": "wf-lane-<projectId>-<epicId>", "agentPreset": "wf-lane" }

// response
{ "ok": true, "sessionId": "wf-lane-...", "agentPreset": "wf-lane", "permissionPreset": "workspace-write" }
```

### bead-me-up-scotty fork(`main`)

| 文件 | 作用 |
|---|---|
| `lib/lanes.ts` | `openLaneIn3080()` 从直连 `/api/session.create` 改为调用 3080 `/wf/lane-launch`,并在返回中携带 `permissionPreset` 与深链 URL |

## 2. E2E 证据

### 2.1 壳 API → 3080 lane 会话

```text
POST http://127.0.0.1:3010/api/lanes/workflow-agent/workflow-agent-c2b.38
{ "action": "open-3080" }

→ 200
{ "done": true,
  "sessionId": "wf-lane-workflow-agent-workflow-agent-c2b.38",
  "agentPreset": "wf-lane",
  "permissionPreset": "workspace-write",
  "url": "http://127.0.0.1:3080/?session=wf-lane-workflow-agent-workflow-agent-c2b.38" }
```

3080 `session.list` 对同一会话的 projection 实测:`agentPreset=wf-lane`、`permissions.currentValue=workspace-write`、`blank=true`。

### 2.2 真实浏览器点击(Playwright, headless Chromium 1217)

- 打开 shell fork `http://127.0.0.1:3010/p/workflow-agent`。
- 切到 `Epics` 视图,点击 `workflow-agent-c2b.38` 行的 `Lane` 按钮。
- 点击 Lane 面板中的「在 3080 打开」按钮。
- 拦截到的 `window.open` URL 精确为:

```text
http://127.0.0.1:3080/?session=wf-lane-workflow-agent-workflow-agent-c2b.38
```

- Lane 面板输出包含该 `sessionId`。

### 2.3 实时审批面(per-lane workspace-write + approval ask)

scratch 会话 `wf-lane-e2e-approval-probe` 的 session event 序列(初始为全局默认,随后被 launcher 钉定为 lane policy):

```text
0 permission/preset {"preset":"danger-full-access"}
1 sandbox/mode    {"mode":"danger-full-access"}
2 approval/policy {"policy":"never"}
3 permission/preset {"preset":"workspace-write"}
4 sandbox/mode    {"mode":"workspace-write"}
5 approval/policy {"policy":"ask"}
```

live probe(模型 `opencode-go/deepseek-v4-flash`)要求 bash 向会话 workspace 外的绝对路径写入,`/api/events.mux` WebSocket 收到真实审批帧:

```text
approval/requested
  sessionId=wf-lane-e2e-approval-probe
  approvalId=ba080fcd-8dad-4750-9477-0df2b51ac051
  toolName=bash
  callId=call_00_zz3ZOgVYiEFn9NzJRcMY5952
  reason=escalate sandbox to danger-full-access:
         The exact command was denied under workspace-write because the target path is outside
         the session workspace; danger-full-access is needed to write to that absolute path.
```

目标文件保持不存在;审批答复枚举(源码冻结)为 `allowed-once` / `rejected`,浏览器 ApprovalPanel 为既有标准 UI。本轮未自动替人点击批准。

### 2.4 bd 回流看板

`GET /api/lanes/workflow-agent/workflow-agent-c2b.38` 直接读取 bd children,返回 `.38.1/.38.2/.38.3 closed`、`.38.4 in_progress`、`.38.5 open`;shell 页面 Board/Epics 同步渲染同一组状态。bd 是唯一状态权威,打开 3080 lane 不产生旁路状态。

## 3. 安全决策

- **不修改全局 `~/.dsh/settings.yaml` 的 `permission.defaultPreset`**(仍为 `danger-full-access`,普通 web 会话行为不变)。
- lane 会话由 `/wf/lane-launch` 单会话钉定 `workspace-write` + `approval:ask`;已存在会话再次打开时也会重放到 `workspace-write`,不继承旧的危险默认。
- launcher 继续禁止裸 `ctx.agents.create`;preset 组合与错误语义均来自 apiproxy `session.create`。

## 4. 已知边界 / 交给后续

1. `cwd` 仍为产品 canonical repo 路径,不是每 epic 独立 git worktree;lane runner 数据面当前也以 `<repo>/.workflow/dsh/<epicId>` 为准。E42/revision-prd 落地前决定是否引入 epic worktree。
2. 自动化只验证到「审批请求已出现且未允许写入」;由真人点击批准/拒绝的浏览器交互仍需在 3080 UI 中执行一次人工验收。
3. 3080 深链依赖 `webServer.tapIndex` + `localStorage` seed,已通过真实浏览器点击级验证;若未来前端启动顺序变化,fallback 为 client plugin。
