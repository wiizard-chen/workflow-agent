#!/usr/bin/env bash
# setup.sh — pi-workflow 一键安装。
#
# 装齐这套流程需要的所有东西:
#   1. pi       (npm 全局,@earendil-works/pi-coding-agent)
#   2. pi-subagents (dev/reviewer subagent 插件,pi install)
#   3. beads/bd (brew)
#   4. DEEPSEEK_API_KEY / GLM5_2_API_KEY 写入 ~/.zshrc(交互输入,已存在则跳过)
#   5. 调 install-skills.mjs 把本项目 skill 装到全局
#
# 幂等:已装的跳过,已配的 key 跳过,可反复跑。
# 安全:API key 用 read -s 输入(不回显),绝不打印到终端/日志/命令历史。
#
# 用法:
#   bash scripts/setup.sh           # 全流程
#   bash scripts/setup.sh --no-tools   # 跳过工具安装,只配 key + skill
#   bash scripts/setup.sh --no-keys    # 跳过 key 配置
#   bash scripts/setup.sh --no-skills  # 跳过 skill 安装
#   bash scripts/setup.sh --check      # 只检查现状,不改任何东西

set -euo pipefail

# ---------------------------------------------------------------------------
# 颜色与输出
# ---------------------------------------------------------------------------
if [[ -t 1 ]]; then
  C_RESET=$'\033[0m'; C_BOLD=$'\033[1m'; C_DIM=$'\033[2m'
  C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_RED=$'\033[31m'
  C_BLUE=$'\033[34m'; C_CYAN=$'\033[36m'
else
  C_RESET=""; C_BOLD=""; C_DIM=""
  C_GREEN=""; C_YELLOW=""; C_RED=""; C_BLUE=""; C_CYAN=""
fi

say()   { printf "  ${C_GREEN}✓${C_RESET} %s\n" "$*"; }
skip()  { printf "  ${C_YELLOW}○${C_RESET} %s ${C_DIM}(已就绪,跳过)${C_RESET}\n" "$*"; }
info()  { printf "  ${C_CYAN}→${C_RESET} %s\n" "$*"; }
warn()  { printf "  ${C_YELLOW}!${C_RESET} %s\n" "$*" >&2; }
die()   { printf "  ${C_RED}✗ %s${C_RESET}\n" "$*" >&2; exit 1; }
header(){ printf "\n${C_BOLD}${C_BLUE}══ %s ══${C_RESET}\n" "$*"; }

# ---------------------------------------------------------------------------
# 参数
# ---------------------------------------------------------------------------
DO_TOOLS=1; DO_KEYS=1; DO_SKILLS=1; CHECK_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --no-tools)  DO_TOOLS=0 ;;
    --no-keys)   DO_KEYS=0 ;;
    --no-skills) DO_SKILLS=0 ;;
    --check)     CHECK_ONLY=1; DO_TOOLS=0; DO_KEYS=0; DO_SKILLS=0 ;;
    -h|--help)
      sed -n '2,20p' "$0"; exit 0 ;;
    *) die "未知参数: $arg(用 --help 看用法)" ;;
  esac
done

# 项目根(脚本在 scripts/ 下)
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ZSHRC="${ZSHRC:-$HOME/.zshrc}"
PI_SUBAGENTS_PIN="393d57022f6a6f3587acd2c609ceb360ea039712"
PI_SUBAGENTS_SOURCE="git:github.com/wiizard-chen/pi-subagents@${PI_SUBAGENTS_PIN}"
PI_AGENT_HOME="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
PI_SUBAGENTS_ROOT="$PI_AGENT_HOME/git/github.com/wiizard-chen/pi-subagents"

printf "${C_BOLD}${C_BLUE}pi-workflow 一键安装${C_RESET}\n"
printf "${C_DIM}  project: %s${C_RESET}\n" "$PROJECT_ROOT"
printf "${C_DIM}  zshrc:  %s${C_RESET}\n" "$ZSHRC"
if [[ $CHECK_ONLY == 1 ]]; then
  printf "${C_YELLOW}  ⚠ CHECK 模式:只检查,不改任何东西${C_RESET}\n"
fi

# ---------------------------------------------------------------------------
# 工具检测/安装
# ---------------------------------------------------------------------------
have() { command -v "$1" >/dev/null 2>&1; }

