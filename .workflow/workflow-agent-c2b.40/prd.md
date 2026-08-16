# c2b.40 — V2-lite-DSH 纯净仓库：删除与 V2-lite 无关代码

> **Status:** APPROVED & EXECUTED —— cleanup commits 已完成，门禁全绿；Beads epic 保持 `in_progress`，等待 Human 显式 close。
> **Beads task:** `workflow-agent-c2b-40`（type=epic，parent=`workflow-agent-c2b`，line=`v2-lite-DSH`；本版 bd 不接受点号显式 ID，故用连字符）
> **Branch:** `v2-lite-DSH`（本 epic 只允许落在这个分支；清理基线 = `f7b90ff`，其中 3002 merge 基线 = `a057cb6`）
> **工具体检:** `bash scripts/v2lite-dsh-requirements.sh`（已随本 PRD 落地）
> **3002 代码:** 已包含于 `apps/bead-me-up-scotty/`（squash merge 自 shell fork `bead-me-up-scotty` main @ `90fadfd`）

## 1. 问题陈述

`v2-lite-DSH` 分支从 autopilot 线 fork 而来，继承了大量与当前 DSH 产品无关的资产：

- V1 `pi-workflow` 扩展与测试（`extensions/`、`skills/`、`.pi/`、`index.html`、`workflow.config.json` 等）；
- 完整 V2 平台的 `workflowd` / `workflow-worker` / `v2-*` packages 与 E01–E11/E68/E70 文档；
- pi 线 V2-Lite 的 E17/E31/E40/E41 扩展命令、runtime smoke、receipt 与 Beads 工作区；
- 旧 `scripts/setup.sh` 会向用户安装 pi、写 zshrc、配置 pi 线 API key，和当前 DSH 运行面混在一个安装入口里。

当前真正交付的 V2-lite-DSH 运行面是：

```text
3002 shell fork(bead-me-up-scotty)
  → 3002 启动器/进度看板
  → POST http://127.0.0.1:3080/wf/lane-launch
3080 DSH web(wf-lane preset + workspace-write approval)
  ← packages/dsh-lane-web
  ← packages/dsh-workflow-tools
  ← scripts/dsh-lane.mjs(deterministic runner)
  ← profile/web、profile/workflow
bd(状态权威)
git epic worktree(代码权威)
```

仓库越纯净，新成员/新会话越不会被 V1 和完整 V2 的旧入口误导；工具体检、安装步骤、测试门和文档也能一次讲清楚。

## 2. 目标

在 `v2-lite-DSH` 分支上得到一个只包含 V2-lite-DSH 产品的 monorepo：

1. 保留并跑通 `apps/bead-me-up-scotty/`（3002 壳源码，不修改产品行为）；
2. 保留 DSH controlled tools、lane web 插件、workflow/web profile、lane runner、session 迁移/同步脚本、DSH 测试与 DSH receipts；
3. 删除与 V2-lite-DSH 无关的 V1、pi/Herdr 线、完整 V2 平台代码与测试；
4. 根 `package.json`/`README.md`/`AGENTS.md` 以 V2-lite-DSH 为唯一身份，提供 `doctor`、`test:dsh`、`sync:profiles`、3002 与 3080 启动说明；
5. 全部分批提交在 `v2-lite-DSH` 上完成，每批都能独立通过对应门禁；最后一条 close guard 前不 push、不 merge、不 rewrite history。

## 3. 边界与产品决策（待 Human 逐条确认）

