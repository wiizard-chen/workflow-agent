# E41.2：Build-before-Split 与 Pane `/wf split`

## 背景

正常路径要求 `/wf build <epicId>` 在 task 尚不存在时打开 exact-baseline owned pane 并进入 `planning-awaiting-split`；Pane 内 `/wf split` 生成严格候选，由 extension 独占 materialization、Beads readback、delivery prepare 与 planning worktree promotion。

## 实现范围

- 扩展 `/wf build`：正常 E41 模式一次只接受一个 epic；唯一定位 canonical workflow state/PRD，snapshot PRD SHA 和 canonical main HEAD；task/split/delivery 尚不存在时创建或幂等复用 deterministic worktree、open verified pane、持久化 `planning-awaiting-split`。
- 保留已有 E40 prepared delivery build 作为兼容/recovery 路径；不删除 `/wf prepare`。
- Build 不创建 task、不启动 role、不接受/推断 Trust。输出准确提示：在 visible pane 人工 Trust 后运行 `/wf split`。
- 新增严格 splitter contract/schema/provenance validation。Output 每项包含且仅包含 `id,title,depends_on,parallel_safe,spec`；验证 logical ID 唯一、spec 完整、boolean `parallel_safe`、仅依赖前序项、无重复/环。
- `/wf split` 仅允许 owned pane root + `planning-awaiting-split`。调用 fresh/read-only `pi-workflow.splitter`；child 不得写文件、Beads 或 Git。
- 验证完整结果后调用 production `materializeProductionSplit`。Extension 确定性写 specs、创建 task、添加精确 `blocks` edges；随后读取 children/dependencyEdges，与候选逐项对账。
- Split manifest/delivery task evidence 新增 `parallel_safe`；新的 E41 输入强制存在，legacy E40 manifest 确定性 normalize 为 false。
- 自动调用 `prepareDelivery`。为已经打开的 planning worktree 增加窄化 promotion/binding：只有 planning state、PRD/baseline、branch/path、worktree HEAD、split/task graph 全部一致才发布 delivery binding。
- 全部成功后转 `prepared-awaiting-go`。Invalid splitter 在 mutation 前失败；partial materialization/readback/binding failure 进入 typed attention，绝不自动重试或删除已创建对象。

## 验收标准

- Build-before-split 单元/真实 Git fixture 证明：无 task 时成功开 pane并写 planning state；重复同 identity 幂等；多 epic、foreign branch/path、PRD/baseline drift 拒绝。
- Trust 保持 `human-verification-required`，不被 extension 伪造。
- Invalid/provenance-drift splitter 输出产生零 spec/task/edge。
- Valid split 产生 exact specs/tasks/blocks graph、complete split、complete delivery 与 valid binding，进入 `prepared-awaiting-go`。
- Partial split/binding failure 保留 evidence 并要求 attention；不会盲目重试。
- E17/E40 pane/build/split/prepare/status tests 不回归。

## 验证

至少运行：

```bash
node --experimental-strip-types --test test/autopilot-split.test.ts
npm run test:v1
npm run test:e17-commands
npm run test:e40-static
npm run typecheck:v1
```

## 范围外

- 不在本 task 实现 `/wf go` scheduler。
- 不实现 final verification。
- 不实现并行 task。
