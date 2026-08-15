#!/usr/bin/env bash
# v2lite-dsh-requirements.sh — V2-lite-DSH 工具/环境体检脚本(只读,不安装、不改配置)。
#
# 检查 V2-lite-DSH 纯净项目(3002 壳 + DSH 引擎 + 3080 web profile)真正需要的
# 工具链与运行时状态,并给出缺失项的一键安装/同步命令。与 scripts/setup.sh 的
# 区别:setup.sh 是旧 pi-workflow 安装器(cleanup epic c2b.40 会退役它);
# 本脚本只做 doctor,不会写 ~/.zshrc、不装包、不输 API key。
#
# 用法:
#   bash scripts/v2lite-dsh-requirements.sh          # 完整检查
#   bash scripts/v2lite-dsh-requirements.sh --help
#
# 退出码:
#   0 = 所有必需项就绪(允许有 warning)
#   1 = 有缺失/不满足的必需项
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
REQUIRED_FAIL=0
WARN_COUNT=0

# ---------------------------------------------------------------------------
# 输出
# ---------------------------------------------------------------------------
if [[ -t 1 ]]; then
  C_RESET=$'\033[0m'; C_BOLD=$'\033[1m'; C_DIM=$'\033[2m'
  C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_RED=$'\033[31m'; C_CYAN=$'\033[36m'
else
  C_RESET=""; C_BOLD=""; C_DIM=""
  C_GREEN=""; C_YELLOW=""; C_RED=""; C_BLUE=""; C_CYAN=""
fi
ok()   { printf "  ${C_GREEN}✓${C_RESET} %s\n" "$*"; }
info() { printf "  ${C_CYAN}→${C_RESET} %s\n" "$*"; }
warn() { printf "  ${C_YELLOW}!${C_RESET} %s\n" "$*" >&2; WARN_COUNT=$((WARN_COUNT+1)); }
bad()  { printf "  ${C_RED}✗${C_RESET} %s\n" "$*" >&2; REQUIRED_FAIL=1; }
header() { printf "\n${C_BOLD}%s${C_RESET}\n" "$*"; }

# ---------------------------------------------------------------------------
# 命令定位:非交互 bash 的 PATH 可能没有 nvm/Homebrew 路径,补齐常见位置。
# ---------------------------------------------------------------------------
lookup() {
  local name="$1" found=""
  found="$(command -v "$name" 2>/dev/null || true)"
  [[ -n "$found" ]] && { printf '%s' "$found"; return 0; }

  local base candidate newest=""
  case "$name" in
    node)
      for candidate in "$HOME"/.nvm/versions/node/*/bin/node; do
        [[ -x "$candidate" ]] || continue
        if [[ -z "$newest" ]] || [[ "$candidate" > "$newest" ]]; then
          newest="$candidate"
        fi
      done
      [[ -n "$newest" ]] && { printf '%s' "$newest"; return 0; }
      ;;
    npm)
      local node_dir
      node_dir="$(lookup node 2>/dev/null || true)"
      [[ -n "$node_dir" ]] && node_dir="$(dirname "$node_dir")"
      [[ -x "$node_dir/npm" ]] && { printf '%s' "$node_dir/npm"; return 0; }
      ;;
  esac

  if [[ "$name" != "node" ]]; then
    local node_bin node_bin_dir
    node_bin="$(lookup node 2>/dev/null || true)"
    if [[ -n "$node_bin" ]]; then
      node_bin_dir="$(dirname "$node_bin")"
      [[ -x "$node_bin_dir/$name" ]] && { printf '%s' "$node_bin_dir/$name"; return 0; }
    fi
  fi


  for base in "$HOME/.local/bin" "$HOME/bin" /opt/homebrew/bin /usr/local/bin /opt/local/bin; do
    [[ -x "$base/$name" ]] && { printf '%s' "$base/$name"; return 0; }
  done
  return 1
}

norm_ver() {
  printf '%s' "${1:-0}" | sed 's/^[vV]//; s/-.*//; s/[^0-9.]//g'
}

# version_ge <installed> <required>:输出 1/0
version_ge() {
  local a b
  a="$(norm_ver "$1")"; b="$(norm_ver "$2")"
  [[ -n "$a" ]] || a=0
  awk -v a="$a" -v b="$b" 'BEGIN {
    na=split(a,x,"."); nb=split(b,y,"."); n=(na>nb?na:nb)
    for (i=1;i<=n;i++) { vx=x[i]+0; vy=y[i]+0; if (vx<vy) {print "0"; exit} if (vx>vy) {print "1"; exit} }
    print "1"
  }'
}