1. **不混线**：本 epic 只清理 `v2-lite-DSH` 分支；不修改 `main`、`wf/dsh-workflow`、autopilot、E01 或任何完整 V2 分支/工作区。
2. **不重写历史**：所有删除都是 forward-only delete commit；旧代码仍可从 git history 和其他分支恢复。
3. **不在本分支留旧代码备份目录**：不接受 `legacy/`、`archive/`、`v1/` 之类备份；恢复路径是 git history/其他分支，保证 `git ls-files` 就是运行面。
4. **3002 壳完整保留**：`apps/bead-me-up-scotty/` 的 168 个 tracked 文件全部保留；本 epic 不改壳产品逻辑。后续同步上游 fork 是独立维护任务，不在本 epic 内。
5. **bd 数据库不动**：不删除任何 Beads issue、comment、dependency 或 dolt 历史；只在本 epic 下新增/推进 c2b.40 自己的 Beads 记录。
6. **DSH 版本钉法不变**：`dsh 0.1.0-rc.6`、`bd >=1.1.0`、profile 同步目录不变。
7. **完整 V2 治理不碰**：c2b.19、E04-E11/E68、E12/E13/E69/E73-E79 的 Beads 与文档治理继续留在其权威分支；本分支删除文件不代表任何产品确认。
8. **删除后不自动合并/发布**：最终停在 `cleanup-complete-awaiting-close`，由人确认后才 close c2b.40；是否 push/merge 是人的后续决定。

## 4. 权威保留清单（KEEP）

```text
apps/bead-me-up-scotty/            # 3002 shell fork，完整 vendored
packages/dsh-workflow-tools/       # wf_* controlled tools + revision kernel
packages/dsh-lane-web/             # 3080 deep-link + /wf/lane-launch 插件
profile/web/                        # wf-lane preset + web profile patch
profile/workflow/                   # headless workflow profile patch
scripts/dsh-lane.mjs                # deterministic lane runner
scripts/dsh-lane-metrics.mjs
scripts/dsh-migrate-session-history.mjs
scripts/dsh-reindex-web-sessions.sh
scripts/dsh-sync-profile-tools.sh
scripts/dsh-sync-profile-web.sh
scripts/v2lite-dsh-requirements.sh  # 本 epic 的只读工具体检
test/dsh-lane-revision-commands.test.mjs
test/dsh-revision-runtime-smoke.test.mjs
test/epic-worktree-dsh.test.mjs
test/revision-*.test.mjs            # revision kernel/decision/quiesce/controller/application-bd
docs/v2/DSH_*.md                    # 13 份 DSH receipts/设计文档
docs/v2/V2LITE_DSH_PURE_PROJECT_RECEIPT.md  # cleanup 完成后新增
.workflow/workflow-agent-c2b.36/    # c2b.38.5 明确引用的 frozen source authority
.workflow/workflow-agent-c2b.38.5/  # DSH E42 revision PRD
.workflow/workflow-agent-c2b.40/    # 本 cleanup PRD
.beads/                             # Beads 仓库身份/配置/hooks(数据库文件不提交)
.gitignore                          # 重写为 monorepo + Next + DSH runtime 忽略规则
lane-config.json
package.json                        # 重写为 v2-lite-dsh monorepo manifest
package-lock.json                   # 重新生成后提交
README.md                           # 重写
AGENTS.md / CLAUDE.md               # 重写或最小化,只描述本仓库
```

## 5. 权威删除清单（DELETE，非穷举原则）

以下按“git ls-files 结果全量核对”，任何未出现在 KEEP 中的 tracked 文件都默认进入 DELETE 清单；执行 subtask 3/4/5 前必须重新生成清单并 diff。

| 资产 | tracked 文件数（基线 `a057cb6`） | 说明 |
|---|---|---|
| `extensions/` | 40 | V1 pi extension 与 E17/E31/E40/E41 pi 命令 |
| `skills/` | 6 | V1/pi 线 skill 四件套 + wf-guide |
| `.pi/` | 7 | pi agent/prompt/settings |
| `.claude/`、`.codex/`、`.zcode/` | 8 | 旧 agent 编辑器配置，重写后不保留旧内容 |
| `apps/workflowd/` + `apps/workflow-worker/` + `packages/v2-*` | 101 | 完整 V2 平台代码（留在其他分支） |
| `test/` 中非 DSH 测试 | 26 | V1 + E17/E31/E40/E41 + 完整 V2 测试 |
| `scripts/` 中非 DSH 脚本 | 19 | setup.sh、wfpi、e11/e17/e31/e40/e41 smoke、skills、v2 boundary 等 |
| `docs/v2/` 中非 DSH 文档 | 117 | ARCHITECTURE_RFC、INITIAL_EPIC_MAP、INITIATIVE_CHARTER、E01–E11/E68/E70 bundles、E17/E31/E40/E41 receipts |
| `.workflow/workflow-agent-c2b.32/.33/.34/.35/` | 25 | pi 线 V2-Lite E17/E31/E40/E41 PRD/子任务，由 DSH receipts 与 c2b.36/c2b.38.5 取代 |
| 根旧文件 | 约 16 | index.html、workflow.config.json、tsconfig*.json、codex_example.txt、旧 DECISION_LOG/KNOWN_ISSUES/WORKFLOW_USAGE、旧 package.json/lock、旧 README/AGENTS/CLAUDE 内容 |
| `.agents/`、`.mcp.json` | 3 | pi 线 agent skill/MCP 配置，除非重写确认需要 |

