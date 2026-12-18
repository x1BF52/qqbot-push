#!/usr/bin/env bash
set -euo pipefail

REPO="${QQBOT_REPO:-x1BF52/qqbot-push}"
BRANCH="${QQBOT_BRANCH:-main}"
GH_PROXY="${QQBOT_GH_PROXY:-}"

if [[ "$(id -u)" -eq 0 ]]; then
  INSTALL_DIR="/opt/qqbot-push"
  BIN_DIR="/usr/local/bin"
  CONFIG_DIR="/etc/qqbot-push"
else
  INSTALL_DIR="$HOME/.local/share/qqbot-push"
  BIN_DIR="$HOME/.local/bin"
  CONFIG_DIR="$HOME/.config/qqbot-push"
fi

MODE=""
LOCAL=0
NO_SERVICE=0
NO_SERVICE_EXPLICIT=0
ASSUME_YES=0
PURGE=0
LISTEN_ADDR="127.0.0.1:8787"
LISTEN_EXPLICIT=0
DIR_EXPLICIT=0
BIN_EXPLICIT=0
CONFIG_EXPLICIT=0
TMP_DIR=""
SERVICE_USER="qqbot"
MARKER_FILE=".qqbot-push-managed"
NEW_CONFIG_CREATED=0

cleanup() {
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

ensure_tmp() {
  if [[ -z "$TMP_DIR" || ! -d "$TMP_DIR" ]]; then
    TMP_DIR="$(mktemp -d /tmp/qqbot-push.XXXXXX)" || return 1
    chmod 0700 "$TMP_DIR" || return 1
  fi
}

# 233boy-style colored helpers
info() { printf '\033[36m[信息]\033[0m %s\n' "$*"; }
ok()   { printf '\033[32m[成功]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[提示]\033[0m %s\n' "$*"; }
err()  { printf '\033[31m[错误]\033[0m %s\n' "$*" >&2; }

banner() {
  printf '\n\033[1;34m========================================\033[0m\n'
  printf '\033[1;32m  qqbot-push 安装与管理工具\033[0m\n'
  printf '\033[36m  https://github.com/%s\033[0m\n' "$REPO"
  printf '\033[1;34m========================================\033[0m\n\n'
}

usage() {
  cat <<'EOF'
qqbot-push 一键安装 / 管理脚本（Node.js Webhook -> QQ 转发器）

一键安装:
  bash <(curl -fsSL https://raw.githubusercontent.com/x1BF52/qqbot-push/main/install.sh)
  bash <(wget -qO- https://github.com/x1BF52/qqbot-push/raw/main/install.sh)

日常管理（安装后直接运行 qqbot-push 即可打开交互菜单）:
  qqbot-push              已安装时打开交互菜单；未安装时执行安装
  qqbot-push update       更新程序代码（保留配置）
  qqbot-push bind         扫码绑定 / 重新绑定 QQ 官方机器人（自动启用自启并重启）
  qqbot-push restart      启动或重启后台服务
  qqbot-push stop         停止后台服务
  qqbot-push status       查看服务运行状态
  qqbot-push log          查看最近 30 条日志
  qqbot-push test         发送一条测试推送到 default 通道
  qqbot-push token        查看已配置通道的 push_token
  qqbot-push uninstall    卸载程序与服务（加 --purge 一并删除已知配置文件）

选项:
  --dir <path>            安装目录（默认 root: /opt/qqbot-push，非 root: ~/.local/share/qqbot-push）
  --bin <path>            命令软链接目录（默认 root: /usr/local/bin，非 root: ~/.local/bin）
  --config-dir <path>     配置目录（默认 root: /etc/qqbot-push，非 root: ~/.config/qqbot-push）
  --listen <host:port>    初始监听地址（默认 127.0.0.1:8787）
  --repo <owner/repo>     GitHub 仓库（默认 x1BF52/qqbot-push，也可用 QQBOT_REPO）
  --branch <name>         GitHub 分支或标签（默认 main，也可用 QQBOT_BRANCH）
  --gh-proxy <url>        GitHub HTTPS 加速前缀（也可用 QQBOT_GH_PROXY）
  --local                 从脚本所在本地目录安装，不联网下载
  --no-service            仅安装程序与命令，不注册 systemd / OpenRC 服务
  --install / --update / --uninstall / --purge
  -y, --yes               非交互自动确认（非交互卸载必填）
  -h, --help              显示帮助
EOF
}

if [[ $# -gt 0 ]]; then
  case "$1" in
    install|update|uninstall|bind|restart|start|stop|status|log|logs|test|token|menu)
      MODE="$1"
      [[ "$MODE" == "start" ]] && MODE="restart"
      [[ "$MODE" == "logs" ]] && MODE="log"
      shift
      ;;
  esac
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) INSTALL_DIR="${2:?--dir 需要路径}"; DIR_EXPLICIT=1; shift 2 ;;
    --dir=*) INSTALL_DIR="${1#*=}"; DIR_EXPLICIT=1; shift ;;
    --bin) BIN_DIR="${2:?--bin 需要路径}"; BIN_EXPLICIT=1; shift 2 ;;
    --bin=*) BIN_DIR="${1#*=}"; BIN_EXPLICIT=1; shift ;;
    --config-dir) CONFIG_DIR="${2:?--config-dir 需要路径}"; CONFIG_EXPLICIT=1; shift 2 ;;
    --config-dir=*) CONFIG_DIR="${1#*=}"; CONFIG_EXPLICIT=1; shift ;;
    --listen) LISTEN_ADDR="${2:?--listen 需要 host:port}"; LISTEN_EXPLICIT=1; shift 2 ;;
    --listen=*) LISTEN_ADDR="${1#*=}"; LISTEN_EXPLICIT=1; shift ;;
    --repo) REPO="${2:?--repo 需要 owner/repo}"; shift 2 ;;
    --repo=*) REPO="${1#*=}"; shift ;;
    --branch) BRANCH="${2:?--branch 需要分支名}"; shift 2 ;;
    --branch=*) BRANCH="${1#*=}"; shift ;;
    --gh-proxy) GH_PROXY="${2:?--gh-proxy 需要 URL}"; shift 2 ;;
    --gh-proxy=*) GH_PROXY="${1#*=}"; shift ;;
    --local) LOCAL=1; shift ;;
    --no-service) NO_SERVICE=1; NO_SERVICE_EXPLICIT=1; shift ;;
    --install) MODE="install"; shift ;;
    --update) MODE="update"; shift ;;
    --uninstall) MODE="uninstall"; shift ;;
    --purge) PURGE=1; shift ;;
    -y|--yes) ASSUME_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) err "未知参数: $1"; usage; exit 1 ;;
  esac
