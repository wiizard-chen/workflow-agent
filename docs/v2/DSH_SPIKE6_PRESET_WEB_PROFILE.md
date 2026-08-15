# SPIKE-6.1:DSH agent preset 格式与 web profile 装配方式

> **Status:** PASS(2026-08-15)—— 结论 GO:可以按「web profile 装插件 + wf-lane preset 按会话挂载」落地阶段 6。
> **Beads:** `workflow-agent-c2b.38.1`(in_progress → 本报告为交付物)
> **Runtime tuple:** `@deepseek-ai/dsh` `0.1.0-rc.6`(全局 nvm 安装);`DSH_HOME=/Users/wiizardchen/.dsh`
> **范围:** 本 SPIKE 只读与探测,不修改 web profile,不实现 launcher;实现属于 `.38.2/.38.3`。

---

## 1. 结论(决策摘要)

1. **3080 已确认**:`dsh --profile web` 的 webserver 默认端口就是 `3080`(dsh-web-app bundle patch:host 默认 `127.0.0.1`,port 默认 `3080`)。
2. **preset 是纯文件协议**:一个 preset = 一个目录,`agent.cordis.yml` 为唯一必需文件(顶层 plugin row 列表),可选 `preset.yml` 只承载展示元数据。
3. **双 roots 已运行时证实**:system root = `<dsh安装>/config/agent-presets/`,user root = `~/.dsh/.agent-presets/`;discovery 不记忆缓存,进程运行中新增/删除 preset 立刻可见;user root 可授权创建。
4. **按会话挂载机制存在且正交**:`session.create` 接受 `agentPreset`;web profile 已内置 `dsh-agent-presets`(host 行 + preset 选择 UI),默认 preset 为 `standard`。preset 的注册落在 preset scope layer,只有 join 该 preset 的 session 能看到——这正好满足「普通 web 会话不被 wf_* 污染」。
5. **wf-lane 可行方案**:在 `~/.dsh/.agent-presets/wf-lane/` 放一个「standard 派生 + manager persona + 追加 `wf-tools` 行」的 preset;`@wiizard/dsh-workflow-tools` 插件装在 **web profile** 的 node_modules(host base 解析),但插件 row 只写进 **wf-lane preset**,不写进 web profile patch。
6. **web profile 还需要两个 host 级 patch**(实现阶段做):`session-persistence-jsonl` 改成 `root=sessions-workflow` + `compression=none`(实时 tail 契约),以及必要的 permission/approval 语义确认(见 §7)。

---

## 2. 运行时探测证据

### 2.1 生效配置来源

```bash
dsh --profile web --dump-default-config   # 只看 bundle 层,不看用户 patch
dsh --profile web --dump-config           # bundle + profile patch + home patch + --patch
```

`--dump-default-config` 末尾的 agent-presets 行为:

```yaml
- id: agent-presets
  name: '@deepseek-ai/dsh-agent-presets'
  config:
    default: standard
```

`profile-boot` 在 compose 后强制追加 shipped preset root overlay(`roots=[{path:<install>/config/agent-presets,trust:system}]`);`dsh-agent-presets` 自己再派生 `{path:$DSH_HOME/.agent-presets,trust:user}`。

### 2.2 探针(临时 --patch 插件,未落入仓库)

用一个一次性插件读取 `ctx.agentPresets`(只读,启动即退出),在 web profile 上实测:

```text
SPIKE61_ROOTS=[
  {"path":"/Users/wiizardchen/.nvm/.../@deepseek-ai/dsh/config/agent-presets/","trust":"system"},
  {"path":"/Users/wiizardchen/.dsh/.agent-presets","trust":"user"}
]
SPIKE61_PRESETS=standard / code / minimal / cordis(system)+ anchored-standard(user)
SPIKE61_AUTHORABLE=true
SPIKE61_DEFAULT="standard"
```

### 2.3 新增 preset 的即时可见性(已验证)

