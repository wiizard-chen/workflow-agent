# 注册 pi-workflow package 并建立 pane execution context

## 背景

E17 project pane 只启动 Pi。E31 的 `/wf next` 必须由人在该 pane 内执行，所以 Trust 后必须通过正式 Pi package autoload 获得 workflow extension、agents 和 skills，且不能和 `wfpi -e` 形成重复注册。

## 实现

- setup 幂等注册当前 project root 为 user Pi package，并更新移动后的路径。
- wfpi 验证 package provenance 后依赖 package autoload，不重复显式加载 workflow/cache。
- 新增 current epic pane identity helper：canonical top-level、`epic/<id>` branch、owned deterministic path、canonical repository root。
- 新增外置 artifact/runtime root 与 run state schema/atomic write/read。
- provenance diagnostics 覆盖 user/project package、一个 `/wf`、一个 `subagent`、pane cwd discovery。

## 验收

- 任意 target repo 通过 wfpi 启动时 `/wf` 唯一注册。
- project pane 完成 Trust 后从 user package获得 `/wf`。
- 非 owned epic worktree 调用 execution command fail closed。
- runtime state 不写入 task patch 所在 worktree。