> 精确清单在 subtask 1 生成 `docs/v2/V2LITE_DSH_CLEANUP_MANIFEST.md`（由 `git ls-files` 自动产出 KEEP/DELETE 两部分），并以该 manifest 作为 subtask 3–5 的执行依据。

## 6. 实施任务拆分（批准后再创建 Beads children）

### 0. Baseline 与 doctor（本 PRD 随附前置，已完成脚本落地）
- 清理基线 `f7b90ff`（3002 merge 基线 `a057cb6`）；确认分支 `v2-lite-DSH` 工作区干净；
- `scripts/v2lite-dsh-requirements.sh` 可运行并正确报告必装工具：git、node、npm、zstd、dsh、bd、profile 同步、3002 依赖、3002/3080 端口、git 分支；
- 通过标准：`bash scripts/v2lite-dsh-requirements.sh` 输出 6 个检查段且退出码语义正确（required 缺失=1）。

### 1. 生成删除 manifest + 根 monorepo 重写
- 自动生成 `docs/v2/V2LITE_DSH_CLEANUP_MANIFEST.md`：`git ls-files` 全量文件，KEEP 按 §4 前缀表匹配，DELETE=全量−KEEP；
- 根 `package.json` 改为 `v2-lite-dsh`，scripts 至少：
  - `doctor` → `bash scripts/v2lite-dsh-requirements.sh`
  - `test:dsh` → 8 个 DSH 测试文件
  - `sync:profiles` → workflow + web 同步脚本
  - `shell:dev` → `npm --prefix apps/bead-me-up-scotty run dev`
  - `shell:build`、`shell:serve`
- 重写 `README.md`：3002/3080 架构图、安装、启动、lane launcher、approval、revision、目录表；
- 重写 `AGENTS.md`/`CLAUDE.md`，删除 V1 pi 语义；
- 重写 `.gitignore`；删除旧 `package-lock.json`，在纯项目根 `npm install` 后重新生成。

### 2. 删除 V1 与 pi 线资产
- 删除 §5 中 `extensions/`、`skills/`、`.pi/`、`.claude/`、`.codex/`、`.zcode/`、`.agents/`、`.mcp.json`、`index.html`、`workflow.config.json`、`codex_example.txt`、旧根 tsconfig、旧根文档；
- 删除 `scripts/setup.sh`、`wfpi`、`install/uninstall-skills*`、`e11/e17/e31/e40/e41-*`、`validate-v2-boundaries`、`verify-e*`、`test-*` 等非 DSH 脚本；
- 删除非 DSH `test/` 文件；
- 门禁：`grep -R "extensions/workflow\|pi-workflow\|wfpi\|/execute" apps packages profile scripts docs .workflow --include...` 只能命中历史叙述或 c2b.36 引用，不能命中实现入口；`bash scripts/v2lite-dsh-requirements.sh` 中 pi 变成 informational。

### 3. 删除完整 V2 平台资产
- 删除 `apps/workflowd/`、`apps/workflow-worker/`、`packages/v2-domain|v2-protocol|v2-readiness|v2-testkit`、`tsconfig.v2.json`、`docs/v2/epics/`、`docs/v2/ARCHITECTURE_RFC.md`、`docs/v2/INITIAL_EPIC_MAP.md`、`docs/v2/INITIATIVE_CHARTER.md`、`docs/v2/THIRD_PARTY_REUSE_SURVEY.md`；
- 门禁：`git grep -n "workflowd\|@pi-workflow/v2-" HEAD` 不得命中任何 KEEP 路径；完整 V2 只允许出现在 §1/§5 的历史叙述里，不得保留运行时引用。

