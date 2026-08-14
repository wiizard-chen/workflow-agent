# DSH Lane Runner Receipt(阶段 3 引擎侧验收)

> **Status:** PASS(2026-08-14)—— 驾驶舱后端引擎闭环:每条命令 = 驾驶舱一个按钮。DSH-workflow worktree(`wf/dsh-workflow`),workflow profile。

## 交付物

| 文件 | 内容 |
|---|---|
| `packages/dsh-workflow-tools/lib/core.js` | 确定性逻辑核心(bd_query/bd_task/split/lane_init/verify_config/verify/finalize/integrate),agent 工具与 runner 共用 |
| `packages/dsh-workflow-tools/index.js` | 7 个 model 工具的薄封装(v0.3) |
| `scripts/dsh-lane.mjs` | lane runner CLI:init/run/close/integrate/verify/finalize/status/stop |

## Runner 命令面(= 驾驶舱按钮面)

| 命令 | 语义 | 实测 |
|---|---|---|
| `init <repo> <epic> [verifyCmd]` | lane baseline 捕获 + 可选验证命令 | ✅ baseline=d56d481 |
| `run … split` | splitter 角色拆 + wf_split 物化 | ✅ 2 tasks(epic4)/1 task(epic5/6) |
| `run … execute --task --spec --verify` | claim + wf_dev 实现(不 commit) | ✅ roleResult.filesChanged 解析 |
| `integrate <task> <runId>` | allowlist 校验 + diff --check + patch 工件 + 集成 commit | ✅ commit fe29453;无变更时正确拒绝 ✅ |
| `close <task> <sha>` | claim.json + commit-range 硬门 | ✅ commits=1 |
| `verify` | 确定性验证 + verify.json/cumulative.diff | ✅ runId e92cf0eb exit 0;未关闭 task 正确拒绝 ✅ |
| `run … final-review` | final-reviewer 完整 contract → runner 确定性写 evidence 对 | ✅ verdict=pass,runId 逐字复制 |
| `finalize` | 证据校验 → 工件 commit | ✅ a726461 |
| `status` | lane/runs/bd children 总览 | ✅ |
| `stop` | SIGTERM + interrupted marker(P3 语义修正) | marker 机制已实现 |

## 本轮发现与修正

- **F6(单 writer 锁)**:run 前检查 active-run.json + pid 存活,忙则拒绝(串行单 writer 由 runner 层强制)。
- **F7(exit 0 陷阱)**:dsh 优雅 SIGTERM 退出码为 0;interrupted 判定必须靠 stop marker 而非退出码(SPIKE-0 P3 注记落地)。
- **F8(contract 解析)**:final-reviewer 偶发输出片段 JSON;runner 改"全 JSON 块扫描 + contract 形状优先"(runId+verdict+acceptanceChecks);persona 加强"整条消息只含一个 JSON"。
- **F9(quoting 纪律)**:verify 命令经多层 shell 转义易碎(测试中 `\x27` 字面量导致 SyntaxError);引擎正确 fail-closed(verify fail → final-review fail → finalize 拒绝)。壳侧传命令时应避免嵌套引号;文档已记录。

## 遗留(阶段 3 尾 → 阶段 4)

- 壳侧 HTTP API(bead-me-up-scotty 里调用本 runner 的启动/停止/状态/进度端点)。
- `stop` 的 live 实测(本 receipt 只验了 marker 机制)。
- 阶段 4:模型审计工件、DeepSeek 前缀缓存实测、live receipt(DSH 版本钉法)。