first_version() {
  grep -Eo '[0-9]+\.[0-9]+[0-9A-Za-z.+-]*' | head -1
}

get_version() {
  local p="$1"; shift
  [[ -n "$p" ]] || { printf '?'; return; }
  # npm/dsh/pi 的 shebang 通常是 /usr/bin/env node;非登录 bash 下要先
  # 把其所在 bin 目录放进 PATH,否则会得到 ENOENT 而误报为未安装。
  local cmd_dir
  cmd_dir="$(dirname "$p")"
  PATH="$cmd_dir:$PATH" "$p" "$@" 2>/dev/null | first_version
}

port_listener() {
  local port="$1"
  if [[ -x /usr/sbin/lsof ]]; then
    /usr/sbin/lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | head -1 || true
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | head -1 || true
  else
    printf ''
  fi
}

# ---------------------------------------------------------------------------
echo "${C_BOLD}V2-lite-DSH 工具/环境体检${C_RESET}"
echo "${C_DIM}  project: $ROOT${C_RESET}"
echo "${C_DIM}  dsh home: $DSH_HOME${C_RESET}"
echo "${C_DIM}  branch target: v2-lite-DSH${C_RESET}"

header "1/6 基础工具链"
GIT_BIN="$(lookup git || true)"
NODE_BIN="$(lookup node || true)"
NPM_BIN="$(lookup npm || true)"
ZSTD_BIN="$(lookup zstd || true)"
BREW_BIN="$(lookup brew || true)"
LSOF_BIN="$(lookup lsof || true)"

if [[ -n "$GIT_BIN" ]]; then
  ok "git $(get_version "$GIT_BIN" --version)"
else
  bad "git 未找到(安装: xcode-select --install 或 brew install git)"
fi

NODE_VERSION="$(get_version "$NODE_BIN" --version)"
if [[ -n "$NODE_BIN" ]]; then
  if [[ "$(version_ge "$NODE_VERSION" "20.0.0")" == 1 ]]; then
    if [[ "$(version_ge "$NODE_VERSION" "26.4.0")" == 1 ]]; then
      ok "node $NODE_VERSION(满足 >=20,且达到 3002 Next devEngines 建议 >=26.4)"
    else
      ok "node $NODE_VERSION(满足 >=20)"
      warn "node 建议升级到 >=26.4(apps/bead-me-up-scotty 的 Next devEngines 建议值;旧 V1 测试另建议 >=22.6)"
    fi
  else
    bad "node $NODE_VERSION 过低,必需 >=20.0.0(建议 >=26.4)"
  fi
else
  bad "node 未找到(建议 nvm install 24 或 brew install node@24;必需 >=20)"
fi

NPM_VERSION="$(get_version "$NPM_BIN" --version)"
if [[ -n "$NPM_BIN" ]]; then
  if [[ "$(version_ge "$NPM_VERSION" "10.0.0")" == 1 ]]; then
    if [[ "$(version_ge "$NPM_VERSION" "11.9.0")" == 1 ]]; then
      ok "npm $NPM_VERSION"
    else
      ok "npm $NPM_VERSION(满足 >=10)"
      warn "npm 建议 >=11.9(apps/bead-me-up-scotty devEngines 建议值)"
    fi
  else
    bad "npm $NPM_VERSION 过低,必需 >=10.0.0"
  fi
else
  bad "npm 未找到(随 node 安装)"
fi

if [[ -n "$ZSTD_BIN" ]]; then
  ok "zstd $(get_version "$ZSTD_BIN" --version)"
else
  bad "zstd 未找到(dsh-sync-profile-web.sh 迁移历史会话需要;brew install zstd)"
fi

if [[ "$(uname -s)" == "Darwin" && -z "$BREW_BIN" ]]; then
  warn "macOS 上未找到 Homebrew(只有需要 brew install bd/zstd 时才必需)"
elif [[ -n "$BREW_BIN" ]]; then
  ok "Homebrew 已就绪"
fi
[[ -n "$LSOF_BIN" ]] || warn "lsof 未找到(端口检查会退化为仅报告)"

header "2/6 DSH / Beads 运行时"
DSH_BIN="$(lookup dsh || true)"
BD_BIN="$(lookup bd || true)"
PI_BIN="$(lookup pi || true)"