### 4. 删除 pi 线 V2-Lite E17/E31/E40/E41 工作区与 receipts
- 删除 `.workflow/workflow-agent-c2b.32/.33/.34/.35/`；
- 删除 `docs/v2/E17_*`、`E31_*`、`E40_*`、`E41_*`；
- 保留 `.workflow/workflow-agent-c2b.36/`（c2b.38.5 明确 source authority）与全部 `DSH_*` receipts；
- 门禁：DSH 文档/代码中的 E17/E31/E40/E41 仅作为“语义来源”叙述出现，不作为可执行路径。

### 5. 安装/测试/服务三重门禁
- `bash scripts/v2lite-dsh-requirements.sh` 所有 required PASS；
- `npm install`（或锁定的 `npm ci`）+ `npm run test:dsh` 全绿（预期 26 tests，当前基线已 26/26 PASS）；
- `bash scripts/dsh-sync-profile-tools.sh && bash scripts/dsh-sync-profile-web.sh` 后 `dsh --profile web --dump-config` 通过；
- `npm run shell:build` 成功；3002/3080 可选 live smoke 按现有 service 状态执行，不做自动 kill/restart。

### 6. Receipt、close guard 与 Human 验收
- 新增 `docs/v2/V2LITE_DSH_PURE_PROJECT_RECEIPT.md`：基线/最终 HEAD、删除文件计数、测试输出、doctor 输出、sync/dump-config 证据、`git diff --stat`、未跟踪文件核对；
- 用 `git status --porcelain` 证明工作区干净；不自动 close Beads、不 merge、不 push；
- Human 在 3080 lane 中逐项确认 KEEP/DELETE manifest 与门禁证据后，再决定 close c2b.40。

## 7. 非目标

- 不修改 `apps/bead-me-up-scotty` 产品功能，也不在本次升级上游 fork；
- 不实现 c2b.39 dashboard 只读浮层；
- 不迁移/压缩 Beads 数据库；
- 不清理 `~/.dsh` 里的历史 sessions、profiles、credentials；
- 不在本分支重新实现或移植 V1 `/execute`、`/wf` 命令、E41 autopilot；
- 不对任何完整 V2 epic 做产品确认或状态变更。

## 8. 风险与回滚

| 风险 | 控制 |
|---|---|
| 误删 DSH 运行面 | 执行前生成 manifest；每批删除后跑 `npm run test:dsh` + `git grep` 门禁；KEEP 前缀表是唯一白名单 |
| 3002 依赖/构建被根 workspace 重构破坏 | shell 保留独立 `apps/bead-me-up-scotty/package.json` 与 lock；根 scripts 只薄包装，不在壳内改构建 |
| 删除历史后无法恢复 | 所有 commit 均在 `v2-lite-DSH` 上；旧内容在父提交、`wf/dsh-workflow`、autopilot、main 及其他 worktree 中可恢复 |
| 文档治理把完整 V2 批准证据删掉 | 完整 V2 bundles 的权威副本仍在 E01 worktree 和 Beads dolt 历史；本分支只删副本，不 claim 任何 governance 变更 |
| DSH profile 同步后服务起不来 | 只允许顺序执行 sync 脚本；3080 启动是 human 显式动作；失败时从旧提交恢复 `profile/` 再重跑 sync |

## 9. 验收口径

1. `git ls-files` 只包含 §4 KEEP 清单及 manifest/receipt 新增文件；`git status` clean。
2. `npm run test:dsh` 26/26 PASS；`npm run doctor` 必需项全 PASS。
3. `dsh --profile web --dump-config` PASS；`dsh --profile workflow` 经 runner 静态/动态冒烟无回退。
4. `npm run shell:build` PASS；3002 首页与 `/api/lanes/catalog` 可用。
5. 删除统计与 manifest 一致：预计删除约 459 tracked 文件（599 − 140 KEEP 前缀），保留约 168 个 3002 壳文件；最终以 subtask 1 manifest 为准。
6. 分支仍为 `v2-lite-DSH`，未 push、未 merge、未 rewrite history。
