# 提取可复用的 production PRD split materializer

## 背景

E40 deterministic smoke 必须从 approved PRD 经过与 `split_prd_to_tasks` 相同的生产 materialization 路径创建 task/spec/dependency/split manifest，不能像 E31 smoke 一样手工 `bd create` task。当前 materialization 内联在 `registerSplitTool()` 的 execute 回调中，无法被命令测试和 runtime fixture 安全复用。

## 实现

- 从 `extensions/workflow/tools/split.ts` 提取 production split materializer 与明确依赖接口；Pi tool 只负责 current workflow 权限/参数适配和渲染结果。
- helper 继续验证 canonical PRD、PRD SHA、subtask logical id 顺序、非空 title/spec、前向 `depends_on`、existing task/manifest reuse/reject。
- helper 继续原子记录 `creating`/`complete`/`failed` split manifest，写 canonical spec 文件，经 `extensions/bd.ts` 创建 parent-child task 与 `blocks` 依赖。
- partial failure 后拒绝静默重复；complete 且身份一致时幂等 reuse。
- E40 测试/fixture 只能调用该 helper，不允许复制 materialization 或直接创建 task。
- 保持 V1 `/execute` tool output、`state.subtaskIds`、manager split flag 和现有行为兼容。

## 验收

- 单元/真实 Beads fixture 覆盖 create、dependency、complete manifest、reuse、PRD hash drift、existing task drift、partial failure。
- 源码只有一份生产 task/spec/dependency materialization 实现。
- `npm run test:v1`、typecheck 与现有 split tests 不回归。

## 范围外

- 不在本 task 实现 `/wf prepare`、pane 或 E40 Herdr smoke。
- 不改变 V1 dev/reviewer/finalize 合同。
