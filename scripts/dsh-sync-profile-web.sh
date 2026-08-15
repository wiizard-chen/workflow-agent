#!/usr/bin/env bash
# 同步 DSH-workflow 阶段6 web profile(3080 工作台):
#   1. 插件 @wiizard/dsh-workflow-tools -> web profile node_modules
#   2. 插件 @wiizard/dsh-lane-web(deep-link index transform)-> web profile node_modules
#   3. profile manifest(package.json + cordis.patch.yml)-> ~/.dsh/profiles/web/
#   4. wf-lane preset -> ~/.dsh/.agent-presets/wf-lane/
# 用法: bash scripts/dsh-sync-profile-web.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
PROFILE="$HOME_DIR/profiles/web"
PRESET_DEST="$HOME_DIR/.agent-presets/wf-lane"

# 1) wf tools 插件(真实目录复制)
SRC_TOOLS="$ROOT/packages/dsh-workflow-tools"
DEST_TOOLS="$PROFILE/node_modules/@wiizard/dsh-workflow-tools"
mkdir -p "$(dirname "$DEST_TOOLS")"
rm -rf "$DEST_TOOLS"
cp -R "$SRC_TOOLS" "$DEST_TOOLS"
echo "✅ wf-tools 已同步:$SRC_TOOLS -> $DEST_TOOLS"

# 2) lane-web deep-link 插件(真实目录复制)
SRC_WEB="$ROOT/packages/dsh-lane-web"
DEST_WEB="$PROFILE/node_modules/@wiizard/dsh-lane-web"
mkdir -p "$(dirname "$DEST_WEB")"
rm -rf "$DEST_WEB"
cp -R "$SRC_WEB" "$DEST_WEB"
echo "✅ lane-web 已同步:$SRC_WEB -> $DEST_WEB"

# 2.5) 切换 session root 前先迁移历史会话(幂等;旧 zstd 不删除)。
# sessions-workflow 与旧 sessions 根重复 id 时保留新根版本。
if ! command -v zstd >/dev/null 2>&1; then
  echo "❌ 需要 zstd 命令来解压旧 DSH 会话,请先安装 zstd。" >&2
  exit 1
fi
node "$ROOT/scripts/dsh-migrate-session-history.mjs" --execute

# 3) web profile manifest + patch 层
mkdir -p "$PROFILE"
cp -f "$ROOT/profile/web/package.json" "$PROFILE/package.json"
cp -f "$ROOT/profile/web/cordis.patch.yml" "$PROFILE/cordis.patch.yml"
echo "✅ web profile 已同步:$ROOT/profile/web -> $PROFILE"

# 4) wf-lane preset
mkdir -p "$PRESET_DEST"
rm -rf "$PRESET_DEST"
cp -R "$ROOT/profile/web/agent-presets/wf-lane/." "$PRESET_DEST/"
chmod -R u+w "$PRESET_DEST"
echo "✅ wf-lane preset 已同步:$ROOT/profile/web/agent-presets/wf-lane -> $PRESET_DEST"

# 验证插件可加载(package rows 由 profile boot 从 host base 解析)
node -e "import('$DEST_TOOLS/index.js').then(m=>console.log('   wf-tools exports:',Object.keys(m).join(', '))).catch(e=>{console.error('   LOAD FAIL:',e.message);process.exit(1)})"
node -e "import('$DEST_WEB/index.js').then(m=>console.log('   lane-web exports:',Object.keys(m).join(', '))).catch(e=>{console.error('   LOAD FAIL:',e.message);process.exit(1)})"

# 让 profile-boot 修补 ~/.dsh/profiles/node_modules 的全局 fallback,并验证
# web profile 与 wf-lane preset 都出现在有效配置里。
dsh --profile web --dump-config >/dev/null
echo "✅ web profile dump-config 通过"
echo "⚠️ 如果 3080 web 正在运行且这是首次切换 sessions-workflow,请稍后离线执行:"
echo "   bash scripts/dsh-reindex-web-sessions.sh"
