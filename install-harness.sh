#!/usr/bin/env bash
set -euo pipefail

# install-harness.sh
# 安装 / 同步 harness 配置文件到本地 agent 目录

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HARNESS="pi"
MODE="symlink"
FORCE=false
DRY_RUN=false
ASSUME_YES=false
TARGET_DIR=""

usage() {
  cat <<EOF
Usage: $(basename "$0") [options] [harness]

Arguments:
  harness                Target harness name (default: "pi")

Options:
  -m, --mode <mode>      Install mode: "symlink" (default) or "copy"
  -t, --target <path>    Custom target directory (default: ~/.pi/agent for pi)
  -f, --force            Overwrite existing files without prompting or backup
  -y, --yes              Install AGENTS.md to every detected harness without asking
  -d, --dry-run          Preview changes without executing
  -h, --help             Show this help message

Examples:
  ./install-harness.sh                  # Link pi configuration to ~/.pi/agent
  ./install-harness.sh --dry-run        # Preview actions
  ./install-harness.sh -m copy          # Copy files instead of creating symlinks
EOF
}

# 解析命令行参数
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    -d|--dry-run)
      DRY_RUN=true
      shift
      ;;
    -f|--force)
      FORCE=true
      shift
      ;;
    -y|--yes)
      ASSUME_YES=true
      shift
      ;;
    -m|--mode)
      MODE="$2"
      shift 2
      ;;
    -t|--target)
      TARGET_DIR="$2"
      shift 2
      ;;
    -*)
      echo "Error: Unknown option $1" >&2
      usage
      exit 1
      ;;
    *)
      HARNESS="$1"
      shift
      ;;
  esac
done

HARNESS_DIR="${SCRIPT_DIR}/harnesses/${HARNESS}"

if [[ ! -d "${HARNESS_DIR}" ]]; then
  echo "Error: Harness '${HARNESS}' not found at ${HARNESS_DIR}" >&2
  exit 1
fi

# 确定默认目标目录
if [[ -z "${TARGET_DIR}" ]]; then
  case "${HARNESS}" in
    pi)
      TARGET_DIR="${PI_CODING_AGENT_DIR:-${HOME}/.pi/agent}"
      ;;
    *)
      TARGET_DIR="${HOME}/.${HARNESS}"
      ;;
  esac
fi

echo "=================================================="
echo "Harness       : ${HARNESS}"
echo "Source        : ${HARNESS_DIR}"
echo "Target        : ${TARGET_DIR}"
echo "Install Mode  : ${MODE}"
echo "Dry Run       : ${DRY_RUN}"
echo "=================================================="

# 辅助函数：备份（或在 --force 时移除）已存在的目标
clear_dest() {
  local dest="$1"

  if [[ -e "${dest}" || -L "${dest}" ]]; then
    if [[ "${FORCE}" == false ]]; then
      local backup="${dest}.bak.$(date +%Y%m%d%H%M%S)"
      echo "  [BACKUP] ${dest} -> ${backup}"
      if [[ "${DRY_RUN}" == false ]]; then
        mv "${dest}" "${backup}"
      fi
    else
      echo "  [REMOVE] Overwriting existing ${dest}"
      if [[ "${DRY_RUN}" == false ]]; then
        rm -rf "${dest}"
      fi
    fi
  fi
}

# 辅助函数：安全备份并部署单个文件
deploy_file() {
  local src="$1"
  local dest="$2"

  if [[ ! -e "${src}" ]]; then
    return 0
  fi

  # Reuse matching links only when the requested installation mode is symlink.
  if [[ "${MODE}" == "symlink" && -L "${dest}" ]]; then
    local current_target
    current_target="$(readlink "${dest}")"
    if [[ "${current_target}" == "${src}" ]]; then
      echo "  [OK] Already linked: ${dest} -> ${src}"
      return 0
    fi
  fi

  clear_dest "${dest}"

  # 执行安装
  if [[ "${MODE}" == "symlink" ]]; then
    echo "  [LINK] ${dest} -> ${src}"
    if [[ "${DRY_RUN}" == false ]]; then
      ln -s "${src}" "${dest}"
    fi
  else
    echo "  [COPY] ${src} -> ${dest}"
    if [[ "${DRY_RUN}" == false ]]; then
      cp -a "${src}" "${dest}"
    fi
  fi
}

