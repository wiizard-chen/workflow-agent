# DSH-workflow c2b.38.5.8 receipt(revision runtime smoke + dashboard projection)

> **Status:** PASS(2026-08-15)—— `.38.5.8` 交付物。
> **Beads:** `workflow-agent-c2b.38.5.8`

## 1. Runtime smoke 覆盖

`test/dsh-revision-runtime-smoke.test.mjs` 在真实临时 Git + Beads 仓库中跑通:

1. 创建 epic worktree 与旧 task;
2. `revision request → quiesce → decision record → candidate → awaiting-approval`;
3. 注入 `WF_REVISION_FAIL_AFTER=2`,materialize 在创建第一个 successor 后失败;
4. 清除注入后同 plan 重跑:
   - 已创建 successor 经 `workflow.revisionMarker` 稳定识别并 reuse;
   - 剩余 successor 继续创建;
   - Beads decision child 只创建一次;
5. controller commit 只提交 `.workflow/<epic>/` portable files;
6. 状态推进到 `applied-awaiting-continue`;
7. No-Change 路径保存不可变 decision 并进入 `cancelled-awaiting-continue`;
8. Successor 路径精确绑定 baseline SHA 并进入 `successor-created`。

最终三个 transaction 状态精确为:

```text
applied-awaiting-continue
cancelled-awaiting-continue
successor-created
```

## 2. Dashboard / 3002 看板投影

shell fork `lib/lanes.ts` 的 `laneStatus` 现在额外调用 runner `revise-status`,返回:

```json
{
  "revision": {
    "active": { "requestId": "...", "state": "..." },
    "controllerState": "...",
    "nextAction": { "kind": "...", "command": "...", "summary": "..." }
  }
}
```

LanePanel 后续可以直接渲染 `controllerState/nextAction`,无需用户或 AI 手工跑 runner 查询。

## 3. 测试与版本

- revision 相关测试:26/26 通过(含 runtime smoke)。
- DSH-workflow 集成 head:当前 `wf/dsh-workflow` HEAD。
- shell fork:`laneStatus` revision 投影编译通过。

## 4. 已知边界

- 3002 LanePanel 只接收 `revision` 投影,UI 渲染按钮/状态可后续小 PR 补;
- successor epic 的 bd parent/relation 仍建议由人在 UI 中确认 lineage;
- live approval smoke 在 `.38.5.5` receipt 已覆盖。
