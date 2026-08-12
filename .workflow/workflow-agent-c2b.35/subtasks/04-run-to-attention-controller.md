# E41.4：Run-to-Attention Controller 与 Pane 人工控制命令

## 背景

需要将 prepared delivery 与 typed dev/review primitives 组合为一次显式 `/wf go`，串行运行直到完成或真正需要人判断，并提供 pause/continue/stop/status/help 与准确 Next Action。

## 实现范围

- 新增 serial `autopilot-controller.ts` 与命令 wrappers，注册 `/wf go`、`/wf pause`、`/wf continue`、`/wf stop`；更新 `/wf status`、`/wf help`、completions 与 `wf-guide`。
- `/wf go` 仅在 owned pane、`prepared-awaiting-go` 或经过安全 continue 的状态启动，写 run-to-attention ID 并进入 `running`。
- 每次 role launch 前重新读取并 reconcile autopilot state、delivery manifest/binding/hash、PRD/split hash、Beads children/blocks/ready/assignee、pane ownership/status、active run、worktree HEAD/cleanliness。不得跨 role 缓存 ready frontier。
- 固定 `maxParallelTasks=1`；按 stable delivery order 选择一个 ready `pi-workflow.dev` task，执行 dev→integration→review。同一 task reviewer pass/close 后才可下一个。
- Reviewer fail 按 E41.3 的有界规则 fresh repair；所有 unsafe drift、partial-cleanup、integration-failed、persistent provider failure、budget/repeated failure、产品/架构/安全/兼容性 ambiguity 进入 typed `awaiting-human`。
- 所有 task closed 后转入 E41.5 final stage；未完成 final evidence不得报告 completion。
- `/wf pause` 持久 cooperative request，在最近安全 role boundary 进入 awaiting-human；无 active role 时立即生效。不夸大 mid-tool 强杀能力。
- `/wf stop` 停止后续调度并保留现场；无法证明 cancellation/cleanup 时保留 blocking evidence。
- `/wf continue <decision>`：失败/歧义 attention 要求非空决策，将决策与 prior evidence 写入 Beads epic/current task comment并readback；确认没有半死 child和现场漂移后创建 fresh controller/child attempt。绝不 resume 旧 child。
- State-driven guidance 每次稳定 transition 自动显示 phase、task、reason、推荐命令、拒绝其他命令原因。Manual `/wf next`/`review` 标记为 recovery/debug。
- 不引入 daemon、timer、detached queue、workflowScript、worktree:true、hidden command injection、auto close/merge/push/release/Trust inference。

## 验收标准

- Controller tests 证明 exact serial ordering、one writer、stable task selection、每 role 前 authority reread、无 overlapping run。
- `/wf go` 只停在定义的 typed attention 或 final stage/complete。
- Pause/stop 在安全边界生效；continue 写/readback human decision并启动 fresh attempt。
- Persisted running/half-dead active run 不会被隐式恢复。
- Status/help/guide 对每 phase 输出唯一准确 Next Action；非法命令 fail closed 并提示正确命令。
- Main HEAD、pane close、merge/push/release 从不由 controller改变。

## 验证

至少运行：

```bash
node --experimental-strip-types --test test/autopilot-command.test.ts
npm run test:e17-commands
npm run test:e31-delegation
npm run test:e31-integration
npm run test:e40-static
npm run typecheck:v1
```

## 范围外

- 本 task 不完成 final reviewer 实现细节（调用 E41.5 seam）。
- 不实现 `/wf revise`。
- 不实现并行 task。