# 1. 确保目标目录存在
if [[ "${DRY_RUN}" == false ]]; then
  mkdir -p -m 700 "${TARGET_DIR}"
fi

# 2. 部署核心配置文件
echo ""
echo "Deploying configuration files..."
if [[ -d "${HARNESS_DIR}/config" ]]; then
  for file in "${HARNESS_DIR}/config"/*; do
    if [[ -f "${file}" ]]; then
      filename="$(basename "${file}")"
      deploy_file "${file}" "${TARGET_DIR}/${filename}"
    fi
  done
fi

# 3. 部署插件目录 (extensions)
echo ""
echo "Deploying extensions..."
if [[ -d "${HARNESS_DIR}/extensions" ]]; then
  TARGET_EXT_DIR="${TARGET_DIR}/extensions"
  if [[ "${DRY_RUN}" == false ]]; then
    mkdir -p "${TARGET_EXT_DIR}"
  fi

  has_ext=false
  for ext in "${HARNESS_DIR}/extensions"/*; do
    if [[ -e "${ext}" && "$(basename "${ext}")" != ".gitkeep" ]]; then
      ext_name="$(basename "${ext}")"
      has_ext=true
      deploy_file "${ext}" "${TARGET_EXT_DIR}/${ext_name}"
    fi
  done

  if [[ "${has_ext}" == false ]]; then
    echo "  (No custom extensions to deploy yet)"
  fi
fi

# 4. 部署插件独立配置 (plugin-configs)
echo ""
echo "Deploying plugin configs..."
if [[ -d "${HARNESS_DIR}/plugin-configs" ]]; then
  for pdir in "${HARNESS_DIR}/plugin-configs"/*; do
    if [[ -d "${pdir}" && -f "${pdir}/config.json" ]]; then
      pname="$(basename "${pdir}")"
      if [[ "${pname}" == "session-ui" ]]; then
        # 如果已纳管 extensions/${pname} 目录，在 symlink 模式下内部软链接自然生效；
        # 在 copy 模式下，需要将真实配置文件覆盖复制到目标插件目录中，防止相对软链接断裂
        if [[ -d "${HARNESS_DIR}/extensions/${pname}" ]]; then
          if [[ "${MODE}" == "copy" ]]; then
            deploy_file "${pdir}/config.json" "${TARGET_DIR}/extensions/${pname}/config.json"
          else
            echo "  [OK] ${pname} config is linked inside extensions/${pname}"
          fi
        else
          if [[ "${DRY_RUN}" == false ]]; then
            mkdir -p "${TARGET_DIR}/extensions/${pname}"
          fi
          deploy_file "${pdir}/config.json" "${TARGET_DIR}/extensions/${pname}/config.json"
        fi
      else
        deploy_file "${pdir}/config.json" "${TARGET_DIR}/${pname}.json"
      fi
    fi
  done
fi

# 5. 部署主题 (themes)
echo ""
echo "Deploying themes..."
if [[ -d "${HARNESS_DIR}/themes" ]]; then
  TARGET_THEME_DIR="${TARGET_DIR}/themes"
  if [[ "${DRY_RUN}" == false ]]; then
    mkdir -p "${TARGET_THEME_DIR}"
  fi
  for theme_file in "${HARNESS_DIR}/themes"/*; do
    if [[ -f "${theme_file}" ]]; then
      tname="$(basename "${theme_file}")"
      deploy_file "${theme_file}" "${TARGET_THEME_DIR}/${tname}"
    fi
  done
fi

# 6. 部署全局规则 (rules/AGENTS.md)：检测本机已安装的 harness，逐个确认后安装
echo ""
echo "Deploying rules..."
RULES_FILE="${SCRIPT_DIR}/rules/AGENTS.md"

# 检测 harness：配置目录存在，或任一命令在 PATH 中
harness_detected() {
  local dir="$1"
  shift
  [[ -d "${dir}" ]] && return 0
  local cmd
  for cmd in "$@"; do
    command -v "${cmd}" >/dev/null 2>&1 && return 0
  done
  return 1
}

# 询问是否安装；--yes 直接确认，输入非 y/yes（含 EOF）视为取消
confirm_install() {
  local name="$1" dest="$2" answer=""
  if [[ "${ASSUME_YES}" == true ]]; then
    return 0
  fi
  printf "  Install AGENTS.md for %s -> %s ? [y/N] " "${name}" "${dest}"
  read -r answer || true
  [[ -t 0 ]] || echo ""
  [[ "${answer}" =~ ^[Yy]([Ee][Ss])?$ ]]
}

# Cursor 的全局规则文件必须是带 frontmatter 的 .mdc，需生成后以拷贝方式部署
render_cursor_rule() {
  printf -- '---\ndescription: Global agent rules (generated by install-harness.sh from rules/AGENTS.md)\nalwaysApply: true\n---\n\n'
  cat "${RULES_FILE}"
}

cursor_rule_up_to_date() {
  local dest="$1"
  [[ -f "${dest}" && ! -L "${dest}" ]] && cmp -s <(render_cursor_rule) "${dest}"
}

deploy_cursor_rule() {
  local dest="$1"
  clear_dest "${dest}"
  echo "  [WRITE] ${dest} (generated from ${RULES_FILE})"
  if [[ "${DRY_RUN}" == false ]]; then
    render_cursor_rule > "${dest}"
  fi
}

# install_rules <name> <kind: link|cursor> <dest> <detect-dir> [detect-cmd...]
install_rules() {
  local name="$1" kind="$2" dest="$3" detect_dir="$4"
  shift 4
  if ! harness_detected "${detect_dir}" "$@"; then
    echo "  [SKIP] ${name}: not detected"
    return 0
  fi
  if [[ "${kind}" == "link" && "${MODE}" == "symlink" && -L "${dest}" \
        && "$(readlink "${dest}")" == "${RULES_FILE}" ]]; then
    echo "  [OK] ${name}: already linked: ${dest}"
    return 0
  fi
  if [[ "${kind}" == "link" && "${MODE}" == "copy" && -f "${dest}" && ! -L "${dest}" ]] \
      && cmp -s "${RULES_FILE}" "${dest}"; then
    echo "  [OK] ${name}: already up to date: ${dest}"
    return 0
  fi
  if [[ "${kind}" == "cursor" ]] && cursor_rule_up_to_date "${dest}"; then
    echo "  [OK] ${name}: already up to date: ${dest}"
    return 0
  fi
  if [[ "${DRY_RUN}" == true ]]; then
    echo "  [DRY-RUN] ${name}: would ask to install -> ${dest}"
    return 0
  fi
  if ! confirm_install "${name}" "${dest}"; then
    echo "  [SKIP] ${name}: declined"
    return 0
  fi
  mkdir -p "$(dirname "${dest}")"
  if [[ "${kind}" == "cursor" ]]; then
    deploy_cursor_rule "${dest}"
  else
    deploy_file "${RULES_FILE}" "${dest}"
  fi
}

if [[ -f "${RULES_FILE}" ]]; then
  install_rules "codex" link "${CODEX_HOME:-${HOME}/.codex}/AGENTS.md" \
    "${CODEX_HOME:-${HOME}/.codex}" codex
  install_rules "cursor" cursor "${HOME}/.cursor/rules/global-agents.mdc" \
    "${HOME}/.cursor" cursor-agent cursor
  install_rules "opencode" link "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-${HOME}/.config}/opencode}/AGENTS.md" \
    "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-${HOME}/.config}/opencode}" opencode
  install_rules "grok" link "${GROK_HOME:-${HOME}/.grok}/AGENTS.md" \
    "${GROK_HOME:-${HOME}/.grok}" grok
  install_rules "claude code" link "${CLAUDE_CONFIG_DIR:-${HOME}/.claude}/CLAUDE.md" \
    "${CLAUDE_CONFIG_DIR:-${HOME}/.claude}" claude
  install_rules "pi" link "${TARGET_DIR}/AGENTS.md" \
    "${TARGET_DIR}" pi
  install_rules "agy / antigravity" link "${HOME}/.gemini/AGENTS.md" \
    "${HOME}/.gemini" agy
fi

# 7. 检查 models.json 模板
if [[ -f "${HARNESS_DIR}/models.example.json" ]]; then
  if [[ ! -f "${TARGET_DIR}/models.json" ]]; then
    echo ""
    echo "[NOTE] ${TARGET_DIR}/models.json not found."
    echo "       You can copy the example template with:"
    echo "       cp ${HARNESS_DIR}/models.example.json ${TARGET_DIR}/models.json"
  fi
fi

echo ""
echo "Installation complete!"
