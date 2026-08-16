# v2-lite-dsh

V2-lite 的 DSH 运行线：**3002 壳（Beads 看板/启动器）+ DSH lane 引擎 + 3080 web 工作台**。

- 3002 `bead-me-up-scotty`：Beads 进度看板、lane 状态、`/wf/lane-launch` 启动器。
- DSH lane：`packages/dsh-workflow-tools`（wf_* 受控工具与 PRD revision kernel）+ `scripts/dsh-lane.mjs`（确定性 runner）。
- 3080 web：`packages/dsh-lane-web`（deep-link + lane-launch 端点）+ `profile/web`（`wf-lane` preset、workspace-write approval）。

状态权威是 `bd`；代码权威是 epic git worktree。系统不会替人自动 close/merge/push。

## 文档

- 使用方案（安装、启动、3002 步进、3080 lane、CLI、revision）：[docs/v2/DSH_USAGE.md](docs/v2/DSH_USAGE.md)
- lane-config.json 配置 key 说明：[docs/v2/DSH_LANE_CONFIG.md](docs/v2/DSH_LANE_CONFIG.md)


## 前置

```bash
bash scripts/v2lite-dsh-requirements.sh
```

必需：`git`、`node >=20`、`npm >=10`、`zstd`、`dsh 0.1.0-rc.6`、`bd >=1.1.0`。
只读检查，不会写配置。缺失项会给出安装/同步命令。

## 安装

```bash
npm run shell:install      # 安装 3002 壳依赖
npm run sync:profiles      # 同步 workflow/web profile 与 wf-lane preset 到 ~/.dsh
```

## 运行

```bash
# 3002 看板/启动器
cd apps/bead-me-up-scotty && PORT=3002 npm run dev

# 3080 DSH web 工作台（首次切 sessions-workflow 或需重建索引时）
bash scripts/dsh-reindex-web-sessions.sh
```

普通 3080 启动也可以直接用 `dsh web --host 127.0.0.1 --port 3080`；`dsh-reindex-web-sessions.sh` 额外负责停旧进程、重建 workspace 会话索引、验证 `session.list`/`workspace.list`。

## Lane 入口

- 3002 lane 卡片/launcher → `POST /wf/lane-launch` → 3080 创建 `wf-lane` 会话，cwd = epic worktree。
- 确定性步骤由 runner 执行：`node scripts/dsh-lane.mjs <command> <repo> <epicId> ...`。
- 模型只走 `wf_*` 受控工具；`wf_revision_apply` 是审批门控，自然语言“同意”不是批准。

## 测试

```bash
npm run test:dsh          # DSH lane/revision 确定性测试，当前 26 tests
npm run doctor            # 工具/环境体检
```

## 目录

```text
apps/bead-me-up-scotty/       # 3002 shell fork（vendored）
packages/dsh-workflow-tools/  # wf_* 受控工具 + revision kernel
packages/dsh-lane-web/        # 3080 deep-link + lane-launch 插件
profile/web/                   # wf-lane preset + web profile patch
profile/workflow/              # headless workflow profile patch
scripts/dsh-lane.mjs           # deterministic lane runner
scripts/dsh-*.mjs / .sh        # metrics、session migration、profile sync、3080 restart
test/                          # DSH deterministic tests
docs/v2/DSH_*.md               # DSH receipts / 设计文档
.workflow/                     # c2b.36、c2b.38.5、c2b.40 PRD
lane-config.json               # 项目级 lane 角色模型配置
```

## 清理边界

`c2b.40` 已把本仓库收敛为只包含 V2-lite-DSH 运行面。V1 `/execute`、pi/Herdr 扩展、完整 V2 `workflowd`/`v2-*` 不在本仓库；历史与其他分支仍可恢复。