DSH_VERSION="$(get_version "$DSH_BIN" --version)"
if [[ -n "$DSH_BIN" ]]; then
  if [[ "$DSH_VERSION" == "0.1.0-rc.6" || "$DSH_VERSION" == "0.1.0" ]]; then
    ok "dsh $DSH_VERSION(版本钉法匹配 0.1.0-rc.6)"
  else
    ok "dsh $DSH_VERSION"
    warn "DSH 版本钉法当前为 0.1.0-rc.6;若版本漂移需重跑 SPIKE-0 验收或重新 pin"
  fi
else
  bad "dsh 未找到(必需: npm install -g @deepseek-ai/dsh@0.1.0-rc.6)"
fi

BD_VERSION="$(get_version "$BD_BIN" --version)"
if [[ -n "$BD_BIN" ]]; then
  if [[ "$(version_ge "$BD_VERSION" "1.1.0")" == 1 ]]; then
    ok "bd/beads $BD_VERSION"
  else
    bad "bd $BD_VERSION 过低,必需 >=1.1.0(brew upgrade beads)"
  fi
else
  bad "bd 未找到(必需: brew install beads)"
fi

if [[ -n "$PI_BIN" ]]; then
  info "pi $(get_version "$PI_BIN" --version) 已装(旧 V1/pi 线遗留依赖;cleanup c2b.40 后 V2-lite-DSH 运行面不依赖 pi)"
else
  info "pi 未装(V2-lite-DSH 纯运行面不需要;只有跑旧 V1 测试/setup.sh 才需要)"
fi

header "3/6 DSH profile / 插件同步"
SRC_TOOLS="$ROOT/packages/dsh-workflow-tools"
SRC_LANE_WEB="$ROOT/packages/dsh-lane-web"
DEST_WORKFLOW="$DSH_HOME/profiles/workflow/node_modules/@wiizard/dsh-workflow-tools"
DEST_WEB_TOOLS="$DSH_HOME/profiles/web/node_modules/@wiizard/dsh-workflow-tools"
DEST_WEB_LANE="$DSH_HOME/profiles/web/node_modules/@wiizard/dsh-lane-web"
PRESET_DEST="$DSH_HOME/.agent-presets/wf-lane"

profile_copy_ok() {
  local src="$1" dest="$2"
  [[ -f "$dest/index.js" ]] || return 1
  diff -qr "$src" "$dest" >/dev/null 2>&1
}

for item in \
  "$SRC_TOOLS $DEST_WORKFLOW workflow profile 插件" \
  "$SRC_TOOLS $DEST_WEB_TOOLS web profile wf-tools 插件" \
  "$SRC_LANE_WEB $DEST_WEB_LANE web profile lane-web 插件"
do
  read -r src dest label <<< "$item"
  if [[ -d "$src" ]]; then
    if profile_copy_ok "$src" "$dest"; then
      ok "$label 已同步($dest)"
    else
      bad "$label 未同步或已漂移(缺少: $dest)"
      info "修复: bash scripts/dsh-sync-profile-tools.sh && bash scripts/dsh-sync-profile-web.sh"
    fi
  else
    bad "$label 源码缺失: $src"
  fi
done

if [[ -f "$PRESET_DEST/preset.yml" ]]; then
  if diff -qr "$ROOT/profile/web/agent-presets/wf-lane" "$PRESET_DEST" >/dev/null 2>&1; then
    ok "wf-lane agent preset 已同步($PRESET_DEST)"
  else
    bad "wf-lane agent preset 已漂移"
    info "修复: bash scripts/dsh-sync-profile-web.sh"
  fi
else
  bad "wf-lane agent preset 未同步(缺少: $PRESET_DEST)"
  info "修复: bash scripts/dsh-sync-profile-web.sh"
fi

if [[ -f "$DSH_HOME/settings.yaml" ]]; then
  ok "~/.dsh/settings.yaml 存在"
  if grep -q "llm-pi-ai" "$DSH_HOME/settings.yaml" 2>/dev/null; then
    ok "settings.yaml 包含 llm-pi-ai provider 配置"
  else
    warn "settings.yaml 未发现 llm-pi-ai 段(lane-config.json 的 provider 路由需要它)"
  fi
else
  bad "~/.dsh/settings.yaml 不存在(dsh 模型/provider 配置)"
fi

if [[ -f "$DSH_HOME/.credentials.yaml" ]]; then
  cred_perm="$(ls -l "$DSH_HOME/.credentials.yaml" 2>/dev/null | awk '{print $1}')"
  if [[ "$cred_perm" == "-rw-------" || "$cred_perm" == "-r--------" ]]; then
    ok "~/.dsh/.credentials.yaml 存在且仅 owner 可读写"
  else
    warn "~/.dsh/.credentials.yaml 权限偏宽(当前 ${cred_perm:-?},建议 chmod 600)"
  fi
