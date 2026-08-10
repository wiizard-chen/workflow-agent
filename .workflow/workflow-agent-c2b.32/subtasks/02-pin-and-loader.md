# Pin fork public API 并提供稳定 loader

## 背景
workflow 项目当前 `.pi/settings.json` 使用浮动 `npm:pi-subagents`，`.pi/npm` 锁定旧 0.42.1。E17 必须消费 A0 exact fork SHA。

## 实现
- 将 project package source 改为 `git:github.com/wiizard-chen/pi-subagents@<exact-sha>`。
- 删除项目 npm bundle 中重复的 pi-subagents 依赖，保留 pi-web-access。
- 增加可测试的 public API loader，仅加载 `pi-subagents/project-panes` 或 Pi git/npm 安装中的 `src/api/project-panes.ts` public module。
- 校验 `PROJECT_PANES_API_VERSION === 1`；缺失/漂移 fail closed。
- 不 import `src/inspectors`。

## 验收
- lock/settings 不包含浮动 pi-subagents。
- Pi project install/reconciliation 可加载 fork。
- unit tests覆盖成功、API version drift 与缺包失败。