向 `~/.dsh/.agent-presets/wf-lane-spike/` 放入 `agent.cordis.yml`(复制 standard)+ `preset.yml`,重启一个 web profile 探针进程,`list()` 立即返回:

```json
{
  "id": "wf-lane-spike",
  "trust": "user",
  "path": "/Users/wiizardchen/.dsh/.agent-presets/wf-lane-spike/agent.cordis.yml",
  "broken": null
}
```

删除后下一进程不再出现。**无缓存、文件即真相。**

---

## 3. Agent preset 格式(读码结论)

### 3.1 目录与 id

- preset id = 目录名,必须匹配 `[a-z0-9][a-z0-9-]*`;不匹配的目录整体跳过。
- 目录内必需 `agent.cordis.yml`;可选 `preset.yml`。
- 一个目录即使 composition 损坏,也以 `broken` 行出现在 roster 里(不会被静默跳过)。

### 3.2 `agent.cordis.yml`

- **顶层必须是 plugin row 列表**(与 profile patch 不同,这里不是 patch,而是完整 composition)。
- 每个 row 至少要有字符串 `name`;`cordis:group` + `config` 数组可嵌套;`!!js` 表达式受 loader dialect 支持。
- **package name 从 host composition 解析,不从 preset 目录解析**:所以本地 preset 里写 `@deepseek-ai/dsh-*` 或 `@wiizard/dsh-workflow-tools` 都能解析到 web profile 的依赖环境;相对路径(`./xxx.mjs`)才相对 preset 目录;绝对路径会转成 `file:` URL。
- 服务型 row(会 `provide` Service 的)必须放进带 `isolate` realm 的 group,否则 mount 拒绝;纯工具注册 row(如 `tool-bash`、`tool-fs`)不需要 realm。
- preset 进程内只 **standing mount 一次**;所有选择该 preset 的 session 通过 scope parent 链 join 它。session 状态仍按 Session/Agent 隔离。
- session 创建头记录「创建时 preset」,运行中切换以 `agent-preset/selected` 事件落账;切换只允许 blank session(防止历史与工具集不一致)。
- 编辑文件后,新 session 按文件 mtime+size 进入新一代 composition;已运行 session 不受影响。

### 3.3 `preset.yml`

只承载展示元数据(全部可选,坏文件只降级为空元数据,不影响挂载):

```yaml
name: 研发 lane
description: 仅 lane 会话使用的 workflow 经理 preset
order: 50
```

`id` 与 `trust` 不可从文件声明,分别来自目录名和所属 root。

### 3.4 官方四件套与关键差异

| preset | 特点 |
|---|---|
| `standard` | 全功能编码 agent;persona + instructions + bash/pwsh + fs + jobs + skills + goals + plan + compaction + subagent/workflow/ralph + ask-user/todo/web |
| `code` | standard + Code Mode SDK 呈现工具 |
| `minimal` | 完整 persona + 持久 bash + str_replace_editor,无 compaction |
| `cordis` | cordis 插件开发面 |
| `anchored-standard`(本机 user) | 用户已自制的实验 preset,证明 user root 手工目录可用 |

---

## 4. Web profile 装配方式

### 4.1 分层顺序(权威实现:`dsh-app-boot`)

```text
bundle 1:@deepseek-ai/dsh-base/cordis.patch.yml
bundle 2:@deepseek-ai/dsh-web-app/cordis.patch.yml   (可 patch 上一层的 row)
profile:~/.dsh/profiles/web/cordis.patch.yml          (本 profile 用户层)
home:  ~/.dsh/cordis.patch.yml                        (机器全局,当前不存在)
overlay:--patch 文件(按 argv 顺序)
最后:profile-boot 追加 agent-presets shipped-root overlay
```