else
  bad "~/.dsh/.credentials.yaml 不存在(模型凭证)"
fi

header "4/6 项目结构与依赖安装"
APP="$ROOT/apps/bead-me-up-scotty"
[[ -f "$ROOT/package.json" ]] && ok "monorepo package.json 存在" || bad "monorepo package.json 缺失"
[[ -f "$APP/package.json" ]] && ok "3002 壳源码已包含: apps/bead-me-up-scotty" || bad "3002 壳源码缺失: apps/bead-me-up-scotty"
[[ -f "$ROOT/packages/dsh-workflow-tools/index.js" ]] && ok "DSH controlled-tools 插件源码存在" || bad "packages/dsh-workflow-tools 缺失"
[[ -f "$ROOT/packages/dsh-lane-web/index.js" ]] && ok "DSH lane-web deep-link 插件源码存在" || bad "packages/dsh-lane-web 缺失"
[[ -f "$ROOT/scripts/dsh-lane.mjs" ]] && ok "DSH lane runner 存在" || bad "scripts/dsh-lane.mjs 缺失"
[[ -f "$ROOT/lane-config.json" ]] && ok "lane-config.json 存在" || bad "lane-config.json 缺失"

if [[ -d "$APP/node_modules/next" ]]; then
  ok "3002 依赖已安装(apps/bead-me-up-scotty/node_modules)"
else
  bad "3002 依赖未安装(缺少 apps/bead-me-up-scotty/node_modules/next)"
  info "修复: cd apps/bead-me-up-scotty && npm install"
fi

if [[ -d "$ROOT/node_modules" ]]; then
  info "仓库根 node_modules 存在(旧 V1/V2 测试使用;cleanup c2b.40 后可移除根依赖)"
else
  info "仓库根 node_modules 未安装(V2-lite-DSH 纯运行面不依赖它)"
fi

header "5/6 服务端口(3002 壳 / 3080 DSH web)"
PORT3002_PID="$(port_listener 3002)"
PORT3080_PID="$(port_listener 3080)"
if [[ -n "$PORT3002_PID" ]]; then
  ok "3002 shell fork 正在监听(PID $PORT3002_PID)"
else
  warn "3002 未监听"
  info "启动: cd apps/bead-me-up-scotty && PORT=3002 npm run dev"
fi
if [[ -n "$PORT3080_PID" ]]; then
  ok "3080 DSH web 正在监听(PID $PORT3080_PID)"
else
  warn "3080 未监听"
  info "启动(重建会话索引): bash scripts/dsh-reindex-web-sessions.sh"
fi

header "6/6 Git 分支与工作区"
BRANCH="$(git -C "$ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
HEAD_SHA="$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || true)"
if [[ "$BRANCH" == "v2-lite-DSH" ]]; then
  ok "分支 = v2-lite-DSH @ $HEAD_SHA"
else
  bad "当前分支是 ${BRANCH:-?},目标分支应为 v2-lite-DSH"
fi
DIRTY="$(git -C "$ROOT" status --porcelain 2>/dev/null | head -20 || true)"
if [[ -z "$DIRTY" ]]; then
  ok "工作区干净"
else
  warn "工作区有未提交变更(前 20 行):"
  printf '%s\n' "$DIRTY" | sed 's/^/      /' >&2
fi

# ---------------------------------------------------------------------------
echo ""
echo "${C_BOLD}结论${C_RESET}"
if [[ $REQUIRED_FAIL == 0 ]]; then
  echo "  ${C_GREEN}✓ 必需项全部就绪${C_RESET}${C_DIM}($WARN_COUNT 个 warning)${C_RESET}"
  echo "  ${C_DIM}纯 V2-lite-DSH 使用提示:${C_RESET}"
  echo "  ${C_DIM}  3002: cd apps/bead-me-up-scotty && PORT=3002 npm run dev${C_RESET}"
  echo "  ${C_DIM}  3080: bash scripts/dsh-reindex-web-sessions.sh(首次切 sessions-workflow 用)${C_RESET}"
  exit 0
else
  echo "  ${C_RED}✗ 存在缺失/不满足的必需项,请按上方提示修复后重跑${C_RESET}($WARN_COUNT 个 warning)"
  exit 1
fi