install_tools() {
  header "第 1 步:安装工具(pi / beads)"

  # --- pi (npm 全局)---
  if have pi; then
    skip "pi 已装 $(pi --version 2>/dev/null || echo '?')"
  else
    info "装 pi(pi coding-agent)"
    have npm || die "装 pi 需要 npm。请先装 Node.js(brew install node)。"
    npm install -g @earendil-works/pi-coding-agent || die "npm install pi 失败"
    say "pi 装好 $(pi --version 2>/dev/null || echo '')"
  fi

  # --- pi-subagents (exact A2 fork pin; subagent + public pane API)---
  # npm and Git package identities differ, so remove a stale floating npm
  # source before installing the exact Git checkout. Otherwise both extensions
  # may register competing `subagent` tools.
  if [[ -f "$PI_AGENT_HOME/settings.json" ]] && grep -q 'npm:pi-subagents' "$PI_AGENT_HOME/settings.json"; then
    info "移除浮动 npm:pi-subagents"
    pi remove npm:pi-subagents --approve || die "移除旧 pi-subagents 失败"
  fi
  local installed_head=""
  [[ -d "$PI_SUBAGENTS_ROOT" ]] && installed_head="$(git -C "$PI_SUBAGENTS_ROOT" rev-parse HEAD 2>/dev/null || true)"
  if [[ "$installed_head" == "$PI_SUBAGENTS_PIN" ]]; then
    skip "pi-subagents exact pin ${PI_SUBAGENTS_PIN:0:12} 已装"
  else
    info "装 pi-subagents exact fork pin ${PI_SUBAGENTS_PIN:0:12}"
    pi install "$PI_SUBAGENTS_SOURCE" --approve || die "pi install exact pi-subagents 失败"
    installed_head="$(git -C "$PI_SUBAGENTS_ROOT" rev-parse HEAD 2>/dev/null || true)"
    [[ "$installed_head" == "$PI_SUBAGENTS_PIN" ]] || die "pi-subagents checkout 漂移:期望 $PI_SUBAGENTS_PIN,实际 ${installed_head:-missing}"
    say "pi-subagents exact pin 装好"
  fi

  # Materialize the repository-local package declared by .pi/settings.json too.
  # wfpi intentionally refuses to start while a configured checkout is missing
  # because Pi could reconcile it concurrently with another explicit clone.
  local project_subagents_root="$PROJECT_ROOT/.pi/git/github.com/wiizard-chen/pi-subagents"
  local project_head=""
  [[ -d "$project_subagents_root" ]] && project_head="$(git -C "$project_subagents_root" rev-parse HEAD 2>/dev/null || true)"
  if [[ "$project_head" == "$PI_SUBAGENTS_PIN" ]]; then
    skip "project-local pi-subagents exact pin ${PI_SUBAGENTS_PIN:0:12} 已装"
  else
    info "装 project-local pi-subagents exact fork pin ${PI_SUBAGENTS_PIN:0:12}"
    (cd "$PROJECT_ROOT" && pi install "$PI_SUBAGENTS_SOURCE" -l --approve) || die "project-local pi install exact pi-subagents 失败"
    project_head="$(git -C "$project_subagents_root" rev-parse HEAD 2>/dev/null || true)"
    [[ "$project_head" == "$PI_SUBAGENTS_PIN" ]] || die "project-local pi-subagents checkout 漂移:期望 $PI_SUBAGENTS_PIN,实际 ${project_head:-missing}"
    say "project-local pi-subagents exact pin 装好"
  fi

  # --- pi-workflow itself (user package; required inside project panes) ---
  # Remove every existing pi-workflow registration (including duplicate paths
  # to this root), then install exactly one current source. Local path entries
  # are identified from package.json; obvious npm/git identities are removed
  # fail-closed too.
  local stale_workflow_source=""
  while IFS= read -r stale_workflow_source; do
    [[ -n "$stale_workflow_source" ]] || continue
    info "移除旧/重复 pi-workflow package:$stale_workflow_source"
    pi remove "$stale_workflow_source" --approve || die "移除旧 pi-workflow package 失败"
  done < <(PI_AGENT_HOME="$PI_AGENT_HOME" node <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const agentHome = process.env.PI_AGENT_HOME;
let settings;
try { settings = JSON.parse(fs.readFileSync(path.join(agentHome, "settings.json"), "utf8")); }
catch { process.exit(0); }
for (const entry of Array.isArray(settings.packages) ? settings.packages : []) {
  const source = typeof entry === "string" ? entry : entry && typeof entry === "object" && typeof entry.source === "string" ? entry.source : undefined;
  if (!source) continue;
  const scheme = source.match(/^[a-z][a-z0-9+.-]*:/i)?.[0].toLowerCase();
  const remote = (!!scheme && scheme !== "file:") || /^[^/@\s]+@[^:\s]+:/.test(source);
  if (remote) {
    if (/workflow-agent|pi-workflow/.test(source)) console.log(source);
    continue;
  }
  try {
    const candidate = source.startsWith("file:") ? fileURLToPath(source) : path.resolve(agentHome, source);
    const root = fs.realpathSync(candidate);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    if (manifest.name === "pi-workflow") console.log(source);
  } catch {}
}
NODE
)
  info "注册唯一 pi-workflow user package:$PROJECT_ROOT"
  pi install "$PROJECT_ROOT" --approve || die "pi install pi-workflow 失败"
  local workflow_registered=""
  workflow_registered="$(PI_AGENT_HOME="$PI_AGENT_HOME" EXPECTED_WORKFLOW_ROOT="$PROJECT_ROOT" node <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const agentHome = process.env.PI_AGENT_HOME;
const expected = fs.realpathSync(process.env.EXPECTED_WORKFLOW_ROOT);
let settings;
try { settings = JSON.parse(fs.readFileSync(path.join(agentHome, "settings.json"), "utf8")); }
catch { process.exit(0); }
const matches = [];
let forbidden = false;
for (const entry of Array.isArray(settings.packages) ? settings.packages : []) {
  const objectForm = !!entry && typeof entry === "object" && !Array.isArray(entry);
  const source = typeof entry === "string" ? entry : objectForm && typeof entry.source === "string" ? entry.source : undefined;
  if (!source) continue;
  const scheme = source.match(/^[a-z][a-z0-9+.-]*:/i)?.[0].toLowerCase();
  const remote = (!!scheme && scheme !== "file:") || /^[^/@\s]+@[^:\s]+:/.test(source);
  if (remote) {
    if (/workflow-agent|pi-workflow/.test(source)) forbidden = true;
    continue;
  }
  try {
    const candidate = source.startsWith("file:") ? fileURLToPath(source) : path.resolve(agentHome, source);
    const root = fs.realpathSync(candidate);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    if (manifest.name === "pi-workflow") {
      if (objectForm) forbidden = true;
      else matches.push(root);
    }
  } catch {}
}
if (!forbidden && matches.length === 1 && matches[0] === expected) process.stdout.write(matches[0]);
NODE
)"
  [[ "$workflow_registered" == "$PROJECT_ROOT" ]] || die "pi-workflow user package provenance/去重验证失败"
  say "pi-workflow user package 已唯一注册(project pane Trust 后自动加载 /wf)"

  # --- beads/bd (brew)---
  if have bd; then
    skip "bd 已装 $(bd --version 2>/dev/null || echo '?')"
  else
    info "装 beads(bd)"
    have brew || die "装 beads 需要 Homebrew。请先装 brew(https://brew.sh)。"
    brew install beads || die "brew install beads 失败"
    say "bd 装好"
  fi
}

