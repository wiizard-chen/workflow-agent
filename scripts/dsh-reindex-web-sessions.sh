#!/usr/bin/env bash
# 重启 3080 DSH web 并重建 workspace 会话索引。
#
# 背景:c2b.38.3 切换 sessions-workflow 根后,历史会话已由
# dsh-migrate-session-history.mjs 迁移;本脚本在 web 进程停止的状态下
# 补回现有 workspace 的历史 sessionIds,再拉起 web。
#
# ⚠️ 必须在独立终端运行。它会停掉 3080 上的 DSH web 进程,
#    因此会关闭当前正跑在 3080 里的 DSH 会话。
#
# 用法: bash scripts/dsh-reindex-web-sessions.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${DSH_WEB_PORT:-3080}"
HOST="${DSH_WEB_HOST:-127.0.0.1}"
LOG="${TMPDIR:-/tmp}/dsh-web-${PORT}.log"
PID_FILE="${TMPDIR:-/tmp}/dsh-web-${PORT}.pid"

echo "== 1/4 停掉 3080 上的 DSH web =="
PIDS="$(lsof -t -iTCP:"${PORT}" -sTCP:LISTEN 2>/dev/null || true)"
if [[ -n "${PIDS}" ]]; then
  echo "停止 PID: ${PIDS}"
  kill ${PIDS} 2>/dev/null || true
  for _ in $(seq 1 50); do
    if ! lsof -t -iTCP:"${PORT}" -sTCP:LISTEN >/dev/null 2>&1; then break; fi
    sleep 0.1
  done
  if lsof -t -iTCP:"${PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "❌ 端口 ${PORT} 未能释放,请手动检查。" >&2
    exit 1
  fi
  echo "已停止。"
else
  echo "端口 ${PORT} 没有监听进程。"
fi

echo "== 2/4 重建 workspace 会话索引 =="
node "${ROOT}/scripts/dsh-migrate-session-history.mjs" --prepare-reindex

echo "== 3/4 重新启动 dsh web:${PORT} =="
nohup dsh web --host "${HOST}" --port "${PORT}" >"${LOG}" 2>&1 &
echo $! > "${PID_FILE}"
echo "PID: $(cat "${PID_FILE}"),LOG: ${LOG}"

for _ in $(seq 1 100); do
  if lsof -t -iTCP:"${PORT}" -sTCP:LISTEN >/dev/null 2>&1; then break; fi
  sleep 0.1
done
if ! lsof -t -iTCP:"${PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "❌ 端口 ${PORT} 启动超时。最近日志:" >&2
  tail -40 "${LOG}" >&2 || true
  exit 1
fi

echo "== 4/4 验证 =="
node - "${PORT}" <<'NODE'
const port = process.argv[2];
const payload = (method, rpcId) => ({
  type: "client-request",
  rpcId,
  method,
  payload: {},
});
const rpc = async (method, rpcId) => {
  const r = await fetch(`http://127.0.0.1:${port}/api/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload(method, rpcId)),
  });
  if (!r.ok) throw new Error(`${method} HTTP ${r.status}`);
  const body = await r.json();
  if (!body?.result?.ok) throw new Error(`${method} RPC 失败: ${JSON.stringify(body?.result)}`);
  return body.result.value;
};
for (let attempt = 0; attempt < 20; attempt++) {
  try {
    const list = await rpc("session.list", `reindex-verify-sessions-${attempt}`);
    const workspaces = await rpc("workspace.list", `reindex-verify-workspaces-${attempt}`);
    console.log(`session.list 可见 ${list.items.length} 个会话`);
    for (const w of workspaces.items) {
      console.log(`workspace ${w.title} (${w.path}): ${w.sessionIds.length} 个会话`);
    }
    process.exit(0);
  } catch (error) {
    if (attempt === 19) {
      console.error(`❌ 验证失败: ${error.message}`);
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
NODE

echo "✅ 完成。3080 已重启并完成验证。"
