# DSH-workflow 阶段6 实现 receipt(3080 lane 工作台基础)

> **Status:** PASS(2026-08-15)—— `.38.3` 交付物。
> **Beads:** `workflow-agent-c2b.38.3`
> **Runtime tuple:** `@deepseek-ai/dsh` `0.1.0-rc.6`;Node `v24.15.0`;DSH_HOME=`~/.dsh`。

## 1. 交付内容

### DSH-workflow(`wf/dsh-workflow`)

| 文件 | 作用 |
|---|---|
| `packages/dsh-lane-web/index.js` | web profile host 插件:`webServer.tapIndex` 注入 `?session=<id>` 的 localStorage seed |
| `profile/web/package.json` | web profile manifest:base + web-app + 两个本地插件 file 依赖 |
| `profile/web/cordis.patch.yml` | host patch:`session-persistence-jsonl` → `sessions-workflow` + `compression:none`;挂 deep-link 插件 |
| `profile/web/agent-presets/wf-lane/{preset.yml,agent.cordis.yml}` | wf-lane preset:standard 派生,经理 persona,禁用通用 subagent/workflow/ralph,追加 `@wiizard/dsh-workflow-tools` |
| `scripts/dsh-sync-profile-web.sh` | 同步插件 + profile manifest + preset;首次切换 root 前迁移旧 zstd 会话(幂等) |
| `scripts/dsh-migrate-session-history.mjs` | 旧 `~/.dsh/sessions`(zstd)→ `~/.dsh/sessions-workflow`(jsonl);只加不删 |
| `scripts/dsh-reindex-web-sessions.sh` | 停 3080 → 重建 workspace.json 会话索引 → 重启并验证 |

### bead-me-up-scotty fork(`main`,8 commits ahead of upstream)

| 文件 | 作用 |
|---|---|
| `lib/lanes.ts` | `openLaneIn3080()`:调 3080 `POST /api/session.create`(预分配 `sessionId=wf-lane-<projectId>-<epicId>`,agentPreset=wf-lane),返回 `?session=` 链接;`laneAct` 增加 `open-3080` |
| `app/api/lanes/[projectId]/[epicId]/route.ts` | action schema 增加 `open-3080` |
| `components/lane-panel.tsx` | Lane 面板 header 增加「在 3080 打开」按钮,成功后 `window.open` 会话链接 |

## 2. 部署与验证记录

```text
bash scripts/dsh-sync-profile-web.sh        # 已执行;插件可加载,dump-config 通过
node scripts/dsh-migrate-session-history.mjs --execute
# 已执行:78 个旧 zstd 会话中 76 个迁移,2 个与新根重复保留新根,失败 0
bash scripts/dsh-reindex-web-sessions.sh    # 已执行;3080 重启,workspace 索引一致
```

实测证据:

- `dsh --profile web --dump-config`:`session-persistence-jsonl` = `sessions-workflow/none`;`wf-lane-deeplink` 行存在。
- preset probe:`wf-lane` 在 user root 发现,`broken:null`。
- 临时 3090 实例 `POST /api/session.create` with `{cwd, sessionId, agentPreset:"wf-lane"}` → `ok:true`,session.list 显示 `agentPreset:"wf-lane"`;证明 preset 能成功 mount(失败会整体拒绝)。
- 3080 重启后 `session.list` 可见 91 个会话;workspace 分组 `.config=2`、`workflow-agent-e01=9`、`stock_train_note=4`。
- shell fork:`npx tsc --noEmit` exit 0;`npm run build` exit 0。(eslint 3 个 `set-state-in-effect` 错误是 LanePanel 既有问题,非本次新增)

## 3. 使用路径

1. 3080 保持运行:`dsh web --port 3080`(或 `scripts/dsh-reindex-web-sessions.sh` 离线重建)。
2. shell fork 以 3010 开发实例跑:`npm run dev -- -p 3010`。
3. 产品页 → epic 行 → Lane 面板 →「在 3080 打开」:
   - 壳后端 POST 3080 apiproxy RPC;
   - 3080 创建/复用 `wf-lane-<projectId>-<epicId>` 会话,cwd=项目路径,preset=wf-lane;
   - 浏览器新标签打开 `http://127.0.0.1:3080/?session=<id>`,index transform 写入 localStorage 后 UI 自动选中。

## 4. 已知边界 / 交给 .38.4

1. **cwd 目前是项目路径**(shell `getProject(path)`),不是每 epic 独立 git worktree;待 .38.4 按 epic worktree 语义校正。
2. **审批 policy 未改**:当前全局 `permission.defaultPreset=danger-full-access`。3080 的 approval RPC/SSE 面已确认存在,但 .38.4 的「实时审批」需要先决定默认 policy 或 lane 会话 policy。
3. 深链的 localStorage seed 注入已在 HTML 层验证;浏览器真实点击选择仍以 .38.4 E2E 为准。
4. `wf-lane` preset 的经理 persona 与禁用通用委派是本轮默认决定,如需开放某工具改 `profile/web/agent-presets/wf-lane/agent.cordis.yml` 后重跑 sync。