done

norm_path() {
  local p="$1"
  while [[ "$p" != "/" && "$p" == */ ]]; do
    p="${p%/}"
  done
  printf '%s' "$p"
}

validate_safe_abs_path() {
  local label="$1" p="$2"
  if [[ -z "$p" || "$p" != /* ]]; then
    err "$label 必须是绝对路径: $p"
    exit 1
  fi
  if [[ ! "$p" =~ ^[A-Za-z0-9._/@:+-]+$ ]]; then
    err "$label 包含不安全字符（禁止空格、引号或 Shell 特殊字符）: $p"
    exit 1
  fi
  if [[ "$p" == *"/../"* || "$p" == *"/.." || "$p" == *"/./"* || "$p" == *"/." ]]; then
    err "$label 不能包含相对段 (. 或 ..): $p"
    exit 1
  fi
}

reject_system_dir() {
  local label="$1" p="$2"
  local real_p real_home
  real_p="$(readlink -f "$p" 2>/dev/null || printf '%s' "$p")"
  real_home="$(readlink -f "$HOME" 2>/dev/null || printf '%s' "$HOME")"
  case "$real_p" in
    /|/bin|/sbin|/lib|/lib64|/usr|/usr/bin|/usr/sbin|/usr/local|/usr/local/bin|/usr/local/sbin|/etc|/etc/systemd|/etc/init.d|/opt|/var|/tmp|/root|/home|/dev|/proc|/sys|/run|/boot|/srv|"$real_home")
      err "$label 不能指向系统目录或用户主目录: $p"
      exit 1
      ;;
  esac
}

validate_source_params() {
  if [[ ! "$REPO" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]]; then
    err "无效的 --repo 格式（应为 owner/repo）: $REPO"
    exit 1
  fi
  if [[ ! "$BRANCH" =~ ^[A-Za-z0-9._/-]+$ || "$BRANCH" == *".."* || "$BRANCH" == /* ]]; then
    err "无效的 --branch 格式: $BRANCH"
    exit 1
  fi
  if [[ -n "$GH_PROXY" ]]; then
    if [[ ! "$GH_PROXY" =~ ^https://[^[:space:]@]+$ ]]; then
      err "--gh-proxy 必须是合法的 HTTPS URL（不含空白或 userinfo）: $GH_PROXY"
      exit 1
    fi
  fi
}

# Resolve real script directory (works when invoked via qqbot-push symlink)
SELF_PATH=""
SELF_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -e "${BASH_SOURCE[0]}" ]]; then
  SELF_PATH="$(readlink -f "${BASH_SOURCE[0]}" 2>/dev/null || printf '%s' "${BASH_SOURCE[0]}")"
  [[ -f "$SELF_PATH" ]] && SELF_DIR="$(cd "$(dirname "$SELF_PATH")" && pwd)"
fi

# Only auto-bind INSTALL_DIR to SELF_DIR when SELF_DIR carries the managed marker file
if [[ "$DIR_EXPLICIT" -eq 0 && -n "$SELF_DIR" && -f "$SELF_DIR/$MARKER_FILE" && "$LOCAL" -eq 0 ]]; then
  INSTALL_DIR="$SELF_DIR"
fi

# Load persisted metadata (bin/config/no_service) if managed install exists and flags were not overridden
load_marker_meta() {
  local mf="$INSTALL_DIR/$MARKER_FILE"
  [[ -f "$mf" ]] || return 0
  local k v
  while IFS='=' read -r k v; do
    case "$k" in
      BIN_DIR) [[ "$BIN_EXPLICIT" -eq 0 && -n "$v" ]] && BIN_DIR="$v" ;;
      CONFIG_DIR) [[ "$CONFIG_EXPLICIT" -eq 0 && -n "$v" ]] && CONFIG_DIR="$v" ;;
      NO_SERVICE) [[ "$NO_SERVICE_EXPLICIT" -eq 0 && ("$v" == "0" || "$v" == "1") ]] && NO_SERVICE="$v" ;;
    esac
  done < "$mf"
  return 0
}

write_marker_meta() {
  ensure_tmp || return 1
  local tmp_m="$TMP_DIR/marker"
  printf 'MANAGED_BY=qqbot-push\nBIN_DIR=%s\nCONFIG_DIR=%s\nNO_SERVICE=%s\n' \
    "$BIN_DIR" "$CONFIG_DIR" "$NO_SERVICE" > "$tmp_m" || return 1
  local staged
  staged="$(mktemp "$INSTALL_DIR/.marker.XXXXXX")" || return 1
  chmod 0644 "$staged" && cp "$tmp_m" "$staged" && mv -f "$staged" "$INSTALL_DIR/$MARKER_FILE" || {
    rm -f "$staged" "$tmp_m"
    return 1
  }
  rm -f "$tmp_m"
}

INSTALL_DIR="$(norm_path "$INSTALL_DIR")"
load_marker_meta
BIN_DIR="$(norm_path "$BIN_DIR")"
CONFIG_DIR="$(norm_path "$CONFIG_DIR")"

validate_safe_abs_path "INSTALL_DIR" "$INSTALL_DIR"
validate_safe_abs_path "BIN_DIR" "$BIN_DIR"
validate_safe_abs_path "CONFIG_DIR" "$CONFIG_DIR"
reject_system_dir "INSTALL_DIR" "$INSTALL_DIR"
reject_system_dir "CONFIG_DIR" "$CONFIG_DIR"
_real_inst="$(readlink -f "$INSTALL_DIR" 2>/dev/null || printf '%s' "$INSTALL_DIR")"
_real_cfg="$(readlink -f "$CONFIG_DIR" 2>/dev/null || printf '%s' "$CONFIG_DIR")"
if [[ "$_real_cfg" == "$_real_inst" || "$_real_cfg" == "$_real_inst/"* ]]; then
  err "CONFIG_DIR 不能位于 INSTALL_DIR 内部（否则普通卸载会误删配置）: $CONFIG_DIR"
  exit 1
fi
validate_source_params

is_installed() {
  [[ -f "$INSTALL_DIR/$MARKER_FILE" && -f "$INSTALL_DIR/node/qqbot-server.mjs" ]]
}

detect_init() {
  if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
    printf 'systemd'
  elif command -v rc-service >/dev/null 2>&1 && [[ -d /etc/init.d ]]; then
    printf 'openrc'
  else
    printf 'none'
  fi
}

check_node_version() {
  command -v node >/dev/null 2>&1 || return 1
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>20||(a===20&&b>=3)?0:1)' >/dev/null 2>&1
}

read_cfg_listen() {
  local cfg_file="$CONFIG_DIR/server.json"
  if [[ -f "$cfg_file" ]] && command -v node >/dev/null 2>&1; then
    QQBOT_CFG="$cfg_file" node -e '
      try {
        const c = JSON.parse(require("node:fs").readFileSync(process.env.QQBOT_CFG, "utf8"));
        if (typeof c.listen === "string" && c.listen.trim()) console.log(c.listen.trim());
      } catch {}
    ' 2>/dev/null || true
  fi
}

effective_listen() {
  if [[ "$LISTEN_EXPLICIT" -eq 1 ]]; then
    printf '%s' "$LISTEN_ADDR"
    return
  fi
  local from_cfg
  from_cfg="$(read_cfg_listen)"
  printf '%s' "${from_cfg:-$LISTEN_ADDR}"
}

service_state_label() {
  local init_sys
  init_sys="$(detect_init)"
  if [[ "$init_sys" == "systemd" && -f /etc/systemd/system/qqbot-push.service ]]; then
    if systemctl is-active --quiet qqbot-push 2>/dev/null; then
      printf '\033[32m运行中 (systemd)\033[0m'
    else
      printf '\033[33m未运行 (systemd)\033[0m'
    fi
  elif [[ "$init_sys" == "openrc" && -f /etc/init.d/qqbot-push ]]; then
    if rc-service qqbot-push status >/dev/null 2>&1; then
      printf '\033[32m运行中 (OpenRC)\033[0m'
    else
      printf '\033[33m未运行 (OpenRC)\033[0m'
    fi
  else
    printf '\033[90m未注册服务\033[0m'
  fi
}

ensure_node_and_tools() {
  local need_node=0 need_dl=0 need_tar=0
  check_node_version || need_node=1
  if [[ "$LOCAL" -ne 1 ]]; then
    if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
      need_dl=1
    fi
    command -v tar >/dev/null 2>&1 || need_tar=1
  fi

  if [[ $((need_node + need_dl + need_tar)) -eq 0 ]]; then
    ok "环境检查通过：Node.js $(node -v)"
    return 0
  fi

  if [[ "$(id -u)" -eq 0 ]]; then
    local -a pkgs=()
    if command -v apk >/dev/null 2>&1; then
      [[ "$need_node" -eq 1 ]] && pkgs+=(nodejs)
      [[ "$need_dl" -eq 1 ]] && pkgs+=(curl)
      [[ "$need_tar" -eq 1 ]] && pkgs+=(tar)
      if [[ ${#pkgs[@]} -gt 0 ]]; then
        info "正在通过 apk 安装依赖: ${pkgs[*]}"
        apk add --no-cache "${pkgs[@]}" || return 1
      fi
    elif command -v apt-get >/dev/null 2>&1; then
      [[ "$need_dl" -eq 1 ]] && pkgs+=(curl ca-certificates)
      [[ "$need_tar" -eq 1 ]] && pkgs+=(tar)
      [[ "$need_node" -eq 1 ]] && pkgs+=(nodejs)
      if [[ ${#pkgs[@]} -gt 0 ]]; then
        info "正在通过 apt-get 安装依赖: ${pkgs[*]}"
        apt-get update -qq || return 1
        DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${pkgs[@]}" || return 1
      fi
    fi
  fi

  if [[ "$LOCAL" -ne 1 ]]; then
    if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
      err "缺少 curl 或 wget，无法下载源码。"
      return 1
    fi
    if ! command -v tar >/dev/null 2>&1; then
      err "缺少 tar，无法解压源码。"
      return 1
    fi
  fi

  if ! check_node_version; then
    local cur="(未安装)"
    command -v node >/dev/null 2>&1 && cur="$(node -v)"
    err "需要 Node.js >= 20.3.0，当前版本: $cur"
    warn "Debian/Ubuntu 可参考官方 NodeSource 安装 22 LTS："
    printf '  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs\n' >&2
    warn "Alpine 可执行：apk add --no-cache nodejs"
    return 1
  fi
  ok "环境检查通过：Node.js $(node -v)"
}

download_source() {
  local dest="$1"
  local url="https://github.com/${REPO}/archive/refs/heads/${BRANCH}.tar.gz"
  if [[ "$BRANCH" == v* ]]; then
    url="https://github.com/${REPO}/archive/refs/tags/${BRANCH}.tar.gz"
  fi
  if [[ -n "$GH_PROXY" ]]; then
    local proxy="${GH_PROXY%/}"
    url="${proxy}/${url#https://github.com/}"
    warn "使用自定义下载代理: $proxy（代理具备等同源码供应方的信任权限）"
  fi
  local tarball="$TMP_DIR/src.tar.gz"
  info "正在下载源码: $url"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 1 --connect-timeout 10 --max-time 45 "$url" -o "$tarball" || return 1
  else
    wget -q -T 15 -O "$tarball" "$url" || return 1
  fi
  mkdir -p "$dest" || return 1
  tar -xzf "$tarball" -C "$dest" --strip-components=1 || return 1
}

install_files() {
  local src="$1"
  local -a runtime_files=(
    qqbot.mjs
    qqbot-qr.mjs
    qqbot-login.mjs
    qqbot-send.mjs
    qqbot-server.mjs
    qr-matrix.mjs
    package.json
  )
  for f in "${runtime_files[@]}"; do
    if [[ ! -f "$src/node/$f" ]]; then
      err "源码缺少必要文件: node/$f"
      return 1
    fi
  done

  if [[ -d "$INSTALL_DIR" && ! -f "$INSTALL_DIR/$MARKER_FILE" ]]; then
    if [[ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null)" ]]; then
      err "目标目录 $INSTALL_DIR 已存在且非本脚本管理（缺少 $MARKER_FILE），为防误覆盖已中止。"
      return 1
    fi
  fi

  install -d -m 0755 "$INSTALL_DIR" "$BIN_DIR" || return 1
  local node_new
  node_new="$(mktemp -d "$INSTALL_DIR/.node.new.XXXXXX")" || return 1
  chmod 0755 "$node_new"
  for f in "${runtime_files[@]}"; do
    local mode=0644
    [[ "$f" == "qqbot-server.mjs" || "$f" == "qqbot-login.mjs" || "$f" == "qqbot-send.mjs" ]] && mode=0755
    install -m "$mode" "$src/node/$f" "$node_new/$f" || { rm -rf "$node_new"; return 1; }
  done

  if [[ -d "$INSTALL_DIR/node" ]]; then
    local node_old="$INSTALL_DIR/.node.old.$$"
    rm -rf "$node_old"
    mv "$INSTALL_DIR/node" "$node_old" || { rm -rf "$node_new"; return 1; }
    if ! mv "$node_new" "$INSTALL_DIR/node"; then
      mv "$node_old" "$INSTALL_DIR/node" 2>/dev/null || true
      rm -rf "$node_new"
      return 1
    fi
    rm -rf "$node_old"
  else
    mv "$node_new" "$INSTALL_DIR/node" || { rm -rf "$node_new"; return 1; }
  fi

  if [[ -d "$src/deploy" ]]; then
    install -d -m 0755 "$INSTALL_DIR/deploy" || return 1
    [[ -f "$src/deploy/qqbot-push.service" ]] && install -m 0644 "$src/deploy/qqbot-push.service" "$INSTALL_DIR/deploy/"
    [[ -f "$src/deploy/qqbot-push.openrc" ]] && install -m 0755 "$src/deploy/qqbot-push.openrc" "$INSTALL_DIR/deploy/"
  fi
  if [[ -f "$src/examples/server.json.example" ]]; then
    install -d -m 0755 "$INSTALL_DIR/examples" || return 1
    install -m 0644 "$src/examples/server.json.example" "$INSTALL_DIR/examples/"
  fi
  # Atomic self-update via temp file + mv so an executing bash script is never truncated in place
  if [[ -f "$src/install.sh" ]]; then
    local src_real dst_real
    src_real="$(readlink -f "$src/install.sh" 2>/dev/null || echo "$src/install.sh")"
    dst_real="$(readlink -f "$INSTALL_DIR/install.sh" 2>/dev/null || echo "$INSTALL_DIR/install.sh")"
    if [[ "$src_real" != "$dst_real" ]]; then
      local staged_sh
      staged_sh="$(mktemp "$INSTALL_DIR/.install.sh.XXXXXX")" || return 1
      if install -m 0755 "$src/install.sh" "$staged_sh" && mv -f "$staged_sh" "$INSTALL_DIR/install.sh"; then
        :
      else
        rm -f "$staged_sh"
        return 1
      fi
    fi
  fi

  write_marker_meta || return 1

  ln -sf "$INSTALL_DIR/install.sh" "$BIN_DIR/qqbot-push"
  ln -sf "$INSTALL_DIR/node/qqbot-server.mjs" "$BIN_DIR/qqbot-server"
  ln -sf "$INSTALL_DIR/node/qqbot-login.mjs" "$BIN_DIR/qqbot-login"
  ln -sf "$INSTALL_DIR/node/qqbot-send.mjs" "$BIN_DIR/qqbot-send"
  ok "程序已安装到 $INSTALL_DIR，命令已链接至 $BIN_DIR"
}

ensure_service_user() {
  if id "$SERVICE_USER" >/dev/null 2>&1; then
    return 0
  fi
  info "创建低权限系统用户: $SERVICE_USER"
  if command -v useradd >/dev/null 2>&1; then
    useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
  elif command -v adduser >/dev/null 2>&1; then
    grep -q "^${SERVICE_USER}:" /etc/group || addgroup -S "$SERVICE_USER"
    adduser -S -D -H -G "$SERVICE_USER" -s /sbin/nologin "$SERVICE_USER"
  else
    err "无法创建系统用户 $SERVICE_USER（未找到 useradd / adduser）"
    return 1
  fi
}

use_service_group() {
  [[ "$(id -u)" -eq 0 && "$NO_SERVICE" -eq 0 ]] && id "$SERVICE_USER" >/dev/null 2>&1
}

write_config_atomic() {
  local content_file="$1"
  local cfg_file="$CONFIG_DIR/server.json"
  if [[ ! -s "$content_file" ]]; then
    err "内部错误：拒绝写入空配置文件。"
    return 1
  fi
  # Validate JSON syntax before replacing the live config file
  if ! QQBOT_CHECK="$content_file" node -e 'JSON.parse(require("node:fs").readFileSync(process.env.QQBOT_CHECK, "utf8"))' >/dev/null 2>&1; then
    err "内部错误：拒绝写入非法 JSON 配置文件。"
    return 1
  fi
  local staged
  staged="$(mktemp "$CONFIG_DIR/.server.json.XXXXXX")" || return 1
  local ok_write=0
  if use_service_group; then
    if chown "root:${SERVICE_USER}" "$staged" && chmod 0640 "$staged" && cat "$content_file" > "$staged"; then
      ok_write=1
    fi
  else
    if chmod 0600 "$staged" && cat "$content_file" > "$staged"; then
      ok_write=1
    fi
  fi
  if [[ "$ok_write" -eq 1 ]] && mv -f "$staged" "$cfg_file"; then
    return 0
  fi
  rm -f "$staged"
  err "原子写入配置文件失败，原文件未改动。"
  return 1
}

merge_bound_into_config() {
  local bound_file="$1"
  local cfg_file="$CONFIG_DIR/server.json"
  ensure_tmp || return 1
  local merged
  merged="$(mktemp "$TMP_DIR/merged.XXXXXX")" || return 1
  chmod 0600 "$merged" || { rm -f "$merged"; return 1; }
  if ! QQBOT_CFG="$cfg_file" QQBOT_BOUND="$bound_file" node <<'NODE' > "$merged"
const fs = require("node:fs");
let cfg;
try {
  cfg = JSON.parse(fs.readFileSync(process.env.QQBOT_CFG, "utf8"));
} catch {
  console.error("现有 server.json 无法解析为合法 JSON，未作修改。");
  process.exit(1);
}
if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
  console.error("现有 server.json 顶层必须是 JSON 对象，未作修改。");
  process.exit(1);
}
if (!cfg.channels || typeof cfg.channels !== "object" || Array.isArray(cfg.channels)) {
  console.error("现有 server.json 缺少 channels 对象，未作修改。");
  process.exit(1);
}
const b = JSON.parse(fs.readFileSync(process.env.QQBOT_BOUND, "utf8"));
const rawDef = cfg.default_channel ?? cfg.defaultChannel;
const defName = (typeof rawDef === "string" && rawDef.trim()) || "default";
const cur = (cfg.channels[defName] && typeof cfg.channels[defName] === "object") ? cfg.channels[defName] : {};
cfg.channels[defName] = {
  ...cur,
  app_id: b.app_id || "",
  app_secret: b.app_secret || "",
  scene: "c2c",
  target: b.target || "",
  markdown: cur.markdown ?? true,
  sanitize_urls: cur.sanitize_urls ?? true,
};
process.stdout.write(JSON.stringify(cfg, null, 2) + "\n");
NODE
  then
    rm -f "$merged"
    return 1
  fi
  if ! write_config_atomic "$merged"; then
    rm -f "$merged"
    return 1
  fi
  rm -f "$merged"
  return 0
}

do_bind() {
  local auto_restart="${1:-1}"
  if ! is_installed; then
    err "尚未安装 qqbot-push，请先执行安装。"
    return 1
  fi
  local cfg_file="$CONFIG_DIR/server.json"
  if [[ ! -f "$cfg_file" ]]; then
    err "未找到配置文件: $cfg_file"
    return 1
  fi
  ensure_tmp || return 1
  local bound
  bound="$(mktemp "$TMP_DIR/bound.XXXXXX")" || return 1
  rm -f "$bound"
  if ! node "$INSTALL_DIR/node/qqbot-login.mjs" --out "$bound" --no-test; then
    rm -f "$bound"
    warn "扫码绑定未完成，配置未改动。"
    return 1
  fi
  if ! merge_bound_into_config "$bound"; then
    rm -f "$bound"
    err "合并凭据到 $cfg_file 失败，原配置未被修改。"
    return 1
  fi
  rm -f "$bound"
  ok "扫码凭据已安全写入 $cfg_file（push_token 与文件权限已保留）"
  if [[ "$auto_restart" -eq 1 && "$(id -u)" -eq 0 && "$NO_SERVICE" -eq 0 ]]; then
    enable_and_restart_service || return 1
  fi
  return 0
}

init_config() {
  local cfg_file="$CONFIG_DIR/server.json"
  if [[ -d "$CONFIG_DIR" && ! -f "$CONFIG_DIR/$MARKER_FILE" && ! -f "$cfg_file" && ! -f "$CONFIG_DIR/qqbot.json" ]]; then
    if [[ -n "$(ls -A "$CONFIG_DIR" 2>/dev/null)" ]]; then
      err "配置目录 $CONFIG_DIR 已存在且非空（缺少 $MARKER_FILE 或 server.json），为防修改既有目录权限已中止。"
      return 1
    fi
  fi
  if [[ "$(id -u)" -eq 0 && "$NO_SERVICE" -eq 0 ]]; then
    ensure_service_user || return 1
  fi

  if use_service_group; then
    install -d -m 0750 -o root -g "$SERVICE_USER" "$CONFIG_DIR" || return 1
  else
    install -d -m 0700 "$CONFIG_DIR" || return 1
  fi
  if [[ ! -f "$CONFIG_DIR/$MARKER_FILE" ]]; then
    local cfg_m
    cfg_m="$(mktemp "$CONFIG_DIR/.marker.XXXXXX")" || return 1
    printf 'MANAGED_BY=qqbot-push\n' > "$cfg_m" && chmod 0640 "$cfg_m" && mv -f "$cfg_m" "$CONFIG_DIR/$MARKER_FILE" || {
      rm -f "$cfg_m"
      return 1
    }
    if use_service_group; then
      chown "root:${SERVICE_USER}" "$CONFIG_DIR/$MARKER_FILE" || return 1
    fi
  fi

  if [[ -f "$cfg_file" ]]; then
    ok "保留现有配置文件: $cfg_file"
    return 0
  fi

  ensure_tmp || return 1
  local tmp_cfg
  tmp_cfg="$(mktemp "$TMP_DIR/init.XXXXXX")" || return 1
  chmod 0600 "$tmp_cfg" || { rm -f "$tmp_cfg"; return 1; }
  # Generate random 32-byte push_token inside Node so it never appears in process argv
  if ! QQBOT_LISTEN="$LISTEN_ADDR" node <<'NODE' > "$tmp_cfg"
const { randomBytes } = require("node:crypto");
const token = randomBytes(32).toString("hex");
const cfg = {
  listen: process.env.QQBOT_LISTEN || "127.0.0.1:8787",
  default_channel: "default",
  max_body_bytes: 65536,
  max_message_chars: 4000,
  max_inflight: 20,
  send_timeout_ms: 15000,
  rate_limit: { per_minute: 20, burst: 5 },
  channels: {
    default: {
      push_token: token,
      app_id: "",
      app_secret: "",
      scene: "c2c",
      target: "",
      markdown: true,
      sanitize_urls: true,
    },
  },
};
process.stdout.write(JSON.stringify(cfg, null, 2) + "\n");
NODE
  then
    rm -f "$tmp_cfg"
    return 1
  fi

  if ! write_config_atomic "$tmp_cfg"; then
    rm -f "$tmp_cfg"
    return 1
  fi
  rm -f "$tmp_cfg"
  NEW_CONFIG_CREATED=1
  ok "已生成初始配置: $cfg_file（已自动生成 64 位随机 push_token）"

  if [[ "$ASSUME_YES" -eq 0 && -t 0 && -t 1 ]]; then
    printf '\n'
    read -r -p "是否现在扫码绑定 QQ 官方机器人并自动写入配置？[Y/n] " ans || ans="n"
    if [[ -z "$ans" || "$ans" =~ ^[Yy]$ ]]; then
      if ! do_bind 0; then
        warn "稍后可运行 qqbot-push bind 完成绑定。"
      fi
    fi
  fi
}

config_is_ready() {
  local cfg_file="$CONFIG_DIR/server.json"
  [[ -f "$cfg_file" ]] || return 1
  QQBOT_MOD="$INSTALL_DIR/node/qqbot-server.mjs" QQBOT_CFG="$cfg_file" \
    node --input-type=module -e '
      import { pathToFileURL } from "node:url";
      const { loadServerConfig } = await import(pathToFileURL(process.env.QQBOT_MOD).href);
      loadServerConfig(process.env.QQBOT_CFG);
    ' >/dev/null 2>&1
}

enable_and_restart_service() {
  local init_sys
  init_sys="$(detect_init)"
  if [[ "$init_sys" == "systemd" && -f /etc/systemd/system/qqbot-push.service ]]; then
    if ! systemctl enable qqbot-push >/dev/null 2>&1; then
      err "注册 systemd 开机自启失败，请检查：systemctl enable qqbot-push"
      return 1
    fi
    if ! systemctl restart qqbot-push; then
      err "启动 systemd 服务失败，请查看：journalctl -u qqbot-push -n 30"
      return 1
    fi
    ok "systemd 服务已启动并已启用开机自启"
    return 0
  elif [[ "$init_sys" == "openrc" && -f /etc/init.d/qqbot-push ]]; then
    if ! rc-update add qqbot-push default >/dev/null 2>&1; then
      err "注册 OpenRC 开机自启失败，请检查：rc-update add qqbot-push default"
      return 1
    fi
    if ! (rc-service qqbot-push restart || rc-service qqbot-push start); then
      err "启动 OpenRC 服务失败，请查看：/var/log/qqbot-push.log"
      return 1
    fi
    ok "OpenRC 服务已启动并已启用开机自启"
    return 0
  fi
  return 0
}

install_service() {
  if [[ "$NO_SERVICE" -eq 1 ]]; then
    warn "已指定 --no-service，跳过系统服务注册。"
    return 0
  fi
  if [[ "$(id -u)" -ne 0 ]]; then
    warn "当前非 root 用户，跳过系统服务注册。可手动运行：qqbot-server --config $CONFIG_DIR/server.json"
    return 0
  fi

  local init_sys node_bin cfg_file
  init_sys="$(detect_init)"
  node_bin="$(readlink -f "$(command -v node)" 2>/dev/null || command -v node)"
  validate_safe_abs_path "node 路径" "$node_bin"
  cfg_file="$CONFIG_DIR/server.json"

  if [[ "$init_sys" == "systemd" ]]; then
    ensure_service_user || return 1
    cat <<EOF > /etc/systemd/system/qqbot-push.service
[Unit]
Description=qqbot-push Webhook to QQ Official Bot Relay
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${INSTALL_DIR}/node
EnvironmentFile=-${CONFIG_DIR}/env
ExecStart=${node_bin} ${INSTALL_DIR}/node/qqbot-server.mjs --config ${cfg_file}
Restart=on-failure
RestartSec=3
TimeoutStopSec=25
NoNewPrivileges=yes
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadOnlyPaths=${INSTALL_DIR} ${CONFIG_DIR}

[Install]
WantedBy=multi-user.target
EOF
    chmod 0644 /etc/systemd/system/qqbot-push.service
    systemctl daemon-reload
    if config_is_ready; then
      enable_and_restart_service || return 1
    else
      warn "已写入 systemd 服务，但尚未完成 QQ 凭据配置，暂未启动。"
      info "运行 qqbot-push bind 扫码绑定后将自动启用自启并启动服务。"
    fi
  elif [[ "$init_sys" == "openrc" ]]; then
    ensure_service_user || return 1
    cat <<EOF > /etc/init.d/qqbot-push
#!/sbin/openrc-run

name="qqbot-push"
description="qqbot-push Webhook to QQ Official Bot Relay"

: "\${cfgfile:=${cfg_file}}"
: "\${command_user:=${SERVICE_USER}:${SERVICE_USER}}"
: "\${output_log:=/var/log/qqbot-push.log}"
: "\${error_log:=/var/log/qqbot-push.log}"
: "\${retry:=TERM/25/KILL/5}"

supervisor="supervise-daemon"
command="${node_bin}"
command_args="${INSTALL_DIR}/node/qqbot-server.mjs --config \${cfgfile}"
[ -n "\${listen:-}" ] && command_args="\${command_args} --listen \${listen}"
directory="${INSTALL_DIR}/node"
pidfile="/run/\${RC_SVCNAME}.pid"
respawn_delay=3
respawn_max=10
respawn_period=60
umask=0027

depend() {
	need net
	after firewall
}

start_pre() {
	if [ ! -f "\${cfgfile}" ]; then
		eerror "Config file not found: \${cfgfile}"
		return 1
	fi
	checkpath -f -m 0640 -o "\${command_user}" "\${output_log}" "\${error_log}"
}
EOF
    chmod 0755 /etc/init.d/qqbot-push
    if config_is_ready; then
      enable_and_restart_service || return 1
    else
      warn "已写入 OpenRC 服务，但尚未完成 QQ 凭据配置，暂未启动。"
      info "运行 qqbot-push bind 扫码绑定后将自动启用自启并启动服务。"
    fi
  else
    warn "未检测到 systemd 或 OpenRC，跳过系统服务注册。可手动启动：qqbot-server --config $cfg_file"
  fi
}

do_restart() {
  local init_sys
  init_sys="$(detect_init)"
  if [[ "$init_sys" == "systemd" && -f /etc/systemd/system/qqbot-push.service ]]; then
    systemctl restart qqbot-push && ok "已重启 systemd 服务"
  elif [[ "$init_sys" == "openrc" && -f /etc/init.d/qqbot-push ]]; then
    (rc-service qqbot-push restart || rc-service qqbot-push start) && ok "已重启 OpenRC 服务"
  else
    warn "未注册系统服务，请手动运行：qqbot-server --config $CONFIG_DIR/server.json"
    return 1
  fi
}

do_stop() {
  local init_sys
  init_sys="$(detect_init)"
  if [[ "$init_sys" == "systemd" && -f /etc/systemd/system/qqbot-push.service ]]; then
    systemctl stop qqbot-push && ok "已停止 systemd 服务"
  elif [[ "$init_sys" == "openrc" && -f /etc/init.d/qqbot-push ]]; then
    rc-service qqbot-push stop && ok "已停止 OpenRC 服务"
  else
    warn "未注册系统服务。"
    return 1
  fi
}

do_status() {
  local init_sys
  init_sys="$(detect_init)"
  printf '  安装目录: %s\n' "$INSTALL_DIR"
  printf '  配置文件: %s/server.json\n' "$CONFIG_DIR"
  printf '  监听地址: http://%s\n' "$(effective_listen)"
  printf '  服务状态: %b\n' "$(service_state_label)"
  if [[ "$init_sys" == "systemd" && -f /etc/systemd/system/qqbot-push.service ]]; then
    printf '\n'
    systemctl status qqbot-push --no-pager -n 10 || true
  fi
}

do_log() {
  local init_sys
  init_sys="$(detect_init)"
  if [[ "$init_sys" == "systemd" && -f /etc/systemd/system/qqbot-push.service ]]; then
    journalctl -u qqbot-push -n 30 --no-pager || true
  elif [[ -f /var/log/qqbot-push.log ]]; then
    tail -n 30 /var/log/qqbot-push.log
  else
    warn "未找到服务日志文件。"
  fi
}

do_token() {
  local cfg_file="$CONFIG_DIR/server.json"
  if [[ ! -f "$cfg_file" ]]; then
    err "未找到配置文件: $cfg_file"
    return 1
  fi
  if [[ "$ASSUME_YES" -eq 0 && -t 0 ]]; then
    read -r -p "即将在终端打印 push_token（注意防录屏），继续？[y/N] " ans || ans="n"
    [[ "$ans" =~ ^[Yy]$ ]] || return 0
  fi
  QQBOT_CFG="$cfg_file" node <<'NODE'
const fs = require("node:fs");
let c;
try {
  c = JSON.parse(fs.readFileSync(process.env.QQBOT_CFG, "utf8"));
} catch {
  console.error("配置文件 JSON 无效。");
  process.exit(1);
}
if (c.channels && typeof c.channels === "object" && !Array.isArray(c.channels)) {
  for (const [name, ch] of Object.entries(c.channels)) {
    const tok = ch && typeof ch === "object" ? (ch.push_token ?? ch.pushToken) : "";
    console.log(`  [${name}] push_token = ${tok || "(未设置)"}`);
  }
} else {
  const tok = c.push_token ?? c.pushToken;
  console.log(`  [default] push_token = ${tok || "(来自环境变量 QQBOT_WEBHOOK_TOKEN)"}`);
}
NODE
}

do_test() {
  local cfg_file="$CONFIG_DIR/server.json"
  if [[ ! -f "$cfg_file" ]]; then
    err "未找到配置文件: $cfg_file"
    return 1
  fi
  local listen
  listen="$(effective_listen)"
  if ! config_is_ready; then
    err "配置尚未完成（缺少 app_id / app_secret / target 或 push_token），请先运行 qqbot-push bind 或编辑 $cfg_file。"
    return 1
  fi
  info "正在向 http://${listen}/push 发送测试消息…"
  QQBOT_CFG="$cfg_file" QQBOT_LISTEN="$listen" node <<'NODE'
const fs = require("node:fs");
const c = JSON.parse(fs.readFileSync(process.env.QQBOT_CFG, "utf8"));
const rawDef = c.default_channel ?? c.defaultChannel;
const defName = (typeof rawDef === "string" && rawDef.trim()) || "default";
const ch = c.channels && typeof c.channels === "object" ? c.channels[defName] : c;
const token = ch ? (ch.push_token ?? ch.pushToken ?? (!c.channels ? process.env.QQBOT_WEBHOOK_TOKEN : "")) : "";
if (typeof token !== "string" || !token.trim()) {
  console.error("缺少 push_token，无法发起测试。");
  process.exit(1);
}
let target = String(process.env.QQBOT_LISTEN || "127.0.0.1:8787").trim();
if (target.startsWith("0.0.0.0:")) target = "127.0.0.1:" + target.slice("0.0.0.0:".length);
else if (target.startsWith("[::]:")) target = "[::1]:" + target.slice("[::]:".length);
else if (target.startsWith("*:")) target = "127.0.0.1:" + target.slice(2);
const sendTimeout = Number(c.send_timeout_ms ?? c.sendTimeoutMs) || 15_000;
(async () => {
  try {
    const res = await fetch(`http://${target}/push`, {
      method: "POST",
      headers: { "authorization": `Bearer ${token.trim()}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "✅ qqbot-push 测试成功", body: "Webhook 转发服务工作正常。" }),
      redirect: "error",
      signal: AbortSignal.timeout(Math.max(5_000, sendTimeout + 2_000)),
    });
    const text = await res.text();
    if (res.ok) {
      console.log(`\x1b[32m[成功]\x1b[0m HTTP ${res.status}: ${text}`);
      process.exit(0);
    }
    console.error(`\x1b[31m[错误]\x1b[0m HTTP ${res.status}: ${text}`);
    process.exit(1);
  } catch (e) {
    console.error(`\x1b[31m[错误]\x1b[0m 无法连接到 http://${target}/push（服务可能未启动）: ${e.message}`);
    process.exit(1);
  }
})();
NODE
}

do_uninstall() {
  banner
  local real_install real_home
  real_install="$(readlink -f "$INSTALL_DIR" 2>/dev/null || printf '%s' "$INSTALL_DIR")"
  real_home="$(readlink -f "$HOME" 2>/dev/null || printf '%s' "$HOME")"
  if [[ -z "$real_install" || "$real_install" == "/" || "$real_install" == "$real_home" ]]; then
    err "拒绝卸载不安全的目录: $INSTALL_DIR"
    return 1
  fi
  if [[ "$ASSUME_YES" -eq 0 ]]; then
    if [[ ! -t 0 ]]; then
      err "非交互模式下卸载必须显式传入 -y / --yes。"
      return 1
    fi
    read -r -p "确认卸载 qqbot-push ($INSTALL_DIR)？[y/N] " ans || ans="n"
    if [[ ! "$ans" =~ ^[Yy]$ ]]; then
      info "已取消卸载。"
      return 0
    fi
  fi

  if [[ ! -f "$INSTALL_DIR/$MARKER_FILE" ]]; then
    err "未在 $INSTALL_DIR 找到归属标记 $MARKER_FILE，拒绝移除服务或删除目录。"
    return 1
  fi

  if [[ "$(id -u)" -eq 0 && "$NO_SERVICE" -eq 0 ]]; then
    local init_sys
    init_sys="$(detect_init)"
    if [[ "$init_sys" == "systemd" && -f /etc/systemd/system/qqbot-push.service ]]; then
      systemctl disable --now qqbot-push >/dev/null 2>&1 || true
      rm -f /etc/systemd/system/qqbot-push.service
      systemctl daemon-reload >/dev/null 2>&1 || true
      ok "已移除 systemd 服务"
    elif [[ "$init_sys" == "openrc" && -f /etc/init.d/qqbot-push ]]; then
      rc-service qqbot-push stop >/dev/null 2>&1 || true
      rc-update del qqbot-push default >/dev/null 2>&1 || true
      rm -f /etc/init.d/qqbot-push
      ok "已移除 OpenRC 服务"
    fi
  fi

  for name in qqbot-push qqbot-server qqbot-login qqbot-send; do
    local link="$BIN_DIR/$name"
    if [[ -L "$link" ]]; then
      local target
      target="$(readlink -f "$link" 2>/dev/null || readlink "$link" 2>/dev/null || true)"
      if [[ -n "$target" && ("$target" == "$real_install/"* || "$target" == "$INSTALL_DIR/"*) ]]; then
        rm -f "$link"
      fi
    fi
  done

  if [[ -d "$INSTALL_DIR" ]]; then
    rm -rf "$INSTALL_DIR"
    ok "已删除安装目录: $INSTALL_DIR"
  else
    warn "安装目录不存在: $INSTALL_DIR"
  fi

  if [[ "$PURGE" -eq 1 && -d "$CONFIG_DIR" ]]; then
    local real_cfg
    real_cfg="$(readlink -f "$CONFIG_DIR" 2>/dev/null || printf '%s' "$CONFIG_DIR")"
    if [[ ! -f "$CONFIG_DIR/$MARKER_FILE" ]]; then
      warn "配置目录 $CONFIG_DIR 缺少归属标记 $MARKER_FILE，已跳过 --purge 删除。"
    elif [[ -n "$real_cfg" && "$real_cfg" != "/" && "$real_cfg" != "$real_home" ]]; then
      rm -f "$CONFIG_DIR/server.json" "$CONFIG_DIR/qqbot.json" "$CONFIG_DIR/env" "$CONFIG_DIR/$MARKER_FILE"
      rmdir "$CONFIG_DIR" 2>/dev/null && ok "已删除配置目录: $CONFIG_DIR" || \
        warn "已删除已知配置文件，但 $CONFIG_DIR 非空，保留其余文件。"
    fi
  elif [[ -d "$CONFIG_DIR" ]]; then
    info "已保留配置目录: $CONFIG_DIR（如需删除已知配置请加 --purge）"
  fi
  ok "卸载完成。"
}

do_install_or_update() {
  local action="$1"
  banner
  ensure_node_and_tools || return 1
  ensure_tmp || return 1

  local src_dir=""
  if [[ "$LOCAL" -eq 1 ]]; then
    if [[ -z "$SELF_DIR" || ! -d "$SELF_DIR/node" ]]; then
      err "--local 模式需要以脚本文件方式运行。"
      return 1
    fi
    src_dir="$SELF_DIR"
    info "从本地目录安装: $src_dir"
  else
    src_dir="$TMP_DIR/repo"
    download_source "$src_dir" || return 1
  fi

  install_files "$src_dir" || return 1
  if [[ "$action" == "install" ]]; then
    init_config || return 1
  fi
  install_service || return 1

  local listen_now
  listen_now="$(effective_listen)"
  printf '\n\033[1;32m================ %s ================\033[0m\n' "$([[ "$action" == "update" ]] && echo "更新完成" || echo "安装完成")"
  printf '  安装目录: %s\n' "$INSTALL_DIR"
  printf '  配置文件: %s/server.json\n' "$CONFIG_DIR"
  printf '  监听地址: http://%s\n' "$listen_now"
  printf '  可用命令: qqbot-push（管理菜单）/ qqbot-server / qqbot-login / qqbot-send\n'
  if [[ "$NEW_CONFIG_CREATED" -eq 1 ]]; then
    if [[ -t 1 && -t 0 && "$ASSUME_YES" -eq 0 ]]; then
      info "推送密钥已写入 $CONFIG_DIR/server.json，可随时运行 qqbot-push token 查看。"
    else
      info "推送密钥已安全写入 $CONFIG_DIR/server.json（非交互模式下不回显，运行 qqbot-push token 查看）。"
    fi
  fi
  if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
    warn "$BIN_DIR 不在 PATH 中，可添加到 shell 配置：export PATH=\"$BIN_DIR:\$PATH\""
  fi
  printf '\n  下一步:\n'
  if ! config_is_ready; then
    printf '    1) 扫码绑定 QQ 机器人: qqbot-push bind\n'
    printf '    2) 在 q.qq.com「开发设置 → IP 白名单」添加本机公网出口 IP\n'
    printf '    3) 发送测试推送:       qqbot-push test\n'
  else
    printf '    - 发送测试推送: qqbot-push test\n'
    printf '    - 打开管理菜单: qqbot-push\n'
    printf '    - 确认已在 q.qq.com IP 白名单添加本机公网出口 IP\n'
  fi
  printf '\033[1;32m==========================================\033[0m\n\n'
}

do_menu() {
  while true; do
    banner
    printf '  目录: %s | 状态: %b\n' "$INSTALL_DIR" "$(service_state_label)"
    printf '  配置: %s/server.json | 地址: http://%s\n\n' "$CONFIG_DIR" "$(effective_listen)"
    printf '  \033[32m1.\033[0m 更新程序（保留配置）\n'
    printf '  \033[32m2.\033[0m 扫码绑定 / 重新绑定 QQ 机器人\n'
    printf '  \033[32m3.\033[0m 启动 / 重启服务\n'
    printf '  \033[32m4.\033[0m 停止服务\n'
    printf '  \033[32m5.\033[0m 查看服务状态\n'
    printf '  \033[32m6.\033[0m 查看最近日志\n'
    printf '  \033[32m7.\033[0m 发送测试推送\n'
    printf '  \033[32m8.\033[0m 查看 push_token\n'
    printf '  \033[31m9.\033[0m 卸载 qqbot-push\n'
    printf '  \033[90m0.\033[0m 退出\n\n'
    read -r -p "请选择 [0-9]: " choice || break
    printf '\n'
    case "$choice" in
      1)
        if do_install_or_update update; then
          printf '\n'
          read -r -p "按回车键加载新版菜单…" _ || break
          exec bash "$INSTALL_DIR/install.sh" menu --dir "$INSTALL_DIR"
        fi
        ;;
      2) do_bind 1 || true ;;
      3) do_restart || true ;;
      4) do_stop || true ;;
      5) do_status ;;
      6) do_log ;;
      7) do_test || true ;;
      8) do_token || true ;;
      9) do_uninstall && exit 0 || true ;;
      0) exit 0 ;;
      *) warn "无效选项: $choice" ;;
    esac
    printf '\n'
    read -r -p "按回车键返回菜单…" _ || break
  done
}

main() {
  if [[ -z "$MODE" ]]; then
    if is_installed && [[ "$ASSUME_YES" -eq 0 && -t 0 && -t 1 ]]; then
      MODE="menu"
    else
      MODE="install"
    fi
  fi

  case "$MODE" in
    install) do_install_or_update install ;;
    update) do_install_or_update update ;;
    uninstall) do_uninstall ;;
    bind) do_bind 1 ;;
    restart) do_restart ;;
    stop) do_stop ;;
    status) do_status ;;
    log) do_log ;;
    test) do_test ;;
    token) do_token ;;
    menu) do_menu ;;
  esac
}

main
