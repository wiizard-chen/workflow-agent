# lane-config.json 配置说明

> **File:** `lane-config.json`（本仓库根）
> **Reader:** 3002 `apps/bead-me-up-scotty/lib/lanes.ts` 的 `/api/lanes/catalog`
> **Override:** 环境变量 `WF_LANE_CONFIG`；未设置时固定读取 `~/ghq/github.com/wiizard-chen/DSH-workflow/lane-config.json`

## 1. 这个文件管什么

`lane-config.json` 是 **项目级角色模型模板目录**，只做两件事：

1. `effortLevels`：3002 Lane 面板里 effort 下拉框的可选值；
2. `templates`：Lane 面板顶部的一键模板按钮。点按钮会把该模板的 `roles` 写入当前 epic 的运行时配置 `<epic worktree>/.workflow/dsh/<epicId>/lane.json`。

它 **不直接决定某个 epic 用什么模型**。真正的 epic 级权威是 `lane.json.roles`，由 runner 的 `role-set` / 3002 的 `roles-apply` 写入，再由 `scripts/dsh-lane.mjs` 在每次 `run` 时注入：

```text
WF_DEV_PROVIDER / WF_DEV_MODEL / WF_DEV_EFFORT
WF_REVIEWER_PROVIDER / WF_REVIEWER_MODEL / WF_REVIEWER_EFFORT
WF_FINAL_REVIEWER_PROVIDER / WF_FINAL_REVIEWER_MODEL / WF_FINAL_REVIEWER_EFFORT
WF_SPLITTER_PROVIDER / WF_SPLITTER_MODEL / WF_SPLITTER_EFFORT
```

文件是实时读取的：保存后 3002 下一次请求 `/api/lanes/catalog` 就会生效，**不需要重启 3002**。

## 2. 顶层 key

| Key | 类型 | 必需 | 说明 |
|---|---|---|---|
| `$comment` | string | 否 | 给人看的注释，程序忽略 |
| `effortLevels` | string[] | 否 | 3002 effort 下拉值；省略时 UI 使用内置默认值（见 §4） |
| `templates` | object | 否 | `templateId -> template` 模板目录；省略时 Lane 面板不显示模板按钮 |

最简合法文件：

```json
{
  "effortLevels": ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  "templates": {}
}
```

## 3. `templates` key 说明

```json
{
  "templates": {
    "<templateId>": {
      "label": "显示在按钮上的名字",
      "roles": {
        "dev": { "provider": "...", "model": "...", "effort": "..." },
        "reviewer": { "provider": "...", "model": "...", "effort": "..." },
        "final-reviewer": { "provider": "...", "model": "...", "effort": "..." },
        "splitter": { "provider": "...", "model": "...", "effort": "..." }
      }
    }
  }
}
```

### 3.1 `templateId`（对象 key）

- 任意 JSON 字符串，建议用稳定的 slug，例如 `deepseek-only`、`deepseek-glm`、`gpt56`。
- 只用于 UI 标识；当前代码不把 templateId 写入 lane.json。

### 3.2 `label`

- string，模板按钮显示名。
- 例如 `"GPT-5.6 分工(sol/terra/luna)"`。

### 3.3 `roles`

- object，固定四个角色 key：
  - `dev`：实现单个 task，可写代码，禁止 git add/commit/reset/clean/rebase 等状态变更。
  - `reviewer`：只读审查 task commit range，输出 `verdict: pass|fail`。
  - `final-reviewer`：只读最终验收，对照 PRD/verify/cumulative.diff。
  - `splitter`：只读把 PRD 拆成垂直切片候选，不写文件、不写 bd。
- 每个 role 的配置字段：

| Key | 类型 | 必需 | 说明 |
|---|---|---|---|
| `provider` | string | 是 | 必须是 `~/.dsh/settings.yaml` 中 `llm-pi-ai.providers` 的 provider id |
| `model` | string | 是 | 必须在该 provider 的 `models[].id` 列表中 |
| `effort` | string | 否 | reasoning effort；必须是 `effortLevels` 中的值，并且该模型在 settings 中实际支持（见 §5） |

省略 `effort` 时，该角色走 provider/model 的默认 reasoning effort。如果该 provider 的模型声明了 `reasoningEfforts`，应显式选择其中一个映射值；如果不支持，必须省略，否则 adapter 会确定性拒绝。

## 4. `effortLevels` 与内置白名单

`packages/dsh-workflow-tools/lib/wf-role.js` 和 `scripts/dsh-lane.mjs` 的运行时白名单固定为：

```text
off | minimal | low | medium | high | xhigh | max
```

3002 UI 默认值也是这 7 个。`lane-config.json` 的 `effortLevels` 只是 UI 层过滤/排序：

