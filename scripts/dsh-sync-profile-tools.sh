#!/usr/bin/env bash
# 同步 DSH-workflow 引擎到 workflow profile(真实目录复制,保证插件内
# @deepseek-ai/* 依赖从 ~/.dsh/profiles/node_modules 解析):
#   1. 插件 @wiizard/dsh-workflow-tools -> profile node_modules
#   2. profile manifest(package.json + cordis.patch.yml)-> ~/.dsh/profiles/workflow/
# 用法: bash scripts/dsh-sync-profile-tools.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/packages/dsh-workflow-tools"
PROFILE="${DSH_HOME:-$HOME/.dsh}/profiles/workflow"
DEST="$PROFILE/node_modules/@wiizard/dsh-workflow-tools"

if [[ ! -d "$SRC" ]]; then
  echo "❌ 找不到插件源码:$SRC" >&2
  exit 1
fi

# 1) 插件(真实目录复制)
mkdir -p "$(dirname "$DEST")"
rm -rf "$DEST"
cp -R "$SRC" "$DEST"
echo "✅ 插件已同步:$SRC -> $DEST"

# 2) profile manifest + patch 层
mkdir -p "$PROFILE"
cp -f "$ROOT/profile/workflow/package.json" "$PROFILE/package.json"
cp -f "$ROOT/profile/workflow/cordis.patch.yml" "$PROFILE/cordis.patch.yml"
echo "✅ profile 已同步:$ROOT/profile/workflow -> $PROFILE"

# 验证插件可加载
node -e "import('$DEST/index.js').then(m=>console.log('   plugin exports:',Object.keys(m).join(', '))).catch(e=>{console.error('   LOAD FAIL:',e.message);process.exit(1)})"