# ---------------------------------------------------------------------------
# API key 配置
# ---------------------------------------------------------------------------
# 判断 zshrc 是否已有某 key 的 export 行(精确匹配,避免误判注释行)
has_key_in_zshrc() {
  local key="$1"
  [[ -f "$ZSHRC" ]] && grep -qE "^[[:space:]]*export[[:space:]]+${key}=" "$ZSHRC"
}

# 交互读取一个 key(不回显)。$1=变量名 $2=提示。读到非空值则赋给 $1。
# 若用户直接回车,返回空(=跳过这个 key)。
prompt_key() {
  local varname="$1" prompt="$2"
  local val
  # read -s:不回显;-r:不处理反斜杠
  printf "  ${C_CYAN}?${C_RESET} %s ${C_DIM}(输入不可见,回车跳过)${C_RESET}: " "$prompt"
  read -rs val
  printf "\n"
  printf -v "$varname" '%s' "$val"
}

configure_keys() {
  header "第 2 步:配置 API key(写入 $ZSHRC)"

  local need_deepseek=1 need_glm=1
  if has_key_in_zshrc "DEEPSEEK_API_KEY"; then
    skip "DEEPSEEK_API_KEY 已在 zshrc"
    need_deepseek=0
  fi
  if has_key_in_zshrc "GLM5_2_API_KEY"; then
    skip "GLM5_2_API_KEY 已在 zshrc"
    need_glm=0
  fi

  if [[ $need_deepseek == 0 && $need_glm == 0 ]]; then
    say "两个 key 都已配置,无需操作"
    return
  fi

  if [[ $CHECK_ONLY == 1 ]]; then
    warn "CHECK 模式:检测到缺 key 但不交互输入。退出。"
    return
  fi

  echo ""
  echo "  ${C_DIM}需要从对应平台获取 key:${C_RESET}"
  echo "  ${C_DIM}  DEEPSEEK_API_KEY  ← https://platform.deepseek.com/${C_RESET}"
  echo "  ${C_DIM}  GLM5_2_API_KEY    ← https://open.bigmodel.cn/(智谱 GLM)${C_RESET}"
  echo ""

  local deepseek_key="" glm_key=""
  if [[ $need_deepseek == 1 ]]; then
    prompt_key deepseek_key "DEEPSEEK_API_KEY"
  fi
  if [[ $need_glm == 1 ]]; then
    prompt_key glm_key "GLM5_2_API_KEY"
  fi

  # 只在至少有一个非空 key 时才追加
  if [[ -z "$deepseek_key" && -z "$glm_key" ]]; then
    warn "两个 key 都没输入,跳过。之后可手动加到 $ZSHRC"
    return
  fi

  info "追加到 $ZSHRC"
  {
    echo ""
    echo "# pi-workflow API keys(由 scripts/setup.sh 添加 $(date +%Y-%m-%d))"
    [[ -n "$deepseek_key" ]] && echo "export DEEPSEEK_API_KEY='$deepseek_key'"
    [[ -n "$glm_key" ]]      && echo "export GLM5_2_API_KEY='$glm_key'"
  } >> "$ZSHRC"
  say "key 已写入(zshrc 末尾)"

  # 提示重载
  echo ""
  echo "  ${C_DIM}key 已写入但要新开终端(或 source ~/.zshrc)才生效。${C_RESET}"
}