- 配置了：下拉框只显示该数组；
- 未配置或为空数组：下拉框回退到内置 7 个；
- runner 不接受白名单之外的值，因此不建议在 `effortLevels` 里写自定义字符串。

## 5. provider/model 从哪里来

3002 的 catalog 从 `~/.dsh/settings.yaml` 读取：

```yaml
llm-pi-ai:
  providers:
    opencode-go:
      displayName: OpenCode Go (Zen)
      models:
        - id: deepseek-v4-pro
        - id: deepseek-v4-flash
    codex2api:
      displayName: Codex2API (GPT-5.6)
      models:
        - id: gpt-5.6-sol
          reasoningEfforts: { high: xhigh, xhigh: xhigh, max: max }
        - id: gpt-5.6-terra
          reasoningEfforts: { high: xhigh, xhigh: xhigh, max: max }
        - id: gpt-5.6-luna
          reasoningEfforts: { high: xhigh, xhigh: xhigh, max: max }
    zai:
      displayName: Z.AI (GLM)
      models:
        - id: glm-5.2
          reasoningEfforts: { off: null, medium: medium, high: high }
```

对应关系：

| lane-config 字段 | settings.yaml 来源 |
|---|---|
| `provider` | `llm-pi-ai.providers.<id>` 的 key |
| `model` | 该 provider `models[].id` |
| `effort` | 该 model `reasoningEfforts` 的 **key**（不是 value）。例如 `glm-5.2` 可写 `"off"|"medium"|"high"`；`gpt-5.6-sol` 可写 `"high"|"xhigh"|"max"` |
| provider 下拉显示名 | 该 provider `displayName`，缺失时回退为 id |

注意：`reasoningEfforts` 的 value 是 adapter 内部映射，不要填到 lane-config 的 `effort`。opencode-go 的模型没有声明 `reasoningEfforts` 时，lane-config 对应 role 应省略 `effort`。

## 6. 当前默认模板解释

| templateId | 用途 |
|---|---|
| `deepseek-only` | dev=flash，reviewer/final-reviewer/splitter=pro；不写 effort |
| `deepseek-glm` | dev=deepseek flash；reviewer/final-reviewer=GLM `effort=medium`；splitter=deepseek pro |
| `gpt56` | dev=terra `high`；reviewer/final-reviewer=luna `xhigh`；splitter=sol `xhigh` |

## 7. 完整示例

```json
{
  "$comment": "项目级 lane 角色模板目录。provider/model 必须来自 ~/.dsh/settings.yaml 的 llm-pi-ai.providers;effort 必须是该模型 reasoningEfforts 的 key。",
  "effortLevels": ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  "templates": {
    "default": {
      "label": "DeepSeek 全角色",
      "roles": {
        "dev": { "provider": "opencode-go", "model": "deepseek-v4-flash" },
        "reviewer": { "provider": "opencode-go", "model": "deepseek-v4-pro" },
        "final-reviewer": { "provider": "opencode-go", "model": "deepseek-v4-pro" },
        "splitter": { "provider": "opencode-go", "model": "deepseek-v4-pro" }
      }
    }
  }
}
```

## 8. 生效链路与验证

1. 编辑本文件并保存。
2. 3002 调 `GET /api/lanes/catalog` 即可看到新模板/effort。
3. 打开某个 epic 的 Lane 面板，点模板按钮 → 3002 对每个 role 执行 runner `role-set`。
4. 检查运行时配置：

```bash
node scripts/dsh-lane.mjs role-list <repo> <epicId>
```

5. 手动修改单个角色：

```bash
node scripts/dsh-lane.mjs role-set <repo> <epicId> dev codex2api gpt-5.6-terra high
```

6. 下次 `run` 时 runner 把 `roles` 注入 `WF_<ROLE>_*`；`wf-role` 校验 effort 在白名单内后调用 `installModelSelection`。

## 9. 失败行为

- `lane-config.json` 缺失/JSON 损坏：3002 catalog 返回空模板和空 `effortLevels`，UI 退化为自由输入；其他 lane 功能不受影响。
- provider/model 在 settings 中不存在：模板仍显示；点击后 `role-set` 会成功写入 lane.json，但下一次 role run 会在 adapter 层失败。**因此换 settings provider/model 后要同步更新本文件。**
- effort 不在白名单：`role-set` 直接 fail，不写 lane.json。
- effort 在白名单但模型 `reasoningEfforts` 不支持：adapter 层确定性拒绝；修复方法是移除 effort 或改用受支持的值。

## 10. 相关文件

- 使用方案：[DSH_USAGE.md](./DSH_USAGE.md)
- runner CLI：`scripts/dsh-lane.mjs`
- role runtime：`packages/dsh-workflow-tools/lib/wf-role.js`
- 3002 catalog reader：`apps/bead-me-up-scotty/lib/lanes.ts`