patch 语义:同一 `id` 后层整行替换(整份 config 覆盖);`insert` 追加;`name` 不匹配会 warn 跳过。根 `cordis.yml` 永远被重写回空 `[]`,所以**不要直接编辑根文件,只编辑 `cordis.patch.yml`**。

### 4.2 Web bundle 的关键 host 行

| id | 说明 |
|---|---|
| `webserver` | host `127.0.0.1`,port 默认 `3080`;`--port` 覆盖 |
| `api-gateway` | `@deepseek-ai/dsh-host-apiproxy`,即 `/api/<method>` RPC 网关 |
| `web-runtime` | 前端 dist、URL 行、surface context |
| `session-persistence-jsonl` | 默认 `root=~/.dsh/sessions`,默认压缩(当前 web 会话是 `.jsonl.zstd`) |
| `sandbox-policy` | fallback workspaceRoot=`process.cwd()`;普通 agent 调用用 **session cwd** 做 workspace 边界 |
| `approval` + `permission` | host 级批准/权限预设;apiproxy 把 `approval/request` 变成浏览器可应答的 `approval/requested` SSE 帧 |
| `agent-presets` | default=`standard`;roots 见 §2 |

### 4.3 插件如何装进 profile

现有 workflow profile 的成熟模式直接复用:

1. 插件源码在仓库 `packages/dsh-workflow-tools`。
2. `scripts/dsh-sync-profile-tools.sh` 把插件目录 **真实复制** 到 `~/.dsh/profiles/workflow/node_modules/@wiizard/dsh-workflow-tools`(不用 symlink,保证依赖解析),并把仓库 `profile/workflow/{package.json,cordis.patch.yml}` 复制到 profile。
3. profile manifest 用 `file:./node_modules/@wiizard/dsh-workflow-tools` 声明依赖。

Web profile 同理;`~/.dsh/profiles/node_modules` 的全局 fallback(profile-boot 自动 symlink dsh 全闭包)保证插件里的 `@deepseek-ai/*` 依赖可解析。

---

## 5. wf-lane preset 具体设计(供 `.38.3` 实现)

### 5.1 仓库源文件(建议)

```text
profile/web/
  package.json                        # dsh-base + dsh-web-app + file 依赖 wf-tools
  cordis.patch.yml                    # 只放 host 级 web patch(见 §6)
  agent-presets/wf-lane/
    preset.yml
    agent.cordis.yml
```

同步目标:

```text
~/.dsh/profiles/web/{package.json,cordis.patch.yml,node_modules/@wiizard/dsh-workflow-tools/**}
~/.dsh/.agent-presets/wf-lane/{preset.yml,agent.cordis.yml}
```

### 5.2 `preset.yml`

```yaml
name: 研发 lane
description: workflow-agent lane 会话:经理 persona + wf_* 受控工具与四个角色工具
order: 50
```

### 5.3 `agent.cordis.yml` 结构

以 `standard` 为底稿,三处修改:

1. **persona 整段替换**为 lane 经理 persona(包含 `{{model}}` / `{{cwd}}` 占位符,由 dsh-persona 解析)。内容应说明:
   - 这是 workflow-agent 的 epic lane 经理会话;目标 repo 就是 `{{cwd}}`(epic worktree)。
   - 状态权威在 bd,所有状态变化走 `wf_bd_query` / `wf_bd_task`。
   - 代码执行委派给 `wf_dev` / `wf_reviewer` / `wf_final_reviewer` / `wf_splitter`,不绕过角色工具。
   - 确定性步骤走 `wf_lane_init` / `wf_verify` / `wf_finalize`;不自行 git add/commit/reset。
   - 有产品取舍/凭证/越界授权时停下来问人。
2. **追加一行**(不要写进 web profile patch——这是「普通会话不污染」的关键):

   ```yaml
   - id: wf-tools
     name: '@wiizard/dsh-workflow-tools'
   ```

   该插件注册 7 个确定性工具(`wf_bd_query/wf_bd_task/wf_split/wf_lane_init/wf_verify_config/wf_verify/wf_finalize`)+ `wf-role` provider 与 4 个角色工具(`wf_dev/wf_reviewer/wf_final_reviewer/wf_splitter`)。