# ---------------------------------------------------------------------------
# skill 安装
# ---------------------------------------------------------------------------
install_skills() {
  header "第 3 步:安装 skill 到全局 pi skill 根"
  if [[ ! -f "$PROJECT_ROOT/scripts/install-skills.mjs" ]]; then
    warn "找不到 scripts/install-skills.mjs,跳过 skill 安装"
    return
  fi
  have node || { warn "没有 node,跳过 skill 安装"; return; }
  info "运行 install-skills.mjs(symlink 模式)"
  (cd "$PROJECT_ROOT" && node scripts/install-skills.mjs) || warn "skill 安装有报错(见上)"
}

# 第 4 步:安装 wfpi 命令到 ~/.zshrc(任意目录一键启动 pi + workflow 扩展)
install_wfpi() {
  header "第 4 步:安装 wfpi 命令(~/.zshrc)"
  local zshrc="${HOME}/.zshrc"
  local marker="# --- workflow-agent:wfpi 命令"
  if grep -qF "$marker" "$zshrc" 2>/dev/null; then
    local current_home=""
    current_home="$(awk 'seen && /^export WF_AGENT_HOME=/{gsub(/^export WF_AGENT_HOME=|\"/, ""); print; exit} index($0, "# --- workflow-agent:wfpi 命令") {seen=1}' "$zshrc")"
    if [[ "$current_home" == "$PROJECT_ROOT" ]]; then
      skip "wfpi 已指向当前 project"
      return
    fi
    info "更新既有 wfpi managed block:${current_home:-unknown} → $PROJECT_ROOT"
    WF_SETUP_ZSHRC="$zshrc" WF_SETUP_PROJECT_ROOT="$PROJECT_ROOT" node <<'EOF'
const fs = require("node:fs");
const file = process.env.WF_SETUP_ZSHRC;
const project = process.env.WF_SETUP_PROJECT_ROOT;
const marker = "# --- workflow-agent:wfpi 命令";
const text = fs.readFileSync(file, "utf8");
const start = text.indexOf(marker);
if (start < 0) throw new Error("wfpi marker disappeared during setup");
const functionStart = text.indexOf("wfpi()", start);
if (functionStart < 0) throw new Error("existing wfpi managed block is malformed");
const lineEnd = text.indexOf("\n", functionStart);
const end = lineEnd < 0 ? text.length : lineEnd + 1;
const block = `${marker}(任意目录一键启动 pi + workflow 扩展) ---\nexport WF_AGENT_HOME=${JSON.stringify(project)}\nwfpi() { "$WF_AGENT_HOME/scripts/wfpi" "$@"; }\n`;
fs.writeFileSync(file, text.slice(0, start) + block + text.slice(end));
EOF
    say "wfpi 已更新到当前 project(source ~/.zshrc 或重开终端生效)"
    return
  fi
  info "写入 wfpi 到 ~/.zshrc"
  cat >> "$zshrc" << EOF

$marker(任意目录一键启动 pi + workflow 扩展) ---
export WF_AGENT_HOME="$PROJECT_ROOT"
wfpi() { "\$WF_AGENT_HOME/scripts/wfpi" "\$@"; }
EOF
  say "wfpi 已写入 ~/.zshrc(source ~/.zshrc 或重开终端生效)"
}

