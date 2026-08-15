# SPIKE-6.2:lane launcher 通路验证(apiproxy session.create RPC vs 自写插件端点)

> **Status:** PASS(2026-08-15)—— 决策:**以 apiproxy `session.create` RPC 为 lane launcher 的创建通路**;自写插件端点只允许作为薄封装,且必须内部调用 `ctx.apiProxy.sessions.create`,禁止裸调 `ctx.agents.create`。
> **Beads:** `workflow-agent-c2b.38.2`
> **Runtime tuple:** `@deepseek-ai/dsh` `0.1.0-rc.6`;测试实例 `dsh --profile web --patch <临时probe> --port 3090`(测后已停并清理测试 session)。

---

## 1. 结论

| 通路 | 判定 | 证据 |
|---|---|---|
| **A. apiproxy HTTP RPC**(`POST /api/session.create`) | ✅ 采用 | 创建成功,`cwd`/`sessionId`/`agentPreset` 全部生效;unknown preset / 相对 cwd / cwd+workspaceId 冲突都得到正确业务错误 |
| **B. 自写插件端点 + 裸 `ctx.agents.create`** | ❌ 不安全 | 实测 unknown `agentPreset:"wf-lane"` **不报错**,session 被创建、列表里标 `agentPreset:"wf-lane"`,但没有任何 preset composition 发生(绕过 resolve/mount/setup) |
| **C. 自写插件端点 + `ctx.apiProxy.sessions.create`** | ✅ 可选用 | 语义与 A 完全一致(同一实现);适合以后在 3080 进程内加 `POST /wf/launch` 做额外校验/返回链接 |

**最终建议**:`.38.3` 先用 **A**。bead-me-up-scotty 的 API route 是 Node 服务端代码,直接向 `127.0.0.1:3080` 发 A 的 JSON POST,没有浏览器 CORS 问题;若以后需要「3080 进程内统一入口、或壳不可直接触达 3080」,再落 C。

---

## 2. 通路 A:apiproxy RPC(运行时实测)

### 2.1 信封

```http
POST /api/session.create
Content-Type: application/json
```

```json
{
  "type": "client-request",
  "rpcId": "spike62-rpc-1",
  "method": "session.create",
  "payload": {
    "cwd": "/Users/wiizardchen/.wf/dsh-spike/bd-scratch",
    "sessionId": "spike62-rpc-test",
    "agentPreset": "standard"
  }
}
```

响应:

```json
{
  "type": "server-response",
  "rpcId": "spike62-rpc-1",
  "result": {
    "ok": true,
    "value": { "sessionId": "spike62-rpc-test", "agentPreset": "standard" }
  }
}
```

`session.list` 中该 session 携带:`cwd=<请求值>`、`agentPreset="standard"`、`running=false`、`blank=true`。

### 2.2 关键业务语义(实测)

| 场景 | 结果 |
|---|---|
| unknown preset(`agentPreset:"wf-lane"`,当前未安装) | `agent-preset-not-found`,details 带 `available:[standard,code,minimal,cordis,anchored-standard]` |
| 相对 `cwd` | `internal`:`session header cwd must be an absolute path` |
| 同时给 `workspaceId` + `cwd` | `bad-request`:`session.create accepts workspaceId or cwd, not both` |
| `method` 与 path 不一致 | `bad-request`:`method "nope" does not match path "session.create"` |

其他从实现确认的语义(供 `.38.3` 用):

- `sessionId` 可预分配;已存在同 id 时会走 resume/identity 检查,`cwd` 或运行 preset 不一致分别报 `session-conflict` / `agent-preset-conflict`——这正好给 launcher 提供**幂等**创建能力。
- 请求必须是 `application/json`;不声明 JSON media type 会在分发前被 415 拒绝(简单请求跨站不可盲执行)。
- `payload.workspaceId` 与 `payload.cwd` 二选一;lane 场景永远用 `cwd`。
- 创建前会 `mkdir(cwd,{recursive:true})`,因此 epic worktree 不存在时建议壳侧先检查,别让 3080 悄悄建空目录。

---

## 3. 通路 B:自写端点 + 裸 `ctx.agents.create`(反例)

临时插件注册 `POST /wf/launch`,直接调:

```js
ctx.agents.create({
  sessionId: randomUUID(),
  meta: { cwd: body.cwd, agentPreset: body.agentPreset },
})
```

实测结果:

```json
// 请求 agentPreset:"wf-lane"(不存在的 preset)
{ "ok": true, "sessionId": "88a9e9ad-...", "agentPreset": "wf-lane" }
```

`session.list` 也显示 `agentPreset:"wf-lane"`。**这是假成功**:`ctx.agents.create` 只把 `meta.agentPreset` 落 header,不执行 `agentPresets.resolve()`、`agentPresets.mount()`、`installModelSelection()` 等 apiproxy `ensureSession()/composeAgent()` 才做的装配。真正一发送消息,presenter/工具/persona 都不会按 wf-lane 组装。

**硬规则:lane launcher 永远不能裸调 `ctx.agents.create` 创建 lane 会话。**

---

## 4. 通路 C:自写端点 + `ctx.apiProxy.sessions.create`(可行)

同一测试 profile,插件改为:

```js
const name = 'spike62-launcher2';
const inject = ['webServer', 'apiProxy'];

apply(ctx) {
  ctx.webServer.register({
    kind: 'exact',
    path: '/wf/launch',
    handler: async (req, res) => {
      const reply = await ctx.apiProxy.sessions.create({
        rpcId: `wf-launch-${randomUUID()}`,
        payload: { cwd, agentPreset },
      });
      // reply.result.ok ? result.value.sessionId : result.error
    },
  });
}
```

实测:

- `agentPreset:"standard"` → `{ok:true, sessionId, agentPreset:"standard"}`
- `agentPreset:"wf-lane"` → `{ok:false, code:"agent-preset-not-found", ...}`(与 A 一致)
- 相对 cwd → `{ok:false, code:"internal", ...}`(与 A 一致)

路由注册面来自 `ctx.webServer.register`(`@deepseek-ai/dsh-host-webserver`):`{kind:"exact"|"prefix", path, handler}`;重复 path 会抛错。宿主侧插件用 `inject:["webServer"]` 即可。

---

## 5. 「返回 3080 会话链接」的事实与方案

### 5.1 前端没有现成 path deep link

读 `dsh-client-web`/`dsh-client-runtime` 源码确认:web UI 的当前 session 是 **React 状态**,不是 URL path;`SessionRuntime.list.current` 的持久化在 `localStorage["dsh.sessions.current"]`,store 初始化时**同步 rehydrate**(`attachPersistence` 先 `getItem` 再 `setState`)。因此可以通过 URL query 手工 seed selection。

### 5.2 推荐链接形态

```text
http://127.0.0.1:3080/?session=<sessionId>
```

### 5.3 已验证可行的注入点(`webServer.tapIndex`)

用一个临时 host 插件注册 index transform:

```js
ctx.webServer.tapIndex((html) => html.replace(
  '<div id="root"></div>',
  `<script>
    try {
      var sid = new URLSearchParams(window.location.search).get('session');
      if (sid) localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: sid }));
    } catch (e) {}
  </script><div id="root"></div>`
));
```

`curl http://127.0.0.1:3090/` 已确认注入的 script 位于 `/assets/index-*.js` 之前执行。结合 5.1 的同步 rehydrate,浏览器打开链接时会把 `?session=` 写入 selection,由既有 UI 打开该 session。**浏览器内点击级验证留给 `.38.4`**;若该 hack 在真实浏览器中不稳,fallback 是写一个 client plugin 调 `ctx.sessions.open(sessionId)`(需要 client 打包,不推荐首期)。

---

## 6. 给 `.38.3` 的实现决定(冻结)

1. **壳侧 lane launcher**:bead-me-up-scotty 新增 `POST /api/lanes/:projectId/:epicId/open-in-3080`:
   - 检查 `http://127.0.0.1:3080` 可连接(不可达则给用户明确错误或按后续决定 spawn)。
   - 服务端 `fetch('http://127.0.0.1:3080/api/session.create', {method:'POST', headers:{'content-type':'application/json'}, body:信封})`。
   - `payload = { cwd: <epic canonical worktree>, sessionId: 'wf-lane-<epicId>', agentPreset: 'wf-lane' }`;预分配 id 带来幂等。
   - 返回 `{url: 'http://127.0.0.1:3080/?session=' + encodeURIComponent(sessionId), sessionId}`。
2. **3080 web profile**:
   - 装 `@wiizard/dsh-workflow-tools`(按 SPIKE-6.1 §6)。
   - 安装 `wf-lane` preset(按 SPIKE-6.1 §5)。
   - 加 session persistence 明文 patch。
   - 加 §5.3 的 `?session=` index transform 插件(极小 host 插件,建议落在仓库 `packages/dsh-workflow-tools/lib/` 之外的新包 `packages/dsh-lane-web/` 或同包子导出,避免污染受控工具)。
3. **安全/审批**:`session.list` projections 显示当前全局 `permissions.currentValue` 是 `danger-full-access`(来自 `~/.dsh/settings.yaml` 的 `permission.defaultPreset`)。E2E 的「实时审批」前必须解决 policy:
   - 候选 1:把默认 preset 改为 `workspace-write`(approval `ask`),依赖既有 apiproxy `approval/requested` SSE + `approvals.respond` 客户端应答(代码面已确认存在);
   - 候选 2:保留默认 danger-full-access,在 lane session 创建后通过 settings/permission RPC 对单 session 显式设置;
   - 该项需要人拍板,因为它改变全局 DSH web 行为。
4. **禁止项**:不在壳侧解析/拼装 RPC 之外再造一套「直接 spawn headless runner 当 lane 会话」的旁路;不裸调 `ctx.agents.create`。

---

## 7. 验收对照

| `.38.2` 要求 | 结论 |
|---|---|
| 验证 apiproxy `session.create` RPC | ✅ 运行时通过;信封/响应/错误语义在 §2 |
| 验证自写 launcher 插件端点 | ✅ 运行时通过两种写法;裸 `ctx.agents.create` 反例与 `apiProxy` 正确写法在 §3/§4 |
| 形成通路选择 | ✅ A 首选,C 可选;B 禁止;冻结决定在 §6 |
| 会话链接可返回 | ✅ 前端无 path 路由,采用 `?session=` + localStorage seed + tapIndex 注入,注入已实测,浏览器点击验证归 `.38.4` |