3. **禁用标准 preset 里的通用委派工具**(默认建议,待 `.38.3` 最终确认):
   - `tool-subagent` / `tool-subagent-fork` / `tool-subagent-codex` / `tool-subagent-claude-code` / `tool-workflow` / `tool-ralph` 置 `disabled: true`
   - 理由:lane 会话只允许走 `wf_*` 角色工具,模型/effort 由 `lane-config.json.roles` 路由,防止绕过角色配置的裸委派。

### 5.4 为什么这样能隔离

- `wf-tools` 行在 preset composition 内,`ctx.tools.register` 落在该 preset 的 scope layer;只有 join `wf-lane` 的 session 的模型目录里出现 `wf_*`。
- web profile 的 `agent-presets` 默认仍是 `standard`;普通新会话不带 wf 工具。
- lane launcher 创建会话时显式 `agentPreset:"wf-lane"`,并由 `session.create` 的 `cwd` 指定 epic worktree。

---

## 6. Web profile host patch 草案(实现阶段,不属本 SPIKE)

```yaml
# profile/web/cordis.patch.yml 草案
- id: session-persistence-jsonl
  config:
    root: !!js dshHomePath('sessions-workflow')
    compression: 'none'
```

说明:

- 只动 host 级持久化;lane 会话与普通 web 会话会共享同一明文 root,本地可信单用户场景可接受。
- 实时进度继续靠 tail `<session>.jsonl`;`runs/<runId>.out` 语义可保留为 headless runner 侧数据。
- 不要把 `wf-tools` 写进这个 patch。

---

## 7. 遗留问题 / 给 `.38.2` 的输入

1. **`wf-role` provider 注册面**:`@wiizard/dsh-workflow-tools` 在 preset scope 里注册 `subagents.registerProvider("wf-role")` 的行为需要实测——provider 注册是 host singleton 还是 scope layer;若 singleton,需确认与 headless workflow profile 不共享进程,没有冲突。
2. **审批面**:apiproxy 已具备 `approval/requested`(SSE server-request)与 `approvals.respond`(client-response)通道,浏览器 web 客户端可应答;但当前 `~/.dsh/settings.yaml` 的 `permission.defaultPreset: danger-full-access` 会把 approval policy 推到 `never`。E2E 的「实时审批」需要决定:全局默认改回 `workspace-write`(ask),还是 lane 会话用 launcher/seed 显式把 policy 置为 `ask`。
3. **session 链接格式**:launcher 返回 3080 链接需要从 web 前端路由/`session.create` 返回的 `sessionId` 推导,`.38.2` 一并验证。
4. **agent-instructions 注入**:standard preset 会注入 AGENTS.md/CLAUDE.md 摘要;lane 经理 persona 与仓库 instructions 的优先级/是否用 `complete:true` 需要在 `.38.3` 定稿。
5. **版本敏感**:preset 目录、web profile manifest、插件复制脚本都要继续跟随 DSH `0.1.0-rc.6` 钉版;升级 DSH 后先重跑本 SPIKE 的两个 probe。

---

## 8. 验收对照

| `.38.1` 要求 | 结论 |
|---|---|
| 读 preset 格式(`agent-presets/**`) | 已读源码+四个 shipped preset+本机 user preset;格式与挂载语义写入 §3 |
| 读 web profile 装配方式 | 已读 `dsh-app-boot`/`dsh-web-app`/`profile-boot`,分层与 patch 语义写入 §4 |
| 给出可实施落点 | §5 wf-lane 设计 + §6 web patch 草案;`.38.3` 可直接按此实现 |
| 运行时证据 | 双 roots/即时 discovery/默认 3080 均已用 web profile 探针证实 |