# ---------------------------------------------------------------------------
# 执行
# ---------------------------------------------------------------------------
[[ $DO_TOOLS  == 1 ]] && install_tools  || header "第 1 步:安装工具(--no-tools 跳过)"
[[ $DO_TOOLS  == 0 ]] && echo "  ${C_DIM}已跳过${C_RESET}"

[[ $DO_KEYS   == 1 ]] && configure_keys || header "第 2 步:配置 key(--no-keys 跳过)"
[[ $DO_KEYS   == 0 ]] && echo "  ${C_DIM}已跳过${C_RESET}"

[[ $DO_SKILLS == 1 ]] && install_skills || header "第 3 步:安装 skill(--no-skills 跳过)"
[[ $DO_SKILLS == 0 ]] && echo "  ${C_DIM}已跳过${C_RESET}"

[[ $DO_TOOLS == 1 ]] && install_wfpi

# ---------------------------------------------------------------------------
# 收尾:验证
# ---------------------------------------------------------------------------
header "验证"
printf "  %-18s" "pi";      have pi      && printf "${C_GREEN}✓ %s${C_RESET}\n" "$(pi --version 2>/dev/null)"      || printf "${C_YELLOW}✗ 未装${C_RESET}\n"
printf "  %-18s" "pi-subagents";
installed_pi_subagents_head=""
[[ -d "$PI_SUBAGENTS_ROOT" ]] && installed_pi_subagents_head="$(git -C "$PI_SUBAGENTS_ROOT" rev-parse HEAD 2>/dev/null || true)"
if [[ "$installed_pi_subagents_head" == "$PI_SUBAGENTS_PIN" ]]; then
  printf "${C_GREEN}✓ exact %s${C_RESET}\n" "${PI_SUBAGENTS_PIN:0:12}"
else
  printf "${C_YELLOW}✗ 期望 exact %s,实际 %s${C_RESET}\n" "${PI_SUBAGENTS_PIN:0:12}" "${installed_pi_subagents_head:-未安装}"
fi
printf "  %-18s" "bd";       have bd       && printf "${C_GREEN}✓ %s${C_RESET}\n" "$(bd --version 2>/dev/null)"       || printf "${C_YELLOW}✗ 未装${C_RESET}\n"

printf "  %-18s" "DEEPSEEK_API_KEY"
if has_key_in_zshrc "DEEPSEEK_API_KEY"; then printf "${C_GREEN}✓ 已在 zshrc${C_RESET}\n"
else printf "${C_YELLOW}✗ 未配${C_RESET}\n"; fi
printf "  %-18s" "GLM5_2_API_KEY"
if has_key_in_zshrc "GLM5_2_API_KEY"; then printf "${C_GREEN}✓ 已在 zshrc${C_RESET}\n"
else printf "${C_YELLOW}✗ 未配${C_RESET}\n"; fi

echo ""
echo "  ${C_BOLD}完成。${C_RESET}新开终端(或 source ~/.zshrc)让 key + wfpi 命令生效。"
echo "  ${C_GREEN}用法:${C_RESET}在任意目录跑 ${C_BOLD}wfpi${C_RESET} 启动 pi + workflow 扩展,然后用 /wf new、/execute 等。"
echo "  ${C_DIM}第一次在目标 repo 用:cd <repo> && bd init && wfpi,然后 /wf new <需求>${C_RESET}"
